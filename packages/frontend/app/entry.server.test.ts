import type { EntryContext, RouterContextProvider } from "react-router";

import { describe, expect, it, vi } from "vitest";

import handleRequest, { applySecurityHeaders, contentSecurityPolicy } from "./entry.server";

// The adapter builds the document response from the headers it receives.
vi.mock("./lib/i18n/i18n.server", () => ({
  i18n: {
    handleRequest: vi.fn(
      (_request: Request, status: number, headers: Headers) =>
        new Response(null, { headers, status }),
    ),
  },
  STREAM_TIMEOUT_MS: 5000,
}));

describe("security headers", () => {
  it("sets clickjacking, MIME-sniffing, referrer, permissions, and CSP headers", () => {
    const headers = applySecurityHeaders(new Headers(), { NODE_ENV: "development" });

    expect(headers.get("Content-Security-Policy")).toBe(contentSecurityPolicy);
    expect(headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    expect(headers.get("X-Frame-Options")).toBe("DENY");
    expect(headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(headers.get("Referrer-Policy")).toBe("strict-origin-when-cross-origin");
    expect(headers.get("Permissions-Policy")).toBe("camera=(), microphone=(), geolocation=()");
  });

  it("sets HSTS only for production responses", () => {
    const developmentHeaders = applySecurityHeaders(new Headers(), { NODE_ENV: "development" });
    const productionHeaders = applySecurityHeaders(new Headers(), { NODE_ENV: "production" });

    expect(developmentHeaders.get("Strict-Transport-Security")).toBeNull();
    expect(productionHeaders.get("Strict-Transport-Security")).toBe(
      "max-age=31536000; includeSubDomains",
    );
  });

  it("applies the headers to the response the server entry returns", async () => {
    const response = await handleRequest(
      new Request("https://relanto.test/", { method: "HEAD" }),
      200,
      new Headers(),
      // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- The mocked adapter does not read the router context.
      {} as EntryContext,
      // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- The mocked adapter does not read the load context.
      {} as RouterContextProvider,
    );

    expect(response.headers.get("Content-Security-Policy")).toBe(contentSecurityPolicy);
    expect(response.headers.get("X-Frame-Options")).toBe("DENY");
  });
});
