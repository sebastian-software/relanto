import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getDatabase, resetDatabase } from "./db.ts";
import {
  applyApiFailureRetention,
  authenticateAccessToken,
  applyJobRetention,
  cancelScheduledJob,
  createApplication,
  createApplicationAdmin,
  createApplicationAdminToken,
  createApplicationToken,
  deleteJob,
  enqueueMail,
  getJob,
  getJobStatusView,
  issueClientAccessToken,
  listApiFailures,
  listJobs,
  listJobStatusViews,
  pauseJob,
  recordApiFailure,
  resumeJob,
  retryJob,
  revokeToken,
  rotateToken,
  updateTokenScopes,
  upsertSmtpConfig,
} from "./service.ts";

function createFixture() {
  const admin = createApplicationAdmin("system", "systemAdmin", { label: "Admin" });
  const application = createApplication("system", "systemAdmin", {
    applicationAdminId: admin.id,
    label: "App",
  });
  const config = upsertSmtpConfig("system", "systemAdmin", {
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
  const applicationToken = createApplicationToken("system", "systemAdmin", {
    applicationId: application.id,
    label: "Application token",
    retainAttachmentsDays: 30,
    retainErrorDetailsDays: 30,
    retainFailedJobsDays: 30,
    retainSentJobsDays: 30,
    scopes: ["send", "readStatus"],
  });
  const applicationAdminToken = createApplicationAdminToken("system", "systemAdmin", {
    applicationAdminId: admin.id,
    label: "Admin token",
    retainAttachmentsDays: 30,
    retainErrorDetailsDays: 30,
    retainFailedJobsDays: 30,
    retainSentJobsDays: 30,
    scopes: ["manageApplications", "manageTokens", "readStatus"],
  });

  return {
    admin,
    application,
    applicationAdminToken,
    applicationToken,
    authToken: {
      applicationId: application.id,
      configId: config.id,
      kind: "application",
      scopes: ["send", "readStatus"],
      tokenId: applicationToken.id,
    },
    config,
  };
}

function createSendMailInput(overrides = {}) {
  return {
    attachments: [],
    from: "sender@example.com",
    headers: {},
    html: "<p>Hello</p>",
    messageId: "msg-1",
    subject: "Hello",
    text: "Hello",
    to: "recipient@example.com",
    ...overrides,
  };
}

function createAttachment() {
  return {
    contentBase64: Buffer.from("attachment").toString("base64"),
    contentDisposition: "attachment",
    contentType: "text/plain",
    filename: "attachment.txt",
  };
}

describe("regression suite", () => {
  let tempDir = "";

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "relanto-regression-test-"));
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

  describe("token authentication", () => {
    it("authenticates a valid application token with the requested scope", () => {
      const { application, applicationToken, config } = createFixture();
      const accessToken = issueClientAccessToken({
        clientId: applicationToken.clientId,
        clientSecret: applicationToken.clientSecret,
      }).accessToken;

      expect(authenticateAccessToken(accessToken, "send")).toStrictEqual({
        applicationId: application.id,
        clientId: applicationToken.clientId,
        configId: config.id,
        kind: "application",
        scopes: ["send", "readStatus"],
        tokenId: applicationToken.id,
      });
    });

    it("rejects tokens that are missing the required scope", () => {
      const { applicationToken } = createFixture();
      const accessToken = issueClientAccessToken({
        clientId: applicationToken.clientId,
        clientSecret: applicationToken.clientSecret,
      }).accessToken;

      expect(() => authenticateAccessToken(accessToken, "manageTokens")).toThrowError(
        "Token is missing required scope: manageTokens",
      );
    });

    it("authenticates application tokens with the readConfig scope", () => {
      const { application, config } = createFixture();
      const token = createApplicationToken("system", "systemAdmin", {
        applicationId: application.id,
        label: "Config reader",
        retainAttachmentsDays: 30,
        retainErrorDetailsDays: 30,
        retainFailedJobsDays: 30,
        retainSentJobsDays: 30,
        scopes: ["readConfig"],
      });
      const accessToken = issueClientAccessToken({
        clientId: token.clientId,
        clientSecret: token.clientSecret,
      }).accessToken;

      expect(authenticateAccessToken(accessToken, "readConfig")).toStrictEqual({
        applicationId: application.id,
        clientId: token.clientId,
        configId: config.id,
        kind: "application",
        scopes: ["readConfig"],
        tokenId: token.id,
      });
    });

    it("rejects revoked admin tokens", () => {
      const { admin, applicationAdminToken } = createFixture();
      const accessToken = issueClientAccessToken({
        clientId: applicationAdminToken.clientId,
        clientSecret: applicationAdminToken.clientSecret,
      }).accessToken;

      revokeToken(admin.id, "applicationAdmin", applicationAdminToken.id);

      expect(() => authenticateAccessToken(accessToken, "manageTokens")).toThrowError(
        "Invalid or revoked token",
      );
    });
  });

  describe("token management", () => {
    it("rejects deprecated manageOwnTokens scopes for application admin tokens", () => {
      const { admin } = createFixture();

      expect(() =>
        createApplicationAdminToken("system", "systemAdmin", {
          applicationAdminId: admin.id,
          label: "Deprecated scope token",
          retainAttachmentsDays: 30,
          retainErrorDetailsDays: 30,
          retainFailedJobsDays: 30,
          retainSentJobsDays: 30,
          scopes: ["manageOwnTokens"],
        }),
      ).toThrowError();
    });

    it("rejects readConfig scopes for application admin tokens", () => {
      const { admin } = createFixture();

      expect(() =>
        createApplicationAdminToken("system", "systemAdmin", {
          applicationAdminId: admin.id,
          label: "Config reader",
          retainAttachmentsDays: 30,
          retainErrorDetailsDays: 30,
          retainFailedJobsDays: 30,
          retainSentJobsDays: 30,
          scopes: ["readConfig"],
        }),
      ).toThrowError("Application admin tokens cannot read application SMTP configs directly");
    });

    it("rotates application tokens and invalidates the previous secret", () => {
      const { applicationToken } = createFixture();
      const accessToken = issueClientAccessToken({
        clientId: applicationToken.clientId,
        clientSecret: applicationToken.clientSecret,
      }).accessToken;

      const rotated = rotateToken("system", "systemAdmin", applicationToken.id);

      expect(() => authenticateAccessToken(accessToken, "send")).toThrowError(
        "Invalid or revoked token",
      );
      expect(
        authenticateAccessToken(
          issueClientAccessToken({
            clientId: rotated.clientId,
            clientSecret: rotated.clientSecret,
          }).accessToken,
          "send",
        ),
      ).toMatchObject({
        clientId: rotated.clientId,
        kind: "application",
        tokenId: applicationToken.id,
      });
    });

    it("invalidates the previous secret even when rotation happens in the same millisecond", () => {
      // Freeze time so token creation, access-token issuance and rotation all
      // share the exact same millisecond. Rotation must still advance the
      // token's updated_at, otherwise the previously issued access token (which
      // embeds the prior credentialUpdatedAt) would keep validating.
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

      try {
        const { applicationToken } = createFixture();
        const accessToken = issueClientAccessToken({
          clientId: applicationToken.clientId,
          clientSecret: applicationToken.clientSecret,
        }).accessToken;

        rotateToken("system", "systemAdmin", applicationToken.id);

        expect(() => authenticateAccessToken(accessToken, "send")).toThrowError(
          "Invalid or revoked token",
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it("rejects earlier access tokens after a scope update, even with unchanged scopes", () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

      try {
        const { applicationToken } = createFixture();
        const credentials = {
          clientId: applicationToken.clientId,
          clientSecret: applicationToken.clientSecret,
        };

        for (const scopes of [["send", "readStatus"], ["readStatus"]]) {
          const earlierAccessToken = issueClientAccessToken(credentials).accessToken;
          expect(authenticateAccessToken(earlierAccessToken, "readStatus")).toMatchObject({
            tokenId: applicationToken.id,
          });

          vi.advanceTimersByTime(1000);
          updateTokenScopes("system", "systemAdmin", applicationToken.id, { scopes });

          expect(() => authenticateAccessToken(earlierAccessToken, "readStatus")).toThrowError(
            "Invalid or revoked token",
          );
          // The client secret stays valid and the new access token carries the new scopes.
          expect(
            authenticateAccessToken(issueClientAccessToken(credentials).accessToken),
          ).toMatchObject({ scopes, tokenId: applicationToken.id });
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([
      ["application", "application_tokens", "applicationToken"],
      ["application-admin", "application_admin_tokens", "applicationAdminToken"],
    ])("refuses to rotate a revoked %s token and changes nothing", (_kind, table, key) => {
      const fixture = createFixture();
      const token = fixture[key];
      const tokenRow = () =>
        getDatabase()
          .prepare(`SELECT revoked_at, hashed_token, updated_at FROM ${table} WHERE id = ?`)
          .get(token.id);

      revokeToken("system", "systemAdmin", token.id);
      const before = tokenRow();

      expect(() => rotateToken("system", "systemAdmin", token.id)).toThrowError(
        "Revoked tokens cannot be rotated",
      );
      expect(tokenRow()).toStrictEqual(before);
      expect(
        getDatabase()
          .prepare("SELECT action FROM audit_logs WHERE entity_id = ? AND action LIKE '%.rotated'")
          .all(token.id),
      ).toStrictEqual([]);
    });

    it("revokes application tokens so they can no longer authenticate", () => {
      const { applicationToken } = createFixture();
      const accessToken = issueClientAccessToken({
        clientId: applicationToken.clientId,
        clientSecret: applicationToken.clientSecret,
      }).accessToken;

      revokeToken("system", "systemAdmin", applicationToken.id);

      expect(() => authenticateAccessToken(accessToken, "send")).toThrowError(
        "Invalid or revoked token",
      );
    });
  });

  describe("job status transitions", () => {
    it("pauses and resumes queued jobs", () => {
      const { application, authToken } = createFixture();
      const job = enqueueMail(authToken, createSendMailInput(), "queued");

      const paused = pauseJob(application.id, "application", job.id);
      expect(paused.status).toBe("paused");

      const resumed = resumeJob(application.id, "application", job.id);
      expect(resumed.status).toBe("queued");
    });

    it("retries failed jobs and rejects retry for queued jobs", () => {
      const { application, authToken } = createFixture();
      const job = enqueueMail(authToken, createSendMailInput(), "queued");

      expect(() => retryJob(application.id, "application", job.id)).toThrowError(
        "Only failed or uncertain jobs can be retried manually",
      );

      getDatabase()
        .prepare(
          `UPDATE mail_jobs
          SET
            status = 'failed',
            last_error = 'SMTP auth failed',
            error_category = 'auth',
            error_permanent = 1,
            retry_count = 1
          WHERE id = ?`,
        )
        .run(job.id);

      const retried = retryJob(application.id, "application", job.id);

      expect(retried.status).toBe("queued");
      // A manual retry restarts the backoff, so the accumulated retry_count is reset to 0.
      expect(retried.retryCount).toBe(0);
      expect(retried.lastError).toBeUndefined();
    });

    it("rejects pausing jobs that are already processing", () => {
      const { application, authToken } = createFixture();
      const job = enqueueMail(authToken, createSendMailInput(), "queued");

      getDatabase()
        .prepare(
          `UPDATE mail_jobs
          SET
            status = 'processing',
            processing_started_at = ?
          WHERE id = ?`,
        )
        .run("2026-03-30T10:00:00.000Z", job.id);

      expect(() => pauseJob(application.id, "application", job.id)).toThrowError(
        "Only pending jobs can be paused",
      );
      expect(
        getDatabase().prepare("SELECT status FROM mail_jobs WHERE id = ?").get(job.id),
      ).toMatchObject({
        status: "processing",
      });
    });

    it("rejects deleting jobs that are already processing", () => {
      const { application, authToken } = createFixture();
      const job = enqueueMail(authToken, createSendMailInput(), "queued");

      getDatabase()
        .prepare(
          `UPDATE mail_jobs
          SET
            status = 'processing',
            processing_started_at = ?
          WHERE id = ?`,
        )
        .run("2026-03-30T10:00:00.000Z", job.id);

      expect(() => deleteJob(application.id, "application", job.id)).toThrowError(
        "Processing jobs cannot be deleted",
      );
      expect(
        getDatabase().prepare("SELECT status, deleted_at FROM mail_jobs WHERE id = ?").get(job.id),
      ).toMatchObject({
        deleted_at: null,
        status: "processing",
      });
    });

    it("hides deleted jobs from detail and list reads", () => {
      const { application, authToken } = createFixture();
      const job = enqueueMail(
        authToken,
        createSendMailInput({ idempotencyKey: "deleted-job", messageId: "msg-deleted" }),
        "queued",
      );

      deleteJob(application.id, "application", job.id);

      expect(
        getDatabase().prepare("SELECT deleted_at, status FROM mail_jobs WHERE id = ?").get(job.id),
      ).toMatchObject({
        deleted_at: expect.any(String),
        status: "cancelled",
      });
      expect(() => getJob(job.id)).toThrowError("Job not found");
      expect(() => getJobStatusView(job.id)).toThrowError("Job not found");
      expect(listJobs({ applicationId: authToken.applicationId })).toStrictEqual([]);
      expect(listJobStatusViews({ applicationId: authToken.applicationId })).toStrictEqual([]);
    });

    it("allows re-enqueue with the same idempotency key after the previous job was deleted", () => {
      const { application, authToken } = createFixture();
      const firstJob = enqueueMail(
        authToken,
        createSendMailInput({ idempotencyKey: "requeue-after-delete", messageId: "msg-first" }),
        "queued",
      );

      deleteJob(application.id, "application", firstJob.id);

      const secondJob = enqueueMail(
        authToken,
        createSendMailInput({ idempotencyKey: "requeue-after-delete", messageId: "msg-second" }),
        "queued",
      );

      expect(secondJob.id).not.toBe(firstJob.id);
      expect(secondJob.idempotencyKey).toBe("requeue-after-delete");
      expect(secondJob.messageId).toBe("msg-second");
      expect(() => getJob(firstJob.id)).toThrowError("Job not found");
      expect(listJobs({ applicationId: authToken.applicationId })).toHaveLength(1);
      expect(listJobs({ applicationId: authToken.applicationId })[0]?.id).toBe(secondJob.id);
    });
  });

  describe("readStatus redaction", () => {
    it("returns only redacted status views without bodies, headers or attachment content", () => {
      const { authToken } = createFixture();
      const job = enqueueMail(
        authToken,
        createSendMailInput({
          attachments: [createAttachment()],
          headers: { "x-trace-id": "trace-123" },
          html: "<p>Secret HTML</p>",
          text: "Secret text",
        }),
        "queued",
      );

      expect(getJobStatusView(job.id)).toMatchObject({
        applicationId: authToken.applicationId,
        attachments: [
          {
            contentDisposition: "attachment",
            contentType: "text/plain",
            filename: "attachment.txt",
          },
        ],
        configId: authToken.configId,
        createdAt: expect.any(String),
        deliveryMode: "queued",
        from: "sender@example.com",
        id: job.id,
        messageId: "msg-1",
        retryCount: 0,
        status: "queued",
        subject: "Hello",
        to: "recipient@example.com",
        tokenId: authToken.tokenId,
        tokenKind: "application",
        updatedAt: expect.any(String),
      });

      const [statusJob] = listJobStatusViews({ applicationId: authToken.applicationId });

      expect(statusJob).toBeDefined();
      expect(statusJob).not.toHaveProperty("html");
      expect(statusJob).not.toHaveProperty("text");
      expect(statusJob).not.toHaveProperty("headers");
      expect(statusJob.attachments[0]).not.toHaveProperty("contentBase64");
    });
  });

  describe("retention enforcement", () => {
    it("redacts attachments and error details only after their configured retention window", () => {
      const { authToken } = createFixture();
      const expiredSentJob = enqueueMail(
        authToken,
        createSendMailInput({
          attachments: [createAttachment()],
          idempotencyKey: "expired-sent-job",
        }),
        "queued",
      );
      const expiredFailedJob = enqueueMail(
        authToken,
        createSendMailInput({
          attachments: [createAttachment()],
          idempotencyKey: "expired-failed-job",
        }),
        "queued",
      );
      const freshFailedJob = enqueueMail(
        authToken,
        createSendMailInput({
          attachments: [createAttachment()],
          idempotencyKey: "fresh-failed-job",
        }),
        "queued",
      );

      getDatabase()
        .prepare(
          `UPDATE mail_jobs
          SET
            status = 'sent',
            sent_at = ?,
            updated_at = ?,
            retain_sent_jobs_days = 40,
            retain_attachments_days = 1
          WHERE id = ?`,
        )
        .run("2026-03-01T00:00:00.000Z", "2026-03-01T00:00:00.000Z", expiredSentJob.id);
      getDatabase()
        .prepare(
          `UPDATE mail_jobs
          SET
            status = 'failed',
            updated_at = ?,
            last_error = 'SMTP auth failed',
            error_category = 'auth',
            error_permanent = 1,
            retain_failed_jobs_days = 40,
            retain_attachments_days = 1,
            retain_error_details_days = 1
          WHERE id = ?`,
        )
        .run("2026-03-01T00:00:00.000Z", expiredFailedJob.id);
      getDatabase()
        .prepare(
          `UPDATE mail_jobs
          SET
            status = 'failed',
            updated_at = ?,
            last_error = 'temporary error',
            error_category = 'network',
            error_permanent = 0,
            retain_failed_jobs_days = 10,
            retain_attachments_days = 10,
            retain_error_details_days = 10
          WHERE id = ?`,
        )
        .run("2026-03-29T00:00:00.000Z", freshFailedJob.id);

      expect(applyJobRetention("2026-03-30T00:00:00.000Z")).toStrictEqual({
        purgedJobs: 0,
        redactedAttachments: 2,
        redactedErrorDetails: 1,
      });

      expect(
        getDatabase()
          .prepare("SELECT attachments_json FROM mail_jobs WHERE id = ?")
          .get(expiredSentJob.id),
      ).toMatchObject({
        attachments_json: "[]",
      });
      expect(
        getDatabase()
          .prepare("SELECT attachments_json, last_error FROM mail_jobs WHERE id = ?")
          .get(expiredFailedJob.id),
      ).toMatchObject({
        attachments_json: "[]",
        last_error: null,
      });
      const freshFailedRecord = getDatabase()
        .prepare("SELECT attachments_json, last_error FROM mail_jobs WHERE id = ?")
        .get(freshFailedJob.id);

      expect(freshFailedRecord).toMatchObject({
        last_error: "temporary error",
      });
      expect(String(freshFailedRecord.attachments_json)).not.toBe("[]");
    });

    it("purges terminal jobs only after their configured retention window", () => {
      const { authToken } = createFixture();
      const expiredSentJob = enqueueMail(
        authToken,
        createSendMailInput({
          attachments: [createAttachment()],
          idempotencyKey: "expired-sent-purge",
        }),
        "queued",
      );
      const expiredFailedJob = enqueueMail(
        authToken,
        createSendMailInput({
          attachments: [createAttachment()],
          idempotencyKey: "expired-failed-purge",
        }),
        "queued",
      );
      const freshSentJob = enqueueMail(
        authToken,
        createSendMailInput({
          attachments: [createAttachment()],
          idempotencyKey: "fresh-sent-purge",
        }),
        "queued",
      );

      getDatabase()
        .prepare(
          `UPDATE mail_jobs
          SET
            status = 'sent',
            sent_at = ?,
            updated_at = ?,
            retain_sent_jobs_days = 10
          WHERE id = ?`,
        )
        .run("2026-03-01T00:00:00.000Z", "2026-03-01T00:00:00.000Z", expiredSentJob.id);
      getDatabase()
        .prepare(
          `UPDATE mail_jobs
          SET
            status = 'failed',
            updated_at = ?,
            last_error = 'SMTP auth failed',
            error_category = 'auth',
            error_permanent = 1,
            retain_failed_jobs_days = 10
          WHERE id = ?`,
        )
        .run("2026-03-01T00:00:00.000Z", expiredFailedJob.id);
      getDatabase()
        .prepare(
          `UPDATE mail_jobs
          SET
            status = 'sent',
            sent_at = ?,
            updated_at = ?,
            retain_sent_jobs_days = 10
          WHERE id = ?`,
        )
        .run("2026-03-25T00:00:00.000Z", "2026-03-25T00:00:00.000Z", freshSentJob.id);

      expect(applyJobRetention("2026-03-30T00:00:00.000Z")).toStrictEqual({
        purgedJobs: 2,
        redactedAttachments: 0,
        redactedErrorDetails: 0,
      });

      expect(
        getDatabase().prepare("SELECT id FROM mail_jobs WHERE id = ?").get(expiredSentJob.id),
      ).toBeUndefined();
      expect(
        getDatabase().prepare("SELECT id FROM mail_jobs WHERE id = ?").get(expiredFailedJob.id),
      ).toBeUndefined();
      expect(
        getDatabase().prepare("SELECT id, status FROM mail_jobs WHERE id = ?").get(freshSentJob.id),
      ).toMatchObject({
        id: freshSentJob.id,
        status: "sent",
      });
    });
  });

  describe("retention of deleted and redacted jobs", () => {
    const START_MS = Date.parse("2030-01-01T00:00:00.000Z");
    const DAY_MS = 24 * 60 * 60 * 1000;
    const afterDays = (days) => new Date(START_MS + days * DAY_MS).toISOString();

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(START_MS));
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    function setJob(jobId, assignments, ...values) {
      getDatabase()
        .prepare(`UPDATE mail_jobs SET ${assignments} WHERE id = ?`)
        .run(...values, jobId);
    }

    function findJob(jobId) {
      return getDatabase().prepare("SELECT * FROM mail_jobs WHERE id = ?").get(jobId);
    }

    function countEvents(jobId) {
      return getDatabase()
        .prepare("SELECT COUNT(*) AS count FROM job_events WHERE job_id = ?")
        .get(jobId).count;
    }

    it.each([
      [
        "deleted",
        ({ application, authToken }) => {
          const job = enqueueMail(authToken, createSendMailInput(), "queued");

          setJob(job.id, "retain_failed_jobs_days = 10");
          deleteJob(application.id, "application", job.id);

          return job;
        },
      ],
      [
        "cancelled scheduled",
        ({ authToken }) => {
          const job = enqueueMail(
            authToken,
            createSendMailInput({ scheduledAt: afterDays(1) }),
            "queued",
          );

          setJob(job.id, "retain_failed_jobs_days = 10");
          cancelScheduledJob(authToken, job.id);

          return job;
        },
      ],
    ])("removes a %s job and its events after the failed-job period", (_name, createRemovedJob) => {
      const job = createRemovedJob(createFixture());

      expect(applyJobRetention(afterDays(9))).toMatchObject({ purgedJobs: 0 });
      expect(findJob(job.id)).toBeDefined();
      expect(countEvents(job.id)).toBeGreaterThan(0);

      expect(applyJobRetention(afterDays(10))).toMatchObject({ purgedJobs: 1 });
      expect(findJob(job.id)).toBeUndefined();
      expect(countEvents(job.id)).toBe(0);
    });

    it("removes the error text of a deleted failed job after the error-detail period", () => {
      const { application, authToken } = createFixture();
      const job = enqueueMail(authToken, createSendMailInput(), "queued");

      setJob(
        job.id,
        `status = 'failed', last_error = 'SMTP auth failed', error_category = 'auth',
        error_permanent = 1, retain_error_details_days = 2, retain_failed_jobs_days = 10`,
      );
      deleteJob(application.id, "application", job.id);

      applyJobRetention(afterDays(1));
      expect(findJob(job.id)).toMatchObject({ last_error: "SMTP auth failed" });

      applyJobRetention(afterDays(2));
      expect(findJob(job.id)).toMatchObject({ error_category: null, last_error: null });

      applyJobRetention(afterDays(10));
      expect(findJob(job.id)).toBeUndefined();
    });

    function createRedactableJob(authToken, status) {
      const job = enqueueMail(
        authToken,
        createSendMailInput({ attachments: [createAttachment()] }),
        "queued",
      );

      setJob(
        job.id,
        `status = ?, updated_at = ?, last_error = 'SMTP failed', retain_attachments_days = 1,
        retain_error_details_days = 2, retain_failed_jobs_days = 10`,
        status,
        afterDays(0),
      );

      return job;
    }

    it.each(["failed", "delivery_uncertain"])(
      "keeps updated_at when redacting a %s job",
      (status) => {
        const { authToken } = createFixture();
        const job = createRedactableJob(authToken, status);

        expect(applyJobRetention(afterDays(3))).toMatchObject({
          redactedAttachments: 1,
          redactedErrorDetails: 1,
        });
        expect(findJob(job.id)).toMatchObject({
          attachments_json: "[]",
          last_error: null,
          updated_at: afterDays(0),
        });
      },
    );

    it.each(["failed", "delivery_uncertain"])(
      "removes a redacted %s job at the original end of the failed-job period",
      (status) => {
        const { authToken } = createFixture();
        const job = createRedactableJob(authToken, status);

        applyJobRetention(afterDays(1));
        applyJobRetention(afterDays(2));

        expect(applyJobRetention(afterDays(10))).toMatchObject({ purgedJobs: 1 });
        expect(findJob(job.id)).toBeUndefined();
      },
    );
  });

  describe("api request failures", () => {
    it("records failures with all relevant fields and optional fields null", () => {
      recordApiFailure(
        {
          httpStatus: 401,
          reasonCategory: "auth_missing",
          reasonMessage: "Missing authorization",
          requestMethod: "GET",
          requestPath: "/api/v1/config",
        },
        "2026-06-04T10:00:00.000Z",
      );

      const failures = listApiFailures();
      expect(failures).toHaveLength(1);
      const failure = failures[0];
      expect(failure).toMatchObject({
        applicationId: undefined,
        clientId: undefined,
        createdAt: "2026-06-04T10:00:00.000Z",
        details: undefined,
        httpStatus: 401,
        reasonCategory: "auth_missing",
        reasonMessage: "Missing authorization",
        requestMethod: "GET",
        requestPath: "/api/v1/config",
        tokenId: undefined,
        tokenKind: undefined,
      });
      expect(failure.id).toMatch(/^apifail_/);
    });

    it("stores details_json as valid JSON when provided", () => {
      recordApiFailure(
        {
          applicationId: "app_1",
          clientId: "appcli_1",
          details: { expectedScope: "readConfig", issueCount: 3, issuePaths: ["text", "html"] },
          httpStatus: 400,
          reasonCategory: "validation",
          reasonMessage: "Bad input",
          requestMethod: "POST",
          requestPath: "/api/v1/send",
          tokenId: "tok_1",
          tokenKind: "application",
        },
        "2026-06-04T10:00:00.000Z",
      );

      const [failure] = listApiFailures();
      expect(failure.details).toStrictEqual({
        expectedScope: "readConfig",
        issueCount: 3,
        issuePaths: ["text", "html"],
      });
      expect(failure).toMatchObject({
        applicationId: "app_1",
        clientId: "appcli_1",
        tokenId: "tok_1",
        tokenKind: "application",
      });
    });

    it("filters by time range, status, reason category and application", () => {
      recordApiFailure(
        {
          applicationId: "app_1",
          httpStatus: 401,
          reasonCategory: "auth_missing",
          reasonMessage: "no token",
          requestMethod: "GET",
          requestPath: "/api/v1/jobs",
        },
        "2026-06-01T10:00:00.000Z",
      );
      recordApiFailure(
        {
          applicationId: "app_2",
          httpStatus: 400,
          reasonCategory: "validation",
          reasonMessage: "bad payload",
          requestMethod: "POST",
          requestPath: "/api/v1/send",
        },
        "2026-06-02T10:00:00.000Z",
      );
      recordApiFailure(
        {
          applicationId: "app_1",
          httpStatus: 401,
          reasonCategory: "scope_missing",
          reasonMessage: "scope",
          requestMethod: "GET",
          requestPath: "/api/v1/config",
        },
        "2026-06-03T10:00:00.000Z",
      );

      expect(listApiFailures()).toHaveLength(3);

      const filteredByStatus = listApiFailures({ httpStatus: 401 });
      expect(filteredByStatus).toHaveLength(2);
      expect(filteredByStatus.every((failure) => failure.httpStatus === 401)).toBe(true);

      const filteredByReason = listApiFailures({ reasonCategory: "validation" });
      expect(filteredByReason).toHaveLength(1);
      expect(filteredByReason[0].reasonCategory).toBe("validation");

      const filteredByApplication = listApiFailures({ applicationId: "app_1" });
      expect(filteredByApplication).toHaveLength(2);
      expect(filteredByApplication.every((failure) => failure.applicationId === "app_1")).toBe(
        true,
      );

      const filteredByRange = listApiFailures({
        fromTimestamp: "2026-06-02T00:00:00.000Z",
        toTimestamp: "2026-06-02T23:59:59.000Z",
      });
      expect(filteredByRange).toHaveLength(1);
      expect(filteredByRange[0].applicationId).toBe("app_2");
    });

    it("sorts results descending by created_at", () => {
      recordApiFailure(
        {
          httpStatus: 401,
          reasonCategory: "auth_missing",
          reasonMessage: "first",
          requestMethod: "GET",
          requestPath: "/api/v1/config",
        },
        "2026-06-01T10:00:00.000Z",
      );
      recordApiFailure(
        {
          httpStatus: 401,
          reasonCategory: "auth_missing",
          reasonMessage: "second",
          requestMethod: "GET",
          requestPath: "/api/v1/config",
        },
        "2026-06-03T10:00:00.000Z",
      );
      recordApiFailure(
        {
          httpStatus: 401,
          reasonCategory: "auth_missing",
          reasonMessage: "third",
          requestMethod: "GET",
          requestPath: "/api/v1/config",
        },
        "2026-06-02T10:00:00.000Z",
      );

      const failures = listApiFailures();

      expect(failures.map((failure) => failure.reasonMessage)).toStrictEqual([
        "second",
        "third",
        "first",
      ]);
    });

    it("purges failures older than the configured retention window", () => {
      recordApiFailure(
        {
          httpStatus: 401,
          reasonCategory: "auth_missing",
          reasonMessage: "old",
          requestMethod: "GET",
          requestPath: "/api/v1/config",
        },
        "2026-05-01T00:00:00.000Z",
      );
      recordApiFailure(
        {
          httpStatus: 401,
          reasonCategory: "auth_missing",
          reasonMessage: "recent",
          requestMethod: "GET",
          requestPath: "/api/v1/config",
        },
        "2026-06-03T00:00:00.000Z",
      );

      expect(applyApiFailureRetention(30, "2026-06-04T00:00:00.000Z")).toStrictEqual({
        purgedFailures: 1,
      });

      const remaining = listApiFailures();
      expect(remaining).toHaveLength(1);
      expect(remaining[0].reasonMessage).toBe("recent");
    });

    describe("oversized details", () => {
      const MAX_DETAILS_JSON_LENGTH = 2_000;
      const UNPAIRED_SURROGATE =
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

      function recordValidationFailure(details) {
        recordApiFailure(
          {
            details,
            httpStatus: 400,
            reasonCategory: "validation",
            reasonMessage: "Bad input",
            requestMethod: "POST",
            requestPath: "/api/v1/send",
          },
          "2026-06-04T10:00:00.000Z",
        );
      }

      function readStoredDetailsJson() {
        const rows = getDatabase()
          .prepare("SELECT details_json FROM api_request_failures ORDER BY rowid ASC")
          .all();
        return rows.map((row) => String(row.details_json));
      }

      function insertLegacyFailure(id, detailsJson) {
        getDatabase()
          .prepare(
            `INSERT INTO api_request_failures (
              id, created_at, http_status, request_method, request_path,
              reason_category, reason_message, details_json
            ) VALUES (?, ?, 400, 'POST', '/api/v1/send', 'validation', 'Bad input', ?)`,
          )
          .run(id, "2026-06-04T10:00:00.000Z", detailsJson);
      }

      /**
       * Parses stored details and asserts the bounded-output contract: a plain object
       * within the length limit whose keys, string prefixes and array prefixes all come
       * from the normalized input, with the marker as the last key.
       */
      function expectBoundedTruncation(storedJson, input) {
        expect(storedJson.length).toBeLessThanOrEqual(MAX_DETAILS_JSON_LENGTH);

        const stored = JSON.parse(storedJson);
        expect(stored).toBeTypeOf("object");
        expect(stored).not.toBeNull();
        expect(Array.isArray(stored)).toBe(false);
        expect(stored.detailsTruncated).toBe(true);
        expect(Object.keys(stored).at(-1)).toBe("detailsTruncated");

        const normalized = JSON.parse(JSON.stringify(input));
        const expectPrefixOf = (value, original) => {
          if (typeof value === "string") {
            expect(typeof original).toBe("string");
            expect(original.startsWith(value)).toBe(true);
          } else {
            expect(value).toStrictEqual(original);
          }
        };

        for (const [key, value] of Object.entries(stored)) {
          if (key === "detailsTruncated") {
            continue;
          }

          expect(Object.hasOwn(normalized, key)).toBe(true);
          const original = normalized[key];

          if (Array.isArray(value)) {
            expect(Array.isArray(original)).toBe(true);
            expect(value.length).toBeLessThanOrEqual(original.length);
            for (const [index, entry] of value.entries()) {
              expectPrefixOf(entry, original[index]);
            }
          } else {
            expectPrefixOf(value, original);
          }
        }

        return stored;
      }

      it("stores details under the limit unchanged and without a marker", () => {
        const details = { expectedScope: "readConfig", issueCount: 1, issuePaths: ["to"] };
        const callerMarked = { detailsTruncated: true, issueCount: 2 };

        recordValidationFailure(details);
        recordValidationFailure(callerMarked);

        expect(readStoredDetailsJson()).toStrictEqual([
          JSON.stringify(details),
          JSON.stringify(callerMarked),
        ]);
      });

      it("keeps a validation failure with long issue paths readable through listApiFailures", () => {
        const issuePaths = Array.from({ length: 10 }, (_, index) =>
          `${String(index)}`.padEnd(500, "p"),
        );

        recordValidationFailure({ issueCount: 10, issuePaths });

        const [storedJson] = readStoredDetailsJson();
        expectBoundedTruncation(storedJson, { issueCount: 10, issuePaths });

        const [failure] = listApiFailures();
        expect(failure.details).toBeDefined();
        expect(failure.details.issueCount).toBe(10);
        expect(failure.details.issuePaths).toStrictEqual(issuePaths.slice(0, 3));
        expect(failure.details.detailsTruncated).toBe(true);
        expect(failure.detailsUnreadable).toBeUndefined();
      });

      it("bounds a single string of about 1 MB", () => {
        const details = { expectedScope: "x".repeat(1_000_000), issueCount: 1 };

        recordValidationFailure(details);

        const [storedJson] = readStoredDetailsJson();
        const stored = expectBoundedTruncation(storedJson, details);
        expect(stored.issueCount).toBe(1);
        expect(stored.expectedScope.length).toBeGreaterThan(0);
      });

      it("never splits a surrogate pair when shortening strings", () => {
        const emojiText = `a${"😀".repeat(3_000)}`;
        const details = { issuePaths: [emojiText, emojiText], message: emojiText };

        recordValidationFailure(details);

        const [storedJson] = readStoredDetailsJson();
        const stored = expectBoundedTruncation(storedJson, details);
        const storedStrings = [stored.message, ...stored.issuePaths].filter(
          (value) => typeof value === "string",
        );
        expect(storedStrings.length).toBeGreaterThan(0);
        for (const value of storedStrings) {
          expect(UNPAIRED_SURROGATE.test(value)).toBe(false);
        }
      });

      it("rejects a cheaper candidate that would end in a lone high surrogate", () => {
        // Without the surrogate guard, a cap of 978 would store `a` ending in a lone
        // high surrogate (serialized as a 6-character escape) at exactly the limit.
        const details = {
          a: `x${"😀".repeat(1_500)}`,
          b: `${"y".repeat(978)}${"\u0001".repeat(1_100)}`,
        };

        recordValidationFailure(details);

        const [storedJson] = readStoredDetailsJson();
        const stored = expectBoundedTruncation(storedJson, details);
        expect(stored.a.length).toBeGreaterThan(0);
        expect(UNPAIRED_SURROGATE.test(stored.a)).toBe(false);
      });

      it("accounts for escape sequences when measuring the stored length", () => {
        const escaped = '"\\\u0001'.repeat(2_000);
        const details = { issuePaths: [escaped, escaped, escaped], message: escaped };

        recordValidationFailure(details);

        const [storedJson] = readStoredDetailsJson();
        expectBoundedTruncation(storedJson, details);
      });

      it("produces the same stored output for the same input", () => {
        const details = {
          issueCount: 25,
          issuePaths: Array.from({ length: 25 }, (_, index) => `body.items.${String(index)}.value`),
          message: "m".repeat(5_000),
        };

        recordValidationFailure(details);
        recordValidationFailure(details);

        const [first, second] = readStoredDetailsJson();
        expect(first).toBe(second);
        expectBoundedTruncation(first, details);
      });

      it("bounds an array of about 100,000 short strings and keeps at least one entry", () => {
        const issuePaths = Array.from({ length: 100_000 }, (_, index) => `p${String(index)}`);

        recordValidationFailure({ issueCount: issuePaths.length, issuePaths });

        const [storedJson] = readStoredDetailsJson();
        const stored = expectBoundedTruncation(storedJson, {
          issueCount: issuePaths.length,
          issuePaths,
        });
        expect(stored.issueCount).toBe(100_000);
        expect(stored.issuePaths.length).toBeGreaterThanOrEqual(1);
      });

      it("flattens nested values and replaces a caller-supplied marker", () => {
        const details = {
          detailsTruncated: "caller",
          keep: 1,
          mixed: ["a", { nested: true }, "c"],
          nested: { text: "n".repeat(3_000) },
        };

        recordValidationFailure(details);

        const [storedJson] = readStoredDetailsJson();
        expect(JSON.parse(storedJson)).toStrictEqual({
          keep: 1,
          mixed: ["a"],
          detailsTruncated: true,
        });
        expectBoundedTruncation(storedJson, details);
      });

      it("keeps keys from the front when shortening values is not enough", () => {
        const details = Object.fromEntries(
          Array.from({ length: 500 }, (_, index) => [`key${String(index)}`, index]),
        );

        recordValidationFailure(details);

        const [storedJson] = readStoredDetailsJson();
        const stored = expectBoundedTruncation(storedJson, details);
        const keptKeys = Object.keys(stored).slice(0, -1);
        expect(keptKeys.length).toBeGreaterThan(0);
        expect(keptKeys).toStrictEqual(Object.keys(details).slice(0, keptKeys.length));
      });

      it("falls back to the bare marker when nothing else fits or details are not an object", () => {
        recordValidationFailure({ ["k".repeat(3_000)]: 1 });
        recordValidationFailure({ toJSON: () => ["x".repeat(3_000)] });

        expect(readStoredDetailsJson()).toStrictEqual([
          '{"detailsTruncated":true}',
          '{"detailsTruncated":true}',
        ]);
      });

      it("loads legacy rows with unreadable details and flags them", () => {
        insertLegacyFailure("apifail_cut", '{"issueCount":10,"issuePaths":["body.to","bo');
        insertLegacyFailure("apifail_array", '["body.to"]');
        insertLegacyFailure("apifail_null", null);
        insertLegacyFailure("apifail_primitive", '"body.to"');
        insertLegacyFailure("apifail_empty", "");

        const failures = new Map(listApiFailures().map((failure) => [failure.id, failure]));

        expect(failures.get("apifail_cut")).toMatchObject({ details: undefined });
        expect(failures.get("apifail_cut").detailsUnreadable).toBe(true);
        expect(failures.get("apifail_array").details).toBeUndefined();
        expect(failures.get("apifail_array").detailsUnreadable).toBe(true);
        expect(failures.get("apifail_null").details).toBeUndefined();
        expect(failures.get("apifail_null").detailsUnreadable).toBeUndefined();
        expect(failures.get("apifail_primitive").details).toBeUndefined();
        expect(failures.get("apifail_primitive").detailsUnreadable).toBe(true);
        expect(failures.get("apifail_empty").details).toBeUndefined();
        expect(failures.get("apifail_empty").detailsUnreadable).toBeUndefined();
      });
    });
  });
});
