import * as backend from "@relanto/backend";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { loadDashboardContext } from "./dashboard.data.server";
import { action, loader } from "./dashboard.wizard.server";

vi.mock("@relanto/backend", async (importOriginal) => ({
  ...(await importOriginal<typeof backend>()),
  createDashboardDraft: vi.fn(),
  getSendRateLimitPerMinute: vi.fn(() => 60),
  listApplicationAdmins: vi.fn(() => []),
  loadDashboardDraft: vi.fn(),
  mutateDashboardDraft: vi.fn(),
  runDashboardTestMail: vi.fn(),
}));

vi.mock("./dashboard.data.server", () => ({ loadDashboardContext: vi.fn() }));

vi.mock("../lib/i18n/tag", () => ({ t: (strings: TemplateStringsArray) => strings[0] }));

const path = "https://relanto.example/applications/setup?draftId=setup_1";
const setup: backend.DashboardSetup = {
  application: null,
  draft: {
    applicationAdminId: null,
    applicationId: null,
    id: "setup_1",
    revision: 3,
    smtpInput: null,
    updatedAt: "2026-12-05T12:00:00Z",
  },
  smtpConfig: null,
  step: "owner",
  token: null,
};

function post(fields: Record<string, string>, origin = "https://relanto.example"): Request {
  return new Request(path, {
    body: new URLSearchParams({ draftId: "setup_1", revision: "3", ...fields }),
    headers: { Origin: origin },
    method: "POST",
  });
}

describe("setup wizard entry points", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(loadDashboardContext).mockResolvedValue({
      locale: "en",
      user: { groups: [], label: "Admin", oidcSubject: "admin_1" },
    });
    vi.mocked(backend.loadDashboardDraft).mockReturnValue(setup);
  });

  it("opens the wizard without creating a draft from a GET", async () => {
    await loader({ request: new Request("https://relanto.example/applications/setup") });

    expect(backend.createDashboardDraft).not.toHaveBeenCalled();
  });

  it("authenticates before reading the draft, for loaders and actions", async () => {
    const signIn = new Response(null, { headers: { Location: "/login" }, status: 302 });
    vi.mocked(loadDashboardContext).mockRejectedValue(signIn);

    await expect(loader({ request: new Request(path) })).rejects.toBe(signIn);
    await expect(action({ request: post({ intent: "discard" }) })).rejects.toBe(signIn);
    expect(backend.loadDashboardDraft).not.toHaveBeenCalled();
  });

  it("rejects foreign origins before reading or mutating the draft", async () => {
    const result = await action({
      request: post({ intent: "discard" }, "https://foreign.example"),
    });

    expect(result).toMatchObject({ init: { status: 403 } });
    expect(backend.loadDashboardDraft).not.toHaveBeenCalled();
    expect(backend.mutateDashboardDraft).not.toHaveBeenCalled();
  });

  it("rejects stale changes and passes the current admin identity to the backend", async () => {
    const result = await action({ request: post({ intent: "discard", revision: "2" }) });

    expect(result).toMatchObject({ init: { status: 409 } });
    expect(backend.loadDashboardDraft).toHaveBeenCalledWith("admin_1", "setup_1");
    expect(backend.mutateDashboardDraft).not.toHaveBeenCalled();
  });

  it("clamps navigation to the first incomplete step and never sends from the loader", async () => {
    const result = await loader({ request: new Request(`${path}&step=test`) });

    expect(result).toMatchObject({
      data: { step: "owner" },
      init: { headers: { "Cache-Control": "no-store" } },
    });
    expect(backend.runDashboardTestMail).not.toHaveBeenCalled();
  });

  it("returns an issued secret only in the no-store action response", async () => {
    const issuedToken: backend.CreatedApplicationToken = {
      applicationId: "app_1",
      clientId: "client_1",
      clientSecret: "example-secret",
      createdAt: setup.draft.updatedAt,
      id: "token_1",
      kind: "application",
      label: "Portal",
      scopes: ["send"],
      updatedAt: setup.draft.updatedAt,
    };
    vi.mocked(backend.mutateDashboardDraft).mockResolvedValue({ issuedToken, setup });

    const result = await action({
      request: post({ intent: "token", label: "Portal", send: "on" }),
    });

    expect(result).toMatchObject({
      data: { issuedToken },
      init: { headers: { "Cache-Control": "no-store" } },
    });
    expect(JSON.stringify(await loader({ request: new Request(path) }))).not.toContain(
      issuedToken.clientSecret,
    );
  });

  it("uses only the session recipient when explicitly submitting a test", async () => {
    vi.mocked(loadDashboardContext).mockResolvedValue({
      locale: "en",
      user: { email: "admin@example.net", groups: [], label: "Admin", oidcSubject: "admin_1" },
    });
    vi.mocked(backend.loadDashboardDraft).mockReturnValue({
      ...setup,
      application: {
        applicationAdminId: "owner_1",
        createdAt: setup.draft.updatedAt,
        externalReference: null,
        id: "app_1",
        label: "Portal",
        updatedAt: setup.draft.updatedAt,
      },
      draft: { ...setup.draft, applicationId: "app_1" },
      step: "test",
    });
    const requestId = "2aa0f923-86f8-41dd-bf72-8c03d4bf37d6";
    const result = await action({
      request: post({
        configId: "cfg_1",
        configRevision: "0",
        intent: "sendTest",
        recipientEmail: "other@example.net",
        requestId,
      }),
    });

    expect(backend.runDashboardTestMail).toHaveBeenCalledWith({
      actorId: "admin_1",
      applicationId: "app_1",
      expectedConfig: { id: "cfg_1", revision: 0 },
      recipientEmail: "admin@example.net",
      requestId,
    });
    expect(result).toMatchObject({ status: 302 });
  });
});
