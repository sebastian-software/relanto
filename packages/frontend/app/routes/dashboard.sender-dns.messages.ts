/* cspell:ignore dmarc domainkey */
import type {
  DkimInvalidReason,
  DkimOutcome,
  DkimSelectorError,
  DmarcInvalidReason,
  DmarcOutcome,
  DmarcPolicyProblem,
  SenderDnsErrorReason,
  SenderDomainError,
  SpfInvalidReason,
  SpfOutcome,
} from "@relanto/backend";

import { t } from "@palamedes/core/macro";

import type { Locale } from "../lib/i18n";

export type RecordMessage = {
  detail: string;
  /** Zusätzlicher Hinweis, der den Status nicht ändert. */
  note?: string;
  status: string;
  tone: "error" | "neutral" | "success" | "warning";
};

// Datum wie `dateStyle: "medium"` im übrigen Dashboard (de: 14.12.2026, en: Dec 14, 2026),
// ergänzt um die Zone, weil `dateStyle` nicht mit `timeZoneName` kombinierbar ist.
export function formatCheckTime(value: string, locale: Locale): string {
  const german = locale === "de";
  return new Intl.DateTimeFormat(locale, {
    day: german ? "2-digit" : "numeric",
    hour: "numeric",
    minute: "2-digit",
    month: german ? "2-digit" : "short",
    timeZone: "Europe/Berlin",
    timeZoneName: "short",
    year: "numeric",
  }).format(new Date(value));
}

export function describeDomainError(reason: SenderDomainError): string {
  const messages: Record<SenderDomainError, string> = {
    address_invalid: t`The saved default from address is not a usable email address.`,
    domain_invalid: t`The domain of the saved default from address is not a valid DNS name.`,
    ip_literal: t`The saved default from address uses an IP address instead of a domain.`,
  };
  return messages[reason];
}

export function describeSelectorError(reason: DkimSelectorError): string {
  const messages: Record<DkimSelectorError, string> = {
    name_too_long: t`The selector and the domain together exceed the maximum length of a DNS name.`,
    selector_contains_domainkey: t`Enter only the selector, the part before ._domainkey. The rest of the DNS name is added automatically.`,
    selector_invalid: t`The selector may contain only letters, digits, hyphens, underscores and dots between its parts.`,
  };
  return messages[reason];
}

function describeLookupError(reason: SenderDnsErrorReason): string {
  const messages: Record<SenderDnsErrorReason, string> = {
    malformed_reply: t`The DNS resolver returned an unreadable reply.`,
    refused: t`The DNS resolver refused the query.`,
    resolver_unavailable: t`The DNS resolver could not be reached.`,
    server_failure: t`The DNS server reported a failure.`,
    timeout: t`The DNS query timed out.`,
  };
  return messages[reason];
}

function lookupErrorMessage(reason: SenderDnsErrorReason): RecordMessage {
  const cause = describeLookupError(reason);
  return {
    detail: t`${cause} This does not say whether the record exists. Run the check again in a few minutes.`,
    status: t`DNS error`,
    tone: "warning",
  };
}

function invalidMessage(detail: string): RecordMessage {
  return { detail, status: t`Invalid record`, tone: "error" };
}

function describeSpfReason(reason: SpfInvalidReason): string {
  const messages: Record<SpfInvalidReason, string> = {
    duplicate_modifier: t`The SPF record contains the redirect or exp modifier more than once.`,
    invalid_character: t`The SPF record contains characters that are not allowed.`,
    invalid_mechanism: t`An SPF mechanism has an invalid value.`,
    invalid_modifier: t`An SPF modifier has an invalid value.`,
    multiple_records: t`More than one SPF record is published. Only one is allowed.`,
    record_too_long: t`The SPF record is too long to be checked.`,
    too_many_lookups: t`The SPF record contains more than 10 terms that need DNS lookups. Receivers then treat SPF as a permanent error.`,
    unknown_mechanism: t`The SPF record contains an unknown mechanism.`,
  };
  return messages[reason];
}

export function describeSpf(outcome: SpfOutcome): RecordMessage {
  switch (outcome.status) {
    case "dns_error":
      return lookupErrorMessage(outcome.reason);
    case "invalid":
      return invalidMessage(describeSpfReason(outcome.reason));
    case "missing":
      return {
        detail: t`No SPF record is published at this name.`,
        status: t`No record found`,
        tone: "error",
      };
    case "valid":
      return {
        detail: t`The published SPF record is syntactically valid. Included records and authorized IP addresses are not evaluated.`,
        status: t`Valid record`,
        tone: "success",
      };
  }
}

function describePolicyProblem(reason: DmarcPolicyProblem): string {
  const messages: Record<DmarcPolicyProblem, string> = {
    policy_invalid: t`The DMARC policy (p) has an invalid value.`,
    policy_missing: t`The DMARC record contains no policy (p).`,
  };
  return messages[reason];
}

function describeDmarcReason(reason: DmarcInvalidReason): string {
  switch (reason) {
    case "duplicate_tag":
      return t`The DMARC record contains a tag more than once.`;
    case "invalid_version":
      return t`The DMARC record does not start with the exact version v=DMARC1.`;
    case "multiple_records":
      return t`More than one DMARC record is published. Only one is allowed.`;
    case "policy_invalid":
    case "policy_missing":
      return describePolicyProblem(reason);
    case "record_too_long":
      return t`The DMARC record is too long to be checked.`;
  }
}

function describeValidDmarc(outcome: Extract<DmarcOutcome, { status: "valid" }>): RecordMessage {
  const { policy, policyFallback, subdomainPolicyInvalid } = outcome;
  // Eine ungültige Subdomain-Policy ändert die gemeldete Policy der Domain nicht.
  const note = subdomainPolicyInvalid
    ? t`The subdomain policy (sp or np) has an invalid value. Receivers ignore it and apply their defaults for subdomains.`
    : undefined;
  if (policyFallback === null) {
    return {
      detail: t`Published policy for this domain: p=${policy}.`,
      note,
      status: t`Valid record`,
      tone: "success",
    };
  }
  const problem = describePolicyProblem(policyFallback);
  return {
    detail: t`${problem} Because a reporting address is published, the policy p=none takes effect instead.`,
    note,
    status: t`Valid with fallback policy`,
    tone: "warning",
  };
}

export function describeDmarc(outcome: DmarcOutcome): RecordMessage {
  switch (outcome.status) {
    case "configuration_error":
      return {
        detail: t`The domain is too long for a DMARC lookup.`,
        status: t`Configuration error`,
        tone: "error",
      };
    case "dns_error":
      return lookupErrorMessage(outcome.reason);
    case "invalid":
      return invalidMessage(describeDmarcReason(outcome.reason));
    case "missing":
      return {
        detail: t`No DMARC record is published at this name. A policy of the parent domain may still apply.`,
        status: t`No record found`,
        tone: "error",
      };
    case "valid":
      return describeValidDmarc(outcome);
  }
}

function describeDkimReason(reason: DkimInvalidReason): string {
  const messages: Record<DkimInvalidReason, string> = {
    duplicate_tag: t`The DKIM record contains a tag more than once.`,
    hash_not_allowed: t`The DKIM record does not allow SHA-256.`,
    key_invalid: t`The public DKIM key cannot be read.`,
    key_missing: t`The DKIM record contains no public key (p).`,
    key_revoked: t`The DKIM key has been revoked. The public key is empty.`,
    key_too_short: t`The RSA key is shorter than 1024 bits.`,
    key_type_unsupported: t`The DKIM key type is not supported. RSA and Ed25519 are allowed.`,
    malformed_record: t`The DKIM record is malformed.`,
    multiple_records: t`More than one DKIM record is published for this selector. Only one is allowed.`,
    record_too_long: t`The DKIM record is too long to be checked.`,
    service_not_allowed: t`The DKIM record does not allow use for email.`,
  };
  return messages[reason];
}

export function describeDkim(outcome: DkimOutcome): RecordMessage {
  switch (outcome.status) {
    case "configuration_error":
      return {
        detail: describeSelectorError(outcome.reason),
        status: t`Configuration error`,
        tone: "error",
      };
    case "dns_error":
      return lookupErrorMessage(outcome.reason);
    case "invalid":
      return invalidMessage(describeDkimReason(outcome.reason));
    case "missing":
      return {
        detail: t`No DKIM record is published at this name. Compare the selector with the one your SMTP provider uses.`,
        status: t`No record found`,
        tone: "error",
      };
    case "not_configured":
      return {
        detail: t`The DKIM lookup was skipped. Save the selector of your SMTP provider to include it.`,
        status: t`Selector not configured`,
        tone: "neutral",
      };
    case "valid":
      return {
        detail: t`The published DKIM key is valid. Whether the provider signs with it is not checked.`,
        status: t`Valid record`,
        tone: "success",
      };
  }
}
