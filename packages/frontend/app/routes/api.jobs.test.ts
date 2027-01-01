/* eslint-disable @typescript-eslint/no-unsafe-type-assertion -- JSON bodies and Nodemailer mock objects are untyped at the test boundary. */
import * as backend from "@relanto/backend";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getDatabase } from "../../../backend/src/db";
import { resetSmtpTestDependencies, setSmtpTestDependencies } from "../../../backend/src/service";

vi.hoisted(() => {
  process.env.APP_SESSION_SECRET ??= "test-session-secret-with-at-least-32-chars";
});

const canTokenAccessJob = vi.fn();
const deleteJob = vi.fn();
const getJobDeliveryStatus = vi.fn();
const getJobDeliveryStatusForToken = vi.fn();
const getJobStatusView = vi.fn();
const listJobDeliveryStatuses = vi.fn();
const listJobDeliveryStatusesForToken = vi.fn();
const listJobStatusViews = vi.fn();
const pauseJob = vi.fn();
const requireAdminOrScope = vi.fn();
const resumeJob = vi.fn();
const retryJob = vi.fn();
// The stubbed error wrapper lets the original tests see thrown errors. The structured tests
// switch to the real one to check HTTP statuses and bodies.
const domainErrors = { real: false };

vi.mock("../lib/server/api-failure-log.server", async () => {
  const actual = await vi.importActual<typeof import("../lib/server/api-failure-log.server")>(
    "../lib/server/api-failure-log.server",
  );

  return { ...actual, logApiFailure: vi.fn() };
});

vi.mock("./api._shared", async () => {
  const actual = await vi.importActual<typeof import("./api._shared")>("./api._shared");

  return {
    mailerApi: {
      canTokenAccessJob,
      deleteJob,
      getJobDeliveryStatus,
      getJobDeliveryStatusForToken,
      getJobStatusView,
      listJobDeliveryStatuses,
      listJobDeliveryStatusesForToken,
      listJobStatusViews,
      pauseJob,
      resumeJob,
      retryJob,
    },
    methodNotAllowedHandler: () => () => new Response(null, { status: 405 }),
    async readJsonBody(request: Request) {
      const parsed: unknown = await request.json();

      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Request body must be a JSON object");
      }

      return parsed;
    },
    requireAdminOrScope,
    withDomainErrorJson: async (request: Request, handler: () => Promise<Response>) =>
      domainErrors.real ? actual.withDomainErrorJson(request, handler) : handler(),
  };
});

describe("api.jobs readStatus redaction", () => {
  beforeEach(() => {
    vi.resetModules();
    canTokenAccessJob.mockReset();
    getJobDeliveryStatus.mockReset();
    getJobDeliveryStatusForToken.mockReset();
    getJobStatusView.mockReset();
    listJobDeliveryStatuses.mockReset();
    listJobDeliveryStatusesForToken.mockReset();
    listJobStatusViews.mockReset();
    requireAdminOrScope.mockReset();
  });

  it("returns redacted job status views for /api/v1/jobs", async () => {
    requireAdminOrScope.mockResolvedValue({
      kind: "token",
      token: {
        applicationId: "app_1",
        configId: "cfg_1",
        kind: "application",
        scopes: ["readStatus"],
        tokenId: "tok_1",
      },
    });
    canTokenAccessJob.mockReturnValue(true);
    listJobStatusViews.mockReturnValue([
      {
        applicationId: "app_1",
        attachments: [
          {
            contentDisposition: "attachment",
            contentType: "text/plain",
            filename: "invoice.pdf",
          },
        ],
        configId: "cfg_1",
        createdAt: "2026-03-30T10:00:00.000Z",
        deliveryMode: "queued",
        from: "sender@example.com",
        id: "job_1",
        messageId: "msg_1",
        retryCount: 0,
        status: "queued",
        subject: "Subject",
        to: "recipient@example.com",
        tokenId: "tok_1",
        tokenKind: "application",
        updatedAt: "2026-03-30T10:00:00.000Z",
      },
    ]);

    const { loader } = await import("./api.jobs");
    const response = await loader({ request: new Request("http://localhost/api/v1/jobs") });

    expect(requireAdminOrScope).toHaveBeenCalledWith(expect.any(Request), "readStatus");
    expect(listJobStatusViews).toHaveBeenCalledWith({
      applicationAdminId: undefined,
      applicationId: "app_1",
      configId: undefined,
      createdAfter: undefined,
      createdBefore: undefined,
      excludeDashboardTests: true,
      messageId: undefined,
      status: undefined,
    });
    await expect(response.json()).resolves.toStrictEqual({
      jobs: [
        {
          applicationId: "app_1",
          attachments: [
            {
              contentDisposition: "attachment",
              contentType: "text/plain",
              filename: "invoice.pdf",
            },
          ],
          configId: "cfg_1",
          createdAt: "2026-03-30T10:00:00.000Z",
          deliveryMode: "queued",
          from: "sender@example.com",
          id: "job_1",
          messageId: "msg_1",
          retryCount: 0,
          status: "queued",
          subject: "Subject",
          to: "recipient@example.com",
          tokenId: "tok_1",
          tokenKind: "application",
          updatedAt: "2026-03-30T10:00:00.000Z",
        },
      ],
      ok: true,
    });
  });

  it("returns a redacted single job for /api/v1/jobs/:jobId", async () => {
    requireAdminOrScope.mockResolvedValue({
      kind: "token",
      token: {
        applicationId: "app_1",
        configId: "cfg_1",
        kind: "application",
        scopes: ["readStatus"],
        tokenId: "tok_1",
      },
    });
    canTokenAccessJob.mockReturnValue(true);
    getJobStatusView.mockReturnValue({
      applicationId: "app_1",
      attachments: [
        {
          contentDisposition: "attachment",
          contentType: "text/plain",
          filename: "invoice.pdf",
        },
      ],
      configId: "cfg_1",
      createdAt: "2026-03-30T10:00:00.000Z",
      deliveryMode: "queued",
      from: "sender@example.com",
      id: "job_1",
      messageId: "msg_1",
      retryCount: 0,
      status: "queued",
      subject: "Subject",
      to: "recipient@example.com",
      tokenId: "tok_1",
      tokenKind: "application",
      updatedAt: "2026-03-30T10:00:00.000Z",
    });

    const { loader } = await import("./api.jobs.$jobId");
    const response = await loader({
      params: { jobId: "job_1" },
      request: new Request("http://localhost/api/v1/jobs/job_1"),
    });

    expect(requireAdminOrScope).toHaveBeenCalledWith(expect.any(Request), "readStatus");
    expect(canTokenAccessJob).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "application" }),
      "job_1",
    );
    expect(getJobStatusView).toHaveBeenCalledWith("job_1");
    await expect(response.json()).resolves.toStrictEqual({
      job: {
        applicationId: "app_1",
        attachments: [
          {
            contentDisposition: "attachment",
            contentType: "text/plain",
            filename: "invoice.pdf",
          },
        ],
        configId: "cfg_1",
        createdAt: "2026-03-30T10:00:00.000Z",
        deliveryMode: "queued",
        from: "sender@example.com",
        id: "job_1",
        messageId: "msg_1",
        retryCount: 0,
        status: "queued",
        subject: "Subject",
        to: "recipient@example.com",
        tokenId: "tok_1",
        tokenKind: "application",
        updatedAt: "2026-03-30T10:00:00.000Z",
      },
      ok: true,
    });
  });

  it("returns a client-facing delivery status for /api/v1/jobs/:jobId/delivery-status", async () => {
    requireAdminOrScope.mockResolvedValue({
      kind: "token",
      token: {
        applicationId: "app_1",
        configId: "cfg_1",
        kind: "application",
        scopes: ["readStatus"],
        tokenId: "tok_1",
      },
    });
    getJobDeliveryStatusForToken.mockReturnValue({
      deliveryStatus: "queued",
      jobId: "job_1",
      jobStatus: "queued",
      terminal: false,
      updatedAt: "2026-03-30T10:00:00.000Z",
    });

    const { loader } = await import("./api.jobs.$jobId.delivery-status");
    const response = await loader({
      params: { jobId: "job_1" },
      request: new Request("http://localhost/api/v1/jobs/job_1/delivery-status"),
    });

    expect(requireAdminOrScope).toHaveBeenCalledWith(expect.any(Request), "readStatus");
    expect(getJobDeliveryStatusForToken).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "application" }),
      "job_1",
    );
    await expect(response.json()).resolves.toStrictEqual({
      ok: true,
      status: {
        deliveryStatus: "queued",
        jobId: "job_1",
        jobStatus: "queued",
        terminal: false,
        updatedAt: "2026-03-30T10:00:00.000Z",
      },
    });
  });

  it("returns batch delivery statuses in request order for /api/v1/jobs/delivery-status", async () => {
    requireAdminOrScope.mockResolvedValue({
      kind: "token",
      token: {
        applicationId: "app_1",
        configId: "cfg_1",
        kind: "application",
        scopes: ["readStatus"],
        tokenId: "tok_1",
      },
    });
    listJobDeliveryStatusesForToken.mockReturnValue([
      {
        deliveryStatus: "delivered",
        jobId: "job_1",
        jobStatus: "sent",
        terminal: true,
        updatedAt: "2026-03-30T10:00:02.000Z",
      },
      {
        deliveryStatus: "unknown",
        failureCategory: "expired_or_unknown",
        jobId: "job_missing",
        terminal: true,
      },
    ]);

    const { action } = await import("./api.jobs.delivery-status");
    const response = await action({
      request: new Request("http://localhost/api/v1/jobs/delivery-status", {
        body: JSON.stringify({ jobIds: ["job_1", "job_missing"] }),
        method: "POST",
      }),
    });

    expect(requireAdminOrScope).toHaveBeenCalledWith(expect.any(Request), "readStatus");
    expect(listJobDeliveryStatusesForToken).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "application" }),
      ["job_1", "job_missing"],
    );
    await expect(response.json()).resolves.toStrictEqual({
      ok: true,
      statuses: [
        {
          deliveryStatus: "delivered",
          jobId: "job_1",
          jobStatus: "sent",
          terminal: true,
          updatedAt: "2026-03-30T10:00:02.000Z",
        },
        {
          deliveryStatus: "unknown",
          failureCategory: "expired_or_unknown",
          jobId: "job_missing",
          terminal: true,
        },
      ],
    });
  });

  describe("smtpDelivery", () => {
    const smtpDelivery = {
      recipient: "recipient@example.com",
      relayAcceptedAt: "2026-03-30T10:00:01.000Z",
      reportedAt: "2026-03-30T12:00:00.000Z",
      status: "bounced",
      statusCode: "5.1.1",
    };
    const legacyStatus = {
      deliveryStatus: "delivered",
      jobId: "job_legacy",
      jobStatus: "sent",
      terminal: true,
      updatedAt: "2026-03-30T10:00:02.000Z",
    };

    function allowReadStatus(): void {
      requireAdminOrScope.mockResolvedValue({
        kind: "token",
        token: {
          applicationId: "app_1",
          configId: "cfg_1",
          kind: "application",
          scopes: ["readStatus"],
          tokenId: "tok_1",
        },
      });
    }

    it("passes the observed outcome through the single status route", async () => {
      allowReadStatus();
      getJobDeliveryStatusForToken.mockReturnValue({
        ...legacyStatus,
        jobId: "job_1",
        smtpDelivery,
      });

      const { loader } = await import("./api.jobs.$jobId.delivery-status");
      const response = await loader({
        params: { jobId: "job_1" },
        request: new Request("http://localhost/api/v1/jobs/job_1/delivery-status"),
      });

      await expect(response.json()).resolves.toStrictEqual({
        ok: true,
        status: { ...legacyStatus, jobId: "job_1", smtpDelivery },
      });
    });

    it("passes batch results through without adding smtpDelivery to entries that lack it", async () => {
      // This only checks the route layer. That legacy payloads never carry the
      // field is guaranteed by the backend tests in
      // packages/backend/src/smtp-bounces.test.mjs.
      allowReadStatus();
      listJobDeliveryStatusesForToken.mockReturnValue([
        { ...legacyStatus, jobId: "job_1", smtpDelivery },
        { ...legacyStatus, smtpDelivery: undefined },
      ]);

      const { action } = await import("./api.jobs.delivery-status");
      const response = await action({
        request: new Request("http://localhost/api/v1/jobs/delivery-status", {
          body: JSON.stringify({ jobIds: ["job_1", "job_legacy"] }),
          method: "POST",
        }),
      });

      await expect(response.json()).resolves.toStrictEqual({
        ok: true,
        statuses: [{ ...legacyStatus, jobId: "job_1", smtpDelivery }, legacyStatus],
      });
    });

    it("returns no delivery data without the readStatus permission", async () => {
      const denied = new Response(null, { status: 403 });
      requireAdminOrScope.mockRejectedValue(denied);

      const single = await import("./api.jobs.$jobId.delivery-status");
      const batch = await import("./api.jobs.delivery-status");

      await expect(
        single.loader({
          params: { jobId: "job_1" },
          request: new Request("http://localhost/api/v1/jobs/job_1/delivery-status"),
        }),
      ).rejects.toBe(denied);
      await expect(
        batch.action({
          request: new Request("http://localhost/api/v1/jobs/delivery-status", {
            body: JSON.stringify({ jobIds: ["job_1"] }),
            method: "POST",
          }),
        }),
      ).rejects.toBe(denied);
      expect(getJobDeliveryStatusForToken).not.toHaveBeenCalled();
      expect(listJobDeliveryStatusesForToken).not.toHaveBeenCalled();
      expect(getJobDeliveryStatus).not.toHaveBeenCalled();
      expect(listJobDeliveryStatuses).not.toHaveBeenCalled();
    });
  });

  it("passes the normalized scheduledAt through every status read and omits it when unscheduled", async () => {
    const token = {
      applicationId: "app_1",
      configId: "cfg_1",
      kind: "application",
      scopes: ["readStatus"],
      tokenId: "tok_1",
    };
    const scheduledAt = "2026-12-20T10:00:00.000Z";
    const scheduledJob = { id: "job_1", scheduledAt, status: "queued" };
    const plainJob = { id: "job_2", status: "queued" };
    const scheduledStatus = { jobId: "job_1", jobStatus: "queued", scheduledAt, terminal: false };
    const plainStatus = { jobId: "job_2", jobStatus: "queued", terminal: false };

    requireAdminOrScope.mockResolvedValue({ kind: "token", token });
    canTokenAccessJob.mockReturnValue(true);
    listJobStatusViews.mockReturnValue([scheduledJob, plainJob]);
    getJobStatusView.mockReturnValue(scheduledJob);
    getJobDeliveryStatusForToken.mockReturnValue(scheduledStatus);
    listJobDeliveryStatusesForToken.mockReturnValue([scheduledStatus, plainStatus]);

    const list = await (
      await import("./api.jobs")
    ).loader({
      request: new Request("http://localhost/api/v1/jobs"),
    });
    const single = await (
      await import("./api.jobs.$jobId")
    ).loader({
      params: { jobId: "job_1" },
      request: new Request("http://localhost/api/v1/jobs/job_1"),
    });
    const delivery = await (
      await import("./api.jobs.$jobId.delivery-status")
    ).loader({
      params: { jobId: "job_1" },
      request: new Request("http://localhost/api/v1/jobs/job_1/delivery-status"),
    });
    const batch = await (
      await import("./api.jobs.delivery-status")
    ).action({
      request: new Request("http://localhost/api/v1/jobs/delivery-status", {
        body: JSON.stringify({ jobIds: ["job_1", "job_2"] }),
        method: "POST",
      }),
    });

    await expect(list.json()).resolves.toStrictEqual({ jobs: [scheduledJob, plainJob], ok: true });
    await expect(single.json()).resolves.toStrictEqual({ job: scheduledJob, ok: true });
    await expect(delivery.json()).resolves.toStrictEqual({ ok: true, status: scheduledStatus });
    await expect(batch.json()).resolves.toStrictEqual({
      ok: true,
      statuses: [scheduledStatus, plainStatus],
    });
  });

  it("rejects delivery status batches above the documented limit", async () => {
    requireAdminOrScope.mockResolvedValue({
      kind: "systemAdmin",
      principalId: "system-admin-1",
    });

    const { action } = await import("./api.jobs.delivery-status");

    await expect(
      action({
        request: new Request("http://localhost/api/v1/jobs/delivery-status", {
          body: JSON.stringify({
            jobIds: Array.from({ length: 51 }, (_, index) => `job_${index}`),
          }),
          method: "POST",
        }),
      }),
    ).rejects.toMatchObject({ issues: expect.any(Array) });
    expect(listJobDeliveryStatuses).not.toHaveBeenCalled();
  });
});

const SENDER = "sender@example.com";
const TO = "anna@example.com";
const CC = "copy@example.com";
const BCC = "blind@secret.example";
const ADDRESSES = [TO, CC, BCC, "ben@example.com", "reply@example.com"];

type JsonObject = Record<string, unknown>;
type ApplicationAuth = Extract<backend.AuthenticatedToken, { kind: "application" }>;

/** Shape of a Nodemailer send result after the final positive DATA reply. */
function relayResult(options: { accepted?: string[]; rejected?: Record<string, number> }) {
  const { accepted = [], rejected = {} } = options;

  return {
    accepted,
    messageId: "provider-msg",
    rejected: Object.keys(rejected),
    rejectedErrors: Object.entries(rejected).map(([recipient, responseCode]) => ({
      recipient,
      responseCode,
    })),
  };
}

function createApplicationAuth(adminId: string, label: string): ApplicationAuth {
  const application = backend.createApplication("system", "systemAdmin", {
    applicationAdminId: adminId,
    label,
  });
  const config = backend.upsertSmtpConfig("system", "systemAdmin", {
    applicationId: application.id,
    connectionTimeoutMs: 10_000,
    defaultFromAddress: SENDER,
    greetingTimeoutMs: 10_000,
    host: "smtp.example.com",
    minTlsVersion: "TLSv1.2",
    name: `${label} SMTP`,
    password: "secret",
    port: 587,
    requireTls: true,
    secure: false,
    sendRateLimitPerMinute: 1_000,
    socketTimeoutMs: 20_000,
    username: "mailer",
  });
  const token = backend.createApplicationToken("system", "systemAdmin", {
    applicationId: application.id,
    label: `${label} token`,
    retainAttachmentsDays: 30,
    retainErrorDetailsDays: 30,
    retainFailedJobsDays: 90,
    retainSentJobsDays: 30,
    scopes: ["send", "readStatus"],
  });

  return {
    applicationId: application.id,
    clientId: `client_${label}`,
    configId: config.id,
    kind: "application",
    scopes: ["send", "readStatus"],
    tokenId: token.id,
  };
}

function structuredInput(overrides: JsonObject = {}) {
  return {
    attachments: [],
    bcc: [BCC],
    cc: [CC],
    from: SENDER,
    headers: {},
    html: "<p>Hello</p>",
    messageId: "msg-1",
    replyTo: "reply@example.com",
    subject: "Subject",
    text: "Hello",
    to: [TO, "ben@example.com"],
    ...overrides,
  } as backend.SendMailInput;
}

function jsonText(body: unknown): string {
  return JSON.stringify(body);
}

function expectNoRecipientAddress(body: unknown): void {
  const text = jsonText(body);

  for (const address of ADDRESSES) {
    expect(text).not.toContain(address);
  }
}

describe("api.jobs with real backend: structured recipients", () => {
  let tempDir = "";
  let appA: ApplicationAuth;
  let appB: ApplicationAuth;
  const sendMail = vi.fn();

  async function seedJob(
    auth: ApplicationAuth,
    input: backend.SendMailInput,
    outcome: unknown,
  ): Promise<string> {
    const job = backend.enqueueMail(auth, input, "queued");

    if (outcome === undefined) {
      return job.id;
    }

    if (outcome instanceof Error) {
      sendMail.mockRejectedValueOnce(outcome);
    } else {
      sendMail.mockResolvedValueOnce(outcome);
    }
    await backend.processJob(job.id);

    return job.id;
  }

  async function readStatus(auth: ApplicationAuth, jobId: string) {
    requireAdminOrScope.mockResolvedValue({ kind: "token", token: auth });
    const { loader } = await import("./api.jobs.$jobId.delivery-status");
    const response = await loader({
      params: { jobId },
      request: new Request(`http://localhost/api/v1/jobs/${jobId}/delivery-status`),
    });

    return { body: (await response.json()) as JsonObject, status: response.status };
  }

  async function readBatch(auth: ApplicationAuth, jobIds: string[]) {
    requireAdminOrScope.mockResolvedValue({ kind: "token", token: auth });
    const { action } = await import("./api.jobs.delivery-status");
    const response = await action({
      request: new Request("http://localhost/api/v1/jobs/delivery-status", {
        body: JSON.stringify({ jobIds }),
        method: "POST",
      }),
    });

    return { body: (await response.json()) as JsonObject, status: response.status };
  }

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "relanto-api-jobs-"));
    process.env.MAILER_DB_PATH = join(tempDir, "mailer.sqlite");
    process.env.MAILER_SECRET_KEY = "test-mailer-secret-with-at-least-32-chars";
    backend.resetDatabase();
    domainErrors.real = true;
    for (const mock of [
      canTokenAccessJob,
      deleteJob,
      getJobDeliveryStatus,
      getJobDeliveryStatusForToken,
      getJobStatusView,
      listJobDeliveryStatuses,
      listJobDeliveryStatusesForToken,
      listJobStatusViews,
      pauseJob,
      requireAdminOrScope,
      resumeJob,
      retryJob,
    ]) {
      mock.mockReset();
    }
    canTokenAccessJob.mockImplementation(backend.canTokenAccessJob);
    deleteJob.mockImplementation(backend.deleteJob);
    getJobDeliveryStatus.mockImplementation(backend.getJobDeliveryStatus);
    getJobDeliveryStatusForToken.mockImplementation(backend.getJobDeliveryStatusForToken);
    getJobStatusView.mockImplementation(backend.getJobStatusView);
    listJobDeliveryStatuses.mockImplementation(backend.listJobDeliveryStatuses);
    listJobDeliveryStatusesForToken.mockImplementation(backend.listJobDeliveryStatusesForToken);
    listJobStatusViews.mockImplementation(backend.listJobStatusViews);
    pauseJob.mockImplementation(backend.pauseJob);
    resumeJob.mockImplementation(backend.resumeJob);
    retryJob.mockImplementation(backend.retryJob);
    sendMail.mockReset();
    setSmtpTestDependencies({
      createMailerTransport: vi.fn(() => ({
        close: vi.fn(),
        sendMail,
      })) as unknown as Parameters<typeof setSmtpTestDependencies>[0]["createMailerTransport"],
      lookupSmtpHost: vi.fn().mockResolvedValue([{ address: "8.8.8.8", family: 4 }]),
    });
    const admin = backend.createApplicationAdmin("system", "systemAdmin", { label: "Admin" });
    appA = createApplicationAuth(admin.id, "A");
    appB = createApplicationAuth(admin.id, "B");
  });

  afterEach(() => {
    domainErrors.real = false;
    resetSmtpTestDependencies();
    backend.resetDatabase();
    delete process.env.MAILER_DB_PATH;
    delete process.env.MAILER_SECRET_KEY;
    rmSync(tempDir, { force: true, recursive: true });
  });

  it("filters the job list by the encoded offset and rejects invalid bounds with HTTP 400", async () => {
    const jobId = await seedJob(appA, structuredInput(), undefined);
    getDatabase()
      .prepare("UPDATE mail_jobs SET created_at = ? WHERE id = ?")
      .run("2026-11-30T23:00:00.000Z", jobId);
    requireAdminOrScope.mockResolvedValue({ kind: "token", token: appA });
    const { loader } = await import("./api.jobs");
    const list = async (query: string) =>
      loader({ request: new Request(`http://localhost/api/v1/jobs?${query}`) });

    const equal = await list("createdAfter=2026-12-01T01:00:00%2B02:00");
    await expect(equal.json()).resolves.toMatchObject({ jobs: [], ok: true });
    const later = await list("createdBefore=2026-12-01T01:00:01%2B02:00");
    await expect(later.json()).resolves.toMatchObject({ jobs: [{ id: jobId }], ok: true });
    const invalid = await list("createdBefore=2026-02-29T12:00:00Z");
    expect(invalid.status).toBe(400);
    await expect(invalid.json()).resolves.toMatchObject({ ok: false });
  });

  describe("delivery-status routes", () => {
    it("exposes recipientOutcomes to the authorized caller on both routes", async () => {
      const jobId = await seedJob(
        appA,
        structuredInput(),
        relayResult({
          accepted: [TO],
          rejected: { [BCC]: 550, "ben@example.com": 450, [CC]: 450 },
        }),
      );
      const expected = [
        { address: TO, role: "to", status: "accepted" },
        { address: "ben@example.com", role: "to", smtpCode: 450, status: "deferred" },
        { address: CC, role: "cc", smtpCode: 450, status: "deferred" },
        { address: BCC, role: "bcc", smtpCode: 550, status: "rejected" },
      ];

      const single = await readStatus(appA, jobId);
      const batch = await readBatch(appA, [jobId]);

      expect(single.status).toBe(200);
      expect(single.body.status).toMatchObject({
        deliveryStatus: "retrying",
        jobId,
        jobStatus: "retry_scheduled",
        recipientOutcomes: expected,
      });
      expect(batch.status).toBe(200);
      expect(batch.body.statuses).toMatchObject([{ jobId, recipientOutcomes: expected }]);
    });

    it("does not add recipientOutcomes to a scalar job", async () => {
      const jobId = await seedJob(
        appA,
        structuredInput({ bcc: undefined, cc: undefined, replyTo: undefined, to: TO }),
        { messageId: "provider-msg" },
      );

      const { body } = await readStatus(appA, jobId);

      expect(body.status).toMatchObject({ deliveryStatus: "delivered", jobId });
      expect(body.status).not.toHaveProperty("recipientOutcomes");
    });

    it("reports a partial acceptance with one permanent refusal as permanently_failed", async () => {
      const jobId = await seedJob(
        appA,
        structuredInput({ bcc: undefined, cc: [CC], to: [TO] }),
        relayResult({ accepted: [TO], rejected: { [CC]: 550 } }),
      );

      const { body } = await readStatus(appA, jobId);

      expect(body.status).toMatchObject({
        deliveryStatus: "permanently_failed",
        jobStatus: "failed",
        terminal: true,
      });
      // A partly accepted message is not "bounced", and no shared code is reported.
      expect(body.status).not.toHaveProperty("providerResponseCode");
      expect(body.status).not.toHaveProperty("failureCategory");
    });

    it("reports two different 5xx refusals without a shared code and a single 5xx with it", async () => {
      const mixed = await seedJob(
        appA,
        structuredInput({ bcc: undefined, cc: [CC], messageId: "msg-mixed", to: [TO] }),
        Object.assign(new Error("refused"), {
          code: "EENVELOPE",
          rejected: [TO, CC],
          rejectedErrors: [
            { recipient: TO, responseCode: 550 },
            { recipient: CC, responseCode: 553 },
          ],
          responseCode: 550,
        }),
      );
      const same = await seedJob(
        appA,
        structuredInput({ bcc: undefined, cc: [CC], messageId: "msg-same", to: [TO] }),
        Object.assign(new Error("refused"), {
          code: "EENVELOPE",
          rejected: [TO, CC],
          rejectedErrors: [
            { recipient: TO, responseCode: 550 },
            { recipient: CC, responseCode: 550 },
          ],
          responseCode: 550,
        }),
      );

      const mixedStatus = (await readStatus(appA, mixed)).body.status as JsonObject;
      const sameStatus = (await readStatus(appA, same)).body.status as JsonObject;

      expect(mixedStatus).toMatchObject({ deliveryStatus: "permanently_failed" });
      expect(mixedStatus).not.toHaveProperty("providerResponseCode");
      expect(sameStatus).toMatchObject({
        deliveryStatus: "bounced",
        failureCategory: "unknown_recipient",
        providerResponseCode: 550,
      });
    });

    it("masks unknown, deleted and expired jobs and shows no recipients for them", async () => {
      const expiredId = await seedJob(
        appA,
        structuredInput({ messageId: "msg-expired" }),
        relayResult({ accepted: [TO, "ben@example.com", CC, BCC] }),
      );
      const deletedId = await seedJob(
        appA,
        structuredInput({ messageId: "msg-deleted" }),
        undefined,
      );
      backend.deleteJob("system", "systemAdmin", deletedId);
      // Retention physically removes the expired job.
      backend.applyJobRetention(new Date(Date.now() + 60 * 24 * 60 * 60_000).toISOString());

      const batch = await readBatch(appA, [expiredId, deletedId, "job_unknown"]);

      expect(batch.status).toBe(200);
      expect(batch.body.statuses).toStrictEqual(
        [expiredId, deletedId, "job_unknown"].map((jobId) => ({
          deliveryStatus: "unknown",
          failureCategory: "expired_or_unknown",
          failureReason: expect.any(String),
          jobId,
          terminal: true,
        })),
      );
      expect((await readStatus(appA, "job_unknown")).status).toBe(200);
      expect((await readStatus(appA, expiredId)).body.status).toMatchObject({
        deliveryStatus: "unknown",
        jobId: expiredId,
      });
    });

    it("keeps the authorization error for a known out-of-scope job and shows no address", async () => {
      const structuredId = await seedJob(
        appB,
        structuredInput({ messageId: "msg-b1" }),
        relayResult({ accepted: [TO] }),
      );
      const scalarId = await seedJob(
        appB,
        structuredInput({
          bcc: undefined,
          cc: undefined,
          messageId: "msg-b2",
          replyTo: undefined,
          to: "scalar@example.com",
        }),
        { messageId: "provider-msg" },
      );

      const structured = await readStatus(appA, structuredId);
      const scalar = await readStatus(appA, scalarId);

      expect(structured.status).toBe(403);
      expect(structured.body).toStrictEqual({
        error: "Token cannot read a job outside its ownership",
        ok: false,
      });
      expect(structured).toStrictEqual({ body: scalar.body, status: scalar.status });
      expectNoRecipientAddress(structured.body);
    });

    it("rejects a mixed batch of authorized, unauthorized and unknown jobs with the authorization error", async () => {
      const ownId = await seedJob(
        appA,
        structuredInput({ messageId: "msg-a" }),
        relayResult({ accepted: [TO, "ben@example.com", CC, BCC] }),
      );
      const foreignId = await seedJob(
        appB,
        structuredInput({ messageId: "msg-b" }),
        relayResult({ accepted: [TO] }),
      );

      const batch = await readBatch(appA, [ownId, foreignId, "job_unknown"]);
      const scalarForeign = await seedJob(
        appB,
        structuredInput({
          bcc: undefined,
          cc: undefined,
          messageId: "msg-c",
          replyTo: undefined,
          to: "scalar@example.com",
        }),
        { messageId: "provider-msg" },
      );
      const legacyBatch = await readBatch(appA, [ownId, scalarForeign, "job_unknown"]);

      expect(batch.status).toBe(403);
      expect(batch.body).toStrictEqual({
        error: "Token cannot read a job outside its ownership",
        ok: false,
      });
      expect(batch).toStrictEqual(legacyBatch);
      expectNoRecipientAddress(batch.body);
    });

    it("keeps the aggregate status and omits outcomes of a corrupt row for an authorized caller", async () => {
      const jobId = await seedJob(
        appA,
        structuredInput(),
        relayResult({
          accepted: [TO],
          rejected: { [BCC]: 550, "ben@example.com": 450, [CC]: 450 },
        }),
      );
      const before = (await readStatus(appA, jobId)).body.status as JsonObject;
      getDatabase()
        .prepare("UPDATE mail_jobs SET addressing_json = 'not-json' WHERE id = ?")
        .run(jobId);

      const single = await readStatus(appA, jobId);
      const batch = await readBatch(appA, [jobId]);

      const { recipientOutcomes: _removed, ...expected } = before;
      expect(single.status).toBe(200);
      expect(single.body.status).toStrictEqual(expected);
      expect(batch.body.statuses).toStrictEqual([expected]);
      expectNoRecipientAddress(single.body);
    });

    it("keeps the unchanged authorization error for a corrupt row and an unauthorized caller", async () => {
      const jobId = await seedJob(appB, structuredInput(), relayResult({ accepted: [TO] }));
      const healthy = await readStatus(appA, jobId);
      getDatabase()
        .prepare("UPDATE mail_jobs SET recipient_outcomes_json = '[' WHERE id = ?")
        .run(jobId);

      const single = await readStatus(appA, jobId);
      const batch = await readBatch(appA, [jobId]);

      expect(healthy.status).toBe(403);
      expect(single).toStrictEqual(healthy);
      expect(batch).toStrictEqual({ body: healthy.body, status: 403 });
    });

    it("redacts recipient SMTP codes on schedule even without an aggregate error", async () => {
      const jobId = await seedJob(
        appA,
        structuredInput({ bcc: undefined, cc: [CC], to: [TO] }),
        relayResult({ accepted: [TO], rejected: { [CC]: 550 } }),
      );
      getDatabase().prepare("UPDATE mail_jobs SET last_error = NULL WHERE id = ?").run(jobId);

      backend.applyJobRetention(new Date(Date.now() + 31 * 24 * 60 * 60_000).toISOString());

      const status = (await readStatus(appA, jobId)).body.status as JsonObject;
      expect(status.recipientOutcomes).toStrictEqual([
        { address: TO, role: "to", status: "accepted" },
        { address: CC, role: "cc", status: "rejected" },
      ]);
      expect(status).not.toHaveProperty("failureReason");
      expect(status).not.toHaveProperty("providerResponseCode");
    });
  });

  describe("general job responses", () => {
    const INTERNAL_FIELDS = [
      "addressing",
      "recipientoutcomes",
      "recipient_outcomes",
      "deliveryattempt",
      "delivery_attempt",
      "structuredadmission",
    ];

    function expectGeneralJobBody(body: unknown): void {
      const text = jsonText(body).toLowerCase();

      expect(text).not.toContain(BCC);

      for (const field of INTERNAL_FIELDS) {
        expect(text).not.toContain(field);
      }
    }

    const adminRoutes = {
      pause: async () => import("./api.jobs.$jobId.pause"),
      resume: async () => import("./api.jobs.$jobId.resume"),
      retry: async () => import("./api.jobs.$jobId.retry"),
    };

    async function callAdminRoute(route: keyof typeof adminRoutes, jobId: string) {
      requireAdminOrScope.mockResolvedValue({ kind: "systemAdmin", principalId: "sys_1" });
      const { action } = await adminRoutes[route]();
      const response = await action({
        params: { jobId },
        request: new Request(`http://localhost/api/v1/jobs/${jobId}`, { method: "POST" }),
      });

      return { body: (await response.json()) as JsonObject, status: response.status };
    }

    it("leaves the blind recipient and internal fields out of list and detail views", async () => {
      const jobId = await seedJob(
        appA,
        structuredInput(),
        relayResult({
          accepted: [TO],
          rejected: { [BCC]: 550, "ben@example.com": 450, [CC]: 450 },
        }),
      );
      requireAdminOrScope.mockResolvedValue({ kind: "token", token: appA });

      const { loader: listLoader } = await import("./api.jobs");
      const list = await listLoader({ request: new Request("http://localhost/api/v1/jobs") });
      const { loader: detailLoader } = await import("./api.jobs.$jobId");
      const detail = await detailLoader({
        params: { jobId },
        request: new Request(`http://localhost/api/v1/jobs/${jobId}`),
      });

      const listBody = (await list.json()) as { jobs: Array<{ to: string }> };
      const detailBody = (await detail.json()) as { job: { to: string } };
      expect(listBody.jobs).toHaveLength(1);
      expect(listBody.jobs[0].to).toBe(TO);
      expect(detailBody.job.to).toBe(TO);
      expectGeneralJobBody(listBody);
      expectGeneralJobBody(detailBody);
    });

    it("leaves the blind recipient and internal fields out of pause and resume responses", async () => {
      const jobId = await seedJob(appA, structuredInput(), undefined);

      const paused = await callAdminRoute("pause", jobId);
      const resumed = await callAdminRoute("resume", jobId);

      expect(paused.body).toMatchObject({ job: { id: jobId, status: "paused", to: TO }, ok: true });
      expect(resumed.body).toMatchObject({
        job: { id: jobId, status: "queued", to: TO },
        ok: true,
      });
      expectGeneralJobBody(paused.body);
      expectGeneralJobBody(resumed.body);
    });

    it("leaves the blind recipient and internal fields out of the retry response", async () => {
      const jobId = await seedJob(
        appA,
        structuredInput(),
        Object.assign(new Error("refused"), {
          code: "EENVELOPE",
          rejected: [TO, "ben@example.com", CC, BCC],
          rejectedErrors: [TO, "ben@example.com", CC, BCC].map((recipient) => ({
            recipient,
            responseCode: 550,
          })),
          responseCode: 550,
        }),
      );

      const retried = await callAdminRoute("retry", jobId);

      expect(retried.status).toBe(200);
      expect(retried.body).toMatchObject({
        job: { id: jobId, status: "queued", to: TO },
        ok: true,
      });
      expectGeneralJobBody(retried.body);
    });

    it("answers a retry of a job with corrupt recipient data with HTTP 409", async () => {
      const jobId = await seedJob(
        appA,
        structuredInput(),
        Object.assign(new Error("refused"), {
          code: "EENVELOPE",
          rejected: [TO, "ben@example.com", CC, BCC],
          rejectedErrors: [TO, "ben@example.com", CC, BCC].map((recipient) => ({
            recipient,
            responseCode: 550,
          })),
          responseCode: 550,
        }),
      );
      getDatabase()
        .prepare("UPDATE mail_jobs SET addressing_json = 'not-json' WHERE id = ?")
        .run(jobId);

      const retried = await callAdminRoute("retry", jobId);

      expect(retried.status).toBe(409);
      expect(retried.body).toStrictEqual({
        error: "Job recipient data is unreadable and cannot be retried",
        ok: false,
      });
      expect(backend.getJob(jobId).status).toBe("failed");
    });
  });
});
