import { describe, expect, it } from "vitest";

import { LOCALE_COOKIE_NAME } from "./config";
import { readLocaleFromCookie } from "./cookie.server";
import { resolveLocaleFromRequest } from "./detectLocale.server";

function requestWith(headers: Record<string, string>): Request {
  return new Request("https://relanto.test/api/v1/health", { headers });
}

describe("locale detection", () => {
  it("prefers the locale cookie over Accept-Language", () => {
    const request = requestWith({
      "accept-language": "en-US,en;q=0.9",
      cookie: `${LOCALE_COOKIE_NAME}=de`,
    });

    expect(resolveLocaleFromRequest(request)).toBe("de");
  });

  it("falls back to Accept-Language without a valid cookie", () => {
    expect(resolveLocaleFromRequest(requestWith({ "accept-language": "de-DE,de;q=0.9" }))).toBe(
      "de",
    );
  });

  it("ignores a malformed cookie value instead of throwing", () => {
    expect(readLocaleFromCookie(`${LOCALE_COOKIE_NAME}=%E0`)).toBeNull();
    expect(
      resolveLocaleFromRequest(
        requestWith({ "accept-language": "de", cookie: `${LOCALE_COOKIE_NAME}=%E0` }),
      ),
    ).toBe("de");
  });
});
