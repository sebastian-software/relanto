import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import BetterSqlite3 from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getDatabase, resetDatabase } from "./db.ts";
import {
  cancelScheduledJob,
  createApplication,
  createApplicationAdmin,
  createApplicationToken,
  deleteJob,
  enqueueMail,
  getJob,
  getJobDeliveryStatus,
  getJobStatusView,
  listJobDeliveryStatuses,
  listJobStatusViews,
  pauseJob,
  processDueJobs,
  processJob,
  reapTimedOutProcessingJobs,
  rescheduleJob,
  resetSmtpTestDependencies,
  resumeJob,
  setSmtpTestDependencies,
  upsertSmtpConfig,
} from "./service.ts";
import { sendMailPayloadLimits } from "./types.ts";

const FORMAT_MESSAGE = "scheduledAt must be a valid RFC 3339 date-time with an explicit time zone";
const HORIZON_MESSAGE = "scheduledAt must not be more than 365 days in the future";
const DIRECT_MESSAGE = "scheduledAt cannot be combined with direct delivery";
const OWNERSHIP_MESSAGE = "Token cannot read a job outside its ownership";
const NOT_PENDING_MESSAGE = "Only pending scheduled jobs can be rescheduled or cancelled";

const DAY_MS = 24 * 60 * 60 * 1000;
const T0 = Date.parse("2030-06-01T12:00:00.000Z");
// The instant used for most schedules: ten minutes after the controlled "now".
const SCHEDULE_MS = T0 + 10 * 60 * 1000;

let tempDir = "";
let sendMail;
let lookupSmtpHost;

function iso(ms) {
  return new Date(ms).toISOString();
}

function setClock(ms) {
  vi.setSystemTime(new Date(ms));
}

function createFixture(label = "App") {
  const admin = createApplicationAdmin("system", "systemAdmin", { label: `Admin ${label}` });
  const application = createApplication("system", "systemAdmin", {
    applicationAdminId: admin.id,
    label,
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
    admin,
    adminToken: {
      applicationAdminId: admin.id,
      clientId: "admin-client",
      kind: "applicationAdmin",
      scopes: ["manageApplications"],
      tokenId: "admin-token",
    },
    application,
    authToken: {
      applicationId: application.id,
      clientId: token.clientId,
      configId: config.id,
      kind: "application",
      scopes: ["send", "readStatus"],
      tokenId: token.id,
    },
  };
}

let messageCounter = 0;

function createSendMailInput(overrides = {}) {
  messageCounter += 1;

  return {
    attachments: [],
    from: "sender@example.com",
    headers: {},
    html: "<p>Hello</p>",
    messageId: `msg-${String(messageCounter)}`,
    subject: "Hello",
    text: "Hello",
    to: "recipient@example.com",
    ...overrides,
  };
}

function enqueueScheduled(authToken, scheduledAt = iso(SCHEDULE_MS), overrides = {}) {
  return enqueueMail(authToken, createSendMailInput({ scheduledAt, ...overrides }), "queued");
}

function jobRow(jobId) {
  return getDatabase().prepare("SELECT * FROM mail_jobs WHERE id = ?").get(jobId);
}

function eventsOf(jobId) {
  return getDatabase()
    .prepare("SELECT status, details_json FROM job_events WHERE job_id = ? ORDER BY rowid ASC")
    .all(jobId)
    .map((event) => ({ details: JSON.parse(event.details_json), status: event.status }));
}

function auditsOf(jobId) {
  return getDatabase()
    .prepare(
      "SELECT actor_type, actor_id, action, details_json FROM audit_logs WHERE entity_id = ? ORDER BY rowid ASC",
    )
    .all(jobId)
    .map((audit) => ({
      action: audit.action,
      actorId: audit.actor_id,
      actorType: audit.actor_type,
      details: JSON.parse(audit.details_json),
    }));
}

function writeState(jobId) {
  return { audits: auditsOf(jobId), events: eventsOf(jobId), row: jobRow(jobId) };
}

function jobCount() {
  return getDatabase().prepare("SELECT COUNT(*) AS count FROM mail_jobs").get().count;
}

function setRow(jobId, assignments, ...values) {
  getDatabase()
    .prepare(`UPDATE mail_jobs SET ${assignments} WHERE id = ?`)
    .run(...values, jobId);
}

function capture(operation) {
  try {
    return { value: operation() };
  } catch (error) {
    return { error };
  }
}

function expectScheduleIssue(operation, message) {
  const { error } = capture(operation);

  expect(error?.issues).toBeDefined();

  const issue = error.issues.find((candidate) => candidate.path[0] === "scheduledAt");

  expect(issue?.message).toBe(message);
}

async function until(predicate) {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (predicate()) {
      return;
    }

    await new Promise((resolve) => setTimeout(resolve, 5));
  }

  throw new Error("Timed out waiting for a condition");
}

// Delivers through one of the two claim paths: the worker tick or a claim by job ID.
async function attemptDelivery(path, jobId) {
  if (path === "worker") {
    await processDueJobs();
  } else {
    await processJob(jobId);
  }
}

function createBase64Payload(bytes) {
  return Buffer.alloc(bytes, 1).toString("base64");
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "relanto-scheduled-delivery-test-"));
  process.env.MAILER_DB_PATH = join(tempDir, "mailer.sqlite");
  process.env.MAILER_SECRET_KEY = "test-mailer-secret-with-at-least-32-chars";
  resetDatabase();
  // Only Date is controlled; timers stay real so async SMTP fakes and polling still run.
  vi.useFakeTimers({ toFake: ["Date"] });
  setClock(T0);
  sendMail = vi.fn().mockResolvedValue({ messageId: "provider-msg-1" });
  lookupSmtpHost = vi.fn().mockResolvedValue([{ address: "8.8.8.8", family: 4 }]);
  setSmtpTestDependencies({
    createMailerTransport: vi.fn(() => ({ close: vi.fn(), sendMail })),
    lookupSmtpHost,
  });
});

afterEach(() => {
  vi.useRealTimers();
  resetSmtpTestDependencies();
  resetDatabase();
  delete process.env.MAILER_DB_PATH;
  delete process.env.MAILER_SECRET_KEY;
  rmSync(tempDir, { force: true, recursive: true });
});

describe("scheduledAt validation", () => {
  it.each([
    ["Z designator", "2030-06-01T12:10:00Z", "2030-06-01T12:10:00.000Z"],
    ["lowercase t and z", "2030-06-01t12:10:00z", "2030-06-01T12:10:00.000Z"],
    ["lowercase t with offset", "2030-06-01t14:10:00+02:00", "2030-06-01T12:10:00.000Z"],
    ["positive numeric offset", "2030-06-01T14:10:00+02:00", "2030-06-01T12:10:00.000Z"],
    ["negative offset with minutes", "2030-06-01T07:40:00-04:30", "2030-06-01T12:10:00.000Z"],
    ["one fraction digit", "2030-06-01T12:10:00.5Z", "2030-06-01T12:10:00.500Z"],
    ["two fraction digits", "2030-06-01T12:10:00.25Z", "2030-06-01T12:10:00.250Z"],
    ["three fraction digits", "2030-06-01T12:10:00.123Z", "2030-06-01T12:10:00.123Z"],
    ["fraction with offset", "2030-06-01T14:10:00.123+02:00", "2030-06-01T12:10:00.123Z"],
    ["a timestamp in the past", "2020-01-01T00:00:00Z", "2020-01-01T00:00:00.000Z"],
  ])("accepts %s and stores the UTC millisecond instant", (_name, input, expected) => {
    const { authToken } = createFixture();
    const job = enqueueScheduled(authToken, input);

    expect(job.scheduledAt).toBe(expected);
    expect(job.status).toBe("queued");
    expect(jobRow(job.id).scheduled_at).toBe(expected);
  });

  it("normalizes two offsets of the same instant to the same stored value", () => {
    const { authToken } = createFixture();
    const stored = [
      "2030-06-01T12:10:00Z",
      "2030-06-01T14:10:00+02:00",
      "2030-06-01T07:10:00-05:00",
      "2030-06-01T12:10:00.000+00:00",
    ].map((scheduledAt) => jobRow(enqueueScheduled(authToken, scheduledAt).id).scheduled_at);

    expect(new Set(stored)).toEqual(new Set(["2030-06-01T12:10:00.000Z"]));
  });

  it("accepts exactly 365 days ahead and rejects one millisecond more", () => {
    const { authToken } = createFixture();
    const limit = T0 + 365 * DAY_MS;

    expect(enqueueScheduled(authToken, iso(limit)).scheduledAt).toBe(iso(limit));
    expect(jobCount()).toBe(1);

    expectScheduleIssue(() => enqueueScheduled(authToken, iso(limit + 1)), HORIZON_MESSAGE);
    expect(jobCount()).toBe(1);
  });

  it.each([
    ["an invalid calendar date", "2030-02-30T10:00:00Z"],
    ["an invalid month", "2030-13-01T10:00:00Z"],
    ["hour 24", "2030-06-01T24:00:00Z"],
    ["a leap second", "2030-06-30T23:59:60Z"],
    ["a missing time zone", "2030-06-01T12:00:00"],
    ["the unknown offset -00:00", "2030-06-01T12:00:00-00:00"],
    ["more than three fraction digits", "2030-06-01T12:00:00.1234Z"],
    ["a date without time", "2030-06-01"],
    ["a space instead of the T separator", "2030-06-01 12:00:00Z"],
    ["an offset without a colon", "2030-06-01T12:00:00+0200"],
    ["free text", "tomorrow"],
    ["an instant beyond year 9999 after the offset", "9999-12-31T23:59:59-01:00"],
    ["an instant before year 0000 after the offset", "0000-01-01T00:00:00+01:00"],
    ["null", null],
    ["a number", 1_900_000_000_000],
  ])("rejects %s with a scheduledAt issue and creates no job", (_name, input) => {
    const { authToken } = createFixture();

    expectScheduleIssue(() => enqueueScheduled(authToken, input), FORMAT_MESSAGE);
    expect(jobCount()).toBe(0);
  });

  it("rejects scheduledAt with direct delivery before any insert or idempotent lookup", () => {
    const { authToken } = createFixture();
    const existing = enqueueScheduled(authToken, iso(SCHEDULE_MS), {
      idempotencyKey: "key-direct",
    });
    const before = writeState(existing.id);

    expectScheduleIssue(
      () =>
        enqueueMail(
          authToken,
          createSendMailInput({ idempotencyKey: "key-direct", scheduledAt: iso(SCHEDULE_MS) }),
          "direct",
        ),
      DIRECT_MESSAGE,
    );
    expectScheduleIssue(
      () =>
        enqueueMail(authToken, createSendMailInput({ scheduledAt: iso(SCHEDULE_MS) }), "direct"),
      DIRECT_MESSAGE,
    );
    expect(jobCount()).toBe(1);
    expect(writeState(existing.id)).toEqual(before);
    expect(sendMail).not.toHaveBeenCalled();
  });

  it("keeps the attachment limit independent of scheduledAt validity", () => {
    const { authToken } = createFixture();
    const chunkSize = Math.floor(sendMailPayloadLimits.maxTotalAttachmentBytes / 5) + 1;
    const attachments = Array.from({ length: 5 }, (_, index) => ({
      contentBase64: createBase64Payload(chunkSize),
      contentDisposition: "attachment",
      contentType: "application/octet-stream",
      filename: `chunk-${String(index)}.bin`,
    }));
    const totalMessage = `Attachments must not exceed ${String(sendMailPayloadLimits.maxTotalAttachmentBytes)} bytes in total`;

    const validSchedule = capture(() =>
      enqueueScheduled(authToken, iso(SCHEDULE_MS), { attachments }),
    );
    const invalidSchedule = capture(() => enqueueScheduled(authToken, "nonsense", { attachments }));

    expect(validSchedule.error.issues.map((issue) => issue.message)).toEqual([totalMessage]);
    expect(invalidSchedule.error.issues.map((issue) => issue.message).sort()).toEqual(
      [FORMAT_MESSAGE, totalMessage].sort(),
    );
    expect(jobCount()).toBe(0);
  });
});

describe("scheduledAt in status reads", () => {
  it("exposes the normalized schedule, follows a reschedule and omits it for unscheduled jobs", () => {
    const { authToken } = createFixture();
    const scheduled = enqueueScheduled(authToken, "2030-06-01T14:10:00+02:00");
    const plain = enqueueMail(authToken, createSendMailInput(), "queued");
    const ids = [scheduled.id, plain.id];

    expect(getJob(scheduled.id).scheduledAt).toBe(iso(SCHEDULE_MS));
    expect(getJobStatusView(scheduled.id).scheduledAt).toBe(iso(SCHEDULE_MS));
    expect(getJobDeliveryStatus(scheduled.id).scheduledAt).toBe(iso(SCHEDULE_MS));
    expect(getJob(plain.id).scheduledAt).toBeUndefined();
    expect(getJobStatusView(plain.id).scheduledAt).toBeUndefined();
    expect(getJobDeliveryStatus(plain.id).scheduledAt).toBeUndefined();
    expect(getJobDeliveryStatus("unknown-job").scheduledAt).toBeUndefined();

    const listed = new Map(listJobStatusViews().map((view) => [view.id, view.scheduledAt]));
    const delivery = new Map(
      listJobDeliveryStatuses(ids).map((status) => [status.jobId, status.scheduledAt]),
    );

    expect(listed.get(scheduled.id)).toBe(iso(SCHEDULE_MS));
    expect(listed.get(plain.id)).toBeUndefined();
    expect(delivery.get(scheduled.id)).toBe(iso(SCHEDULE_MS));
    expect(delivery.get(plain.id)).toBeUndefined();

    rescheduleJob(authToken, scheduled.id, { scheduledAt: iso(SCHEDULE_MS + 5_000) });

    expect(getJobStatusView(scheduled.id).scheduledAt).toBe(iso(SCHEDULE_MS + 5_000));
    expect(getJobDeliveryStatus(scheduled.id).scheduledAt).toBe(iso(SCHEDULE_MS + 5_000));
  });
});

describe("claim gate", () => {
  it.each([
    ["worker", -1, false],
    ["worker", 0, true],
    ["worker", 1, true],
    ["processJob", -1, false],
    ["processJob", 0, true],
    ["processJob", 1, true],
  ])("%s path at schedule %+d ms claims: %s", async (path, offsetMs, claimed) => {
    const { authToken } = createFixture();
    const job = enqueueScheduled(authToken);

    setClock(SCHEDULE_MS + offsetMs);
    await attemptDelivery(path, job.id);

    expect(sendMail).toHaveBeenCalledTimes(claimed ? 1 : 0);
    expect(getJob(job.id).status).toBe(claimed ? "sent" : "queued");
    expect(eventsOf(job.id).some((event) => event.status === "processing")).toBe(claimed);
    expect(jobRow(job.id).scheduled_at).toBe(iso(SCHEDULE_MS));
  });

  it("claims a job on a later tick after the instant was missed", async () => {
    const { authToken } = createFixture();
    const job = enqueueScheduled(authToken);

    setClock(SCHEDULE_MS - 1);
    await processDueJobs();
    setClock(SCHEDULE_MS + 60_000);
    await processDueJobs();

    expect(sendMail).toHaveBeenCalledTimes(1);
    expect(getJob(job.id).status).toBe("sent");
  });

  it("claims a job whose timestamp was in the past immediately", async () => {
    const { authToken } = createFixture();
    const job = enqueueScheduled(authToken, iso(T0 - 3_600_000));

    await processDueJobs();

    expect(getJob(job.id).status).toBe("sent");
  });

  it("lets due work run when a future job sits at the head of the queue", async () => {
    const { authToken } = createFixture();

    setClock(T0 - 2_000);
    const future = enqueueScheduled(authToken, iso(SCHEDULE_MS));
    setClock(T0 - 1_000);
    const due = enqueueMail(authToken, createSendMailInput(), "queued");
    setClock(T0);

    const processed = await processDueJobs();

    expect(processed.map((job) => job.id)).toEqual([due.id]);
    expect(getJob(future.id).status).toBe("queued");
    expect(sendMail).toHaveBeenCalledTimes(1);

    setClock(SCHEDULE_MS);
    await processDueJobs();

    expect(getJob(future.id).status).toBe("sent");
  });

  it("keeps first-in-first-out order among jobs that are due", async () => {
    const { authToken } = createFixture();

    setClock(T0 - 3_000);
    const first = enqueueScheduled(authToken, iso(T0 - 1_000));
    setClock(T0 - 2_000);
    const second = enqueueMail(authToken, createSendMailInput(), "queued");
    setClock(T0);

    const processed = await processDueJobs();

    expect(processed.map((job) => job.id)).toEqual([first.id, second.id]);
  });

  it("keeps insertion order for jobs created in the same millisecond", async () => {
    const { authToken } = createFixture();
    // Alternating schedules would reorder the jobs if the index order decided ties.
    const jobs = Array.from({ length: 8 }, (_, index) =>
      index % 2 === 0
        ? enqueueScheduled(authToken, iso(T0 - index * 1_000))
        : enqueueMail(authToken, createSendMailInput(), "queued"),
    );

    const processed = await processDueJobs();

    expect(processed.map((job) => job.id)).toEqual(jobs.map((job) => job.id));
  });

  it("claims through a covering index instead of reading waiting jobs from the table", async () => {
    createFixture();

    const database = getDatabase();
    const prepare = vi.spyOn(database, "prepare");

    await processDueJobs();

    const claimSql = prepare.mock.calls
      .map(([sql]) => sql)
      .find((sql) => sql.includes("FROM mail_jobs queued_jobs"));

    prepare.mockRestore();

    const parameters = Array.from({ length: claimSql.split("?").length - 1 }, () => iso(T0));
    const plan = database
      .prepare(`EXPLAIN QUERY PLAN ${claimSql}`)
      .all(...parameters)
      .map((row) => row.detail);

    expect(plan).toContain(
      "SEARCH queued_jobs USING COVERING INDEX mail_jobs_due_lookup (status=?)",
    );
  });

  it("requires the schedule gate and the retry gate for a scheduled retry", async () => {
    const { authToken } = createFixture();
    const job = enqueueScheduled(authToken);

    sendMail.mockRejectedValueOnce(Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }));
    setClock(SCHEDULE_MS);
    await processDueJobs();

    const retrying = getJob(job.id);

    expect(retrying.status).toBe("retry_scheduled");
    expect(retrying.scheduledAt).toBe(iso(SCHEDULE_MS));
    expect(retrying.nextRetryAt).toBe(iso(SCHEDULE_MS + 2_000));

    setClock(SCHEDULE_MS + 1_999);
    await processDueJobs();
    expect(sendMail).toHaveBeenCalledTimes(1);

    setClock(SCHEDULE_MS + 2_000);
    await processDueJobs();
    expect(sendMail).toHaveBeenCalledTimes(2);
    expect(getJob(job.id).status).toBe("sent");
  });

  it.each(["worker", "processJob"])(
    "%s path keeps a retry waiting for a schedule moved behind the retry time",
    async (path) => {
      const { authToken } = createFixture();
      const job = enqueueScheduled(authToken);
      const later = SCHEDULE_MS + 10_000;

      sendMail.mockRejectedValueOnce(Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }));
      setClock(SCHEDULE_MS);
      await processDueJobs();
      rescheduleJob(authToken, job.id, { scheduledAt: iso(later) });

      // The retry gate (SCHEDULE + 2 s) is open, the schedule gate is not.
      setClock(SCHEDULE_MS + 2_000);
      await attemptDelivery(path, job.id);
      setClock(later - 1);
      await attemptDelivery(path, job.id);
      expect(sendMail).toHaveBeenCalledTimes(1);
      expect(getJob(job.id).status).toBe("retry_scheduled");

      setClock(later);
      await attemptDelivery(path, job.id);
      expect(sendMail).toHaveBeenCalledTimes(2);
      expect(getJob(job.id).status).toBe("sent");
    },
  );

  it("keeps the schedule across pause and resume and never claims a paused job", async () => {
    const { authToken } = createFixture();
    const job = enqueueScheduled(authToken);

    pauseJob("system", "systemAdmin", job.id);
    setClock(SCHEDULE_MS + 1);
    await processDueJobs();
    await processJob(job.id);

    expect(sendMail).not.toHaveBeenCalled();
    expect(getJob(job.id)).toMatchObject({ scheduledAt: iso(SCHEDULE_MS), status: "paused" });

    // Resume before the instant: the schedule is still the gate.
    setClock(SCHEDULE_MS - 5_000);
    resumeJob("system", "systemAdmin", job.id);
    await processDueJobs();

    expect(sendMail).not.toHaveBeenCalled();
    expect(getJob(job.id)).toMatchObject({ scheduledAt: iso(SCHEDULE_MS), status: "queued" });

    setClock(SCHEDULE_MS);
    await processDueJobs();

    expect(sendMail).toHaveBeenCalledTimes(1);
  });

  it("keeps a job without a schedule eligible after the v14 to v15 migration", async () => {
    const { authToken } = createFixture();
    const job = enqueueMail(authToken, createSendMailInput(), "queued");

    // Rewind the on-disk database to the v14 shape: no scheduled_at column.
    resetDatabase();
    const legacy = new BetterSqlite3(process.env.MAILER_DB_PATH);
    legacy.pragma("foreign_keys = OFF");
    legacy.exec("DROP INDEX mail_jobs_due_lookup");
    legacy.exec("ALTER TABLE mail_jobs DROP COLUMN scheduled_at");
    legacy.pragma("user_version = 14");
    legacy.close();

    const migrated = getDatabase();

    expect(migrated.prepare("PRAGMA user_version").get().user_version).toBe(18);
    expect(jobRow(job.id).scheduled_at).toBeNull();
    expect(getJob(job.id).scheduledAt).toBeUndefined();

    await processDueJobs();

    expect(getJob(job.id).status).toBe("sent");
    expect(sendMail).toHaveBeenCalledTimes(1);
  });
});

describe("idempotent replay", () => {
  it("returns the existing job and keeps its current schedule", () => {
    const { authToken } = createFixture();
    const original = enqueueScheduled(authToken, iso(SCHEDULE_MS), { idempotencyKey: "key-1" });

    const replayLater = enqueueScheduled(authToken, iso(SCHEDULE_MS + 60_000), {
      idempotencyKey: "key-1",
    });
    const replayPlain = enqueueMail(
      authToken,
      createSendMailInput({ idempotencyKey: "key-1" }),
      "queued",
    );

    expect(replayLater.id).toBe(original.id);
    expect(replayPlain.id).toBe(original.id);
    expect(replayLater.scheduledAt).toBe(iso(SCHEDULE_MS));
    expect(replayPlain.scheduledAt).toBe(iso(SCHEDULE_MS));
    expect(jobCount()).toBe(1);
  });

  it("keeps the rescheduled time on replay", () => {
    const { authToken } = createFixture();
    const original = enqueueScheduled(authToken, iso(SCHEDULE_MS), { idempotencyKey: "key-2" });

    rescheduleJob(authToken, original.id, { scheduledAt: iso(SCHEDULE_MS + 120_000) });

    const replay = enqueueScheduled(authToken, iso(SCHEDULE_MS), { idempotencyKey: "key-2" });

    expect(replay.id).toBe(original.id);
    expect(replay.scheduledAt).toBe(iso(SCHEDULE_MS + 120_000));
    expect(jobCount()).toBe(1);
  });

  it("does not add a schedule when the original job had none", () => {
    const { authToken } = createFixture();
    const original = enqueueMail(
      authToken,
      createSendMailInput({ idempotencyKey: "key-3" }),
      "queued",
    );

    const replay = enqueueScheduled(authToken, iso(SCHEDULE_MS), { idempotencyKey: "key-3" });

    expect(replay.id).toBe(original.id);
    expect(replay.scheduledAt).toBeUndefined();
    expect(jobRow(original.id).scheduled_at).toBeNull();
  });

  it("makes no SMTP attempt when a direct replay matches a scheduled job", async () => {
    const { authToken } = createFixture();
    const original = enqueueScheduled(authToken, iso(T0 - 1_000), { idempotencyKey: "key-4" });

    const replay = enqueueMail(
      authToken,
      createSendMailInput({ idempotencyKey: "key-4" }),
      "direct",
    );

    expect(replay.id).toBe(original.id);
    expect(replay.scheduledAt).toBe(iso(T0 - 1_000));
    expect(sendMail).not.toHaveBeenCalled();
    expect(getJob(original.id).status).toBe("queued");
  });

  it("releases the key on cancellation so a new job can reuse it", () => {
    const { authToken } = createFixture();
    const original = enqueueScheduled(authToken, iso(SCHEDULE_MS), { idempotencyKey: "key-5" });

    cancelScheduledJob(authToken, original.id);

    const reused = enqueueScheduled(authToken, iso(SCHEDULE_MS), { idempotencyKey: "key-5" });

    expect(reused.id).not.toBe(original.id);
    expect(jobRow(original.id).idempotency_key).toBeNull();
    expect(jobRow(reused.id).idempotency_key).toBe("key-5");
  });
});

describe("rescheduleJob", () => {
  it("moves the schedule later and preserves everything else", () => {
    const { application, authToken } = createFixture();
    const job = enqueueScheduled(authToken, iso(SCHEDULE_MS), {
      headers: { "X-Custom": "kept" },
      idempotencyKey: "key-keep",
    });
    const before = writeState(job.id);

    setClock(T0 + 1_000);

    const result = rescheduleJob(authToken, job.id, { scheduledAt: "2030-06-01T14:40:00+02:00" });
    const after = writeState(job.id);

    expect(result).toEqual({ jobId: job.id, scheduledAt: "2030-06-01T12:40:00.000Z" });
    expect({ ...after.row, scheduled_at: null, updated_at: null }).toEqual({
      ...before.row,
      scheduled_at: null,
      updated_at: null,
    });
    expect(after.row.scheduled_at).toBe("2030-06-01T12:40:00.000Z");
    expect(after.row.updated_at).toBe(iso(T0 + 1_000));
    expect(after.events.slice(0, before.events.length)).toEqual(before.events);
    expect(after.events.at(-1)).toEqual({
      details: {
        previousScheduledAt: iso(SCHEDULE_MS),
        rescheduled: true,
        scheduledAt: "2030-06-01T12:40:00.000Z",
      },
      status: "queued",
    });
    expect(after.audits.slice(0, before.audits.length)).toEqual(before.audits);
    expect(after.audits.at(-1)).toEqual({
      action: "mail_job.rescheduled",
      actorId: application.id,
      actorType: "application",
      details: { previousScheduledAt: iso(SCHEDULE_MS), scheduledAt: "2030-06-01T12:40:00.000Z" },
    });
  });

  it("moves the effective lower bound later and earlier", async () => {
    const { authToken } = createFixture();
    const later = enqueueScheduled(authToken, iso(SCHEDULE_MS));
    const earlier = enqueueScheduled(authToken, iso(SCHEDULE_MS + 3_600_000));

    rescheduleJob(authToken, later.id, { scheduledAt: iso(SCHEDULE_MS + 60_000) });
    rescheduleJob(authToken, earlier.id, { scheduledAt: iso(SCHEDULE_MS) });

    setClock(SCHEDULE_MS);
    await processDueJobs();

    expect(getJob(earlier.id).status).toBe("sent");
    expect(getJob(later.id).status).toBe("queued");

    setClock(SCHEDULE_MS + 60_000 - 1);
    await processDueJobs();
    expect(getJob(later.id).status).toBe("queued");

    setClock(SCHEDULE_MS + 60_000);
    await processDueJobs();
    expect(getJob(later.id).status).toBe("sent");
    expect(sendMail).toHaveBeenCalledTimes(2);
  });

  it("allows a still unclaimed job to move after its old instant passed", async () => {
    const { authToken } = createFixture();
    const job = enqueueScheduled(authToken, iso(T0 - 60_000));

    rescheduleJob(authToken, job.id, { scheduledAt: iso(T0 + 60_000) });
    await processDueJobs();

    expect(sendMail).not.toHaveBeenCalled();
    expect(getJob(job.id).scheduledAt).toBe(iso(T0 + 60_000));
  });

  it.each([
    [
      "paused",
      (authToken, jobId) => {
        pauseJob("system", "systemAdmin", jobId);
      },
    ],
    [
      "retry_scheduled",
      (_authToken, jobId) => {
        setRow(
          jobId,
          "status = 'retry_scheduled', retry_count = 2, next_retry_at = ?",
          iso(T0 + 5_000),
        );
      },
    ],
  ])("keeps a %s job in its status and retry state", (status, prepare) => {
    const { authToken } = createFixture();
    const job = enqueueScheduled(authToken);

    prepare(authToken, job.id);

    const before = jobRow(job.id);

    rescheduleJob(authToken, job.id, { scheduledAt: iso(SCHEDULE_MS + 1_000) });

    const after = jobRow(job.id);

    expect(after.status).toBe(status);
    expect(after.retry_count).toBe(before.retry_count);
    expect(after.next_retry_at).toBe(before.next_retry_at);
    expect(eventsOf(job.id).at(-1)).toMatchObject({
      details: { rescheduled: true },
      status,
    });
  });

  it("rejects an invalid or too distant time without changing anything", () => {
    const { authToken } = createFixture();
    const job = enqueueScheduled(authToken);
    const before = writeState(job.id);
    const limit = T0 + 365 * DAY_MS;

    expectScheduleIssue(
      () => rescheduleJob(authToken, job.id, { scheduledAt: null }),
      FORMAT_MESSAGE,
    );
    expectScheduleIssue(() => rescheduleJob(authToken, job.id, {}), FORMAT_MESSAGE);
    expectScheduleIssue(
      () => rescheduleJob(authToken, job.id, { scheduledAt: "2030-06-01T12:00:00" }),
      FORMAT_MESSAGE,
    );
    expectScheduleIssue(
      () => rescheduleJob(authToken, job.id, { scheduledAt: iso(limit + 1) }),
      HORIZON_MESSAGE,
    );
    expect(writeState(job.id)).toEqual(before);

    expect(rescheduleJob(authToken, job.id, { scheduledAt: iso(limit) }).scheduledAt).toBe(
      iso(limit),
    );
  });
});

describe("refused schedule mutations", () => {
  const operations = [
    [
      "rescheduleJob",
      (authToken, jobId) => rescheduleJob(authToken, jobId, { scheduledAt: iso(SCHEDULE_MS + 1) }),
    ],
    ["cancelScheduledJob", (authToken, jobId) => cancelScheduledJob(authToken, jobId)],
  ];

  describe.each(operations)("%s", (_name, mutate) => {
    it.each([
      ["processing", "status = 'processing', processing_started_at = ?", NOT_PENDING_MESSAGE],
      ["sent", "status = 'sent', sent_at = ?", NOT_PENDING_MESSAGE],
      ["failed", "status = 'failed', last_error = 'boom', updated_at = ?", NOT_PENDING_MESSAGE],
      ["delivery_uncertain", "status = 'delivery_uncertain', updated_at = ?", NOT_PENDING_MESSAGE],
    ])("refuses a %s job and writes nothing", (_status, assignment, message) => {
      const { authToken } = createFixture();
      const job = enqueueScheduled(authToken);

      setRow(job.id, assignment, iso(T0));

      const before = writeState(job.id);

      expect(capture(() => mutate(authToken, job.id)).error?.message).toBe(message);
      expect(writeState(job.id)).toEqual(before);
    });

    it("refuses a job without a schedule", () => {
      const { authToken } = createFixture();
      const job = enqueueMail(authToken, createSendMailInput(), "queued");
      const before = writeState(job.id);

      expect(capture(() => mutate(authToken, job.id)).error?.message).toBe("Job has no schedule");
      expect(writeState(job.id)).toEqual(before);
    });

    it("reports a missing job and a deleted job as not found", () => {
      const { authToken } = createFixture();
      const job = enqueueScheduled(authToken);

      deleteJob("system", "systemAdmin", job.id);

      expect(capture(() => mutate(authToken, job.id)).error?.message).toBe("Job not found");
      expect(capture(() => mutate(authToken, "missing-job")).error?.message).toBe("Job not found");
    });

    it("refuses another application's job", () => {
      const { authToken } = createFixture("Owner");
      const { authToken: foreignToken } = createFixture("Foreign");
      const job = enqueueScheduled(authToken);
      const before = writeState(job.id);

      expect(capture(() => mutate(foreignToken, job.id)).error?.message).toBe(OWNERSHIP_MESSAGE);
      expect(writeState(job.id)).toEqual(before);
    });

    it("refuses an administrator token", () => {
      const { adminToken, authToken } = createFixture();
      const job = enqueueScheduled(authToken);
      const before = writeState(job.id);

      expect(capture(() => mutate(adminToken, job.id)).error?.message).toBe(OWNERSHIP_MESSAGE);
      expect(writeState(job.id)).toEqual(before);
    });

    it("refuses a dashboard test job with the ownership error", () => {
      const { application, authToken } = createFixture();
      const job = enqueueScheduled(authToken);

      getDatabase()
        .prepare(
          `INSERT INTO dashboard_test_attempts (application_id, request_id, job_id, config_revision, created_at)
          VALUES (?, 'request-1', ?, 1, ?)`,
        )
        .run(application.id, job.id, iso(T0));

      const before = writeState(job.id);

      expect(capture(() => mutate(authToken, job.id)).error?.message).toBe(OWNERSHIP_MESSAGE);
      expect(writeState(job.id)).toEqual(before);
    });
  });
});

describe("cancelScheduledJob", () => {
  it.each([
    ["queued", () => {}],
    [
      "paused",
      (jobId) => {
        pauseJob("system", "systemAdmin", jobId);
      },
    ],
    [
      "retry_scheduled",
      (jobId) => {
        setRow(jobId, "status = 'retry_scheduled', retry_count = 1, next_retry_at = ?", iso(T0));
      },
    ],
  ])(
    "cancels a %s job, clears its content and records event and audit",
    async (_status, prepare) => {
      const { application, authToken } = createFixture();
      const job = enqueueScheduled(authToken, iso(SCHEDULE_MS), {
        attachments: [
          {
            contentBase64: createBase64Payload(16),
            contentDisposition: "attachment",
            contentType: "text/plain",
            filename: "note.txt",
          },
        ],
        headers: { "X-Secret": "value" },
        idempotencyKey: "key-cancel",
        subject: "Keep this subject",
      });

      prepare(job.id);

      const before = writeState(job.id);

      setClock(T0 + 1_000);
      expect(cancelScheduledJob(authToken, job.id)).toBeUndefined();

      const after = writeState(job.id);

      expect(after.row).toMatchObject({
        attachments_json: "[]",
        deleted_at: iso(T0 + 1_000),
        headers_json: "{}",
        html: "",
        idempotency_key: null,
        status: "cancelled",
        text_body: "",
        updated_at: iso(T0 + 1_000),
      });
      // Metadata and history survive; only content is cleared.
      expect(after.row).toMatchObject({
        message_id: before.row.message_id,
        scheduled_at: iso(SCHEDULE_MS),
        subject: "Keep this subject",
        to_address: "recipient@example.com",
      });
      expect(after.events.slice(0, before.events.length)).toEqual(before.events);
      expect(after.events.at(-1)).toEqual({
        details: { deleted: true, scheduleCancelled: true },
        status: "cancelled",
      });
      expect(after.audits.slice(0, before.audits.length)).toEqual(before.audits);
      expect(after.audits.at(-1)).toEqual({
        action: "mail_job.schedule_cancelled",
        actorId: application.id,
        actorType: "application",
        details: {},
      });

      // Soft-delete visibility and no further attempts.
      expect(() => getJob(job.id)).toThrowError("Job not found");
      expect(() => getJobStatusView(job.id)).toThrowError("Job not found");
      expect(getJobDeliveryStatus(job.id).deliveryStatus).toBe("unknown");

      setClock(SCHEDULE_MS + DAY_MS);
      await expect(processDueJobs()).resolves.toEqual([]);
      await expect(processJob(job.id)).rejects.toThrowError("Job not found");
      expect(sendMail).not.toHaveBeenCalled();
    },
  );

  it("cannot be cancelled twice", () => {
    const { authToken } = createFixture();
    const job = enqueueScheduled(authToken);

    cancelScheduledJob(authToken, job.id);

    expect(capture(() => cancelScheduledJob(authToken, job.id)).error?.message).toBe(
      "Job not found",
    );
  });
});

describe("claim versus mutation ordering", () => {
  it("claim first: a mutation during the worker attempt is refused and records nothing", async () => {
    const { authToken } = createFixture();
    const job = enqueueScheduled(authToken);
    const inFlight = {};

    sendMail.mockImplementation(async () => {
      const before = writeState(job.id);

      inFlight.status = jobRow(job.id).status;
      inFlight.reschedule = capture(() =>
        rescheduleJob(authToken, job.id, { scheduledAt: iso(SCHEDULE_MS + 60_000) }),
      );
      inFlight.cancel = capture(() => cancelScheduledJob(authToken, job.id));
      inFlight.unchanged = JSON.stringify(writeState(job.id)) === JSON.stringify(before);

      return { messageId: "provider-msg-1" };
    });

    setClock(SCHEDULE_MS);
    await processDueJobs();

    expect(inFlight.status).toBe("processing");
    expect(inFlight.reschedule.error?.message).toBe(NOT_PENDING_MESSAGE);
    expect(inFlight.cancel.error?.message).toBe(NOT_PENDING_MESSAGE);
    expect(inFlight.unchanged).toBe(true);
    expect(sendMail).toHaveBeenCalledTimes(1);
    expect(getJob(job.id)).toMatchObject({ scheduledAt: iso(SCHEDULE_MS), status: "sent" });
    expect(eventsOf(job.id).some((event) => event.details.rescheduled)).toBe(false);
    expect(auditsOf(job.id).map((audit) => audit.action)).not.toContain("mail_job.rescheduled");
    expect(auditsOf(job.id).map((audit) => audit.action)).not.toContain(
      "mail_job.schedule_cancelled",
    );
  });

  it("claim first through processJob: the same refusal applies", async () => {
    const { authToken } = createFixture();
    const job = enqueueScheduled(authToken, iso(T0 - 1_000));
    const outcome = {};

    sendMail.mockImplementation(async () => {
      outcome.cancel = capture(() => cancelScheduledJob(authToken, job.id));

      return { messageId: "provider-msg-1" };
    });

    await processJob(job.id);

    expect(outcome.cancel.error?.message).toBe(NOT_PENDING_MESSAGE);
    expect(getJob(job.id).status).toBe("sent");
    expect(jobRow(job.id).html).toBe("<p>Hello</p>");
  });

  it("mutation first: a cancelled job is never claimed", async () => {
    const { authToken } = createFixture();
    const job = enqueueScheduled(authToken);

    cancelScheduledJob(authToken, job.id);
    setClock(SCHEDULE_MS);

    await expect(processDueJobs()).resolves.toEqual([]);
    await expect(processJob(job.id)).rejects.toThrowError("Job not found");
    expect(sendMail).not.toHaveBeenCalled();
    expect(eventsOf(job.id).some((event) => event.status === "processing")).toBe(false);
  });

  it("mutation first: a postponed job is not claimed at its old instant", async () => {
    const { authToken } = createFixture();
    const job = enqueueScheduled(authToken);

    rescheduleJob(authToken, job.id, { scheduledAt: iso(SCHEDULE_MS + 60_000) });
    setClock(SCHEDULE_MS);
    await processDueJobs();
    await processJob(job.id);

    expect(sendMail).not.toHaveBeenCalled();
    expect(getJob(job.id).status).toBe("queued");
  });

  it("a scheduled retry makes the job mutable again", async () => {
    const { authToken } = createFixture();
    const job = enqueueScheduled(authToken);

    sendMail.mockRejectedValueOnce(Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }));
    setClock(SCHEDULE_MS);
    await processDueJobs();

    expect(getJob(job.id).status).toBe("retry_scheduled");
    expect(rescheduleJob(authToken, job.id, { scheduledAt: iso(SCHEDULE_MS + 60_000) })).toEqual({
      jobId: job.id,
      scheduledAt: iso(SCHEDULE_MS + 60_000),
    });
    expect(eventsOf(job.id).at(-1)?.status).toBe("retry_scheduled");
  });
});

describe("administrator deleteJob", () => {
  it("clears the content, writes the existing event and audit and releases the key", () => {
    const { authToken } = createFixture();
    const job = enqueueScheduled(authToken, iso(SCHEDULE_MS), {
      attachments: [
        {
          contentBase64: createBase64Payload(4),
          contentDisposition: "attachment",
          contentType: "text/plain",
          filename: "note.txt",
        },
      ],
      headers: { "X-Custom": "value" },
      idempotencyKey: "key-delete",
    });

    setClock(T0 + 1_000);
    deleteJob("system-admin-1", "systemAdmin", job.id);

    const after = jobRow(job.id);

    expect(after).toMatchObject({
      attachments_json: "[]",
      deleted_at: iso(T0 + 1_000),
      headers_json: "{}",
      html: "",
      idempotency_key: null,
      status: "cancelled",
      text_body: "",
    });
    expect(eventsOf(job.id).at(-1)).toEqual({ details: { deleted: true }, status: "cancelled" });
    expect(auditsOf(job.id).at(-1)).toEqual({
      action: "mail_job.deleted",
      actorId: "system-admin-1",
      actorType: "systemAdmin",
      details: {},
    });
  });

  it("refuses a processing job with its existing error and writes nothing", async () => {
    const { authToken } = createFixture();
    const job = enqueueMail(authToken, createSendMailInput(), "queued");
    const outcome = {};

    sendMail.mockImplementation(async () => {
      const before = writeState(job.id);

      outcome.error = capture(() => deleteJob("system-admin-1", "systemAdmin", job.id)).error;
      outcome.unchanged = JSON.stringify(writeState(job.id)) === JSON.stringify(before);

      return { messageId: "provider-msg-1" };
    });

    await processDueJobs();

    expect(outcome.error?.message).toBe("Processing jobs cannot be deleted");
    expect(outcome.unchanged).toBe(true);
    expect(getJob(job.id).status).toBe("sent");
  });

  it("refuses a sent job and a missing job", async () => {
    const { authToken } = createFixture();
    const job = enqueueMail(authToken, createSendMailInput(), "queued");

    await processDueJobs();

    const before = writeState(job.id);

    expect(capture(() => deleteJob("system-admin-1", "systemAdmin", job.id)).error?.message).toBe(
      "Sent jobs cannot be deleted",
    );
    expect(writeState(job.id)).toEqual(before);
    expect(
      capture(() => deleteJob("system-admin-1", "systemAdmin", "missing-job")).error?.message,
    ).toBe("Job not found");
  });

  it("reports an already deleted job as not found", () => {
    const { authToken } = createFixture();
    const job = enqueueMail(authToken, createSendMailInput(), "queued");

    deleteJob("system-admin-1", "systemAdmin", job.id);

    expect(capture(() => deleteJob("system-admin-1", "systemAdmin", job.id)).error?.message).toBe(
      "Job not found",
    );
  });
});

describe("late attempt after reaping and cancellation", () => {
  // Scenario: the worker claims a scheduled job and stalls before the SMTP handoff (DNS
  // lookup). The attempt times out and is reaped, the owner cancels the job, then the
  // stalled attempt resumes.
  async function stallReapAndCancel() {
    const { authToken } = createFixture();

    setClock(T0 - 3_000);

    const stalled = enqueueScheduled(authToken, iso(T0 - 2_000));

    setClock(T0 - 1_000);

    const other = enqueueMail(authToken, createSendMailInput({ html: "<p>Other</p>" }), "queued");
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });

    setClock(T0);
    lookupSmtpHost.mockImplementationOnce(async () => {
      await gate;

      return [{ address: "8.8.8.8", family: 4 }];
    });

    const tick = processDueJobs().then(
      (processed) => ({ processed }),
      (error) => ({ error }),
    );

    await until(() => lookupSmtpHost.mock.calls.length > 0);
    expect(getJob(stalled.id).status).toBe("processing");

    setClock(T0 + 10_000);
    expect(reapTimedOutProcessingJobs(iso(T0 + 10_000), 5_000)).toEqual({
      rescheduled: 1,
      uncertain: 0,
    });
    cancelScheduledJob(authToken, stalled.id);
    release();

    return { other, outcome: await tick, stalled };
  }

  it("never reaches SMTP for the cancelled job and keeps it cancelled and cleared", async () => {
    const { stalled } = await stallReapAndCancel();

    expect(sendMail.mock.calls.map(([message]) => message.html)).not.toContain("<p>Hello</p>");
    expect(jobRow(stalled.id)).toMatchObject({
      attachments_json: "[]",
      html: "",
      status: "cancelled",
    });
    expect(eventsOf(stalled.id).map((event) => event.status)).not.toContain("sent");
  });

  it("does not abort the worker tick for other due jobs", async () => {
    const { other, outcome } = await stallReapAndCancel();

    expect(outcome.error).toBeUndefined();
    expect(getJob(other.id).status).toBe("sent");
  });
});
