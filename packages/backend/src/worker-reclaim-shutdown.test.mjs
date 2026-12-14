import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getDatabase, resetDatabase } from "./db.ts";
import {
  createApplication,
  createApplicationAdmin,
  createApplicationToken,
  enqueueMail,
  getJob,
  processDueJobs,
  processJob,
  reapTimedOutProcessingJobs,
  reclaimStuckProcessingJobs,
  resetSmtpTestDependencies,
  retryJob,
  setSmtpTestDependencies,
  upsertSmtpConfig,
} from "./service.ts";
import { shutdownWorker, startWorkerLoop, stopWorkerLoop } from "./worker.ts";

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
  const token = createApplicationToken("system", "systemAdmin", {
    applicationId: application.id,
    label: "Application token",
    retainAttachmentsDays: 30,
    retainErrorDetailsDays: 30,
    retainFailedJobsDays: 30,
    retainSentJobsDays: 30,
    scopes: ["send", "readStatus"],
  });

  return {
    authToken: {
      applicationId: application.id,
      configId: config.id,
      kind: "application",
      scopes: ["send", "readStatus"],
      tokenId: token.id,
    },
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

function markProcessing(jobId, processingStartedAt) {
  getDatabase()
    .prepare(
      "UPDATE mail_jobs SET status = 'processing', processing_started_at = ?, updated_at = ? WHERE id = ?",
    )
    .run(processingStartedAt, processingStartedAt, jobId);
}

function jobEvents(jobId) {
  return getDatabase()
    .prepare("SELECT status, details_json FROM job_events WHERE job_id = ? ORDER BY created_at ASC")
    .all(jobId);
}

async function waitForJobStatus(jobId, expectedStatus) {
  const deadline = Date.now() + 1_500;

  while (Date.now() < deadline) {
    const current = getJob(jobId);

    if (current.status === expectedStatus) {
      return current;
    }

    await new Promise((resolve) => setTimeout(resolve, 25));
  }

  throw new Error(`Timed out waiting for job ${jobId} to reach status ${expectedStatus}`);
}

function createGate() {
  let resolve = () => {};
  let reject = () => {};
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });

  return { promise, reject, resolve };
}

async function waitFor(predicate, description) {
  const deadline = Date.now() + 1_500;

  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }

    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  throw new Error(`Timed out waiting for ${description}`);
}

function handoffMarker(jobId) {
  return getDatabase().prepare("SELECT handoff_started_at FROM mail_jobs WHERE id = ?").get(jobId)
    .handoff_started_at;
}

function jobRow(jobId) {
  return getDatabase().prepare("SELECT * FROM mail_jobs WHERE id = ?").get(jobId);
}

function futureNow() {
  return new Date(Date.now() + 60 * 60_000).toISOString();
}

function useTransport(sendMail, addresses = [{ address: "8.8.8.8", family: 4 }]) {
  const lookupSmtpHost = vi.fn().mockResolvedValue(addresses);

  setSmtpTestDependencies({
    createMailerTransport: vi.fn(() => ({ close: vi.fn(), sendMail })),
    lookupSmtpHost,
  });

  return lookupSmtpHost;
}

function expectInterruptedUncertain(jobId, retryCount) {
  const row = jobRow(jobId);

  expect(row.status).toBe("delivery_uncertain");
  expect(row.error_code).toBe("handoff_interrupted");
  expect(String(row.last_error ?? "").length).toBeGreaterThan(0);
  expect(row.error_category).toBe("unknown");
  expect(row.error_permanent).toBe(0);
  expect(row.provider_response_code).toBeNull();
  expect(row.next_retry_at).toBeNull();
  expect(row.processing_started_at).toBeNull();
  expect(row.retry_count).toBe(retryCount);
  expect(row.handoff_started_at).toBeNull();
}

function lateOutcomeEvents(jobId) {
  return jobEvents(jobId)
    .map((event) => ({ ...event, details: JSON.parse(event.details_json) }))
    .filter((event) => event.details.lateOutcome !== undefined);
}

const BLOCK_SENT_TRIGGER = `CREATE TRIGGER block_sent BEFORE UPDATE OF status ON mail_jobs
  WHEN NEW.status = 'sent'
  BEGIN SELECT RAISE(ABORT, 'simulated interruption'); END;`;

describe("worker reclaim and graceful shutdown", () => {
  let tempDir = "";

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "relanto-reclaim-test-"));
    process.env.MAILER_DB_PATH = join(tempDir, "mailer.sqlite");
    process.env.MAILER_SECRET_KEY = "test-mailer-secret-with-at-least-32-chars";
    process.env.MAILER_WORKER_INTERVAL_MS = "25";
    resetDatabase();
    stopWorkerLoop();
    setSmtpTestDependencies({
      createMailerTransport: vi.fn(() => ({
        close: vi.fn(),
        sendMail: vi.fn().mockResolvedValue({ messageId: "provider-msg-1" }),
      })),
      lookupSmtpHost: vi.fn().mockResolvedValue([{ address: "8.8.8.8", family: 4 }]),
    });
  });

  afterEach(() => {
    stopWorkerLoop();
    resetSmtpTestDependencies();
    resetDatabase();
    delete process.env.MAILER_DB_PATH;
    delete process.env.MAILER_SECRET_KEY;
    delete process.env.MAILER_WORKER_INTERVAL_MS;
    delete process.env.MAILER_PROCESSING_TIMEOUT_MS;
    rmSync(tempDir, { force: true, recursive: true });
  });

  it("reclaims stuck processing jobs back to queued and records a job event", () => {
    const { authToken } = createFixture();
    const job = enqueueMail(authToken, createSendMailInput(), "queued");
    markProcessing(job.id, new Date().toISOString());

    const reclaimed = reclaimStuckProcessingJobs();

    expect(reclaimed).toEqual({ requeued: 1, uncertain: 0 });

    const reloaded = getJob(job.id);
    expect(reloaded.status).toBe("queued");
    expect(reloaded.processingStartedAt).toBeUndefined();

    const reclaimEvents = jobEvents(job.id).filter(
      (event) =>
        event.status === "queued" && String(event.details_json).includes("reclaimedOnStartup"),
    );
    expect(reclaimEvents).toHaveLength(1);
  });

  it("processes a job that was orphaned in processing when the worker boots", async () => {
    const { authToken } = createFixture();
    const job = enqueueMail(authToken, createSendMailInput(), "queued");
    markProcessing(job.id, new Date().toISOString());

    startWorkerLoop();

    await expect(waitForJobStatus(job.id, "sent")).resolves.toMatchObject({
      id: job.id,
      status: "sent",
    });
  });

  it("reaps jobs stuck in processing past the timeout but leaves fresh ones alone", () => {
    const { authToken } = createFixture();
    const staleJob = enqueueMail(
      authToken,
      createSendMailInput({ idempotencyKey: "stale", messageId: "msg-stale" }),
      "queued",
    );
    const freshJob = enqueueMail(
      authToken,
      createSendMailInput({ idempotencyKey: "fresh", messageId: "msg-fresh" }),
      "queued",
    );

    const now = new Date();
    const stale = new Date(now.getTime() - 10 * 60_000).toISOString();
    markProcessing(staleJob.id, stale);
    markProcessing(freshJob.id, now.toISOString());

    const reaped = reapTimedOutProcessingJobs(now.toISOString(), 60_000);

    expect(reaped).toEqual({ rescheduled: 1, uncertain: 0 });

    const reloadedStale = getJob(staleJob.id);
    expect(reloadedStale.status).toBe("retry_scheduled");
    expect(reloadedStale.nextRetryAt).toBeTruthy();
    expect(getJob(freshJob.id).status).toBe("processing");

    const reapEvents = jobEvents(staleJob.id).filter(
      (event) =>
        event.status === "retry_scheduled" &&
        String(event.details_json).includes("reapedAfterTimeoutMs"),
    );
    expect(reapEvents).toHaveLength(1);
  });

  it("keeps the schedule when a claimed scheduled job is reclaimed on startup or reaped", async () => {
    const { authToken } = createFixture();
    const scheduledAt = new Date(Date.now() - 60 * 60_000).toISOString();
    const reclaimedJob = enqueueMail(
      authToken,
      createSendMailInput({ idempotencyKey: "reclaim-sched", scheduledAt }),
      "queued",
    );
    const reapedJob = enqueueMail(
      authToken,
      createSendMailInput({ idempotencyKey: "reap-sched", messageId: "msg-reap", scheduledAt }),
      "queued",
    );
    const now = new Date();

    markProcessing(reclaimedJob.id, now.toISOString());
    expect(reclaimStuckProcessingJobs()).toEqual({ requeued: 1, uncertain: 0 });
    expect(getJob(reclaimedJob.id)).toMatchObject({ scheduledAt, status: "queued" });

    markProcessing(reapedJob.id, new Date(now.getTime() - 10 * 60_000).toISOString());
    expect(reapTimedOutProcessingJobs(now.toISOString(), 60_000)).toEqual({
      rescheduled: 1,
      uncertain: 0,
    });
    expect(getJob(reapedJob.id)).toMatchObject({ scheduledAt, status: "retry_scheduled" });

    // Both schedule and retry gates are open, so the next tick delivers both.
    await processDueJobs();

    expect(getJob(reclaimedJob.id).status).toBe("sent");
    expect(getJob(reapedJob.id).status).toBe("sent");
  });

  it("stops starting new ticks after shutdown", async () => {
    const { authToken } = createFixture();

    startWorkerLoop();
    await shutdownWorker({ exit: false, timeoutMs: 1_000 });

    const job = enqueueMail(authToken, createSendMailInput({ messageId: "msg-after" }), "queued");

    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(getJob(job.id).status).toBe("queued");
  });

  it("waits for an in-flight tick to settle before completing shutdown", async () => {
    let releaseSend = () => {};
    const sendGate = new Promise((resolve) => {
      releaseSend = resolve;
    });

    setSmtpTestDependencies({
      createMailerTransport: vi.fn(() => ({
        close: vi.fn(),
        sendMail: vi.fn(async () => {
          await sendGate;
          return { messageId: "provider-msg-slow" };
        }),
      })),
      lookupSmtpHost: vi.fn().mockResolvedValue([{ address: "8.8.8.8", family: 4 }]),
    });

    const { authToken } = createFixture();
    const job = enqueueMail(authToken, createSendMailInput({ messageId: "msg-slow" }), "queued");

    startWorkerLoop();
    await waitForJobStatus(job.id, "processing");

    let shutdownResolved = false;
    const shutdownPromise = shutdownWorker({ exit: false, timeoutMs: 2_000 }).then(() => {
      shutdownResolved = true;
    });

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(shutdownResolved).toBe(false);

    releaseSend();
    await shutdownPromise;

    expect(shutdownResolved).toBe(true);
    expect(getJob(job.id).status).toBe("sent");
  });

  it("does not claim further queued jobs once shutdown has begun", async () => {
    let releaseSend = () => {};
    const sendGate = new Promise((resolve) => {
      releaseSend = resolve;
    });
    const sendCount = { current: 0 };

    setSmtpTestDependencies({
      createMailerTransport: vi.fn(() => ({
        close: vi.fn(),
        sendMail: vi.fn(async () => {
          sendCount.current += 1;
          await sendGate;
          return { messageId: `provider-msg-${String(sendCount.current)}` };
        }),
      })),
      lookupSmtpHost: vi.fn().mockResolvedValue([{ address: "8.8.8.8", family: 4 }]),
    });

    const { authToken } = createFixture();
    const firstJob = enqueueMail(
      authToken,
      createSendMailInput({ idempotencyKey: "shutdown-1", messageId: "msg-shutdown-1" }),
      "queued",
    );
    const secondJob = enqueueMail(
      authToken,
      createSendMailInput({ idempotencyKey: "shutdown-2", messageId: "msg-shutdown-2" }),
      "queued",
    );

    startWorkerLoop();
    await waitForJobStatus(firstJob.id, "processing");

    const shutdownPromise = shutdownWorker({ exit: false, timeoutMs: 2_000 });

    releaseSend();
    await shutdownPromise;

    expect(getJob(firstJob.id).status).toBe("sent");
    expect(getJob(secondJob.id).status).toBe("queued");
    expect(sendCount.current).toBe(1);
    expect(jobEvents(secondJob.id).filter((event) => event.status === "processing")).toHaveLength(
      0,
    );

    stopWorkerLoop();
    startWorkerLoop();

    await expect(waitForJobStatus(secondJob.id, "sent")).resolves.toMatchObject({
      id: secondJob.id,
      status: "sent",
    });
  });

  it("registers shutdown signal handlers idempotently", () => {
    const before = process.listenerCount("SIGTERM");

    startWorkerLoop();
    startWorkerLoop();

    expect(process.listenerCount("SIGTERM")).toBe(before + 1);
    expect(process.listenerCount("SIGINT")).toBeGreaterThanOrEqual(1);

    stopWorkerLoop();

    expect(process.listenerCount("SIGTERM")).toBe(before);
  });

  describe("interrupted handoff recovery", () => {
    function enqueue(authToken, overrides = {}) {
      return enqueueMail(authToken, createSendMailInput(overrides), "queued");
    }

    it("reclaims a processing job with a handoff marker as delivery_uncertain on startup", () => {
      const { authToken } = createFixture();
      const job = enqueue(authToken);
      const startedAt = new Date().toISOString();
      markProcessing(job.id, startedAt);
      getDatabase()
        .prepare("UPDATE mail_jobs SET handoff_started_at = ?, retry_count = 2 WHERE id = ?")
        .run(startedAt, job.id);

      expect(reclaimStuckProcessingJobs()).toEqual({ requeued: 0, uncertain: 1 });

      expectInterruptedUncertain(job.id, 2);
      expect(
        jobEvents(job.id).filter(
          (event) =>
            event.status === "delivery_uncertain" &&
            event.details_json.includes('"reclaimedOnStartup":true') &&
            event.details_json.includes('"handoffInterrupted":true'),
        ),
      ).toHaveLength(1);
    });

    it("reaps a timed-out processing job with a handoff marker as delivery_uncertain", () => {
      const { authToken } = createFixture();
      const job = enqueue(authToken);
      const startedAt = new Date(Date.now() - 10 * 60_000).toISOString();
      markProcessing(job.id, startedAt);
      getDatabase()
        .prepare("UPDATE mail_jobs SET handoff_started_at = ? WHERE id = ?")
        .run(startedAt, job.id);

      expect(reapTimedOutProcessingJobs(new Date().toISOString(), 60_000)).toEqual({
        rescheduled: 0,
        uncertain: 1,
      });

      expectInterruptedUncertain(job.id, 0);
      const event = jobEvents(job.id).find((entry) => entry.status === "delivery_uncertain");
      expect(JSON.parse(event.details_json)).toMatchObject({
        handoffInterrupted: true,
        reapedAfterTimeoutMs: 60_000,
      });
    });

    /**
     * Starts a first attempt whose host lookup is held on `firstLookup`, lets the reaper
     * reschedule it, then starts a second attempt whose host lookup is held on
     * `secondLookup` and whose `sendMail` is held on `sendGate`. Resolves once the
     * second attempt has claimed the job (still `processing`, no marker yet).
     */
    async function startStalledAndNewerAttempt(authToken) {
      const job = enqueue(authToken);
      const sendGate = createGate();
      const sendMail = vi.fn(() => sendGate.promise);
      const firstLookup = createGate();
      const secondLookup = createGate();
      const lookupSmtpHost = useTransport(sendMail);
      lookupSmtpHost
        .mockImplementationOnce(async () => {
          await firstLookup.promise;
          return [{ address: "8.8.8.8", family: 4 }];
        })
        .mockImplementationOnce(async () => {
          await secondLookup.promise;
          return [{ address: "8.8.8.8", family: 4 }];
        });

      const first = processJob(job.id);
      await waitFor(() => lookupSmtpHost.mock.calls.length === 1, "first lookup");
      const firstClaimedAt = jobRow(job.id).processing_started_at;

      expect(reapTimedOutProcessingJobs(futureNow(), 1_000)).toEqual({
        rescheduled: 1,
        uncertain: 0,
      });
      expect(getJob(job.id).status).toBe("retry_scheduled");
      // The reaper schedules the retry at its (future) `now`; make it due for the second claim.
      getDatabase()
        .prepare("UPDATE mail_jobs SET next_retry_at = ? WHERE id = ?")
        .run(new Date().toISOString(), job.id);
      // Guarantee a distinct claim timestamp for the second attempt.
      await new Promise((resolve) => setTimeout(resolve, 5));

      const second = processJob(job.id);
      await waitFor(() => lookupSmtpHost.mock.calls.length === 2, "second lookup");
      const secondClaimedAt = jobRow(job.id).processing_started_at;

      expect(getJob(job.id).status).toBe("processing");
      expect(secondClaimedAt).not.toBe(firstClaimedAt);
      expect(handoffMarker(job.id)).toBeNull();

      return { first, firstLookup, job, second, secondClaimedAt, secondLookup, sendGate, sendMail };
    }

    async function finishSecondAttempt({
      job,
      second,
      secondClaimedAt,
      secondLookup,
      sendGate,
      sendMail,
    }) {
      secondLookup.resolve();
      await waitFor(() => sendMail.mock.calls.length === 1, "second sendMail invocation");
      expect(jobRow(job.id).processing_started_at).toBe(secondClaimedAt);
      expect(handoffMarker(job.id)).toBeTruthy();

      sendGate.resolve({ messageId: "provider-msg-second" });
      await expect(second).resolves.toMatchObject({ status: "sent" });

      expect(sendMail).toHaveBeenCalledTimes(1);
      const reloaded = getJob(job.id);
      expect(reloaded.status).toBe("sent");
      expect(reloaded.providerMessageId).toBe("provider-msg-second");
      expect(handoffMarker(job.id)).toBeNull();
    }

    it("does not resend when a pre-handoff stalled attempt resumes after a newer attempt", async () => {
      const { authToken } = createFixture();
      const attempts = await startStalledAndNewerAttempt(authToken);
      const { first, firstLookup, job, secondClaimedAt, sendMail } = attempts;

      // The stalled first attempt resumes while the newer attempt is still `processing`
      // without a marker: only the claim binding of the marker write can stop it.
      firstLookup.resolve();
      await first;

      expect(sendMail).not.toHaveBeenCalled();
      const row = jobRow(job.id);
      expect(row.status).toBe("processing");
      expect(row.processing_started_at).toBe(secondClaimedAt);
      expect(row.handoff_started_at).toBeNull();
      expect(lateOutcomeEvents(job.id)).toHaveLength(0);

      await finishSecondAttempt(attempts);
      expect(lateOutcomeEvents(job.id)).toHaveLength(0);
    });

    it("does not overwrite a newer attempt when a stalled host lookup rejects late", async () => {
      const { authToken } = createFixture();
      const attempts = await startStalledAndNewerAttempt(authToken);
      const { first, firstLookup, job, secondClaimedAt, sendMail } = attempts;

      // A late pre-handoff failure of the stalled attempt has no marker to compare
      // against; the claim binding of the error guard must keep the newer attempt intact.
      firstLookup.reject(Object.assign(new Error("dns"), { code: "ENOTFOUND" }));
      await first;

      expect(sendMail).not.toHaveBeenCalled();
      const row = jobRow(job.id);
      expect(row.status).toBe("processing");
      expect(row.retry_count).toBe(0);
      expect(row.processing_started_at).toBe(secondClaimedAt);
      expect(row.handoff_started_at).toBeNull();
      expect(row.last_error).toBeNull();

      await finishSecondAttempt(attempts);
    });

    it("persists the handoff marker before sendMail and reclaim turns an interrupted send uncertain", async () => {
      const { authToken } = createFixture();
      const job = enqueue(authToken);
      let markerInsideSend = null;
      useTransport(
        vi.fn(async () => {
          markerInsideSend = handoffMarker(job.id);
          return { messageId: "provider-msg-lost" };
        }),
      );
      getDatabase().exec(BLOCK_SENT_TRIGGER);

      await processJob(job.id).catch(() => undefined);
      getDatabase().exec("DROP TRIGGER block_sent");

      expect(markerInsideSend).toBeTruthy();
      expect(getJob(job.id).status).toBe("processing");
      expect(handoffMarker(job.id)).toBe(markerInsideSend);

      expect(reclaimStuckProcessingJobs()).toEqual({ requeued: 0, uncertain: 1 });
      expectInterruptedUncertain(job.id, 0);
    });

    it("persists the handoff marker before sendMail and the reaper turns an interrupted send uncertain", async () => {
      const { authToken } = createFixture();
      const job = enqueue(authToken);
      let markerInsideSend = null;
      useTransport(
        vi.fn(async () => {
          markerInsideSend = handoffMarker(job.id);
          return { messageId: "provider-msg-lost" };
        }),
      );
      getDatabase().exec(BLOCK_SENT_TRIGGER);

      await processJob(job.id).catch(() => undefined);
      getDatabase().exec("DROP TRIGGER block_sent");

      expect(markerInsideSend).toBeTruthy();
      expect(reapTimedOutProcessingJobs(futureNow(), 1_000)).toEqual({
        rescheduled: 0,
        uncertain: 1,
      });
      expectInterruptedUncertain(job.id, 0);
    });

    it("clears the handoff marker after a successful send", async () => {
      const { authToken } = createFixture();
      const job = enqueue(authToken);
      useTransport(vi.fn().mockResolvedValue({ messageId: "provider-ok" }));

      const [processed] = await processDueJobs();

      expect(processed.status).toBe("sent");
      expect(handoffMarker(job.id)).toBeNull();
    });

    it("clears the handoff marker after a retryable error", async () => {
      const { authToken } = createFixture();
      const job = enqueue(authToken);
      useTransport(
        vi.fn().mockRejectedValue(Object.assign(new Error("down"), { code: "ECONNECTION" })),
      );

      await expect(processJob(job.id)).resolves.toMatchObject({ status: "retry_scheduled" });
      expect(handoffMarker(job.id)).toBeNull();
    });

    it("clears the handoff marker after a permanent error", async () => {
      const { authToken } = createFixture();
      const job = enqueue(authToken);
      useTransport(
        vi
          .fn()
          .mockRejectedValue(
            Object.assign(new Error("rejected"), { code: "EENVELOPE", responseCode: 550 }),
          ),
      );

      await expect(processJob(job.id)).resolves.toMatchObject({ status: "failed" });
      expect(handoffMarker(job.id)).toBeNull();
    });

    it("clears the handoff marker on the retry-threshold path to delivery_uncertain", async () => {
      const { authToken } = createFixture();
      const job = enqueue(authToken);
      getDatabase().prepare("UPDATE mail_jobs SET retry_count = 4 WHERE id = ?").run(job.id);
      useTransport(
        vi.fn().mockRejectedValue(Object.assign(new Error("down"), { code: "ECONNECTION" })),
      );

      await expect(processJob(job.id)).resolves.toMatchObject({ status: "delivery_uncertain" });
      expect(handoffMarker(job.id)).toBeNull();
    });

    it("keeps the marker NULL and never calls sendMail when the host lookup rejects", async () => {
      const { authToken } = createFixture();
      const job = enqueue(authToken);
      const sendMail = vi.fn().mockResolvedValue({ messageId: "never" });
      const lookupSmtpHost = useTransport(sendMail);
      lookupSmtpHost.mockRejectedValue(Object.assign(new Error("dns"), { code: "ENOTFOUND" }));

      const processed = await processJob(job.id);

      expect(processed).toMatchObject({ retryCount: 1, status: "retry_scheduled" });
      expect(handoffMarker(job.id)).toBeNull();
      expect(sendMail).not.toHaveBeenCalled();
    });

    it("keeps the marker NULL and never calls sendMail when the host lookup is empty", async () => {
      const { authToken } = createFixture();
      const job = enqueue(authToken);
      const sendMail = vi.fn().mockResolvedValue({ messageId: "never" });
      useTransport(sendMail, []);

      const processed = await processJob(job.id);

      expect(processed).toMatchObject({ retryCount: 1, status: "retry_scheduled" });
      expect(handoffMarker(job.id)).toBeNull();
      expect(sendMail).not.toHaveBeenCalled();
    });

    it("never calls sendMail when the handoff marker write fails with a database error", async () => {
      const { authToken } = createFixture();
      const job = enqueue(authToken);
      const sendMail = vi.fn().mockResolvedValue({ messageId: "never" });
      useTransport(sendMail);
      getDatabase()
        .exec(`CREATE TRIGGER block_marker BEFORE UPDATE OF handoff_started_at ON mail_jobs
        WHEN NEW.handoff_started_at IS NOT NULL
        BEGIN SELECT RAISE(ABORT, 'simulated busy'); END;`);

      try {
        const processed = await processJob(job.id);

        expect(processed).toMatchObject({ retryCount: 1, status: "retry_scheduled" });
      } finally {
        getDatabase().exec("DROP TRIGGER block_marker");
      }

      expect(sendMail).not.toHaveBeenCalled();
      expect(handoffMarker(job.id)).toBeNull();
    });

    it("returns an interrupted job to queued with a cleared marker on manual retry", () => {
      const { authToken } = createFixture();
      const job = enqueue(authToken);
      getDatabase()
        .prepare(
          `UPDATE mail_jobs SET status = 'delivery_uncertain', error_code = 'handoff_interrupted',
           handoff_started_at = ? WHERE id = ?`,
        )
        .run(new Date().toISOString(), job.id);

      const retried = retryJob("system", "systemAdmin", job.id);

      expect(retried.status).toBe("queued");
      expect(handoffMarker(job.id)).toBeNull();
    });

    it("records a late rejection as an event only and keeps delivery_uncertain", async () => {
      const { authToken } = createFixture();
      const job = enqueue(authToken);
      const sendGate = createGate();
      const sendMail = vi.fn(() => sendGate.promise);
      useTransport(sendMail);

      const attempt = processJob(job.id);
      await waitFor(() => sendMail.mock.calls.length === 1, "sendMail invocation");

      expect(reapTimedOutProcessingJobs(futureNow(), 1_000)).toEqual({
        rescheduled: 0,
        uncertain: 1,
      });
      expectInterruptedUncertain(job.id, 0);
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

      sendGate.reject(
        Object.assign(new Error("secret-provider-prose-xyz"), {
          code: "EENVELOPE",
          responseCode: 550,
        }),
      );
      try {
        await attempt;
        // The unmatched final write emits no `job_result` status line.
        expect(
          logSpy.mock.calls.filter((call) => String(call[0]).includes('"event":"job_result"')),
        ).toHaveLength(0);
      } finally {
        logSpy.mockRestore();
      }

      expect(getJob(job.id).status).toBe("delivery_uncertain");
      const events = lateOutcomeEvents(job.id);
      expect(events).toHaveLength(1);
      expect(events[0].details).toMatchObject({
        code: "EENVELOPE",
        lateOutcome: "error",
        permanent: true,
        providerResponseCode: 550,
      });
      expect(events[0].details_json).not.toContain("secret-provider-prose-xyz");
    });

    it("records a late success as sent after the reaper classified the job", async () => {
      const { authToken } = createFixture();
      const job = enqueue(authToken);
      const sendGate = createGate();
      const sendMail = vi.fn(() => sendGate.promise);
      useTransport(sendMail);

      const attempt = processJob(job.id);
      await waitFor(() => sendMail.mock.calls.length === 1, "sendMail invocation");
      reapTimedOutProcessingJobs(futureNow(), 1_000);
      expectInterruptedUncertain(job.id, 0);

      sendGate.resolve({ messageId: "provider-late" });
      await attempt;

      const reloaded = getJob(job.id);
      expect(reloaded.status).toBe("sent");
      expect(reloaded.providerMessageId).toBe("provider-late");
      expect(handoffMarker(job.id)).toBeNull();
    });

    it("does not call the fallback target after the reaper classified the job", async () => {
      const { authToken } = createFixture();
      const job = enqueue(authToken);
      const sendGate = createGate();
      const sendMail = vi.fn(() => sendGate.promise);
      useTransport(sendMail, [
        { address: "8.8.8.8", family: 4 },
        { address: "1.1.1.1", family: 4 },
      ]);

      const attempt = processJob(job.id);
      await waitFor(() => sendMail.mock.calls.length === 1, "first sendMail invocation");
      reapTimedOutProcessingJobs(futureNow(), 1_000);

      sendGate.reject(Object.assign(new Error("network down"), { code: "ECONNECTION" }));
      await attempt;

      expect(sendMail).toHaveBeenCalledTimes(1);
      expect(getJob(job.id).status).toBe("delivery_uncertain");
      const events = lateOutcomeEvents(job.id);
      expect(events).toHaveLength(1);
      expect(events[0].details).toMatchObject({ code: "ECONNECTION", lateOutcome: "error" });
    });
  });
});
