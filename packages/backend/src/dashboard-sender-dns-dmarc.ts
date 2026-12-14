/* cspell:ignore dmarc */
/* eslint-disable regexp/require-unicode-sets-regexp -- The frontend type-checks this source against ES2022, which rejects the `v` flag; these are ASCII record checks. */
import {
  isPrintableAscii,
  parseTagList,
  selectTxtRecord,
  type TxtSelectionError,
  type TxtTag,
} from "./dashboard-sender-dns-txt.js";

export type DmarcPolicy = "none" | "quarantine" | "reject";
export type DmarcPolicyProblem = "policy_invalid" | "policy_missing";
export type DmarcInvalidReason =
  | "duplicate_tag"
  | "invalid_version"
  | DmarcPolicyProblem
  | TxtSelectionError;

export type DmarcRecordResult =
  | {
      /** Effective policy for the checked domain. */
      policy: DmarcPolicy;
      /** Set when RFC 9989 replaces an unusable policy with `p=none`. */
      policyFallback: DmarcPolicyProblem | null;
      status: "valid";
      /**
       * Set when `sp` or `np` carries an unusable value. Receivers ignore such a tag and
       * apply the defaults for subdomains, so the record stays valid.
       */
      subdomainPolicyInvalid: boolean;
    }
  | { reason: DmarcInvalidReason; status: "invalid" }
  | { status: "missing" };

const currentVersion = /^[Vv][\t ]*=[\t ]*DMARC1[\t ]*(?:;|$)/u;
const versionAttempt = /^[\t ]*v[\t ]*=[\t ]*dmarc/iu;
const registeredTags = new Set([
  "adkim",
  "aspf",
  "fo",
  "np",
  "p",
  "psd",
  "rua",
  "ruf",
  "sp",
  "t",
  "v",
]);
const uriScheme = /^[a-z][\d+.a-z-]*:./iu;
const invalidUriCharacter = /[\s!",<>\\^`{|}]/u;
const invalidEscape = /%(?![\da-f]{2})/iu;
const obsoleteReportSize = /!\d+[gkmt]?$/iu;
const mailtoAddress = /^mailto:[^#?@]+@[\d.a-z-]+(?:$|[#?])/iu;

function parsePolicy(value: string): DmarcPolicy | null {
  const policy = value.toLowerCase();
  return policy === "none" || policy === "quarantine" || policy === "reject" ? policy : null;
}

function isReportingUri(value: string): boolean {
  const uri = value.trim().replace(obsoleteReportSize, "");
  return (
    isPrintableAscii(uri) &&
    uriScheme.test(uri) &&
    !invalidUriCharacter.test(uri) &&
    !invalidEscape.test(uri) &&
    (!uri.toLowerCase().startsWith("mailto:") || mailtoAddress.test(uri))
  );
}

function findPolicyProblem(tags: ReadonlyMap<string, string>): DmarcPolicyProblem | null {
  const policy = tags.get("p");
  if (policy === undefined) {
    return "policy_missing";
  }
  return parsePolicy(policy) === null ? "policy_invalid" : null;
}

// RFC 9989 limits the `p=none` fallback to `p`; a bad `sp` or `np` only affects subdomains.
function hasInvalidSubdomainPolicy(tags: ReadonlyMap<string, string>): boolean {
  const subdomainPolicies = [tags.get("sp"), tags.get("np")];
  return subdomainPolicies.some((value) => value !== undefined && parsePolicy(value) === null);
}

// Unknown tags and malformed segments are ignored, as RFC 9989 section 4.8 requires.
function readRegisteredTags(record: string): Map<string, string> | null {
  const registered = parseTagList(record)
    .filter((tag): tag is TxtTag => tag !== null)
    .map(({ name, value }) => [name.toLowerCase(), value] as const)
    .filter(([name]) => registeredTags.has(name));
  const tags = new Map(registered);
  return tags.size === registered.length ? tags : null;
}

function classifyPolicyRecord(record: string): DmarcRecordResult {
  const tags = readRegisteredTags(record);
  if (tags === null) {
    return { reason: "duplicate_tag", status: "invalid" };
  }

  const subdomainPolicyInvalid = hasInvalidSubdomainPolicy(tags);
  const problem = findPolicyProblem(tags);
  if (problem === null) {
    const policy = parsePolicy(tags.get("p") ?? "") ?? "none";
    return { policy, policyFallback: null, status: "valid", subdomainPolicyInvalid };
  }
  const reportingUris = tags.get("rua")?.split(",") ?? [];
  return reportingUris.some((uri) => isReportingUri(uri))
    ? { policy: "none", policyFallback: problem, status: "valid", subdomainPolicyInvalid }
    : { reason: problem, status: "invalid" };
}

// Checks the records at the exact `_dmarc` name without a DNS tree walk.
export function classifyDmarcRecords(records: readonly string[]): DmarcRecordResult {
  const selection = selectTxtRecord(records, (record) => currentVersion.test(record));
  if (selection.status === "found") {
    return classifyPolicyRecord(selection.record);
  }
  // Receivers ignore such a record. Reporting it as absent would hide the typo.
  return selection.status === "missing" && records.some((record) => versionAttempt.test(record))
    ? { reason: "invalid_version", status: "invalid" }
    : selection;
}
