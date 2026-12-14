/* cspell:ignore domainkey idna */
/* eslint-disable regexp/require-unicode-sets-regexp -- The frontend type-checks this source against ES2022, which rejects the `v` flag; these are ASCII name checks. */
import { isIP } from "node:net";
import { domainToASCII } from "node:url";

export type SenderDomainError = "address_invalid" | "domain_invalid" | "ip_literal";
export type DkimSelectorError =
  | "name_too_long"
  | "selector_contains_domainkey"
  | "selector_invalid";

export type SenderDomainResult =
  | { domain: null; domainError: SenderDomainError }
  | { domain: string; domainError: null };

export type DkimSelectorResult =
  | { ok: false; reason: DkimSelectorError }
  | { ok: true; selector: string };

const maxNameLength = 253;
const maxLabelLength = 63;
// Keeps the URL host parser from reading numeric names as IPv4 addresses.
const idnaSuffix = ".invalid";
const domainKeyLabel = "_domainkey";

const unquotedLocalPart = /^[^\s"(),:;<>@[\\\]]+$/u;
const hostLabel = /^[\d\-a-z]+$/u;
const selectorLabel = /^[\d\-_a-z]+$/u;
const numericLabel = /^(?:\d+|0x[\da-f]*)$/u;
// `domainToASCII` percent-decodes and drops URL delimiters, so only names pass.
const asciiNameCharacter = /[\w.-]/u;
const lastAsciiCharacter = "\u007F";

function hasUnsupportedAscii(value: string): boolean {
  for (const character of value) {
    if (character <= lastAsciiCharacter && !asciiNameCharacter.test(character)) {
      return true;
    }
  }
  return false;
}

function toAsciiName(value: string): null | string {
  if (value.length > maxNameLength || hasUnsupportedAscii(value)) {
    return null;
  }
  const converted = domainToASCII(`${value}${idnaSuffix}`);
  return converted.endsWith(idnaSuffix) ? converted.slice(0, -idnaSuffix.length) : null;
}

function hasValidLabels(name: string, pattern: RegExp): boolean {
  return name
    .split(".")
    .every(
      (label) =>
        label.length <= maxLabelLength &&
        !label.startsWith("-") &&
        !label.endsWith("-") &&
        pattern.test(label),
    );
}

function isQualifiedDomain(domain: string): boolean {
  return (
    domain.length <= maxNameLength &&
    domain.includes(".") &&
    !numericLabel.test(domain.slice(domain.lastIndexOf(".") + 1)) &&
    hasValidLabels(domain, hostLabel)
  );
}

// Derives the lowercase ASCII DNS domain of a stored sender address.
export function parseSenderDomain(address: string): SenderDomainResult {
  const trimmed = address.trim();
  const separator = trimmed.lastIndexOf("@");
  const localPart = trimmed.slice(0, Math.max(separator, 0));
  if (!unquotedLocalPart.test(localPart)) {
    return { domain: null, domainError: "address_invalid" };
  }

  const rawDomain = trimmed.slice(separator + 1);
  if (rawDomain.startsWith("[") && rawDomain.endsWith("]")) {
    return { domain: null, domainError: "ip_literal" };
  }

  const domain = toAsciiName(rawDomain);
  if (domain !== null && isIP(domain) !== 0) {
    return { domain: null, domainError: "ip_literal" };
  }
  return domain !== null && isQualifiedDomain(domain)
    ? { domain, domainError: null }
    : { domain: null, domainError: "domain_invalid" };
}

// Normalizes a selector with content. A selector can span several DNS labels.
export function parseDkimSelector(value: string): DkimSelectorResult {
  const trimmed = value.trim();
  if (trimmed.length > maxNameLength) {
    return { ok: false, reason: "name_too_long" };
  }
  const selector = toAsciiName(trimmed);
  if (selector === null || !hasValidLabels(selector, selectorLabel)) {
    return { ok: false, reason: "selector_invalid" };
  }
  // Admins often paste `s1._domainkey`, which would query `s1._domainkey._domainkey.<domain>`.
  if (selector.split(".").includes(domainKeyLabel)) {
    return { ok: false, reason: "selector_contains_domainkey" };
  }
  return selector.length > maxNameLength
    ? { ok: false, reason: "name_too_long" }
    : { ok: true, selector };
}

// Returns the absolute name, or null when the composed name exceeds the DNS limit.
export function composeQueryName(...parts: string[]): null | string {
  const name = parts.join(".");
  return name.length > maxNameLength ? null : `${name}.`;
}

export function composeDkimName(selector: string, domain: string): null | string {
  return composeQueryName(selector, domainKeyLabel, domain);
}
