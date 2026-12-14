import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getDatabase, resetDatabase } from "./db.ts";
import {
  createApplication,
  createApplicationAdmin,
  createApplicationToken,
  enqueueMail,
  pauseJob,
  upsertSmtpConfig,
} from "./service.ts";
import {
  checkDatabase,
  checkWorker,
  getActivity,
  getErrorsLastHour,
  getQueueCounts,
  getSmtpConfigStatus,
} from "./metrics.ts";

function setJobRow(jobId, assignments, ...values) {
  getDatabase()
    .prepare(`UPDATE mail_jobs SET ${assignments} WHERE id = ?`)
    .run(...values, jobId);
}

describe("metrics", () => {
  let tempDir = "";

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "relanto-metrics-test-"));
    process.env.MAILER_DB_PATH = join(tempDir, "mailer.sqlite");
    process.env.MAILER_SECRET_KEY = "test-mailer-secret-with-at-least-32-chars";
    process.env.MAILER_WORKER_INTERVAL_MS = "30000";
    resetDatabase();
  });

  afterEach(() => {
    vi.useRealTimers();
    resetDatabase();
    delete process.env.MAILER_DB_PATH;
    delete process.env.MAILER_SECRET_KEY;
    delete process.env.MAILER_WORKER_INTERVAL_MS;
    rmSync(tempDir, { force: true, recursive: true });
  });

  describe("checkDatabase()", () => {
    it("returns status healthy with non-negative latency and positive size when database is reachable", () => {
      const result = checkDatabase();

      expect(result.status).toBe("healthy");
      expect(result.latency_ms).toBeGreaterThanOrEqual(0);
      expect(result.size_bytes).toBeGreaterThan(0);
    });

    it("returns all required fields", () => {
      const result = checkDatabase();

      expect(result).toHaveProperty("status");
      expect(result).toHaveProperty("latency_ms");
      expect(result).toHaveProperty("size_bytes");
    });
  });

  describe("checkWorker()", () => {
    it("returns status unhealthy when the worker has never run", () => {
      const result = checkWorker();

      expect(result.status).toBe("unhealthy");
    });

    it("returns null timestamps when the worker has never run", () => {
      const result = checkWorker();

      expect(result.last_tick_at).toBeNull();
      expect(result.last_tick_age_ms).toBeNull();
    });

    it("returns the configured interval_ms", () => {
      const result = checkWorker();

      expect(result.interval_ms).toBe(30_000);
    });
  });

  describe("getQueueCounts()", () => {
    it("returns all 8 statuses and the scheduled count with count 0 when queue is empty", () => {
      const result = getQueueCounts();

      expect(result).toEqual({
        cancelled: 0,
        delivery_uncertain: 0,
        failed: 0,
        paused: 0,
        processing: 0,
        queued: 0,
        retry_scheduled: 0,
        scheduled: 0,
        sent: 0,
      });
    });

    it("returns exactly the 9 expected keys", () => {
      const result = getQueueCounts();
      const keys = Object.keys(result).sort();

      expect(keys).toEqual([
        "cancelled",
        "delivery_uncertain",
        "failed",
        "paused",
        "processing",
        "queued",
        "retry_scheduled",
        "scheduled",
        "sent",
      ]);
    });
  });

  describe("getActivity()", () => {
    it("returns zero counts and null timestamps when database is empty", () => {
      const result = getActivity();

      expect(result).toEqual({
        failed_last_hour: 0,
        last_sent_at: null,
        oldest_pending_at: null,
        sent_last_hour: 0,
      });
    });

    it("returns all required fields", () => {
      const result = getActivity();

      expect(result).toHaveProperty("failed_last_hour");
      expect(result).toHaveProperty("last_sent_at");
      expect(result).toHaveProperty("oldest_pending_at");
      expect(result).toHaveProperty("sent_last_hour");
    });
  });

  describe("getSmtpConfigStatus()", () => {
    it("returns zeros for all counters when no SMTP configs exist", () => {
      const result = getSmtpConfigStatus();

      expect(result).toEqual({
        total: 0,
        active: 0,
        degraded: 0,
      });
    });

    it("returns all required fields", () => {
      const result = getSmtpConfigStatus();

      expect(result).toHaveProperty("total");
      expect(result).toHaveProperty("active");
      expect(result).toHaveProperty("degraded");
    });
  });

  describe("getErrorsLastHour()", () => {
    it("returns an empty object when no failed jobs exist", () => {
      const result = getErrorsLastHour();

      expect(result).toEqual({});
    });

    it("returns a plain object", () => {
      const result = getErrorsLastHour();

      expect(typeof result).toBe("object");
      expect(result).not.toBeNull();
      expect(Array.isArray(result)).toBe(false);
    });
  });

  describe("scheduled jobs", () => {
    const T0 = Date.parse("2030-06-01T12:00:00.000Z");
    const SCHEDULE_MS = T0 + 2 * 60 * 60 * 1000;

    function iso(ms) {
      return new Date(ms).toISOString();
    }

    function createAuthToken() {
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
      const token = createApplicationToken("system", "systemAdmin", {
        applicationId: application.id,
        label: "Application token",
        retainAttachmentsDays: 30,
        retainErrorDetailsDays: 30,
        retainFailedJobsDays: 30,
        retainSentJobsDays: 30,
        scopes: ["send"],
      });

      return {
        applicationId: application.id,
        configId: config.id,
        kind: "application",
        scopes: ["send"],
        tokenId: token.id,
      };
    }

    let messageCounter = 0;

    function enqueue(authToken, overrides = {}) {
      messageCounter += 1;

      return enqueueMail(
        authToken,
        {
          attachments: [],
          from: "sender@example.com",
          headers: {},
          html: "<p>Hello</p>",
          messageId: `metrics-msg-${String(messageCounter)}`,
          subject: "Hello",
          text: "Hello",
          to: "recipient@example.com",
          ...overrides,
        },
        "queued",
      );
    }

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(T0));
    });

    it("counts a not-yet-due job as scheduled, not as queued, and as queued once due", () => {
      const authToken = createAuthToken();

      enqueue(authToken, { scheduledAt: iso(SCHEDULE_MS) });
      enqueue(authToken);

      expect(getQueueCounts()).toMatchObject({ queued: 1, scheduled: 1 });

      vi.setSystemTime(new Date(SCHEDULE_MS - 1));
      expect(getQueueCounts()).toMatchObject({ queued: 1, scheduled: 1 });

      vi.setSystemTime(new Date(SCHEDULE_MS));
      expect(getQueueCounts()).toMatchObject({ queued: 2, scheduled: 0 });
    });

    it("does not set oldest_pending_at for a not-yet-due job", () => {
      const authToken = createAuthToken();

      enqueue(authToken, { scheduledAt: iso(SCHEDULE_MS) });

      expect(getActivity().oldest_pending_at).toBeNull();

      vi.setSystemTime(new Date(SCHEDULE_MS - 1));
      expect(getActivity().oldest_pending_at).toBeNull();
    });

    it("keeps a paused job with a future schedule under paused and outside oldest_pending_at", () => {
      const authToken = createAuthToken();
      const job = enqueue(authToken, { scheduledAt: iso(SCHEDULE_MS) });

      pauseJob("system", "systemAdmin", job.id);

      expect(getQueueCounts()).toMatchObject({ paused: 1, queued: 0, scheduled: 0 });
      expect(getActivity().oldest_pending_at).toBeNull();
    });

    it("excludes a retry_scheduled job with a future schedule from oldest_pending_at", () => {
      const authToken = createAuthToken();
      const job = enqueue(authToken, { scheduledAt: iso(SCHEDULE_MS) });

      setJobRow(job.id, "status = 'retry_scheduled', next_retry_at = ?", iso(T0));

      expect(getQueueCounts()).toMatchObject({ queued: 0, retry_scheduled: 1, scheduled: 0 });
      expect(getActivity().oldest_pending_at).toBeNull();
    });

    it("reports the scheduled time, not the creation time, once a long-scheduled job is due", () => {
      const authToken = createAuthToken();

      enqueue(authToken, { scheduledAt: iso(SCHEDULE_MS) });
      vi.setSystemTime(new Date(SCHEDULE_MS + 5 * 60 * 1000));

      expect(getActivity().oldest_pending_at).toBe(iso(SCHEDULE_MS));
    });

    it("uses the earliest pending time across scheduled and unscheduled jobs", () => {
      const authToken = createAuthToken();

      enqueue(authToken, { scheduledAt: iso(SCHEDULE_MS) });
      vi.setSystemTime(new Date(T0 + 60_000));
      enqueue(authToken);
      vi.setSystemTime(new Date(SCHEDULE_MS + 1_000));

      expect(getActivity().oldest_pending_at).toBe(iso(T0 + 60_000));
    });

    it("keeps the creation time for a job whose past schedule is older than its creation", () => {
      const authToken = createAuthToken();

      enqueue(authToken, { scheduledAt: iso(T0 - 3_600_000) });

      expect(getActivity().oldest_pending_at).toBe(iso(T0));
    });
  });
});
