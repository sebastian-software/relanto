import BetterSqlite3 from "better-sqlite3";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Readable } from "node:stream";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  acquireAttachmentDownloadSlot,
  resetAttachmentDownloadTestDependencies,
  setAttachmentDownloadTestDependencies,
} from "./attachment-download.ts";
import { getDashboardStats } from "./dashboard-queries.ts";
import { getDatabase, resetDatabase } from "./db.ts";
import {
  authenticateAccessToken,
  canTokenAccessConfig,
  canTokenAccessJob,
  createApplication,
  createApplicationAdmin,
  createApplicationToken,
  deleteToken,
  getApplicationAdminById,
  getApplicationById,
  getDashboardTestAttempt,
  getDashboardTestConfig,
  getJobDeliveryStatus,
  getJobDeliveryStatusForToken,
  getJob,
  getJobRecipientOutcomes,
  getJobStatusView,
  getSmtpConfig,
  applyJobRetention,
  assertSafeResolvedAddress,
  deleteJob,
  enqueueMail,
  issueClientAccessToken,
  listJobDeliveryStatuses,
  listJobDeliveryStatusesForToken,
  listJobs,
  listJobStatusViews,
  pauseJob,
  listSmtpConfigs,
  processDueJobs,
  processJob,
  reclaimStuckProcessingJobs,
  renameApplication,
  renameApplicationAdmin,
  resetSmtpTestDependencies,
  resumeJob,
  retryJob,
  revokeToken,
  runDashboardTestMail,
  sendSystemAdminTestMail,
  setSmtpTestDependencies,
  submitMail,
  upsertSmtpConfig,
  validateSmtpConfig,
} from "./service.ts";

function createSendContext() {
  const admin = createApplicationAdmin("system-admin-1", "systemAdmin", {
    label: "Admin One",
  });
  const application = createApplication("system-admin-1", "systemAdmin", {
    applicationAdminId: admin.id,
    label: "App One",
  });
  const config = upsertSmtpConfig(admin.id, "applicationAdmin", {
    applicationId: application.id,
    connectionTimeoutMs: 10_000,
    defaultFromAddress: "sender@example.com",
    greetingTimeoutMs: 10_000,
    host: "smtp.example.com",
    minTlsVersion: "TLSv1.2",
    name: "Primary SMTP",
    password: "secret",
    port: 587,
    requireTls: true,
    secure: false,
    socketTimeoutMs: 20_000,
    username: "mailer@example.com",
  });
  const token = createApplicationToken("system-admin-1", "systemAdmin", {
    applicationId: application.id,
    label: "App Token",
    retainAttachmentsDays: 30,
    retainErrorDetailsDays: 30,
    retainFailedJobsDays: 30,
    retainSentJobsDays: 30,
    scopes: ["send"],
  });
  const authToken = authenticateAccessToken(
    issueClientAccessToken({
      clientId: token.clientId,
      clientSecret: token.clientSecret,
    }).accessToken,
    "send",
  );

  return { admin, application, authToken, config };
}

function enqueueTestMail(authToken, messageId) {
  return enqueueMail(
    authToken,
    {
      attachments: [],
      from: "sender@example.com",
      headers: {},
      html: "<p>Hello</p>",
      messageId,
      subject: "Subject",
      text: "Hello",
      to: "recipient@example.com",
    },
    "queued",
  );
}

describe("delivery status polling view", () => {
  let tempDir = "";

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "relanto-delivery-status-test-"));
    process.env.MAILER_DB_PATH = join(tempDir, "mailer.sqlite");
    process.env.MAILER_SECRET_KEY = "test-mailer-secret-with-at-least-32-chars";
    resetDatabase();
  });

  afterEach(() => {
    resetSmtpTestDependencies();
    resetDatabase();
    delete process.env.MAILER_DB_PATH;
    delete process.env.MAILER_SECRET_KEY;
    rmSync(tempDir, { force: true, recursive: true });
  });

  it("compares job creation instants strictly across offsets and fractional precision", () => {
    const { authToken } = createSendContext();
    const job = enqueueTestMail(authToken, "creation-window");
    const instant = "2026-11-30T23:00:00.000Z";
    getDatabase().prepare("UPDATE mail_jobs SET created_at = ? WHERE id = ?").run(instant, job.id);

    for (const list of [listJobs, listJobStatusViews]) {
      for (const bound of [instant, "2026-11-30T23:00:00Z", "2026-12-01T01:00:00+02:00"]) {
        expect(list({ createdAfter: bound })).toEqual([]);
        expect(list({ createdBefore: bound })).toEqual([]);
      }
      const window = {
        createdAfter: "2026-12-01T00:59:59.999+02:00",
        createdBefore: "2026-11-30T18:00:00.0001-05:00",
      };
      expect(list(window).map(({ id }) => id)).toEqual([job.id]);
      expect(list({ ...window, applicationId: "other" })).toEqual([]);
      expect(list({ createdAfter: window.createdBefore })).toEqual([]);
      expect(list({ createdBefore: "2026-11-30T23:00:00.0000Z" })).toEqual([]);
    }
  });

  it("rejects invalid calendar dates, invalid offsets and missing time zones", () => {
    for (const list of [listJobs, listJobStatusViews]) {
      expect(() => list({ createdBefore: "2026-02-29T12:00:00Z" })).toThrow(/createdBefore/);
      expect(() => list({ createdAfter: "2026-01-01T12:00:00+25:00" })).toThrow(/createdAfter/);
      expect(() => list({ createdAfter: "2026-01-01T12:00:00" })).toThrow(/createdAfter/);
    }
  });

  it("keeps test sends private and idempotent and counts production sends separately", async () => {
    const { application, authToken } = createSendContext();
    const sendMail = vi.fn().mockResolvedValue({ messageId: "provider-message" });
    setSmtpTestDependencies({
      createMailerTransport: () => ({ close: vi.fn(), sendMail, verify: vi.fn() }),
      lookupSmtpHost: vi.fn().mockResolvedValue([{ address: "203.0.114.42", family: 4 }]),
    });

    const input = {
      actorId: "system-admin-1",
      applicationId: application.id,
      expectedConfig: getDashboardTestConfig(application.id),
      recipientEmail: "admin@example.com",
      requestId: "first-test",
    };
    const first = await runDashboardTestMail(input);
    expect(first.status).toBe("sent");
    expect(await runDashboardTestMail(input)).toEqual(first);
    expect(getDashboardTestAttempt(application.id)).toEqual(first);
    expect(sendMail).toHaveBeenCalledTimes(1);
    expect(canTokenAccessJob(authToken, first.jobId)).toBe(false);
    expect(
      listJobStatusViews({ applicationId: application.id, excludeDashboardTests: true }),
    ).toEqual([]);
    expect(getDashboardStats().sent).toBe(0);

    const productionJob = enqueueTestMail(authToken, "dashboard-production");
    await processJob(productionJob.id);
    expect(getDashboardStats()).toMatchObject({ partial: true, sent: 1 });
    getDatabase().prepare("DELETE FROM mail_jobs WHERE id = ?").run(productionJob.id);
    expect(getDashboardStats().sent).toBe(1);
  });

  it("keeps an uncertain test visible after SMTP changes and refuses stale submissions", async () => {
    const { admin, application, config } = createSendContext();
    let signalStarted;
    const started = new Promise((resolve) => {
      signalStarted = resolve;
    });
    let finishSend;
    const sendOutcome = new Promise((resolve) => {
      finishSend = resolve;
    });
    const sendMail = vi.fn(() => {
      signalStarted();
      return sendOutcome;
    });
    setSmtpTestDependencies({
      createMailerTransport: () => ({ close: vi.fn(), sendMail, verify: vi.fn() }),
      lookupSmtpHost: vi.fn().mockResolvedValue([{ address: "203.0.114.42", family: 4 }]),
    });
    const input = {
      actorId: "system-admin-1",
      applicationId: application.id,
      expectedConfig: getDashboardTestConfig(application.id),
      recipientEmail: "admin@example.com",
      requestId: "in-flight-test",
    };

    const pending = runDashboardTestMail(input);
    await started;
    const processing = getDashboardTestAttempt(application.id);
    expect(processing.status).toBe("processing");
    await processDueJobs();
    expect(sendMail).toHaveBeenCalledTimes(1);

    upsertSmtpConfig(admin.id, "applicationAdmin", {
      ...config,
      host: "smtp-new.example.com",
      password: "new-password",
    });
    expect(getDashboardTestAttempt(application.id)).toEqual(processing);
    expect(reclaimStuckProcessingJobs()).toMatchObject({ requeued: 0, uncertain: 1 });
    expect(getDashboardTestAttempt(application.id)).toMatchObject({
      jobId: processing.jobId,
      status: "delivery_uncertain",
    });
    await expect(runDashboardTestMail({ ...input, requestId: "new-request" })).rejects.toThrow(
      "SMTP config changed before testing",
    );
    expect(await runDashboardTestMail(input)).toMatchObject({ status: "delivery_uncertain" });

    finishSend({ messageId: "late-provider-response" });
    await expect(pending).resolves.toMatchObject({ status: "sent" });
    expect(getDatabase().prepare("SELECT * FROM dashboard_test_success").all()).toEqual([]);
  });

  it("maps queued, delivered and unknown jobs to client-facing delivery status results", async () => {
    const { authToken } = createSendContext();
    const queuedJob = enqueueTestMail(authToken, "msg-delivery-queued");
    const sentJob = enqueueTestMail(authToken, "msg-delivery-sent");
    const sendMail = vi.fn().mockResolvedValue({ messageId: "provider-message-1" });
    const createTransport = vi.fn(() => ({ close: vi.fn(), sendMail, verify: vi.fn() }));
    const lookupHost = vi.fn().mockResolvedValue([{ address: "203.0.114.42", family: 4 }]);
    setSmtpTestDependencies({
      createMailerTransport: createTransport,
      lookupSmtpHost: lookupHost,
    });

    await processJob(sentJob.id);

    expect(getJobDeliveryStatus(queuedJob.id)).toMatchObject({
      deliveryStatus: "queued",
      jobId: queuedJob.id,
      jobStatus: "queued",
      terminal: false,
      updatedAt: queuedJob.updatedAt,
    });
    expect(getJobDeliveryStatus(sentJob.id)).toMatchObject({
      deliveryStatus: "delivered",
      jobId: sentJob.id,
      jobStatus: "sent",
      providerMessageId: "provider-message-1",
      terminal: true,
    });
    expect(getJobDeliveryStatus("job_missing")).toStrictEqual({
      deliveryStatus: "unknown",
      failureCategory: "expired_or_unknown",
      failureReason: "The job is unknown, expired, deleted or already purged by retention.",
      jobId: "job_missing",
      terminal: true,
    });
  });

  it("classifies terminal SMTP failures with redacted diagnostic metadata", async () => {
    const { authToken } = createSendContext();
    const sendMail = vi.fn().mockRejectedValue(
      Object.assign(new Error("Mailbox unavailable"), {
        code: "EENVELOPE",
        responseCode: 550,
      }),
    );
    const createTransport = vi.fn(() => ({ close: vi.fn(), sendMail, verify: vi.fn() }));
    const lookupHost = vi.fn().mockResolvedValue([{ address: "203.0.114.43", family: 4 }]);
    setSmtpTestDependencies({
      createMailerTransport: createTransport,
      lookupSmtpHost: lookupHost,
    });

    const job = enqueueTestMail(authToken, "msg-delivery-failed");
    await processJob(job.id);

    expect(getJobDeliveryStatus(job.id)).toMatchObject({
      deliveryStatus: "bounced",
      errorCode: "EENVELOPE",
      failureCategory: "unknown_recipient",
      jobId: job.id,
      jobStatus: "failed",
      providerResponseCode: 550,
      terminal: true,
    });
  });

  it("keeps batch results in request order, including duplicates and unknown IDs", () => {
    const { authToken } = createSendContext();
    const job = enqueueTestMail(authToken, "msg-delivery-batch");

    expect(listJobDeliveryStatuses([job.id, "job_missing", job.id])).toMatchObject([
      { deliveryStatus: "queued", jobId: job.id },
      { deliveryStatus: "unknown", jobId: "job_missing" },
      { deliveryStatus: "queued", jobId: job.id },
    ]);
  });

  it("rejects token reads for existing jobs outside the token ownership boundary", () => {
    const { authToken } = createSendContext();
    const foreign = createSendContext();
    const job = enqueueTestMail(foreign.authToken, "msg-delivery-foreign");

    expect(() => getJobDeliveryStatusForToken(authToken, job.id)).toThrow(
      "Token cannot read a job outside its ownership",
    );
    expect(() => listJobDeliveryStatusesForToken(authToken, [job.id])).toThrow(
      "Token cannot read a job outside its ownership",
    );
  });
});

describe("classifyMailerError via processJob for SMTP response codes", () => {
  let tempDir = "";

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "relanto-backend-smtp-classify-test-"));
    process.env.MAILER_DB_PATH = join(tempDir, "mailer.sqlite");
    process.env.MAILER_SECRET_KEY = "test-mailer-secret-with-at-least-32-chars";
    resetDatabase();
  });

  afterEach(() => {
    resetSmtpTestDependencies();
    resetDatabase();
    delete process.env.MAILER_DB_PATH;
    delete process.env.MAILER_SECRET_KEY;
    rmSync(tempDir, { force: true, recursive: true });
  });

  for (const responseCode of [550, 553, 501]) {
    it(`fails permanently without retrying on a ${responseCode} envelope rejection`, async () => {
      const { authToken } = createSendContext();

      const sendMail = vi.fn().mockRejectedValue(
        Object.assign(new Error("Mailbox unavailable"), {
          code: "EENVELOPE",
          responseCode,
        }),
      );
      const createTransport = vi.fn(() => ({ close: vi.fn(), sendMail, verify: vi.fn() }));
      const lookupHost = vi.fn().mockResolvedValue([{ address: "203.0.114.40", family: 4 }]);
      setSmtpTestDependencies({
        createMailerTransport: createTransport,
        lookupSmtpHost: lookupHost,
      });

      const job = enqueueTestMail(authToken, `msg-${responseCode}`);
      const processed = await processJob(job.id);

      expect(processed.status).toBe("failed");
      expect(processed.errorPermanent).toBe(true);
      expect(processed.errorCategory).toBe("content");
      expect(processed.errorCode).toBe("EENVELOPE");
      expect(processed.providerResponseCode).toBe(responseCode);
      expect(processed.retryCount).toBe(1);
      expect(processed.nextRetryAt).toBeUndefined();
      expect(sendMail).toHaveBeenCalledTimes(1);
    });
  }

  it("fails permanently on a 550 message rejection reported as EMESSAGE", async () => {
    const { authToken } = createSendContext();

    const sendMail = vi.fn().mockRejectedValue(
      Object.assign(new Error("Message content rejected"), {
        code: "EMESSAGE",
        responseCode: 550,
      }),
    );
    const createTransport = vi.fn(() => ({ close: vi.fn(), sendMail, verify: vi.fn() }));
    const lookupHost = vi.fn().mockResolvedValue([{ address: "203.0.114.41", family: 4 }]);
    setSmtpTestDependencies({
      createMailerTransport: createTransport,
      lookupSmtpHost: lookupHost,
    });

    const job = enqueueTestMail(authToken, "msg-emessage-550");
    const processed = await processJob(job.id);

    expect(processed.status).toBe("failed");
    expect(processed.errorPermanent).toBe(true);
    expect(processed.errorCategory).toBe("content");
    expect(processed.errorCode).toBe("EMESSAGE");
    expect(processed.providerResponseCode).toBe(550);
  });

  it("schedules a retry on a transient 421 response", async () => {
    const { authToken } = createSendContext();

    const sendMail = vi.fn().mockRejectedValue(
      Object.assign(new Error("Service not available"), {
        code: "EENVELOPE",
        responseCode: 421,
      }),
    );
    const createTransport = vi.fn(() => ({ close: vi.fn(), sendMail, verify: vi.fn() }));
    const lookupHost = vi.fn().mockResolvedValue([{ address: "203.0.114.42", family: 4 }]);
    setSmtpTestDependencies({
      createMailerTransport: createTransport,
      lookupSmtpHost: lookupHost,
    });

    const job = enqueueTestMail(authToken, "msg-421");
    const processed = await processJob(job.id);

    expect(processed.status).toBe("retry_scheduled");
    expect(processed.errorPermanent).toBe(false);
    expect(processed.errorCategory).toBe("network");
    expect(processed.providerResponseCode).toBe(421);
    expect(processed.nextRetryAt).toBeDefined();
  });

  for (const responseCode of [450, 451]) {
    it(`schedules a rate-limit retry on a transient ${responseCode} response`, async () => {
      const { authToken } = createSendContext();

      const sendMail = vi.fn().mockRejectedValue(
        Object.assign(new Error("Mailbox busy"), {
          code: "EENVELOPE",
          responseCode,
        }),
      );
      const createTransport = vi.fn(() => ({ close: vi.fn(), sendMail, verify: vi.fn() }));
      const lookupHost = vi.fn().mockResolvedValue([{ address: "203.0.114.43", family: 4 }]);
      setSmtpTestDependencies({
        createMailerTransport: createTransport,
        lookupSmtpHost: lookupHost,
      });

      const job = enqueueTestMail(authToken, `msg-${responseCode}`);
      const processed = await processJob(job.id);

      expect(processed.status).toBe("retry_scheduled");
      expect(processed.errorPermanent).toBe(false);
      expect(processed.errorCategory).toBe("rate_limit");
      expect(processed.providerResponseCode).toBe(responseCode);
      expect(processed.nextRetryAt).toBeDefined();
    });
  }

  it("keeps EAUTH failures classified as a permanent auth error", async () => {
    const { authToken } = createSendContext();

    const sendMail = vi.fn().mockRejectedValue(
      Object.assign(new Error("Invalid login"), {
        code: "EAUTH",
        responseCode: 535,
      }),
    );
    const createTransport = vi.fn(() => ({ close: vi.fn(), sendMail, verify: vi.fn() }));
    const lookupHost = vi.fn().mockResolvedValue([{ address: "203.0.114.44", family: 4 }]);
    setSmtpTestDependencies({
      createMailerTransport: createTransport,
      lookupSmtpHost: lookupHost,
    });

    const job = enqueueTestMail(authToken, "msg-eauth");
    const processed = await processJob(job.id);

    expect(processed.status).toBe("failed");
    expect(processed.errorPermanent).toBe(true);
    expect(processed.errorCategory).toBe("auth");
    expect(processed.errorCode).toBe("EAUTH");
  });

  it("keeps ETIMEDOUT failures classified as a transient network error", async () => {
    const { authToken } = createSendContext();

    const sendMail = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error("Connection timeout"), { code: "ETIMEDOUT" }));
    const createTransport = vi.fn(() => ({ close: vi.fn(), sendMail, verify: vi.fn() }));
    const lookupHost = vi.fn().mockResolvedValue([{ address: "203.0.114.45", family: 4 }]);
    setSmtpTestDependencies({
      createMailerTransport: createTransport,
      lookupSmtpHost: lookupHost,
    });

    const job = enqueueTestMail(authToken, "msg-etimedout");
    const processed = await processJob(job.id);

    expect(processed.status).toBe("retry_scheduled");
    expect(processed.errorPermanent).toBe(false);
    expect(processed.errorCategory).toBe("network");
    expect(processed.errorCode).toBe("ETIMEDOUT");
  });
});

describe("upsertSmtpConfig", () => {
  let tempDir = "";

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "relanto-backend-test-"));
    process.env.MAILER_DB_PATH = join(tempDir, "mailer.sqlite");
    process.env.MAILER_SECRET_KEY = "test-mailer-secret-with-at-least-32-chars";
    resetDatabase();
  });

  afterEach(() => {
    resetSmtpTestDependencies();
    resetDatabase();
    delete process.env.MAILER_DB_PATH;
    delete process.env.MAILER_SECRET_KEY;
    rmSync(tempDir, { force: true, recursive: true });
  });

  it("rejects reassigning a config to an application owned by a different application admin", () => {
    const firstAdmin = createApplicationAdmin("system-admin-1", "systemAdmin", {
      label: "Admin One",
    });
    const secondAdmin = createApplicationAdmin("system-admin-1", "systemAdmin", {
      label: "Admin Two",
    });
    const firstApplication = createApplication("system-admin-1", "systemAdmin", {
      applicationAdminId: firstAdmin.id,
      label: "App One",
    });
    const secondApplication = createApplication("system-admin-1", "systemAdmin", {
      applicationAdminId: secondAdmin.id,
      label: "App Two",
    });
    const config = upsertSmtpConfig(firstAdmin.id, "applicationAdmin", {
      applicationId: firstApplication.id,
      connectionTimeoutMs: 10_000,
      defaultFromAddress: "sender@example.com",
      greetingTimeoutMs: 10_000,
      host: "smtp.example.com",
      minTlsVersion: "TLSv1.2",
      name: "Primary SMTP",
      password: "secret",
      port: 587,
      requireTls: true,
      secure: false,
      socketTimeoutMs: 20_000,
      username: "mailer",
    });

    expect(() =>
      upsertSmtpConfig(
        firstAdmin.id,
        "applicationAdmin",
        {
          applicationId: secondApplication.id,
          connectionTimeoutMs: 10_000,
          defaultFromAddress: "sender@example.com",
          greetingTimeoutMs: 10_000,
          host: "smtp.changed.example.com",
          minTlsVersion: "TLSv1.2",
          name: "Moved SMTP",
          port: 587,
          requireTls: true,
          secure: false,
          socketTimeoutMs: 20_000,
          username: "mailer-updated",
        },
        config.id,
      ),
    ).toThrowError("Application admin cannot manage a foreign application");

    expect(getSmtpConfig(config.id).applicationId).toBe(firstApplication.id);
  });

  it("rejects reassigning a config to another application inside the same application admin boundary", () => {
    const admin = createApplicationAdmin("system-admin-1", "systemAdmin", {
      label: "Admin One",
    });
    const firstApplication = createApplication("system-admin-1", "systemAdmin", {
      applicationAdminId: admin.id,
      label: "App One",
    });
    const secondApplication = createApplication("system-admin-1", "systemAdmin", {
      applicationAdminId: admin.id,
      label: "App Two",
    });
    const config = upsertSmtpConfig(admin.id, "applicationAdmin", {
      applicationId: firstApplication.id,
      connectionTimeoutMs: 10_000,
      defaultFromAddress: "sender@example.com",
      greetingTimeoutMs: 10_000,
      host: "smtp.example.com",
      minTlsVersion: "TLSv1.2",
      name: "Primary SMTP",
      password: "secret",
      port: 587,
      requireTls: true,
      secure: false,
      socketTimeoutMs: 20_000,
      username: "mailer",
    });

    expect(() =>
      upsertSmtpConfig(
        admin.id,
        "applicationAdmin",
        {
          applicationId: secondApplication.id,
          connectionTimeoutMs: 15_000,
          defaultFromAddress: "sender@example.com",
          greetingTimeoutMs: 11_000,
          host: "smtp.changed.example.com",
          minTlsVersion: "TLSv1.3",
          name: "Primary SMTP Updated",
          port: 465,
          requireTls: true,
          secure: true,
          socketTimeoutMs: 25_000,
          username: "mailer-updated",
        },
        config.id,
      ),
    ).toThrowError("SMTP config application cannot be changed");

    expect(getSmtpConfig(config.id).applicationId).toBe(firstApplication.id);
  });

  it("allows updating a config while keeping the same application", () => {
    const admin = createApplicationAdmin("system-admin-1", "systemAdmin", {
      label: "Admin One",
    });
    const application = createApplication("system-admin-1", "systemAdmin", {
      applicationAdminId: admin.id,
      label: "App One",
    });
    const config = upsertSmtpConfig(admin.id, "applicationAdmin", {
      applicationId: application.id,
      connectionTimeoutMs: 10_000,
      defaultFromAddress: "sender@example.com",
      greetingTimeoutMs: 10_000,
      host: "smtp.example.com",
      minTlsVersion: "TLSv1.2",
      name: "Primary SMTP",
      password: "secret",
      port: 587,
      requireTls: true,
      secure: false,
      socketTimeoutMs: 20_000,
      username: "mailer",
    });

    const updated = upsertSmtpConfig(
      admin.id,
      "applicationAdmin",
      {
        applicationId: application.id,
        connectionTimeoutMs: 15_000,
        defaultFromAddress: "sender@example.com",
        greetingTimeoutMs: 11_000,
        host: "smtp.changed.example.com",
        minTlsVersion: "TLSv1.3",
        name: "Primary SMTP Updated",
        port: 465,
        requireTls: true,
        secure: true,
        socketTimeoutMs: 25_000,
        username: "mailer-updated",
      },
      config.id,
    );

    expect(updated.applicationId).toBe(application.id);
    expect(updated.applicationAdminId).toBe(admin.id);
    expect(updated.defaultFromAddress).toBe("sender@example.com");
    expect(updated.host).toBe("smtp.changed.example.com");
    expect(updated.sendRateLimitPerMinute).toBe(60);
  });

  it("persists the per-application send rate limit on create and update", () => {
    const admin = createApplicationAdmin("system-admin-1", "systemAdmin", {
      label: "Admin One",
    });
    const application = createApplication("system-admin-1", "systemAdmin", {
      applicationAdminId: admin.id,
      label: "App One",
    });
    const config = upsertSmtpConfig(admin.id, "applicationAdmin", {
      applicationId: application.id,
      connectionTimeoutMs: 10_000,
      defaultFromAddress: "sender@example.com",
      greetingTimeoutMs: 10_000,
      host: "smtp.example.com",
      minTlsVersion: "TLSv1.2",
      name: "Primary SMTP",
      password: "secret",
      port: 587,
      requireTls: true,
      secure: false,
      sendRateLimitPerMinute: 25,
      socketTimeoutMs: 20_000,
      username: "mailer",
    });

    expect(config.sendRateLimitPerMinute).toBe(25);

    const updated = upsertSmtpConfig(
      admin.id,
      "applicationAdmin",
      {
        applicationId: application.id,
        connectionTimeoutMs: 10_000,
        defaultFromAddress: "sender@example.com",
        greetingTimeoutMs: 10_000,
        host: "smtp.example.com",
        minTlsVersion: "TLSv1.2",
        name: "Primary SMTP",
        port: 587,
        requireTls: true,
        secure: false,
        sendRateLimitPerMinute: 0,
        socketTimeoutMs: 20_000,
        username: "mailer",
      },
      config.id,
    );

    expect(updated.sendRateLimitPerMinute).toBe(0);
  });

  it("rejects invalid default from addresses", () => {
    const admin = createApplicationAdmin("system-admin-1", "systemAdmin", {
      label: "Admin One",
    });
    const application = createApplication("system-admin-1", "systemAdmin", {
      applicationAdminId: admin.id,
      label: "App One",
    });

    expect(() =>
      upsertSmtpConfig(admin.id, "applicationAdmin", {
        applicationId: application.id,
        connectionTimeoutMs: 10_000,
        defaultFromAddress: "not-an-email",
        greetingTimeoutMs: 10_000,
        host: "smtp.example.com",
        minTlsVersion: "TLSv1.2",
        name: "Primary SMTP",
        password: "secret",
        port: 587,
        requireTls: true,
        secure: false,
        socketTimeoutMs: 20_000,
        username: "mailer",
      }),
    ).toThrowError("Must be a valid email address");
  });

  it("writes the actual system admin actor into audit logs for admin and application creation", () => {
    const admin = createApplicationAdmin("oidc-user-123", "systemAdmin", {
      label: "Audited Admin",
    });
    const application = createApplication("oidc-user-123", "systemAdmin", {
      applicationAdminId: admin.id,
      label: "Audited App",
    });

    const auditRows = getDatabase()
      .prepare(
        `SELECT actor_type, actor_id, action, entity_type, entity_id
         FROM audit_logs
         WHERE action IN ('application_admin.created', 'application.created')
         ORDER BY created_at ASC`,
      )
      .all()
      .map((row) => ({ ...row }));

    expect(auditRows).toStrictEqual([
      {
        action: "application_admin.created",
        actor_id: "oidc-user-123",
        actor_type: "systemAdmin",
        entity_id: admin.id,
        entity_type: "application_admin",
      },
      {
        action: "application.created",
        actor_id: "oidc-user-123",
        actor_type: "systemAdmin",
        entity_id: application.id,
        entity_type: "application",
      },
    ]);
  });
});

describe("assertSafeResolvedAddress", () => {
  it("rejects non-global IPv4 targets", () => {
    for (const address of [
      "0.0.0.0",
      "10.0.0.1",
      "100.64.0.1",
      "127.0.0.1",
      "169.254.1.10",
      "172.16.0.1",
      "192.0.2.10",
      "192.168.1.20",
      "198.18.0.1",
      "198.51.100.10",
      "203.0.113.10",
      "224.0.0.1",
      "255.255.255.255",
    ]) {
      expect(() => assertSafeResolvedAddress(address, 4)).toThrowError(
        `Non-global SMTP target is not allowed: ${address}`,
      );
    }
  });

  it("rejects non-global IPv6 targets", () => {
    for (const address of [
      "::",
      "::1",
      "::ffff:127.0.0.1",
      "2001:db8::1",
      "fc00::1",
      "fd12:3456:789a::1",
      "fe80::1",
      "ff02::1",
    ]) {
      expect(() => assertSafeResolvedAddress(address, 6)).toThrowError(
        `Non-global SMTP target is not allowed: ${address}`,
      );
    }
  });

  it("allows globally routable IPv4 and IPv6 targets", () => {
    expect(() => assertSafeResolvedAddress("8.8.8.8", 4)).not.toThrow();
    expect(() => assertSafeResolvedAddress("1.1.1.1", 4)).not.toThrow();
    expect(() => assertSafeResolvedAddress("2606:4700:4700::1111", 6)).not.toThrow();
    expect(() => assertSafeResolvedAddress("2001:4860:4860::8888", 6)).not.toThrow();
  });
});

describe("SMTP DNS rebinding protection", () => {
  let tempDir = "";

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "relanto-backend-test-"));
    process.env.MAILER_DB_PATH = join(tempDir, "mailer.sqlite");
    process.env.MAILER_SECRET_KEY = "test-mailer-secret-with-at-least-32-chars";
    resetDatabase();
  });

  afterEach(() => {
    resetSmtpTestDependencies();
    resetDatabase();
    delete process.env.MAILER_DB_PATH;
    delete process.env.MAILER_SECRET_KEY;
    rmSync(tempDir, { force: true, recursive: true });
  });

  it("binds SMTP validation to the already validated resolved address", async () => {
    const admin = createApplicationAdmin("system-admin-1", "systemAdmin", {
      label: "Admin One",
    });
    const application = createApplication("system-admin-1", "systemAdmin", {
      applicationAdminId: admin.id,
      label: "App One",
    });
    const config = upsertSmtpConfig(admin.id, "applicationAdmin", {
      applicationId: application.id,
      connectionTimeoutMs: 10_000,
      defaultFromAddress: "sender@example.com",
      greetingTimeoutMs: 10_000,
      host: "smtp.example.com",
      minTlsVersion: "TLSv1.2",
      name: "Primary SMTP",
      password: "secret",
      port: 587,
      requireTls: true,
      secure: false,
      socketTimeoutMs: 20_000,
      username: "mailer",
    });

    const verify = vi.fn().mockResolvedValue(undefined);
    const sendMail = vi.fn();
    const createTransport = vi.fn(() => ({ close: vi.fn(), sendMail, verify }));
    const lookupHost = vi.fn().mockResolvedValue([{ address: "203.0.114.10", family: 4 }]);
    setSmtpTestDependencies({
      createMailerTransport: createTransport,
      lookupSmtpHost: lookupHost,
    });

    await expect(validateSmtpConfig(config.id)).resolves.toStrictEqual({ ok: true });
    expect(lookupHost).toHaveBeenCalledWith("smtp.example.com", { all: true });
    expect(createTransport).toHaveBeenCalledWith(
      expect.objectContaining({
        host: "203.0.114.10",
        port: 587,
        tls: expect.objectContaining({
          minVersion: "TLSv1.2",
          servername: "smtp.example.com",
        }),
      }),
    );
    expect(verify).toHaveBeenCalledTimes(1);
  });

  it("retries SMTP validation with the next resolved address after a network timeout", async () => {
    const admin = createApplicationAdmin("system-admin-1", "systemAdmin", {
      label: "Admin One",
    });
    const application = createApplication("system-admin-1", "systemAdmin", {
      applicationAdminId: admin.id,
      label: "App One",
    });
    const config = upsertSmtpConfig(admin.id, "applicationAdmin", {
      applicationId: application.id,
      connectionTimeoutMs: 10_000,
      defaultFromAddress: "sender@example.com",
      greetingTimeoutMs: 10_000,
      host: "smtp.example.com",
      minTlsVersion: "TLSv1.2",
      name: "Primary SMTP",
      password: "secret",
      port: 587,
      requireTls: true,
      secure: false,
      socketTimeoutMs: 20_000,
      username: "mailer",
    });

    const firstVerify = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error("Connection timeout"), { code: "ETIMEDOUT" }));
    const secondVerify = vi.fn().mockResolvedValue(undefined);
    const createTransport = vi.fn((options) => {
      if (options.host === "2001:4860:4860::8888") {
        return { close: vi.fn(), sendMail: vi.fn(), verify: firstVerify };
      }

      return { close: vi.fn(), sendMail: vi.fn(), verify: secondVerify };
    });
    const lookupHost = vi.fn().mockResolvedValue([
      { address: "2001:4860:4860::8888", family: 6 },
      { address: "203.0.114.12", family: 4 },
    ]);
    setSmtpTestDependencies({
      createMailerTransport: createTransport,
      lookupSmtpHost: lookupHost,
    });

    await expect(validateSmtpConfig(config.id)).resolves.toStrictEqual({ ok: true });
    expect(lookupHost).toHaveBeenCalledWith("smtp.example.com", { all: true });
    expect(createTransport).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        host: "2001:4860:4860::8888",
        tls: expect.objectContaining({ servername: "smtp.example.com" }),
      }),
    );
    expect(createTransport).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        host: "203.0.114.12",
        tls: expect.objectContaining({ servername: "smtp.example.com" }),
      }),
    );
    expect(firstVerify).toHaveBeenCalledTimes(1);
    expect(secondVerify).toHaveBeenCalledTimes(1);
  });

  it("returns structured SMTP validation diagnostics for failed attempts", async () => {
    const admin = createApplicationAdmin("system-admin-1", "systemAdmin", {
      label: "Admin One",
    });
    const application = createApplication("system-admin-1", "systemAdmin", {
      applicationAdminId: admin.id,
      label: "App One",
    });
    const config = upsertSmtpConfig(admin.id, "applicationAdmin", {
      applicationId: application.id,
      connectionTimeoutMs: 10_000,
      defaultFromAddress: "sender@example.com",
      greetingTimeoutMs: 10_000,
      host: "smtp.example.com",
      minTlsVersion: "TLSv1.2",
      name: "Primary SMTP",
      password: "secret",
      port: 587,
      requireTls: true,
      secure: false,
      socketTimeoutMs: 20_000,
      username: "mailer",
    });

    const createTransport = vi.fn((options) => ({
      close: vi.fn(),
      sendMail: vi.fn(),
      verify: vi
        .fn()
        .mockRejectedValue(
          Object.assign(new Error(`Timeout ${options.host}`), { code: "ETIMEDOUT" }),
        ),
    }));
    const lookupHost = vi.fn().mockResolvedValue([
      { address: "2001:4860:4860::8888", family: 6 },
      { address: "203.0.114.12", family: 4 },
    ]);
    setSmtpTestDependencies({
      createMailerTransport: createTransport,
      lookupSmtpHost: lookupHost,
    });

    await expect(validateSmtpConfig(config.id)).resolves.toMatchObject({
      category: "network",
      code: "ETIMEDOUT",
      debug: {
        attempts: [
          {
            address: "2001:4860:4860::8888",
            code: "ETIMEDOUT",
            family: 6,
            message: "Timeout 2001:4860:4860::8888",
            outcome: "failed",
            phase: "verify",
          },
          {
            address: "203.0.114.12",
            code: "ETIMEDOUT",
            family: 4,
            message: "Timeout 203.0.114.12",
            outcome: "failed",
            phase: "verify",
          },
        ],
        host: "smtp.example.com",
        minTlsVersion: "TLSv1.2",
        port: 587,
        requireTls: true,
        resolvedTargets: ["2001:4860:4860::8888", "203.0.114.12"],
        secure: false,
      },
      message: "Timeout 203.0.114.12",
      ok: false,
    });
  });

  it("binds queued mail delivery to the already validated resolved address", async () => {
    const admin = createApplicationAdmin("system-admin-1", "systemAdmin", {
      label: "Admin One",
    });
    const application = createApplication("system-admin-1", "systemAdmin", {
      applicationAdminId: admin.id,
      label: "App One",
    });
    upsertSmtpConfig(admin.id, "applicationAdmin", {
      applicationId: application.id,
      connectionTimeoutMs: 10_000,
      defaultFromAddress: "sender@example.com",
      greetingTimeoutMs: 10_000,
      host: "smtp.example.com",
      minTlsVersion: "TLSv1.2",
      name: "Primary SMTP",
      password: "secret",
      port: 587,
      requireTls: true,
      secure: false,
      socketTimeoutMs: 20_000,
      username: "mailer",
    });
    const token = createApplicationToken("system-admin-1", "systemAdmin", {
      applicationId: application.id,
      label: "App Token",
      retainAttachmentsDays: 30,
      retainErrorDetailsDays: 30,
      retainFailedJobsDays: 30,
      retainSentJobsDays: 30,
      scopes: ["send"],
    });
    const authToken = authenticateAccessToken(
      issueClientAccessToken({
        clientId: token.clientId,
        clientSecret: token.clientSecret,
      }).accessToken,
      "send",
    );

    const verify = vi.fn();
    const sendMail = vi.fn().mockResolvedValue({ messageId: "provider-1" });
    const createTransport = vi.fn(() => ({ close: vi.fn(), sendMail, verify }));
    const lookupHost = vi.fn().mockResolvedValue([{ address: "203.0.114.20", family: 4 }]);
    setSmtpTestDependencies({
      createMailerTransport: createTransport,
      lookupSmtpHost: lookupHost,
    });

    const job = enqueueMail(
      authToken,
      {
        attachments: [],
        from: "sender@example.com",
        headers: {},
        html: "<p>Hello</p>",
        messageId: "msg-1",
        subject: "Subject",
        text: "Hello",
        to: "recipient@example.com",
      },
      "queued",
    );

    const processed = await processJob(job.id);
    expect(processed.status).toBe("sent");
    expect(lookupHost).toHaveBeenCalledWith("smtp.example.com", { all: true });
    expect(createTransport).toHaveBeenCalledWith(
      expect.objectContaining({
        host: "203.0.114.20",
        port: 587,
        tls: expect.objectContaining({
          minVersion: "TLSv1.2",
          servername: "smtp.example.com",
        }),
      }),
    );
    expect(sendMail).toHaveBeenCalledWith(
      expect.objectContaining({
        from: "sender@example.com",
        messageId: "msg-1",
        subject: "Subject",
        to: "recipient@example.com",
      }),
    );
  });

  it("uses the SMTP config default from address when the API payload omits from", () => {
    const admin = createApplicationAdmin("system-admin-1", "systemAdmin", {
      label: "Admin One",
    });
    const application = createApplication("system-admin-1", "systemAdmin", {
      applicationAdminId: admin.id,
      label: "App One",
    });
    upsertSmtpConfig(admin.id, "applicationAdmin", {
      applicationId: application.id,
      connectionTimeoutMs: 10_000,
      defaultFromAddress: "default@example.com",
      greetingTimeoutMs: 10_000,
      host: "smtp.example.com",
      minTlsVersion: "TLSv1.2",
      name: "Primary SMTP",
      password: "secret",
      port: 587,
      requireTls: true,
      secure: false,
      socketTimeoutMs: 20_000,
      username: "mailer",
    });
    const token = createApplicationToken("system-admin-1", "systemAdmin", {
      applicationId: application.id,
      label: "App Token",
      retainAttachmentsDays: 30,
      retainErrorDetailsDays: 30,
      retainFailedJobsDays: 30,
      retainSentJobsDays: 30,
      scopes: ["send"],
    });
    const authToken = authenticateAccessToken(
      issueClientAccessToken({
        clientId: token.clientId,
        clientSecret: token.clientSecret,
      }).accessToken,
      "send",
    );

    const job = enqueueMail(
      authToken,
      {
        attachments: [],
        headers: {},
        html: "<p>Hello</p>",
        messageId: "msg-fallback",
        subject: "Subject",
        text: "Hello",
        to: "recipient@example.com",
      },
      "queued",
    );

    expect(job.from).toBe("default@example.com");
  });

  it("rejects invalid explicit from addresses in the API payload", () => {
    const admin = createApplicationAdmin("system-admin-1", "systemAdmin", {
      label: "Admin One",
    });
    const application = createApplication("system-admin-1", "systemAdmin", {
      applicationAdminId: admin.id,
      label: "App One",
    });
    upsertSmtpConfig(admin.id, "applicationAdmin", {
      applicationId: application.id,
      connectionTimeoutMs: 10_000,
      defaultFromAddress: "default@example.com",
      greetingTimeoutMs: 10_000,
      host: "smtp.example.com",
      minTlsVersion: "TLSv1.2",
      name: "Primary SMTP",
      password: "secret",
      port: 587,
      requireTls: true,
      secure: false,
      socketTimeoutMs: 20_000,
      username: "mailer",
    });
    const token = createApplicationToken("system-admin-1", "systemAdmin", {
      applicationId: application.id,
      label: "App Token",
      retainAttachmentsDays: 30,
      retainErrorDetailsDays: 30,
      retainFailedJobsDays: 30,
      retainSentJobsDays: 30,
      scopes: ["send"],
    });
    const authToken = authenticateAccessToken(
      issueClientAccessToken({
        clientId: token.clientId,
        clientSecret: token.clientSecret,
      }).accessToken,
      "send",
    );

    expect(() =>
      enqueueMail(
        authToken,
        {
          attachments: [],
          from: "invalid-address",
          headers: {},
          html: "<p>Hello</p>",
          messageId: "msg-invalid-from",
          subject: "Subject",
          text: "Hello",
          to: "recipient@example.com",
        },
        "queued",
      ),
    ).toThrowError("Must be a valid email address");
  });

  it("retries queued mail delivery with the next resolved address after a network timeout", async () => {
    const admin = createApplicationAdmin("system-admin-1", "systemAdmin", {
      label: "Admin One",
    });
    const application = createApplication("system-admin-1", "systemAdmin", {
      applicationAdminId: admin.id,
      label: "App One",
    });
    upsertSmtpConfig(admin.id, "applicationAdmin", {
      applicationId: application.id,
      connectionTimeoutMs: 10_000,
      defaultFromAddress: "sender@example.com",
      greetingTimeoutMs: 10_000,
      host: "smtp.example.com",
      minTlsVersion: "TLSv1.2",
      name: "Primary SMTP",
      password: "secret",
      port: 587,
      requireTls: true,
      secure: false,
      socketTimeoutMs: 20_000,
      username: "mailer",
    });
    const token = createApplicationToken("system-admin-1", "systemAdmin", {
      applicationId: application.id,
      label: "App Token",
      retainAttachmentsDays: 30,
      retainErrorDetailsDays: 30,
      retainFailedJobsDays: 30,
      retainSentJobsDays: 30,
      scopes: ["send"],
    });
    const authToken = authenticateAccessToken(
      issueClientAccessToken({
        clientId: token.clientId,
        clientSecret: token.clientSecret,
      }).accessToken,
      "send",
    );

    const firstSendMail = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error("Connection timeout"), { code: "ETIMEDOUT" }));
    const secondSendMail = vi.fn().mockResolvedValue({ messageId: "provider-2" });
    const createTransport = vi.fn((options) => {
      if (options.host === "2001:4860:4860::8844") {
        return { close: vi.fn(), sendMail: firstSendMail, verify: vi.fn() };
      }

      return { close: vi.fn(), sendMail: secondSendMail, verify: vi.fn() };
    });
    const lookupHost = vi.fn().mockResolvedValue([
      { address: "2001:4860:4860::8844", family: 6 },
      { address: "203.0.114.22", family: 4 },
    ]);
    setSmtpTestDependencies({
      createMailerTransport: createTransport,
      lookupSmtpHost: lookupHost,
    });

    const job = enqueueMail(
      authToken,
      {
        attachments: [],
        from: "sender@example.com",
        headers: {},
        html: "<p>Hello</p>",
        messageId: "msg-2",
        subject: "Subject",
        text: "Hello",
        to: "recipient@example.com",
      },
      "queued",
    );

    const processed = await processJob(job.id);
    expect(processed.status).toBe("sent");
    expect(lookupHost).toHaveBeenCalledWith("smtp.example.com", { all: true });
    expect(createTransport).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        host: "2001:4860:4860::8844",
        tls: expect.objectContaining({ servername: "smtp.example.com" }),
      }),
    );
    expect(createTransport).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        host: "203.0.114.22",
        tls: expect.objectContaining({ servername: "smtp.example.com" }),
      }),
    );
    expect(firstSendMail).toHaveBeenCalledTimes(1);
    expect(secondSendMail).toHaveBeenCalledWith(
      expect.objectContaining({
        from: "sender@example.com",
        messageId: "msg-2",
        subject: "Subject",
        to: "recipient@example.com",
      }),
    );
  });
});

describe("sendSystemAdminTestMail", () => {
  let tempDir = "";

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "relanto-backend-test-"));
    process.env.MAILER_DB_PATH = join(tempDir, "mailer.sqlite");
    process.env.MAILER_SECRET_KEY = "test-mailer-secret-with-at-least-32-chars";
    resetDatabase();
  });

  afterEach(() => {
    resetSmtpTestDependencies();
    resetDatabase();
    delete process.env.MAILER_DB_PATH;
    delete process.env.MAILER_SECRET_KEY;
    rmSync(tempDir, { force: true, recursive: true });
  });

  it("sends a direct test mail to the signed-in system admin email", async () => {
    const admin = createApplicationAdmin("system-admin-1", "systemAdmin", {
      label: "Admin One",
    });
    const application = createApplication("system-admin-1", "systemAdmin", {
      applicationAdminId: admin.id,
      label: "App One",
    });
    const config = upsertSmtpConfig(admin.id, "applicationAdmin", {
      applicationId: application.id,
      connectionTimeoutMs: 10_000,
      defaultFromAddress: "sender@example.com",
      greetingTimeoutMs: 10_000,
      host: "smtp.example.com",
      minTlsVersion: "TLSv1.2",
      name: "Primary SMTP",
      password: "secret",
      port: 587,
      requireTls: true,
      secure: false,
      socketTimeoutMs: 20_000,
      username: "mailer@example.com",
    });

    const verify = vi.fn();
    const sendMail = vi.fn().mockResolvedValue({ messageId: "provider-1" });
    const createTransport = vi.fn(() => ({ close: vi.fn(), sendMail, verify }));
    const lookupHost = vi.fn().mockResolvedValue([{ address: "203.0.114.30", family: 4 }]);
    setSmtpTestDependencies({
      createMailerTransport: createTransport,
      lookupSmtpHost: lookupHost,
    });

    const result = await sendSystemAdminTestMail("oidc-user-123", config.id, "admin@example.com");

    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error("Expected test mail to succeed");
    }

    expect(result.job.status).toBe("sent");
    expect(lookupHost).toHaveBeenCalledWith("smtp.example.com", { all: true });
    expect(sendMail).toHaveBeenCalledWith(
      expect.objectContaining({
        from: "sender@example.com",
        subject: "Relanto SMTP test email",
        text: "This is a Relanto test email.",
        to: "admin@example.com",
      }),
    );
  });

  it("returns a classified failure when the direct test mail cannot be sent", async () => {
    const admin = createApplicationAdmin("system-admin-1", "systemAdmin", {
      label: "Admin One",
    });
    const application = createApplication("system-admin-1", "systemAdmin", {
      applicationAdminId: admin.id,
      label: "App One",
    });
    const config = upsertSmtpConfig(admin.id, "applicationAdmin", {
      applicationId: application.id,
      connectionTimeoutMs: 10_000,
      defaultFromAddress: "sender@example.com",
      greetingTimeoutMs: 10_000,
      host: "smtp.example.com",
      minTlsVersion: "TLSv1.2",
      name: "Primary SMTP",
      password: "secret",
      port: 587,
      requireTls: true,
      secure: false,
      socketTimeoutMs: 20_000,
      username: "mailer@example.com",
    });

    const verify = vi.fn();
    const sendMail = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error("Invalid login"), { code: "EAUTH" }));
    const createTransport = vi.fn(() => ({ close: vi.fn(), sendMail, verify }));
    const lookupHost = vi.fn().mockResolvedValue([{ address: "203.0.114.31", family: 4 }]);
    setSmtpTestDependencies({
      createMailerTransport: createTransport,
      lookupSmtpHost: lookupHost,
    });

    const result = await sendSystemAdminTestMail("oidc-user-123", config.id, "admin@example.com");

    expect(result).toMatchObject({
      category: "auth",
      debug: {
        attempts: [
          {
            address: "203.0.114.31",
            code: "EAUTH",
            family: 4,
            message: "Invalid login",
            outcome: "failed",
            phase: "send",
          },
        ],
        host: "smtp.example.com",
        minTlsVersion: "TLSv1.2",
        port: 587,
        requireTls: true,
        resolvedTargets: ["203.0.114.31"],
        secure: false,
      },
      message: "Invalid login",
      ok: false,
      permanent: true,
    });
  });
});

describe("renameApplicationAdmin and renameApplication", () => {
  let tempDir = "";

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "relanto-backend-rename-test-"));
    process.env.MAILER_DB_PATH = join(tempDir, "mailer.sqlite");
    process.env.MAILER_SECRET_KEY = "test-mailer-secret-with-at-least-32-chars";
    resetDatabase();
  });

  afterEach(() => {
    resetDatabase();
    delete process.env.MAILER_DB_PATH;
    delete process.env.MAILER_SECRET_KEY;
    rmSync(tempDir, { force: true, recursive: true });
  });

  it("renames an application admin and writes an audit log with previous and next labels", () => {
    const admin = createApplicationAdmin("oidc-user-rename", "systemAdmin", {
      label: "Initial Admin",
    });

    const renamed = renameApplicationAdmin("oidc-user-rename", "systemAdmin", {
      applicationAdminId: admin.id,
      label: "Updated Admin",
    });

    expect(renamed.label).toBe("Updated Admin");
    expect(getApplicationAdminById(admin.id).label).toBe("Updated Admin");

    const auditEntry = getDatabase()
      .prepare(
        `SELECT actor_type, actor_id, action, entity_type, entity_id, details_json
         FROM audit_logs
         WHERE action = 'application_admin.renamed'`,
      )
      .get();

    expect(auditEntry).toMatchObject({
      action: "application_admin.renamed",
      actor_id: "oidc-user-rename",
      actor_type: "systemAdmin",
      entity_id: admin.id,
      entity_type: "application_admin",
    });
    expect(JSON.parse(auditEntry.details_json)).toStrictEqual({
      nextLabel: "Updated Admin",
      previousLabel: "Initial Admin",
    });
  });

  it("rejects an empty label when renaming an application admin", () => {
    const admin = createApplicationAdmin("oidc-user-rename", "systemAdmin", {
      label: "Initial Admin",
    });

    expect(() =>
      renameApplicationAdmin("oidc-user-rename", "systemAdmin", {
        applicationAdminId: admin.id,
        label: "   ",
      }),
    ).toThrowError(/label is required/i);
  });

  it("throws when the application admin does not exist", () => {
    expect(() =>
      renameApplicationAdmin("oidc-user-rename", "systemAdmin", {
        applicationAdminId: "appadm_missing",
        label: "Updated Admin",
      }),
    ).toThrowError("Application admin not found");
  });

  it("renames an application and writes an audit log with previous and next labels", () => {
    const admin = createApplicationAdmin("oidc-user-rename", "systemAdmin", {
      label: "Renaming Admin",
    });
    const application = createApplication("oidc-user-rename", "systemAdmin", {
      applicationAdminId: admin.id,
      label: "Initial App",
    });

    const renamed = renameApplication("oidc-user-rename", "systemAdmin", {
      applicationId: application.id,
      label: "Updated App",
    });

    expect(renamed.label).toBe("Updated App");
    expect(getApplicationById(application.id).label).toBe("Updated App");

    const auditEntry = getDatabase()
      .prepare(
        `SELECT actor_type, actor_id, action, entity_type, entity_id, details_json
         FROM audit_logs
         WHERE action = 'application.renamed'`,
      )
      .get();

    expect(auditEntry).toMatchObject({
      action: "application.renamed",
      actor_id: "oidc-user-rename",
      actor_type: "systemAdmin",
      entity_id: application.id,
      entity_type: "application",
    });
    expect(JSON.parse(auditEntry.details_json)).toStrictEqual({
      nextLabel: "Updated App",
      previousLabel: "Initial App",
    });
  });

  it("rejects an empty label when renaming an application", () => {
    const admin = createApplicationAdmin("oidc-user-rename", "systemAdmin", {
      label: "Renaming Admin",
    });
    const application = createApplication("oidc-user-rename", "systemAdmin", {
      applicationAdminId: admin.id,
      label: "Initial App",
    });

    expect(() =>
      renameApplication("oidc-user-rename", "systemAdmin", {
        applicationId: application.id,
        label: "",
      }),
    ).toThrowError(/label is required/i);
  });

  it("throws when the application does not exist", () => {
    expect(() =>
      renameApplication("oidc-user-rename", "systemAdmin", {
        applicationId: "app_missing",
        label: "Updated App",
      }),
    ).toThrowError("Application not found");
  });
});

describe("list endpoint ownership filtering (no N+1)", () => {
  let tempDir = "";

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "relanto-backend-test-"));
    process.env.MAILER_DB_PATH = join(tempDir, "mailer.sqlite");
    process.env.MAILER_SECRET_KEY = "test-mailer-secret-with-at-least-32-chars";
    resetDatabase();
  });

  afterEach(() => {
    resetSmtpTestDependencies();
    resetDatabase();
    delete process.env.MAILER_DB_PATH;
    delete process.env.MAILER_SECRET_KEY;
    rmSync(tempDir, { force: true, recursive: true });
  });

  // Builds an application admin owning one application + config, an application (send) token,
  // and one enqueued job for that application.
  function createOwnerContext(label) {
    const admin = createApplicationAdmin("system-admin-1", "systemAdmin", {
      label: `Admin ${label}`,
    });
    const application = createApplication("system-admin-1", "systemAdmin", {
      applicationAdminId: admin.id,
      label: `App ${label}`,
    });
    const config = upsertSmtpConfig(admin.id, "applicationAdmin", {
      applicationId: application.id,
      connectionTimeoutMs: 10_000,
      defaultFromAddress: "sender@example.com",
      greetingTimeoutMs: 10_000,
      host: "smtp.example.com",
      minTlsVersion: "TLSv1.2",
      name: `SMTP ${label}`,
      password: "secret",
      port: 587,
      requireTls: true,
      secure: false,
      socketTimeoutMs: 20_000,
      username: "mailer@example.com",
    });
    const token = createApplicationToken("system-admin-1", "systemAdmin", {
      applicationId: application.id,
      label: `Token ${label}`,
      retainAttachmentsDays: 30,
      retainErrorDetailsDays: 30,
      retainFailedJobsDays: 30,
      retainSentJobsDays: 30,
      scopes: ["send"],
    });
    const authToken = authenticateAccessToken(
      issueClientAccessToken({
        clientId: token.clientId,
        clientSecret: token.clientSecret,
      }).accessToken,
      "send",
    );
    const job = enqueueTestMail(authToken, `msg-${label}`);

    return { admin, application, config, job };
  }

  // Mirrors the loader's ownership filter for the api.configs list endpoint.
  function configFiltersFor(authToken) {
    return {
      applicationAdminId:
        authToken.kind === "applicationAdmin" ? authToken.applicationAdminId : undefined,
      configId: authToken.kind === "application" ? authToken.configId : undefined,
    };
  }

  // Mirrors the loader's ownership filter for the api.jobs list endpoint.
  function jobFiltersFor(authToken) {
    return {
      applicationAdminId:
        authToken.kind === "applicationAdmin" ? authToken.applicationAdminId : undefined,
      applicationId: authToken.kind === "application" ? authToken.applicationId : undefined,
    };
  }

  it("returns configs for every token kind identically to per-element ownership filtering", () => {
    const owner = createOwnerContext("A");
    const foreign = createOwnerContext("B");

    const adminToken = {
      applicationAdminId: owner.admin.id,
      clientId: "client-admin",
      kind: "applicationAdmin",
      scopes: ["manageApplications"],
      tokenId: "admtok-a",
    };
    const applicationToken = {
      applicationId: owner.application.id,
      clientId: "client-app",
      configId: owner.config.id,
      kind: "application",
      scopes: ["manageApplications"],
      tokenId: "apptok-a",
    };

    // System admin: sees every config.
    const allConfigIds = listSmtpConfigs()
      .map((config) => config.id)
      .sort();
    expect(allConfigIds).toStrictEqual([owner.config.id, foreign.config.id].sort());

    // Application admin: only own application's config, never the foreign one.
    const adminConfigIds = listSmtpConfigs(configFiltersFor(adminToken)).map((config) => config.id);
    expect(adminConfigIds).toStrictEqual([owner.config.id]);
    expect(adminConfigIds).not.toContain(foreign.config.id);
    expect(adminConfigIds).toStrictEqual(
      listSmtpConfigs()
        .filter((config) => canTokenAccessConfig(adminToken, config.id))
        .map((config) => config.id),
    );

    // Application token: only its own config.
    const applicationConfigIds = listSmtpConfigs(configFiltersFor(applicationToken)).map(
      (config) => config.id,
    );
    expect(applicationConfigIds).toStrictEqual([owner.config.id]);
    expect(applicationConfigIds).toStrictEqual(
      listSmtpConfigs()
        .filter((config) => canTokenAccessConfig(applicationToken, config.id))
        .map((config) => config.id),
    );
  });

  it("returns jobs for every token kind identically to per-element ownership filtering", () => {
    const owner = createOwnerContext("A");
    const foreign = createOwnerContext("B");

    const adminToken = {
      applicationAdminId: owner.admin.id,
      clientId: "client-admin",
      kind: "applicationAdmin",
      scopes: ["readStatus"],
      tokenId: "admtok-a",
    };
    const applicationToken = {
      applicationId: owner.application.id,
      clientId: "client-app",
      configId: owner.config.id,
      kind: "application",
      scopes: ["readStatus"],
      tokenId: "apptok-a",
    };

    // System admin: sees every job.
    const allJobIds = listJobStatusViews()
      .map((job) => job.id)
      .sort();
    expect(allJobIds).toStrictEqual([owner.job.id, foreign.job.id].sort());

    // Application admin: only own application's jobs, never the foreign one.
    const adminJobIds = listJobStatusViews(jobFiltersFor(adminToken)).map((job) => job.id);
    expect(adminJobIds).toStrictEqual([owner.job.id]);
    expect(adminJobIds).not.toContain(foreign.job.id);
    expect(adminJobIds).toStrictEqual(
      listJobStatusViews()
        .filter((job) => canTokenAccessJob(adminToken, job.id))
        .map((job) => job.id),
    );

    // Application token: only its own application's jobs.
    const applicationJobIds = listJobStatusViews(jobFiltersFor(applicationToken)).map(
      (job) => job.id,
    );
    expect(applicationJobIds).toStrictEqual([owner.job.id]);
    expect(applicationJobIds).toStrictEqual(
      listJobStatusViews()
        .filter((job) => canTokenAccessJob(applicationToken, job.id))
        .map((job) => job.id),
    );
  });
});

describe("manual retry, resume, and SMTP transport lifecycle", () => {
  let tempDir = "";

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "relanto-backend-retry-test-"));
    process.env.MAILER_DB_PATH = join(tempDir, "mailer.sqlite");
    process.env.MAILER_SECRET_KEY = "test-mailer-secret-with-at-least-32-chars";
    resetDatabase();
  });

  afterEach(() => {
    resetSmtpTestDependencies();
    resetDatabase();
    delete process.env.MAILER_DB_PATH;
    delete process.env.MAILER_SECRET_KEY;
    rmSync(tempDir, { force: true, recursive: true });
  });

  it("resets retry_count to 0 on a manual retry so the backoff restarts", () => {
    const { authToken } = createSendContext();
    const job = enqueueTestMail(authToken, "msg-manual-retry");

    getDatabase()
      .prepare("UPDATE mail_jobs SET status = ?, retry_count = ? WHERE id = ?")
      .run("delivery_uncertain", 5, job.id);
    expect(getJob(job.id).retryCount).toBe(5);

    const retried = retryJob("system-admin-1", "systemAdmin", job.id);

    expect(retried.status).toBe("queued");
    expect(retried.retryCount).toBe(0);
    expect(retried.nextRetryAt).toBeUndefined();
  });

  it("preserves the accumulated retry_count when resuming a paused job", () => {
    const { authToken } = createSendContext();
    const job = enqueueTestMail(authToken, "msg-resume");

    getDatabase()
      .prepare("UPDATE mail_jobs SET status = ?, retry_count = ? WHERE id = ?")
      .run("paused", 3, job.id);

    const resumed = resumeJob("system-admin-1", "systemAdmin", job.id);

    expect(resumed.status).toBe("queued");
    expect(resumed.retryCount).toBe(3);
  });

  it("closes the SMTP transport after a successful send", async () => {
    const { authToken } = createSendContext();
    const close = vi.fn();
    const sendMail = vi.fn().mockResolvedValue({ messageId: "provider-close-1" });
    const createTransport = vi.fn(() => ({ close, sendMail, verify: vi.fn() }));
    const lookupHost = vi.fn().mockResolvedValue([{ address: "203.0.114.60", family: 4 }]);
    setSmtpTestDependencies({
      createMailerTransport: createTransport,
      lookupSmtpHost: lookupHost,
    });

    const job = enqueueTestMail(authToken, "msg-close-ok");
    const processed = await processJob(job.id);

    expect(processed.status).toBe("sent");
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("closes the SMTP transport even when the send fails", async () => {
    const { authToken } = createSendContext();
    const close = vi.fn();
    const sendMail = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error("Connection timeout"), { code: "ETIMEDOUT" }));
    const createTransport = vi.fn(() => ({ close, sendMail, verify: vi.fn() }));
    const lookupHost = vi.fn().mockResolvedValue([{ address: "203.0.114.61", family: 4 }]);
    setSmtpTestDependencies({
      createMailerTransport: createTransport,
      lookupSmtpHost: lookupHost,
    });

    const job = enqueueTestMail(authToken, "msg-close-fail");
    await processJob(job.id);

    expect(close).toHaveBeenCalledTimes(1);
  });
});

describe("database read boundary validation (Zod)", () => {
  let tempDir = "";

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "relanto-backend-boundary-test-"));
    process.env.MAILER_DB_PATH = join(tempDir, "mailer.sqlite");
    process.env.MAILER_SECRET_KEY = "test-mailer-secret-with-at-least-32-chars";
    resetDatabase();
  });

  afterEach(() => {
    resetSmtpTestDependencies();
    resetDatabase();
    delete process.env.MAILER_DB_PATH;
    delete process.env.MAILER_SECRET_KEY;
    rmSync(tempDir, { force: true, recursive: true });
  });

  it("rejects a mail job whose stored attachments JSON violates the schema", () => {
    const { authToken } = createSendContext();
    const job = enqueueTestMail(authToken, "msg-bad-attachments");

    getDatabase()
      .prepare("UPDATE mail_jobs SET attachments_json = ? WHERE id = ?")
      .run(JSON.stringify([{ filename: "missing-content" }]), job.id);

    expect(() => getJob(job.id)).toThrow();
  });

  it("rejects a mail job whose stored headers JSON is not a string map", () => {
    const { authToken } = createSendContext();
    const job = enqueueTestMail(authToken, "msg-bad-headers");

    getDatabase()
      .prepare("UPDATE mail_jobs SET headers_json = ? WHERE id = ?")
      .run(JSON.stringify({ "X-Test": 42 }), job.id);

    expect(() => getJob(job.id)).toThrow();
  });

  it("rejects a mail job whose stored error_category is unknown", () => {
    const { authToken } = createSendContext();
    const job = enqueueTestMail(authToken, "msg-bad-category");

    getDatabase()
      .prepare("UPDATE mail_jobs SET error_category = ? WHERE id = ?")
      .run("not-a-real-category", job.id);

    expect(() => getJob(job.id)).toThrow();
  });

  it("rejects an SMTP config whose stored min_tls_version is invalid", () => {
    const { config } = createSendContext();

    getDatabase()
      .prepare("UPDATE smtp_configs SET min_tls_version = ? WHERE id = ?")
      .run("TLSv9.9", config.id);

    expect(() => getSmtpConfig(config.id)).toThrow();
  });

  it("round-trips a mail job with valid stored attachments", () => {
    const { authToken } = createSendContext();
    const job = enqueueMail(
      authToken,
      {
        attachments: [
          {
            contentBase64: Buffer.from("hello world").toString("base64"),
            contentType: "text/plain",
            filename: "hello.txt",
          },
        ],
        from: "sender@example.com",
        headers: { "X-Test": "value" },
        html: "<p>Hello</p>",
        messageId: "msg-valid-attachments",
        subject: "Subject",
        text: "Hello",
        to: "recipient@example.com",
      },
      "queued",
    );

    const stored = getJob(job.id);

    expect(stored.attachments).toHaveLength(1);
    expect(stored.attachments[0].filename).toBe("hello.txt");
    expect(stored.attachments[0].contentDisposition).toBe("attachment");
    expect(stored.headers).toStrictEqual({ "X-Test": "value" });
  });
});

describe("authenticateAccessToken with a non-writable database", () => {
  let tempDir;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "relanto-auth-readonly-test-"));
    process.env.MAILER_DB_PATH = join(tempDir, "mailer.sqlite");
    process.env.MAILER_SECRET_KEY = "test-mailer-secret-with-at-least-32-chars";
    resetDatabase();
  });

  afterEach(() => {
    resetDatabase();
    delete process.env.MAILER_DB_PATH;
    delete process.env.MAILER_SECRET_KEY;
    rmSync(tempDir, { force: true, recursive: true });
  });

  it("still authenticates when the best-effort last_used_at write fails", () => {
    const { application } = createSendContext();
    // Issue a fresh access token to authenticate against the read-only database.
    const token = createApplicationToken("system-admin-1", "systemAdmin", {
      applicationId: application.id,
      label: "Read Token",
      retainAttachmentsDays: 30,
      retainErrorDetailsDays: 30,
      retainFailedJobsDays: 30,
      retainSentJobsDays: 30,
      scopes: ["send"],
    });
    const accessToken = issueClientAccessToken({
      clientId: token.clientId,
      clientSecret: token.clientSecret,
    }).accessToken;

    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    // `query_only` makes every write throw "attempt to write a readonly database"
    // while reads keep working, exactly like the production read-only database.
    getDatabase().pragma("query_only = true");

    try {
      const authenticated = authenticateAccessToken(accessToken, "send");

      expect(authenticated.tokenId).toBe(token.id);
      expect(authenticated.scopes).toContain("send");
      expect(consoleError).toHaveBeenCalledWith(
        expect.stringContaining("failed to update last_used_at"),
      );
    } finally {
      getDatabase().pragma("query_only = false");
      consoleError.mockRestore();
    }
  });
});

describe("submitMail with attachments referenced by URL", () => {
  const PUBLIC_ADDRESS = "93.184.216.34";
  let tempDir = "";

  function createFakeRequest(createResponse) {
    const request = new EventEmitter();

    request.destroy = () => request;
    request.end = () => {
      queueMicrotask(() => {
        const socket = new EventEmitter();

        request.emit("socket", socket);
        socket.emit("secureConnect");
        request.emit("response", createResponse());
      });

      return request;
    };

    return request;
  }

  function createFakeResponse(content, statusCode = 200) {
    return Object.assign(Readable.from([Buffer.from(content)], { objectMode: true }), {
      complete: true,
      headers: { "transfer-encoding": "chunked" },
      statusCode,
    });
  }

  // `files` maps a request path to its content. Unknown paths answer with HTTP 404.
  function installDownloadFakes(files) {
    const lookup = vi.fn(async () => [{ address: PUBLIC_ADDRESS }]);
    const transport = vi.fn((options) =>
      createFakeRequest(() => {
        const [path] = options.path.split("?");

        return path in files ? createFakeResponse(files[path]) : createFakeResponse("", 404);
      }),
    );

    setAttachmentDownloadTestDependencies({
      lookupAttachmentHost: lookup,
      requestAttachment: transport,
    });

    return { lookup, transport };
  }

  // A lookup that answers only when the test says so. It makes a download pause.
  function createPausedLookup() {
    const waiting = [];
    const started = [];
    const lookup = vi.fn(
      async () =>
        new Promise((resolve) => {
          waiting.push(() => {
            resolve([{ address: PUBLIC_ADDRESS }]);
          });
          for (const notify of started.splice(0)) {
            notify();
          }
        }),
    );

    return {
      lookup,
      release: () => {
        for (const answer of waiting.splice(0)) {
          answer();
        }
      },
      waitUntil: async (count) => {
        while (waiting.length < count) {
          await new Promise((resolve) => {
            started.push(resolve);
          });
        }
      },
    };
  }

  function mail(attachments, overrides = {}) {
    return {
      attachments,
      from: "sender@example.com",
      headers: {},
      html: "<p>Hello</p>",
      messageId: "msg-url",
      subject: "Subject",
      text: "Hello",
      to: "recipient@example.com",
      ...overrides,
    };
  }

  function urlEntry(path, overrides = {}) {
    return {
      contentType: "application/pdf",
      filename: "report.pdf",
      url: `https://files.example.com${path}?X-Signature=s3cr3t`,
      ...overrides,
    };
  }

  function createSmtpDouble(sendMail) {
    setSmtpTestDependencies({
      createMailerTransport: () => ({ close: vi.fn(), sendMail, verify: vi.fn() }),
      lookupSmtpHost: vi.fn().mockResolvedValue([{ address: "203.0.114.42", family: 4 }]),
    });
  }

  function createExtraToken(application, retainAttachmentsDays = 30) {
    const token = createApplicationToken("system-admin-1", "systemAdmin", {
      applicationId: application.id,
      label: "Revocable Token",
      retainAttachmentsDays,
      retainErrorDetailsDays: 30,
      retainFailedJobsDays: 30,
      retainSentJobsDays: 30,
      scopes: ["send"],
    });
    const { accessToken } = issueClientAccessToken({
      clientId: token.clientId,
      clientSecret: token.clientSecret,
    });

    return { accessToken, authToken: authenticateAccessToken(accessToken, "send"), token };
  }

  function countJobs() {
    return getDatabase().prepare("SELECT COUNT(*) AS count FROM mail_jobs").get().count;
  }

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "relanto-submit-mail-test-"));
    process.env.MAILER_DB_PATH = join(tempDir, "mailer.sqlite");
    process.env.MAILER_SECRET_KEY = "test-mailer-secret-with-at-least-32-chars";
    resetDatabase();
  });

  afterEach(() => {
    resetAttachmentDownloadTestDependencies();
    resetSmtpTestDependencies();
    // The reset keeps held slots: every test must have settled its downloads.
    const slots = [
      acquireAttachmentDownloadSlot("guard-a"),
      acquireAttachmentDownloadSlot("guard-a"),
      acquireAttachmentDownloadSlot("guard-b"),
      acquireAttachmentDownloadSlot("guard-b"),
    ];

    expect(() => acquireAttachmentDownloadSlot("guard-c")).toThrowError(
      expect.objectContaining({ code: "saturated" }),
    );

    for (const slot of slots) {
      slot.release();
    }

    resetDatabase();
    delete process.env.MAILER_DB_PATH;
    delete process.env.MAILER_SECRET_KEY;
    rmSync(tempDir, { force: true, recursive: true });
  });

  it("hands the stored snapshot to SMTP and to every retry after the URL has expired", async () => {
    const { authToken } = createSendContext();
    const fakes = installDownloadFakes({ "/report.pdf": "pdf-content" });
    const sendMail = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error("Connection timeout"), { code: "ETIMEDOUT" }))
      .mockResolvedValue({ messageId: "provider-1" });

    createSmtpDouble(sendMail);

    const job = await submitMail(
      authToken,
      mail([
        urlEntry("/report.pdf", { cid: "doc", contentDisposition: "inline" }),
        {
          contentBase64: Buffer.from("inline-content").toString("base64"),
          contentType: "text/plain",
          filename: "note.txt",
        },
      ]),
      "queued",
    );

    expect(job.status).toBe("queued");
    expect(fakes.transport).toHaveBeenCalledTimes(1);
    expect(sendMail).not.toHaveBeenCalled();

    // The storage URL has expired from now on: any further fetch would fail.
    const expired = installDownloadFakes({});

    expect((await processJob(job.id)).status).toBe("retry_scheduled");
    getDatabase()
      .prepare("UPDATE mail_jobs SET next_retry_at = ? WHERE id = ?")
      .run("2000-01-01T00:00:00.000Z", job.id);
    expect((await processJob(job.id)).status).toBe("sent");

    const expectedAttachments = [
      {
        cid: "doc",
        content: Buffer.from("pdf-content"),
        contentDisposition: "inline",
        contentType: "application/pdf",
        filename: "report.pdf",
      },
      {
        cid: undefined,
        content: Buffer.from("inline-content"),
        contentDisposition: "attachment",
        contentType: "text/plain",
        filename: "note.txt",
      },
    ];

    expect(sendMail).toHaveBeenCalledTimes(2);
    expect(sendMail.mock.calls[0][0].attachments).toStrictEqual(expectedAttachments);
    expect(sendMail.mock.calls[1][0].attachments).toStrictEqual(expectedAttachments);
    expect(expired.lookup).not.toHaveBeenCalled();
    expect(expired.transport).not.toHaveBeenCalled();
  });

  it("creates a direct job with the resolved content and makes no SMTP call before the caller processes it", async () => {
    const { authToken } = createSendContext();

    installDownloadFakes({ "/report.pdf": "direct-content" });
    const sendMail = vi.fn().mockResolvedValue({ messageId: "provider-direct" });

    createSmtpDouble(sendMail);

    const job = await submitMail(authToken, mail([urlEntry("/report.pdf")]), "direct");

    expect(job.deliveryMode).toBe("direct");
    expect(job.attachments[0].contentBase64).toBe(Buffer.from("direct-content").toString("base64"));
    expect(sendMail).not.toHaveBeenCalled();

    expect((await processJob(job.id)).status).toBe("sent");
    expect(sendMail.mock.calls[0][0].attachments[0].content).toStrictEqual(
      Buffer.from("direct-content"),
    );
  });

  it("makes no SMTP call and creates no job when a download fails in either delivery mode", async () => {
    const { authToken } = createSendContext();

    installDownloadFakes({ "/report.pdf": "pdf-content" });
    const sendMail = vi.fn().mockResolvedValue({ messageId: "never" });

    createSmtpDouble(sendMail);

    for (const mode of ["queued", "direct"]) {
      await expect(
        submitMail(
          authToken,
          mail([urlEntry("/report.pdf"), urlEntry("/missing.pdf")], { messageId: `msg-${mode}` }),
          mode,
        ),
      ).rejects.toMatchObject({ attachmentIndex: 1, code: "invalid_response" });
    }

    expect(countJobs()).toBe(0);
    expect(await processDueJobs()).toStrictEqual([]);
    expect(sendMail).not.toHaveBeenCalled();
  });

  it("exposes only metadata of a resolved attachment in the status view", async () => {
    const { authToken } = createSendContext();

    installDownloadFakes({ "/report.pdf": "pdf-content" });

    const job = await submitMail(authToken, mail([urlEntry("/report.pdf")]), "queued");
    const serialized = JSON.stringify(getJobStatusView(job.id));

    expect(serialized).toContain("report.pdf");
    expect(serialized).not.toContain(Buffer.from("pdf-content").toString("base64"));
    expect(serialized).not.toContain("files.example.com");
    expect(serialized).not.toContain("s3cr3t");
  });

  describe("idempotency", () => {
    it("replays an existing job without a download, a slot or a validation of the new URLs", async () => {
      const { authToken } = createSendContext();
      const fakes = installDownloadFakes({ "/report.pdf": "pdf-content" });
      const first = await submitMail(
        authToken,
        mail([urlEntry("/report.pdf")], { idempotencyKey: "key-1" }),
        "queued",
      );

      expect(fakes.transport).toHaveBeenCalledTimes(1);

      // The URL is gone, and the process cannot take any download.
      const expired = installDownloadFakes({});
      const held = [
        acquireAttachmentDownloadSlot(authToken.applicationId),
        acquireAttachmentDownloadSlot(authToken.applicationId),
      ];

      try {
        for (const mode of ["queued", "direct"]) {
          const replay = await submitMail(
            authToken,
            mail([urlEntry("/report.pdf"), urlEntry("/other.pdf")], { idempotencyKey: "key-1" }),
            mode,
          );

          expect(replay).toStrictEqual(first);
        }
      } finally {
        for (const slot of held) {
          slot.release();
        }
      }

      expect(expired.lookup).not.toHaveBeenCalled();
      expect(expired.transport).not.toHaveBeenCalled();
      expect(countJobs()).toBe(1);
    });

    it("creates one job from the same key for a URL and a Base64-only submission", async () => {
      const { authToken } = createSendContext();

      installDownloadFakes({ "/report.pdf": "pdf-content" });

      const first = await submitMail(
        authToken,
        mail([urlEntry("/report.pdf")], { idempotencyKey: "key-mixed" }),
        "queued",
      );
      const second = await submitMail(
        authToken,
        mail([], { idempotencyKey: "key-mixed" }),
        "queued",
      );

      expect(second.id).toBe(first.id);
      expect(countJobs()).toBe(1);
    });

    it("downloads again once a job with the key was deleted", async () => {
      const { authToken } = createSendContext();
      const fakes = installDownloadFakes({ "/report.pdf": "pdf-content" });
      const first = await submitMail(
        authToken,
        mail([urlEntry("/report.pdf")], { idempotencyKey: "key-deleted" }),
        "queued",
      );

      deleteJob("system-admin-1", "systemAdmin", first.id);
      const second = await submitMail(
        authToken,
        mail([urlEntry("/report.pdf")], { idempotencyKey: "key-deleted" }),
        "queued",
      );

      expect(second.id).not.toBe(first.id);
      expect(fakes.transport).toHaveBeenCalledTimes(2);
    });

    it("lets a retry with the same key succeed after a failed fetch", async () => {
      const { authToken } = createSendContext();

      installDownloadFakes({});
      await expect(
        submitMail(
          authToken,
          mail([urlEntry("/report.pdf")], { idempotencyKey: "key-retry" }),
          "queued",
        ),
      ).rejects.toMatchObject({ code: "invalid_response" });
      expect(countJobs()).toBe(0);

      installDownloadFakes({ "/report.pdf": "now-available" });
      const job = await submitMail(
        authToken,
        mail([urlEntry("/report.pdf")], { idempotencyKey: "key-retry" }),
        "queued",
      );

      expect(job.idempotencyKey).toBe("key-retry");
      expect(job.attachments[0].contentBase64).toBe(
        Buffer.from("now-available").toString("base64"),
      );
      expect(countJobs()).toBe(1);
    });

    it("produces one job for two concurrent submissions with the same key", async () => {
      const { authToken } = createSendContext();
      const paused = createPausedLookup();

      installDownloadFakes({ "/report.pdf": "pdf-content" });
      setAttachmentDownloadTestDependencies({ lookupAttachmentHost: paused.lookup });

      const first = submitMail(
        authToken,
        mail([urlEntry("/report.pdf")], { idempotencyKey: "key-race" }),
        "queued",
      );
      const second = submitMail(
        authToken,
        mail([urlEntry("/report.pdf")], { idempotencyKey: "key-race" }),
        "queued",
      );

      await paused.waitUntil(2);
      expect(countJobs()).toBe(0);
      paused.release();

      const [firstJob, secondJob] = await Promise.all([first, second]);

      expect(secondJob.id).toBe(firstJob.id);
      expect(countJobs()).toBe(1);
    });

    it("returns the job of a concurrent submission with the same key instead of its own failed download", async () => {
      const { authToken } = createSendContext();
      const paused = createPausedLookup();

      // The URL answers with HTTP 404, so the paused download fails once it resumes.
      installDownloadFakes({});
      setAttachmentDownloadTestDependencies({ lookupAttachmentHost: paused.lookup });

      const pending = submitMail(
        authToken,
        mail([urlEntry("/missing.pdf")], { idempotencyKey: "key-failed-download" }),
        "queued",
      );

      await paused.waitUntil(1);
      const winner = await submitMail(
        authToken,
        mail([], { idempotencyKey: "key-failed-download" }),
        "queued",
      );

      paused.release();

      await expect(pending).resolves.toStrictEqual(winner);
      expect(countJobs()).toBe(1);
    });

    it("returns the winning job when another writer takes the key between the lookup and the insert", async () => {
      const { application, authToken, config } = createSendContext();

      installDownloadFakes({ "/report.pdf": "pdf-content" });

      const database = getDatabase();
      let configReads = 0;
      let isCompetitorInserted = false;

      // The unique index can only be hit when a second connection commits after the last
      // lookup of the submission. Reading the application label of the SMTP config is the
      // last step before the insert, so the hook inserts the competing job there.
      database.function("relanto_competing_insert", () => {
        configReads += 1;

        if (configReads === 2) {
          const competitor = new BetterSqlite3(process.env.MAILER_DB_PATH);

          try {
            competitor
              .prepare(
                `INSERT INTO mail_jobs (
                  id, application_id, config_id, idempotency_key, message_id, from_address,
                  to_address, subject, html, text_body, headers_json, attachments_json, status,
                  delivery_mode, retry_count, created_at, updated_at, accepted_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', '[]', 'queued', 'queued', 0, ?, ?, ?)`,
              )
              .run(
                "job_competitor",
                application.id,
                config.id,
                "key-conflict",
                "msg-competitor",
                "sender@example.com",
                "recipient@example.com",
                "Competitor",
                "<p>Competitor</p>",
                "Competitor",
                "2026-01-01T00:00:00.000Z",
                "2026-01-01T00:00:00.000Z",
                "2026-01-01T00:00:00.000Z",
              );
            isCompetitorInserted = true;
          } finally {
            competitor.close();
          }
        }

        return 1;
      });
      database.exec(`CREATE TEMP VIEW applications AS
        SELECT
          id,
          application_admin_id,
          CASE WHEN relanto_competing_insert() THEN label END AS label
        FROM main.applications`);

      let winner;

      try {
        winner = await submitMail(
          authToken,
          mail([urlEntry("/report.pdf")], { idempotencyKey: "key-conflict" }),
          "queued",
        );
      } finally {
        database.exec("DROP VIEW temp.applications");
      }

      expect(isCompetitorInserted).toBe(true);
      expect(winner.id).toBe("job_competitor");
      expect(winner.attachments).toStrictEqual([]);
      expect(countJobs()).toBe(1);
    });
  });

  describe("authorization at request entry", () => {
    it.each([
      ["revoked", (tokenId) => revokeToken("system-admin-1", "systemAdmin", tokenId)],
      ["deleted", (tokenId) => deleteToken("system-admin-1", "systemAdmin", tokenId)],
    ])(
      "completes a request whose token was %s during the download and rejects the next one",
      async (_name, removeToken) => {
        const { application } = createSendContext();
        const { accessToken, authToken, token } = createExtraToken(application, 7);
        const paused = createPausedLookup();

        installDownloadFakes({ "/report.pdf": "pdf-content" });
        setAttachmentDownloadTestDependencies({ lookupAttachmentHost: paused.lookup });

        const pending = submitMail(authToken, mail([urlEntry("/report.pdf")]), "queued");

        await paused.waitUntil(1);
        removeToken(token.id);
        paused.release();

        const job = await pending;
        const stored = getDatabase()
          .prepare(
            "SELECT token_id, token_kind, retain_attachments_days FROM mail_jobs WHERE id = ?",
          )
          .get(job.id);

        expect(job.attachments[0].contentBase64).toBe(
          Buffer.from("pdf-content").toString("base64"),
        );
        // The retention policy of the token was read before the token disappeared.
        expect(stored).toStrictEqual({
          retain_attachments_days: 7,
          token_id: token.id,
          token_kind: "application",
        });
        expect(() => authenticateAccessToken(accessToken, "send")).toThrowError(
          "Invalid or revoked token",
        );
      },
    );
  });
});

const TO = "to1@example.com";
const CC = "cc1@example.com";
const BCC = "bcc1@example.com";
const PAST = "2000-01-01T00:00:00.000Z";

function enqueueStructuredMail(authToken, overrides = {}) {
  return enqueueMail(
    authToken,
    {
      attachments: [],
      bcc: [BCC],
      cc: [CC],
      from: "sender@example.com",
      headers: {},
      html: "<p>Hello</p>",
      messageId: `msg-structured-${Math.random()}`,
      replyTo: "reply@example.com",
      subject: "Subject",
      text: "Hello",
      to: [TO],
      ...overrides,
    },
    "queued",
  );
}

function useSendMail(sendMail) {
  const createMailerTransport = vi.fn(() => ({ close: vi.fn(), sendMail, verify: vi.fn() }));

  setSmtpTestDependencies({
    createMailerTransport,
    lookupSmtpHost: vi.fn().mockResolvedValue([{ address: "203.0.114.80", family: 4 }]),
  });

  return createMailerTransport;
}

function readRow(jobId) {
  return getDatabase().prepare("SELECT * FROM mail_jobs WHERE id = ?").get(jobId);
}

function readOutcomes(jobId) {
  return JSON.parse(readRow(jobId).recipient_outcomes_json);
}

function statusesByAddress(jobId) {
  return Object.fromEntries(readOutcomes(jobId).map(({ address, status }) => [address, status]));
}

function makeDue(jobId) {
  getDatabase().prepare("UPDATE mail_jobs SET next_retry_at = ? WHERE id = ?").run(PAST, jobId);
}

function envelopeOf(sendMail, call = 0) {
  return sendMail.mock.calls[call][0].envelope.to;
}

// The resolved value Nodemailer returns when the relay accepted part of the envelope.
function resolvedResult({ accepted, rejected = [] }) {
  return {
    accepted,
    messageId: "<provider@example.com>",
    rejected: rejected.map(([address]) => address),
    rejectedErrors: rejected.map(([recipient, responseCode]) =>
      Object.assign(new Error(`${responseCode} refused`), {
        code: "EENVELOPE",
        command: "RCPT TO",
        recipient,
        responseCode,
      }),
    ),
  };
}

// The error Nodemailer throws when every recipient was refused.
function allRejectedError(rejected) {
  return Object.assign(new Error("Can't send mail - all recipients were rejected"), {
    code: "EENVELOPE",
    command: "RCPT TO",
    rejected: rejected.map(([address]) => address),
    rejectedErrors: rejected.map(([recipient, responseCode]) =>
      Object.assign(new Error(`${responseCode} refused`), { recipient, responseCode }),
    ),
    responseCode: rejected[0][1],
  });
}

function connectionRefused() {
  return Object.assign(new Error("connect ECONNREFUSED"), {
    code: "ECONNECTION",
    command: "CONN",
    originalCode: "ECONNREFUSED",
  });
}

describe("structured recipients through the SMTP injection seam", () => {
  let authToken = null;
  let tempDir = "";

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "relanto-structured-recipients-test-"));
    process.env.MAILER_DB_PATH = join(tempDir, "mailer.sqlite");
    process.env.MAILER_SECRET_KEY = "test-mailer-secret-with-at-least-32-chars";
    resetDatabase();
    ({ authToken } = createSendContext());
    vi.spyOn(console, "log").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetSmtpTestDependencies();
    resetDatabase();
    delete process.env.MAILER_DB_PATH;
    delete process.env.MAILER_SECRET_KEY;
    rmSync(tempDir, { force: true, recursive: true });
  });

  describe("message composition", () => {
    it("sends visible addressing in the message and every recipient in the envelope", async () => {
      const sendMail = vi.fn().mockResolvedValue(resolvedResult({ accepted: [TO, CC, BCC] }));
      const createMailerTransport = useSendMail(sendMail);
      const job = enqueueStructuredMail(authToken);

      const processed = await processJob(job.id);

      expect(processed.status).toBe("sent");
      expect(processed.providerMessageId).toBe("<provider@example.com>");
      expect(sendMail).toHaveBeenCalledTimes(1);

      const message = sendMail.mock.calls[0][0];

      expect(message).toMatchObject({
        cc: [CC],
        envelope: { from: "sender@example.com", to: [TO, CC, BCC] },
        replyTo: "reply@example.com",
        to: [TO],
      });
      expect(message).not.toHaveProperty("bcc");
      expect(JSON.stringify(message.headers)).not.toContain(BCC);
      // The evidence collector is attached through the transaction log, never through debug.
      expect(createMailerTransport.mock.calls[0][0]).toMatchObject({ transactionLog: true });
      expect(createMailerTransport.mock.calls[0][0]).not.toHaveProperty("debug");
      expect(statusesByAddress(job.id)).toStrictEqual({
        [BCC]: "accepted",
        [CC]: "accepted",
        [TO]: "accepted",
      });
    });

    it("filters reserved headers of a stored structured job again at composition", async () => {
      const sendMail = vi.fn().mockResolvedValue(resolvedResult({ accepted: [TO, CC, BCC] }));
      useSendMail(sendMail);
      const job = enqueueStructuredMail(authToken, { headers: { "X-Custom": "keep" } });

      getDatabase()
        .prepare("UPDATE mail_jobs SET headers_json = ? WHERE id = ?")
        .run(
          JSON.stringify({
            "B cc": BCC,
            BCC,
            "Reply-To": "evil@example.com",
            "Resent-To": BCC,
            "X-Custom": "keep",
          }),
          job.id,
        );
      await processJob(job.id);

      expect(sendMail.mock.calls[0][0].headers).toStrictEqual([{ key: "X-Custom", value: "keep" }]);
    });

    it("keeps the scalar composition for a scalar job", async () => {
      const sendMail = vi.fn().mockResolvedValue({ messageId: "provider-scalar" });
      const createMailerTransport = useSendMail(sendMail);
      const job = enqueueTestMail(authToken, "msg-scalar-composition");

      await processJob(job.id);

      expect(sendMail.mock.calls[0][0]).toMatchObject({ to: "recipient@example.com" });
      expect(sendMail.mock.calls[0][0]).not.toHaveProperty("envelope");
      expect(createMailerTransport.mock.calls[0][0]).not.toHaveProperty("transactionLog");
      expect(getJobRecipientOutcomes(job.id)).toBeUndefined();
    });
  });

  describe("result classification", () => {
    it("keeps accepted, deferred and rejected recipients apart and retries only the deferred one", async () => {
      const sendMail = vi
        .fn()
        .mockResolvedValueOnce(
          resolvedResult({
            accepted: [TO],
            rejected: [
              [CC, 450],
              [BCC, 550],
            ],
          }),
        )
        .mockResolvedValueOnce(resolvedResult({ accepted: [CC] }));
      useSendMail(sendMail);
      const job = enqueueStructuredMail(authToken);

      const first = await processJob(job.id);

      expect(first.status).toBe("retry_scheduled");
      expect(first.nextRetryAt).toBeDefined();
      expect(readOutcomes(job.id)).toStrictEqual([
        { address: TO, role: "to", status: "accepted" },
        { address: CC, role: "cc", smtpCode: 450, status: "deferred" },
        { address: BCC, role: "bcc", smtpCode: 550, status: "rejected" },
      ]);
      // Accepted and rejected recipients leave no aggregate code behind.
      expect(readRow(job.id).provider_response_code).toBeNull();

      makeDue(job.id);
      const second = await processJob(job.id);

      expect(envelopeOf(sendMail, 1)).toStrictEqual([CC]);
      // Visible addressing stays complete on the retry.
      expect(sendMail.mock.calls[1][0]).toMatchObject({
        cc: [CC],
        replyTo: "reply@example.com",
        to: [TO],
      });
      // The permanently refused recipient keeps the job from being fully delivered.
      expect(second.status).toBe("failed");
      expect(statusesByAddress(job.id)).toStrictEqual({
        [BCC]: "rejected",
        [CC]: "accepted",
        [TO]: "accepted",
      });
    });

    it("marks every recipient uncertain when the provider result has no recipient metadata", async () => {
      useSendMail(vi.fn().mockResolvedValue({ messageId: "<only-id@example.com>" }));
      const job = enqueueStructuredMail(authToken);

      const processed = await processJob(job.id);

      expect(processed.status).toBe("delivery_uncertain");
      expect(processed.errorCode).toBe("handoff_interrupted");
      expect(processed.nextRetryAt).toBeUndefined();
      expect(statusesByAddress(job.id)).toStrictEqual({
        [BCC]: "uncertain",
        [CC]: "uncertain",
        [TO]: "uncertain",
      });
    });

    it("marks recipients uncertain when the provider metadata is incomplete or contradictory", async () => {
      useSendMail(
        vi.fn().mockResolvedValue({
          accepted: [TO, CC],
          messageId: "<m@example.com>",
          // CC is also listed as rejected, BCC is not mentioned at all.
          rejected: [CC],
        }),
      );
      const job = enqueueStructuredMail(authToken);

      const processed = await processJob(job.id);

      expect(processed.status).toBe("delivery_uncertain");
      expect(statusesByAddress(job.id)).toStrictEqual({
        [BCC]: "uncertain",
        [CC]: "uncertain",
        [TO]: "accepted",
      });
    });

    it("matches provider addresses with exact local part and case-insensitive domain", async () => {
      useSendMail(
        vi.fn().mockResolvedValue({
          // The domain differs in case only; the local part of the other address does too.
          accepted: ["to1@EXAMPLE.COM", "CC1@example.com", BCC],
          messageId: "<m@example.com>",
          rejected: [],
        }),
      );
      const job = enqueueStructuredMail(authToken);

      await processJob(job.id);

      expect(statusesByAddress(job.id)).toStrictEqual({
        [BCC]: "accepted",
        [CC]: "uncertain",
        [TO]: "accepted",
      });
    });

    it("reads the recipient replies of a thrown all-rejected error", async () => {
      useSendMail(
        vi.fn().mockRejectedValue(
          allRejectedError([
            [TO, 550],
            [CC, 451],
            [BCC, 554],
          ]),
        ),
      );
      const job = enqueueStructuredMail(authToken);

      const processed = await processJob(job.id);

      // A temporary refusal stays retryable although another recipient was refused for good.
      expect(processed.status).toBe("retry_scheduled");
      expect(readOutcomes(job.id)).toStrictEqual([
        { address: TO, role: "to", smtpCode: 550, status: "rejected" },
        { address: CC, role: "cc", smtpCode: 451, status: "deferred" },
        { address: BCC, role: "bcc", smtpCode: 554, status: "rejected" },
      ]);
    });

    it("treats an unclassifiable transport failure as uncertain", async () => {
      useSendMail(vi.fn().mockRejectedValue(new Error("something odd")));
      const job = enqueueStructuredMail(authToken);

      const processed = await processJob(job.id);

      expect(processed.status).toBe("delivery_uncertain");
      expect(processed.errorCode).toBe("handoff_interrupted");
      expect(Object.values(statusesByAddress(job.id))).toStrictEqual([
        "uncertain",
        "uncertain",
        "uncertain",
      ]);
    });

    it("stores only a fixed sanitized summary and no provider text", async () => {
      useSendMail(
        vi.fn().mockRejectedValue(
          Object.assign(allRejectedError([[BCC, 550]]), {
            message: `550 5.1.1 <${BCC}> mailbox unknown`,
            response: `550 5.1.1 <${BCC}> mailbox unknown`,
          }),
        ),
      );
      const job = enqueueStructuredMail(authToken, { bcc: [BCC], cc: [], to: [TO] });

      const processed = await processJob(job.id);
      const row = readRow(job.id);

      expect(JSON.stringify(processed)).not.toContain(BCC);
      expect([row.last_error, row.error_category, row.error_code].join(" ").includes(BCC)).toBe(
        false,
      );
    });
  });

  describe("failures before any recipient reply", () => {
    it("keeps recipients eligible after a transient failure and exhausts them with the budget", async () => {
      useSendMail(vi.fn().mockRejectedValue(connectionRefused()));
      const job = enqueueStructuredMail(authToken);

      for (let attempt = 1; attempt <= 4; attempt += 1) {
        const processed = await processJob(job.id);

        expect(processed.status).toBe("retry_scheduled");
        expect(processed.retryCount).toBe(attempt);
        expect(Object.values(statusesByAddress(job.id))).toStrictEqual([
          "pending",
          "pending",
          "pending",
        ]);
        makeDue(job.id);
      }

      const last = await processJob(job.id);

      expect(last.status).toBe("failed");
      expect(last.retryCount).toBe(5);
      expect(last.nextRetryAt).toBeUndefined();
      expect(readOutcomes(job.id)).toStrictEqual([
        { address: TO, role: "to", status: "exhausted" },
        { address: CC, role: "cc", status: "exhausted" },
        { address: BCC, role: "bcc", status: "exhausted" },
      ]);
      expect(readRow(job.id).provider_response_code).toBeNull();
      expect(last.errorCategory).toBe("network");
    });

    it("exhausts the recipients at once after a permanent failure and records no SMTP code", async () => {
      const sendMail = vi.fn().mockRejectedValue(
        Object.assign(new Error("Invalid login: 535 5.7.8 credentials rejected"), {
          code: "EAUTH",
          command: "AUTH PLAIN",
          responseCode: 535,
        }),
      );
      useSendMail(sendMail);
      const job = enqueueStructuredMail(authToken);

      const processed = await processJob(job.id);

      expect(processed.status).toBe("failed");
      expect(processed.errorCategory).toBe("auth");
      expect(processed.errorPermanent).toBe(true);
      expect(processed.lastError).not.toContain("535");
      expect(readOutcomes(job.id).map(({ smtpCode, status }) => [smtpCode, status])).toStrictEqual([
        [undefined, "exhausted"],
        [undefined, "exhausted"],
        [undefined, "exhausted"],
      ]);
      expect(readRow(job.id).provider_response_code).toBeNull();

      makeDue(job.id);
      await processJob(job.id);
      expect(sendMail).toHaveBeenCalledTimes(1);
    });
  });

  describe("manual retry", () => {
    it("resets every unaccepted recipient to pending and never an accepted one", async () => {
      const sendMail = vi
        .fn()
        .mockResolvedValueOnce(
          resolvedResult({
            accepted: [TO],
            rejected: [
              [CC, 550],
              [BCC, 553],
            ],
          }),
        )
        .mockResolvedValueOnce(resolvedResult({ accepted: [CC, BCC] }));
      useSendMail(sendMail);
      const job = enqueueStructuredMail(authToken);

      expect((await processJob(job.id)).status).toBe("failed");

      const retried = retryJob("system-admin-1", "systemAdmin", job.id);

      expect(retried.status).toBe("queued");
      expect(readOutcomes(job.id)).toStrictEqual([
        { address: TO, role: "to", status: "accepted" },
        { address: CC, role: "cc", status: "pending" },
        { address: BCC, role: "bcc", status: "pending" },
      ]);

      expect((await processJob(job.id)).status).toBe("sent");
      expect(envelopeOf(sendMail, 1)).toStrictEqual([CC, BCC]);
    });

    it("makes uncertain and exhausted recipients eligible again", async () => {
      useSendMail(
        vi
          .fn()
          .mockResolvedValueOnce({
            accepted: [TO],
            messageId: "<m@example.com>",
            rejected: [],
          })
          .mockResolvedValueOnce(resolvedResult({ accepted: [CC, BCC] })),
      );
      const job = enqueueStructuredMail(authToken);

      expect((await processJob(job.id)).status).toBe("delivery_uncertain");
      getDatabase()
        .prepare("UPDATE mail_jobs SET recipient_outcomes_json = ? WHERE id = ?")
        .run(
          JSON.stringify([
            { address: TO, role: "to", status: "accepted" },
            { address: CC, role: "cc", status: "uncertain" },
            { address: BCC, role: "bcc", smtpCode: 421, status: "exhausted" },
          ]),
          job.id,
        );

      retryJob("system-admin-1", "systemAdmin", job.id);

      expect(readOutcomes(job.id)).toStrictEqual([
        { address: TO, role: "to", status: "accepted" },
        { address: CC, role: "cc", status: "pending" },
        { address: BCC, role: "bcc", status: "pending" },
      ]);
      expect((await processJob(job.id)).status).toBe("sent");
    });

    it("retries automatically after a manual retry that failed to connect", async () => {
      const sendMail = vi
        .fn()
        .mockResolvedValueOnce(
          resolvedResult({
            accepted: [TO],
            rejected: [
              [CC, 550],
              [BCC, 550],
            ],
          }),
        )
        .mockRejectedValueOnce(connectionRefused())
        .mockResolvedValueOnce(resolvedResult({ accepted: [CC, BCC] }));
      useSendMail(sendMail);
      const job = enqueueStructuredMail(authToken);

      await processJob(job.id);
      retryJob("system-admin-1", "systemAdmin", job.id);

      const failedToConnect = await processJob(job.id);

      // The connection failure is no refusal: the earlier rejections stay reset.
      expect(failedToConnect.status).toBe("retry_scheduled");
      expect(failedToConnect.retryCount).toBe(1);
      expect(statusesByAddress(job.id)).toStrictEqual({
        [BCC]: "pending",
        [CC]: "pending",
        [TO]: "accepted",
      });

      makeDue(job.id);
      const automatic = await processJob(job.id);

      expect(automatic.status).toBe("sent");
      expect(envelopeOf(sendMail, 2)).toStrictEqual([CC, BCC]);
      expect(sendMail).toHaveBeenCalledTimes(3);
    });

    it("never resends an accepted recipient on automatic or manual retry", async () => {
      const sendMail = vi.fn().mockResolvedValue(
        resolvedResult({
          accepted: [TO],
          rejected: [
            [CC, 451],
            [BCC, 451],
          ],
        }),
      );
      useSendMail(sendMail);
      const job = enqueueStructuredMail(authToken);

      await processJob(job.id);
      makeDue(job.id);
      await processJob(job.id);
      getDatabase().prepare("UPDATE mail_jobs SET status = 'failed' WHERE id = ?").run(job.id);
      retryJob("system-admin-1", "systemAdmin", job.id);
      await processJob(job.id);

      expect(sendMail.mock.calls.map((_, index) => envelopeOf(sendMail, index))).toStrictEqual([
        [TO, CC, BCC],
        [CC, BCC],
        [CC, BCC],
      ]);
    });

    it("refuses a manual retry of unreadable recipient state", async () => {
      useSendMail(vi.fn().mockResolvedValue({ messageId: "<m@example.com>" }));
      const job = enqueueStructuredMail(authToken);

      await processJob(job.id);
      getDatabase()
        .prepare("UPDATE mail_jobs SET recipient_outcomes_json = ? WHERE id = ?")
        .run("{not json", job.id);

      expect(() => retryJob("system-admin-1", "systemAdmin", job.id)).toThrowError(/unreadable/);
      expect(getJob(job.id).status).toBe("delivery_uncertain");
    });
  });

  describe("delivery status", () => {
    it("reports a partial acceptance with a 550 as permanently failed without an aggregate code", async () => {
      useSendMail(
        vi.fn().mockResolvedValue(
          resolvedResult({
            accepted: [TO, CC],
            rejected: [[BCC, 550]],
          }),
        ),
      );
      const job = enqueueStructuredMail(authToken);

      await processJob(job.id);

      const status = getJobDeliveryStatus(job.id);

      expect(status).toMatchObject({
        deliveryStatus: "permanently_failed",
        jobStatus: "failed",
        terminal: true,
      });
      expect(status.providerResponseCode).toBeUndefined();
      expect(status.recipientOutcomes).toStrictEqual([
        { address: TO, role: "to", status: "accepted" },
        { address: CC, role: "cc", status: "accepted" },
        { address: BCC, role: "bcc", smtpCode: 550, status: "rejected" },
      ]);
      expect(listJobDeliveryStatuses([job.id])[0]).toStrictEqual(status);
    });

    it("leaves the aggregate code empty for two different 5xx codes", async () => {
      useSendMail(
        vi.fn().mockRejectedValue(
          allRejectedError([
            [TO, 550],
            [CC, 554],
            [BCC, 554],
          ]),
        ),
      );
      const job = enqueueStructuredMail(authToken);

      await processJob(job.id);

      const status = getJobDeliveryStatus(job.id);

      expect(status.jobStatus).toBe("failed");
      expect(status.providerResponseCode).toBeUndefined();
      expect(status.deliveryStatus).toBe("permanently_failed");
      expect(readRow(job.id).provider_response_code).toBeNull();
    });

    it("keeps the shared aggregate code when every recipient got the same 5xx", async () => {
      useSendMail(
        vi.fn().mockRejectedValue(
          allRejectedError([
            [TO, 550],
            [CC, 550],
            [BCC, 550],
          ]),
        ),
      );
      const job = enqueueStructuredMail(authToken);

      await processJob(job.id);

      expect(getJobDeliveryStatus(job.id)).toMatchObject({
        deliveryStatus: "bounced",
        providerResponseCode: 550,
      });
    });

    it("omits undecodable recipient state while keeping the aggregate status", async () => {
      useSendMail(
        vi.fn().mockResolvedValue(
          resolvedResult({
            accepted: [TO],
            rejected: [
              [CC, 550],
              [BCC, 550],
            ],
          }),
        ),
      );
      const damaged = [
        "{not json",
        JSON.stringify([{ address: TO, role: "to", status: "bogus" }]),
        // Recipients that do not match the visible addressing.
        JSON.stringify([{ address: TO, role: "to", status: "accepted" }]),
        // The blind recipient is missing.
        JSON.stringify([
          { address: TO, role: "to", status: "accepted" },
          { address: CC, role: "cc", status: "rejected" },
        ]),
        JSON.stringify([
          { address: TO, role: "to", status: "accepted" },
          { address: TO, role: "to", status: "accepted" },
        ]),
      ];

      for (const [index, outcomes] of damaged.entries()) {
        const job = enqueueStructuredMail(authToken, { messageId: `msg-damaged-${index}` });

        await processJob(job.id);
        getDatabase()
          .prepare("UPDATE mail_jobs SET recipient_outcomes_json = ? WHERE id = ?")
          .run(outcomes, job.id);

        const [listed] = listJobDeliveryStatuses([job.id]);

        expect(getJobDeliveryStatus(job.id)).not.toHaveProperty("recipientOutcomes");
        expect(listed).not.toHaveProperty("recipientOutcomes");
        expect(listed).toMatchObject({ jobStatus: "failed", terminal: true });
        expect(() => retryJob("system-admin-1", "systemAdmin", job.id)).toThrowError(/unreadable/);
      }
    });
  });

  describe("general job views", () => {
    it("omit the internal fields and every blind recipient", async () => {
      useSendMail(
        vi.fn().mockResolvedValue(
          resolvedResult({
            accepted: [TO],
            rejected: [
              [CC, 451],
              [BCC, 550],
            ],
          }),
        ),
      );
      const scalar = enqueueTestMail(authToken, "msg-scalar-view");
      const job = enqueueStructuredMail(authToken);

      await processJob(job.id);

      const keys = (value) => Object.keys(value).toSorted();
      const views = {
        job: getJob(job.id),
        listed: listJobs().find(({ id }) => id === job.id),
        paused: pauseJob("system-admin-1", "systemAdmin", job.id),
        statusView: listJobStatusViews().find(({ id }) => id === job.id),
      };

      for (const view of Object.values(views)) {
        expect(JSON.stringify(view)).not.toContain(BCC);
        expect(
          Object.keys(view).filter((key) => /recipient|addressing|attempt/iu.test(key)),
        ).toStrictEqual([]);
        expect(view.to).toBe(TO);
      }

      expect(keys(views.job)).toStrictEqual(keys(getJob(scalar.id)));
      expect(keys(views.statusView)).toStrictEqual(keys(listJobStatusViews()[0]));
      getDatabase().prepare("UPDATE mail_jobs SET status = 'failed' WHERE id = ?").run(job.id);

      const retried = retryJob("system-admin-1", "systemAdmin", job.id);

      expect(keys(retried)).toStrictEqual(keys(getJob(scalar.id)));
      expect(JSON.stringify(retried)).not.toContain(BCC);
    });
  });

  describe("retention", () => {
    function createFailedJob(overrides = {}, columns = {}) {
      const job = enqueueStructuredMail(authToken, overrides);

      getDatabase()
        .prepare(
          `UPDATE mail_jobs SET
            status = 'failed',
            last_error = ?,
            retain_attachments_days = ?,
            retain_error_details_days = ?,
            retain_failed_jobs_days = 3650,
            updated_at = ?,
            recipient_outcomes_json = ?
          WHERE id = ?`,
        )
        .run(
          columns.lastError ?? null,
          columns.attachmentDays ?? 3650,
          columns.errorDays ?? 5,
          columns.updatedAt ?? "2026-12-01T00:00:00.000Z",
          JSON.stringify([
            { address: TO, role: "to", status: "accepted" },
            { address: CC, role: "cc", smtpCode: 451, status: "exhausted" },
            { address: BCC, role: "bcc", smtpCode: 550, status: "rejected" },
          ]),
          job.id,
        );

      return job;
    }

    const NOW = "2026-12-14T00:00:00.000Z";

    it("redacts recipient codes of an expired job without an aggregate error", () => {
      const job = createFailedJob();

      const result = applyJobRetention(NOW);

      expect(result).toMatchObject({ purgedJobs: 0, redactedErrorDetails: 1 });
      expect(readOutcomes(job.id)).toStrictEqual([
        { address: TO, role: "to", status: "accepted" },
        { address: CC, role: "cc", status: "exhausted" },
        { address: BCC, role: "bcc", status: "rejected" },
      ]);
      expect(getJob(job.id).status).toBe("failed");
    });

    it("keeps the codes inside the retention window and for jobs that are not terminal", () => {
      const fresh = createFailedJob({}, { errorDays: 30 });
      const retrying = createFailedJob({}, {});

      getDatabase()
        .prepare("UPDATE mail_jobs SET status = 'retry_scheduled' WHERE id = ?")
        .run(retrying.id);

      expect(applyJobRetention(NOW)).toMatchObject({ redactedErrorDetails: 0 });
      expect(readOutcomes(fresh.id)[1].smtpCode).toBe(451);
      expect(readOutcomes(retrying.id)[1].smtpCode).toBe(451);
    });

    it("redacts the codes in the same run as an attachment redaction", () => {
      const attachment = {
        contentBase64: Buffer.from("data").toString("base64"),
        contentDisposition: "attachment",
        contentType: "text/plain",
        filename: "a.txt",
      };
      // Both windows have ended; the attachment update must not move the error window.
      const job = createFailedJob(
        { attachments: [attachment] },
        { attachmentDays: 1, errorDays: 5, updatedAt: "2026-12-08T00:00:00.000Z" },
      );

      const result = applyJobRetention(NOW);

      expect(result).toMatchObject({ redactedAttachments: 1, redactedErrorDetails: 1 });
      expect(getJob(job.id).attachments).toStrictEqual([]);
      expect(readOutcomes(job.id)[1]).not.toHaveProperty("smtpCode");
      expect(readOutcomes(job.id)[2]).not.toHaveProperty("smtpCode");
    });

    it("redacts recipient codes together with the aggregate error", () => {
      const job = createFailedJob({}, { lastError: "Relay refused" });

      applyJobRetention(NOW);

      expect(readRow(job.id).last_error).toBeNull();
      expect(readOutcomes(job.id)[2]).not.toHaveProperty("smtpCode");
    });

    it("ignores unreadable recipient state", () => {
      const job = createFailedJob();

      getDatabase()
        .prepare("UPDATE mail_jobs SET recipient_outcomes_json = ? WHERE id = ?")
        .run("{not json", job.id);

      expect(() => applyJobRetention(NOW)).not.toThrow();
      expect(readRow(job.id).recipient_outcomes_json).toBe("{not json");
    });

    it("redacts codes next to entries of the wrong type without stopping the sweep", () => {
      const job = createFailedJob();

      getDatabase()
        .prepare("UPDATE mail_jobs SET recipient_outcomes_json = ? WHERE id = ?")
        .run(JSON.stringify([{ address: TO, smtpCode: 550 }, "x", 7, null]), job.id);

      expect(() => applyJobRetention(NOW)).not.toThrow();
      expect(readOutcomes(job.id)).toStrictEqual([{ address: TO }, "x", 7, null]);
    });
  });

  describe("soft delete", () => {
    it("clears addressing, outcomes and attempt data", async () => {
      useSendMail(
        vi.fn().mockResolvedValue(
          resolvedResult({
            accepted: [TO],
            rejected: [
              [CC, 451],
              [BCC, 550],
            ],
          }),
        ),
      );
      const job = enqueueStructuredMail(authToken, { idempotencyKey: "delete-me" });

      await processJob(job.id);
      getDatabase()
        .prepare(
          `UPDATE mail_jobs SET delivery_attempt_id = 'attempt-x',
            delivery_attempt_recipients_json = ? WHERE id = ?`,
        )
        .run(JSON.stringify([CC, BCC]), job.id);

      deleteJob("system-admin-1", "systemAdmin", job.id);

      expect(readRow(job.id)).toMatchObject({
        addressing_json: null,
        delivery_attempt_id: null,
        delivery_attempt_recipients_json: null,
        recipient_outcomes_json: null,
        status: "cancelled",
      });
      expect(readRow(job.id).deleted_at).not.toBeNull();
      expect(getJobRecipientOutcomes(job.id)).toBeUndefined();
      expect(getJobDeliveryStatus(job.id)).toMatchObject({ deliveryStatus: "unknown" });
    });
  });
});
