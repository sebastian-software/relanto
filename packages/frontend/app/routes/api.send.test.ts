/* eslint-disable @typescript-eslint/no-unsafe-type-assertion, @typescript-eslint/only-throw-error -- Tests exercise React Router handlers that intentionally throw Response objects; JSON bodies and mock call arguments are untyped at the test boundary. */
import type { AttachmentDownloadErrorCode } from "@relanto/backend";

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resetSmtpTestDependencies, setSmtpTestDependencies } from "../../../backend/src/service";

vi.hoisted(() => {
  process.env.APP_SESSION_SECRET ??= "test-session-secret-with-at-least-32-chars";
});

const enqueueMail = vi.fn();
const getSendRateLimitPerMinuteForConfig = vi.fn();
const requireAdminOrScope = vi.fn();
const processJob = vi.fn();
const getJobRecipientOutcomes = vi.fn();
const logApiFailureMock = vi.fn();

vi.mock("../lib/server/api-failure-log.server", async () => {
  const actual = await vi.importActual<typeof import("../lib/server/api-failure-log.server")>(
    "../lib/server/api-failure-log.server",
  );

  return {
    ...actual,
    logApiFailure: logApiFailureMock,
  };
});

vi.mock("./api._shared", async () => {
  const actual = await vi.importActual<typeof import("./api._shared")>("./api._shared");

  return {
    ...actual,
    mailerApi: {
      submitMail: enqueueMail,
    },
    requireAdminOrScope,
  };
});

vi.mock("@relanto/backend", async () => {
  const actual = await vi.importActual<typeof import("@relanto/backend")>("@relanto/backend");

  return {
    ...actual,
    getJobRecipientOutcomes,
    getSendRateLimitPerMinuteForConfig,
    processJob,
  };
});

describe("api.send action", () => {
  beforeEach(() => {
    enqueueMail.mockReset();
    getSendRateLimitPerMinuteForConfig.mockReset();
    getSendRateLimitPerMinuteForConfig.mockReturnValue(1_000);
    processJob.mockReset();
    requireAdminOrScope.mockReset();
    logApiFailureMock.mockReset();
  });

  it("returns a 413 response with a business message for oversized attachments", async () => {
    requireAdminOrScope.mockResolvedValue({
      kind: "token",
      token: {
        applicationId: "app_1",
        configId: "cfg_1",
        kind: "application",
        scopes: ["send"],
        tokenId: "tok_1",
      },
    });
    enqueueMail.mockImplementation(() => {
      throw {
        issues: [
          {
            message: "Attachments must not exceed 20971520 bytes in total",
            path: ["attachments"],
          },
        ],
      };
    });

    const { action } = await import("./api.send");
    const response = await action({
      request: new Request("http://localhost/api/v1/send", {
        body: JSON.stringify({
          attachments: [{ contentBase64: "YQ==", contentType: "text/plain", filename: "a.txt" }],
          deliveryMode: "queued",
          from: "sender@example.com",
          html: "<p>Hello</p>",
          messageId: "msg-1",
          subject: "Subject",
          text: "Hello",
          to: "recipient@example.com",
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    });

    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toStrictEqual({
      error: "Validation failed",
      issues: [
        {
          message: "Attachments must not exceed 20971520 bytes in total",
          path: ["attachments"],
        },
      ],
      ok: false,
    });
  });

  describe("scheduledAt handling", () => {
    const applicationToken = {
      kind: "token",
      token: {
        applicationId: "app_1",
        configId: "cfg_1",
        kind: "application",
        scopes: ["send"],
        tokenId: "tok_1",
      },
    };
    const attachmentIssue = {
      message: "Attachments must not exceed 20971520 bytes in total",
      path: ["attachments"],
    };
    const scheduleIssue = {
      message: "scheduledAt must be a valid RFC 3339 date-time with an explicit time zone",
      path: ["scheduledAt"],
    };

    function sendRequest(overrides: Record<string, unknown> = {}): Request {
      return new Request("http://localhost/api/v1/send", {
        body: JSON.stringify({
          from: "sender@example.com",
          html: "<p>Hello</p>",
          messageId: "msg-1",
          subject: "Subject",
          text: "Hello",
          to: "recipient@example.com",
          ...overrides,
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      });
    }

    beforeEach(() => {
      requireAdminOrScope.mockResolvedValue(applicationToken);
    });

    it("forwards scheduledAt and the default mode to the backend without delivering inline", async () => {
      enqueueMail.mockReturnValue({
        acceptedAt: "2026-03-31T00:00:00.000Z",
        id: "job_1",
        scheduledAt: "2026-12-20T10:00:00.000Z",
        status: "queued",
      });

      const { action } = await import("./api.send");
      const response = await action({
        request: sendRequest({ scheduledAt: "2026-12-20T11:00:00+01:00" }),
      });

      expect(enqueueMail).toHaveBeenCalledWith(
        applicationToken.token,
        expect.objectContaining({ scheduledAt: "2026-12-20T11:00:00+01:00" }),
        "queued",
      );
      expect(processJob).not.toHaveBeenCalled();
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        acceptedAt: "2026-03-31T00:00:00.000Z",
        jobId: "job_1",
        ok: true,
        status: "queued",
      });
    });

    it.each([
      ["a scheduledAt issue", [scheduleIssue], 400],
      ["a direct-mode scheduledAt issue", [{ message: "not direct", path: ["scheduledAt"] }], 400],
      ["an attachments issue", [attachmentIssue], 413],
      ["attachments after an invalid scheduledAt", [scheduleIssue, attachmentIssue], 413],
      ["attachments before an invalid scheduledAt", [attachmentIssue, scheduleIssue], 413],
    ])("answers %s with %i and the issues", async (_label, issues, expectedStatus) => {
      enqueueMail.mockImplementation(() => {
        throw { issues };
      });

      const { action } = await import("./api.send");
      const response = await action({
        request: sendRequest({ scheduledAt: "nope" }),
      });

      expect(response.status).toBe(expectedStatus);
      await expect(response.json()).resolves.toStrictEqual({
        error: "Validation failed",
        issues,
        ok: false,
      });
    });

    it("makes no inline attempt for a direct replay of a scheduled job that is not sent", async () => {
      enqueueMail.mockReturnValue({
        acceptedAt: "2026-03-31T00:00:00.000Z",
        id: "job_1",
        scheduledAt: "2000-01-01T00:00:00.000Z",
        status: "queued",
      });

      const { action } = await import("./api.send");
      const response = await action({ request: sendRequest({ deliveryMode: "direct" }) });

      expect(processJob).not.toHaveBeenCalled();
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toStrictEqual({
        acceptedAt: "2026-03-31T00:00:00.000Z",
        jobId: "job_1",
        ok: false,
        status: "queued",
      });
    });

    it("answers a direct replay of an already sent scheduled job with 200 and no attempt", async () => {
      enqueueMail.mockReturnValue({
        acceptedAt: "2026-03-31T00:00:00.000Z",
        id: "job_1",
        scheduledAt: "2000-01-01T00:00:00.000Z",
        status: "sent",
      });

      const { action } = await import("./api.send");
      const response = await action({ request: sendRequest({ deliveryMode: "direct" }) });

      expect(processJob).not.toHaveBeenCalled();
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        acceptedAt: "2026-03-31T00:00:00.000Z",
        jobId: "job_1",
        ok: true,
        status: "sent",
      });
    });

    it("still delivers an unscheduled direct send inline", async () => {
      enqueueMail.mockReturnValue({
        acceptedAt: "2026-03-31T00:00:00.000Z",
        id: "job_1",
        status: "queued",
      });
      processJob.mockResolvedValue({
        acceptedAt: "2026-03-31T00:00:00.000Z",
        id: "job_1",
        status: "sent",
      });

      const { action } = await import("./api.send");
      const response = await action({ request: sendRequest({ deliveryMode: "direct" }) });

      expect(processJob).toHaveBeenCalledWith("job_1");
      expect(response.status).toBe(200);
    });
  });

  it("returns a 400 response with issues for oversized HTML", async () => {
    requireAdminOrScope.mockResolvedValue({
      kind: "token",
      token: {
        applicationId: "app_1",
        configId: "cfg_1",
        kind: "application",
        scopes: ["send"],
        tokenId: "tok_1",
      },
    });
    enqueueMail.mockImplementation(() => {
      throw {
        issues: [
          {
            message: "HTML body must not exceed 200000 characters",
            path: ["html"],
          },
        ],
      };
    });

    const { action } = await import("./api.send");
    const response = await action({
      request: new Request("http://localhost/api/v1/send", {
        body: JSON.stringify({
          attachments: [],
          deliveryMode: "queued",
          from: "sender@example.com",
          html: "<p>Hello</p>",
          messageId: "msg-1",
          subject: "Subject",
          text: "Hello",
          to: "recipient@example.com",
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toStrictEqual({
      error: "Validation failed",
      issues: [
        {
          message: "HTML body must not exceed 200000 characters",
          path: ["html"],
        },
      ],
      ok: false,
    });
  });

  it("passes an omitted text through and maps a text conversion failure to 400", async () => {
    requireAdminOrScope.mockResolvedValue({
      kind: "token",
      token: {
        applicationId: "app_1",
        configId: "cfg_1",
        kind: "application",
        scopes: ["send"],
        tokenId: "tok_1",
      },
    });
    const issues = [
      {
        message: "text could not be generated from html: html has no readable content",
        path: ["text"],
      },
    ];
    enqueueMail.mockImplementation(() => {
      throw { issues };
    });

    const { action } = await import("./api.send");
    const response = await action({
      request: new Request("http://localhost/api/v1/send", {
        body: JSON.stringify({
          deliveryMode: "queued",
          html: "<p> </p>",
          messageId: "msg-1",
          subject: "Subject",
          to: "recipient@example.com",
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    });

    expect(enqueueMail).toHaveBeenCalledWith(
      expect.anything(),
      expect.not.objectContaining({ text: expect.anything() }),
      "queued",
    );
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toStrictEqual({
      error: "Validation failed",
      issues,
      ok: false,
    });
  });

  it("returns a mapped domain error response for send-specific business failures", async () => {
    requireAdminOrScope.mockResolvedValue({
      kind: "token",
      token: {
        applicationId: "app_1",
        configId: "cfg_1",
        kind: "application",
        scopes: ["send"],
        tokenId: "tok_1",
      },
    });
    enqueueMail.mockImplementation(() => {
      throw new Error("Application requires an SMTP config before tokens can be issued");
    });

    const { action } = await import("./api.send");
    const response = await action({
      request: new Request("http://localhost/api/v1/send", {
        body: JSON.stringify({
          attachments: [],
          deliveryMode: "queued",
          from: "sender@example.com",
          html: "<p>Hello</p>",
          messageId: "msg-1",
          subject: "Subject",
          text: "Hello",
          to: "recipient@example.com",
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toStrictEqual({
      error: "Application requires an SMTP config before tokens can be issued",
      ok: false,
    });
  });

  it("returns a stable JSON 500 response for unexpected runtime failures", async () => {
    requireAdminOrScope.mockResolvedValue({
      kind: "token",
      token: {
        applicationId: "app_1",
        configId: "cfg_1",
        kind: "application",
        scopes: ["send"],
        tokenId: "tok_1",
      },
    });
    enqueueMail.mockImplementation(() => {
      throw new Error("boom");
    });

    const { action } = await import("./api.send");
    const response = await action({
      request: new Request("http://localhost/api/v1/send", {
        body: JSON.stringify({
          attachments: [],
          deliveryMode: "queued",
          from: "sender@example.com",
          html: "<p>Hello</p>",
          messageId: "msg-1",
          subject: "Subject",
          text: "Hello",
          to: "recipient@example.com",
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    });

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toStrictEqual({
      error: "Internal server error",
      ok: false,
    });
  });

  it("rejects OPTIONS requests on /api/v1/send with 405 and no CORS headers", async () => {
    const { action } = await import("./api.send");
    const response = await action({
      request: new Request("http://localhost/api/v1/send", {
        method: "OPTIONS",
      }),
    });

    expect(requireAdminOrScope).not.toHaveBeenCalled();
    expect(response.status).toBe(405);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(response.headers.get("Access-Control-Allow-Methods")).toBeNull();
    expect(response.headers.get("Access-Control-Allow-Headers")).toBeNull();
    await expect(response.json()).resolves.toStrictEqual({
      error: "Method OPTIONS not allowed",
      ok: false,
    });
  });

  it("returns a 400 response for a syntactically invalid JSON body", async () => {
    requireAdminOrScope.mockResolvedValue({
      kind: "token",
      token: {
        applicationId: "app_1",
        configId: "cfg_1",
        kind: "application",
        scopes: ["send"],
        tokenId: "tok_1",
      },
    });

    const { action } = await import("./api.send");
    const response = await action({
      request: new Request("http://localhost/api/v1/send", {
        body: "{ not valid json",
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    });

    expect(response.status).toBe(400);
    expect(enqueueMail).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toStrictEqual({
      error: "Invalid JSON in request body",
      ok: false,
    });
  });

  it("returns a 400 response for a non-object JSON body", async () => {
    requireAdminOrScope.mockResolvedValue({
      kind: "token",
      token: {
        applicationId: "app_1",
        configId: "cfg_1",
        kind: "application",
        scopes: ["send"],
        tokenId: "tok_1",
      },
    });

    const { action } = await import("./api.send");
    const response = await action({
      request: new Request("http://localhost/api/v1/send", {
        body: "null",
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    });

    expect(response.status).toBe(400);
    expect(enqueueMail).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toStrictEqual({
      error: "Request body must be a JSON object",
      ok: false,
    });
  });

  it("returns ok true for a successful direct send", async () => {
    requireAdminOrScope.mockResolvedValue({
      kind: "token",
      token: {
        applicationId: "app_1",
        configId: "cfg_1",
        kind: "application",
        scopes: ["send"],
        tokenId: "tok_1",
      },
    });
    enqueueMail.mockReturnValue({
      acceptedAt: "2026-03-31T00:00:00.000Z",
      id: "job_1",
      status: "queued",
    });
    processJob.mockResolvedValue({
      acceptedAt: "2026-03-31T00:00:00.000Z",
      id: "job_1",
      status: "sent",
    });

    const { action } = await import("./api.send");
    const response = await action({
      request: new Request("http://localhost/api/v1/send", {
        body: JSON.stringify({
          deliveryMode: "direct",
          from: "sender@example.com",
          html: "<p>Hello</p>",
          messageId: "msg-1",
          subject: "Subject",
          text: "Hello",
          to: "recipient@example.com",
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({
      acceptedAt: "2026-03-31T00:00:00.000Z",
      jobId: "job_1",
      ok: true,
      status: "sent",
    });
  });

  it.each(["failed", "retry_scheduled", "delivery_uncertain"] as const)(
    "returns ok false for a direct send ending in %s",
    async (status) => {
      requireAdminOrScope.mockResolvedValue({
        kind: "token",
        token: {
          applicationId: "app_1",
          configId: "cfg_1",
          kind: "application",
          scopes: ["send"],
          tokenId: "tok_1",
        },
      });
      enqueueMail.mockReturnValue({
        acceptedAt: "2026-03-31T00:00:00.000Z",
        id: "job_1",
        status: "queued",
      });
      processJob.mockResolvedValue({
        acceptedAt: "2026-03-31T00:00:00.000Z",
        id: "job_1",
        status,
      });

      const { action } = await import("./api.send");
      const response = await action({
        request: new Request("http://localhost/api/v1/send", {
          body: JSON.stringify({
            deliveryMode: "direct",
            from: "sender@example.com",
            html: "<p>Hello</p>",
            messageId: "msg-1",
            subject: "Subject",
            text: "Hello",
            to: "recipient@example.com",
          }),
          headers: { "content-type": "application/json" },
          method: "POST",
        }),
      });

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toStrictEqual({
        acceptedAt: "2026-03-31T00:00:00.000Z",
        jobId: "job_1",
        ok: false,
        status,
      });
    },
  );
});

function authenticateApplicationToken(): void {
  requireAdminOrScope.mockResolvedValue({
    kind: "token",
    token: {
      applicationId: "app_1",
      configId: "cfg_1",
      kind: "application",
      scopes: ["send"],
      tokenId: "tok_1",
    },
  });
}

function buildSendRequest(overrides: Record<string, unknown> = {}): Request {
  return new Request("http://localhost/api/v1/send", {
    body: JSON.stringify({
      attachments: [
        {
          contentType: "application/pdf",
          filename: "report.pdf",
          url: "https://files.example.com/report.pdf?X-Signature=s3cr3t",
        },
      ],
      from: "sender@example.com",
      html: "<p>Hello</p>",
      messageId: "msg-1",
      subject: "Subject",
      text: "Hello",
      to: "recipient@example.com",
      ...overrides,
    }),
    headers: { "content-type": "application/json" },
    method: "POST",
  });
}

describe("api.send action with attachments referenced by URL", () => {
  beforeEach(() => {
    enqueueMail.mockReset();
    getSendRateLimitPerMinuteForConfig.mockReset();
    getSendRateLimitPerMinuteForConfig.mockReturnValue(1_000);
    processJob.mockReset();
    requireAdminOrScope.mockReset();
    logApiFailureMock.mockReset();
    authenticateApplicationToken();
  });

  it.each<[AttachmentDownloadErrorCode, number, string]>([
    ["connection_failed", 502, "other"],
    ["invalid_response", 502, "other"],
    ["empty_response", 502, "other"],
    ["deadline_exceeded", 504, "other"],
    ["file_too_large", 413, "validation"],
    ["total_too_large", 413, "validation"],
    ["target_not_allowed", 400, "validation"],
    ["too_many_redirects", 400, "validation"],
  ])(
    "maps the download failure %s to HTTP %i with the attachment index in the error envelope",
    async (code, status, reasonCategory) => {
      const { AttachmentDownloadError } = await import("@relanto/backend");
      const failure = new AttachmentDownloadError(code, 2);

      enqueueMail.mockRejectedValue(failure);

      const { action } = await import("./api.send");
      const response = await action({ request: buildSendRequest() });

      expect(response.status).toBe(status);
      expect(response.headers.get("Retry-After")).toBeNull();
      await expect(response.json()).resolves.toStrictEqual({
        error: failure.message,
        issues: [{ message: failure.message, path: ["attachments", 2] }],
        ok: false,
      });
      expect(logApiFailureMock).toHaveBeenCalledExactlyOnceWith({
        applicationId: "app_1",
        details: { issueCount: 1, issuePaths: ["attachments.2"] },
        method: "POST",
        path: "/api/v1/send",
        reasonCategory,
        reasonMessage: failure.message,
        status,
        tokenId: "tok_1",
        tokenKind: "application",
      });
      expect(JSON.stringify(logApiFailureMock.mock.calls)).not.toContain("s3cr3t");
    },
  );

  it("maps the saturation to HTTP 429 with a fixed Retry-After and no attachment index", async () => {
    const { AttachmentDownloadError } = await import("@relanto/backend");

    enqueueMail.mockRejectedValue(new AttachmentDownloadError("saturated"));

    const { action } = await import("./api.send");
    const response = await action({ request: buildSendRequest() });

    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("10");
    await expect(response.json()).resolves.toStrictEqual({
      error: "Too many concurrent attachment downloads",
      ok: false,
    });
    expect(logApiFailureMock).toHaveBeenCalledExactlyOnceWith({
      applicationId: "app_1",
      details: undefined,
      method: "POST",
      path: "/api/v1/send",
      reasonCategory: "rate_limited",
      reasonMessage: "Too many concurrent attachment downloads",
      status: 429,
      tokenId: "tok_1",
      tokenKind: "application",
    });
  });

  it.each([
    [
      "a missing or ambiguous source",
      [
        {
          message: "Each attachment must have exactly one of contentBase64 or url",
          params: { rule: "attachment_input" },
          path: ["attachments", 0],
        },
      ],
      400,
    ],
    [
      "a malformed URL",
      [
        {
          message: "url must be an absolute HTTPS URL",
          params: { rule: "attachment_input" },
          path: ["attachments", 1, "url"],
        },
      ],
      400,
    ],
    [
      "another field of a URL entry",
      [
        {
          message: "filename is required",
          params: { rule: "attachment_input" },
          path: ["attachments", 1, "filename"],
        },
      ],
      400,
    ],
    [
      "the size of a Base64 entry",
      [
        {
          message: "Each attachment must not exceed 5242880 bytes",
          path: ["attachments", 0, "contentBase64"],
        },
      ],
      413,
    ],
    [
      "another field of a Base64 entry",
      [{ message: "filename is required", path: ["attachments", 0, "filename"] }],
      413,
    ],
    [
      "the attachment count",
      [{ message: "Attachments must not exceed 10 items", path: ["attachments"] }],
      413,
    ],
    [
      "the combined size",
      [{ message: "Attachments must not exceed 20971520 bytes in total", path: ["attachments"] }],
      413,
    ],
    [
      "a message that equals the source selection text but carries no marker",
      [
        {
          message: "Each attachment must have exactly one of contentBase64 or url",
          path: ["attachments", 0],
        },
      ],
      413,
    ],
    [
      "a size issue ahead of a marked issue",
      [
        { message: "Attachments must not exceed 10 items", path: ["attachments"] },
        {
          message: "url must be an absolute HTTPS URL",
          params: { rule: "attachment_input" },
          path: ["attachments", 1, "url"],
        },
      ],
      413,
    ],
    [
      "a marked issue ahead of a size issue",
      [
        {
          message: "url must be an absolute HTTPS URL",
          params: { rule: "attachment_input" },
          path: ["attachments", 1, "url"],
        },
        { message: "Attachments must not exceed 10 items", path: ["attachments"] },
      ],
      400,
    ],
    ["a field outside the attachments", [{ message: "html is required", path: ["html"] }], 400],
  ])("answers a validation failure about %s with HTTP %i", async (_name, issues, status) => {
    enqueueMail.mockImplementation(() => {
      throw { issues };
    });

    const { action } = await import("./api.send");
    const response = await action({ request: buildSendRequest() });

    expect(response.status).toBe(status);
    await expect(response.json()).resolves.toStrictEqual({
      error: "Validation failed",
      issues,
      ok: false,
    });
    expect(logApiFailureMock).toHaveBeenCalledWith(
      expect.objectContaining({ reasonCategory: "validation", status }),
    );
  });

  it("passes the untouched payload and the delivery mode to the submission and delivers a queued job only by the worker", async () => {
    enqueueMail.mockResolvedValue({
      acceptedAt: "2026-12-14T00:00:00.000Z",
      id: "job_1",
      status: "queued",
    });

    const { action } = await import("./api.send");
    const response = await action({ request: buildSendRequest() });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({
      acceptedAt: "2026-12-14T00:00:00.000Z",
      jobId: "job_1",
      ok: true,
      status: "queued",
    });
    expect(enqueueMail).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ applicationId: "app_1", kind: "application" }),
      expect.objectContaining({
        attachments: [
          {
            contentType: "application/pdf",
            filename: "report.pdf",
            url: "https://files.example.com/report.pdf?X-Signature=s3cr3t",
          },
        ],
      }),
      "queued",
    );
    expect(processJob).not.toHaveBeenCalled();
  });

  it("processes a direct job only after its attachments were resolved", async () => {
    enqueueMail.mockResolvedValue({
      acceptedAt: "2026-12-14T00:00:00.000Z",
      id: "job_1",
      status: "queued",
    });
    processJob.mockResolvedValue({
      acceptedAt: "2026-12-14T00:00:00.000Z",
      id: "job_1",
      status: "sent",
    });

    const { action } = await import("./api.send");
    const response = await action({ request: buildSendRequest({ deliveryMode: "direct" }) });

    expect(response.status).toBe(200);
    expect(enqueueMail).toHaveBeenCalledWith(expect.anything(), expect.anything(), "direct");
    expect(processJob).toHaveBeenCalledExactlyOnceWith("job_1");
  });

  it("does not process a direct job when an attachment cannot be retrieved", async () => {
    const { AttachmentDownloadError } = await import("@relanto/backend");

    enqueueMail.mockRejectedValue(new AttachmentDownloadError("connection_failed", 0));

    const { action } = await import("./api.send");
    const response = await action({ request: buildSendRequest({ deliveryMode: "direct" }) });

    expect(response.status).toBe(502);
    expect(processJob).not.toHaveBeenCalled();
  });

  it("keeps an unexpected failure of the submission out of the response", async () => {
    enqueueMail.mockRejectedValue(
      new Error("boom for https://files.example.com/?X-Signature=s3cr3t"),
    );

    const { action } = await import("./api.send");
    const response = await action({ request: buildSendRequest() });

    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("s3cr3t");
  });
});

const actualBackend = await vi.importActual<typeof import("@relanto/backend")>("@relanto/backend");

const SENDER = "sender@example.com";
const TO = "anna@example.com";
const TO_SECOND = "ben@example.com";
const CC = "copy@example.com";
const BCC = "blind@secret.example";

type JsonObject = Record<string, unknown>;
type SendMock = ReturnType<typeof vi.fn>;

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

/** Error Nodemailer throws when the relay refuses every recipient. */
function relayRejection(rejected: Record<string, number>): Error {
  return Object.assign(new Error("relay refused every recipient"), {
    code: "EENVELOPE",
    rejected: Object.keys(rejected),
    rejectedErrors: Object.entries(rejected).map(([recipient, responseCode]) => ({
      recipient,
      responseCode,
    })),
    responseCode: Object.values(rejected)[0],
  });
}

function createFixture() {
  const admin = actualBackend.createApplicationAdmin("system", "systemAdmin", { label: "Admin" });
  const application = actualBackend.createApplication("system", "systemAdmin", {
    applicationAdminId: admin.id,
    label: "App",
  });
  const config = actualBackend.upsertSmtpConfig("system", "systemAdmin", {
    applicationId: application.id,
    connectionTimeoutMs: 10_000,
    defaultFromAddress: SENDER,
    greetingTimeoutMs: 10_000,
    host: "smtp.example.com",
    minTlsVersion: "TLSv1.2",
    name: "Primary SMTP",
    password: "secret",
    port: 587,
    requireTls: true,
    secure: false,
    sendRateLimitPerMinute: 1_000,
    socketTimeoutMs: 20_000,
    username: "mailer",
  });
  const token = actualBackend.createApplicationToken("system", "systemAdmin", {
    applicationId: application.id,
    label: "Application token",
    retainAttachmentsDays: 30,
    retainErrorDetailsDays: 30,
    retainFailedJobsDays: 30,
    retainSentJobsDays: 30,
    scopes: ["send", "readStatus"],
  });

  return {
    kind: "token",
    token: {
      applicationId: application.id,
      clientId: "client_1",
      configId: config.id,
      kind: "application",
      scopes: ["send", "readStatus"],
      tokenId: token.id,
    },
  } as const;
}

async function postSend(body: JsonObject): Promise<{ body: JsonObject; status: number }> {
  const { action } = await import("./api.send");
  const response = await action({
    request: new Request("http://localhost/api/v1/send", {
      body: JSON.stringify({
        attachments: [],
        from: SENDER,
        html: "<p>Hello</p>",
        messageId: "msg-1",
        subject: "Subject",
        text: "Hello",
        ...body,
      }),
      headers: { "content-type": "application/json" },
      method: "POST",
    }),
  });

  return { body: (await response.json()) as JsonObject, status: response.status };
}

function envelopeOf(sendMail: SendMock, call = 0): string[] {
  return (sendMail.mock.calls[call]?.[0] as { envelope: { to: string[] } }).envelope.to;
}

describe("api.send with real backend: structured recipients", () => {
  let tempDir = "";
  const sendMail = vi.fn();

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "relanto-api-send-"));
    process.env.MAILER_DB_PATH = join(tempDir, "mailer.sqlite");
    process.env.MAILER_SECRET_KEY = "test-mailer-secret-with-at-least-32-chars";
    actualBackend.resetDatabase();
    enqueueMail.mockReset();
    enqueueMail.mockImplementation(actualBackend.submitMail);
    processJob.mockReset();
    processJob.mockImplementation(actualBackend.processJob);
    getJobRecipientOutcomes.mockImplementation(actualBackend.getJobRecipientOutcomes);
    getSendRateLimitPerMinuteForConfig.mockReset();
    getSendRateLimitPerMinuteForConfig.mockReturnValue(1_000);
    requireAdminOrScope.mockReset();
    logApiFailureMock.mockReset();
    requireAdminOrScope.mockResolvedValue(createFixture());
    sendMail.mockReset();
    setSmtpTestDependencies({
      createMailerTransport: vi.fn(() => ({
        close: vi.fn(),
        sendMail,
      })) as unknown as Parameters<typeof setSmtpTestDependencies>[0]["createMailerTransport"],
      lookupSmtpHost: vi.fn().mockResolvedValue([{ address: "8.8.8.8", family: 4 }]),
    });
  });

  afterEach(() => {
    resetSmtpTestDependencies();
    actualBackend.resetDatabase();
    getJobRecipientOutcomes.mockReset();
    delete process.env.MAILER_DB_PATH;
    delete process.env.MAILER_SECRET_KEY;
    rmSync(tempDir, { force: true, recursive: true });
  });

  describe("legacy scalar contract", () => {
    it("keeps the scalar direct request and response unchanged", async () => {
      sendMail.mockResolvedValue({ messageId: "provider-msg" });

      const { body, status } = await postSend({ deliveryMode: "direct", to: TO });

      expect(status).toBe(200);
      expect(body).toStrictEqual({
        acceptedAt: expect.any(String),
        jobId: expect.any(String),
        ok: true,
        status: "sent",
      });
      // The scalar path still hands a single `to` string to the transport, without envelope.
      const [message] = sendMail.mock.calls[0] as [JsonObject];
      expect(message.to).toBe(TO);
      expect(message).not.toHaveProperty("envelope");
      expect(message).not.toHaveProperty("cc");
    });

    it("keeps the scalar queued admission and the scalar direct failure unchanged", async () => {
      const queued = await postSend({ deliveryMode: "queued", to: TO });
      expect(queued.status).toBe(200);
      expect(queued.body).toStrictEqual({
        acceptedAt: expect.any(String),
        jobId: expect.any(String),
        ok: true,
        status: "queued",
      });
      expect(sendMail).not.toHaveBeenCalled();

      sendMail.mockRejectedValue(
        Object.assign(new Error("mailbox unavailable"), { code: "EENVELOPE", responseCode: 550 }),
      );
      const failed = await postSend({ deliveryMode: "direct", messageId: "msg-2", to: TO });
      expect(failed.status).toBe(409);
      expect(failed.body).toStrictEqual({
        acceptedAt: expect.any(String),
        jobId: expect.any(String),
        ok: false,
        status: "failed",
      });
    });
  });

  describe("structured direct send", () => {
    it("returns suppression separately from a confirmed direct delivery", async () => {
      actualBackend.addSuppression({ email: BCC, reason: "Manual" });
      sendMail.mockResolvedValue(relayResult({ accepted: [TO] }));

      const { body, status } = await postSend({ bcc: [BCC], deliveryMode: "direct", to: [TO] });

      expect(status).toBe(200);
      expect(envelopeOf(sendMail)).toStrictEqual([TO]);
      expect(body).toMatchObject({
        ok: true,
        recipientOutcomes: [
          { address: TO, role: "to", status: "accepted" },
          { address: BCC, role: "bcc", status: "suppressed" },
        ],
      });
    });

    it("returns the dedicated direct failure without calling SMTP when all are suppressed", async () => {
      actualBackend.addSuppression({ email: TO, reason: "Manual" });

      const { body, status } = await postSend({ deliveryMode: "direct", to: TO });

      expect(status).toBe(409);
      expect(body).toMatchObject({
        errorCode: "recipient_suppressed",
        ok: false,
        status: "failed",
      });
      expect(sendMail).not.toHaveBeenCalled();
    });

    it("returns every recipient outcome with HTTP 200 when all recipients are accepted", async () => {
      sendMail.mockResolvedValue(relayResult({ accepted: [TO, TO_SECOND, CC, BCC] }));

      const { body, status } = await postSend({
        bcc: [BCC],
        cc: [CC],
        deliveryMode: "direct",
        replyTo: "support@example.com",
        to: [TO, TO_SECOND],
      });

      expect(status).toBe(200);
      expect(body).toStrictEqual({
        acceptedAt: expect.any(String),
        jobId: expect.any(String),
        ok: true,
        recipientOutcomes: [
          { address: TO, role: "to", status: "accepted" },
          { address: TO_SECOND, role: "to", status: "accepted" },
          { address: CC, role: "cc", status: "accepted" },
          { address: BCC, role: "bcc", status: "accepted" },
        ],
        status: "sent",
      });
      expect(envelopeOf(sendMail)).toStrictEqual([TO, TO_SECOND, CC, BCC]);
    });

    it("returns HTTP 200 with ok true and per-recipient codes for a partial acceptance", async () => {
      sendMail.mockResolvedValue(
        relayResult({ accepted: [TO], rejected: { [BCC]: 550, [CC]: 450 } }),
      );

      const { body, status } = await postSend({
        bcc: [BCC],
        cc: [CC],
        deliveryMode: "direct",
        to: [TO],
      });

      expect(status).toBe(200);
      expect(body).toStrictEqual({
        acceptedAt: expect.any(String),
        jobId: expect.any(String),
        ok: true,
        recipientOutcomes: [
          { address: TO, role: "to", status: "accepted" },
          { address: CC, role: "cc", smtpCode: 450, status: "deferred" },
          { address: BCC, role: "bcc", smtpCode: 550, status: "rejected" },
        ],
        status: "retry_scheduled",
      });
    });

    it.each([
      [
        "permanently rejected",
        { jobStatus: "failed", rejected: { [BCC]: 550, [CC]: 550, [TO]: 550 }, status: "rejected" },
      ],
      [
        "deferred",
        {
          jobStatus: "retry_scheduled",
          rejected: { [BCC]: 450, [CC]: 450, [TO]: 450 },
          status: "deferred",
        },
      ],
    ] as const)(
      "returns HTTP 409 with ok false when no recipient is accepted (%s)",
      async (_name, { jobStatus, rejected, status: recipientStatus }) => {
        sendMail.mockRejectedValue(relayRejection({ ...rejected }));

        const { body, status } = await postSend({
          bcc: [BCC],
          cc: [CC],
          deliveryMode: "direct",
          to: [TO],
        });

        expect(status).toBe(409);
        expect(body).toStrictEqual({
          acceptedAt: expect.any(String),
          jobId: expect.any(String),
          ok: false,
          recipientOutcomes: [
            { address: TO, role: "to", smtpCode: rejected[TO], status: recipientStatus },
            { address: CC, role: "cc", smtpCode: rejected[CC], status: recipientStatus },
            { address: BCC, role: "bcc", smtpCode: rejected[BCC], status: recipientStatus },
          ],
          status: jobStatus,
        });
      },
    );

    it("accepts a blind copy to the sender and keeps it out of the visible headers", async () => {
      sendMail.mockResolvedValue(relayResult({ accepted: [TO, SENDER] }));

      const { body, status } = await postSend({
        bcc: [SENDER],
        deliveryMode: "direct",
        to: [TO],
      });

      expect(status).toBe(200);
      expect(body.recipientOutcomes).toStrictEqual([
        { address: TO, role: "to", status: "accepted" },
        { address: SENDER, role: "bcc", status: "accepted" },
      ]);
      expect(envelopeOf(sendMail)).toStrictEqual([TO, SENDER]);
      const [message] = sendMail.mock.calls[0] as [JsonObject];
      expect(message.to).toStrictEqual([TO]);
      expect(message).not.toHaveProperty("bcc");
    });

    it("admits a structured queued request with HTTP 200 and no recipient outcomes", async () => {
      const { body, status } = await postSend({
        bcc: [BCC],
        cc: [CC],
        deliveryMode: "queued",
        to: [TO, TO_SECOND],
      });

      expect(status).toBe(200);
      expect(body).toStrictEqual({
        acceptedAt: expect.any(String),
        jobId: expect.any(String),
        ok: true,
        status: "queued",
      });
      expect(sendMail).not.toHaveBeenCalled();
    });
  });

  describe("validation", () => {
    const manyAddresses = (count: number, prefix: string) =>
      Array.from({ length: count }, (_, index) => `${prefix}${index}@example.com`);

    it.each([
      ["an empty to list", { to: [] }, ["to"]],
      ["an invalid cc entry", { cc: ["ok@example.com", "not-an-address"], to: [TO] }, ["cc", 1]],
      ["a line break in a to entry", { to: [`${TO}\r\nBcc: x@example.com`] }, ["to", 0]],
      [
        "a line break in a scalar to with cc",
        { cc: [CC], to: `${TO}\nBcc: x@example.com` },
        ["to"],
      ],
      ["a to list above the limit", { to: manyAddresses(101, "a") }, ["to"]],
      [
        "more than 100 recipients in total",
        { cc: manyAddresses(41, "c"), to: manyAddresses(60, "t") },
        ["cc", 40],
      ],
      [
        "a blind recipient that is also in to, compared case-insensitively",
        { bcc: ["ANNA@example.COM"], to: [TO] },
        ["bcc", 0],
      ],
      ["an invalid replyTo", { replyTo: "not-an-address", to: [TO] }, ["replyTo"]],
      [
        "a custom header that conflicts with structured addressing",
        { cc: [CC], headers: { Bcc: "x@example.com" }, to: [TO] },
        ["headers", "Bcc"],
      ],
    ] as const)("rejects %s with HTTP 400 before anything is stored", async (_name, body, path) => {
      const response = await postSend({ deliveryMode: "direct", ...body });

      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ error: "Validation failed", ok: false });
      const [issue] = response.body.issues as Array<{ path: unknown[] }>;
      expect(issue.path).toStrictEqual(path);
      expect(actualBackend.listJobs()).toHaveLength(0);
      expect(sendMail).not.toHaveBeenCalled();
    });
  });

  describe("idempotent replay", () => {
    it("replays the persisted snapshot of a structured direct send without another SMTP attempt", async () => {
      sendMail.mockResolvedValue(
        relayResult({ accepted: [TO], rejected: { [BCC]: 550, [CC]: 450 } }),
      );
      const request = {
        bcc: [BCC],
        cc: [CC],
        deliveryMode: "direct",
        idempotencyKey: "structured-direct",
        to: [TO],
      };

      const first = await postSend(request);
      const replay = await postSend(request);

      expect(sendMail).toHaveBeenCalledTimes(1);
      expect(replay.status).toBe(200);
      expect(replay.body).toStrictEqual(first.body);
      expect(actualBackend.listJobs()).toHaveLength(1);
    });

    it("derives the replay status of a failed structured direct send from its persisted outcomes", async () => {
      sendMail.mockRejectedValue(relayRejection({ [CC]: 550, [TO]: 550 }));
      const request = {
        cc: [CC],
        deliveryMode: "direct",
        idempotencyKey: "structured-failed",
        to: [TO],
      };

      const first = await postSend(request);
      const replay = await postSend(request);

      expect(first.status).toBe(409);
      expect(replay.status).toBe(409);
      expect(replay.body).toStrictEqual(first.body);
      expect(sendMail).toHaveBeenCalledTimes(1);
    });

    it("keeps the admission response of a stored queued job even when the replay asks for direct", async () => {
      const first = await postSend({
        bcc: [BCC],
        deliveryMode: "queued",
        idempotencyKey: "stored-queued",
        to: [TO],
      });
      const replay = await postSend({
        bcc: [BCC],
        deliveryMode: "direct",
        idempotencyKey: "stored-queued",
        to: [TO],
      });

      expect(replay.status).toBe(200);
      expect(replay.body).toStrictEqual(first.body);
      expect(replay.body.status).toBe("queued");
      expect(replay.body).not.toHaveProperty("recipientOutcomes");
      expect(sendMail).not.toHaveBeenCalled();
    });

    it("follows the stored structured job when the replay uses the scalar shape", async () => {
      sendMail.mockResolvedValue(relayResult({ accepted: [TO, BCC] }));

      const first = await postSend({
        bcc: [BCC],
        deliveryMode: "direct",
        idempotencyKey: "shape-change",
        to: [TO],
      });
      const replay = await postSend({
        deliveryMode: "direct",
        idempotencyKey: "shape-change",
        to: TO,
      });

      expect(replay.status).toBe(200);
      expect(replay.body).toStrictEqual(first.body);
      expect(replay.body.recipientOutcomes).toStrictEqual([
        { address: TO, role: "to", status: "accepted" },
        { address: BCC, role: "bcc", status: "accepted" },
      ]);
      expect(sendMail).toHaveBeenCalledTimes(1);
    });

    it("keeps the legacy behavior of a stored scalar job, including the incoming delivery mode", async () => {
      sendMail.mockResolvedValue({ messageId: "provider-msg" });
      await postSend({ deliveryMode: "queued", idempotencyKey: "stored-scalar", to: TO });

      // A structured, direct replay of a scalar key delivers the stored scalar job.
      const replay = await postSend({
        bcc: [BCC],
        deliveryMode: "direct",
        idempotencyKey: "stored-scalar",
        to: [TO],
      });

      expect(replay.status).toBe(200);
      expect(replay.body).toStrictEqual({
        acceptedAt: expect.any(String),
        jobId: expect.any(String),
        ok: true,
        status: "sent",
      });
      expect(sendMail).toHaveBeenCalledTimes(1);
      const [message] = sendMail.mock.calls[0] as [JsonObject];
      expect(message.to).toBe(TO);
      expect(message).not.toHaveProperty("envelope");
    });

    it("keeps the legacy replay of a scalar direct send without another SMTP attempt", async () => {
      sendMail.mockResolvedValue({ messageId: "provider-msg" });
      const request = { deliveryMode: "direct", idempotencyKey: "scalar-direct", to: TO };

      const first = await postSend(request);
      const replay = await postSend(request);

      expect(replay.status).toBe(200);
      expect(replay.body).toStrictEqual(first.body);
      expect(sendMail).toHaveBeenCalledTimes(1);

      sendMail.mockRejectedValue(
        Object.assign(new Error("mailbox unavailable"), { code: "EENVELOPE", responseCode: 550 }),
      );
      const failedRequest = {
        deliveryMode: "direct",
        idempotencyKey: "scalar-failed",
        messageId: "msg-2",
        to: TO,
      };
      const failed = await postSend(failedRequest);
      const failedReplay = await postSend(failedRequest);
      expect(failed.status).toBe(409);
      expect(failedReplay.status).toBe(409);
      expect(failedReplay.body).toStrictEqual(failed.body);
      expect(sendMail).toHaveBeenCalledTimes(2);
    });
  });
});
