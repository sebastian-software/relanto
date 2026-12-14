import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getDatabase, resetDatabase } from "./db.ts";
import {
  createApplication,
  createApplicationAdmin,
  createApplicationToken,
  deleteJob,
  enqueueMail,
  getJob,
  pauseJob,
  processDueJobs,
  processJob,
  reapTimedOutProcessingJobs,
  resetSmtpTestDependencies,
  resumeJob,
  retryJob,
  setSmtpTestDependencies,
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

function countMailJobs() {
  return Number(getDatabase().prepare("SELECT COUNT(*) AS count FROM mail_jobs").get().count);
}

// Removing the job_events table makes writeJobEvent throw, letting us assert that the
// coupled writes surrounding it are rolled back as a unit instead of leaving partial rows.
function dropJobEventsTable() {
  getDatabase().exec("DROP TABLE job_events");
}

describe("crash-consistent database writes", () => {
  let tempDir = "";

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "relanto-tx-test-"));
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

  it("rolls back the mail job insert when writing the queued job event fails", () => {
    const { authToken } = createFixture();
    dropJobEventsTable();

    expect(() => enqueueMail(authToken, createSendMailInput(), "queued")).toThrow();

    // The insert, event and audit log share one transaction, so a failing event write
    // must leave no orphaned mail_jobs row behind.
    expect(countMailJobs()).toBe(0);
  });

  it("rolls back the atomic claim when writing the processing job event fails", async () => {
    const { authToken } = createFixture();
    const job = enqueueMail(authToken, createSendMailInput(), "queued");

    dropJobEventsTable();

    await expect(processJob(job.id)).rejects.toThrow();

    // Recreate job_events so getJob (and its downstream reads) can observe the row again.
    getDatabase().exec(
      `CREATE TABLE job_events (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES mail_jobs(id) ON DELETE CASCADE,
        status TEXT NOT NULL,
        details_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
    );

    const reloaded = getJob(job.id);
    expect(reloaded.status).toBe("queued");
    expect(reloaded.processingStartedAt).toBeUndefined();
  });
});

const TO = "to@example.com";
const CC = "cc@example.com";
const BCC = "bcc@example.com";

function createStructuredInput(overrides = {}) {
  return createSendMailInput({
    bcc: [BCC],
    cc: [CC],
    replyTo: "reply@example.com",
    to: [TO],
    ...overrides,
  });
}

/** Shape of a Nodemailer send result after the final positive DATA reply. */
function relayResult({ accepted = [], messageId = "provider-structured", rejected = {} }) {
  return {
    accepted,
    messageId,
    rejected: Object.keys(rejected),
    rejectedErrors: Object.entries(rejected).map(([recipient, responseCode]) => ({
      recipient,
      responseCode,
    })),
  };
}

function jobRow(jobId) {
  return getDatabase().prepare("SELECT * FROM mail_jobs WHERE id = ?").get(jobId);
}

/** Recorded outcome per address, e.g. `{ "cc@example.com": "deferred:450" }`. */
function recipientStates(jobId) {
  return Object.fromEntries(
    JSON.parse(jobRow(jobId).recipient_outcomes_json).map(({ address, smtpCode, status }) => [
      address,
      smtpCode === undefined ? status : `${status}:${smtpCode}`,
    ]),
  );
}

function jobEvents(jobId) {
  return getDatabase()
    .prepare("SELECT status, details_json FROM job_events WHERE job_id = ? ORDER BY created_at ASC")
    .all(jobId);
}

function lateOutcomeEvents(jobId) {
  return jobEvents(jobId)
    .map((event) => ({ ...event, details: JSON.parse(event.details_json) }))
    .filter((event) => event.details.lateOutcome !== undefined);
}

function expectNoAddressIn(text) {
  for (const address of [TO, CC, BCC, "reply@example.com"]) {
    expect(text).not.toContain(address);
  }
}

function makeDue(jobId) {
  getDatabase()
    .prepare("UPDATE mail_jobs SET next_retry_at = ? WHERE id = ? AND status = 'retry_scheduled'")
    .run(new Date(Date.now() - 1_000).toISOString(), jobId);
}

function futureNow() {
  return new Date(Date.now() + 60 * 60_000).toISOString();
}

function createGate() {
  let resolve = () => {};
  const promise = new Promise((res) => {
    resolve = res;
  });

  return { promise, resolve };
}

function installTransport({ lookup, sendMail }) {
  setSmtpTestDependencies({
    createMailerTransport: vi.fn(() => ({ close: vi.fn(), sendMail })),
    lookupSmtpHost: lookup ?? vi.fn().mockResolvedValue([{ address: "8.8.8.8", family: 4 }]),
  });
}

/** `sendMail` that stays pending until the matching gate is released, one gate per call. */
function createGatedSends(count = 1) {
  const gates = Array.from({ length: count }, () => ({
    entered: createGate(),
    release: createGate(),
  }));
  let index = 0;
  const sendMail = vi.fn(() => {
    const gate = gates[index];
    index += 1;
    gate.entered.resolve();
    return gate.release.promise;
  });

  return { gates, sendMail };
}

/** Starts an attempt on a new structured job and holds it inside `sendMail`. */
async function startInFlightAttempt(authToken, { sends = createGatedSends() } = {}) {
  const job = enqueueMail(authToken, createStructuredInput(), "queued");
  installTransport({ sendMail: sends.sendMail });
  const attempt = processJob(job.id);
  await sends.gates[0].entered.promise;

  return { attempt, job, sends };
}

describe("structured recipients: races between operators, recovery and attempts", () => {
  let tempDir = "";

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "relanto-structured-race-"));
    process.env.MAILER_DB_PATH = join(tempDir, "mailer.sqlite");
    process.env.MAILER_SECRET_KEY = "test-mailer-secret-with-at-least-32-chars";
    resetDatabase();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetSmtpTestDependencies();
    resetDatabase();
    delete process.env.MAILER_DB_PATH;
    delete process.env.MAILER_SECRET_KEY;
    rmSync(tempDir, { force: true, recursive: true });
  });

  describe("manual retry racing with a late acceptance", () => {
    it("excludes the recipient accepted late when the late result commits first", async () => {
      const { authToken } = createFixture();
      const { attempt, job, sends } = await startInFlightAttempt(authToken);
      expect(reapTimedOutProcessingJobs(futureNow(), 1_000)).toEqual({
        rescheduled: 0,
        uncertain: 1,
      });
      expect(recipientStates(job.id)).toEqual({
        [BCC]: "uncertain",
        [CC]: "uncertain",
        [TO]: "uncertain",
      });

      // The late result commits before the operator's retry.
      sends.gates[0].release.resolve(
        relayResult({ accepted: [TO], rejected: { [BCC]: 550, [CC]: 450 } }),
      );
      await attempt;
      expect(getJob(job.id).status).toBe("delivery_uncertain");

      expect(retryJob("system", "systemAdmin", job.id)).toMatchObject({
        retryCount: 0,
        status: "queued",
      });
      expect(recipientStates(job.id)).toEqual({
        [BCC]: "pending",
        [CC]: "pending",
        [TO]: "accepted",
      });
      expect(jobRow(job.id)).toMatchObject({
        delivery_attempt_id: null,
        delivery_attempt_recipients_json: null,
        handoff_started_at: null,
      });

      const retrySend = vi.fn().mockResolvedValue(relayResult({ accepted: [CC, BCC] }));
      installTransport({ sendMail: retrySend });
      await processJob(job.id);

      expect(retrySend).toHaveBeenCalledTimes(1);
      expect(retrySend.mock.calls[0][0].envelope.to).toEqual([CC, BCC]);
      expect(getJob(job.id).status).toBe("sent");
      expect(recipientStates(job.id)).toEqual({
        [BCC]: "accepted",
        [CC]: "accepted",
        [TO]: "accepted",
      });
    });

    it("treats the late result as stale when the retry commits first", async () => {
      const { authToken } = createFixture();
      const { attempt, job, sends } = await startInFlightAttempt(authToken);
      reapTimedOutProcessingJobs(futureNow(), 1_000);

      // The operator's retry commits before the late result.
      retryJob("system", "systemAdmin", job.id);
      expect(recipientStates(job.id)).toEqual({
        [BCC]: "pending",
        [CC]: "pending",
        [TO]: "pending",
      });

      sends.gates[0].release.resolve(
        relayResult({ accepted: [TO], rejected: { [BCC]: 550, [CC]: 450 } }),
      );
      await attempt;

      // The late acceptance is not recorded and does not change the queued job.
      expect(getJob(job.id)).toMatchObject({ retryCount: 0, status: "queued" });
      expect(recipientStates(job.id)).toEqual({
        [BCC]: "pending",
        [CC]: "pending",
        [TO]: "pending",
      });
      const lateEvents = lateOutcomeEvents(job.id);
      expect(lateEvents).toHaveLength(1);
      expect(lateEvents[0].details).toMatchObject({ lateOutcome: "partial" });
      expectNoAddressIn(
        jobEvents(job.id)
          .map((event) => event.details_json)
          .join("\n"),
      );

      // The retry still sends to every recipient, because no acceptance was recorded.
      const retrySend = vi.fn().mockResolvedValue(relayResult({ accepted: [TO, CC, BCC] }));
      installTransport({ sendMail: retrySend });
      await processJob(job.id);
      expect(retrySend.mock.calls[0][0].envelope.to).toEqual([TO, CC, BCC]);
      expect(getJob(job.id).status).toBe("sent");
    });

    it("keeps a newer attempt authoritative when the late result of the old one arrives", async () => {
      const { authToken } = createFixture();
      const sends = createGatedSends(2);
      const { attempt: staleAttempt, job } = await startInFlightAttempt(authToken, { sends });
      reapTimedOutProcessingJobs(futureNow(), 1_000);
      retryJob("system", "systemAdmin", job.id);
      const newerAttempt = processJob(job.id);
      await sends.gates[1].entered.promise;
      const newerAttemptId = jobRow(job.id).delivery_attempt_id;
      expect(newerAttemptId).not.toBeNull();

      sends.gates[0].release.resolve(relayResult({ accepted: [TO], rejected: { [BCC]: 550 } }));
      await staleAttempt;

      expect(getJob(job.id).status).toBe("processing");
      expect(jobRow(job.id).delivery_attempt_id).toBe(newerAttemptId);
      expect(recipientStates(job.id)).toEqual({
        [BCC]: "pending",
        [CC]: "pending",
        [TO]: "pending",
      });

      sends.gates[1].release.resolve(relayResult({ accepted: [TO, CC, BCC] }));
      await newerAttempt;
      expect(getJob(job.id).status).toBe("sent");
      expect(lateOutcomeEvents(job.id)).toHaveLength(1);
    });
  });

  describe("delete racing with a claim", () => {
    it("rejects the deletion of a job that a worker has already claimed", async () => {
      const { authToken } = createFixture();
      const { attempt, job, sends } = await startInFlightAttempt(authToken);

      expect(() => deleteJob("system", "systemAdmin", job.id)).toThrow(
        "Processing jobs cannot be deleted",
      );

      expect(jobRow(job.id)).toMatchObject({ deleted_at: null, status: "processing" });
      expect(recipientStates(job.id)).toEqual({
        [BCC]: "pending",
        [CC]: "pending",
        [TO]: "pending",
      });
      expect(jobRow(job.id).addressing_json).not.toBeNull();

      sends.gates[0].release.resolve(relayResult({ accepted: [TO, CC, BCC] }));
      await attempt;
      expect(getJob(job.id).status).toBe("sent");
    });

    it("rejects the deletion while the claimed attempt has not reached the handoff", async () => {
      const { authToken } = createFixture();
      const job = enqueueMail(authToken, createStructuredInput(), "queued");
      const lookupEntered = createGate();
      const lookupRelease = createGate();
      const sendMail = vi.fn().mockResolvedValue(relayResult({ accepted: [TO, CC, BCC] }));
      installTransport({
        lookup: vi.fn(async () => {
          lookupEntered.resolve();
          await lookupRelease.promise;
          return [{ address: "8.8.8.8", family: 4 }];
        }),
        sendMail,
      });

      const attempt = processJob(job.id);
      await lookupEntered.promise;

      expect(() => deleteJob("system", "systemAdmin", job.id)).toThrow(
        "Processing jobs cannot be deleted",
      );
      lookupRelease.resolve();
      await attempt;

      expect(sendMail).toHaveBeenCalledTimes(1);
      expect(getJob(job.id).status).toBe("sent");
    });

    it("never claims a deleted job and clears its recipient data", async () => {
      const { authToken } = createFixture();
      const job = enqueueMail(
        authToken,
        createStructuredInput({ idempotencyKey: "delete-me" }),
        "queued",
      );
      const sendMail = vi.fn().mockResolvedValue(relayResult({ accepted: [TO, CC, BCC] }));
      installTransport({ sendMail });

      deleteJob("system", "systemAdmin", job.id);

      expect(jobRow(job.id)).toMatchObject({
        addressing_json: null,
        delivery_attempt_id: null,
        delivery_attempt_recipients_json: null,
        idempotency_key: null,
        recipient_outcomes_json: null,
        status: "cancelled",
      });
      expect(jobRow(job.id).deleted_at).not.toBeNull();
      await expect(processDueJobs()).resolves.toEqual([]);
      await expect(processJob(job.id)).rejects.toThrow("Job not found");
      expect(sendMail).not.toHaveBeenCalled();
    });

    it("does not recreate cleared recipient data from a late outcome", async () => {
      const { authToken } = createFixture();
      const { attempt, job, sends } = await startInFlightAttempt(authToken);
      reapTimedOutProcessingJobs(futureNow(), 1_000);
      deleteJob("system", "systemAdmin", job.id);

      sends.gates[0].release.resolve(relayResult({ accepted: [TO, CC, BCC] }));
      // The attempt may end with "Job not found" when it reloads the deleted job, as the
      // scalar path does. Only the persisted state is the subject here.
      await attempt.catch(() => undefined);

      expect(jobRow(job.id)).toMatchObject({
        addressing_json: null,
        delivery_attempt_id: null,
        delivery_attempt_recipients_json: null,
        provider_message_id: null,
        recipient_outcomes_json: null,
        sent_at: null,
        status: "cancelled",
      });
      expectNoAddressIn(
        jobEvents(job.id)
          .map((event) => event.details_json)
          .join("\n"),
      );
    });
  });

  describe("pause and resume", () => {
    it("keeps recorded outcomes through pause and resume and leaves a paused job unclaimed", async () => {
      const { authToken } = createFixture();
      const job = enqueueMail(authToken, createStructuredInput(), "queued");
      installTransport({
        sendMail: vi
          .fn()
          .mockResolvedValue(relayResult({ accepted: [TO], rejected: { [BCC]: 550, [CC]: 450 } })),
      });
      await processJob(job.id);
      makeDue(job.id);
      const recorded = { [BCC]: "rejected:550", [CC]: "deferred:450", [TO]: "accepted" };
      expect(recipientStates(job.id)).toEqual(recorded);

      expect(pauseJob("system", "systemAdmin", job.id).status).toBe("paused");
      expect(recipientStates(job.id)).toEqual(recorded);

      const pausedSend = vi.fn();
      installTransport({ sendMail: pausedSend });
      await expect(processDueJobs()).resolves.toEqual([]);
      expect(pausedSend).not.toHaveBeenCalled();

      expect(resumeJob("system", "systemAdmin", job.id)).toMatchObject({
        retryCount: 1,
        status: "queued",
      });
      expect(recipientStates(job.id)).toEqual(recorded);

      const resumedSend = vi.fn().mockResolvedValue(relayResult({ accepted: [CC] }));
      installTransport({ sendMail: resumedSend });
      await processJob(job.id);
      expect(resumedSend.mock.calls[0][0].envelope.to).toEqual([CC]);
    });

    it("fences pause and resume against the current status", async () => {
      const { authToken } = createFixture();
      const { attempt, job, sends } = await startInFlightAttempt(authToken);

      // The worker claimed the job first: the pause is rejected and changes nothing.
      expect(() => pauseJob("system", "systemAdmin", job.id)).toThrow(
        "Only pending jobs can be paused",
      );
      expect(() => resumeJob("system", "systemAdmin", job.id)).toThrow(
        "Only paused jobs can be resumed",
      );
      expect(getJob(job.id).status).toBe("processing");

      reapTimedOutProcessingJobs(futureNow(), 1_000);
      // An uncertain job needs the manual retry, not a pause.
      expect(() => pauseJob("system", "systemAdmin", job.id)).toThrow(
        "Only pending jobs can be paused",
      );
      expect(getJob(job.id).status).toBe("delivery_uncertain");

      sends.gates[0].release.resolve(relayResult({ accepted: [TO, CC, BCC] }));
      await attempt;
      expect(getJob(job.id).status).toBe("sent");
      expect(() => pauseJob("system", "systemAdmin", job.id)).toThrow(
        "Only pending jobs can be paused",
      );
    });

    it("rejects a resume once the paused job was deleted", () => {
      const { authToken } = createFixture();
      const job = enqueueMail(authToken, createStructuredInput(), "queued");
      pauseJob("system", "systemAdmin", job.id);
      deleteJob("system", "systemAdmin", job.id);

      expect(() => resumeJob("system", "systemAdmin", job.id)).toThrow("Job not found");
      expect(jobRow(job.id).recipient_outcomes_json).toBeNull();
    });
  });

  describe("idempotency race between two database connections", () => {
    afterEach(() => {
      vi.resetModules();
    });

    it.each([
      ["structured", createStructuredInput],
      ["scalar", createSendMailInput],
    ])(
      "replays the winning job for the losing connection (%s request)",
      async (_name, createInput) => {
        const { authToken } = createFixture();
        const input = createInput({ idempotencyKey: "race-key" });
        // A second module instance opens its own connection to the same database file.
        vi.resetModules();
        const secondDb = await import("./db.ts");
        const secondService = await import("./service.ts");
        const secondConnection = secondDb.getDatabase();
        expect(secondConnection).not.toBe(getDatabase());
        const originalPrepare = secondConnection.prepare.bind(secondConnection);
        let winner;
        let loserLookup = "not run";

        // The loser's first idempotency lookup misses; the winner inserts right after it.
        secondConnection.prepare = (sql) => {
          const statement = originalPrepare(sql);

          if (
            winner === undefined &&
            sql.includes("idempotency_key = ?") &&
            sql.includes("FROM mail_jobs")
          ) {
            const originalGet = statement.get.bind(statement);
            statement.get = (...parameters) => {
              const row = originalGet(...parameters);
              loserLookup = row === undefined ? "miss" : "hit";
              winner = enqueueMail(authToken, input, "queued");
              return row;
            };
          }

          return statement;
        };

        try {
          const loser = secondService.enqueueMail(authToken, input, "queued");

          expect(loserLookup).toBe("miss");
          expect(loser.id).toBe(winner.id);
          if (createInput === createStructuredInput) {
            expect(winner.structuredAdmission).toEqual({ created: true });
            expect(loser.structuredAdmission).toEqual({ created: false });
          } else {
            expect(winner.structuredAdmission).toBeUndefined();
            expect(loser.structuredAdmission).toBeUndefined();
          }

          const database = getDatabase();
          expect(countMailJobs()).toBe(1);
          expect(
            database
              .prepare(
                "SELECT COUNT(*) AS count FROM job_events WHERE job_id = ? AND status = 'queued'",
              )
              .get(winner.id).count,
          ).toBe(1);
          expect(
            database
              .prepare(
                "SELECT COUNT(*) AS count FROM audit_logs WHERE entity_id = ? AND action = 'mail_job.created'",
              )
              .get(winner.id).count,
          ).toBe(1);
          expect(
            database
              .prepare("SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'mail_job.created'")
              .get().count,
          ).toBe(1);
        } finally {
          secondDb.resetDatabase();
        }
      },
    );
  });
});
