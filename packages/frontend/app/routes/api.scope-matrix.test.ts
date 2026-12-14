import { beforeEach, describe, expect, it, vi } from "vitest";

const cancelScheduledJob = vi.fn();
const canTokenAccessConfig = vi.fn();
const canTokenAccessToken = vi.fn();
const getSmtpConfig = vi.fn();
const getTokenById = vi.fn();
const listSmtpConfigs = vi.fn();
const listTokensByConfig = vi.fn();
const rescheduleJob = vi.fn();
const requireAdminOrScope = vi.fn();

vi.mock("./api._shared", () => ({
  mailerApi: {
    cancelScheduledJob,
    canTokenAccessConfig,
    canTokenAccessToken,
    getSmtpConfig,
    getTokenById,
    listSmtpConfigs,
    listTokensByConfig,
    rescheduleJob,
  },
  methodNotAllowedHandler: () => () => new Response(null, { status: 405 }),
  async readJsonBody(request: Request) {
    const parsed: unknown = await request.json();

    return parsed;
  },
  requireAdminOrScope,
  withDomainErrorJson: async (_request: Request, handler: () => Promise<Response>) => handler(),
}));

describe("API scope matrix", () => {
  beforeEach(() => {
    vi.resetModules();
    cancelScheduledJob.mockReset();
    rescheduleJob.mockReset();
    canTokenAccessConfig.mockReset();
    canTokenAccessToken.mockReset();
    getSmtpConfig.mockReset();
    getTokenById.mockReset();
    listSmtpConfigs.mockReset();
    listTokensByConfig.mockReset();
    requireAdminOrScope.mockReset();
  });

  it("requires manageApplications for listing SMTP configs", async () => {
    listSmtpConfigs.mockReturnValue([]);
    requireAdminOrScope.mockResolvedValue({ kind: "systemAdmin", principalId: "sys_1" });

    const { loader } = await import("./api.configs");
    const response = await loader({ request: new Request("http://localhost/api/v1/configs") });

    expect(requireAdminOrScope).toHaveBeenCalledWith(expect.any(Request), "manageApplications");
    expect(response.status).toBe(200);
  });

  it("requires readConfig for reading the current application SMTP config", async () => {
    requireAdminOrScope.mockResolvedValue({
      kind: "token",
      token: {
        applicationId: "app_1",
        configId: "cfg_1",
        kind: "application",
        scopes: ["readConfig"],
        tokenId: "tok_1",
      },
    });
    getSmtpConfig.mockReturnValue({
      applicationAdminId: "adm_1",
      applicationId: "app_1",
      applicationLabel: "Mailer App",
      connectionTimeoutMs: 10_000,
      createdAt: "2026-01-01T00:00:00.000Z",
      defaultFromAddress: "sender@example.com",
      greetingTimeoutMs: 10_000,
      hasPassword: true,
      host: "smtp.example.com",
      id: "cfg_1",
      minTlsVersion: "TLSv1.2",
      name: "Primary SMTP",
      port: 587,
      requireTls: true,
      secure: false,
      socketTimeoutMs: 20_000,
      updatedAt: "2026-01-01T00:00:00.000Z",
      username: "mailer",
    });

    const { loader } = await import("./api.config");
    const response = await loader({ request: new Request("http://localhost/api/v1/config") });

    expect(requireAdminOrScope).toHaveBeenCalledWith(expect.any(Request), "readConfig");
    expect(response.status).toBe(200);
  });

  it("requires manageApplications for reading a single SMTP config and keeps ownership checks", async () => {
    requireAdminOrScope.mockResolvedValue({
      kind: "token",
      token: {
        applicationAdminId: "adm_1",
        kind: "applicationAdmin",
        scopes: ["manageApplications"],
        tokenId: "tok_1",
      },
    });
    canTokenAccessConfig.mockReturnValue(false);

    const { loader } = await import("./api.configs.$configId");

    await expect(
      loader({
        params: { configId: "cfg_foreign" },
        request: new Request("http://localhost/api/v1/configs/cfg_foreign"),
      }),
    ).rejects.toMatchObject({
      status: 403,
      statusText: "",
    });
    expect(requireAdminOrScope).toHaveBeenCalledWith(expect.any(Request), "manageApplications");
    expect(canTokenAccessConfig).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "applicationAdmin" }),
      "cfg_foreign",
    );
  });

  it("requires manageTokens for listing config tokens and keeps ownership checks", async () => {
    requireAdminOrScope.mockResolvedValue({
      kind: "token",
      token: {
        applicationId: "app_1",
        configId: "cfg_1",
        kind: "application",
        scopes: ["manageTokens"],
        tokenId: "tok_1",
      },
    });
    canTokenAccessConfig.mockReturnValue(false);

    const { loader } = await import("./api.configs.$configId.tokens");

    await expect(
      loader({
        params: { configId: "cfg_foreign" },
        request: new Request("http://localhost/api/v1/configs/cfg_foreign/tokens"),
      }),
    ).rejects.toMatchObject({
      status: 403,
      statusText: "",
    });
    expect(requireAdminOrScope).toHaveBeenCalledWith(expect.any(Request), "manageTokens");
    expect(canTokenAccessConfig).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "application" }),
      "cfg_foreign",
    );
  });

  it("requires manageTokens for reading a token and keeps ownership checks", async () => {
    requireAdminOrScope.mockResolvedValue({
      kind: "token",
      token: {
        applicationId: "app_1",
        configId: "cfg_1",
        kind: "application",
        scopes: ["manageTokens"],
        tokenId: "tok_1",
      },
    });
    canTokenAccessToken.mockReturnValue(false);

    const { loader } = await import("./api.tokens.$tokenId");

    await expect(
      loader({
        params: { tokenId: "tok_foreign" },
        request: new Request("http://localhost/api/v1/tokens/tok_foreign"),
      }),
    ).rejects.toMatchObject({
      status: 403,
      statusText: "",
    });
    expect(requireAdminOrScope).toHaveBeenCalledWith(expect.any(Request), "manageTokens");
    expect(canTokenAccessToken).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "application" }),
      "tok_foreign",
    );
  });

  const sendToken = {
    applicationId: "app_1",
    configId: "cfg_1",
    kind: "application",
    scopes: ["send"],
    tokenId: "tok_1",
  };

  it("requires send for rescheduling and passes the token, job and body to the backend", async () => {
    requireAdminOrScope.mockResolvedValue({ kind: "token", token: sendToken });
    rescheduleJob.mockReturnValue({ jobId: "job_1", scheduledAt: "2026-12-20T10:00:00.000Z" });

    const { action } = await import("./api.jobs.$jobId.schedule");
    const response = await action({
      params: { jobId: "job_1" },
      request: new Request("http://localhost/api/v1/jobs/job_1/schedule", {
        body: JSON.stringify({ scheduledAt: "2026-12-20T11:00:00+01:00" }),
        method: "PATCH",
      }),
    });

    expect(requireAdminOrScope).toHaveBeenCalledWith(expect.any(Request), "send");
    expect(rescheduleJob).toHaveBeenCalledWith(sendToken, "job_1", {
      scheduledAt: "2026-12-20T11:00:00+01:00",
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({
      jobId: "job_1",
      ok: true,
      scheduledAt: "2026-12-20T10:00:00.000Z",
    });
  });

  it("requires send for cancelling and answers with exactly ok true", async () => {
    requireAdminOrScope.mockResolvedValue({ kind: "token", token: sendToken });

    const { action } = await import("./api.jobs.$jobId.cancel");
    const response = await action({
      params: { jobId: "job_1" },
      request: new Request("http://localhost/api/v1/jobs/job_1/cancel", { method: "POST" }),
    });

    expect(requireAdminOrScope).toHaveBeenCalledWith(expect.any(Request), "send");
    expect(cancelScheduledJob).toHaveBeenCalledWith(sendToken, "job_1");
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({ ok: true });
  });

  it("rejects system admin sessions on both schedule operations before touching a job", async () => {
    requireAdminOrScope.mockResolvedValue({ kind: "systemAdmin", principalId: "sys_1" });

    const { action: scheduleAction } = await import("./api.jobs.$jobId.schedule");
    const { action: cancelAction } = await import("./api.jobs.$jobId.cancel");

    await expect(
      scheduleAction({
        params: { jobId: "job_1" },
        request: new Request("http://localhost/api/v1/jobs/job_1/schedule", {
          body: JSON.stringify({ scheduledAt: "2026-12-20T10:00:00Z" }),
          method: "PATCH",
        }),
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      cancelAction({
        params: { jobId: "job_1" },
        request: new Request("http://localhost/api/v1/jobs/job_1/cancel", { method: "POST" }),
      }),
    ).rejects.toMatchObject({ status: 403 });
    expect(rescheduleJob).not.toHaveBeenCalled();
    expect(cancelScheduledJob).not.toHaveBeenCalled();
  });
});
