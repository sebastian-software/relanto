import type { ApiRequestFailure } from "@relanto/backend";

import { describe, expect, it, vi } from "vitest";

import { formatDetails } from "./dashboard.api-failures.helpers";

vi.mock("../lib/i18n/tag", () => ({
  t: (strings: TemplateStringsArray, ...values: Array<number | string>) =>
    strings.reduce((message, part, index) => message + part + String(values.at(index) ?? ""), ""),
}));

function createFailure(overrides: Partial<ApiRequestFailure> = {}): ApiRequestFailure {
  return {
    createdAt: "2026-06-04T10:00:00.000Z",
    httpStatus: 400,
    id: "apifail_1",
    reasonCategory: "validation",
    reasonMessage: "Bad input",
    requestMethod: "POST",
    requestPath: "/api/v1/send",
    ...overrides,
  };
}

describe("formatDetails", () => {
  it("appends the truncation hint after the existing fields", () => {
    const failure = createFailure({
      details: {
        detailsTruncated: true,
        expectedScope: "send",
        issueCount: 10,
        issuePaths: ["to", "subject"],
      },
    });

    expect(formatDetails(failure)).toBe(
      "Expected scope: send · Issue paths: to, subject · Total issues: 10 · Details truncated",
    );
  });

  it("shows the truncation hint only for a strict true marker", () => {
    const failure = createFailure({
      details: { detailsTruncated: "true", issuePaths: ["to"] },
    });

    expect(formatDetails(failure)).toBe("Issue paths: to");
  });

  it("shows the unreadable hint when stored details could not be parsed", () => {
    const failure = createFailure({ detailsUnreadable: true });

    expect(formatDetails(failure)).toBe("Details unreadable");
  });

  it("returns an empty string without details", () => {
    expect(formatDetails(createFailure())).toBe("");
  });
});
