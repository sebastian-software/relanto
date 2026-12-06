import { act } from "react";
import { createRoot } from "react-dom/client";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { dashboardLayoutMatch, dashboardRootMatch } from "../test/dashboard-fixtures";
import Wizard from "./dashboard.wizard";

vi.mock("./dashboard.wizard.server", () => ({}));
vi.mock("../lib/i18n/tag", () => ({ t: (strings: TemplateStringsArray) => strings[0] }));

type WizardProperties = Parameters<typeof Wizard>[0];
type WizardData = WizardProperties["loaderData"];

const timestamp = "2026-12-05T12:00:00Z";
const owner = { createdAt: timestamp, id: "owner_1", label: "Platform", updatedAt: timestamp };
const application = {
  applicationAdminId: owner.id,
  createdAt: timestamp,
  externalReference: "portal",
  id: "app_1",
  label: "Portal",
  updatedAt: timestamp,
};
const issuedToken = {
  applicationId: application.id,
  clientId: "client_1",
  clientSecret: "example-secret",
  createdAt: timestamp,
  id: "token_1",
  kind: "application" as const,
  label: "Portal integration",
  scopes: ["send" as const],
  updatedAt: timestamp,
};
const draft = {
  applicationAdminId: owner.id,
  applicationId: application.id,
  id: "setup_1",
  revision: 3,
  smtpInput: null,
  updatedAt: timestamp,
};

function dataFor(step: WizardData["step"]): WizardData {
  return {
    attempt: null,
    locale: "en",
    owners: [owner],
    recipientEmail: "admin@example.net",
    requestId: "2aa0f923-86f8-41dd-bf72-8c03d4bf37d6",
    setup: { application, draft, smtpConfig: null, step, token: null },
    smtpRateDefault: 60,
    startApplicationId: null,
    step,
    testAccepted: false,
    testConfig: null,
  };
}

describe("setup wizard UI", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let router: ReturnType<typeof createMemoryRouter> | undefined;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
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

  function render(loaderData: WizardData, actionData?: WizardProperties["actionData"]) {
    router = createMemoryRouter(
      [
        {
          element: (
            <Wizard
              actionData={actionData}
              loaderData={loaderData}
              matches={[
                dashboardRootMatch,
                dashboardLayoutMatch,
                {
                  handle: undefined,
                  id: "routes/dashboard.wizard",
                  loaderData,
                  params: {},
                  pathname: "/applications/setup",
                },
              ]}
              params={{}}
            />
          ),
          path: "*",
        },
      ],
      { initialEntries: ["/applications/setup?draftId=setup_1"] },
    );
    const provider = <RouterProvider router={router} />;
    // eslint-disable-next-line testing-library/no-unnecessary-act -- React DOM render needs act.
    act(() => {
      root.render(provider);
    });
  }

  it("keeps starting setup an explicit POST even when resuming an existing application", () => {
    const data = dataFor("owner");
    data.setup.draft = { ...draft, id: "" };
    data.startApplicationId = application.id;

    render(data);

    const form = container.querySelector("form");
    expect(form?.method).toBe("post");
    expect(form?.querySelector('input[name="applicationId"]')?.getAttribute("value")).toBe(
      application.id,
    );
    expect(form?.querySelector('button[value="start"]')?.textContent).toBe("Continue");
  });

  it("preselects the saved owner and binds the form to the draft revision", () => {
    const data = dataFor("owner");
    data.setup.application = null;

    render(data);

    const selected = container.querySelector<HTMLInputElement>('input[name="ownerId"]:checked');
    expect(selected?.value).toBe(owner.id);
    expect(selected?.form?.querySelector('input[name="revision"]')?.getAttribute("value")).toBe(
      "3",
    );
    expect(document.activeElement?.textContent).toBe("Who owns the application?");
    expect(container.querySelector('[aria-current="step"]')?.textContent).toContain("Owners");
  });

  it("shows a saved application when reviewing the application step", () => {
    const data = dataFor("application");
    data.setup.step = "smtp";

    render(data);

    expect(container.querySelector("#setup-step-heading")?.textContent).toBe(
      "What is the application called?",
    );
    expect(container.textContent).toContain(application.externalReference);
    expect(container.querySelector('button[value="application"]')).toBeNull();
    expect(container.querySelector('a[href$="step=smtp"]')?.textContent).toBe("Continue");
  });

  it("focuses a validation error and keeps safe SMTP defaults on retry", () => {
    render(dataFor("smtp"), { error: "Verify the SMTP endpoint." });

    expect(document.activeElement).toBe(container.querySelector('[role="alert"]'));
    expect(container.querySelector<HTMLInputElement>('input[name="password"]')?.value).toBe("");
    expect(container.querySelector<HTMLInputElement>('input[name="requireTls"]')?.checked).toBe(
      true,
    );
    expect(
      container.querySelector<HTMLInputElement>('input[name="sendRateLimitPerMinute"]')?.value,
    ).toBe("60");
  });

  it("defaults token access to send and read status", () => {
    render(dataFor("token"));

    const checked = [...container.querySelectorAll<HTMLInputElement>("fieldset input:checked")];
    expect(checked.map(({ name }) => name).sort()).toStrictEqual(["readStatus", "send"]);
    expect(container.querySelector('button[value="token"]')?.textContent).toBe("Create token");
  });

  it("requires acknowledging the one-time token secret before continuing", () => {
    render(dataFor("test"), { issuedToken });

    expect(container.querySelector('[aria-current="step"]')?.textContent).toContain("Token");
    expect(container.textContent).toContain(issuedToken.clientSecret);
    expect(container.querySelector('a[href$="step=test"]')).toBeNull();

    act(() => {
      container.querySelector<HTMLInputElement>('input[type="checkbox"]')?.click();
    });
    expect(container.querySelector('a[href$="step=test"]')?.textContent).toBe(
      "Continue to test mail",
    );
  });

  it("offers rotation when the token already exists", () => {
    const data = dataFor("token");
    data.setup.step = "test";
    data.setup.token = issuedToken;

    render(data);

    expect(container.textContent).toContain(issuedToken.clientId);
    expect(container.textContent).not.toContain(issuedToken.clientSecret);
    expect(container.querySelector('button[value="rotateToken"]')?.textContent).toBe(
      "Rotate token",
    );
    expect(container.querySelector('a[href$="step=test"]')?.textContent).toBe(
      "Continue to test mail",
    );
  });

  it("disables another test send while the existing test is queued", () => {
    render({
      ...dataFor("test"),
      attempt: { jobId: "job_1", status: "queued" },
      testConfig: { id: "smtp_1", revision: 4 },
    });

    expect(container.querySelector<HTMLButtonElement>('button[value="sendTest"]')?.disabled).toBe(
      true,
    );
    expect(container.querySelector('[role="status"]')?.textContent).toBe("Sending test mail…");
    expect(container.querySelector('a[href="/jobs?jobId=job_1#job-job_1"]')).toBeTruthy();
    expect(container.querySelector('button[value="finish"]')?.textContent).toBe("Skip test mail");
  });

  it("allows finishing without sending when the session lacks a usable recipient", () => {
    render({
      ...dataFor("test"),
      attempt: { jobId: "job_1", status: "expired" },
      recipientEmail: null,
      testAccepted: true,
      testConfig: { id: "smtp_1", revision: 4 },
    });

    expect(container.querySelector<HTMLButtonElement>('button[value="sendTest"]')?.disabled).toBe(
      true,
    );
    expect(container.textContent).toContain("Your session has no usable email address.");
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      "The test job is no longer available.",
    );
    expect(container.querySelector('a[href^="/jobs?"]')).toBeNull();
    expect(container.querySelector('button[value="finish"]')?.textContent).toBe("Finish setup");
  });
});
