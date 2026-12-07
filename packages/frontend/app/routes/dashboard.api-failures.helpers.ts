import type { ApiFailureReason, ApiRequestFailure, ListApiFailuresFilter } from "@relanto/backend";

import { t } from "@palamedes/core/macro";

import type { Locale } from "../lib/i18n";

export const REASON_VALUES = [
  "auth_missing",
  "auth_invalid",
  "scope_missing",
  "validation",
  "domain_error",
  "method_not_allowed",
  "rate_limited",
  "other",
] as const satisfies readonly ApiFailureReason[];

export const DEFAULT_LIMIT = 100;

export type RawFilters = {
  applicationId: string;
  fromTimestamp: string;
  httpStatus: string;
  reasonCategory: string;
  toTimestamp: string;
};

export type LoaderData = {
  failures: ApiRequestFailure[];
  filters: RawFilters;
  locale: Locale;
  profiles: { href: string; id: string; label: string }[];
};

export function parseHttpStatus(value: string): number | undefined {
  const status = Number(value);
  return Number.isInteger(status) && status >= 100 && status <= 599 && String(status) === value
    ? status
    : undefined;
}

export function parseTimestamp(value: string): string | undefined {
  const localClock = value.slice(0, 16);
  const calendar = Date.parse(`${localClock}:00Z`);
  if (!Number.isFinite(calendar) || new Date(calendar).toISOString().slice(0, 16) !== localClock) {
    return undefined;
  }
  const offset = value.at(-6);
  if (!value.endsWith("Z") && offset !== "+" && offset !== "-") return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : undefined;
}

function readFilters(parameters: URLSearchParams): RawFilters {
  const read = (key: string) => (parameters.get(key) ?? "").trim();
  return {
    applicationId: read("applicationId"),
    fromTimestamp: read("from"),
    httpStatus: read("httpStatus"),
    reasonCategory: read("reasonCategory"),
    toTimestamp: read("to"),
  };
}

function findInvalidFilters(raw: RawFilters, filter: ListApiFailuresFilter): string[] {
  const values = [
    ["from", raw.fromTimestamp, filter.fromTimestamp],
    ["to", raw.toTimestamp, filter.toTimestamp],
    ["httpStatus", raw.httpStatus, filter.httpStatus],
    ["reasonCategory", raw.reasonCategory, filter.reasonCategory],
  ] as const;
  const invalid: string[] = values
    .filter(([, value, parsed]) => value !== "" && parsed === undefined)
    .map(([name]) => name);
  if (
    filter.fromTimestamp !== undefined &&
    filter.toTimestamp !== undefined &&
    filter.fromTimestamp > filter.toTimestamp
  ) {
    invalid.push("range");
  }
  return invalid;
}

export function parseFilters(url: URL): {
  filter: ListApiFailuresFilter;
  invalid: string[];
  raw: RawFilters;
} {
  const raw = readFilters(url.searchParams);
  const filter: ListApiFailuresFilter = {
    applicationId: raw.applicationId || undefined,
    fromTimestamp: parseTimestamp(raw.fromTimestamp),
    httpStatus: parseHttpStatus(raw.httpStatus),
    limit: DEFAULT_LIMIT,
    reasonCategory: REASON_VALUES.find((reason) => reason === raw.reasonCategory),
    toTimestamp: parseTimestamp(raw.toTimestamp),
  };
  return { filter, invalid: findInvalidFilters(raw, filter), raw };
}

export function getReasonLabel(reason: ApiFailureReason): string {
  switch (reason) {
    case "auth_invalid":
      return t`Authentication failed`;
    case "auth_missing":
      return t`Missing bearer token`;
    case "domain_error":
      return t`Domain error`;
    case "method_not_allowed":
      return t`Method not allowed`;
    case "other":
      return t`Other`;
    case "rate_limited":
      return t`Rate limit exceeded`;
    case "scope_missing":
      return t`Scope missing`;
    case "validation":
      return t`Validation failed`;
  }
}

export function formatTimestamp(value: string, locale: Locale): string {
  return new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "medium",
    timeZone: "Europe/Berlin",
  }).format(new Date(value));
}

function stringArrayLength(value: unknown): number {
  return Array.isArray(value) ? value.length : 0;
}

function formatExpectedScope(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0) {
    return undefined;
  }

  const label = t`Expected scope`;
  return `${label}: ${value}`;
}

function formatIssuePathsField(value: unknown): string | undefined {
  if (!Array.isArray(value) || value.length === 0) {
    return undefined;
  }

  const stringIssuePaths = value.filter((entry): entry is string => typeof entry === "string");

  if (stringIssuePaths.length === 0) {
    return undefined;
  }

  const label = t`Issue paths`;
  const joined = stringIssuePaths.join(", ");
  return `${label}: ${joined}`;
}

function formatIssueCount(count: unknown, issuePaths: unknown): string | undefined {
  if (typeof count !== "number" || count <= stringArrayLength(issuePaths)) {
    return undefined;
  }

  const label = t`Total issues`;
  const value = String(count);
  return `${label}: ${value}`;
}

function formatTruncationHint(marker: unknown): string | undefined {
  return marker === true ? t`Details truncated` : undefined;
}

export function formatDetails(failure: ApiRequestFailure): string {
  if (failure.detailsUnreadable === true) {
    return t`Details unreadable`;
  }

  if (!failure.details) {
    return "";
  }

  const { details } = failure;
  const parts = [
    formatExpectedScope(details.expectedScope),
    formatIssuePathsField(details.issuePaths),
    formatIssueCount(details.issueCount, details.issuePaths),
    formatTruncationHint(details.detailsTruncated),
  ].filter((part): part is string => part !== undefined);

  return parts.join(" · ");
}
