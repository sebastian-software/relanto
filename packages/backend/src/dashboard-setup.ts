/* eslint-disable max-lines -- Setup state and its transactional transitions share one persistence boundary. */
import type {
  Application,
  ApplicationAdmin,
  ApplicationToken,
  CreateApplicationTokenInput,
  CreatedApplicationToken,
  MailerErrorResult,
  SmtpConfigView,
  UpsertSmtpConfigInput,
} from "./types.js";

import { getDatabase } from "./db.js";
import { createId } from "./security.js";
import {
  createApplication,
  createApplicationAdmin,
  createApplicationToken,
  getApplicationAdminById,
  getApplicationById,
  getSmtpConfigByApplicationId,
  listApplicationTokensByApplication,
  renameApplication,
  rotateToken,
  upsertSmtpConfig,
  validateDashboardSmtpCandidate,
} from "./service.js";
import { upsertSmtpConfigInputSchema } from "./types.js";

export type DashboardSetupStep = "application" | "owner" | "smtp" | "test" | "token";
export type DashboardIntegrationMode = "managed" | "simple";
export type ApplicationSetupStatus =
  | "ready"
  | "smtp_missing"
  | "smtp_unverified"
  | "test_pending"
  | "token_missing";

export type DashboardDraft = {
  applicationAdminId: null | string;
  applicationId: null | string;
  id: string;
  revision: number;
  smtpInput: DashboardSmtpFields | null;
  updatedAt: string;
};

type DashboardSmtpFields = Omit<UpsertSmtpConfigInput, "applicationId" | "password">;

export type DashboardSetup = {
  application: (Application & { externalReference: null | string }) | null;
  draft: DashboardDraft;
  smtpConfig: null | SmtpConfigView;
  step: DashboardSetupStep;
  token: ApplicationToken | null;
};

export type DashboardDraftMutation =
  | { applicationAdminId: string; kind: "owner" }
  | { externalReference?: null | string; kind: "application"; label: string }
  | { input: Omit<CreateApplicationTokenInput, "applicationId">; kind: "token" }
  | { input: Omit<UpsertSmtpConfigInput, "applicationId">; kind: "smtp" }
  | { kind: "createOwner"; label: string }
  | { kind: "discard" }
  | { kind: "finish" }
  | { kind: "rotateToken"; tokenId: string };

export type DashboardDraftMutationResult = {
  issuedToken?: CreatedApplicationToken;
  setup: DashboardSetup | null;
  smtpError?: MailerErrorResult;
};

type DraftRow = {
  application_admin_id: null | string;
  application_id: null | string;
  id: string;
  revision: number;
  smtp_input_json: null | string;
  updated_at: string;
};

type ApplicationSetupMetadata = {
  dashboard_smtp_required: number;
  external_reference: null | string;
};

type ConfigRevision = {
  dashboard_revision: number;
  id: string;
  locked_at: null | string;
};

const safeSmtpInput = upsertSmtpConfigInputSchema.omit({ applicationId: true, password: true });
const unattachedLifetimeMs = 2_592_000_000;

function expiryCutoff(): string {
  return new Date(Date.now() - unattachedLifetimeMs).toISOString();
}

function mapDraft(row: DraftRow): DashboardDraft {
  return {
    applicationAdminId: row.application_admin_id,
    applicationId: row.application_id,
    id: row.id,
    revision: row.revision,
    smtpInput:
      row.smtp_input_json === null ? null : safeSmtpInput.parse(JSON.parse(row.smtp_input_json)),
    updatedAt: row.updated_at,
  };
}

function findDraft(subject: string, draftId: string): DashboardDraft | null {
  const row = getDatabase()
    .prepare<[string, string, string], DraftRow>(
      `SELECT * FROM dashboard_setup_drafts
       WHERE id = ? AND (application_id IS NOT NULL OR (subject = ? AND updated_at > ?))`,
    )
    .get(draftId, subject, expiryCutoff());
  return row ? mapDraft(row) : null;
}

function requireDraft(subject: string, draftId: string, revision: number): DashboardDraft {
  const draft = findDraft(subject, draftId);
  if (!draft) {
    throw new Error("Setup draft not found");
  }

  if (draft.revision !== revision) {
    throw new Error("Setup draft has changed");
  }

  return draft;
}

export function listDashboardDrafts(subject: string): DashboardDraft[] {
  return getDatabase()
    .prepare<[string, string], DraftRow>(
      `SELECT * FROM dashboard_setup_drafts
       WHERE subject = ? AND application_id IS NULL AND updated_at > ?
       ORDER BY updated_at DESC, id`,
    )
    .all(subject, expiryCutoff())
    .map((row) => mapDraft(row));
}

export function createDashboardDraft(subject: string, applicationId?: string): DashboardSetup {
  const database = getDatabase();
  return database
    .transaction(() => {
      database
        .prepare(
          "DELETE FROM dashboard_setup_drafts WHERE application_id IS NULL AND updated_at <= ?",
        )
        .run(expiryCutoff());

      if (applicationId !== undefined) {
        const row = database
          .prepare<[string], DraftRow>(
            "SELECT * FROM dashboard_setup_drafts WHERE application_id = ?",
          )
          .get(applicationId);
        if (row) {
          return buildSetup(mapDraft(row));
        }
      }

      const application = applicationId === undefined ? null : getApplicationById(applicationId);
      const id = createId("setup");
      database
        .prepare(
          `INSERT INTO dashboard_setup_drafts (id, subject, application_admin_id, application_id, updated_at)
       VALUES (?, ?, (SELECT application_admin_id FROM applications WHERE id = ?), ?, ?)`,
        )
        .run(
          id,
          subject,
          application?.id ?? null,
          application?.id ?? null,
          new Date().toISOString(),
        );
      return buildSetup(requireDraft(subject, id, 0));
    })
    .immediate();
}

export function getDashboardIntegrationMode(groupId: string): DashboardIntegrationMode {
  const row = getDatabase()
    .prepare<[string], { mode: DashboardIntegrationMode }>(
      `SELECT CASE
         WHEN dashboard_managed = 1 OR EXISTS (
           SELECT 1 FROM applications WHERE application_admin_id = application_admins.id
           LIMIT 1 OFFSET 1
         ) OR EXISTS (
           SELECT 1 FROM application_admin_tokens WHERE application_admin_id = application_admins.id
         ) THEN 'managed'
         ELSE 'simple'
       END AS mode
       FROM application_admins WHERE id = ?`,
    )
    .get(groupId);
  if (!row) {
    throw new Error("Application admin not found");
  }
  return row.mode;
}

function markDashboardIntegrationManaged(groupId: string): void {
  getDatabase()
    .prepare("UPDATE application_admins SET dashboard_managed = 1 WHERE id = ?")
    .run(groupId);
}

export function createDashboardIntegration(
  subject: string,
  input: { label: string; mode: DashboardIntegrationMode },
): { group: ApplicationAdmin; setup: DashboardSetup | null } {
  return getDatabase()
    .transaction(() => {
      const group = createApplicationAdmin(subject, "systemAdmin", { label: input.label });
      if (input.mode === "managed") {
        markDashboardIntegrationManaged(group.id);
        return { group, setup: null };
      }
      const profile = createProfileForSetup(subject, { groupId: group.id, label: group.label });
      return { group, setup: createDashboardDraft(subject, profile.id) };
    })
    .immediate();
}

export function createDashboardProfile(
  subject: string,
  input: { groupId: string; label: string },
): DashboardSetup {
  return getDatabase()
    .transaction(() => {
      const profile = createProfileForSetup(subject, input);
      if (getDashboardIntegrationMode(input.groupId) === "managed") {
        markDashboardIntegrationManaged(input.groupId);
      }
      return createDashboardDraft(subject, profile.id);
    })
    .immediate();
}

export function loadDashboardDraft(subject: string, draftId: string): DashboardSetup | null {
  return getDatabase().transaction(() => {
    const draft = findDraft(subject, draftId);
    return draft ? buildSetup(draft) : null;
  })();
}

export function loadDashboardDraftByApplication(
  subject: string,
  applicationId: string,
): DashboardSetup | null {
  return getDatabase().transaction(() => {
    const row = getDatabase()
      .prepare<[string], DraftRow>("SELECT * FROM dashboard_setup_drafts WHERE application_id = ?")
      .get(applicationId);
    return row === undefined ? null : loadDashboardDraft(subject, row.id);
  })();
}

function getMetadata(applicationId: string): ApplicationSetupMetadata {
  const row = getDatabase()
    .prepare<[string], ApplicationSetupMetadata>(
      "SELECT external_reference, dashboard_smtp_required FROM applications WHERE id = ?",
    )
    .get(applicationId);
  if (!row) {
    throw new Error("Application not found");
  }

  return row;
}

export function getDashboardApplication(
  applicationId: string,
): NonNullable<DashboardSetup["application"]> {
  const application = getApplicationById(applicationId);
  return { ...application, externalReference: getMetadata(applicationId).external_reference };
}

export function updateDashboardApplication(
  subject: string,
  input: { applicationId: string; externalReference?: null | string; label: string },
): NonNullable<DashboardSetup["application"]> {
  return getDatabase()
    .transaction(() => {
      renameApplication(subject, "systemAdmin", input);
      if (input.externalReference !== undefined) {
        setExternalReference(input.applicationId, input.externalReference);
      }
      return getDashboardApplication(input.applicationId);
    })
    .immediate();
}

function setExternalReference(applicationId: string, reference: null | string): void {
  getDatabase()
    .prepare("UPDATE applications SET external_reference = ? WHERE id = ?")
    .run(
      reference === null || reference.trim().length === 0 ? null : reference.trim(),
      applicationId,
    );
}

function getSendToken(applicationId: string): ApplicationToken | null {
  return (
    listApplicationTokensByApplication(applicationId).find(
      (token) => token.revokedAt === undefined && token.scopes.includes("send"),
    ) ?? null
  );
}

export function getApplicationSetupStatus(applicationId: string): ApplicationSetupStatus {
  return getDatabase().transaction(() => {
    const metadata = getMetadata(applicationId);
    const config = getSmtpConfigByApplicationId(applicationId);
    if (!config?.hasPassword) {
      return "smtp_missing";
    }
    if (metadata.dashboard_smtp_required !== 0) {
      return "smtp_unverified";
    }
    if (!getSendToken(applicationId)) {
      return "token_missing";
    }

    const marker = getDatabase()
      .prepare(
        `SELECT 1 FROM dashboard_test_success AS success
       JOIN smtp_configs AS config
         ON config.id = success.config_id AND config.dashboard_revision = success.config_revision
       WHERE success.application_id = ? AND config.application_id = success.application_id`,
      )
      .get(applicationId);
    return marker === undefined ? "test_pending" : "ready";
  })();
}

function buildSetup(draft: DashboardDraft): DashboardSetup {
  if (draft.applicationId === null) {
    return {
      application: null,
      draft,
      smtpConfig: null,
      step: draft.applicationAdminId === null ? "owner" : "application",
      token: null,
    };
  }

  const application = getDashboardApplication(draft.applicationId);
  const smtpConfig = getSmtpConfigByApplicationId(application.id);
  const token = getSendToken(application.id);
  const needsSmtp =
    !smtpConfig?.hasPassword || getMetadata(application.id).dashboard_smtp_required !== 0;
  const nextAfterSmtp = token === null ? "token" : "test";
  return { application, draft, smtpConfig, step: needsSmtp ? "smtp" : nextAfterSmtp, token };
}

function touchDraft(draftId: string): void {
  getDatabase()
    .prepare(
      "UPDATE dashboard_setup_drafts SET revision = revision + 1, updated_at = ? WHERE id = ?",
    )
    .run(new Date().toISOString(), draftId);
}

function saveOwner(
  subject: string,
  draft: DashboardDraft,
  mutation: Extract<DashboardDraftMutation, { kind: "createOwner" | "owner" }>,
): void {
  if (draft.applicationId !== null) {
    throw new Error("The application already has an owner");
  }

  const owner =
    mutation.kind === "owner"
      ? getApplicationAdminById(mutation.applicationAdminId)
      : createApplicationAdmin(subject, "systemAdmin", { label: mutation.label });
  getDatabase()
    .prepare("UPDATE dashboard_setup_drafts SET application_admin_id = ? WHERE id = ?")
    .run(owner.id, draft.id);
}

function createProfileForSetup(
  subject: string,
  { groupId, label }: { groupId: string; label: string },
): Application {
  const profile = createApplication(subject, "systemAdmin", { applicationAdminId: groupId, label });
  getDatabase()
    .prepare("UPDATE applications SET dashboard_smtp_required = 1 WHERE id = ?")
    .run(profile.id);
  return profile;
}

function saveApplication(
  subject: string,
  draft: DashboardDraft,
  mutation: Extract<DashboardDraftMutation, { kind: "application" }>,
): void {
  if (draft.applicationId !== null) {
    updateDashboardApplication(subject, { ...mutation, applicationId: draft.applicationId });
    return;
  }

  if (draft.applicationAdminId === null) {
    throw new Error("Select an application owner first");
  }

  const application = createProfileForSetup(subject, {
    groupId: draft.applicationAdminId,
    label: mutation.label,
  });
  setExternalReference(application.id, mutation.externalReference ?? null);
  getDatabase()
    .prepare("UPDATE dashboard_setup_drafts SET application_id = ? WHERE id = ?")
    .run(application.id, draft.id);
}

function saveToken(
  subject: string,
  setup: DashboardSetup,
  mutation: Extract<DashboardDraftMutation, { kind: "rotateToken" | "token" }>,
): CreatedApplicationToken {
  if (mutation.kind === "rotateToken") {
    if (setup.step !== "test" || setup.token?.id !== mutation.tokenId) {
      throw new Error("The current application token is unavailable");
    }
    const token = rotateToken(subject, "systemAdmin", mutation.tokenId);
    if (token.kind !== "application") {
      throw new Error("Expected an application token");
    }
    return token;
  }

  if (setup.step !== "token" || !setup.application || !mutation.input.scopes.includes("send")) {
    throw new Error("Setup requires a first application token with the send scope");
  }

  return createApplicationToken(subject, "systemAdmin", {
    ...mutation.input,
    applicationId: setup.application.id,
  });
}

function getConfigRevision(applicationId: string): ConfigRevision | undefined {
  return getDatabase()
    .prepare<[string], ConfigRevision>(
      "SELECT id, dashboard_revision, locked_at FROM smtp_configs WHERE application_id = ?",
    )
    .get(applicationId);
}

function assertUnchangedConfig(
  current: ConfigRevision | undefined,
  previous: ConfigRevision | undefined,
): void {
  if (
    current?.id !== previous?.id ||
    current?.dashboard_revision !== previous?.dashboard_revision
  ) {
    throw new Error("SMTP config changed during verification");
  }
  if (current?.locked_at != null) {
    throw new Error("SMTP config is locked");
  }
}

async function saveSmtp(
  subject: string,
  { draftId, revision }: { draftId: string; revision: number },
  input: Omit<UpsertSmtpConfigInput, "applicationId">,
): Promise<DashboardDraftMutationResult> {
  const database = getDatabase();
  const candidate = database
    .transaction(() => {
      const draft = requireDraft(subject, draftId, revision);
      if (draft.applicationId === null) {
        throw new Error("Create an application first");
      }

      const parsed = upsertSmtpConfigInputSchema.parse({
        ...input,
        applicationId: draft.applicationId,
      });
      const previous = getConfigRevision(draft.applicationId);
      database
        .prepare("UPDATE dashboard_setup_drafts SET smtp_input_json = ? WHERE id = ?")
        .run(JSON.stringify(safeSmtpInput.parse(parsed)), draft.id);
      touchDraft(draft.id);
      return { parsed, previous };
    })
    .immediate();

  const verified = await validateDashboardSmtpCandidate(candidate.parsed);
  const savedRevision = revision + 1;
  return database
    .transaction(() => {
      const draft = requireDraft(subject, draftId, savedRevision);
      if (!verified.ok) {
        return { setup: buildSetup(draft), smtpError: verified };
      }

      const applicationId = candidate.parsed.applicationId;
      const current = getConfigRevision(applicationId);
      assertUnchangedConfig(current, candidate.previous);

      upsertSmtpConfig(subject, "systemAdmin", candidate.parsed, current?.id);
      database
        .prepare("UPDATE applications SET dashboard_smtp_required = 0 WHERE id = ?")
        .run(applicationId);
      database
        .prepare("UPDATE dashboard_setup_drafts SET smtp_input_json = NULL WHERE id = ?")
        .run(draftId);
      touchDraft(draftId);
      return { setup: buildSetup(requireDraft(subject, draftId, savedRevision + 1)) };
    })
    .immediate();
}

// eslint-disable-next-line max-params -- The subject, draft ID, version and mutation are distinct command inputs.
export async function mutateDashboardDraft(
  subject: string,
  draftId: string,
  revision: number,
  mutation: DashboardDraftMutation,
): Promise<DashboardDraftMutationResult> {
  if (mutation.kind === "smtp") {
    return saveSmtp(subject, { draftId, revision }, mutation.input);
  }

  const database = getDatabase();
  return database
    .transaction(() => {
      const draft = requireDraft(subject, draftId, revision);
      let issuedToken: CreatedApplicationToken | undefined;

      switch (mutation.kind) {
        case "application": {
          saveApplication(subject, draft, mutation);
          break;
        }
        case "createOwner":
        case "owner": {
          saveOwner(subject, draft, mutation);
          break;
        }
        case "discard":
        case "finish": {
          if (mutation.kind === "finish" && buildSetup(draft).step !== "test") {
            throw new Error("Complete the setup before closing the wizard");
          }
          database.prepare("DELETE FROM dashboard_setup_drafts WHERE id = ?").run(draft.id);
          return { setup: null };
        }
        case "rotateToken":
        case "token": {
          issuedToken = saveToken(subject, buildSetup(draft), mutation);
          break;
        }
      }

      touchDraft(draft.id);
      return {
        issuedToken,
        setup: buildSetup(requireDraft(subject, draftId, revision + 1)),
      };
    })
    .immediate();
}
