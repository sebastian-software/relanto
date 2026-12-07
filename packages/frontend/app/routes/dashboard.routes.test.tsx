import * as backend from "@relanto/backend";
import assert from "node:assert/strict";
import { act } from "react";
import { createRoot } from "react-dom/client";
import {
  createMemoryRouter,
  Outlet,
  type RouteObject,
  RouterProvider,
  useLoaderData,
} from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { requireSystemAdminUser } from "../lib/server/auth.server";
import { dashboardLayoutMatch, dashboardRootMatch } from "../test/dashboard-fixtures";
import Overview, { loader as overviewLoader } from "./dashboard";
import Applications, { loader as applicationsLoader } from "./dashboard.applications";
import { loadDashboardContext } from "./dashboard.data.server";
import Jobs, { loader as jobsLoader } from "./dashboard.jobs";
import DashboardLayout, { loader as layoutLoader } from "./dashboard.layout";

vi.mock("@relanto/backend", () => ({
  getApplicationSetupStatus: vi.fn(),
  getDashboardLastSent: vi.fn(),
  getDashboardStats: vi.fn(),
  listApiFailures: vi.fn(),
  listApplicationAdmins: vi.fn(),
  listApplications: vi.fn(),
  listApplicationTokensByApplication: vi.fn(),
  listDashboardDrafts: vi.fn(),
  listDashboardJobs: vi.fn(),
}));

vi.mock("../lib/server/auth.server", () => ({ requireSystemAdminUser: vi.fn() }));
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
const reports = { ...portal, id: "app_2", label: "Reports" };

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
    vi.mocked(backend.listApplicationAdmins).mockReturnValue([owner]);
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

    expect(container.querySelector('nav [aria-current="page"]')?.textContent).toBe("Jobs");
    expect(
      container.querySelector('button[aria-label="Deutsch"][aria-current="true"]'),
    ).toBeTruthy();
    expect(container.querySelector('input[name="returnTo"]')?.getAttribute("value")).toBe(
      "/jobs?status=failed#job-job_1",
    );
    expect(container.querySelector('form[action="/logout"]')?.getAttribute("method")).toBe("post");
    expect(container.textContent).toContain(user.label);
    expect(container.textContent).toContain(dashboardRootMatch.loaderData.buildLabel);
  });

  it("keeps status and application filters in both pagination links", async () => {
    vi.mocked(backend.listDashboardJobs).mockReturnValue({ jobs: [], nextBefore: "older|job_2" });

    await render("/jobs?status=failed&applicationId=app_1&before=newer%7Cjob_1", {
      Component: JobsRoute,
      loader: jobsLoader,
      path: "/jobs",
    });

    expect(backend.listDashboardJobs).toHaveBeenCalledWith({
      applicationId: "app_1",
      before: "newer|job_1",
      jobId: undefined,
      status: "failed",
    });
    const links = [...container.querySelectorAll('nav[aria-label="Job pages"] a')];
    expect(links.map((link) => link.getAttribute("href"))).toStrictEqual([
      "/jobs?applicationId=app_1&status=failed",
      "/jobs?applicationId=app_1&before=older%7Cjob_2&status=failed",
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
    expect(container.textContent).toContain("1 ready, 1 in setup");
  });

  it("applies application dropdown filters immediately and restores them on back navigation", async () => {
    await render("/applications", {
      Component: ApplicationsRoute,
      loader: applicationsLoader,
      path: "/applications",
    });

    expect(container.textContent).not.toContain("Apply filters");
    const ownerFilter = container.querySelector<HTMLSelectElement>('select[name="ownerId"]');
    const readinessFilter = container.querySelector<HTMLSelectElement>('select[name="readiness"]');
    assert(ownerFilter);
    assert(readinessFilter);

    await act(async () => {
      ownerFilter.value = owner.id;
      ownerFilter.dispatchEvent(new Event("change", { bubbles: true }));
      await Promise.resolve();
    });
    expect(backend.listApplications).toHaveBeenLastCalledWith(owner.id);

    readinessFilter.focus();
    await act(async () => {
      readinessFilter.value = "ready";
      readinessFilter.dispatchEvent(new Event("change", { bubbles: true }));
      await Promise.resolve();
    });
    expect(router?.state.location.search).toBe("?ownerId=owner_1&readiness=ready");
    expect(container.querySelector("table")?.textContent).toContain("Portal");
    expect(container.querySelector("table")?.textContent).not.toContain("Reports");
    expect(document.activeElement).toBe(readinessFilter);

    await act(async () => {
      await router?.navigate(-1);
    });
    expect(ownerFilter.value).toBe(owner.id);
    expect(readinessFilter.value).toBe("");
    expect(container.querySelector("table")?.textContent).toContain("Reports");

    await act(async () => {
      await router?.navigate(-1);
    });
    let resolveFirstLoad: (() => void) | undefined;
    const firstLoad = new Promise<Awaited<ReturnType<typeof loadDashboardContext>>>((resolve) => {
      resolveFirstLoad = () => {
        resolve({ locale: "en", user });
      };
    });
    vi.mocked(loadDashboardContext).mockReturnValueOnce(firstLoad);
    await act(async () => {
      ownerFilter.value = owner.id;
      ownerFilter.dispatchEvent(new Event("change", { bubbles: true }));
      await Promise.resolve();
    });
    expect(router?.state.navigation.state).toBe("loading");
    expect(ownerFilter.value).toBe(owner.id);

    await act(async () => {
      readinessFilter.value = "ready";
      readinessFilter.dispatchEvent(new Event("change", { bubbles: true }));
      await Promise.resolve();
    });
    expect(router?.state.location.search).toBe("?ownerId=owner_1&readiness=ready");
    resolveFirstLoad?.();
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
    await render("/applications?readiness=incomplete&ownerId=owner_1", {
      Component: ApplicationsRoute,
      loader: applicationsLoader,
      path: "/applications",
    });

    expect(backend.listApplications).toHaveBeenCalledWith(owner.id);
    expect(backend.listDashboardDrafts).toHaveBeenCalledWith(user.oidcSubject);
    const table = container.querySelector("table");
    expect(table?.textContent).toContain("Reports");
    expect(table?.textContent).not.toContain("Portal");
    expect(table?.querySelector('a[href="/applications/setup?applicationId=app_2"]')).toBeTruthy();
    const draftUrl = "/applications/setup?draftId=draft_1";
    expect(container.querySelector(`a[href="${draftUrl}"]`)?.textContent).toBe("Resume setup");
    const discard = container.querySelector(`form[action="${draftUrl}"]`);
    expect(discard?.querySelector('input[name="revision"]')?.getAttribute("value")).toBe("3");
  });
});
