/* eslint-disable compat/compat -- Request URLs are parsed on the Node server. */
import { t } from "@palamedes/core/macro";
import {
  createApplicationTokenInputSchema,
  type CreatedApplicationToken,
  createDashboardDraft,
  type DashboardDraftMutation,
  type DashboardSetup,
  getApplicationSetupStatus,
  getDashboardIntegrationMode,
  getDashboardTestAttempt,
  getDashboardTestConfig,
  getSendRateLimitPerMinute,
  listApplicationAdmins,
  loadDashboardDraft,
  loadDashboardDraftByApplication,
  mutateDashboardDraft,
  runDashboardTestMail,
  sendMailInputSchema,
  upsertSmtpConfigInputSchema,
} from "@relanto/backend";
import { randomUUID } from "node:crypto";
import { data, redirect } from "react-router";

import { loadDashboardContext } from "./dashboard.data.server";
import { applicationCreateHref, applicationGroupHref, applicationHref } from "./dashboard.links";
import { applicationScopes, setupUrl, steps } from "./dashboard.wizard.shared";
import { requireMethod } from "./require-method";

const headers = { "Cache-Control": "no-store" };
const smtpInputSchema = upsertSmtpConfigInputSchema.omit({ applicationId: true });
const tokenInputSchema = createApplicationTokenInputSchema.omit({ applicationId: true });
const recipientSchema = sendMailInputSchema.shape.to;

type WizardActionData = { error?: string; issuedToken?: CreatedApplicationToken };

function readText(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === "string" ? value.trim() : "";
}

function readNumber(form: FormData, name: string): number | undefined {
  const value = readText(form, name);
  return value ? Number(value) : undefined;
}

function readSmtp(form: FormData, setup: DashboardSetup): DashboardDraftMutation | null {
  const input = smtpInputSchema.safeParse({
    connectionTimeoutMs: readNumber(form, "connectionTimeoutMs"),
    defaultFromAddress: readText(form, "defaultFromAddress"),
    greetingTimeoutMs: readNumber(form, "greetingTimeoutMs"),
    host: readText(form, "host"),
    minTlsVersion: readText(form, "minTlsVersion") || undefined,
    name: setup.smtpConfig?.name ?? setup.application?.label,
    password: readText(form, "password") || undefined,
    port: readNumber(form, "port"),
    requireTls: form.has("requireTls"),
    secure: form.has("secure"),
    sendRateLimitPerMinute: readNumber(form, "sendRateLimitPerMinute"),
    socketTimeoutMs: readNumber(form, "socketTimeoutMs"),
    username: readText(form, "username"),
  });
  return input.success ? { input: input.data, kind: "smtp" } : null;
}

function readToken(form: FormData): DashboardDraftMutation | null {
  const input = tokenInputSchema.safeParse({
    label: readText(form, "label"),
    retainAttachmentsDays: readNumber(form, "retainAttachmentsDays"),
    retainErrorDetailsDays: readNumber(form, "retainErrorDetailsDays"),
    retainFailedJobsDays: readNumber(form, "retainFailedJobsDays"),
    retainSentJobsDays: readNumber(form, "retainSentJobsDays"),
    scopes: applicationScopes.filter((scope) => form.has(scope)),
  });
  return input.success && input.data.scopes.includes("send")
    ? { input: input.data, kind: "token" }
    : null;
}

function readMutation(
  intent: string,
  form: FormData,
  setup: DashboardSetup,
): DashboardDraftMutation | null {
  const label = readText(form, "label");
  switch (intent) {
    case "application":
      return {
        externalReference: readText(form, "externalReference"),
        kind: "application",
        label,
      };
    case "createOwner":
      return { kind: "createOwner", label };
    case "discard":
    case "finish":
      return { kind: intent };
    case "owner": {
      const applicationAdminId = readText(form, "ownerId");
      return { applicationAdminId, kind: "owner" };
    }
    case "rotateToken":
      return setup.token ? { kind: "rotateToken", tokenId: setup.token.id } : null;
    case "smtp":
      return readSmtp(form, setup);
    case "token":
      return readToken(form);
    default:
      return null;
  }
}

function notFound(): never {
  // eslint-disable-next-line @typescript-eslint/only-throw-error -- React Router handles HTTP errors thrown as responses.
  throw new Response(null, { headers, status: 404 });
}

const newSetup: DashboardSetup = {
  application: null,
  draft: {
    applicationAdminId: null,
    applicationId: null,
    id: "",
    revision: 0,
    smtpInput: null,
    updatedAt: "",
  },
  smtpConfig: null,
  step: "owner",
  token: null,
};

function loadSetup(subject: string, search: URLSearchParams): DashboardSetup {
  const draftId = search.get("draftId");
  if (draftId !== null) {
    return loadDashboardDraft(subject, draftId) ?? notFound();
  }

  const applicationId = search.get("applicationId");
  return applicationId === null
    ? newSetup
    : (loadDashboardDraftByApplication(subject, applicationId) ?? newSetup);
}

export async function loader({ request }: { request: Request }) {
  const { locale, user } = await loadDashboardContext(request);
  const search = new URL(request.url).searchParams;
  if (!search.has("draftId") && !search.has("applicationId")) {
    return redirect(applicationCreateHref(), { headers });
  }
  const setup = loadSetup(user.oidcSubject, search);
  const requested = steps.find((step) => step === search.get("step"));
  const step =
    requested && steps.indexOf(requested) <= steps.indexOf(setup.step) ? requested : setup.step;
  const applicationId = setup.application?.id;
  return data(
    {
      attempt: applicationId === undefined ? null : getDashboardTestAttempt(applicationId),
      locale,
      owners: listApplicationAdmins(),
      recipientEmail: recipientSchema.safeParse(user.email).data ?? null,
      requestId: randomUUID(),
      setup,
      smtpRateDefault: getSendRateLimitPerMinute(),
      startApplicationId: search.get("applicationId"),
      step,
      testAccepted:
        applicationId !== undefined && getApplicationSetupStatus(applicationId) === "ready",
      testConfig: applicationId === undefined ? null : getDashboardTestConfig(applicationId),
    },
    { headers },
  );
}

function fail(error: string, status = 400) {
  return data<WizardActionData>({ error }, { headers, status });
}

function mutationError(error: unknown): string {
  switch (error instanceof Error ? error.message : undefined) {
    case "Re-enter the SMTP password to verify this configuration":
      return t`Enter the SMTP password to verify these settings.`;
    case "Setup draft has changed":
    case "Setup draft not found":
    case "SMTP config changed before testing":
    case "SMTP config changed during verification":
      return t`This setup changed in another request. Review the current step and try again.`;
    case "SMTP config is locked":
      return t`SMTP settings are locked. Unlock them in the application details to continue.`;
    case undefined:
    default:
      return t`Could not save this step. Check the entries and try again.`;
  }
}

async function submitTest(
  form: FormData,
  setup: DashboardSetup,
  user: { email?: string; oidcSubject: string },
) {
  const applicationId = setup.application?.id;
  const requestId = readText(form, "requestId");
  const recipient = recipientSchema.safeParse(user.email);
  if (!recipient.success) {
    return fail(t`Your session has no usable email address. You can skip the test.`);
  }
  if (setup.step !== "test" || applicationId === undefined || requestId.length !== 36) {
    return fail(t`Complete the remaining setup steps first.`, 409);
  }
  const configId = readText(form, "configId");
  const configRevision = readNumber(form, "configRevision");
  if (
    configId.length === 0 ||
    !Number.isSafeInteger(configRevision) ||
    configRevision === undefined
  ) {
    return fail(
      t`This setup changed in another request. Review the current step and try again.`,
      409,
    );
  }
  await runDashboardTestMail({
    actorId: user.oidcSubject,
    applicationId,
    expectedConfig: { id: configId, revision: configRevision },
    recipientEmail: recipient.data,
    requestId,
  });
  return redirect(setupUrl(setup.draft), { headers });
}

function startSetup(form: FormData, subject: string) {
  try {
    const applicationId = readText(form, "applicationId");
    if (applicationId.length === 0) return redirect(applicationCreateHref(), { headers });
    const setup = createDashboardDraft(subject, applicationId);
    return redirect(setupUrl(setup.draft), { headers });
  } catch (error) {
    return fail(mutationError(error));
  }
}

export async function action({ request }: { request: Request }) {
  requireMethod(request, "POST");
  const { user } = await loadDashboardContext(request);
  if (
    request.headers.get("origin") !==
    new URL(process.env.POCKET_ID_REDIRECT_URI ?? request.url).origin
  ) {
    return fail(t`This request must come from the dashboard.`, 403);
  }

  const form = await request.formData();
  if (form.get("intent") === "start") {
    return startSetup(form, user.oidcSubject);
  }
  const draftId = readText(form, "draftId");
  const revision = readNumber(form, "revision");
  const setup = loadDashboardDraft(user.oidcSubject, draftId);
  if (!setup || revision === undefined || setup.draft.revision !== revision) {
    return fail(
      t`This setup changed in another request. Review the current step and try again.`,
      409,
    );
  }

  try {
    return await applyMutation(form, setup, user);
  } catch (error) {
    return fail(mutationError(error));
  }
}

async function applyMutation(
  form: FormData,
  setup: DashboardSetup,
  user: { email?: string; oidcSubject: string },
) {
  const intent = readText(form, "intent");
  if (intent === "sendTest") {
    return submitTest(form, setup, user);
  }
  const mutation = readMutation(intent, form, setup);
  if (!mutation) {
    return fail(t`Check the required fields and allowed values before continuing.`);
  }
  const result = await mutateDashboardDraft(
    user.oidcSubject,
    setup.draft.id,
    setup.draft.revision,
    mutation,
  );
  if (result.smtpError) {
    return fail(
      t`SMTP verification failed. Check the settings and enter the password again if needed.`,
    );
  }
  if (result.issuedToken) {
    return data<WizardActionData>({ issuedToken: result.issuedToken }, { headers });
  }
  if (!result.setup) {
    return redirect(groupDestination(setup), { headers });
  }
  return redirect(setupUrl(result.setup.draft), { headers });
}

function groupDestination(setup: DashboardSetup): string {
  const { applicationAdminId, applicationId } = setup.draft;
  if (applicationAdminId === null)
    return applicationId === null ? "/applications" : applicationHref(applicationId);
  const groupId = applicationAdminId;
  const section = getDashboardIntegrationMode(groupId) === "managed" ? "profiles" : undefined;
  return applicationGroupHref(groupId, section);
}
