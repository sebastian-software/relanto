import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createDashboardDraft,
  getApplicationSetupStatus,
  listDashboardDrafts,
  loadDashboardDraft,
  mutateDashboardDraft,
} from "./dashboard-setup.ts";
import { getDatabase, resetDatabase } from "./db.ts";
import {
  getSmtpConfigByApplicationId,
  listApplicationAdmins,
  listApplicationTokensByApplication,
  lockSmtpConfig,
  resetSmtpTestDependencies,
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
