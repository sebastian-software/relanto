// @vitest-environment jsdom
/* cspell:ignore dmarc domainkey */
import type { SenderDnsCheck, SenderDnsSettings } from "@relanto/backend";

import assert from "node:assert/strict";
import { act } from "react";
import { createRoot } from "react-dom/client";
import {
  type ActionFunctionArgs,
  createMemoryRouter,
  type LoaderFunctionArgs,
  RouterProvider,
  useLoaderData,
  useParams,
} from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Locale } from "../lib/i18n";

import { SenderDnsPanel } from "./dashboard.sender-dns";

type CompletedCheck = Extract<SenderDnsCheck, { status: "completed" }>;
type Records = CompletedCheck["records"];

const summerCompletion = "2026-07-15T10:30:00.000Z";
const winterCompletion = "2026-12-14T10:30:00.000Z";

const baseSettings: SenderDnsSettings = {
  applicationId: "app_1",
  configId: "cfg_1",
  domain: "example.com",
  domainError: null,
  locked: false,
  selector: null,
};

const validRecords: Records = {
  dkim: { status: "not_configured" },
  dmarc: { policy: "reject", policyFallback: null, status: "valid", subdomainPolicyInvalid: false },
  spf: { status: "valid" },
};

function completedCheck(overrides: Partial<CompletedCheck> = {}): CompletedCheck {
  return {
    applicationId: "app_1",
    completedAt: winterCompletion,
    configId: "cfg_1",
    domain: "example.com",
    records: validRecords,
    selector: null,
    status: "completed",
    ...overrides,
  };
}

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("sender DNS panel", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let router: ReturnType<typeof createMemoryRouter> | undefined;
  let settingsByApplication: Record<string, null | SenderDnsSettings>;
  let locale: Locale;
  const action = vi.fn<(args: ActionFunctionArgs) => Promise<Response>>();

  function Page(): React.JSX.Element {
    const { settings } = useLoaderData<{ settings: null | SenderDnsSettings }>();
    const { applicationId = "" } = useParams();
    // Wie ApplicationSections: Die Anwendungs-ID ist der Schlüssel des Panels.
    return <SenderDnsPanel key={applicationId} locale={locale} settings={settings} />;
  }

  async function render(
    initial: null | SenderDnsSettings = baseSettings,
    renderLocale: Locale = "en",
  ): Promise<void> {
    locale = renderLocale;
    settingsByApplication = { app_1: initial };
    router = createMemoryRouter(
      [
        {
          action: async (args: ActionFunctionArgs) => action(args),
          Component: Page,
          HydrateFallback: () => null,
          loader: ({ params }: LoaderFunctionArgs) => ({
            settings: settingsByApplication[params.applicationId ?? ""] ?? null,
          }),
          path: "/applications/:applicationId",
        },
      ],
      { initialEntries: ["/applications/app_1"] },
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

  async function replaceSettings(applicationId: string, next: null | SenderDnsSettings) {
    settingsByApplication[applicationId] = next;
    await act(async () => {
      await router?.revalidate();
    });
  }

  function jsonResponse(data: unknown): Response {
    return Response.json(data);
  }

  function checkButton(): HTMLButtonElement {
    const button = [...container.querySelectorAll("button")].find(
      (candidate) =>
        candidate.textContent === "Check DNS records" ||
        candidate.textContent === "Checking DNS records…",
    );
    assert(button);
    return button;
  }

  function selectorButton(): HTMLButtonElement {
    const button = [...container.querySelectorAll("button")].find(
      (candidate) =>
        candidate.textContent === "Save selector" || candidate.textContent === "Saving selector…",
    );
    assert(button);
    return button;
  }

  function selectorInput(): HTMLInputElement {
    const input = container.querySelector<HTMLInputElement>('input[name="selector"]');
    assert(input);
    return input;
  }

  function statusRegion(): HTMLElement {
    const region = container.querySelector<HTMLElement>('[role="status"]');
    assert(region);
    return region;
  }

  function records(): string[] {
    return [...container.querySelectorAll('ul[aria-label="DNS check results"] > li')].map(
      (item) => item.textContent,
    );
  }

  function recordItem(label: string): HTMLElement {
    const item = [
      ...container.querySelectorAll<HTMLElement>('ul[aria-label="DNS check results"] > li'),
    ].find((candidate) => candidate.querySelector("h3")?.textContent === label);
    assert(item);
    return item;
  }

  async function submit(button: HTMLButtonElement): Promise<void> {
    await act(async () => {
      button.click();
      await Promise.resolve();
    });
  }

  async function submitCheck(data: unknown): Promise<void> {
    action.mockResolvedValueOnce(jsonResponse({ intent: "checkSenderDns", result: data }));
    await submit(checkButton());
    await vi.waitFor(() => {
      expect(checkButton().textContent).toBe("Check DNS records");
    });
  }

  async function typeSelector(value: string): Promise<void> {
    return act(async () => {
      // React verfolgt kontrollierte Eingaben über den nativen Value-Setter.
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
        selectorInput(),
        value,
      );
      selectorInput().dispatchEvent(new Event("input", { bubbles: true }));
      await Promise.resolve();
    });
  }

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    action.mockReset();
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

  describe("setup and saved values", () => {
    it("asks for an SMTP configuration first when none is saved", async () => {
      await render(null);

      expect(container.textContent).toContain(
        "Save an SMTP configuration first. The check uses its default from address.",
      );
      expect(container.querySelector("form")).toBeNull();
      expect(container.querySelector('input[name="selector"]')).toBeNull();
      expect(container.textContent).not.toContain("Check DNS records");
    });

    it("states the scope of the result and where the queries go", async () => {
      await render();

      expect(container.querySelector("h2")?.textContent).toBe("Sender domain DNS check");
      expect(container.textContent).toContain(
        "The result does not show whether emails are delivered or whether your SMTP provider signs them.",
      );
      expect(container.textContent).toContain(
        "The queried names are sent to the DNS resolver configured for this installation.",
      );
      expect(container.textContent).toContain(
        "A DMARC policy of the parent domain may still apply.",
      );
    });

    it("shows the saved domain and an unset selector", async () => {
      await render();

      expect(container.textContent).toContain("Each check uses these saved values:");
      expect(container.querySelector("dl code")?.textContent).toBe("example.com");
      expect(container.textContent).toContain("Not configured");
      expect(selectorInput().value).toBe("");
    });

    it("shows the saved selector in the form and the saved values", async () => {
      await render({ ...baseSettings, selector: "mail" });

      expect(selectorInput().value).toBe("mail");
      expect([...container.querySelectorAll("dl code")].map((code) => code.textContent)).toContain(
        "mail",
      );
    });

    it("reports an unusable sender address and does not allow a check", async () => {
      await render({
        ...baseSettings,
        domain: null,
        domainError: "ip_literal",
      });

      expect(container.textContent).toContain(
        "The saved default from address uses an IP address instead of a domain.",
      );
      // Der Button bleibt fokussierbar und nennt den Grund über aria-describedby.
      expect(checkButton().disabled).toBe(false);
      expect(checkButton().getAttribute("aria-disabled")).toBe("true");
      const reasonId = checkButton().getAttribute("aria-describedby") ?? "";
      expect(document.getElementById(reasonId)?.textContent).toBe(
        "The saved default from address uses an IP address instead of a domain.",
      );
      await submit(checkButton());
      await act(async () => {
        checkButton().closest("form")?.requestSubmit(checkButton());
        await Promise.resolve();
      });
      expect(action).not.toHaveBeenCalled();
    });

    it("does not describe the check button by a reason while the domain is usable", async () => {
      await render();

      expect(checkButton().getAttribute("aria-disabled")).toBeNull();
      expect(checkButton().hasAttribute("aria-describedby")).toBe(false);
    });

    it("keeps selector editing disabled for a locked config but allows the check", async () => {
      await render({ ...baseSettings, locked: true, selector: "mail" });

      expect(selectorInput().disabled).toBe(true);
      expect(selectorButton().disabled).toBe(true);
      expect(container.textContent).toContain(
        "Unlock the SMTP configuration to change the selector.",
      );
      expect(checkButton().disabled).toBe(false);

      await submitCheck(completedCheck({ selector: "mail" }));
      expect(action).toHaveBeenCalledTimes(1);
    });
  });

  describe("submissions", () => {
    it("posts the check intent and config ID to the SMTP section of the sending-profile route", async () => {
      await render();
      const form = checkButton().closest("form");
      expect(form?.getAttribute("action")).toBe("/applications/app_1?section=smtp");
      expect(selectorButton().closest("form")?.getAttribute("action")).toBe(
        "/applications/app_1?section=smtp",
      );
      expect(form?.getAttribute("method")).toBe("post");

      await submitCheck(completedCheck());

      const [{ request }] = action.mock.calls[0];
      expect(new URL(request.url).pathname).toBe("/applications/app_1");
      expect(request.method).toBe("POST");
      const body = await request.formData();
      expect(Object.fromEntries(body)).toStrictEqual({
        configId: "cfg_1",
        intent: "checkSenderDns",
      });
    });

    it("posts the selector with the intent and config ID, never the domain", async () => {
      await render();
      await typeSelector("  Mail ");
      action.mockResolvedValueOnce(
        jsonResponse({
          configId: "cfg_1",
          intent: "updateSenderDnsSelector",
          result: { selector: "mail", status: "saved" },
        }),
      );
      await submit(selectorButton());

      const [{ request }] = action.mock.calls[0];
      expect(new URL(request.url).pathname).toBe("/applications/app_1");
      expect(Object.fromEntries(await request.formData())).toStrictEqual({
        configId: "cfg_1",
        intent: "updateSenderDnsSelector",
        selector: "  Mail ",
      });
    });

    it("submits an empty selector to clear it and confirms the removal", async () => {
      await render({ ...baseSettings, selector: "mail" });
      await typeSelector("");
      action.mockImplementationOnce(async () => {
        settingsByApplication.app_1 = { ...baseSettings, selector: null };
        return Promise.resolve(
          jsonResponse({
            configId: "cfg_1",
            intent: "updateSenderDnsSelector",
            result: { status: "cleared" },
          }),
        );
      });
      await submit(selectorButton());

      await vi.waitFor(() => {
        expect(statusRegion().textContent).toBe("DKIM selector removed.");
      });
      const [{ request }] = action.mock.calls[0];
      expect((await request.formData()).get("selector")).toBe("");
      expect(container.textContent).toContain("Not configured");
    });

    it("confirms a saved selector once the loader returns it", async () => {
      await render();
      await typeSelector("mail");
      action.mockImplementationOnce(async () => {
        settingsByApplication.app_1 = { ...baseSettings, selector: "mail" };
        return Promise.resolve(
          jsonResponse({
            configId: "cfg_1",
            intent: "updateSenderDnsSelector",
            result: { selector: "mail", status: "saved" },
          }),
        );
      });
      await submit(selectorButton());

      await vi.waitFor(() => {
        expect(statusRegion().textContent).toBe(
          "DKIM selector saved. It applies from the next check.",
        );
      });
      expect(selectorInput().value).toBe("mail");
    });

    it("shows an invalid selector next to the field and keeps the draft", async () => {
      await render();
      await typeSelector("bad selector");
      action.mockResolvedValueOnce(
        jsonResponse({
          configId: "cfg_1",
          intent: "updateSenderDnsSelector",
          result: { reason: "selector_invalid", status: "invalid_selector" },
        }),
      );
      await submit(selectorButton());

      await vi.waitFor(() => {
        expect(selectorInput().getAttribute("aria-invalid")).toBe("true");
      });
      const message =
        "The selector may contain only letters, digits, hyphens, underscores and dots between its parts.";
      const errorId = selectorInput().getAttribute("aria-describedby")?.split(" ").at(-1) ?? "";
      expect(document.getElementById(errorId)?.textContent).toBe(message);
      expect(selectorInput().value).toBe("bad selector");
      expect(statusRegion().textContent).toBe(
        "The selector was not saved. Correct the value and try again.",
      );
    });

    it.each([
      ["the sender domain changes", { domain: "example.org" }],
      ["the config is replaced", { configId: "cfg_2" }],
    ])("hides a selector field error once %s", async (_change, update) => {
      await render();
      await typeSelector("s1._domainkey");
      action.mockResolvedValueOnce(
        jsonResponse({
          configId: "cfg_1",
          intent: "updateSenderDnsSelector",
          result: { reason: "selector_contains_domainkey", status: "invalid_selector" },
        }),
      );
      await submit(selectorButton());
      await vi.waitFor(() => {
        expect(selectorInput().getAttribute("aria-invalid")).toBe("true");
      });
      expect(container.textContent).toContain(
        "Enter only the selector, the part before ._domainkey.",
      );

      await replaceSettings("app_1", { ...baseSettings, ...update });

      expect(selectorInput().hasAttribute("aria-invalid")).toBe(false);
      expect(container.textContent).not.toContain("Enter only the selector");
    });

    it.each([
      ["locked", "The SMTP configuration is locked. The selector was not saved."],
      [
        "config_stale",
        "The SMTP configuration has been replaced. Review the saved values and save the selector again.",
      ],
      ["config_missing", "The SMTP configuration no longer exists. The selector was not saved."],
      ["failed", "The selector could not be saved. Please try again."],
    ])("announces a rejected selector update (%s)", async (status, message) => {
      await render();
      await typeSelector("mail");
      action.mockResolvedValueOnce(
        jsonResponse({
          configId: "cfg_1",
          intent: "updateSenderDnsSelector",
          result: { status },
        }),
      );
      await submit(selectorButton());

      await vi.waitFor(() => {
        expect(statusRegion().textContent).toBe(message);
      });
    });
  });

  describe("record states", () => {
    it("shows one text status per record for mixed outcomes and keeps results next to a timeout", async () => {
      await render({ ...baseSettings, selector: "mail" });
      await submitCheck(
        completedCheck({
          records: {
            dkim: { reason: "timeout", status: "dns_error" },
            dmarc: { status: "missing" },
            spf: { status: "valid" },
          },
          selector: "mail",
        }),
      );

      expect(records()).toHaveLength(3);
      const spf = recordItem("SPF");
      expect(spf.querySelector("strong")?.textContent).toBe("Valid record");
      expect(spf.textContent).toContain("example.com");
      expect(spf.textContent).toContain("The published SPF record is syntactically valid.");
      const dmarc = recordItem("DMARC");
      expect(dmarc.querySelector("strong")?.textContent).toBe("No record found");
      expect(dmarc.querySelector("code")?.textContent).toBe("_dmarc.example.com");
      expect(dmarc.textContent).toContain("A policy of the parent domain may still apply.");
      const dkim = recordItem("DKIM");
      expect(dkim.querySelector("strong")?.textContent).toBe("DNS error");
      expect(dkim.querySelector("code")?.textContent).toBe("mail._domainkey.example.com");
      expect(dkim.textContent).toContain("The DNS query timed out.");
      expect(dkim.textContent).toContain("This does not say whether the record exists.");
      expect(dkim.textContent).toContain("Run the check again in a few minutes.");
    });

    it("announces a retryable DNS failure in the status region", async () => {
      await render({ ...baseSettings, selector: "mail" });
      await submitCheck(
        completedCheck({
          records: {
            dkim: { status: "valid" },
            dmarc: {
              policy: "none",
              policyFallback: null,
              status: "valid",
              subdomainPolicyInvalid: false,
            },
            spf: { reason: "server_failure", status: "dns_error" },
          },
          selector: "mail",
        }),
      );

      expect(statusRegion().textContent).toBe(
        "DNS check completed. At least one lookup failed. Run the check again in a few minutes.",
      );
      expect(recordItem("SPF").querySelector("strong")?.textContent).toBe("DNS error");
      expect(recordItem("SPF").textContent).toContain("The DNS server reported a failure.");
      expect(recordItem("DKIM").querySelector("strong")?.textContent).toBe("Valid record");
    });

    it("shows invalid records with their reason", async () => {
      await render({ ...baseSettings, selector: "mail" });
      await submitCheck(
        completedCheck({
          records: {
            dkim: { reason: "key_too_short", status: "invalid" },
            dmarc: { reason: "multiple_records", status: "invalid" },
            spf: { reason: "unknown_mechanism", status: "invalid" },
          },
          selector: "mail",
        }),
      );

      for (const label of ["SPF", "DMARC", "DKIM"]) {
        expect(recordItem(label).querySelector("strong")?.textContent).toBe("Invalid record");
      }
      expect(recordItem("SPF").textContent).toContain(
        "The SPF record contains an unknown mechanism.",
      );
      expect(recordItem("DMARC").textContent).toContain(
        "More than one DMARC record is published. Only one is allowed.",
      );
      expect(recordItem("DKIM").textContent).toContain("The RSA key is shorter than 1024 bits.");
      expect(statusRegion().textContent).toBe("DNS check completed.");
    });

    it("shows a distinct state for an unset selector without a DKIM name", async () => {
      await render();
      await submitCheck(completedCheck());

      const dkim = recordItem("DKIM");
      expect(dkim.querySelector("strong")?.textContent).toBe("Selector not configured");
      expect(dkim.querySelector("code")).toBeNull();
      expect(dkim.textContent).toContain("The DKIM lookup was skipped.");
      expect(recordItem("SPF").querySelector("strong")?.textContent).toBe("Valid record");
      expect(recordItem("DMARC").querySelector("strong")?.textContent).toBe("Valid record");
      expect(recordItem("DMARC").textContent).toContain("p=reject");
    });

    it("surfaces the DMARC policy fallback", async () => {
      await render();
      await submitCheck(
        completedCheck({
          records: {
            ...validRecords,
            dmarc: {
              policy: "none",
              policyFallback: "policy_missing",
              status: "valid",
              subdomainPolicyInvalid: false,
            },
          },
        }),
      );

      const dmarc = recordItem("DMARC");
      expect(dmarc.querySelector("strong")?.textContent).toBe("Valid with fallback policy");
      expect(dmarc.textContent).toContain("The DMARC record contains no policy (p).");
      expect(dmarc.textContent).toContain("the policy p=none takes effect instead");
      expect(dmarc.textContent).not.toContain("subdomain policy");
    });

    it("adds a note for an invalid subdomain policy and keeps the reported policy", async () => {
      await render();
      await submitCheck(
        completedCheck({
          records: {
            ...validRecords,
            dmarc: {
              policy: "quarantine",
              policyFallback: null,
              status: "valid",
              subdomainPolicyInvalid: true,
            },
          },
        }),
      );

      const dmarc = recordItem("DMARC");
      expect(dmarc.querySelector("strong")?.textContent).toBe("Valid record");
      expect(dmarc.textContent).toContain("Published policy for this domain: p=quarantine.");
      expect(dmarc.textContent).toContain(
        "The subdomain policy (sp or np) has an invalid value. Receivers ignore it and apply their defaults for subdomains.",
      );
    });

    it("keeps the subdomain note next to a fallback policy", async () => {
      await render();
      await submitCheck(
        completedCheck({
          records: {
            ...validRecords,
            dmarc: {
              policy: "none",
              policyFallback: "policy_invalid",
              status: "valid",
              subdomainPolicyInvalid: true,
            },
          },
        }),
      );

      const dmarc = recordItem("DMARC");
      expect(dmarc.querySelector("strong")?.textContent).toBe("Valid with fallback policy");
      expect(dmarc.textContent).toContain("The DMARC policy (p) has an invalid value.");
      expect(dmarc.textContent).toContain("The subdomain policy (sp or np) has an invalid value.");
    });

    it("explains an SPF record with too many DNS lookups", async () => {
      await render();
      await submitCheck(
        completedCheck({
          records: { ...validRecords, spf: { reason: "too_many_lookups", status: "invalid" } },
        }),
      );

      const spf = recordItem("SPF");
      expect(spf.querySelector("strong")?.textContent).toBe("Invalid record");
      expect(spf.textContent).toContain(
        "The SPF record contains more than 10 terms that need DNS lookups.",
      );
    });

    it("explains a selector that includes the _domainkey label", async () => {
      await render();
      await submitCheck(
        completedCheck({
          records: {
            ...validRecords,
            dkim: { reason: "selector_contains_domainkey", status: "configuration_error" },
          },
        }),
      );

      const dkim = recordItem("DKIM");
      expect(dkim.querySelector("strong")?.textContent).toBe("Configuration error");
      expect(dkim.textContent).toContain("Enter only the selector, the part before ._domainkey.");
    });

    it("does not show raw DNS data or resolver errors", async () => {
      await render({ ...baseSettings, selector: "mail" });
      await submitCheck(
        completedCheck({
          records: {
            dkim: { reason: "resolver_unavailable", status: "dns_error" },
            dmarc: { reason: "refused", status: "dns_error" },
            spf: { reason: "malformed_reply", status: "dns_error" },
          },
          selector: "mail",
        }),
      );

      expect(recordItem("SPF").textContent).toContain(
        "The DNS resolver returned an unreadable reply.",
      );
      expect(recordItem("DMARC").textContent).toContain("The DNS resolver refused the query.");
      expect(recordItem("DKIM").textContent).toContain("The DNS resolver could not be reached.");
      expect(
        records().every((text) => text.includes("Run the check again in a few minutes.")),
      ).toBe(true);
    });

    it.each([
      ["config_missing", "The SMTP configuration no longer exists. No DNS lookup was started."],
      [
        "config_stale",
        "The SMTP configuration has been replaced. Review the saved values and run the check again.",
      ],
      ["failed", "The DNS check could not be completed. Please try again."],
    ])("announces a check that did not start (%s) without results", async (status, message) => {
      await render();
      await submitCheck({ status });

      expect(statusRegion().textContent).toBe(message);
      expect(container.querySelector('ul[aria-label="DNS check results"]')).toBeNull();
    });

    it("announces a configuration error from the server", async () => {
      await render();
      await submitCheck({
        applicationId: "app_1",
        configId: "cfg_1",
        reason: "address_invalid",
        status: "configuration_error",
      });

      expect(statusRegion().textContent).toBe(
        "No DNS lookup was started because the saved default from address cannot be used.",
      );
      expect(container.querySelector('ul[aria-label="DNS check results"]')).toBeNull();
    });
  });

  describe("checked domain and completion time", () => {
    it("shows the checked domain and the Berlin time with its summer offset", async () => {
      await render();
      await submitCheck(completedCheck({ completedAt: summerCompletion }));

      const facts = [...container.querySelectorAll("dl")].at(-1);
      expect(facts?.textContent).toContain("Checked domain");
      expect(facts?.querySelector("code")?.textContent).toBe("example.com");
      const time = facts?.querySelector("time");
      expect(time?.getAttribute("datetime")).toBe(summerCompletion);
      expect(time?.textContent).toBe("Jul 15, 2026, 12:30 PM GMT+2");
    });

    it("shows the Berlin time with its winter offset", async () => {
      await render();
      await submitCheck(completedCheck({ completedAt: winterCompletion }));

      const time = container.querySelector("time");
      expect(time?.getAttribute("datetime")).toBe(winterCompletion);
      expect(time?.textContent).toBe("Dec 14, 2026, 11:30 AM GMT+1");
    });

    it("localizes the time and its zone label for German", async () => {
      await render(baseSettings, "de");
      await submitCheck(completedCheck({ completedAt: summerCompletion }));
      expect(container.querySelector("time")?.textContent).toBe("15.07.2026, 12:30 MESZ");
    });

    it("uses the winter zone label for German", async () => {
      await render(baseSettings, "de");
      await submitCheck(completedCheck({ completedAt: winterCompletion }));
      expect(container.querySelector("time")?.textContent).toBe("14.12.2026, 11:30 MEZ");
    });

    it("shows the domain of the check, not only the current settings", async () => {
      await render({ ...baseSettings, domain: "mail.example.org" });
      await submitCheck(completedCheck({ domain: "mail.example.org" }));

      expect(
        container.querySelector("time")?.closest("dl")?.querySelector("code")?.textContent,
      ).toBe("mail.example.org");
      expect(recordItem("DMARC").querySelector("code")?.textContent).toBe(
        "_dmarc.mail.example.org",
      );
    });
  });

  describe("pending and repeat checks", () => {
    it("blocks repeat submission while pending and announces the progress", async () => {
      await render();
      const pending = deferred<Response>();
      action.mockReturnValueOnce(pending.promise);

      await submit(checkButton());
      await vi.waitFor(() => {
        expect(checkButton().textContent).toBe("Checking DNS records…");
      });
      // Nur die Ergebnisse tragen aria-busy. Der Button meldet den Zustand über Label und aria-disabled.
      expect(checkButton().hasAttribute("aria-busy")).toBe(false);
      expect(checkButton().getAttribute("aria-disabled")).toBe("true");
      expect(statusRegion().textContent).toBe("Checking DNS records…");

      await submit(checkButton());
      await submit(checkButton());
      expect(action).toHaveBeenCalledTimes(1);

      await act(async () => {
        pending.resolve(jsonResponse({ intent: "checkSenderDns", result: completedCheck() }));
        await pending.promise;
      });
      await vi.waitFor(() => {
        expect(checkButton().textContent).toBe("Check DNS records");
      });
      expect(checkButton().hasAttribute("aria-busy")).toBe(false);
      expect(checkButton().getAttribute("aria-disabled")).toBeNull();
      expect(statusRegion().textContent).toBe("DNS check completed.");
    });

    it("blocks repeat submission of the selector while pending", async () => {
      await render();
      await typeSelector("mail");
      const pending = deferred<Response>();
      action.mockReturnValueOnce(pending.promise);

      await submit(selectorButton());
      await vi.waitFor(() => {
        expect(selectorButton().textContent).toBe("Saving selector…");
      });
      expect(selectorInput().readOnly).toBe(true);
      expect(statusRegion().textContent).toBe("Saving selector…");
      await submit(selectorButton());
      expect(action).toHaveBeenCalledTimes(1);

      await act(async () => {
        pending.resolve(
          jsonResponse({
            configId: "cfg_1",
            intent: "updateSenderDnsSelector",
            result: { status: "failed" },
          }),
        );
        await pending.promise;
      });
      await vi.waitFor(() => {
        expect(selectorButton().textContent).toBe("Save selector");
      });
    });

    it("marks the previous results busy while a recheck is running", async () => {
      await render();
      await submitCheck(completedCheck());
      const pending = deferred<Response>();
      action.mockReturnValueOnce(pending.promise);

      await submit(checkButton());
      await vi.waitFor(() => {
        expect(container.querySelector("[aria-busy='true'] ul")).toBeTruthy();
      });

      await act(async () => {
        pending.resolve(jsonResponse({ intent: "checkSenderDns", result: completedCheck() }));
        await pending.promise;
      });
    });

    it("rechecks with a new lookup and replaces the earlier result", async () => {
      await render();
      await submitCheck(
        completedCheck({
          completedAt: "2026-12-14T10:30:00.000Z",
          records: { ...validRecords, spf: { status: "missing" } },
        }),
      );
      expect(recordItem("SPF").querySelector("strong")?.textContent).toBe("No record found");
      expect(container.querySelector("time")?.textContent).toBe("Dec 14, 2026, 11:30 AM GMT+1");

      await submitCheck(
        completedCheck({
          completedAt: "2026-12-14T10:45:00.000Z",
          records: { ...validRecords, spf: { status: "valid" } },
        }),
      );

      expect(action).toHaveBeenCalledTimes(2);
      expect(recordItem("SPF").querySelector("strong")?.textContent).toBe("Valid record");
      expect(container.querySelector("time")?.textContent).toBe("Dec 14, 2026, 11:45 AM GMT+1");
      expect(container.querySelectorAll("time")).toHaveLength(1);
    });
  });

  describe("keyboard use", () => {
    function formOf(element: Element): HTMLFormElement {
      const form = element.closest("form");
      assert(form);
      return form;
    }

    async function requestSubmit(form: HTMLFormElement, submitter?: HTMLButtonElement) {
      await act(async () => {
        form.requestSubmit(submitter);
        await Promise.resolve();
      });
    }

    it("keeps focus on the check button while pending and after completion", async () => {
      await render();
      const pending = deferred<Response>();
      action.mockReturnValueOnce(pending.promise);
      const button = checkButton();
      act(() => {
        button.focus();
      });
      expect(document.activeElement).toBe(button);

      await requestSubmit(formOf(button), button);
      await vi.waitFor(() => {
        expect(checkButton().textContent).toBe("Checking DNS records…");
      });
      expect(checkButton()).toBe(button);
      expect(document.activeElement).toBe(button);

      await act(async () => {
        pending.resolve(jsonResponse({ intent: "checkSenderDns", result: completedCheck() }));
        await pending.promise;
      });
      await vi.waitFor(() => {
        expect(checkButton().textContent).toBe("Check DNS records");
      });
      expect(document.activeElement).toBe(button);
      expect(action).toHaveBeenCalledTimes(1);
    });

    it("sends one selector request for an implicit submission and ignores a repeat while pending", async () => {
      await render();
      await typeSelector("mail");
      const pending = deferred<Response>();
      action.mockReturnValueOnce(pending.promise);
      const input = selectorInput();
      act(() => {
        input.focus();
      });
      const form = formOf(input);

      // Enter im Textfeld löst ein Absenden ohne Submitter aus.
      await requestSubmit(form);
      await vi.waitFor(() => {
        expect(selectorButton().textContent).toBe("Saving selector…");
      });
      await requestSubmit(form);
      await requestSubmit(form, selectorButton());
      expect(action).toHaveBeenCalledTimes(1);
      expect(document.activeElement).toBe(input);

      await act(async () => {
        pending.resolve(
          jsonResponse({
            configId: "cfg_1",
            intent: "updateSenderDnsSelector",
            result: { status: "failed" },
          }),
        );
        await pending.promise;
      });
      await vi.waitFor(() => {
        expect(selectorButton().textContent).toBe("Save selector");
      });
      expect(action).toHaveBeenCalledTimes(1);
      expect(document.activeElement).toBe(input);
    });

    it("ignores a second check submission while the first is pending", async () => {
      await render();
      const pending = deferred<Response>();
      action.mockReturnValueOnce(pending.promise);
      const form = formOf(checkButton());

      await requestSubmit(form, checkButton());
      await vi.waitFor(() => {
        expect(checkButton().textContent).toBe("Checking DNS records…");
      });
      await requestSubmit(form, checkButton());
      expect(action).toHaveBeenCalledTimes(1);

      await act(async () => {
        pending.resolve(jsonResponse({ intent: "checkSenderDns", result: completedCheck() }));
        await pending.promise;
      });
      await vi.waitFor(() => {
        expect(checkButton().textContent).toBe("Check DNS records");
      });
    });
  });

  describe("stale results", () => {
    async function withResult(settings: SenderDnsSettings = baseSettings): Promise<void> {
      await render(settings);
      await submitCheck(completedCheck({ selector: settings.selector }));
      expect(records()).toHaveLength(3);
    }

    const staleMessage =
      "The saved settings have changed since the last check. Run the check again.";

    it("removes the result when the saved selector changes", async () => {
      await withResult();
      await replaceSettings("app_1", { ...baseSettings, selector: "mail" });

      expect(container.querySelector('ul[aria-label="DNS check results"]')).toBeNull();
      expect(container.querySelector("time")).toBeNull();
      expect(statusRegion().textContent).toBe(staleMessage);
    });

    it("removes the result when the selector is cleared", async () => {
      await withResult({ ...baseSettings, selector: "mail" });
      await replaceSettings("app_1", { ...baseSettings, selector: null });

      expect(container.querySelector('ul[aria-label="DNS check results"]')).toBeNull();
      expect(statusRegion().textContent).toBe(staleMessage);
    });

    it("removes the result when the config is replaced", async () => {
      await withResult();
      await replaceSettings("app_1", { ...baseSettings, configId: "cfg_2" });

      expect(container.querySelector('ul[aria-label="DNS check results"]')).toBeNull();
      expect(statusRegion().textContent).toBe(staleMessage);
    });

    it("removes the result when the sender domain changes", async () => {
      await withResult();
      await replaceSettings("app_1", { ...baseSettings, domain: "example.org" });

      expect(container.querySelector('ul[aria-label="DNS check results"]')).toBeNull();
      expect(statusRegion().textContent).toBe(staleMessage);
    });

    it("keeps the result when unrelated loader data refreshes", async () => {
      await withResult();
      await replaceSettings("app_1", { ...baseSettings });

      expect(records()).toHaveLength(3);
      expect(statusRegion().textContent).toBe("DNS check completed.");
    });

    it("keeps the result when the lock state changes for the same config", async () => {
      await withResult();
      await replaceSettings("app_1", { ...baseSettings, locked: true });

      expect(records()).toHaveLength(3);
    });

    it("removes the result when the profile loses its config", async () => {
      await withResult();
      await replaceSettings("app_1", null);

      expect(container.querySelector('ul[aria-label="DNS check results"]')).toBeNull();
      expect(container.textContent).toContain("Save an SMTP configuration first.");
    });

    it("does not carry a result over to another sending profile", async () => {
      await withResult();
      settingsByApplication.app_2 = {
        ...baseSettings,
        applicationId: "app_2",
        configId: "cfg_2",
      };
      await act(async () => {
        await router?.navigate("/applications/app_2");
      });

      expect(container.querySelector("form")?.getAttribute("action")).toBe(
        "/applications/app_2?section=smtp",
      );
      expect(container.querySelector('ul[aria-label="DNS check results"]')).toBeNull();
      expect(statusRegion().textContent).toBe("");
    });

    it("discards a late response after the config was replaced", async () => {
      await render();
      const pending = deferred<Response>();
      action.mockReturnValueOnce(pending.promise);
      await submit(checkButton());
      await vi.waitFor(() => {
        expect(checkButton().textContent).toBe("Checking DNS records…");
      });

      // Die Konfiguration wird ersetzt, während die Prüfung noch läuft.
      await replaceSettings("app_1", { ...baseSettings, configId: "cfg_2" });
      expect(
        checkButton().closest("form")?.querySelector<HTMLInputElement>('input[name="configId"]')
          ?.value,
      ).toBe("cfg_2");

      await act(async () => {
        pending.resolve(
          jsonResponse({
            intent: "checkSenderDns",
            result: completedCheck({ configId: "cfg_1" }),
          }),
        );
        await pending.promise;
      });
      await vi.waitFor(() => {
        expect(checkButton().textContent).toBe("Check DNS records");
      });

      expect(container.querySelector('ul[aria-label="DNS check results"]')).toBeNull();
      expect(container.querySelector("time")).toBeNull();
      expect(container.textContent).not.toContain("Valid record");
      expect(statusRegion().textContent).toBe(staleMessage);
    });

    it("discards a late response after the selector changed", async () => {
      await render();
      const pending = deferred<Response>();
      action.mockReturnValueOnce(pending.promise);
      await submit(checkButton());
      await replaceSettings("app_1", { ...baseSettings, selector: "mail" });

      await act(async () => {
        pending.resolve(jsonResponse({ intent: "checkSenderDns", result: completedCheck() }));
        await pending.promise;
      });
      await vi.waitFor(() => {
        expect(checkButton().textContent).toBe("Check DNS records");
      });

      expect(container.querySelector('ul[aria-label="DNS check results"]')).toBeNull();
    });

    it("shows a result again after a fresh check for the replaced config", async () => {
      await withResult();
      await replaceSettings("app_1", { ...baseSettings, configId: "cfg_2" });
      await submitCheck(completedCheck({ configId: "cfg_2" }));

      expect(records()).toHaveLength(3);
      expect(statusRegion().textContent).toBe("DNS check completed.");
    });
  });

  describe("status region", () => {
    it("is a polite live region that is present before any announcement", async () => {
      await render();

      const region = statusRegion();
      expect(region.getAttribute("aria-live")).toBe("polite");
      expect(region.textContent).toBe("");
      expect(container.querySelectorAll('[role="status"]')).toHaveLength(1);
    });

    it("names the panel through its heading", async () => {
      await render();

      const section = container.querySelector("section");
      const heading = container.querySelector("h2");
      expect(section?.getAttribute("aria-labelledby")).toBe(heading?.id);
    });

    it("announces the selector outcome after a check ran earlier", async () => {
      await render();
      await submitCheck(completedCheck());
      expect(statusRegion().textContent).toBe("DNS check completed.");

      await typeSelector("mail");
      action.mockImplementationOnce(async () => {
        settingsByApplication.app_1 = { ...baseSettings, selector: "mail" };
        return Promise.resolve(
          jsonResponse({
            configId: "cfg_1",
            intent: "updateSenderDnsSelector",
            result: { selector: "mail", status: "saved" },
          }),
        );
      });
      await submit(selectorButton());

      await vi.waitFor(() => {
        expect(statusRegion().textContent).toBe(
          "DKIM selector saved. It applies from the next check.",
        );
      });
      expect(container.querySelector('ul[aria-label="DNS check results"]')).toBeNull();
    });

    it("announces a check that finishes after a later selector submission", async () => {
      await render();
      const pendingCheck = deferred<Response>();
      const pendingSelector = deferred<Response>();
      action.mockReturnValueOnce(pendingCheck.promise);
      action.mockReturnValueOnce(pendingSelector.promise);

      await submit(checkButton());
      await vi.waitFor(() => {
        expect(statusRegion().textContent).toBe("Checking DNS records…");
      });
      await typeSelector("mail");
      await submit(selectorButton());
      await vi.waitFor(() => {
        expect(statusRegion().textContent).toBe("Saving selector…");
      });

      await act(async () => {
        pendingSelector.resolve(
          jsonResponse({
            configId: "cfg_1",
            intent: "updateSenderDnsSelector",
            result: { status: "failed" },
          }),
        );
        await pendingSelector.promise;
      });
      await vi.waitFor(() => {
        expect(statusRegion().textContent).toBe(
          "The selector could not be saved. Please try again.",
        );
      });

      await act(async () => {
        pendingCheck.resolve(jsonResponse({ intent: "checkSenderDns", result: completedCheck() }));
        await pendingCheck.promise;
      });
      await vi.waitFor(() => {
        expect(statusRegion().textContent).toBe("DNS check completed.");
      });
    });

    it("lets each form hint reach the input through aria-describedby", async () => {
      await render();

      const ids = selectorInput().getAttribute("aria-describedby")?.split(" ") ?? [];
      expect(ids).toHaveLength(1);
      expect(document.getElementById(ids[0])?.textContent).toContain(
        "Use the selector your SMTP provider specifies.",
      );
      expect(container.querySelector(`label[for="${selectorInput().id}"]`)?.textContent).toBe(
        "DKIM selector",
      );
    });
  });
});
