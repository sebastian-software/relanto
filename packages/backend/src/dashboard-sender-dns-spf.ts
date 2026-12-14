/* eslint-disable regexp/require-unicode-sets-regexp -- The frontend type-checks this source against ES2022, which rejects the `v` flag; these are ASCII record checks. */
import { isIPv4, isIPv6 } from "node:net";

import {
  isPrintableAscii,
  selectTxtRecord,
  type TxtSelectionError,
} from "./dashboard-sender-dns-txt.js";

export type SpfInvalidReason =
  | "duplicate_modifier"
  | "invalid_character"
  | "invalid_mechanism"
  | "invalid_modifier"
  | "too_many_lookups"
  | "unknown_mechanism"
  | TxtSelectionError;

export type SpfRecordResult =
  | { reason: SpfInvalidReason; status: "invalid" }
  | { status: "missing" }
  | { status: "valid" };

type TermError = Exclude<SpfInvalidReason, TxtSelectionError>;

const maxIpv4Prefix = 32;
const maxIpv6Prefix = 128;
// RFC 7208 section 4.6.4 limits the terms that cause DNS queries.
const maxDnsLookups = 10;
const lookupMechanisms = new Set(["a", "exists", "include", "mx", "ptr"]);

const versionMarker = /^v=spf1(?: |$)/iu;
const modifierName = /^(?<name>[a-z][\w.-]*)=/iu;
const mechanismName = /^[+\-?~]?(?<name>[^/:]*)/u;
const prefixLength = /^(?:0|[1-9]\d{0,2})$/u;
const macroExpansion = /%(?:[%\-_]|\{(?<letter>[a-z])(?<digits>\d*)r?[+,./=_-]*\})/iuy;
const zeroOnly = /^0+$/u;
const macroLetters = "slodiphv";
const explanationMacroLetters = "crt";
const topLabel = /^[\d\-a-z]+$/iu;
const digitsOnly = /^\d+$/u;

// Returns the text after the last macro expansion, or null for invalid macro syntax.
function parseMacroString(value: string, allowedLetters: string): null | string {
  let position = value.indexOf("%");
  let tailStart = 0;
  while (position !== -1) {
    macroExpansion.lastIndex = position;
    const match = macroExpansion.exec(value);
    if (!match) {
      return null;
    }
    const letter = match.groups?.letter ?? "";
    const digits = match.groups?.digits ?? "";
    if (!allowedLetters.includes(letter.toLowerCase()) || zeroOnly.test(digits)) {
      return null;
    }
    tailStart = position + match[0].length;
    position = value.indexOf("%", tailStart);
  }
  return value.slice(tailStart);
}

function isDomainSpec(value: string): boolean {
  const tail = parseMacroString(value, macroLetters);
  if (tail === null || value.length === 0) {
    return false;
  }
  if (tail.length === 0) {
    return true;
  }

  const name = tail.endsWith(".") ? tail.slice(0, -1) : tail;
  const separator = name.lastIndexOf(".");
  const label = name.slice(separator + 1);
  return (
    separator !== -1 &&
    topLabel.test(label) &&
    !digitsOnly.test(label) &&
    !label.startsWith("-") &&
    !label.endsWith("-")
  );
}

function isPrefix(value: string, maximum: number): boolean {
  return prefixLength.test(value) && Number(value) <= maximum;
}

function isRequiredDomainSpec(value: string): boolean {
  return value.startsWith(":") && isDomainSpec(value.slice(1));
}

function isOptionalDomainSpec(value: string): boolean {
  return value === "" || isRequiredDomainSpec(value);
}

// Removes a numeric suffix after the separator. A slash can also belong to a macro string.
function splitPrefix(value: string, separator: string): [rest: string, prefix: null | string] {
  const index = value.lastIndexOf(separator);
  const prefix = value.slice(index + separator.length);
  return index !== -1 && digitsOnly.test(prefix) ? [value.slice(0, index), prefix] : [value, null];
}

function isAddressMechanism(argument: string): boolean {
  const [withoutIpv6, ipv6Prefix] = splitPrefix(argument, "//");
  const [domain, ipv4Prefix] = splitPrefix(withoutIpv6, "/");
  return (
    (ipv6Prefix === null || isPrefix(ipv6Prefix, maxIpv6Prefix)) &&
    (ipv4Prefix === null || isPrefix(ipv4Prefix, maxIpv4Prefix)) &&
    isOptionalDomainSpec(domain)
  );
}

function isNetworkMechanism(
  argument: string,
  isAddress: (value: string) => boolean,
  maximum: number,
): boolean {
  if (!argument.startsWith(":")) {
    return false;
  }
  const separator = argument.indexOf("/");
  const address = argument.slice(1, separator === -1 ? undefined : separator);
  return (
    // Node accepts IPv6 zone identifiers, SPF does not.
    !address.includes("%") &&
    isAddress(address) &&
    (separator === -1 || isPrefix(argument.slice(separator + 1), maximum))
  );
}

const mechanismValidators: ReadonlyMap<string, (argument: string) => boolean> = new Map([
  ["a", isAddressMechanism],
  ["all", (argument: string) => argument === ""],
  ["exists", isRequiredDomainSpec],
  ["include", isRequiredDomainSpec],
  ["ip4", (argument: string) => isNetworkMechanism(argument, isIPv4, maxIpv4Prefix)],
  ["ip6", (argument: string) => isNetworkMechanism(argument, isIPv6, maxIpv6Prefix)],
  ["mx", isAddressMechanism],
  ["ptr", isOptionalDomainSpec],
]);

function validateMechanism(term: string): null | TermError {
  const match = mechanismName.exec(term);
  const name = match?.groups?.name ?? "";
  const isValid = mechanismValidators.get(name.toLowerCase());
  if (!isValid) {
    return "unknown_mechanism";
  }
  return isValid(term.slice(match?.[0].length)) ? null : "invalid_mechanism";
}

function validateTerms(record: string): null | TermError {
  if (!isPrintableAscii(record)) {
    return "invalid_character";
  }

  const knownModifiers = new Set<string>();
  const [, ...terms] = record.split(" ").filter((term) => term !== "");
  for (const term of terms) {
    const modifier = modifierName.exec(term);
    const error = modifier
      ? validateModifier(
          term.slice(modifier[0].length),
          modifier.groups?.name ?? "",
          knownModifiers,
        )
      : validateMechanism(term);
    if (error !== null) {
      return error;
    }
  }
  // RFC 7208 section 5.1: mechanisms after `all` are never evaluated and query nothing.
  // Section 6.1: with an `all` mechanism, `redirect` is ignored as well.
  const allIndex = terms.findIndex((term) => isAllMechanism(term));
  const hasAll = allIndex !== -1;
  const evaluated = hasAll ? terms.slice(0, allIndex) : terms;
  return evaluated.filter((term) => causesDnsLookup(term, hasAll)).length > maxDnsLookups
    ? "too_many_lookups"
    : null;
}

function isAllMechanism(term: string): boolean {
  return !modifierName.test(term) && mechanismNameOf(term) === "all";
}

function mechanismNameOf(term: string): string {
  return (mechanismName.exec(term)?.groups?.name ?? "").toLowerCase();
}

// Counts only the terms of this record. Included or redirected records are not resolved.
function causesDnsLookup(term: string, hasAll: boolean): boolean {
  const modifier = modifierName.exec(term);
  if (modifier) {
    return !hasAll && modifier.groups?.name.toLowerCase() === "redirect";
  }
  return lookupMechanisms.has(mechanismNameOf(term));
}

function validateModifier(
  value: string,
  rawName: string,
  knownModifiers: Set<string>,
): null | TermError {
  const name = rawName.toLowerCase();
  if (name !== "exp" && name !== "redirect") {
    // Unknown modifiers have no effect, but the grammar still requires a macro string.
    return parseMacroString(value, macroLetters + explanationMacroLetters) === null
      ? "invalid_modifier"
      : null;
  }
  if (knownModifiers.has(name)) {
    return "duplicate_modifier";
  }
  knownModifiers.add(name);
  return isDomainSpec(value) ? null : "invalid_modifier";
}

// Checks SPF syntax as defined by RFC 7208, without recursive evaluation.
export function classifySpfRecords(records: readonly string[]): SpfRecordResult {
  const selection = selectTxtRecord(records, (record) => versionMarker.test(record));
  if (selection.status !== "found") {
    return selection;
  }
  const reason = validateTerms(selection.record);
  return reason === null ? { status: "valid" } : { reason, status: "invalid" };
}
