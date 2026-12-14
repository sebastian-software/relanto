/* eslint-disable @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-type-assertion, max-params, no-await-in-loop, vitest/require-top-level-describe -- HTTP-level tests drive the real route handlers against a temporary SQLite database; JSON bodies are asserted untyped, and the database hooks apply to every describe block in this file. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.APP_SESSION_SECRET = "test-session-secret-with-at-least-32-chars";
});

vi.mock("../lib/server/bootstrap.server", () => ({
  ensureRuntimeStarted: () => undefined,
}));

import {
  authenticateAccessToken,
  createApplication,
  createApplicationAdmin,
  createApplicationToken,
  getDashboardTestConfig,
  getJob,
  issueClientAccessToken,
  listJobs,
  pauseJob,
  processDueJobs,
  processJob,
  resetDatabase,
  runDashboardTestMail,
  upsertSmtpConfig,
} from "@relanto/backend";

// Fixture-only access to backend internals that the package entry point does not export.
// The relative path resolves to the very module instances `@relanto/backend` uses.
import { getDatabase } from "../../../backend/src/db";
import { resetSmtpTestDependencies, setSmtpTestDependencies } from "../../../backend/src/service";
import { commitSession, getSession } from "../lib/server/session.server";
import * as jobsRoute from "./api.jobs";
import * as jobRoute from "./api.jobs.$jobId";
import * as cancelRoute from "./api.jobs.$jobId.cancel";
import * as deliveryStatusRoute from "./api.jobs.$jobId.delivery-status";
import * as scheduleRoute from "./api.jobs.$jobId.schedule";
import * as batchDeliveryStatusRoute from "./api.jobs.delivery-status";
import * as sendRoute from "./api.send";

const NOW = new Date("2026-12-14T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1000;
const OWNERSHIP_MESSAGE = "Token cannot read a job outside its ownership";
const INELIGIBLE_MESSAGE = "Only pending scheduled jobs can be rescheduled or cancelled";

type Json = Record<string, any>;
type Context = Awaited<ReturnType<typeof createContext>>;

let tempDir = "";
let sequence = 0;
let sendMail = vi.fn();

function createContext(label: string) {
  const admin = createApplicationAdmin("system-admin-1", "systemAdmin", {
    label: `Admin ${label}`,
  });
  const application = createApplication("system-admin-1", "systemAdmin", {
    applicationAdminId: admin.id,
    label: `App ${label}`,
  });

  upsertSmtpConfig(admin.id, "applicationAdmin", {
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
    sendRateLimitPerMinute: 1000,
    socketTimeoutMs: 20_000,
    username: "mailer@example.com",
  });

  const issue = (scopes: Array<"readStatus" | "send">) => {
    const created = createApplicationToken("system-admin-1", "systemAdmin", {
      applicationId: application.id,
      label: `Token ${scopes.join("+")}`,
      retainAttachmentsDays: 30,
      retainErrorDetailsDays: 30,
      retainFailedJobsDays: 30,
      retainSentJobsDays: 30,
      scopes,
    });

    // The access token is issued per request so that clock changes never expire it.
    return () =>
      issueClientAccessToken({
        clientId: created.clientId,
        clientSecret: created.clientSecret,
      }).accessToken;
  };

  return {
    application,
    readOnly: issue(["readStatus"]),
    readWrite: issue(["readStatus", "send"]),
    sendOnly: issue(["send"]),
  };
}

async function systemAdminCookie(): Promise<string> {
  const session = await getSession();

  session.set("systemAdminUser", { groups: [], label: "Admin", oidcSubject: "sys-1" });

  return (await commitSession(session)).split(";")[0];
}

type Credential = (() => string) | undefined | { cookie: string };

function request(method: string, path: string, credential: Credential, body?: unknown): Request {
  const headers: Record<string, string> = {};

  if (typeof credential === "function") {
    headers.authorization = `Bearer ${credential()}`;
  } else if (credential) {
    headers.cookie = credential.cookie;
  }

  if (body !== undefined) {
    headers["content-type"] = "application/json";
  }

  return new Request(`http://localhost${path}`, {
    body: body === undefined ? undefined : JSON.stringify(body),
    headers,
    method,
  });
}

async function read(response: Response): Promise<{ body: Json; status: number }> {
  return { body: (await response.json()) as Json, status: response.status };
}

function mail(overrides: Record<string, unknown> = {}) {
  sequence += 1;

  return {
    from: "sender@example.com",
    html: "<p>Hello</p>",
    messageId: `msg-${String(sequence)}`,
    subject: "Subject",
    text: "Hello",
    to: "recipient@example.com",
    ...overrides,
  };
}

async function send(credential: Credential, body: Record<string, unknown>) {
  return read(
    await sendRoute.action({ request: request("POST", "/api/v1/send", credential, body) }),
  );
}

async function schedule(credential: Credential, jobId: string, body: unknown) {
  return read(
    await scheduleRoute.action({
      params: { jobId },
      request: request("PATCH", `/api/v1/jobs/${jobId}/schedule`, credential, body),
    }),
  );
}

async function cancel(credential: Credential, jobId: string, method = "POST") {
  return read(
    await cancelRoute.action({
      params: { jobId },
      request: request(method, `/api/v1/jobs/${jobId}/cancel`, credential),
    }),
  );
}

async function readJob(credential: Credential, jobId: string) {
  return read(
    await jobRoute.loader({
      params: { jobId },
      request: request("GET", `/api/v1/jobs/${jobId}`, credential),
    }),
  );
}

async function scheduledJob(context: Context, scheduledAt: string, extra = {}): Promise<string> {
  const { body, status } = await send(context.sendOnly, mail({ scheduledAt, ...extra }));

  expect(status).toBe(200);

  return body.jobId as string;
}

function jobCount(): number {
  return listJobs().length;
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "relanto-scheduled-routes-test-"));
  process.env.MAILER_DB_PATH = join(tempDir, "mailer.sqlite");
  process.env.MAILER_SECRET_KEY = "test-mailer-secret-with-at-least-32-chars";
  resetDatabase();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  sendMail = vi.fn().mockResolvedValue({ messageId: "provider-message" });
  setSmtpTestDependencies({
    createMailerTransport: () => ({ close: vi.fn(), sendMail, verify: vi.fn() }) as never,
    lookupSmtpHost: vi.fn().mockResolvedValue([{ address: "203.0.114.42", family: 4 }]),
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

describe("POST /api/v1/send with scheduledAt", () => {
  it.each([
    ["queued", "2026-12-15T10:00:00Z", "2026-12-15T10:00:00.000Z"],
    ["queued", "2026-12-15T11:00:00+01:00", "2026-12-15T10:00:00.000Z"],
    ["queued", "2026-12-15T05:30:00.5-05:00", "2026-12-15T10:30:00.500Z"],
    ["queued", "2026-12-15t10:00:00z", "2026-12-15T10:00:00.000Z"],
    [undefined, "2026-12-15T10:00:00Z", "2026-12-15T10:00:00.000Z"],
    [undefined, "2026-12-15T11:00:00.123+01:00", "2026-12-15T10:00:00.123Z"],
  ])("accepts mode %s with %s and stores %s", async (deliveryMode, scheduledAt, normalized) => {
    const context = createContext("accept");
    const { body, status } = await send(context.sendOnly, mail({ deliveryMode, scheduledAt }));

    expect(status).toBe(200);
    expect(body).toMatchObject({ ok: true, status: "queued" });
    expect(getJob(body.jobId as string).scheduledAt).toBe(normalized);
    expect(sendMail).not.toHaveBeenCalled();
  });

  it("accepts a past timestamp and the exact 365 day horizon", async () => {
    const context = createContext("bounds");

    await expect(
      send(context.sendOnly, mail({ scheduledAt: "2026-12-13T12:00:00Z" })),
    ).resolves.toMatchObject({ status: 200 });
    await expect(
      send(
        context.sendOnly,
        mail({ scheduledAt: new Date(NOW.getTime() + 365 * DAY_MS).toISOString() }),
      ),
    ).resolves.toMatchObject({ status: 200 });
  });

  it.each([
    ["not a date", "not-a-date"],
    ["null", null],
    ["a number", 1_765_000_000],
    ["a missing zone", "2026-12-15T10:00:00"],
    ["a date without time", "2026-12-15"],
    ["an invalid calendar date", "2026-02-30T10:00:00Z"],
    ["a leap second", "2026-12-31T23:59:60Z"],
    ["excess precision", "2026-12-15T10:00:00.1234Z"],
    ["the unknown offset -00:00", "2026-12-15T10:00:00-00:00"],
    ["more than 365 days ahead", new Date(NOW.getTime() + 365 * DAY_MS + 1).toISOString()],
  ])("rejects %s with a scheduledAt issue and creates no job", async (_label, scheduledAt) => {
    const context = createContext("invalid");
    const { body, status } = await send(context.sendOnly, mail({ scheduledAt }));

    expect(status).toBe(400);
    expect(body).toMatchObject({ error: "Validation failed", ok: false });
    expect(body.issues.map((issue: Json) => issue.path)).toContainEqual(["scheduledAt"]);
    expect(jobCount()).toBe(0);
  });

  it("rejects direct delivery with scheduledAt and creates no job", async () => {
    const context = createContext("direct");
    const { body, status } = await send(
      context.sendOnly,
      mail({ deliveryMode: "direct", scheduledAt: "2026-12-15T10:00:00Z" }),
    );

    expect(status).toBe(400);
    expect(body.issues.map((issue: Json) => issue.path)).toContainEqual(["scheduledAt"]);
    expect(jobCount()).toBe(0);
    expect(sendMail).not.toHaveBeenCalled();
  });

  it.each([
    ["without scheduledAt", {}],
    ["with an invalid scheduledAt", { scheduledAt: "nope" }],
  ])("keeps answering 413 for oversized attachments %s", async (_label, extra) => {
    const context = createContext("oversized");
    // Five 4 MiB files exceed the 20 MiB total limit, while each stays below its own limit.
    const attachment = {
      contentBase64: Buffer.alloc(4 * 1024 * 1024 + 1, 97).toString("base64"),
      contentType: "text/plain",
      filename: "a.txt",
    };
    const { body, status } = await send(
      context.sendOnly,
      mail({ attachments: Array.from({ length: 5 }, () => attachment), ...extra }),
    );

    expect(status).toBe(413);
    expect(body.issues.map((issue: Json) => issue.path)).toContainEqual(["attachments"]);
    expect(jobCount()).toBe(0);
  });

  it("keeps unscheduled queued and direct sends unchanged", async () => {
    const context = createContext("unscheduled");
    const queued = await send(context.sendOnly, mail());

    expect(queued.status).toBe(200);
    expect(queued.body).toStrictEqual({
      acceptedAt: expect.any(String),
      jobId: expect.any(String),
      ok: true,
      status: "queued",
    });
    expect(getJob(queued.body.jobId as string).scheduledAt).toBeUndefined();

    const direct = await send(context.sendOnly, mail({ deliveryMode: "direct" }));

    expect(direct.status).toBe(200);
    expect(direct.body).toMatchObject({ ok: true, status: "sent" });
    expect(sendMail).toHaveBeenCalledTimes(1);
  });

  it("returns a system admin session 403 before any job is created", async () => {
    createContext("admin");
    const cookie = await systemAdminCookie();
    const { status } = await send({ cookie }, mail({ scheduledAt: "2026-12-15T10:00:00Z" }));

    expect(status).toBe(403);
    expect(jobCount()).toBe(0);
  });
});

describe("POST /api/v1/send replays of scheduled jobs", () => {
  it("keeps the schedule on a replay, also for an unscheduled original", async () => {
    const context = createContext("replay");
    const first = await send(
      context.sendOnly,
      mail({ idempotencyKey: "key-scheduled", scheduledAt: "2026-12-20T10:00:00Z" }),
    );
    const replay = await send(
      context.sendOnly,
      mail({ idempotencyKey: "key-scheduled", scheduledAt: "2026-12-25T10:00:00Z" }),
    );
    const plain = await send(context.sendOnly, mail({ idempotencyKey: "key-plain" }));
    const plainReplay = await send(
      context.sendOnly,
      mail({ idempotencyKey: "key-plain", scheduledAt: "2026-12-25T10:00:00Z" }),
    );

    expect(replay.body.jobId).toBe(first.body.jobId);
    expect(getJob(first.body.jobId as string).scheduledAt).toBe("2026-12-20T10:00:00.000Z");
    expect(plainReplay.body.jobId).toBe(plain.body.jobId);
    expect(getJob(plain.body.jobId as string).scheduledAt).toBeUndefined();
  });

  it("keeps the replay schedule after a reschedule", async () => {
    const context = createContext("replay-resched");
    const jobId = await scheduledJob(context, "2026-12-20T10:00:00Z", { idempotencyKey: "k" });

    await schedule(context.sendOnly, jobId, { scheduledAt: "2026-12-22T10:00:00Z" });
    const replay = await send(
      context.sendOnly,
      mail({ idempotencyKey: "k", scheduledAt: "2026-12-30T10:00:00Z" }),
    );

    expect(replay.body.jobId).toBe(jobId);
    expect(getJob(jobId).scheduledAt).toBe("2026-12-22T10:00:00.000Z");
  });

  it("answers a direct replay with 409 and no attempt before and after the time", async () => {
    const context = createContext("direct-replay");
    const jobId = await scheduledJob(context, "2026-12-14T13:00:00Z", { idempotencyKey: "k" });
    const direct = async () =>
      send(context.sendOnly, mail({ deliveryMode: "direct", idempotencyKey: "k" }));

    const before = await direct();

    expect(before.status).toBe(409);
    expect(before.body).toMatchObject({ jobId, ok: false, status: "queued" });

    vi.setSystemTime(new Date("2026-12-14T14:00:00.000Z"));
    const after = await direct();

    expect(after.status).toBe(409);
    expect(after.body).toMatchObject({ jobId, ok: false, status: "queued" });
    expect(sendMail).not.toHaveBeenCalled();
    expect(getJob(jobId).status).toBe("queued");
  });

  it("answers a direct replay with 200 once the worker sent the scheduled job", async () => {
    const context = createContext("direct-sent");
    const jobId = await scheduledJob(context, "2026-12-14T13:00:00Z", { idempotencyKey: "k" });

    vi.setSystemTime(new Date("2026-12-14T13:00:00.000Z"));
    await processDueJobs();
    expect(sendMail).toHaveBeenCalledTimes(1);

    const replay = await send(
      context.sendOnly,
      mail({ deliveryMode: "direct", idempotencyKey: "k" }),
    );

    expect(replay.status).toBe(200);
    expect(replay.body).toMatchObject({ jobId, ok: true, status: "sent" });
    expect(sendMail).toHaveBeenCalledTimes(1);
  });
});

describe("status reads of scheduled jobs", () => {
  it("expose the normalized scheduledAt, reflect a reschedule and omit it when unscheduled", async () => {
    const context = createContext("status");
    const scheduledId = await scheduledJob(context, "2026-12-20T11:00:00+01:00");
    const plain = await send(context.sendOnly, mail());
    const plainId = plain.body.jobId as string;
    const readAll = async () => {
      const single = await readJob(context.readOnly, scheduledId);
      const list = await read(
        await jobsRoute.loader({ request: request("GET", "/api/v1/jobs", context.readOnly) }),
      );
      const delivery = await read(
        await deliveryStatusRoute.loader({
          params: { jobId: scheduledId },
          request: request("GET", `/api/v1/jobs/${scheduledId}/delivery-status`, context.readOnly),
        }),
      );
      const batch = await read(
        await batchDeliveryStatusRoute.action({
          request: request("POST", "/api/v1/jobs/delivery-status", context.readOnly, {
            jobIds: [scheduledId, plainId],
          }),
        }),
      );

      return { batch, delivery, list, single };
    };

    const before = await readAll();

    expect(before.single.body.job.scheduledAt).toBe("2026-12-20T10:00:00.000Z");
    expect(before.delivery.body.status.scheduledAt).toBe("2026-12-20T10:00:00.000Z");
    expect(before.list.body.jobs.find((job: Json) => job.id === scheduledId).scheduledAt).toBe(
      "2026-12-20T10:00:00.000Z",
    );
    expect(before.list.body.jobs.find((job: Json) => job.id === plainId)).not.toHaveProperty(
      "scheduledAt",
    );
    expect(before.batch.body.statuses.find((s: Json) => s.jobId === scheduledId).scheduledAt).toBe(
      "2026-12-20T10:00:00.000Z",
    );
    expect(before.batch.body.statuses.find((s: Json) => s.jobId === plainId)).not.toHaveProperty(
      "scheduledAt",
    );
    expect((await readJob(context.readOnly, plainId)).body.job).not.toHaveProperty("scheduledAt");

    await schedule(context.sendOnly, scheduledId, { scheduledAt: "2026-12-22T08:00:00-02:00" });
    const after = await readAll();

    expect(after.single.body.job.scheduledAt).toBe("2026-12-22T10:00:00.000Z");
    expect(after.delivery.body.status.scheduledAt).toBe("2026-12-22T10:00:00.000Z");
    expect(after.list.body.jobs.find((job: Json) => job.id === scheduledId).scheduledAt).toBe(
      "2026-12-22T10:00:00.000Z",
    );
    expect(after.batch.body.statuses.find((s: Json) => s.jobId === scheduledId).scheduledAt).toBe(
      "2026-12-22T10:00:00.000Z",
    );
  });
});

describe("PATCH /api/v1/jobs/:jobId/schedule", () => {
  it("returns exactly ok, jobId and the normalized time for a send-only token", async () => {
    const context = createContext("patch");
    const jobId = await scheduledJob(context, "2026-12-20T10:00:00Z");
    const response = await schedule(context.sendOnly, jobId, {
      scheduledAt: "2026-12-19T09:00:00.25+02:00",
    });

    expect(response.status).toBe(200);
    expect(response.body).toStrictEqual({
      jobId,
      ok: true,
      scheduledAt: "2026-12-19T07:00:00.250Z",
    });
    // The send-only token cannot read the job, so the mutation response is all it sees.
    expect((await readJob(context.sendOnly, jobId)).status).toBe(403);
  });

  it("moves a schedule earlier and later and keeps the job content", async () => {
    const context = createContext("move");
    const jobId = await scheduledJob(context, "2026-12-20T10:00:00Z");

    await schedule(context.sendOnly, jobId, { scheduledAt: "2026-12-15T10:00:00Z" });
    expect(getJob(jobId)).toMatchObject({
      html: "<p>Hello</p>",
      scheduledAt: "2026-12-15T10:00:00.000Z",
      status: "queued",
    });

    await schedule(context.sendOnly, jobId, { scheduledAt: "2026-12-28T10:00:00Z" });
    expect(getJob(jobId).scheduledAt).toBe("2026-12-28T10:00:00.000Z");
  });

  it("keeps a paused job paused and lets a past time make a queued job due now", async () => {
    const context = createContext("paused");
    const pausedId = await scheduledJob(context, "2026-12-20T10:00:00Z");
    const queuedId = await scheduledJob(context, "2026-12-20T10:00:00Z");

    pauseJob("system-admin-1", "systemAdmin", pausedId);
    expect(
      await schedule(context.sendOnly, pausedId, { scheduledAt: "2026-12-21T10:00:00Z" }),
    ).toMatchObject({ status: 200 });
    expect(getJob(pausedId).status).toBe("paused");

    await schedule(context.sendOnly, queuedId, { scheduledAt: "2026-12-14T11:00:00Z" });
    await processDueJobs();
    expect(getJob(queuedId).status).toBe("sent");
    expect(getJob(pausedId).status).toBe("paused");
    expect(sendMail).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["an invalid value", { scheduledAt: "tomorrow" }],
    ["null", { scheduledAt: null }],
    ["a missing field", {}],
    ["a missing zone", { scheduledAt: "2026-12-20T10:00:00" }],
    ["more than 365 days ahead", { scheduledAt: "2027-12-15T12:00:00.001Z" }],
  ])("answers 400 with a scheduledAt issue for %s and changes nothing", async (_label, payload) => {
    const context = createContext("patch-invalid");
    const jobId = await scheduledJob(context, "2026-12-20T10:00:00Z");
    const { body, status } = await schedule(context.sendOnly, jobId, payload);

    expect(status).toBe(400);
    expect(body).toMatchObject({ error: "Validation failed", ok: false });
    expect(body.issues.map((issue: Json) => issue.path)).toContainEqual(["scheduledAt"]);
    expect(getJob(jobId).scheduledAt).toBe("2026-12-20T10:00:00.000Z");
  });

  it("answers 401 without credentials and 403 without the send scope", async () => {
    const context = createContext("patch-auth");
    const jobId = await scheduledJob(context, "2026-12-20T10:00:00Z");
    const body = { scheduledAt: "2026-12-21T10:00:00Z" };

    expect((await schedule(undefined, jobId, body)).status).toBe(401);
    expect((await schedule(context.readOnly, jobId, body)).status).toBe(403);
    expect(getJob(jobId).scheduledAt).toBe("2026-12-20T10:00:00.000Z");
  });

  it("answers 403 for a job of a foreign application", async () => {
    const own = createContext("own");
    const foreign = createContext("foreign");
    const jobId = await scheduledJob(foreign, "2026-12-20T10:00:00Z");
    const { body, status } = await schedule(own.sendOnly, jobId, {
      scheduledAt: "2026-12-21T10:00:00Z",
    });

    expect(status).toBe(403);
    expect(body).toStrictEqual({ error: OWNERSHIP_MESSAGE, ok: false });
    expect(getJob(jobId).scheduledAt).toBe("2026-12-20T10:00:00.000Z");
  });

  it("answers 403 for a system admin session", async () => {
    const context = createContext("patch-admin");
    const jobId = await scheduledJob(context, "2026-12-20T10:00:00Z");
    const { body, status } = await schedule({ cookie: await systemAdminCookie() }, jobId, {
      scheduledAt: "2026-12-21T10:00:00Z",
    });

    expect(status).toBe(403);
    expect(body).toMatchObject({
      error: "System admin session cannot reschedule mail via API",
      ok: false,
    });
    expect(getJob(jobId).scheduledAt).toBe("2026-12-20T10:00:00.000Z");
  });

  it("answers 403 for a dashboard test job", async () => {
    const context = createContext("patch-dashboard");
    const attempt = await runDashboardTestMail({
      actorId: "system-admin-1",
      applicationId: context.application.id,
      expectedConfig: getDashboardTestConfig(context.application.id)!,
      recipientEmail: "admin@example.com",
      requestId: "dashboard-request",
    });
    const { body, status } = await schedule(context.sendOnly, attempt.jobId, {
      scheduledAt: "2026-12-21T10:00:00Z",
    });

    expect(status).toBe(403);
    expect(body).toStrictEqual({ error: OWNERSHIP_MESSAGE, ok: false });
  });

  it("answers 404 for a missing and a cancelled job", async () => {
    const context = createContext("patch-missing");
    const jobId = await scheduledJob(context, "2026-12-20T10:00:00Z");
    const body = { scheduledAt: "2026-12-21T10:00:00Z" };

    await cancel(context.sendOnly, jobId);

    expect(await schedule(context.sendOnly, "job_missing", body)).toStrictEqual({
      body: { error: "Job not found", ok: false },
      status: 404,
    });
    expect(await schedule(context.sendOnly, jobId, body)).toStrictEqual({
      body: { error: "Job not found", ok: false },
      status: 404,
    });
  });

  it("answers 409 for a job without a schedule", async () => {
    const context = createContext("patch-unscheduled");
    const plain = await send(context.sendOnly, mail());

    expect(
      await schedule(context.sendOnly, plain.body.jobId as string, {
        scheduledAt: "2026-12-21T10:00:00Z",
      }),
    ).toStrictEqual({ body: { error: "Job has no schedule", ok: false }, status: 409 });
  });

  it("answers 409 for sent and processing jobs and leaves them untouched", async () => {
    const context = createContext("patch-ineligible");
    const sentId = await scheduledJob(context, "2026-12-14T11:00:00Z");
    await processJob(sentId);
    expect(getJob(sentId).status).toBe("sent");

    const processingId = await scheduledJob(context, "2026-12-14T11:00:00Z");
    getDatabase()
      .prepare("UPDATE mail_jobs SET status = 'processing' WHERE id = ?")
      .run(processingId);

    for (const jobId of [sentId, processingId]) {
      expect(
        await schedule(context.sendOnly, jobId, { scheduledAt: "2026-12-21T10:00:00Z" }),
      ).toStrictEqual({ body: { error: INELIGIBLE_MESSAGE, ok: false }, status: 409 });
      expect(getJob(jobId).scheduledAt).toBe("2026-12-14T11:00:00.000Z");
    }
  });
});

describe("POST /api/v1/jobs/:jobId/cancel", () => {
  it("returns exactly ok true without a body and hides the job afterwards", async () => {
    const context = createContext("cancel");
    const jobId = await scheduledJob(context, "2026-12-20T10:00:00Z", {
      attachments: [{ contentBase64: "YQ==", contentType: "text/plain", filename: "a.txt" }],
      headers: { "X-Custom": "1" },
    });

    expect(await cancel(context.sendOnly, jobId)).toStrictEqual({
      body: { ok: true },
      status: 200,
    });
    expect(await readJob(context.readWrite, jobId)).toStrictEqual({
      body: { error: "Job not found", ok: false },
      status: 404,
    });

    const list = await read(
      await jobsRoute.loader({ request: request("GET", "/api/v1/jobs", context.readOnly) }),
    );

    expect(list.body.jobs).toStrictEqual([]);
    expect(
      getDatabase()
        .prepare(
          "SELECT status, html, text_body, headers_json, attachments_json FROM mail_jobs WHERE id = ?",
        )
        .get(jobId),
    ).toStrictEqual({
      attachments_json: "[]",
      headers_json: "{}",
      html: "",
      status: "cancelled",
      text_body: "",
    });

    vi.setSystemTime(new Date("2026-12-21T00:00:00.000Z"));
    await processDueJobs();
    expect(sendMail).not.toHaveBeenCalled();
  });

  it("releases the idempotency key for a new job", async () => {
    const context = createContext("cancel-key");
    const first = await scheduledJob(context, "2026-12-20T10:00:00Z", { idempotencyKey: "k" });

    await cancel(context.sendOnly, first);
    const second = await send(context.sendOnly, mail({ idempotencyKey: "k" }));

    expect(second.status).toBe(200);
    expect(second.body.jobId).not.toBe(first);
  });

  it("answers 401 without credentials and 403 without the send scope", async () => {
    const context = createContext("cancel-auth");
    const jobId = await scheduledJob(context, "2026-12-20T10:00:00Z");

    expect((await cancel(undefined, jobId)).status).toBe(401);
    expect((await cancel(context.readOnly, jobId)).status).toBe(403);
    expect(getJob(jobId).status).toBe("queued");
  });

  it("answers 403 for a foreign application, a system admin session and a dashboard test job", async () => {
    const own = createContext("cancel-own");
    const foreign = createContext("cancel-foreign");
    const foreignJob = await scheduledJob(foreign, "2026-12-20T10:00:00Z");
    const ownJob = await scheduledJob(own, "2026-12-20T10:00:00Z");
    const attempt = await runDashboardTestMail({
      actorId: "system-admin-1",
      applicationId: own.application.id,
      expectedConfig: getDashboardTestConfig(own.application.id)!,
      recipientEmail: "admin@example.com",
      requestId: "dashboard-request",
    });

    expect(await cancel(own.sendOnly, foreignJob)).toStrictEqual({
      body: { error: OWNERSHIP_MESSAGE, ok: false },
      status: 403,
    });
    expect(await cancel(own.sendOnly, attempt.jobId)).toStrictEqual({
      body: { error: OWNERSHIP_MESSAGE, ok: false },
      status: 403,
    });

    const admin = await cancel({ cookie: await systemAdminCookie() }, ownJob);

    expect(admin.status).toBe(403);
    expect(admin.body).toMatchObject({
      error: "System admin session cannot cancel scheduled mail via API",
      ok: false,
    });
    expect(getJob(foreignJob).status).toBe("queued");
    expect(getJob(ownJob).status).toBe("queued");
  });

  it("answers 404 for a missing job and for a repeated cancel", async () => {
    const context = createContext("cancel-missing");
    const jobId = await scheduledJob(context, "2026-12-20T10:00:00Z");

    await cancel(context.sendOnly, jobId);

    for (const id of ["job_missing", jobId]) {
      expect(await cancel(context.sendOnly, id)).toStrictEqual({
        body: { error: "Job not found", ok: false },
        status: 404,
      });
    }
  });

  it("answers 409 for an unscheduled, a sent and a processing job", async () => {
    const context = createContext("cancel-ineligible");
    const plainId = (await send(context.sendOnly, mail())).body.jobId as string;
    const sentId = await scheduledJob(context, "2026-12-14T11:00:00Z");
    await processJob(sentId);
    const processingId = await scheduledJob(context, "2026-12-14T11:00:00Z");
    getDatabase()
      .prepare("UPDATE mail_jobs SET status = 'processing' WHERE id = ?")
      .run(processingId);

    expect(await cancel(context.sendOnly, plainId)).toStrictEqual({
      body: { error: "Job has no schedule", ok: false },
      status: 409,
    });

    for (const jobId of [sentId, processingId]) {
      expect(await cancel(context.sendOnly, jobId)).toStrictEqual({
        body: { error: INELIGIBLE_MESSAGE, ok: false },
        status: 409,
      });
    }

    expect(getJob(plainId).status).toBe("queued");
    expect(getJob(processingId).status).toBe("processing");
  });
});

describe("DELETE /api/v1/jobs/:jobId (administrator)", () => {
  it("still answers 409 for a processing job and 200 for a pending one that keeps its content", async () => {
    const context = createContext("delete");
    const cookie = { cookie: await systemAdminCookie() };
    const processingId = await scheduledJob(context, "2026-12-14T11:00:00Z");
    const pendingId = await scheduledJob(context, "2026-12-20T10:00:00Z");

    getDatabase()
      .prepare("UPDATE mail_jobs SET status = 'processing' WHERE id = ?")
      .run(processingId);

    const processing = await read(
      await jobRoute.action({
        params: { jobId: processingId },
        request: request("DELETE", `/api/v1/jobs/${processingId}`, cookie),
      }),
    );

    expect(processing).toStrictEqual({
      body: { error: "Processing jobs cannot be deleted", ok: false },
      status: 409,
    });
    expect(getJob(processingId).status).toBe("processing");

    const pending = await read(
      await jobRoute.action({
        params: { jobId: pendingId },
        request: request("DELETE", `/api/v1/jobs/${pendingId}`, cookie),
      }),
    );

    expect(pending).toStrictEqual({ body: { ok: true }, status: 200 });
    expect(
      getDatabase().prepare("SELECT html, status FROM mail_jobs WHERE id = ?").get(pendingId),
    ).toStrictEqual({ html: "<p>Hello</p>", status: "cancelled" });
  });
});

// Keeps the token helper honest: the issued access tokens carry exactly the requested scopes.
describe("fixture tokens", () => {
  it("carry the requested scopes", () => {
    const context = createContext("fixture");

    expect(authenticateAccessToken(context.sendOnly(), "send")).toMatchObject({
      scopes: ["send"],
    });
  });
});
