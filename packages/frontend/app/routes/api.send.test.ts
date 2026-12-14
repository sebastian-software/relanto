/* eslint-disable @typescript-eslint/only-throw-error -- Tests exercise React Router handlers that intentionally throw Response objects. */
import type { AttachmentDownloadErrorCode } from "@relanto/backend";

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.APP_SESSION_SECRET ??= "test-session-secret-with-at-least-32-chars";
});

const enqueueMail = vi.fn();
const getSendRateLimitPerMinuteForConfig = vi.fn();
const requireAdminOrScope = vi.fn();
const processJob = vi.fn();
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
