// @vitest-environment jsdom
/* eslint-disable react/no-flush-sync -- These tests force synchronous React updates to assert document metadata deterministically. */

import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import frontendPackage from "../package.json";
import {
  getBuildLabel,
  getCopyrightLabel,
  getShortGitHash,
} from "./lib/server/build-metadata.server";

const useCatalogAvailable = vi.fn(() => true);
const useDocumentLocale = vi.fn((): string | undefined => undefined);
const useLocation = vi.fn();
const useRouteLoaderData = vi.fn();

vi.mock("react-router", async () => {
  const React = await import("react");

  return {
    Form: ({ children, ...props }: React.ComponentPropsWithoutRef<"form">): React.JSX.Element =>
      React.createElement("form", props, children),
    isRouteErrorResponse: (): boolean => false,
    Links: (): React.JSX.Element =>
      React.createElement("link", {
        "data-application-link": "true",
        href: "/assets/application.css",
        rel: "stylesheet",
      }),
    Meta: (): null => null,
    Outlet: (): null => null,
    Scripts: (): null => null,
    ScrollRestoration: (): null => null,
    useLocation,
    useRouteLoaderData,
  };
});

vi.mock("./lib/server/auth.server", () => ({
  getOptionalSystemAdminUser: vi.fn(),
}));

vi.mock("./lib/server/bootstrap.server", () => ({
  ensureRuntimeStarted: vi.fn(),
}));

vi.mock("./lib/i18n/detectLocale.server", () => ({
  resolveLocaleFromRequest: vi.fn(),
}));

vi.mock("./lib/i18n", () => ({
  getLocaleLabel: (locale: string) => locale.toUpperCase(),
}));

vi.mock("./lib/i18n/i18n.server", () => ({
  i18n: { middleware: vi.fn() },
}));

vi.mock("@palamedes/react-router/document", () => ({
  useCatalogAvailable,
  useDocumentLocale,
}));

vi.mock("./root.css", () => ({
  appEyebrow: "appEyebrow",
  appFooter: "appFooter",
  appFooterCopyright: "appFooterCopyright",
  appFooterMeta: "appFooterMeta",
  appFooterPlate: "appFooterPlate",
  appHeader: "appHeader",
  appHeaderActions: "appHeaderActions",
  appIdentity: "appIdentity",
  appUserName: "appUserName",
  errorCard: "errorCard",
  errorDetails: "errorDetails",
  errorLayout: "errorLayout",
  errorTitle: "errorTitle",
  ghostButton: "ghostButton",
  globalThemeClass: "globalThemeClass",
  localeButton: "localeButton",
  localeButtonActive: "localeButtonActive",
  localeSwitcher: "localeSwitcher",
}));

describe("build metadata", () => {
  it("formats the footer build label as version plus short hash", () => {
    expect(getBuildLabel({ RELANTO_GIT_SHORT_SHA: "86ebcd0f1234567" })).toBe(
      `v${frontendPackage.version}-86ebcd0`,
    );
  });

  it("falls back to the first seven characters of GITHUB_SHA", () => {
    expect(getShortGitHash({ GITHUB_SHA: "1234567890abcdef" })).toBe("1234567");
  });

  it("keeps the copyright year fixed at 2026 for 2026", () => {
    expect(getCopyrightLabel(2026)).toBe("Copyright 2026 Sebastian Software GmbH");
  });

  it("extends the copyright range once the current year moves forward", () => {
    expect(getCopyrightLabel(2027)).toBe("Copyright 2026-2027 Sebastian Software GmbH");
  });
});

describe("root layout", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    useRouteLoaderData.mockReturnValue({
      buildLabel: `v${frontendPackage.version}-86ebcd0`,
      copyrightLabel: "Copyright 2026 Sebastian Software GmbH",
      locale: "en",
      operatorAssets: {
        enabled: false,
        faviconHref: "/favicon.svg",
        logoHref: null,
        stylesheetHref: null,
      },
      user: {
        label: "System Admin",
      },
    });
    useLocation.mockReturnValue({
      hash: "",
      pathname: "/dashboard",
      search: "",
    });
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    document.body.innerHTML = "";
    useCatalogAvailable.mockReset();
    useCatalogAvailable.mockReturnValue(true);
    useDocumentLocale.mockReset();
    useDocumentLocale.mockReturnValue(undefined);
    useLocation.mockReset();
    useRouteLoaderData.mockReset();
  });

  it("renders exactly one generic SVG favicon and no operator links when disabled", async () => {
    const { Layout } = await import("./root");
    const root = createRoot(container);

    flushSync(() => {
      root.render(
        <Layout>
          <main>content</main>
        </Layout>,
      );
    });

    const svgFavicons = document.head.querySelectorAll<HTMLLinkElement>(
      'link[rel="icon"][type="image/svg+xml"]',
    );
    const operatorLinks = [
      ...document.head.querySelectorAll<HTMLLinkElement>('link[href^="/operator-assets/"]'),
    ];

    expect(svgFavicons).toHaveLength(1);
    expect(svgFavicons.item(0).getAttribute("href")).toBe("/favicon.svg");
    expect(operatorLinks).toStrictEqual([]);

    flushSync(() => {
      root.unmount();
    });
  });

  it("renders only the operator SVG favicon and places its stylesheet after Links", async () => {
    useRouteLoaderData.mockReturnValue({
      buildLabel: `v${frontendPackage.version}-86ebcd0`,
      copyrightLabel: "Copyright 2026 Sebastian Software GmbH",
      locale: "en",
      operatorAssets: {
        enabled: true,
        faviconHref: "/operator-assets/favicon.svg",
        logoHref: "/operator-assets/logo-software.svg",
        stylesheetHref: "/operator-assets/theme.css",
      },
      user: null,
    });
    const { Layout } = await import("./root");
    const root = createRoot(container);

    flushSync(() => {
      root.render(
        <Layout>
          <main>content</main>
        </Layout>,
      );
    });

    const links = [...document.head.querySelectorAll<HTMLLinkElement>("link")];
    const svgFavicons = document.head.querySelectorAll<HTMLLinkElement>(
      'link[rel="icon"][type="image/svg+xml"]',
    );
    const applicationLinksIndex = links.findIndex(
      (link) => link.dataset.applicationLink === "true",
    );
    const operatorStylesheetIndex = links.findIndex(
      (link) => link.getAttribute("href") === "/operator-assets/theme.css",
    );

    expect(svgFavicons).toHaveLength(1);
    expect(svgFavicons.item(0).getAttribute("href")).toBe("/operator-assets/favicon.svg");
    expect(document.head.querySelector('link[href="/favicon.svg"]')).toBeNull();
    expect(operatorStylesheetIndex).toBeGreaterThan(applicationLinksIndex);

    flushSync(() => {
      root.unmount();
    });
  });

  it("renders with fallback metadata when route errors have no loader data", async () => {
    useRouteLoaderData.mockReturnValue(undefined);
    const { Layout } = await import("./root");
    const root = createRoot(container);

    flushSync(() => {
      root.render(
        <Layout>
          <main>not found</main>
        </Layout>,
      );
    });

    expect(container.textContent).toContain("not found");
    expect(document.documentElement.lang).toBe("en");
    const svgFavicons = document.head.querySelectorAll<HTMLLinkElement>(
      'link[rel="icon"][type="image/svg+xml"]',
    );
    expect(svgFavicons).toHaveLength(1);
    expect(svgFavicons.item(0).getAttribute("href")).toBe("/favicon.svg");
    expect(document.head.querySelector('link[href^="/operator-assets/"]')).toBeNull();

    flushSync(() => {
      root.unmount();
    });
  });

  it("uses the loader locale for the document when the adapter has none", async () => {
    useRouteLoaderData.mockReturnValue({
      locale: "de",
      operatorAssets: { faviconHref: "/favicon.svg" },
    });
    const { Layout } = await import("./root");
    const root = createRoot(container);

    flushSync(() => {
      root.render(
        <Layout>
          <main>content</main>
        </Layout>,
      );
    });

    try {
      expect(document.documentElement.lang).toBe("de");
      expect(container.querySelector("script")).toBeNull();
    } finally {
      flushSync(() => {
        root.unmount();
      });
    }
  });

  it("prefers the document locale resolved by the Palamedes adapter", async () => {
    useDocumentLocale.mockReturnValue("de");
    const { Layout } = await import("./root");
    const root = createRoot(container);

    flushSync(() => {
      root.render(
        <Layout>
          <main>content</main>
        </Layout>,
      );
    });

    try {
      expect(document.documentElement.lang).toBe("de");
    } finally {
      flushSync(() => {
        root.unmount();
      });
    }
  });
});

describe("root error boundary", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    document.body.innerHTML = "";
    useCatalogAvailable.mockReset();
    useCatalogAvailable.mockReturnValue(true);
  });

  async function renderErrorBoundary(): Promise<string> {
    const { ErrorBoundary } = await import("./root");
    const root = createRoot(container);
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- The boundary only reads `error`; the remaining route props are irrelevant here.
    const props = { error: new Error("boom") } as unknown as Parameters<typeof ErrorBoundary>[0];

    flushSync(() => {
      root.render(<ErrorBoundary {...props} />);
    });

    const text = container.textContent;
    flushSync(() => {
      root.unmount();
    });
    return text;
  }

  it("renders translated messages when the catalog is available", async () => {
    expect(await renderErrorBoundary()).toBe(
      "Something went wrongThe requested page could not be loaded right now. Please try again.",
    );
  });

  it("renders catalog-free text when the request catalog failed to load", async () => {
    useCatalogAvailable.mockReturnValue(false);

    expect(await renderErrorBoundary()).toBe(
      "Something went wrongThe page could not be loaded right now. Please try again.",
    );
  });
});
