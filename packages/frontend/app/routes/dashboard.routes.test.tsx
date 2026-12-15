/* cspell:ignore dmarc Systemadmin */
/* eslint-disable @typescript-eslint/no-unsafe-type-assertion -- Route-Argumente und Antworten werden in Tests auf die genutzten Felder verengt. */
import * as backend from "@relanto/backend";
import assert from "node:assert/strict";
import { act } from "react";
import { createRoot } from "react-dom/client";
import {
  createMemoryRouter,
  Outlet,
  redirect,
  type RouteObject,
  RouterProvider,
  useLoaderData,
} from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { requireSystemAdminUser } from "../lib/server/auth.server";
import { dashboardLayoutMatch, dashboardRootMatch } from "../test/dashboard-fixtures";
import Overview, { action as dashboardAction, loader as overviewLoader } from "./dashboard";
import {
  default as Application,
  action as applicationAction,
  loader as applicationLoader,
} from "./dashboard.application";
import {
  default as ApplicationGroup,
  action as groupAction,
  loader as groupLoader,
} from "./dashboard.application-group";
import Applications, { loader as applicationsLoader } from "./dashboard.applications";
import { loadDashboardContext } from "./dashboard.data.server";
import Jobs, { action as jobsAction, loader as jobsLoader } from "./dashboard.jobs";
import DashboardLayout, { loader as layoutLoader } from "./dashboard.layout";
import { action as ownersAction } from "./dashboard.owners";

vi.mock("@relanto/backend", () => ({
  getApplicationAdminById: vi.fn(),
  getApplicationSetupStatus: vi.fn(),
  getDashboardApplication: vi.fn(),
  getDashboardIntegrationMode: vi.fn(() => "managed"),
  getDashboardLastSent: vi.fn(),
  getDashboardSenderDnsSettings: vi.fn(),
  getDashboardStats: vi.fn(),
  getSendRateLimitPerMinute: vi.fn(() => 60),
  getSmtpConfigByApplicationId: vi.fn(),
  listApiFailures: vi.fn(),
  listApplicationAdmins: vi.fn(),
  listApplications: vi.fn(),
  listApplicationTokensByApplication: vi.fn(),
  listDashboardDrafts: vi.fn(),
  listDashboardJobs: vi.fn(),
  mailJobStatusSchema: {
    safeParse: (status: string) => ({ success: ["failed", "sent"].includes(status) }),
  },
  retryJob: vi.fn(),
  runDashboardSenderDnsCheck: vi.fn(),
  updateDashboardApplication: vi.fn(),
  updateDashboardSenderDnsSelector: vi.fn(),
}));

vi.mock("../lib/server/auth.server", () => ({ requireSystemAdminUser: vi.fn() }));
vi.mock("../lib/server/bootstrap.server", () => ({ ensureRuntimeStarted: vi.fn() }));
vi.mock("./dashboard.data.server", () => ({ loadDashboardContext: vi.fn() }));
const timestamp = "2026-12-05T12:00:00Z";
const user = { groups: [], label: "System Admin", oidcSubject: "admin_1" };
const owner = { createdAt: timestamp, id: "owner_1", label: "Platform", updatedAt: timestamp };
const portal = {
  applicationAdminId: owner.id,
  createdAt: timestamp,
  id: "app_1",
  label: "Portal",
  updatedAt: timestamp,
};
const reportsOwner = { ...owner, id: "owner_2", label: "Analytics" };
const reports = { ...portal, applicationAdminId: reportsOwner.id, id: "app_2", label: "Reports" };

function OverviewRoute(): React.JSX.Element {
  const loaderData = useLoaderData<typeof overviewLoader>();
  return (
    <Overview
      loaderData={loaderData}
      matches={[
        dashboardRootMatch,
        dashboardLayoutMatch,
        { handle: undefined, id: "routes/dashboard", loaderData, params: {}, pathname: "/" },
      ]}
      params={{}}
    />
  );
}

function ApplicationsRoute(): React.JSX.Element {
  const loaderData = useLoaderData<typeof applicationsLoader>();
  return (
    <Applications
      loaderData={loaderData}
      matches={[
        dashboardRootMatch,
        dashboardLayoutMatch,
        {
          handle: undefined,
          id: "routes/dashboard.applications",
          loaderData,
          params: {},
          pathname: "/applications",
        },
      ]}
      params={{}}
    />
  );
}

function JobsRoute(): React.JSX.Element {
  return <Jobs loaderData={useLoaderData<typeof jobsLoader>()} />;
}

describe("dashboard navigation", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let router: ReturnType<typeof createMemoryRouter> | undefined;

  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.mocked(requireSystemAdminUser).mockResolvedValue(user);
    vi.mocked(loadDashboardContext).mockResolvedValue({ locale: "en", user });
    vi.mocked(backend.listApplications).mockReturnValue([portal, reports]);
    vi.mocked(backend.getApplicationSetupStatus).mockImplementation((id) =>
      id === portal.id ? "ready" : "smtp_unverified",
    );
    vi.mocked(backend.listApplicationAdmins).mockReturnValue([owner, reportsOwner]);
    vi.mocked(backend.listApplicationTokensByApplication).mockReturnValue([]);
    vi.mocked(backend.listDashboardDrafts).mockReturnValue([]);
    vi.mocked(backend.listDashboardJobs).mockReturnValue({ jobs: [] });
    vi.mocked(backend.listApiFailures).mockReturnValue([]);
    vi.mocked(backend.getDashboardStats).mockReturnValue({
      failed: 0,
      partial: false,
      queueDepth: 0,
      sent: 0,
    });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    router?.dispose();
    container.remove();
    vi.unstubAllGlobals();
  });

  async function render(url: string, route: RouteObject) {
    router = createMemoryRouter(
      [
        {
          children: [{ children: [route], Component: DashboardLayout, loader: layoutLoader }],
          Component: Outlet,
          HydrateFallback: () => null,
          id: "root",
          loader: () => dashboardRootMatch.loaderData,
        },
      ],
      { initialEntries: [url] },
    );
    await vi.waitFor(() => {
      expect(router?.state.initialized).toBe(true);
    });
    const provider = <RouterProvider router={router} />;
    // eslint-disable-next-line testing-library/no-unnecessary-act -- React DOM render needs act.
    act(() => {
      root.render(provider);
    });
  }

  it("preserves the current location when switching language from a filtered page", async () => {
    await render("/jobs?status=failed#job-job_1", {
      Component: JobsRoute,
      loader: jobsLoader,
      path: "/jobs",
    });

    expect(container.querySelector('nav [aria-current="page"]')?.textContent).toBe("Delivery jobs");
    expect(
      [...container.querySelectorAll('nav[aria-label="Administration"] a')].map(
        (link) => link.textContent,
      ),
    ).toStrictEqual([
      "Overview",
      "Applications",
      "Delivery jobs",
      "Recipient suppressions",
      "API failures",
    ]);
    const account = container.querySelector("aside section");
    expect(account?.querySelector("h2")?.textContent).toBe("Account");
    expect(
      account?.querySelector('button[aria-label="Deutsch"][aria-current="true"]'),
    ).toBeTruthy();
    expect(container.querySelector('input[name="returnTo"]')?.getAttribute("value")).toBe(
      "/jobs?status=failed#job-job_1",
    );
    expect(container.querySelector('form[action="/logout"]')?.getAttribute("method")).toBe("post");
    expect(container.textContent).toContain(user.label);
    expect(container.textContent).toContain(dashboardRootMatch.loaderData.buildLabel);
  });

  it("shows the application and sending profile filters without expanding a section", async () => {
    await render("/jobs", { Component: JobsRoute, loader: jobsLoader, path: "/jobs" });

    for (const name of ["groupId", "applicationId"]) {
      const filter = container.querySelector(`main input[name="${name}"]`);
      expect(filter).toBeTruthy();
      expect(filter?.closest("details")).toBeNull();
    }
  });

  it("keeps status and application filters in both pagination links", async () => {
    vi.mocked(backend.listDashboardJobs).mockReturnValue({ jobs: [], nextBefore: "older|job_2" });

    await render("/jobs?status=failed&groupId=owner_1&applicationId=app_1&before=newer%7Cjob_1", {
      Component: JobsRoute,
      loader: jobsLoader,
      path: "/jobs",
    });

    expect(backend.listDashboardJobs).toHaveBeenCalledWith({
      applicationId: "app_1",
      before: "newer|job_1",
      groupId: "owner_1",
      jobId: undefined,
      status: "failed",
    });
    const links = [...container.querySelectorAll('nav[aria-label="Job pages"] a')];
    expect(links.map((link) => link.getAttribute("href"))).toStrictEqual([
      "/jobs?applicationId=app_1&groupId=owner_1&status=failed",
      "/jobs?applicationId=app_1&groupId=owner_1&status=failed&before=older%7Cjob_2",
    ]);
  });

  it("shows recovery links only for applications that still need setup", async () => {
    await render("/", { Component: OverviewRoute, loader: overviewLoader, path: "/" });

    const attention = container.querySelector('section[aria-label="Needs attention"]');
    expect(attention?.textContent).toContain("Reports");
    expect(attention?.textContent).toContain("SMTP verification pending");
    expect(attention?.textContent).not.toContain("Portal");
    expect(
      attention?.querySelector('a[href="/applications/setup?applicationId=app_2"]')?.textContent,
    ).toBe("Resume setup");
    expect(attention?.textContent).toContain("Analytics / Reports");
  });

  it("filters groups instantly by profile search and status and restores history", async () => {
    await render("/applications", {
      Component: ApplicationsRoute,
      loader: applicationsLoader,
      path: "/applications",
    });

    const search = container.querySelector<HTMLInputElement>('input[name="q"]');
    const readiness = container.querySelector<HTMLSelectElement>('select[name="readiness"]');
    assert(search);
    assert(readiness);
    expect(container.querySelector("table")?.textContent).toContain("Platform");
    expect(container.querySelector("table")?.textContent).toContain("Analytics");
    expect(container.querySelector('a[href="/applications/group/owner_1"]')).toBeTruthy();
    expect(container.querySelector('a[href="/applications/new"]')).toBeTruthy();

    readiness.focus();
    await act(async () => {
      readiness.value = "ready";
      readiness.dispatchEvent(new Event("change", { bubbles: true }));
      await Promise.resolve();
    });
    expect(router?.state.location.search).toBe("?readiness=ready");
    expect(container.querySelector("table")?.textContent).toContain("Platform");
    expect(container.querySelector("table")?.textContent).not.toContain("Analytics");
    expect(document.activeElement).toBe(readiness);

    await act(async () => {
      await router?.navigate(-1);
    });
    expect(readiness.value).toBe("");
    expect(container.querySelector("table")?.textContent).toContain("Analytics");

    // React verfolgt kontrollierte Eingaben über den nativen Value-Setter.
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
        search,
        "reports",
      );
      search.dispatchEvent(new Event("input", { bubbles: true }));
      await Promise.resolve();
    });
    expect(router?.state.location.search).toBe("?q=reports");
    expect(container.querySelector("table")?.textContent).toContain("Analytics");
    expect(container.querySelector("table")?.textContent).not.toContain("Platform");
  });

  it("filters applications by owner and readiness and keeps the admin's drafts resumable", async () => {
    vi.mocked(backend.listDashboardDrafts).mockReturnValue([
      {
        applicationAdminId: owner.id,
        applicationId: null,
        id: "draft_1",
        revision: 3,
        smtpInput: null,
        updatedAt: timestamp,
      },
    ]);
    await render("/applications?readiness=incomplete&ownerId=owner_2", {
      Component: ApplicationsRoute,
      loader: applicationsLoader,
      path: "/applications",
    });

    expect(backend.listApplications).toHaveBeenCalledWith();
    expect(backend.listDashboardDrafts).toHaveBeenCalledWith(user.oidcSubject);
    const table = container.querySelector("table");
    expect(table?.textContent).toContain("Analytics");
    expect(table?.textContent).not.toContain("Platform");
    expect(
      table?.querySelector(
        'a[href="/applications/group/owner_2?ownerId=owner_2&readiness=incomplete"]',
      ),
    ).toBeTruthy();
    const draftUrl = "/applications/setup?draftId=draft_1";
    expect(container.querySelector(`a[href="${draftUrl}"]`)?.textContent).toBe("Resume setup");
    const discard = container.querySelector(`form[action="${draftUrl}"]`);
    expect(discard?.querySelector('input[name="revision"]')?.getAttribute("value")).toBe("3");
  });
  it("keeps an existing profile without an owner accessible from filtered applications", async () => {
    vi.mocked(backend.listApplications).mockReturnValue([
      portal,
      { ...reports, applicationAdminId: "null", label: "Legacy relayer" },
    ]);

    await render("/applications?q=legacy", {
      Component: ApplicationsRoute,
      loader: applicationsLoader,
      path: "/applications",
    });

    const table = container.querySelector("table");
    expect(table?.querySelector('a[href="/applications/app_2?q=legacy"]')?.textContent).toBe(
      "Legacy relayer",
    );
    expect(table?.textContent).not.toContain("Platform");
    expect(container.querySelector('a[href="/applications/new?q=legacy"]')).toBeTruthy();
  });
});

const smtpConfig = {
  applicationAdminId: owner.id,
  applicationId: portal.id,
  applicationLabel: portal.label,
  connectionTimeoutMs: 10_000,
  createdAt: timestamp,
  defaultFromAddress: "sender@example.com",
  greetingTimeoutMs: 10_000,
  hasPassword: true,
  host: "smtp.example.com",
  id: "cfg_1",
  minTlsVersion: "TLSv1.2" as const,
  name: "Primary",
  port: 587,
  requireTls: true,
  secure: false,
  sendRateLimitPerMinute: 60,
  socketTimeoutMs: 20_000,
  updatedAt: timestamp,
  username: "mailer",
};
const senderDnsSettings: backend.SenderDnsSettings = {
  applicationId: portal.id,
  configId: smtpConfig.id,
  domain: "example.com",
  domainError: null,
  locked: false,
  selector: null,
};
const completedCheck = {
  applicationId: portal.id,
  completedAt: "2026-12-14T10:30:00.000Z",
  configId: smtpConfig.id,
  domain: "example.com",
  records: {
    dkim: { status: "not_configured" as const },
    dmarc: {
      policy: "reject" as const,
      policyFallback: null,
      status: "valid" as const,
      subdomainPolicyInvalid: false,
    },
    spf: { status: "valid" as const },
  },
  selector: null,
  status: "completed" as const,
};

function diagnosticRequest(
  fields: Record<string, string>,
  { method = "POST", url = "http://localhost/applications/app_1" } = {},
): Request {
  const body = new FormData();
  for (const [name, value] of Object.entries(fields)) {
    body.set(name, value);
  }
  return method === "POST" ? new Request(url, { body, method }) : new Request(url, { method });
}

const checkFields = { configId: "cfg_1", intent: "checkSenderDns" };
const selectorFields = { configId: "cfg_1", intent: "updateSenderDnsSelector", selector: "mail" };

function expectNoDiagnosticWork(): void {
  expect(backend.runDashboardSenderDnsCheck).not.toHaveBeenCalled();
  expect(backend.updateDashboardSenderDnsSelector).not.toHaveBeenCalled();
}

describe("sender DNS diagnostic actions", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(requireSystemAdminUser).mockResolvedValue(user);
  });

  async function callApplicationAction(request: Request, applicationId = portal.id) {
    return applicationAction({ context: {}, params: { applicationId }, request } as never);
  }

  describe("authorization", () => {
    it.each([
      ["anonymous", checkFields],
      ["anonymous", selectorFields],
    ])("rejects an %s request before any lookup or write", async (_who, fields) => {
      vi.mocked(requireSystemAdminUser).mockRejectedValue(redirect("/login"));

      const response = await callApplicationAction(diagnosticRequest(fields)).catch(
        (error: unknown) => error,
      );

      expect(response).toBeInstanceOf(Response);
      expect((response as Response).status).toBe(302);
      expect((response as Response).headers.get("Location")).toBe("/login");
      expectNoDiagnosticWork();
    });

    it.each([checkFields, selectorFields])(
      "rejects a signed-in user without system-admin rights for %j",
      async (fields) => {
        // requireSystemAdminUser leitet jeden Nutzer ohne Systemadmin-Sitzung um.
        vi.mocked(requireSystemAdminUser).mockRejectedValue(redirect("/login"));

        await expect(callApplicationAction(diagnosticRequest(fields))).rejects.toMatchObject({
          status: 302,
        });
        expect(requireSystemAdminUser).toHaveBeenCalledTimes(1);
        expectNoDiagnosticWork();
      },
    );

    it.each(["GET", "PUT"])("rejects the %s method without any lookup or write", async (method) => {
      const request =
        method === "GET"
          ? diagnosticRequest(checkFields, { method })
          : new Request("http://localhost/applications/app_1", { method });

      await expect(callApplicationAction(request)).rejects.toMatchObject({ status: 405 });
      expect(requireSystemAdminUser).not.toHaveBeenCalled();
      expectNoDiagnosticWork();
    });
  });

  describe("route scope", () => {
    const otherActions = [
      ["application group", groupAction],
      ["application owners", ownersAction],
      ["delivery jobs", jobsAction],
      ["overview", dashboardAction],
    ] as const;

    it.each(
      otherActions.flatMap(([name, action]) =>
        [checkFields, selectorFields].map((fields) => [name, fields, action] as const),
      ),
    )(
      "the %s route rejects the diagnostic intent %j without any lookup or write",
      async (_name, fields, action) => {
        const response = await action({
          context: {},
          params: { applicationId: portal.id, groupId: owner.id },
          request: diagnosticRequest(fields, {
            url: "http://localhost/applications/group/owner_1",
          }),
        } as never);

        await expect(response.json()).resolves.toMatchObject({
          formError: "This action is not supported.",
          intent: fields.intent,
          ok: false,
        });
        expectNoDiagnosticWork();
      },
    );
  });

  describe("check", () => {
    it("runs one check for the route's application and the submitted config", async () => {
      vi.mocked(backend.runDashboardSenderDnsCheck).mockResolvedValue(completedCheck);

      const response = await callApplicationAction(
        diagnosticRequest({
          ...checkFields,
          applicationId: "app_other",
          domain: "attacker.example",
          selector: "attacker",
        }),
      );

      expect(backend.runDashboardSenderDnsCheck).toHaveBeenCalledTimes(1);
      expect(backend.runDashboardSenderDnsCheck).toHaveBeenCalledWith({
        applicationId: "app_1",
        configId: "cfg_1",
      });
      expect(backend.updateDashboardSenderDnsSelector).not.toHaveBeenCalled();
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        intent: "checkSenderDns",
        result: completedCheck,
      });
    });

    it("accepts the post on the SMTP section URL used by the diagnostic forms", async () => {
      vi.mocked(backend.runDashboardSenderDnsCheck).mockResolvedValue(completedCheck);

      const response = await callApplicationAction(
        diagnosticRequest(checkFields, {
          url: "http://localhost/applications/app_1?section=smtp",
        }),
      );

      expect(backend.runDashboardSenderDnsCheck).toHaveBeenCalledWith({
        applicationId: "app_1",
        configId: "cfg_1",
      });
      await expect(response.json()).resolves.toStrictEqual({
        intent: "checkSenderDns",
        result: completedCheck,
      });
    });

    it("addresses the application from the route and not from the form", async () => {
      vi.mocked(backend.runDashboardSenderDnsCheck).mockResolvedValue({ status: "config_stale" });

      await callApplicationAction(
        diagnosticRequest({ ...checkFields, applicationId: "app_1" }),
        "app_2",
      );

      expect(backend.runDashboardSenderDnsCheck).toHaveBeenCalledWith({
        applicationId: "app_2",
        configId: "cfg_1",
      });
    });

    it("leaves a mismatched config ID to the backend and returns a handled stale state", async () => {
      vi.mocked(backend.runDashboardSenderDnsCheck).mockResolvedValue({ status: "config_stale" });

      const response = await callApplicationAction(
        diagnosticRequest({ ...checkFields, configId: "cfg_replaced" }),
      );

      expect(backend.runDashboardSenderDnsCheck).toHaveBeenCalledWith({
        applicationId: "app_1",
        configId: "cfg_replaced",
      });
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        intent: "checkSenderDns",
        result: { status: "config_stale" },
      });
    });

    it("sends an empty config ID when the field is missing, so the backend cannot match it", async () => {
      vi.mocked(backend.runDashboardSenderDnsCheck).mockResolvedValue({ status: "config_stale" });

      await callApplicationAction(diagnosticRequest({ intent: "checkSenderDns" }));

      expect(backend.runDashboardSenderDnsCheck).toHaveBeenCalledWith({
        applicationId: "app_1",
        configId: "",
      });
    });

    it("returns the setup state with status 200 for a profile without SMTP config", async () => {
      vi.mocked(backend.runDashboardSenderDnsCheck).mockResolvedValue({ status: "config_missing" });

      const response = await callApplicationAction(diagnosticRequest(checkFields));

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        intent: "checkSenderDns",
        result: { status: "config_missing" },
      });
    });

    it("still runs the check for a locked config", async () => {
      vi.mocked(backend.getDashboardSenderDnsSettings).mockReturnValue({
        ...senderDnsSettings,
        locked: true,
      });
      vi.mocked(backend.runDashboardSenderDnsCheck).mockResolvedValue(completedCheck);

      const response = await callApplicationAction(diagnosticRequest(checkFields));

      expect(backend.runDashboardSenderDnsCheck).toHaveBeenCalledTimes(1);
      expect((await response.json()).result.status).toBe("completed");
    });

    it("reports an unexpected backend failure as a handled failure without its message", async () => {
      vi.mocked(backend.runDashboardSenderDnsCheck).mockRejectedValue(
        new Error("secret resolver detail 10.0.0.53"),
      );

      const response = await callApplicationAction(diagnosticRequest(checkFields));

      expect(response.status).toBe(200);
      const text = await response.text();
      expect(JSON.parse(text)).toStrictEqual({
        intent: "checkSenderDns",
        result: { status: "failed" },
      });
      expect(text).not.toContain("secret");
    });
  });

  describe("selector update", () => {
    it("saves the raw selector for the route's application with the admin as actor", async () => {
      vi.mocked(backend.updateDashboardSenderDnsSelector).mockReturnValue({
        selector: "mail",
        status: "saved",
      });

      const response = await callApplicationAction(
        diagnosticRequest({ ...selectorFields, applicationId: "app_other", selector: " Mail " }),
      );

      expect(backend.updateDashboardSenderDnsSelector).toHaveBeenCalledTimes(1);
      expect(backend.updateDashboardSenderDnsSelector).toHaveBeenCalledWith("admin_1", {
        applicationId: "app_1",
        configId: "cfg_1",
        selector: " Mail ",
      });
      expect(backend.runDashboardSenderDnsCheck).not.toHaveBeenCalled();
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        configId: "cfg_1",
        intent: "updateSenderDnsSelector",
        result: { selector: "mail", status: "saved" },
      });
    });

    it("passes an explicitly blank selector so that it clears the setting", async () => {
      vi.mocked(backend.updateDashboardSenderDnsSelector).mockReturnValue({ status: "cleared" });

      const response = await callApplicationAction(
        diagnosticRequest({ ...selectorFields, selector: "" }),
      );

      expect(backend.updateDashboardSenderDnsSelector).toHaveBeenCalledWith("admin_1", {
        applicationId: "app_1",
        configId: "cfg_1",
        selector: "",
      });
      await expect(response.json()).resolves.toMatchObject({ result: { status: "cleared" } });
    });

    it("does not clear the selector when the field is missing", async () => {
      const response = await callApplicationAction(
        diagnosticRequest({ configId: "cfg_1", intent: "updateSenderDnsSelector" }),
      );

      expect(backend.updateDashboardSenderDnsSelector).not.toHaveBeenCalled();
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        configId: "cfg_1",
        intent: "updateSenderDnsSelector",
        result: { status: "failed" },
      });
    });

    it("rejects an edit of a locked config with a handled locked state", async () => {
      vi.mocked(backend.updateDashboardSenderDnsSelector).mockReturnValue({ status: "locked" });

      const response = await callApplicationAction(diagnosticRequest(selectorFields));

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toStrictEqual({
        configId: "cfg_1",
        intent: "updateSenderDnsSelector",
        result: { status: "locked" },
      });
    });

    it("returns the addressed config ID so that a late answer can be told apart", async () => {
      vi.mocked(backend.updateDashboardSenderDnsSelector).mockReturnValue({
        status: "config_stale",
      });

      const response = await callApplicationAction(
        diagnosticRequest({ ...selectorFields, configId: "cfg_replaced" }),
      );

      expect(backend.updateDashboardSenderDnsSelector).toHaveBeenCalledWith("admin_1", {
        applicationId: "app_1",
        configId: "cfg_replaced",
        selector: "mail",
      });
      await expect(response.json()).resolves.toStrictEqual({
        configId: "cfg_replaced",
        intent: "updateSenderDnsSelector",
        result: { status: "config_stale" },
      });
    });

    it("reports a thrown backend error as a handled failure without its message", async () => {
      vi.mocked(backend.updateDashboardSenderDnsSelector).mockImplementation(() => {
        throw new Error("database is locked: /var/lib/relanto.db");
      });

      const response = await callApplicationAction(diagnosticRequest(selectorFields));

      expect(response.status).toBe(200);
      const text = await response.text();
      expect(JSON.parse(text)).toStrictEqual({
        configId: "cfg_1",
        intent: "updateSenderDnsSelector",
        result: { status: "failed" },
      });
      expect(text).not.toContain("relanto.db");
    });
  });

  describe("other intents", () => {
    it("hands every other intent to the shared action with an unread body", async () => {
      vi.mocked(backend.updateDashboardApplication).mockReturnValue({
        ...portal,
        externalReference: null,
      });

      const response = await callApplicationAction(
        diagnosticRequest({
          applicationId: "app_1",
          externalReference: "",
          intent: "renameApplication",
          label: "Portal 2",
        }),
      );

      expect(backend.updateDashboardApplication).toHaveBeenCalledWith("admin_1", {
        applicationId: "app_1",
        externalReference: "",
        label: "Portal 2",
      });
      await expect(response.json()).resolves.toMatchObject({
        intent: "renameApplication",
        ok: true,
      });
      expectNoDiagnosticWork();
    });
  });
});

function ApplicationRoute(): React.JSX.Element {
  return <Application loaderData={useLoaderData<typeof applicationLoader>()} />;
}

function GroupRoute(): React.JSX.Element {
  return <ApplicationGroup loaderData={useLoaderData<typeof groupLoader>()} />;
}

describe("sender DNS panel in the SMTP section", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let router: ReturnType<typeof createMemoryRouter> | undefined;
  let currentSettings: backend.SenderDnsSettings | null;

  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    currentSettings = senderDnsSettings;
    vi.mocked(requireSystemAdminUser).mockResolvedValue(user);
    vi.mocked(loadDashboardContext).mockResolvedValue({ locale: "en", user });
    vi.mocked(backend.getApplicationAdminById).mockReturnValue(owner);
    vi.mocked(backend.getApplicationSetupStatus).mockReturnValue("ready");
    vi.mocked(backend.getDashboardApplication).mockReturnValue({
      ...portal,
      externalReference: null,
    });
    vi.mocked(backend.getDashboardIntegrationMode).mockReturnValue("simple");
    vi.mocked(backend.getDashboardSenderDnsSettings).mockImplementation(() => currentSettings);
    vi.mocked(backend.getSendRateLimitPerMinute).mockReturnValue(60);
    vi.mocked(backend.getSmtpConfigByApplicationId).mockReturnValue(smtpConfig);
    vi.mocked(backend.listApplications).mockReturnValue([portal]);
    vi.mocked(backend.listApplicationTokensByApplication).mockReturnValue([]);
    vi.mocked(backend.runDashboardSenderDnsCheck).mockResolvedValue(completedCheck);
    vi.mocked(backend.updateDashboardSenderDnsSelector).mockImplementation((_actor, input) => {
      currentSettings &&= { ...currentSettings, selector: input.selector };
      return { selector: input.selector, status: "saved" };
    });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    router?.dispose();
    container.remove();
    vi.unstubAllGlobals();
  });

  async function render(url: string): Promise<void> {
    router = createMemoryRouter(
      [
        {
          action: groupAction,
          Component: GroupRoute,
          HydrateFallback: () => null,
          loader: async (args) => groupLoader(args as never),
          path: "/applications/group/:groupId",
        },
        {
          action: async (args) => applicationAction(args as never),
          Component: ApplicationRoute,
          HydrateFallback: () => null,
          loader: async (args) => applicationLoader(args as never),
          path: "/applications/:applicationId",
        },
      ],
      { initialEntries: [url] },
    );
    await vi.waitFor(() => {
      expect(router?.state.initialized).toBe(true);
    });
    const provider = <RouterProvider router={router} />;
    // eslint-disable-next-line testing-library/no-unnecessary-act -- React DOM render needs act.
    act(() => {
      root.render(provider);
    });
  }

  function diagnosticForm(intent: string): HTMLFormElement {
    const form = container
      .querySelector(`input[name="intent"][value="${intent}"]`)
      ?.closest("form");
    assert(form);
    return form;
  }

  function button(label: string): HTMLButtonElement {
    const found = [...container.querySelectorAll("button")].find(
      (candidate) => candidate.textContent === label,
    );
    assert(found);
    return found;
  }

  async function typeSelector(value: string): Promise<void> {
    const input = container.querySelector<HTMLInputElement>('input[name="selector"]');
    assert(input);
    await act(async () => {
      // React verfolgt kontrollierte Eingaben über den nativen Value-Setter.
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await Promise.resolve();
    });
  }

  const pages = [
    ["the sending-profile route", "/applications/app_1?section=smtp"],
    ["the single-profile application group route", "/applications/group/owner_1?section=smtp"],
  ] as const;

  describe.each(pages)("through %s", (_name, url) => {
    it("renders the panel in the SMTP section next to the SMTP form", async () => {
      await render(url);

      expect(container.querySelector('input[name="defaultFromAddress"]')).toBeTruthy();
      expect(container.textContent).toContain("Sender domain DNS check");
      expect(container.querySelector("dl code")?.textContent).toBe("example.com");
      expect(container.textContent).toContain("Not configured");
      // Die Diagnose-Formulare liegen außerhalb des SMTP-Formulars.
      expect(
        diagnosticForm("checkSenderDns").contains(container.querySelector('input[name="host"]')),
      ).toBe(false);
      expect(
        container
          .querySelector('input[name="defaultFromAddress"]')
          ?.closest("form")
          ?.contains(diagnosticForm("checkSenderDns")),
      ).toBe(false);
    });

    it("targets the SMTP section of the sending-profile route from both diagnostic forms", async () => {
      await render(url);

      for (const intent of ["checkSenderDns", "updateSenderDnsSelector"]) {
        const form = diagnosticForm(intent);
        expect(form.getAttribute("action")).toBe("/applications/app_1?section=smtp");
        expect(form.getAttribute("method")).toBe("post");
        expect(form.querySelector<HTMLInputElement>('input[name="configId"]')?.value).toBe("cfg_1");
        expect(form.querySelector('input[name="domain"]')).toBeNull();
        expect(form.querySelector('input[name="applicationId"]')).toBeNull();
        expect(form.querySelector('input[type="password"]')).toBeNull();
      }
    });

    it("submits a check and shows its result", async () => {
      await render(url);

      await act(async () => {
        button("Check DNS records").click();
        await Promise.resolve();
      });
      await vi.waitFor(() => {
        expect(container.textContent).toContain("Checked domain");
      });

      expect(backend.runDashboardSenderDnsCheck).toHaveBeenCalledTimes(1);
      expect(backend.runDashboardSenderDnsCheck).toHaveBeenCalledWith({
        applicationId: "app_1",
        configId: "cfg_1",
      });
      expect(container.querySelector("time")?.textContent).toBe("Dec 14, 2026, 11:30 AM GMT+1");
      expect(container.querySelector('[role="status"]')?.textContent).toBe("DNS check completed.");
      expect(
        [...container.querySelectorAll('ul[aria-label="DNS check results"] > li strong')].map(
          (status) => status.textContent,
        ),
      ).toStrictEqual(["Valid record", "Valid record", "Selector not configured"]);
      expect(`${router?.state.location.pathname}${router?.state.location.search}`).toBe(url);
    });

    it("submits a selector save and shows the saved selector after the reload", async () => {
      await render(url);
      await typeSelector("mail");

      await act(async () => {
        button("Save selector").click();
        await Promise.resolve();
      });
      await vi.waitFor(() => {
        expect(container.querySelector('[role="status"]')?.textContent).toBe(
          "DKIM selector saved. It applies from the next check.",
        );
      });

      expect(backend.updateDashboardSenderDnsSelector).toHaveBeenCalledTimes(1);
      expect(backend.updateDashboardSenderDnsSelector).toHaveBeenCalledWith("admin_1", {
        applicationId: "app_1",
        configId: "cfg_1",
        selector: "mail",
      });
      expect(
        [...container.querySelectorAll("dl code")].map((code) => code.textContent),
      ).toStrictEqual(["example.com", "mail"]);
      expect(`${router?.state.location.pathname}${router?.state.location.search}`).toBe(url);
    });

    it("drops a shown result when the config is replaced and the page reloads", async () => {
      await render(url);
      await act(async () => {
        button("Check DNS records").click();
        await Promise.resolve();
      });
      await vi.waitFor(() => {
        expect(container.textContent).toContain("Checked domain");
      });

      currentSettings = { ...senderDnsSettings, configId: "cfg_2" };
      await act(async () => {
        await router?.revalidate();
      });

      expect(container.querySelector('ul[aria-label="DNS check results"]')).toBeNull();
      expect(
        diagnosticForm("checkSenderDns").querySelector<HTMLInputElement>('input[name="configId"]')
          ?.value,
      ).toBe("cfg_2");
    });

    it("shows the setup state when the profile has no SMTP config", async () => {
      currentSettings = null;
      vi.mocked(backend.getSmtpConfigByApplicationId).mockReturnValue(undefined as never);
      await render(url);

      expect(container.textContent).toContain("Sender domain DNS check");
      expect(container.textContent).toContain(
        "Save an SMTP configuration first. The check uses its default from address.",
      );
      expect(container.querySelector('input[name="intent"][value="checkSenderDns"]')).toBeNull();
    });

    it.each(["overview", "api-tokens"])(
      "does not show the panel in the %s section",
      async (section) => {
        await render(url.replace("section=smtp", `section=${section}`));

        expect(container.textContent).not.toContain("Sender domain DNS check");
        // Außerhalb der SMTP-Sektion lädt kein Loader die DNS-Einstellungen.
        expect(backend.getDashboardSenderDnsSettings).not.toHaveBeenCalled();
      },
    );

    // Ohne JavaScript sendet der Browser das Formular als Navigation an sein `action`-Ziel.
    async function submitWithoutFetcher(fields: Record<string, string>): Promise<void> {
      const formData = new FormData();
      for (const [name, value] of Object.entries(fields)) {
        formData.set(name, value);
      }
      await act(async () => {
        await router?.navigate(diagnosticForm(fields.intent).getAttribute("action") ?? "", {
          formData,
          formMethod: "post",
        });
      });
    }

    it("shows a check result after a full-page submission in the SMTP section", async () => {
      await render(url);

      await submitWithoutFetcher(checkFields);

      expect(`${router?.state.location.pathname}${router?.state.location.search}`).toBe(
        "/applications/app_1?section=smtp",
      );
      expect(backend.runDashboardSenderDnsCheck).toHaveBeenCalledTimes(1);
      expect(container.textContent).toContain("Sender domain DNS check");
      expect(container.textContent).toContain("Checked domain");
      expect(container.querySelector('[role="status"]')?.textContent).toBe("DNS check completed.");
    });

    it("drops a full-page check result that no longer matches the loaded settings", async () => {
      await render(url);
      vi.mocked(backend.runDashboardSenderDnsCheck).mockImplementation(async () => {
        currentSettings = { ...senderDnsSettings, configId: "cfg_2" };
        return Promise.resolve(completedCheck);
      });

      await submitWithoutFetcher(checkFields);

      expect(container.querySelector('ul[aria-label="DNS check results"]')).toBeNull();
      expect(container.querySelector('[role="status"]')?.textContent).toBe(
        "The saved settings have changed since the last check. Run the check again.",
      );
    });

    it("shows a rejected selector next to the field after a full-page submission", async () => {
      vi.mocked(backend.updateDashboardSenderDnsSelector).mockReturnValue({
        reason: "selector_contains_domainkey",
        status: "invalid_selector",
      });
      await render(url);

      await submitWithoutFetcher({ ...selectorFields, selector: "s1._domainkey" });

      const input = container.querySelector<HTMLInputElement>('input[name="selector"]');
      expect(input?.getAttribute("aria-invalid")).toBe("true");
      expect(container.textContent).toContain(
        "Enter only the selector, the part before ._domainkey.",
      );
      expect(container.querySelector('[role="status"]')?.textContent).toBe(
        "The selector was not saved. Correct the value and try again.",
      );
    });
  });
});
