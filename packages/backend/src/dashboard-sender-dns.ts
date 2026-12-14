/* cspell:ignore dmarc */
import { Resolver } from "node:dns/promises";

import { classifyDkimRecords, type DkimRecordResult } from "./dashboard-sender-dns-dkim.js";
import { classifyDmarcRecords, type DmarcRecordResult } from "./dashboard-sender-dns-dmarc.js";
import {
  composeDkimName,
  composeQueryName,
  type DkimSelectorError,
  parseDkimSelector,
  parseSenderDomain,
  type SenderDomainError,
  type SenderDomainResult,
} from "./dashboard-sender-dns-names.js";
import { classifySpfRecords, type SpfRecordResult } from "./dashboard-sender-dns-spf.js";
import { getDatabase } from "./db.js";
import { logAudit } from "./service.js";

export type SenderDnsSettings = SenderDomainResult & {
  applicationId: string;
  configId: string;
  locked: boolean;
  /** Normalized selector. An unusable stored value is returned unchanged. */
  selector: null | string;
};

export type SenderDnsConfigProblem = { status: "config_missing" } | { status: "config_stale" };

export type SenderDnsSelectorInput = {
  applicationId: string;
  configId: string;
  /** Raw form value. A blank value clears the selector. */
  selector: string;
};

export type SenderDnsSelectorUpdate =
  | SenderDnsConfigProblem
  | { reason: DkimSelectorError; status: "invalid_selector" }
  | { selector: string; status: "saved" }
  | { status: "cleared" }
  | { status: "locked" };

export type SenderDnsErrorReason =
  | "malformed_reply"
  | "refused"
  | "resolver_unavailable"
  | "server_failure"
  | "timeout";

export type SenderDnsLookupError = { reason: SenderDnsErrorReason; status: "dns_error" };

export type SpfOutcome = SenderDnsLookupError | SpfRecordResult;
export type DmarcOutcome =
  | DmarcRecordResult
  | SenderDnsLookupError
  | { reason: "name_too_long"; status: "configuration_error" };
export type DkimOutcome =
  | DkimRecordResult
  | SenderDnsLookupError
  | { reason: DkimSelectorError; status: "configuration_error" }
  | { status: "not_configured" };

export type SenderDnsCheck =
  | SenderDnsConfigProblem
  | {
      applicationId: string;
      /** UTC ISO timestamp taken after the last lookup settled. */
      completedAt: string;
      configId: string;
      domain: string;
      records: { dkim: DkimOutcome; dmarc: DmarcOutcome; spf: SpfOutcome };
      selector: null | string;
      status: "completed";
    }
  | {
      applicationId: string;
      configId: string;
      reason: SenderDomainError;
      status: "configuration_error";
    };

export type SenderDnsResolver = {
  cancel: () => void;
  resolveTxt: (name: string) => Promise<string[][]>;
};

export type SenderDnsDependencies = {
  createResolver: () => SenderDnsResolver;
  now: () => Date;
};

type SettingsRow = {
  application_id: string;
  default_from_address: string;
  dkim_selector: null | string;
  id: string;
  locked_at: null | string;
};

type TxtLookup = (name: string) => Promise<SenderDnsLookupError | string[]>;

const lookupDeadlineMs = 5000;
// Leaves time for a second configured server before the shared deadline.
const resolverOptions = { timeout: 1500, tries: 2 };

const lookupErrorReasons: ReadonlyMap<unknown, SenderDnsErrorReason> = new Map([
  ["EBADRESP", "malformed_reply"],
  ["ECANCELLED", "timeout"],
  ["EFORMERR", "server_failure"],
  ["ENOTIMP", "server_failure"],
  ["EREFUSED", "refused"],
  ["ESERVFAIL", "server_failure"],
  ["ETIMEOUT", "timeout"],
]);

// Creates a request-local resolver that uses the DNS servers configured on the host.
export function createSenderDnsResolver(): Resolver {
  return new Resolver(resolverOptions);
}

const productionDependencies: SenderDnsDependencies = {
  createResolver: createSenderDnsResolver,
  now: () => new Date(),
};

function readStoredSelector(value: null | string): null | string {
  if (value === null || value.trim() === "") {
    return null;
  }
  const parsed = parseDkimSelector(value);
  return parsed.ok ? parsed.selector : value;
}

// Returns the saved diagnostic settings, or null when the application has no SMTP config.
export function getDashboardSenderDnsSettings(applicationId: string): null | SenderDnsSettings {
  const row = getDatabase()
    .prepare<[string], SettingsRow>(
      `SELECT id, application_id, default_from_address, dkim_selector, locked_at
       FROM smtp_configs WHERE application_id = ?`,
    )
    .get(applicationId);
  return row
    ? {
        ...parseSenderDomain(row.default_from_address),
        applicationId: row.application_id,
        configId: row.id,
        locked: row.locked_at !== null,
        selector: readStoredSelector(row.dkim_selector),
      }
    : null;
}

function requireCurrentConfig(
  applicationId: string,
  configId: string,
): SenderDnsConfigProblem | { settings: SenderDnsSettings; status: "current" } {
  const settings = getDashboardSenderDnsSettings(applicationId);
  if (settings === null) {
    return { status: "config_missing" };
  }
  return settings.configId === configId
    ? { settings, status: "current" }
    : { status: "config_stale" };
}

type RequestedSelector =
  | { reason: DkimSelectorError; status: "invalid_selector" }
  | { selector: null | string; status: "accepted" };

function parseRequestedSelector(value: string, domain: null | string): RequestedSelector {
  if (value.trim() === "") {
    return { selector: null, status: "accepted" };
  }
  const parsed = parseDkimSelector(value);
  if (!parsed.ok) {
    return { reason: parsed.reason, status: "invalid_selector" };
  }
  return domain !== null && composeDkimName(parsed.selector, domain) === null
    ? { reason: "name_too_long", status: "invalid_selector" }
    : { selector: parsed.selector, status: "accepted" };
}

/**
 * Saves or clears the DKIM selector used by the dashboard diagnostic.
 *
 * The caller must have verified that the actor is a system administrator.
 *
 * @param actorId - ID of the system administrator for the audit entry.
 * @param input - Application, expected SMTP configuration and raw selector.
 * @returns The stored state, or the reason why nothing was written.
 */
export function updateDashboardSenderDnsSelector(
  actorId: string,
  input: SenderDnsSelectorInput,
): SenderDnsSelectorUpdate {
  const { applicationId, configId } = input;
  const database = getDatabase();
  return database
    .transaction((): SenderDnsSelectorUpdate => {
      const current = requireCurrentConfig(applicationId, configId);
      if (current.status !== "current") {
        return current;
      }
      if (current.settings.locked) {
        return { status: "locked" };
      }

      const requested = parseRequestedSelector(input.selector, current.settings.domain);
      if (requested.status !== "accepted") {
        return requested;
      }

      const { selector } = requested;
      database
        .prepare("UPDATE smtp_configs SET dkim_selector = ? WHERE id = ?")
        .run(selector, configId);
      logAudit(
        "systemAdmin",
        actorId,
        "smtp_config.dkim_selector_updated",
        "smtp_config",
        configId,
        { applicationId, selector },
      );
      return selector === null ? { status: "cleared" } : { selector, status: "saved" };
    })
    .immediate();
}

async function lookupTxt(
  resolver: SenderDnsResolver,
  name: string,
): Promise<SenderDnsLookupError | string[]> {
  try {
    const records = await resolver.resolveTxt(name);
    return records.map((strings) => strings.join(""));
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (code === "ENODATA" || code === "ENOTFOUND") {
      return [];
    }
    return {
      reason: lookupErrorReasons.get(code) ?? "resolver_unavailable",
      status: "dns_error",
    };
  }
}

// Runs the lookups with one shared deadline and keeps the results that arrive in time.
async function withLookupDeadline<T>(
  resolver: SenderDnsResolver,
  run: (lookup: TxtLookup) => Promise<T>,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  // No Promise.withResolvers: the frontend type-checks this source against ES2022 libs.
  const expired = new Promise<SenderDnsLookupError>((resolve) => {
    timer = setTimeout(() => {
      resolve({ reason: "timeout", status: "dns_error" });
      resolver.cancel();
    }, lookupDeadlineMs);
  });
  try {
    return await run(async (name) => Promise.race([lookupTxt(resolver, name), expired]));
  } finally {
    clearTimeout(timer);
  }
}

async function checkSpf(lookup: TxtLookup, domain: string): Promise<SpfOutcome> {
  const records = await lookup(`${domain}.`);
  return Array.isArray(records) ? classifySpfRecords(records) : records;
}

async function checkDmarc(lookup: TxtLookup, domain: string): Promise<DmarcOutcome> {
  const name = composeQueryName("_dmarc", domain);
  if (name === null) {
    return { reason: "name_too_long", status: "configuration_error" };
  }
  const records = await lookup(name);
  return Array.isArray(records) ? classifyDmarcRecords(records) : records;
}

async function checkDkim(
  lookup: TxtLookup,
  domain: string,
  storedSelector: null | string,
): Promise<DkimOutcome> {
  if (storedSelector === null) {
    return { status: "not_configured" };
  }
  const parsed = parseDkimSelector(storedSelector);
  if (!parsed.ok) {
    return { reason: parsed.reason, status: "configuration_error" };
  }
  const name = composeDkimName(parsed.selector, domain);
  if (name === null) {
    return { reason: "name_too_long", status: "configuration_error" };
  }
  const records = await lookup(name);
  return Array.isArray(records) ? classifyDkimRecords(records) : records;
}

/**
 * Checks the published SPF, DMARC and DKIM records for the saved sender domain.
 *
 * The saved settings are read once, before the first lookup. Nothing is stored.
 *
 * @param input - Saved profile to check.
 * @param input.applicationId - Application that owns the configuration.
 * @param input.configId - SMTP configuration the caller expects to be current.
 * @param dependencies - Resolver and clock replacements for tests.
 * @returns An outcome per record, or the reason why no lookup was started.
 */
export async function runDashboardSenderDnsCheck(
  input: { applicationId: string; configId: string },
  dependencies: Partial<SenderDnsDependencies> = {},
): Promise<SenderDnsCheck> {
  const { applicationId, configId } = input;
  const { createResolver, now } = { ...productionDependencies, ...dependencies };
  const current = requireCurrentConfig(applicationId, configId);
  if (current.status !== "current") {
    return current;
  }
  const { domain, domainError, selector } = current.settings;
  if (domain === null) {
    return { applicationId, configId, reason: domainError, status: "configuration_error" };
  }

  const [spf, dmarc, dkim] = await withLookupDeadline(createResolver(), async (lookup) =>
    Promise.all([
      checkSpf(lookup, domain),
      checkDmarc(lookup, domain),
      checkDkim(lookup, domain, selector),
    ]),
  );
  return {
    applicationId,
    completedAt: now().toISOString(),
    configId,
    domain,
    records: { dkim, dmarc, spf },
    selector,
    status: "completed",
  };
}
