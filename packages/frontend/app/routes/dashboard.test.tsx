// @vitest-environment jsdom
/* cspell:ignore Revalidator revalidator wordmark Wordmark */
/* eslint-disable @typescript-eslint/no-unnecessary-condition, @typescript-eslint/no-unsafe-type-assertion, @typescript-eslint/require-await, react/no-flush-sync -- Dashboard tests narrow mocked values and force synchronous React updates for deterministic UI assertions. */

import * as backend from "@relanto/backend";
import { act } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { requireSystemAdminUser } from "../lib/server/auth.server";
import Application from "./dashboard.application";
import Jobs from "./dashboard.jobs";
import Owners from "./dashboard.owners";

const useActionData = vi.fn();
const useLoaderData = vi.fn();
const { useNavigation, useRevalidator } = vi.hoisted(() => ({
  useNavigation: vi.fn(),
  useRevalidator: vi.fn(),
}));

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@relanto/backend", () => ({
  createApplication: vi.fn(),
  createApplicationAdmin: vi.fn(),
  createApplicationAdminToken: vi.fn(),
  createApplicationToken: vi.fn(),
  deleteJob: vi.fn(),
  deleteToken: vi.fn(),
  getApplicationAdminById: vi.fn(),
  getApplicationById: vi.fn(),
  getSendRateLimitPerMinute: vi.fn(() => 60),
  getSmtpConfigByApplicationId: vi.fn(),
  getTokenById: vi.fn(),
  listApplicationAdmins: vi.fn(),
  listApplicationAdminTokens: vi.fn(),
  listApplications: vi.fn(),
  listApplicationTokensByApplication: vi.fn(),
  listDashboardJobs: vi.fn(),
  listJobs: vi.fn(),
  mailJobStatusSchema: { safeParse: () => ({ success: true }) },
  pauseJob: vi.fn(),
  renameApplication: vi.fn(),
  renameApplicationAdmin: vi.fn(),
  resumeJob: vi.fn(),
  retryJob: vi.fn(),
  revokeToken: vi.fn(),
  rotateToken: vi.fn(),
  upsertSmtpConfig: vi.fn(),
  validateSmtpConfig: vi.fn(),
}));

vi.mock("react-router", async () => {
  const React = await import("react");

  return {
    Form: ({ children, ...props }: React.ComponentPropsWithoutRef<"form">): React.JSX.Element =>
      React.createElement("form", props, children),
    Link: ({
      children,
      to,
      ...props
    }: React.ComponentPropsWithoutRef<"a"> & { to: string }): React.JSX.Element =>
      React.createElement("a", { ...props, href: to }, children),
    useLocation: () => ({ pathname: "/jobs" }),
    // Default to an idle navigation so component code can read `state`/`formData`
    // without every test having to configure it; tests override as needed.
    useNavigation: (): { formData: FormData | undefined; state: string } =>
      (useNavigation() as undefined | { formData: FormData | undefined; state: string }) ?? {
        formData: undefined,
        state: "idle",
      },
    useRevalidator,
    useSearchParams: () => [new URLSearchParams(), vi.fn()],
  };
});

vi.mock("../lib/server/auth.server", () => ({
  requireSystemAdminUser: vi.fn(),
}));

vi.mock("../lib/server/bootstrap.server", () => ({
  ensureRuntimeStarted: vi.fn(),
}));

vi.mock("../lib/i18n/detectLocale.server", () => ({
  resolveLocaleFromRequest: vi.fn(),
}));

vi.mock("./dashboard.css", () => ({
  actionRow: "actionRow",
  appIdBadge: "appIdBadge",
  applicationLinkButton: "applicationLinkButton",
  buttonVariants: {
    danger: "danger",
    primary: "primary",
    secondary: "secondary",
  },
  checkboxCard: "checkboxCard",
  checkboxField: "checkboxField",
  checkboxInput: "checkboxInput",
  checkboxRow: "checkboxRow",
  configCard: "configCard",
  configCardHighlight: "configCardHighlight",
  configGrid: "configGrid",
  configName: "configName",
  control: "control",
  controlInvalid: "controlInvalid",
  emptyState: "emptyState",
  eyebrow: "eyebrow",
  feedbackTitle: "feedbackTitle",
  field: "field",
  fieldError: "fieldError",
  fieldHint: "fieldHint",
  fieldLabel: "fieldLabel",
  fieldsetReset: "fieldsetReset",
  filterResetNotice: "filterResetNotice",
  filterResetNoticeButton: "filterResetNoticeButton",
  formGrid: "formGrid",
  formNotice: "formNotice",
  formNoticeBody: "formNoticeBody",
  formNoticeDiagnosticLabel: "formNoticeDiagnosticLabel",
  formNoticeDiagnosticRow: "formNoticeDiagnosticRow",
  formNoticeDiagnostics: "formNoticeDiagnostics",
  formNoticeDiagnosticValue: "formNoticeDiagnosticValue",
  formNoticeTitle: "formNoticeTitle",
  formNoticeVariants: {
    error: "error",
    info: "info",
    success: "success",
  },
  hero: "hero",
  heroBody: "heroBody",
  heroCopy: "heroCopy",
  heroLogo: "heroLogo",
  heroLogoPanel: "heroLogoPanel",
  heroLogoWrap: "heroLogoWrap",
  heroMeta: "heroMeta",
  heroTitle: "heroTitle",
  heroVisual: "heroVisual",
  heroVisualGlow: "heroVisualGlow",
  heroWordmark: "heroWordmark",
  inlineSplit: "inlineSplit",
  jobsTable: "jobsTable",
  jobsWrap: "jobsWrap",
  metaBadge: "metaBadge",
  modalActions: "modalActions",
  modalBackdrop: "modalBackdrop",
  modalBody: "modalBody",
  modalCard: "modalCard",
  modalDismiss: "modalDismiss",
  modalTitle: "modalTitle",
  panel: "panel",
  panelBody: "panelBody",
  panelBodyDense: "panelBodyDense",
  panelHeader: "panelHeader",
  panelKicker: "panelKicker",
  panelTitle: "panelTitle",
  principalInfo: "principalInfo",
  principalItem: "principalItem",
  principalLabel: "principalLabel",
  principalList: "principalList",
  principalMeta: "principalMeta",
  recordSummary: "recordSummary",
  recordSummaryHeader: "recordSummaryHeader",
  recordSummaryMeta: "recordSummaryMeta",
  reloadButtonGroup: "reloadButtonGroup",
  reloadTimestamp: "reloadTimestamp",
  secretCopy: "secretCopy",
  secretCopyFeedback: "secretCopyFeedback",
  sectionStack: "sectionStack",
  selectControl: "selectControl",
  shell: "shell",
  smtpDelivery: "smtpDelivery",
  smtpDeliveryOutcomeVariants: {
    bounced: "smtpDeliveryOutcomeBounced",
    delayed: "smtpDeliveryOutcomeDelayed",
    relay_accepted: "smtpDeliveryOutcomeRelayAccepted",
  },
  statCard: "statCard",
  statGrid: "statGrid",
  statHint: "statHint",
  statLabel: "statLabel",
  statusPill: "statusPill",
  statValue: "statValue",
  subGrid: "subGrid",
  subPanel: "subPanel",
  subTitle: "subTitle",
  tableCell: "tableCell",
  tableHead: "tableHead",
  tableHeaderCell: "tableHeaderCell",
  tableRow: "tableRow",
  tokenInfo: "tokenInfo",
  tokenItem: "tokenItem",
  tokenLabel: "tokenLabel",
  tokenList: "tokenList",
  tokenMeta: "tokenMeta",
  tokenSecret: "tokenSecret",
  tokenSecretValue: "tokenSecretValue",
  tokenStatus: "tokenStatus",
  twinGrid: "twinGrid",
}));

function OwnersFixture(): React.JSX.Element {
  const data = useLoaderData() as Parameters<typeof Owners>[0]["loaderData"];
  return (
    <Owners
      actionData={useActionData() as Parameters<typeof Owners>[0]["actionData"]}
      loaderData={{ ...data, locale: data.locale ?? "en" }}
    />
  );
}

function ApplicationFixture({
  section = "smtp",
}: {
  section?: "overview" | "smtp";
}): React.JSX.Element {
  const { admins } = useLoaderData() as {
    admins: Array<{
      applications: Array<Parameters<typeof Application>[0]["loaderData"]["application"]>;
      label: string;
    }>;
  };
  return (
    <Application
      actionData={useActionData() as Parameters<typeof Application>[0]["actionData"]}
      loaderData={{
        application: { ...admins[0].applications[0], externalReference: null },
        filters: {},
        jobs: [],
        lastSent: undefined,
        locale: "en",
        ownerLabel: admins[0].label,
        section,
        smtpConfigDefaults: { sendRateLimitPerMinute: 60 },
        status: "test_pending",
      }}
    />
  );
}

function JobsFixture(): React.JSX.Element {
  const data = useLoaderData() as Parameters<typeof Jobs>[0]["loaderData"] & {
    admins: Array<{ applications: Parameters<typeof Jobs>[0]["loaderData"]["applications"] }>;
  };
  return (
    <Jobs
      actionData={useActionData() as Parameters<typeof Jobs>[0]["actionData"]}
      loaderData={{
        applicationId: "",
        applications: data.admins.flatMap(({ applications }) => applications),
        before: undefined,
        groupId: "",
        groups: [],
        invalidStatus: false,
        invalidWindow: false,
        jobId: undefined,
        jobs: data.jobs,
        locale: data.locale ?? "en",
        nextBefore: undefined,
        sentThrough: undefined,
        status: "",
        timeRange: undefined,
      }}
    />
  );
}

describe("dashboard jobs loader", () => {
  it("passes both filters and the cursor to the bounded job query", async () => {
    vi.mocked(requireSystemAdminUser).mockResolvedValue({
      groups: ["superadmin"],
      label: "System Admin",
      oidcSubject: "oidc-1",
    });
    vi.mocked(backend.listApplications).mockReturnValue([]);
    vi.mocked(backend.listApplicationAdmins).mockReturnValue([]);
    vi.mocked(backend.listDashboardJobs).mockReturnValue({ jobs: [], nextBefore: "next" });

    const { loader } = await import("./dashboard.jobs");
    const result = await loader({
      request: new Request(
        "http://localhost/jobs?applicationId=app_1&status=waiting&before=previous",
      ),
    } as Parameters<typeof loader>[0]);

    expect(backend.listDashboardJobs).toHaveBeenCalledWith({
      applicationId: "app_1",
      before: "previous",
      status: "waiting",
    });
    expect(result.nextBefore).toBe("next");
  });
});

describe("dashboard delivered metric link", () => {
  it.each([
    "status=failed&sentThrough=2026-12-07T12%3A00%3A00.000Z",
    "status=sent&sentThrough=-271821-04-20T00%3A00%3A00.000Z",
  ])("rejects an invalid window before querying jobs (%s)", async (query) => {
    vi.mocked(requireSystemAdminUser).mockResolvedValue({
      groups: ["superadmin"],
      label: "System Admin",
      oidcSubject: "oidc-1",
    });
    vi.mocked(backend.listApplications).mockReturnValue([]);
    vi.mocked(backend.listApplicationAdmins).mockReturnValue([]);
    vi.mocked(backend.listDashboardJobs).mockClear();

    const { loader } = await import("./dashboard.jobs");
    const result = await loader({
      request: new Request(`http://localhost/jobs?${query}`),
    } as Parameters<typeof loader>[0]);

    expect(result.invalidWindow).toBe(true);
    expect(result.jobs).toStrictEqual([]);
    expect(backend.listDashboardJobs).not.toHaveBeenCalled();
  });
});

describe("dashboard lazy detail loaders", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.mocked(requireSystemAdminUser).mockResolvedValue({
      email: "admin@example.com",
      groups: ["superadmin"],
      label: "System Admin",
      oidcSubject: "oidc-1",
    });
  });

  afterEach(() => {
    vi.mocked(backend.getApplicationAdminById).mockReset();
    vi.mocked(backend.getApplicationById).mockReset();
    vi.mocked(backend.getSmtpConfigByApplicationId).mockReset();
    vi.mocked(backend.listApplicationAdmins).mockReset();
    vi.mocked(backend.listApplicationAdminTokens).mockReset();
    vi.mocked(backend.listApplications).mockReset();
    vi.mocked(backend.listApplicationTokensByApplication).mockReset();
    vi.mocked(backend.listJobs).mockReset();
  });

  it("loads application detail data on the dashboard detail route", async () => {
    vi.mocked(backend.getApplicationById).mockReturnValue({
      applicationAdminId: "admin_1",
      createdAt: "2026-01-01T00:00:00.000Z",
      id: "app_1",
      label: "Mailer App",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    vi.mocked(backend.getSmtpConfigByApplicationId).mockReturnValue({
      applicationAdminId: "admin_1",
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
      name: "Primary",
      port: 587,
      requireTls: true,
      secure: false,
      sendRateLimitPerMinute: 60,
      socketTimeoutMs: 20_000,
      updatedAt: "2026-01-01T00:00:00.000Z",
      username: "mailer",
    });
    vi.mocked(backend.listApplicationTokensByApplication).mockReturnValue([]);

    const { loader } = await import("./dashboard.details.$detailKind.$detailId");
    const response = await loader({
      params: { detailId: "app_1", detailKind: "application" },
      request: new Request("http://localhost/dashboard/details/application/app_1"),
    } as Parameters<typeof loader>[0]);

    await expect(response.json()).resolves.toMatchObject({
      application: {
        config: {
          id: "cfg_1",
        },
        tokens: [],
      },
      kind: "application",
    });
  });

  it("degrades to a null config when the SMTP config fails to load", async () => {
    vi.mocked(backend.getApplicationById).mockReturnValue({
      applicationAdminId: "admin_1",
      createdAt: "2026-01-01T00:00:00.000Z",
      id: "app_1",
      label: "Mailer App",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    // Simulates a malformed row whose schema parsing throws (e.g. an invalid
    // min_tls_version), which previously bubbled up as an unhandled 500 and
    // replaced the entire dashboard.
    vi.mocked(backend.getSmtpConfigByApplicationId).mockImplementation(() => {
      throw new Error("Invalid enum value");
    });
    vi.mocked(backend.listApplicationTokensByApplication).mockReturnValue([]);

    const { loader } = await import("./dashboard.details.$detailKind.$detailId");
    const response = await loader({
      params: { detailId: "app_1", detailKind: "application" },
      request: new Request("http://localhost/dashboard/details/application/app_1"),
    } as Parameters<typeof loader>[0]);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({
      application: {
        config: null,
        tokens: [],
      },
      kind: "application",
    });
  });

  it("returns a handled 500 when the application lookup fails unexpectedly", async () => {
    vi.mocked(backend.getApplicationById).mockImplementation(() => {
      throw new Error("database is locked");
    });

    const { loader } = await import("./dashboard.details.$detailKind.$detailId");
    const response = await loader({
      params: { detailId: "app_1", detailKind: "application" },
      request: new Request("http://localhost/dashboard/details/application/app_1"),
    } as Parameters<typeof loader>[0]);

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toStrictEqual({
      error: "Failed to load dashboard detail",
    });
  });

  it("returns 404 when an application detail target no longer exists", async () => {
    vi.mocked(backend.getApplicationById).mockImplementation(() => {
      throw new Error("Application not found");
    });

    const { loader } = await import("./dashboard.details.$detailKind.$detailId");
    const response = await loader({
      params: { detailId: "app_missing", detailKind: "application" },
      request: new Request("http://localhost/dashboard/details/application/app_missing"),
    } as Parameters<typeof loader>[0]);

    await expect(response.json()).resolves.toStrictEqual({ error: "Application not found" });
    expect(response.status).toBe(404);
  });

  it("returns 404 when an admin detail target no longer exists", async () => {
    vi.mocked(backend.getApplicationAdminById).mockImplementation(() => {
      throw new Error("Application admin not found");
    });

    const { loader } = await import("./dashboard.details.$detailKind.$detailId");
    const response = await loader({
      params: { detailId: "admin_missing", detailKind: "admin" },
      request: new Request("http://localhost/dashboard/details/admin/admin_missing"),
    } as Parameters<typeof loader>[0]);

    await expect(response.json()).resolves.toStrictEqual({
      error: "Application admin not found",
    });
    expect(response.status).toBe(404);
  });
});

describe("dashboard create forms", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.resetModules();
    useActionData.mockReturnValue(undefined);
    useRevalidator.mockReturnValue({ revalidate: vi.fn(), state: "idle" });
    vi.mocked(requireSystemAdminUser).mockResolvedValue({
      email: "admin@example.com",
      groups: ["superadmin"],
      label: "System Admin",
      oidcSubject: "oidc-1",
    });
    useLoaderData.mockReturnValue({
      admins: [
        {
          applications: [
            {
              applicationAdminId: "admin_1",
              config: {
                defaultFromAddress: "sender@example.com",
                host: "smtp.example.com",
                id: "cfg_1",
                port: 587,
              },
              id: "app_1",
              label: "Mailer App",
              tokens: [],
            },
          ],
          id: "admin_1",
          label: "Admin One",
          tokens: [],
        },
      ],
      jobs: [],
      user: {
        email: "admin@example.com",
        label: "System Admin",
        oidcSubject: "oidc-1",
      },
    });
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    document.body.innerHTML = "";
    useActionData.mockReset();
    useLoaderData.mockReset();
    useRevalidator.mockReset();
  });

  function setInputValue(element: HTMLInputElement, value: string): void {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");

    descriptor?.set?.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  }

  function getSubmitButton(label: string): HTMLButtonElement | undefined {
    return Array.from(container.querySelectorAll<HTMLButtonElement>('button[type="submit"]')).find(
      (button) => button.textContent === label,
    );
  }

  function getFormByIntent(intent: string): HTMLFormElement {
    const intentInput = container.querySelector<HTMLInputElement>(
      `input[name="intent"][value="${intent}"]`,
    );
    const form = intentInput?.closest("form");

    if (!form) {
      throw new Error(`Expected form for intent ${intent}`);
    }

    return form;
  }

  it("enables owner creation when a label is entered", async () => {
    const { CreateOwnerForm } = await import("./dashboard.view");
    const root = createRoot(container);
    flushSync(() => {
      root.render(<CreateOwnerForm actionData={undefined} />);
    });

    const [input] = container.querySelectorAll<HTMLInputElement>('input[name="label"]');

    expect(getSubmitButton("Create application admin")?.disabled).toBe(true);
    await act(async () => {
      setInputValue(input, "Mailer Admin");
    });
    expect(getSubmitButton("Create application admin")?.disabled).toBe(false);

    await act(async () => {
      root.unmount();
    });
  });

  it("opens the test mail wizard from the application page", async () => {
    const Dashboard = ApplicationFixture;
    const root = createRoot(container);
    flushSync(() => {
      root.render(<Dashboard />);
    });

    const link = container.querySelector('a[href="/applications/setup?applicationId=app_1"]');
    expect(link?.textContent).toBe("Send test email");

    await act(async () => {
      root.unmount();
    });
  });

  it("renders the default from address field for SMTP configurations", async () => {
    const Dashboard = ApplicationFixture;
    const root = createRoot(container);

    flushSync(() => {
      root.render(<Dashboard />);
    });

    const defaultFromInput = container.querySelector<HTMLInputElement>(
      'input[name="defaultFromAddress"]',
    );
    const sendRateLimitInput = container.querySelector<HTMLInputElement>(
      'input[name="sendRateLimitPerMinute"]',
    );

    expect(defaultFromInput).toBeTruthy();
    expect(defaultFromInput?.value).toBe("sender@example.com");
    expect(sendRateLimitInput).toBeTruthy();
    expect(sendRateLimitInput?.value).toBe("60");

    await act(async () => {
      root.unmount();
    });
  });

  it("marks the SMTP default from address field with autocomplete=off", async () => {
    const Dashboard = ApplicationFixture;
    const root = createRoot(container);

    flushSync(() => {
      root.render(<Dashboard />);
    });

    const defaultFromInput = container.querySelector<HTMLInputElement>(
      'input[name="defaultFromAddress"]',
    );

    expect(defaultFromInput).toBeTruthy();
    expect(defaultFromInput?.getAttribute("autocomplete")).toBe("off");

    await act(async () => {
      root.unmount();
    });
  });

  it("marks the SMTP password field with autocomplete=new-password", async () => {
    const Dashboard = ApplicationFixture;
    const root = createRoot(container);

    flushSync(() => {
      root.render(<Dashboard />);
    });

    const passwordInput = container.querySelector<HTMLInputElement>('input[name="password"]');

    expect(passwordInput).toBeTruthy();
    expect(passwordInput?.getAttribute("type")).toBe("password");
    expect(passwordInput?.getAttribute("autocomplete")).toBe("new-password");

    await act(async () => {
      root.unmount();
    });
  });

  it("shows the application id in the profile overview", async () => {
    const root = createRoot(container);

    flushSync(() => {
      root.render(<ApplicationFixture section="overview" />);
    });

    expect(container.querySelector("section code")?.textContent).toBe("app_1");

    await act(async () => {
      root.unmount();
    });
  });

  it("disables token creation until label and scopes are valid", async () => {
    const Dashboard = OwnersFixture;
    const root = createRoot(container);

    flushSync(() => {
      root.render(<Dashboard />);
    });

    const manageButtons = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[type="button"]'),
    ).filter((button) => button.textContent === "Manage");

    expect(manageButtons).toHaveLength(1);

    await act(async () => {
      manageButtons[0]?.click();
    });

    const adminTokenForm = getFormByIntent("createApplicationAdminToken");
    const adminTokenInput = adminTokenForm.querySelector<HTMLInputElement>('input[name="label"]');
    const adminTokenButton =
      adminTokenForm.querySelector<HTMLButtonElement>('button[type="submit"]');
    const adminScopeCheckboxes = Array.from(
      adminTokenForm.querySelectorAll<HTMLInputElement>('input[name="scopes"]'),
    );

    expect(adminTokenInput).toBeTruthy();
    expect(adminTokenButton?.disabled).toBe(true);

    await act(async () => {
      if (!adminTokenInput) {
        throw new Error("Expected admin token label input");
      }

      setInputValue(adminTokenInput, "Admin Token");
    });

    expect(adminTokenButton?.disabled).toBe(false);

    const checkedAdminScopeCheckboxes = adminScopeCheckboxes.filter((checkbox) => checkbox.checked);

    await act(async () => {
      for (const checkbox of checkedAdminScopeCheckboxes) {
        checkbox.click();
      }
    });

    expect(adminTokenButton?.disabled).toBe(true);

    await act(async () => {
      root.unmount();
    });
  });

  it("renders SMTP validation notices with technical transport details", async () => {
    useActionData.mockReturnValue({
      formKey: "config:app_1",
      intent: "validateConfig",
      notice: {
        body: "The SMTP server could not be reached. Check host, port and network access.",
        diagnostics: [
          { label: "Error", value: "ETIMEDOUT: Connection timeout" },
          { label: "Resolved targets", value: "2001:4860:4860::8888, 203.0.114.12" },
        ],
        title: "SMTP server not reachable",
        tone: "error",
      },
      ok: false,
    });

    const Dashboard = ApplicationFixture;
    const root = createRoot(container);

    flushSync(() => {
      root.render(<Dashboard />);
    });

    expect(container.textContent).toContain("SMTP server not reachable");
    expect(container.textContent).toContain("Error");
    expect(container.textContent).toContain("ETIMEDOUT: Connection timeout");
    expect(container.textContent).toContain("Resolved targets");
    expect(container.textContent).toContain("2001:4860:4860::8888, 203.0.114.12");

    await act(async () => {
      root.unmount();
    });
  });
});

describe("dashboard confirmation dialog focus management", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot> | undefined;

  beforeEach(() => {
    root = undefined;
    vi.resetModules();
    useActionData.mockReturnValue(undefined);
    useRevalidator.mockReturnValue({ revalidate: vi.fn(), state: "idle" });
    vi.mocked(requireSystemAdminUser).mockResolvedValue({
      email: "admin@example.com",
      groups: ["superadmin"],
      label: "System Admin",
      oidcSubject: "oidc-1",
    });
    useLoaderData.mockReturnValue({
      admins: [
        {
          applications: [
            {
              applicationAdminId: "admin_1",
              config: {
                defaultFromAddress: "sender@example.com",
                host: "smtp.example.com",
                id: "cfg_1",
                port: 587,
              },
              id: "app_1",
              label: "Mailer App",
              tokens: [],
            },
          ],
          id: "admin_1",
          label: "Admin One",
          tokens: [
            {
              clientId: "client_1",
              createdAt: new Date("2026-06-01T00:00:00Z").toISOString(),
              id: "token_1",
              label: "CI Token",
              revokedAt: null,
              scopes: ["manageTokens"],
            },
          ],
        },
      ],
      jobs: [],
      user: {
        email: "admin@example.com",
        label: "System Admin",
        oidcSubject: "oidc-1",
      },
    });
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    root = undefined;
    document.body.innerHTML = "";
    useActionData.mockReset();
    useLoaderData.mockReset();
    useRevalidator.mockReset();
  });

  function getButtonByText(text: string): HTMLButtonElement {
    const button = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (node) => node.textContent === text,
    );
    if (!button) {
      throw new Error(`Expected button with text ${text}`);
    }

    return button;
  }

  // The dialog holds a confirm button with the same label, so the trigger has to
  // be selected via its submit type to stay unambiguous.
  function getTriggerByText(text: string): HTMLButtonElement {
    const button = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[type="submit"]'),
    ).find((node) => node.textContent === text);
    if (!button) {
      throw new Error(`Expected trigger button with text ${text}`);
    }

    return button;
  }

  async function openTokenPanel(): Promise<void> {
    const Dashboard = OwnersFixture;
    const mountedRoot = createRoot(container);
    root = mountedRoot;

    flushSync(() => {
      mountedRoot.render(<Dashboard />);
    });

    // Reveal the token list (and its rotate/revoke/delete actions).
    await act(async () => {
      getButtonByText("Manage").click();
    });
  }

  function getOpenDialog(): HTMLDialogElement | null {
    return container.querySelector<HTMLDialogElement>("dialog[open]");
  }

  it("moves focus into the dialog (cancel button) when a destructive action is confirmed", async () => {
    await openTokenPanel();

    const deleteTrigger = getTriggerByText("Delete");

    await act(async () => {
      deleteTrigger.click();
    });

    const dialog = getOpenDialog();
    expect(dialog).toBeTruthy();

    // The non-destructive cancel action receives the initial focus.
    const cancelButton = dialog?.querySelector<HTMLButtonElement>("button");
    expect(cancelButton?.textContent).toBe("Cancel");
    expect(document.activeElement).toBe(cancelButton);
  });

  it("closes on Escape and returns focus to the trigger", async () => {
    await openTokenPanel();

    const deleteTrigger = getTriggerByText("Delete");

    await act(async () => {
      deleteTrigger.click();
    });

    const dialog = getOpenDialog();
    expect(dialog).toBeTruthy();

    await act(async () => {
      // jsdom does not implement native <dialog> Escape handling, so we rely on
      // the component's explicit onKeyDown handler. A real Escape keydown that
      // bubbles from the focused element to the dialog exercises that path.
      document.activeElement?.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, key: "Escape" }),
      );
    });

    expect(getOpenDialog()).toBeNull();
    expect(document.activeElement).toBe(deleteTrigger);
  });

  it("closes when the cancel button is pressed and returns focus to the trigger", async () => {
    await openTokenPanel();

    const deleteTrigger = getTriggerByText("Delete");

    await act(async () => {
      deleteTrigger.click();
    });

    const cancelButton = getOpenDialog()?.querySelector<HTMLButtonElement>("button");
    expect(cancelButton?.textContent).toBe("Cancel");

    await act(async () => {
      cancelButton?.click();
    });

    expect(getOpenDialog()).toBeNull();
    expect(document.activeElement).toBe(deleteTrigger);
  });
});

describe("dashboard recent jobs reload button", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot> | undefined;

  beforeEach(() => {
    root = undefined;
    vi.resetModules();
    useActionData.mockReturnValue(undefined);
    vi.mocked(requireSystemAdminUser).mockResolvedValue({
      email: "admin@example.com",
      groups: ["superadmin"],
      label: "System Admin",
      oidcSubject: "oidc-1",
    });
    useLoaderData.mockReturnValue({
      admins: [],
      jobs: [],
      user: {
        email: "admin@example.com",
        label: "System Admin",
        oidcSubject: "oidc-1",
      },
    });
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    root = undefined;
    document.body.innerHTML = "";
    useActionData.mockReset();
    useLoaderData.mockReset();
    useRevalidator.mockReset();
  });

  function getReloadButton(): HTMLButtonElement {
    const button = container.querySelector<HTMLButtonElement>("header button");
    if (!button) throw new Error("Expected reload button");
    return button;
  }

  function getJobsPanel(): HTMLElement {
    const section = container.querySelector<HTMLDivElement>("div[aria-busy]");
    if (!section) throw new Error("Expected recent jobs section");
    return section;
  }

  it("renders the reload button in idle state", async () => {
    useRevalidator.mockReturnValue({ revalidate: vi.fn(), state: "idle" });
    const Dashboard = JobsFixture;
    const mountedRoot = createRoot(container);
    root = mountedRoot;
    flushSync(() => {
      mountedRoot.render(<Dashboard />);
    });

    const button = getReloadButton();
    expect(button.textContent).toBe("Refresh");
    expect(button.disabled).toBe(false);
    expect(getJobsPanel().getAttribute("aria-busy")).toBe("false");
  });

  it("renders job timestamps in Europe/Berlin for stable server and client text", async () => {
    useLoaderData.mockReturnValue({
      admins: [],
      jobs: [
        {
          applicationId: "app_1",
          attempts: 0,
          createdAt: "2026-06-01T00:00:00.000Z",
          errorCategory: null,
          errorCode: null,
          id: "job_1",
          lastError: null,
          status: "queued",
          subject: "Welcome mail",
        },
      ],
      locale: "en",
      user: {
        email: "admin@example.com",
        label: "System Admin",
        oidcSubject: "oidc-1",
      },
    });
    useRevalidator.mockReturnValue({ revalidate: vi.fn(), state: "idle" });
    const Dashboard = JobsFixture;
    const mountedRoot = createRoot(container);
    root = mountedRoot;
    flushSync(() => {
      mountedRoot.render(<Dashboard />);
    });

    expect(container.textContent).toContain("Jun 1, 2026, 2:00 AM");
  });

  it("calls revalidate when the reload button is clicked", async () => {
    const revalidate = vi.fn();
    useRevalidator.mockReturnValue({ revalidate, state: "idle" });
    const Dashboard = JobsFixture;
    const mountedRoot = createRoot(container);
    root = mountedRoot;
    flushSync(() => {
      mountedRoot.render(<Dashboard />);
    });

    act(() => {
      getReloadButton().click();
    });

    expect(revalidate).toHaveBeenCalledTimes(1);
  });

  it("disables the button and shows a refreshing label while loading", async () => {
    useRevalidator.mockReturnValue({ revalidate: vi.fn(), state: "loading" });
    const Dashboard = JobsFixture;
    const mountedRoot = createRoot(container);
    root = mountedRoot;
    flushSync(() => {
      mountedRoot.render(<Dashboard />);
    });

    const button = getReloadButton();
    expect(button.textContent).toBe("Refreshing…");
    expect(button.disabled).toBe(true);
    expect(getJobsPanel().getAttribute("aria-busy")).toBe("true");
  });

  it("announces the current result count through a status region", async () => {
    useRevalidator.mockReturnValue({ revalidate: vi.fn(), state: "idle" });
    const Dashboard = JobsFixture;
    const mountedRoot = createRoot(container);
    root = mountedRoot;
    flushSync(() => {
      mountedRoot.render(<Dashboard />);
    });

    const status = container.querySelector('[role="status"]');
    expect(status?.textContent).toContain("on this page");
  });
});

describe("dashboard rename actions", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.mocked(requireSystemAdminUser).mockResolvedValue({
      email: "admin@example.com",
      groups: ["superadmin"],
      label: "System Admin",
      oidcSubject: "oidc-1",
    });
    vi.mocked(backend.renameApplicationAdmin).mockReset();
    vi.mocked(backend.renameApplication).mockReset();
  });

  it("renames an application admin and returns a success notice", async () => {
    vi.mocked(backend.renameApplicationAdmin).mockReturnValue({
      createdAt: "2026-06-06T00:00:00Z",
      id: "admin_1",
      label: "Renamed Admin",
      updatedAt: "2026-06-06T00:00:01Z",
    });

    const { action } = await import("./dashboard");
    const formData = new FormData();
    formData.set("intent", "renameApplicationAdmin");
    formData.set("formKey", "rename-application-admin:admin_1");
    formData.set("applicationAdminId", "admin_1");
    formData.set("label", "Renamed Admin");

    const response = await action({
      context: {},
      params: {},
      request: new Request("http://localhost/dashboard", {
        body: formData,
        method: "POST",
      }),
    } as never);

    expect(backend.renameApplicationAdmin).toHaveBeenCalledWith("oidc-1", "systemAdmin", {
      applicationAdminId: "admin_1",
      label: "Renamed Admin",
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      formKey: "rename-application-admin:admin_1",
      intent: "renameApplicationAdmin",
      notice: {
        body: "Renamed to Renamed Admin.",
        title: "Application admin renamed",
        tone: "success",
      },
      ok: true,
    });
  });

  it("rejects an empty label with a field error and does not call the backend", async () => {
    const { action } = await import("./dashboard");
    const formData = new FormData();
    formData.set("intent", "renameApplicationAdmin");
    formData.set("formKey", "rename-application-admin:admin_1");
    formData.set("applicationAdminId", "admin_1");
    formData.set("label", "");

    const response = await action({
      context: {},
      params: {},
      request: new Request("http://localhost/dashboard", {
        body: formData,
        method: "POST",
      }),
    } as never);

    expect(backend.renameApplicationAdmin).not.toHaveBeenCalled();
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      fieldErrors: { label: expect.stringContaining("Label") },
      formKey: "rename-application-admin:admin_1",
      intent: "renameApplicationAdmin",
      ok: false,
    });
  });

  it("reports a rotation of a revoked token without returning a secret", async () => {
    vi.mocked(backend.rotateToken).mockImplementation(() => {
      throw new Error("Revoked tokens cannot be rotated");
    });

    const { action } = await import("./dashboard");
    const formData = new FormData();
    formData.set("intent", "rotateToken");
    formData.set("formKey", "application-admin-token-list:admin_1");
    formData.set("tokenId", "token_1");

    const response = await action({
      context: {},
      params: {},
      request: new Request("http://localhost/dashboard", {
        body: formData,
        method: "POST",
      }),
    } as never);
    const body = await response.text();

    expect(JSON.parse(body)).toMatchObject({
      formError: "Revoked tokens cannot be rotated. Create a new token instead.",
      intent: "rotateToken",
      ok: false,
    });
    expect(body).not.toContain("clientSecret");
  });

  it("renames an application and returns a success notice", async () => {
    vi.mocked(backend.renameApplication).mockReturnValue({
      applicationAdminId: "admin_1",
      createdAt: "2026-06-06T00:00:00Z",
      id: "app_1",
      label: "Renamed App",
      updatedAt: "2026-06-06T00:00:01Z",
    });

    const { action } = await import("./dashboard");
    const formData = new FormData();
    formData.set("intent", "renameApplication");
    formData.set("formKey", "rename-application:app_1");
    formData.set("applicationId", "app_1");
    formData.set("label", "Renamed App");

    const response = await action({
      context: {},
      params: {},
      request: new Request("http://localhost/dashboard", {
        body: formData,
        method: "POST",
      }),
    } as never);

    expect(backend.renameApplication).toHaveBeenCalledWith("oidc-1", "systemAdmin", {
      applicationId: "app_1",
      label: "Renamed App",
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      formKey: "rename-application:app_1",
      intent: "renameApplication",
      notice: {
        body: "Renamed to Renamed App.",
        title: "Application renamed",
        tone: "success",
      },
      ok: true,
    });
  });
});

describe("dashboard form pending states", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot> | undefined;

  beforeEach(() => {
    root = undefined;
    vi.resetModules();
    useActionData.mockReturnValue(undefined);
    useRevalidator.mockReturnValue({ revalidate: vi.fn(), state: "idle" });
    useNavigation.mockReturnValue({ formData: undefined, state: "idle" });
    vi.mocked(requireSystemAdminUser).mockResolvedValue({
      email: "admin@example.com",
      groups: ["superadmin"],
      label: "System Admin",
      oidcSubject: "oidc-1",
    });
    useLoaderData.mockReturnValue({
      admins: [
        {
          applications: [
            {
              applicationAdminId: "admin_1",
              config: {
                defaultFromAddress: "sender@example.com",
                host: "smtp.example.com",
                id: "cfg_1",
                port: 587,
              },
              id: "app_1",
              label: "Mailer App",
              tokens: [],
            },
          ],
          id: "admin_1",
          label: "Admin One",
          tokens: [
            {
              clientId: "client_1",
              createdAt: new Date("2026-06-01T00:00:00Z").toISOString(),
              id: "token_1",
              label: "CI Token",
              revokedAt: null,
              scopes: ["manageTokens"],
            },
          ],
        },
      ],
      jobs: [],
      user: {
        email: "admin@example.com",
        label: "System Admin",
        oidcSubject: "oidc-1",
      },
    });
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    root = undefined;
    document.body.innerHTML = "";
    useActionData.mockReset();
    useLoaderData.mockReset();
    useNavigation.mockReset();
    useRevalidator.mockReset();
  });

  function submittingNavigation(entries: Record<string, string>): {
    formData: FormData;
    state: string;
  } {
    const formData = new FormData();
    for (const [key, value] of Object.entries(entries)) {
      formData.set(key, value);
    }

    return { formData, state: "submitting" };
  }

  function getButtonByText(text: string): HTMLButtonElement {
    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>("button"));
    const match = buttons.find((node) => node.textContent === text);
    if (!match) {
      throw new Error(`Expected a button labelled ${text}`);
    }

    return match;
  }

  function getSubmitTriggerByText(text: string): HTMLButtonElement {
    const triggers = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[type="submit"]'),
    );
    const match = triggers.find((node) => node.textContent === text);
    if (!match) {
      throw new Error(`Expected a submit trigger labelled ${text}`);
    }

    return match;
  }

  function getOpenDialog(): HTMLDialogElement {
    const dialog = container.querySelector<HTMLDialogElement>("dialog[open]");
    if (!dialog) {
      throw new Error("Expected an open confirmation dialog");
    }

    return dialog;
  }

  async function mountDashboard(): Promise<ReturnType<typeof createRoot>> {
    const mountedRoot = createRoot(container);
    root = mountedRoot;
    flushSync(() => {
      mountedRoot.render(<OwnersFixture />);
    });

    return mountedRoot;
  }

  function updateTree(root: ReturnType<typeof createRoot>): void {
    flushSync(() => {
      root.render(<OwnersFixture />);
    });
  }

  async function openAllPanels(): Promise<void> {
    const manageButtons = Array.from(
      container.querySelectorAll<HTMLButtonElement>("button"),
    ).filter((node) => node.textContent === "Manage");

    await act(async () => {
      for (const button of manageButtons) {
        button.click();
      }
    });
  }

  it("disables the create-admin submit button and shows a pending label while its submission is in flight", async () => {
    useNavigation.mockReturnValue(
      submittingNavigation({
        formKey: "create-application-admin",
        intent: "createApplicationAdmin",
      }),
    );

    await mountDashboard();

    const button = getButtonByText("Creating application admin…");
    expect(button.disabled).toBe(true);
    expect(button.getAttribute("aria-busy")).toBe("true");

    // A different form must stay in its normal (non-pending) state.
    expect(getButtonByText("Manage").disabled).toBe(false);
  });

  it("restores the create-admin submit button once the navigation settles", async () => {
    useNavigation.mockReturnValue(
      submittingNavigation({
        formKey: "create-application-admin",
        intent: "createApplicationAdmin",
      }),
    );

    const root = await mountDashboard();
    expect(getButtonByText("Creating application admin…").disabled).toBe(true);

    useNavigation.mockReturnValue({ formData: undefined, state: "idle" });
    updateTree(root);

    const button = getButtonByText("Create application admin");
    expect(button.getAttribute("aria-busy")).toBe("false");
  });

  it("offers secret rotation only for tokens that are not revoked", async () => {
    const data = useLoaderData() as { admins: Array<{ tokens: unknown[] }> };
    data.admins[0].tokens.push({
      clientId: "client_2",
      createdAt: new Date("2026-06-01T00:00:00Z").toISOString(),
      id: "token_2",
      label: "Old Token",
      revokedAt: new Date("2026-06-02T00:00:00Z").toISOString(),
      scopes: ["manageTokens"],
    });

    await mountDashboard();
    await openAllPanels();

    const buttonLabels = (tokenLabel: string): Array<null | string> => {
      const item = Array.from(container.querySelectorAll("li.tokenItem")).find(
        (node) => node.querySelector(".tokenLabel")?.textContent === tokenLabel,
      );
      return Array.from(item?.querySelectorAll("button") ?? [], (node) => node.textContent);
    };

    expect(buttonLabels("CI Token")).toContain("Rotate secret");
    expect(buttonLabels("Old Token")).toContain("Delete");
    expect(buttonLabels("Old Token")).not.toContain("Rotate secret");
  });

  it("shows a pending state on the confirmation dialog confirm and cancel buttons", async () => {
    const root = await mountDashboard();
    await openAllPanels();

    const rotateTrigger = getSubmitTriggerByText("Rotate secret");

    await act(async () => {
      rotateTrigger.click();
    });

    useNavigation.mockReturnValue(
      submittingNavigation({
        formKey: "application-admin-token-list:admin_1",
        intent: "rotateToken",
        tokenId: "token_1",
      }),
    );
    updateTree(root);

    const dialog = getOpenDialog();
    const dialogButtons = Array.from(dialog.querySelectorAll<HTMLButtonElement>("button"));
    const cancelButton = dialogButtons[0];
    const confirmButton = dialogButtons[1];

    expect(cancelButton.textContent).toBe("Cancel");
    expect(cancelButton.disabled).toBe(true);
    expect(confirmButton.textContent).toBe("Working…");
    expect(confirmButton.disabled).toBe(true);
  });
});

describe("dashboard accessibility affordances", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot> | undefined;

  const failedJob = {
    applicationId: "app_1",
    attempts: 1,
    createdAt: new Date("2026-06-05T12:00:00Z").toISOString(),
    errorCategory: "network",
    errorCode: "ETIMEDOUT",
    id: "job_1",
    lastError: "Connection timeout",
    status: "failed",
    subject: "Welcome mail",
  };

  function baseAdmin(tokens: unknown[] = []): unknown {
    return {
      applications: [
        {
          applicationAdminId: "admin_1",
          config: null,
          id: "app_1",
          label: "Mailer App",
          tokens: [],
        },
      ],
      id: "admin_1",
      label: "Admin One",
      tokens,
    };
  }

  beforeEach(() => {
    root = undefined;
    vi.resetModules();
    useActionData.mockReturnValue(undefined);
    useNavigation.mockReturnValue({ formData: undefined, state: "idle" });
    useRevalidator.mockReturnValue({ revalidate: vi.fn(), state: "idle" });
    vi.mocked(requireSystemAdminUser).mockResolvedValue({
      email: "admin@example.com",
      groups: ["superadmin"],
      label: "System Admin",
      oidcSubject: "oidc-1",
    });
    useLoaderData.mockReturnValue({
      admins: [baseAdmin()],
      jobs: [failedJob],
      user: {
        email: "admin@example.com",
        label: "System Admin",
        oidcSubject: "oidc-1",
      },
    });
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    root = undefined;
    document.body.innerHTML = "";
    useActionData.mockReset();
    useLoaderData.mockReset();
    useNavigation.mockReset();
    useRevalidator.mockReset();
  });

  async function renderDashboard(showOwners = false): Promise<void> {
    const Dashboard = showOwners ? OwnersFixture : JobsFixture;
    const mountedRoot = createRoot(container);
    root = mountedRoot;
    flushSync(() => {
      mountedRoot.render(<Dashboard />);
    });
  }

  function getButtonByText(text: string): HTMLButtonElement {
    const match = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (node) => node.textContent === text,
    );
    if (!match) {
      throw new Error(`Expected a button labelled ${text}`);
    }

    return match;
  }

  it("links jobs directly to their application", async () => {
    await renderDashboard();

    expect(container.querySelector('a[href="/applications/app_1"]')?.textContent).toBe(
      "Mailer App",
    );
  });

  it("marks the recent jobs column headers with scope=col", async () => {
    await renderDashboard();

    const headers = [...container.querySelectorAll<HTMLTableCellElement>("thead th")];
    expect(headers).toHaveLength(5);
    for (const header of headers) {
      expect(header.getAttribute("scope")).toBe("col");
    }
  });

  it("toggles aria-expanded on the job error details button", async () => {
    await renderDashboard();

    const toggle = getButtonByText("Show error");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.getAttribute("aria-controls")).toBe("job-error-job_1");

    await act(async () => {
      toggle.click();
    });

    const expandedToggle = getButtonByText("Hide error");
    expect(expandedToggle.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector("#job-error-job_1")).toBeTruthy();
  });

  it("shows a possible-delivery hint for delivery-uncertain jobs with an interrupted handoff", async () => {
    useLoaderData.mockReturnValue({
      admins: [baseAdmin()],
      jobs: [
        {
          ...failedJob,
          errorCategory: "unknown",
          errorCode: "handoff_interrupted",
          lastError: "Process interrupted after SMTP handoff started",
          status: "delivery_uncertain",
        },
      ],
      user: {
        email: "admin@example.com",
        label: "System Admin",
        oidcSubject: "oidc-1",
      },
    });

    await renderDashboard();

    expect(container.textContent).toContain("Delivery uncertain");
    expect(container.textContent).toContain(
      "The SMTP handoff was interrupted, so this message may already have been delivered. Check delivery before you retry.",
    );
    expect(getButtonByText("Retry")).toBeTruthy();
  });

  it("does not show the possible-delivery hint for other error codes", async () => {
    useLoaderData.mockReturnValue({
      admins: [baseAdmin()],
      jobs: [
        failedJob,
        {
          ...failedJob,
          id: "job_2",
          status: "delivery_uncertain",
        },
      ],
      user: {
        email: "admin@example.com",
        label: "System Admin",
        oidcSubject: "oidc-1",
      },
    });

    await renderDashboard();

    expect(container.textContent).toContain("Delivery uncertain");
    expect(container.textContent).not.toContain("The SMTP handoff was interrupted");
  });

  describe("SMTP delivery outcome", () => {
    const recipient = "a.very.long.recipient.address@subdomain.example.com";
    const relayAcceptedAt = "2026-06-05T12:01:00Z";
    const reportedAt = "2026-06-05T14:30:00Z";
    const unconfirmed = "The SMTP server never confirmed that it accepted the message.";

    async function renderJob(job: Record<string, unknown>): Promise<void> {
      useLoaderData.mockReturnValue({
        admins: [baseAdmin()],
        jobs: [{ ...failedJob, ...job }],
        user: {
          email: "admin@example.com",
          label: "System Admin",
          oidcSubject: "oidc-1",
        },
      });
      await renderDashboard();
    }

    function getDeliveryLines(): (null | string)[] {
      return [...container.querySelectorAll("[data-smtp-delivery] p")].map(
        (node) => node.textContent,
      );
    }

    function getDeliveryLineClasses(): string[] {
      return [...container.querySelectorAll("[data-smtp-delivery] p")].map(
        (node) => node.className,
      );
    }

    it("shows relay acceptance without claiming delivery", async () => {
      await renderJob({
        smtpDelivery: { recipient, relayAcceptedAt, status: "relay_accepted" },
        status: "sent",
      });

      expect(getDeliveryLines()).toStrictEqual([
        "Accepted by the SMTP server. This does not confirm delivery to the recipient.",
        `Recipient: ${recipient}`,
        "Accepted at: Jun 5, 2026, 2:01 PM",
      ]);
      expect(getDeliveryLineClasses()).toStrictEqual([
        "smtpDeliveryOutcomeRelayAccepted",
        "fieldHint",
        "fieldHint",
      ]);
      expect(container.querySelector("tbody tr")?.textContent).toContain("Sent");
    });

    it("shows a delay with its report and the relay acceptance", async () => {
      await renderJob({
        smtpDelivery: {
          recipient,
          relayAcceptedAt,
          reportedAt,
          status: "delayed",
          statusCode: "4.4.1",
        },
        status: "sent",
      });

      expect(getDeliveryLines()).toStrictEqual([
        "Delivery delayed. The SMTP server keeps trying to deliver the message.",
        `Recipient: ${recipient}`,
        "Reported: Jun 5, 2026, 4:30 PM",
        "Status code: 4.4.1",
        "Accepted at: Jun 5, 2026, 2:01 PM",
      ]);
      expect(getDeliveryLineClasses()[0]).toBe("smtpDeliveryOutcomeDelayed");
    });

    it("shows a bounce with its report and the relay acceptance", async () => {
      await renderJob({
        smtpDelivery: {
          recipient,
          relayAcceptedAt,
          reportedAt,
          status: "bounced",
          statusCode: "5.1.1",
        },
        status: "sent",
      });

      expect(getDeliveryLines()).toStrictEqual([
        "Not delivered. The SMTP server reported a permanent delivery failure.",
        `Recipient: ${recipient}`,
        "Reported: Jun 5, 2026, 4:30 PM",
        "Status code: 5.1.1",
        "Accepted at: Jun 5, 2026, 2:01 PM",
      ]);
      // The bounce is emphasized as the main outcome; the details stay secondary.
      expect(getDeliveryLineClasses()).toStrictEqual([
        "smtpDeliveryOutcomeBounced",
        "fieldHint",
        "fieldHint",
        "fieldHint",
        "fieldHint",
      ]);
    });

    it("shows a bounce without acceptance next to the unchanged send status and error", async () => {
      await renderJob({
        errorCode: "handoff_interrupted",
        smtpDelivery: { recipient, reportedAt, status: "bounced", statusCode: "5.1.1" },
        status: "delivery_uncertain",
      });

      expect(getDeliveryLines()).toStrictEqual([
        "Not delivered. The SMTP server reported a permanent delivery failure.",
        `Recipient: ${recipient}`,
        "Reported: Jun 5, 2026, 4:30 PM",
        "Status code: 5.1.1",
        unconfirmed,
      ]);
      expect(container.textContent).toContain("Delivery uncertain");
      expect(container.textContent).toContain("The SMTP handoff was interrupted");
      expect(getButtonByText("Show error")).toBeTruthy();
      expect(getButtonByText("Retry")).toBeTruthy();
    });

    it("shows nothing for jobs without a recorded outcome", async () => {
      await renderJob({ status: "sent" });

      expect(container.querySelector("[data-smtp-delivery]")).toBeNull();
      expect(container.textContent).not.toContain(unconfirmed);
    });
  });

  it("renders an error notice as an assertive alert region", async () => {
    useActionData.mockReturnValue({
      formError: "Please fix the highlighted fields.",
      formKey: "create-application-admin",
      intent: "createApplicationAdmin",
      ok: false,
    });

    await renderDashboard(true);

    const alert = Array.from(container.querySelectorAll<HTMLElement>('[role="alert"]')).find(
      (node) => node.textContent?.includes("Please fix the highlighted fields."),
    );
    expect(alert).toBeTruthy();
    expect(alert?.getAttribute("aria-live")).toBe("assertive");
  });

  it("renders a success notice as a polite status region", async () => {
    useActionData.mockReturnValue({
      formKey: "create-application-admin",
      intent: "createApplicationAdmin",
      notice: {
        body: "The application admin was created.",
        title: "Application admin created",
        tone: "success",
      },
      ok: true,
    });

    await renderDashboard(true);

    const status = Array.from(container.querySelectorAll<HTMLElement>('[role="status"]')).find(
      (node) => node.textContent?.includes("Application admin created"),
    );
    expect(status).toBeTruthy();
    expect(status?.getAttribute("aria-live")).toBe("polite");
  });

  it("moves focus into the client-secret box when a token secret is issued", async () => {
    useLoaderData.mockReturnValue({
      admins: [
        baseAdmin([
          {
            clientId: "client_1",
            createdAt: new Date("2026-06-01T00:00:00Z").toISOString(),
            id: "token_1",
            label: "CI Token",
            revokedAt: null,
            scopes: ["manageTokens"],
          },
        ]),
      ],
      jobs: [],
      user: {
        email: "admin@example.com",
        label: "System Admin",
        oidcSubject: "oidc-1",
      },
    });
    useActionData.mockReturnValue({
      formKey: "application-admin-token-form:admin_1",
      intent: "createApplicationAdminToken",
      notice: {
        body: "Copy the client credentials now.",
        clientId: "client_1",
        clientSecret: "s3cr3t-value",
        title: "Admin token created",
        tone: "success",
      },
      ok: true,
    });

    await renderDashboard(true);

    await act(async () => {
      getButtonByText("Manage").click();
    });

    const secretBox = Array.from(container.querySelectorAll<HTMLElement>(".tokenSecret")).find(
      (node) => node.textContent?.includes("client_secret: s3cr3t-value"),
    );
    expect(secretBox).toBeTruthy();
    expect(secretBox?.getAttribute("tabindex")).toBe("-1");
    expect(document.activeElement).toBe(secretBox);
  });
});

describe("dashboard job delete confirmation", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot> | undefined;

  beforeEach(() => {
    root = undefined;
    vi.resetModules();
    useActionData.mockReturnValue(undefined);
    useNavigation.mockReturnValue({ formData: undefined, state: "idle" });
    useRevalidator.mockReturnValue({ revalidate: vi.fn(), state: "idle" });
    vi.mocked(requireSystemAdminUser).mockResolvedValue({
      email: "admin@example.com",
      groups: ["superadmin"],
      label: "System Admin",
      oidcSubject: "oidc-1",
    });
    useLoaderData.mockReturnValue({
      admins: [
        {
          applications: [
            {
              applicationAdminId: "admin_1",
              config: null,
              id: "app_1",
              label: "Mailer App",
              tokens: [],
            },
          ],
          id: "admin_1",
          label: "Admin One",
          tokens: [],
        },
      ],
      jobs: [
        {
          applicationId: "app_1",
          attempts: 0,
          createdAt: new Date("2026-06-05T12:00:00Z").toISOString(),
          errorCategory: null,
          errorCode: null,
          id: "job_1",
          lastError: null,
          status: "pending",
          subject: "Welcome mail",
        },
      ],
      user: {
        email: "admin@example.com",
        label: "System Admin",
        oidcSubject: "oidc-1",
      },
    });
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    root = undefined;
    document.body.innerHTML = "";
    useActionData.mockReset();
    useLoaderData.mockReset();
    useNavigation.mockReset();
    useRevalidator.mockReset();
  });

  function getSubmitTriggerByText(text: string): HTMLButtonElement {
    const match = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[type="submit"]'),
    ).find((node) => node.textContent === text);
    if (!match) {
      throw new Error(`Expected a submit trigger labelled ${text}`);
    }

    return match;
  }

  it("asks for confirmation before submitting a job deletion", async () => {
    const Dashboard = JobsFixture;
    const mountedRoot = createRoot(container);
    root = mountedRoot;
    flushSync(() => {
      mountedRoot.render(<Dashboard />);
    });

    expect(container.querySelector("dialog[open]")).toBeNull();

    const deleteTrigger = getSubmitTriggerByText("Delete");
    let submitted = false;
    deleteTrigger.closest("form")?.addEventListener("submit", () => {
      submitted = true;
    });

    await act(async () => {
      deleteTrigger.click();
    });

    const dialog = container.querySelector<HTMLDialogElement>("dialog[open]");
    expect(dialog).toBeTruthy();
    expect(dialog?.textContent).toContain(
      "Do you really want to delete this job? This action cannot be undone.",
    );
    // Opening the confirmation must not fire the destructive submission yet.
    expect(submitted).toBe(false);
  });
});

describe("dashboard client secret copy button", () => {
  let container: HTMLDivElement;
  let originalClipboard: PropertyDescriptor | undefined;
  let root: ReturnType<typeof createRoot> | undefined;

  beforeEach(() => {
    root = undefined;
    vi.resetModules();
    originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    useNavigation.mockReturnValue({ formData: undefined, state: "idle" });
    useRevalidator.mockReturnValue({ revalidate: vi.fn(), state: "idle" });
    vi.mocked(requireSystemAdminUser).mockResolvedValue({
      email: "admin@example.com",
      groups: ["superadmin"],
      label: "System Admin",
      oidcSubject: "oidc-1",
    });
    useLoaderData.mockReturnValue({
      admins: [
        {
          applications: [
            {
              applicationAdminId: "admin_1",
              config: null,
              id: "app_1",
              label: "Mailer App",
              tokens: [],
            },
          ],
          id: "admin_1",
          label: "Admin One",
          tokens: [
            {
              clientId: "client_1",
              createdAt: new Date("2026-06-01T00:00:00Z").toISOString(),
              id: "token_1",
              label: "CI Token",
              revokedAt: null,
              scopes: ["manageTokens"],
            },
          ],
        },
      ],
      jobs: [],
      user: {
        email: "admin@example.com",
        label: "System Admin",
        oidcSubject: "oidc-1",
      },
    });
    useActionData.mockReturnValue({
      formKey: "application-admin-token-form:admin_1",
      intent: "createApplicationAdminToken",
      notice: {
        body: "Copy the client credentials now.",
        clientId: "client_1",
        clientSecret: "s3cr3t-value",
        title: "Admin token created",
        tone: "success",
      },
      ok: true,
    });
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    root = undefined;
    if (originalClipboard) {
      Object.defineProperty(navigator, "clipboard", originalClipboard);
    } else {
      Reflect.deleteProperty(navigator, "clipboard");
    }
    document.body.innerHTML = "";
    useActionData.mockReset();
    useLoaderData.mockReset();
    useNavigation.mockReset();
    useRevalidator.mockReset();
  });

  function setClipboard(writeText: (value: string) => Promise<void>): void {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
      writable: true,
    });
  }

  async function renderAndOpenTokens(): Promise<void> {
    const Dashboard = OwnersFixture;
    const mountedRoot = createRoot(container);
    root = mountedRoot;
    flushSync(() => {
      mountedRoot.render(<Dashboard />);
    });

    const manageButton = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (node) => node.textContent === "Manage",
    );

    await act(async () => {
      manageButton?.click();
    });
  }

  function getCopyButton(): HTMLButtonElement {
    const match = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (node) => node.textContent === "Copy client secret",
    );
    if (!match) {
      throw new Error("Expected the copy client secret button");
    }

    return match;
  }

  it("copies the client secret and confirms with accessible feedback", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    setClipboard(writeText);

    await renderAndOpenTokens();

    const copyButton = getCopyButton();

    await act(async () => {
      copyButton.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledWith("s3cr3t-value");
    expect(copyButton.textContent).toBe("Copied");

    const feedback = container.querySelector<HTMLElement>(".secretCopyFeedback");
    expect(feedback?.getAttribute("aria-live")).toBe("polite");
    expect(feedback?.textContent).toBe("Client secret copied to the clipboard.");
  });

  it("surfaces an error message when the clipboard write fails", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("denied"));
    setClipboard(writeText);

    await renderAndOpenTokens();

    const copyButton = getCopyButton();

    await act(async () => {
      copyButton.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const feedback = container.querySelector<HTMLElement>(".secretCopyFeedback");
    expect(feedback?.textContent).toBe(
      "Could not copy automatically. Please select and copy the value manually.",
    );
  });
});
