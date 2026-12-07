import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createDashboardDraft,
  createDashboardIntegration,
  createDashboardProfile,
  getApplicationSetupStatus,
  getDashboardIntegrationMode,
  listDashboardDrafts,
  loadDashboardDraft,
  loadDashboardDraftByApplication,
  mutateDashboardDraft,
} from "./dashboard-setup.ts";
import { getDatabase, resetDatabase } from "./db.ts";
import {
  createApplication,
  createApplicationAdmin,
  createApplicationAdminToken,
  getSmtpConfigByApplicationId,
  listApplicationAdmins,
  listApplicationAdminTokens,
  listApplications,
  listApplicationTokensByApplication,
  lockSmtpConfig,
  resetSmtpTestDependencies,
  revokeToken,
  setSmtpTestDependencies,
  upsertSmtpConfig,
} from "./service.ts";

const subject = "original-admin";
const smtp = {
  defaultFromAddress: "sender@example.com",
  host: "smtp.example.com",
  name: "SMTP",
  password: "example-secret",
  port: 587,
  username: "mailer",
};

function submit({ draft }, mutation) {
  return mutateDashboardDraft(subject, draft.id, draft.revision, mutation);
}

async function startApplication() {
  const started = createDashboardDraft(subject);
  const { setup } = await submit(started, { kind: "createOwner", label: "Owner" });
  return (
    await submit(setup, {
      externalReference: " ERP-42 ",
      kind: "application",
      label: "Application",
    })
  ).setup;
}

describe("dashboard setup persistence", () => {
  let directory;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "relanto-setup-"));
    vi.stubEnv("MAILER_DB_PATH", join(directory, "mailer.sqlite"));
    vi.stubEnv("MAILER_SECRET_KEY", "test-mailer-secret-with-at-least-32-chars");
  });

  afterEach(() => {
    resetSmtpTestDependencies();
    resetDatabase();
    vi.unstubAllEnvs();
    rmSync(directory, { force: true, recursive: true });
  });

  it("starts a simple integration at SMTP and preserves its profile and credentials when expanded", async () => {
    const { group, setup } = createDashboardIntegration(subject, {
      label: " Website ",
      mode: "simple",
    });
    const { id } = setup.application;
    expect(group.label).toBe("Website");
    expect(setup.application).toMatchObject({ applicationAdminId: group.id, label: group.label });
    expect(setup).toMatchObject({ smtpConfig: null, step: "smtp", token: null });
    expect(getDashboardIntegrationMode(group.id)).toBe("simple");
    expect(listApplicationAdminTokens(group.id)).toEqual([]);
    expect(listDashboardDrafts(subject)).toEqual([]);

    setSmtpTestDependencies({
      createMailerTransport: () => ({ close: vi.fn(), verify: vi.fn() }),
      lookupSmtpHost: vi.fn().mockResolvedValue([{ address: "203.0.114.10", family: 4 }]),
    });
    const smtpSaved = await submit(setup, { input: smtp, kind: "smtp" });
    const original = await submit(smtpSaved.setup, {
      input: { label: "Sender", scopes: ["send"] },
      kind: "token",
    });

    const second = createDashboardProfile(subject, { groupId: group.id, label: "Monitoring" });
    expect(second.application).toMatchObject({ applicationAdminId: group.id, label: "Monitoring" });
    expect(second.application.id).not.toBe(id);
    expect(second).toMatchObject({ smtpConfig: null, step: "smtp", token: null });
    expect(loadDashboardDraftByApplication(subject, id)).toEqual(original.setup);
    expect(listApplicationTokensByApplication(id)).toEqual([original.setup.token]);
    expect(listApplicationAdminTokens(group.id)).toEqual([]);

    getDatabase().prepare("DELETE FROM applications WHERE id = ?").run(second.application.id);
    resetDatabase();
    expect(getDashboardIntegrationMode(group.id)).toBe("managed");
  });

  it("keeps explicitly managed integrations managed with zero or one profile and creates no credentials", () => {
    const { group, setup } = createDashboardIntegration(subject, {
      label: "Terminaro",
      mode: "managed",
    });
    expect(setup).toBeNull();
    expect(listApplications(group.id)).toEqual([]);
    expect(listApplicationAdminTokens(group.id)).toEqual([]);
    resetDatabase();
    expect(getDashboardIntegrationMode(group.id)).toBe("managed");

    const first = createDashboardProfile(subject, { groupId: group.id, label: "Customer" });
    expect(first).toMatchObject({ smtpConfig: null, step: "smtp", token: null });
    expect(listApplications(group.id).map(({ id }) => id)).toEqual([first.application.id]);
    expect(getDashboardIntegrationMode(group.id)).toBe("managed");
  });

  it("infers modes for legacy groups after migrating existing rows", () => {
    const legacy = createApplicationAdmin(subject, "systemAdmin", { label: "Legacy" });
    const profile = createApplication(subject, "systemAdmin", {
      applicationAdminId: legacy.id,
      label: "First",
    });
    getDatabase().exec("ALTER TABLE application_admins DROP COLUMN dashboard_managed");
    resetDatabase();
    expect(getDashboardIntegrationMode(legacy.id)).toBe("simple");
    expect(listApplications(legacy.id)).toEqual([profile]);

    const withProfiles = createApplicationAdmin(subject, "systemAdmin", { label: "Profiles" });
    for (const label of ["First", "Second"]) {
      createApplication(subject, "systemAdmin", { applicationAdminId: withProfiles.id, label });
    }
    expect(getDashboardIntegrationMode(withProfiles.id)).toBe("managed");

    const adminToken = createApplicationAdminToken(subject, "systemAdmin", {
      applicationAdminId: legacy.id,
      label: "Admin",
      scopes: ["manageApplications"],
    });
    revokeToken(subject, "systemAdmin", adminToken.id);
    expect(getDashboardIntegrationMode(legacy.id)).toBe("managed");
  });

  it("validates labels and rolls back profile, mode and audit changes when the SMTP draft cannot be created", () => {
    expect(() => createDashboardIntegration(subject, { label: " ", mode: "simple" })).toThrow(
      "label is required",
    );
    const database = getDatabase();
    const failDraftCreation = `
      CREATE TEMP TRIGGER fail_setup_draft BEFORE INSERT ON dashboard_setup_drafts
      BEGIN
        SELECT RAISE(ABORT, 'Setup draft could not be created');
      END
    `;
    const readAuditEvents = database.prepare("SELECT id FROM audit_logs");
    database.exec(failDraftCreation);
    expect(() => createDashboardIntegration(subject, { label: "Website", mode: "simple" })).toThrow(
      "Setup draft could not be created",
    );
    expect(listApplicationAdmins()).toEqual([]);
    expect(listApplications()).toEqual([]);
    expect(readAuditEvents.all()).toEqual([]);

    database.exec("DROP TRIGGER fail_setup_draft");
    const { group, setup } = createDashboardIntegration(subject, {
      label: "Website",
      mode: "simple",
    });
    expect(() => createDashboardProfile(subject, { groupId: group.id, label: " " })).toThrow(
      "label is required",
    );
    const originalAuditEvents = readAuditEvents.all();
    database.exec(failDraftCreation);
    expect(() => createDashboardProfile(subject, { groupId: group.id, label: "Second" })).toThrow(
      "Setup draft could not be created",
    );
    expect(listApplications(group.id).map(({ id }) => id)).toEqual([setup.application.id]);
    expect(getDashboardIntegrationMode(group.id)).toBe("simple");
    expect(readAuditEvents.all()).toEqual(originalAuditEvents);
  });

  it("scopes unattached drafts to their subject, expires them and allows any admin to resume an attached draft", async () => {
    const started = createDashboardDraft(subject);
    expect(listDashboardDrafts(subject)).toEqual([started.draft]);
    expect(loadDashboardDraft("another-admin", started.draft.id)).toBeNull();

    const { setup } = await submit(started, { kind: "createOwner", label: "Owner" });
    await expect(submit(started, { kind: "createOwner", label: "Owner" })).rejects.toThrow(
      "changed",
    );
    await expect(submit(started, { kind: "discard" })).rejects.toThrow("changed");
    expect(listApplicationAdmins()).toHaveLength(1);

    const attached = (await submit(setup, { kind: "application", label: "Application" })).setup;
    resetDatabase();
    expect(createDashboardDraft("another-admin", attached.application.id)).toEqual(attached);
    expect(listDashboardDrafts(subject)).toHaveLength(0);

    const expired = createDashboardDraft(subject);
    getDatabase()
      .prepare("UPDATE dashboard_setup_drafts SET updated_at = ? WHERE id = ?")
      .run("2000-01-01T00:00:00.000Z", expired.draft.id);
    expect(loadDashboardDraft(subject, expired.draft.id)).toBeNull();
    expect(listDashboardDrafts(subject)).toHaveLength(0);
  });

  it("starts SMTP setup for a migrated profile without an application admin", async () => {
    const admin = createApplicationAdmin(subject, "systemAdmin", { label: "Legacy owner" });
    const profile = createApplication(subject, "systemAdmin", {
      applicationAdminId: admin.id,
      label: "Legacy profile",
    });
    getDatabase()
      .prepare("UPDATE applications SET application_admin_id = NULL WHERE id = ?")
      .run(profile.id);

    const setup = createDashboardDraft(subject, profile.id);
    expect(setup.step).toBe("smtp");
    expect(setup.application.id).toBe(profile.id);
    expect(setup.draft.applicationAdminId).toBeNull();
    expect(await submit(setup, { kind: "discard" })).toEqual({ setup: null });
  });

  it("preserves the working SMTP configuration when validation fails or the config changes in flight", async () => {
    const setup = await startApplication();
    expect(setup.application.externalReference).toBe("ERP-42");
    const { id } = setup.application;
    expect(getApplicationSetupStatus(id)).toBe("smtp_missing");

    const candidate = { ...smtp, applicationId: id };
    const working = upsertSmtpConfig(subject, "systemAdmin", candidate);
    const lookupSmtpHost = vi.fn().mockResolvedValue([{ address: "203.0.114.10", family: 4 }]);
    const verify = vi.fn().mockRejectedValueOnce(new Error("Connection failed"));
    setSmtpTestDependencies({
      createMailerTransport: () => ({ close: vi.fn(), verify }),
      lookupSmtpHost,
    });

    const failed = await submit(setup, { input: { ...smtp, port: 465 }, kind: "smtp" });
    expect(failed.smtpError?.ok).toBe(false);
    expect(failed.setup.draft.smtpInput.port).toBe(465);
    expect(failed.setup.draft.smtpInput).not.toHaveProperty("password");
    expect(getSmtpConfigByApplicationId(id)).toEqual(working);

    await expect(
      submit(failed.setup, {
        input: { ...smtp, host: "smtp.new.example.com", password: undefined },
        kind: "smtp",
      }),
    ).rejects.toThrow("Re-enter the SMTP password");
    expect(lookupSmtpHost).toHaveBeenCalledTimes(1);

    verify.mockImplementationOnce(async () => {
      upsertSmtpConfig(subject, "systemAdmin", { ...candidate, port: 2525 }, working.id);
    });
    let resumed = loadDashboardDraft(subject, setup.draft.id);
    await expect(submit(resumed, { input: smtp, kind: "smtp" })).rejects.toThrow(
      "SMTP config changed during verification",
    );
    expect(getSmtpConfigByApplicationId(id).port).toBe(2525);

    verify.mockImplementationOnce(async () => {
      lockSmtpConfig(subject, "systemAdmin", working.id);
    });
    resumed = loadDashboardDraft(subject, setup.draft.id);
    await expect(submit(resumed, { input: smtp, kind: "smtp" })).rejects.toThrow(
      "SMTP config is locked",
    );
    expect(getApplicationSetupStatus(id)).toBe("smtp_unverified");
  });

  it("issues the token once and only recognizes a test marker for the effective config revision", async () => {
    const setup = await startApplication();
    const { id } = setup.application;
    setSmtpTestDependencies({
      createMailerTransport: () => ({ close: vi.fn(), verify: vi.fn() }),
      lookupSmtpHost: vi.fn().mockResolvedValue([{ address: "203.0.114.10", family: 4 }]),
    });
    const smtpSaved = await submit(setup, { input: smtp, kind: "smtp" });
    expect(smtpSaved.setup.step).toBe("token");

    const token = { input: { label: "Sender", scopes: ["send"] }, kind: "token" };
    const issued = await submit(smtpSaved.setup, token);
    expect(issued.issuedToken.clientSecret).toBeTruthy();
    await expect(submit(smtpSaved.setup, token)).rejects.toThrow("changed");
    expect(listApplicationTokensByApplication(id)).toHaveLength(1);
    expect(loadDashboardDraft(subject, setup.draft.id).token).not.toHaveProperty("clientSecret");

    expect(getApplicationSetupStatus(id)).toBe("test_pending");
    const configId = issued.setup.smtpConfig.id;
    getDatabase()
      .prepare(`INSERT INTO dashboard_test_success (application_id, config_id, config_revision)
                SELECT application_id, id, dashboard_revision FROM smtp_configs WHERE id = ?`)
      .run(configId);
    expect(getApplicationSetupStatus(id)).toBe("ready");
    upsertSmtpConfig(subject, "systemAdmin", { ...smtp, applicationId: id }, configId);
    expect(getApplicationSetupStatus(id)).toBe("ready");
    upsertSmtpConfig(subject, "systemAdmin", { ...smtp, applicationId: id, port: 2525 }, configId);
    expect(getApplicationSetupStatus(id)).toBe("test_pending");

    await submit(issued.setup, { kind: "finish" });
    expect(loadDashboardDraft(subject, setup.draft.id)).toBeNull();
    expect(getApplicationSetupStatus(id)).toBe("test_pending");
  });
});
