/* cspell:ignore oxlint */
/* oxlint-disable no-magic-numbers, unicorn/numeric-separators-style, unicorn/prefer-spread -- Defaults and numeric parsing stay close to process.env handling. */
/* eslint-disable @typescript-eslint/strict-boolean-expressions, regexp/require-unicode-sets-regexp, security/detect-non-literal-fs-filename -- Environment variables and configured database paths are process-boundary inputs; exported names match existing MAILER_DB terminology. */
import { mkdirSync } from "node:fs";
import { isIP } from "node:net";
import { dirname, resolve } from "node:path";
import { z } from "zod";

const MINIMUM_SECRET_LENGTH = 32;
const PLACEHOLDER_MARKERS = [
  "replace",
  "changeme",
  "placeholder",
  "example",
  "generate",
  "developmentonlysecretchangeme",
  "developmentonlysessionsecretchangeme",
];

function isLocalDevelopmentMode(): boolean {
  return process.env.NODE_ENV === "development";
}

export function assertMailerDbPathConfigured(): void {
  if (!process.env.MAILER_DB_PATH && !isLocalDevelopmentMode()) {
    throw new Error(
      "MAILER_DB_PATH is required outside local development. Configure a persistent path such as /var/lib/relanto/mailer.sqlite.",
    );
  }
}

export function getMailerDbPath(): string {
  assertMailerDbPathConfigured();

  const configured = process.env.MAILER_DB_PATH;
  const filePath = configured
    ? resolve(configured)
    : resolve(process.cwd(), "tmp", "mailer.sqlite");

  mkdirSync(dirname(filePath), { recursive: true });

  return filePath;
}

function isAsciiLetterOrDigit(character: string): boolean {
  return (character >= "a" && character <= "z") || (character >= "0" && character <= "9");
}

function looksLikePlaceholderSecret(secret: string): boolean {
  const normalized = Array.from(secret.trim().toLowerCase())
    .filter((character) => isAsciiLetterOrDigit(character))
    .join("");
  return PLACEHOLDER_MARKERS.some((marker) => normalized.includes(marker));
}

export function getMailerSecret(): string {
  const configured = process.env.MAILER_SECRET_KEY?.trim();

  if (!configured) {
    throw new Error("MAILER_SECRET_KEY is required and must be a strong random secret.");
  }

  if (configured.length < MINIMUM_SECRET_LENGTH) {
    throw new Error("MAILER_SECRET_KEY must be at least 32 characters long.");
  }

  if (looksLikePlaceholderSecret(configured)) {
    throw new Error(
      "MAILER_SECRET_KEY must not use a placeholder value. Generate a strong random secret.",
    );
  }

  return configured;
}

export function getWorkerIntervalMs(): number {
  const raw = process.env.MAILER_WORKER_INTERVAL_MS;
  const parsed = raw ? Number(raw) : 2_500;

  if (!Number.isFinite(parsed) || parsed < 250) {
    return 2_500;
  }

  return parsed;
}

export function getRetentionIntervalMs(): number {
  const raw = process.env.MAILER_RETENTION_INTERVAL_MS;
  const parsed = raw ? Number(raw) : 3_600_000;

  if (!Number.isFinite(parsed) || parsed < 1_000) {
    return 3_600_000;
  }

  return parsed;
}

export function getProcessingTimeoutMs(): number {
  const raw = process.env.MAILER_PROCESSING_TIMEOUT_MS;
  const parsed = raw ? Number(raw) : 120_000;

  if (!Number.isFinite(parsed) || parsed < 1_000) {
    return 120_000;
  }

  return parsed;
}

export function getShutdownTimeoutMs(): number {
  const raw = process.env.MAILER_SHUTDOWN_TIMEOUT_MS;
  const parsed = raw ? Number(raw) : 10_000;

  if (!Number.isFinite(parsed) || parsed < 0) {
    return 10_000;
  }

  return parsed;
}

export function getTokenRateLimitPerMinute(): number {
  const raw = process.env.MAILER_TOKEN_RATE_LIMIT_PER_MINUTE?.trim();
  const parsed = raw ? Number(raw) : 30;

  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 1) {
    return 30;
  }

  return parsed;
}

export function getSendRateLimitPerMinute(): number {
  const raw = process.env.MAILER_SEND_RATE_LIMIT_PER_MINUTE?.trim();
  const parsed = raw ? Number(raw) : 60;

  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 1) {
    return 60;
  }

  return parsed;
}

/**
 * Maximum accepted request body size (in bytes) for the generic API routes
 * (SMTP config and token-scope endpoints). Guards `request.json()` against
 * buffering unbounded payloads. Defaults to 1 MiB.
 *
 * @returns The configured maximum body size in bytes.
 */
export function getMaxRequestBodyBytes(): number {
  const raw = process.env.MAILER_MAX_REQUEST_BODY_BYTES?.trim();
  const parsed = raw ? Number(raw) : 1_048_576;

  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 1) {
    return 1_048_576;
  }

  return parsed;
}

/**
 * Maximum accepted request body size (in bytes) for `POST /api/v1/send`.
 * Sized generously to fit the base64-encoded attachment ceiling (~27 MB for a
 * 20 MB decoded total plus envelope fields). Defaults to 30 MiB.
 *
 * @returns The configured maximum body size in bytes.
 */
export function getSendMaxRequestBodyBytes(): number {
  const raw = process.env.MAILER_SEND_MAX_BODY_BYTES?.trim();
  const parsed = raw ? Number(raw) : 31_457_280;

  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 1) {
    return 31_457_280;
  }

  return parsed;
}

/**
 * Maximum accepted request body size (in bytes) for `POST /api/v1/token`.
 * This endpoint is reachable without authentication, so the limit is kept
 * small to blunt memory-exhaustion attacks. Defaults to 32 KiB.
 *
 * @returns The configured maximum body size in bytes.
 */
export function getTokenMaxRequestBodyBytes(): number {
  const raw = process.env.MAILER_TOKEN_MAX_BODY_BYTES?.trim();
  const parsed = raw ? Number(raw) : 32_768;

  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 1) {
    return 32_768;
  }

  return parsed;
}

export function getApiFailureRetentionDays(): number {
  const raw = process.env.API_FAILURE_RETENTION_DAYS?.trim();
  const parsed = raw ? Number(raw) : 30;

  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 1) {
    return 30;
  }

  return parsed;
}

/** Approves one exact revision of one SMTP profile for the bounce return path. */
export type SmtpBounceApproval = {
  configId: string;
  revision: number;
};

/** Complete and validated configuration for asynchronous SMTP bounce tracking. */
export type SmtpBounceConfig = {
  approvals: SmtpBounceApproval[];
  envelopeFrom: string;
  imap: {
    host: string;
    mailbox: string;
    password: string;
    port: number;
    username: string;
  };
};

const SMTP_BOUNCE_ENV_NAMES = [
  "SMTP_BOUNCE_ADDRESS",
  "SMTP_BOUNCE_APPROVED_PROFILES",
  "SMTP_BOUNCE_IMAP_HOST",
  "SMTP_BOUNCE_IMAP_MAILBOX",
  "SMTP_BOUNCE_IMAP_PASSWORD",
  "SMTP_BOUNCE_IMAP_PORT",
  "SMTP_BOUNCE_IMAP_USERNAME",
] as const;

const SMTP_BOUNCE_REQUIRED_ENV_NAMES = [
  "SMTP_BOUNCE_ADDRESS",
  "SMTP_BOUNCE_IMAP_HOST",
  "SMTP_BOUNCE_IMAP_USERNAME",
  "SMTP_BOUNCE_IMAP_PASSWORD",
] as const;

const DEFAULT_SMTP_BOUNCE_IMAP_PORT = 993;
const MAX_TCP_PORT = 65_535;

function readBounceVariable(name: (typeof SMTP_BOUNCE_ENV_NAMES)[number]): string {
  return process.env[name]?.trim() ?? "";
}

function hasControlCharacter(value: string): boolean {
  return /\p{Cc}/u.test(value);
}

function parseBounceApprovals(raw: string): SmtpBounceApproval[] {
  if (raw === "") {
    return [];
  }

  const approvals = new Map<string, number>();
  for (const entry of raw.split(",")) {
    const match = /^(?<configId>[\w-]+):(?<revision>0|[1-9]\d*)$/u.exec(entry.trim());
    const configId = match?.groups?.configId;
    const revision = Number(match?.groups?.revision);

    if (configId === undefined || !Number.isSafeInteger(revision)) {
      throw new Error(
        "SMTP_BOUNCE_APPROVED_PROFILES must be a comma-separated list of <profile id>:<revision> entries.",
      );
    }
    if (approvals.has(configId)) {
      throw new Error("SMTP_BOUNCE_APPROVED_PROFILES must list each profile id only once.");
    }
    approvals.set(configId, revision);
  }

  return Array.from(approvals, ([configId, revision]) => ({ configId, revision }));
}

function parseBounceImapPort(raw: string): number {
  const port = raw === "" ? DEFAULT_SMTP_BOUNCE_IMAP_PORT : Number(raw);

  if (!Number.isInteger(port) || port < 1 || port > MAX_TCP_PORT) {
    throw new Error("SMTP_BOUNCE_IMAP_PORT must be a port number between 1 and 65535.");
  }

  return port;
}

function assertBounceConfigComplete(): void {
  const missing = SMTP_BOUNCE_REQUIRED_ENV_NAMES.filter((name) => readBounceVariable(name) === "");

  if (missing.length > 0) {
    throw new Error(
      `SMTP bounce tracking is only partially configured. Set ${missing.join(", ")} or remove all SMTP_BOUNCE_* variables.`,
    );
  }
}

/**
 * Reads the password without trimming spaces, because they can be part of it. Only line
 * breaks left by secret files are removed.
 *
 * @returns The value of `SMTP_BOUNCE_IMAP_PASSWORD` without trailing line breaks.
 */
function readBounceImapPassword(): string {
  let password = process.env.SMTP_BOUNCE_IMAP_PASSWORD ?? "";
  while (password.endsWith("\n") || password.endsWith("\r")) {
    password = password.slice(0, -1);
  }
  return password;
}

function readBounceImapSettings(): SmtpBounceConfig["imap"] {
  const host = readBounceVariable("SMTP_BOUNCE_IMAP_HOST");
  if (isIP(host) === 0 && !/^[\w.-]+$/u.test(host)) {
    throw new Error("SMTP_BOUNCE_IMAP_HOST must be a hostname without scheme, path or port.");
  }

  const username = readBounceVariable("SMTP_BOUNCE_IMAP_USERNAME");
  const mailbox = readBounceVariable("SMTP_BOUNCE_IMAP_MAILBOX") || "INBOX";
  if (hasControlCharacter(username) || hasControlCharacter(mailbox)) {
    throw new Error(
      "SMTP_BOUNCE_IMAP_USERNAME and SMTP_BOUNCE_IMAP_MAILBOX must not contain control characters.",
    );
  }

  return {
    host,
    mailbox,
    password: readBounceImapPassword(),
    port: parseBounceImapPort(readBounceVariable("SMTP_BOUNCE_IMAP_PORT")),
    username,
  };
}

/**
 * Reads the optional configuration for asynchronous SMTP bounce tracking.
 *
 * The configuration is all-or-nothing. With none of the variables set the
 * feature is off. As soon as one of them is set, all required ones must be
 * present and every value must be well-formed. Blank values count as not set.
 *
 * - `SMTP_BOUNCE_ADDRESS` (required): bounce address used as the SMTP envelope
 *   sender (`MAIL FROM`) of approved profiles. The visible `From` is unchanged.
 * - `SMTP_BOUNCE_IMAP_HOST` (required): hostname of the IMAP server that holds
 *   the bounce mailbox. The connection always uses implicit TLS with certificate
 *   verification; there is no switch to turn either off.
 * - `SMTP_BOUNCE_IMAP_PORT` (optional, default 993): implicit-TLS IMAP port.
 * - `SMTP_BOUNCE_IMAP_USERNAME` (required): IMAP login name.
 * - `SMTP_BOUNCE_IMAP_PASSWORD` (required, secret): IMAP password.
 * - `SMTP_BOUNCE_IMAP_MAILBOX` (optional, default `INBOX`): folder that only the
 *   controlled relay fills with the delivery status notifications it generates.
 * - `SMTP_BOUNCE_APPROVED_PROFILES` (optional): comma-separated
 *   `<SMTP profile id>:<configuration revision>` entries. Only these exact
 *   revisions send with the bounce address. An empty list runs intake only.
 *
 * Error messages name the affected variables and never contain their values.
 *
 * @returns The validated configuration, or `undefined` when the feature is off.
 * @throws {Error} If the configuration is partial or malformed.
 */
export function getSmtpBounceConfig(): SmtpBounceConfig | undefined {
  if (SMTP_BOUNCE_ENV_NAMES.every((name) => readBounceVariable(name) === "")) {
    return undefined;
  }

  assertBounceConfigComplete();

  const envelopeFrom = readBounceVariable("SMTP_BOUNCE_ADDRESS");
  if (!z.email().safeParse(envelopeFrom).success) {
    throw new Error("SMTP_BOUNCE_ADDRESS must be a single plain email address.");
  }

  return {
    approvals: parseBounceApprovals(readBounceVariable("SMTP_BOUNCE_APPROVED_PROFILES")),
    envelopeFrom,
    imap: readBounceImapSettings(),
  };
}

/**
 * Non-throwing variant of {@link getSmtpBounceConfig} for code that runs after a
 * job was claimed. An invalid configuration counts as switched off here; the
 * startup validation reports it.
 *
 * @returns The validated configuration, or `undefined` when it is absent or invalid.
 */
export function getSmtpBounceConfigIfValid(): SmtpBounceConfig | undefined {
  try {
    return getSmtpBounceConfig();
  } catch {
    return undefined;
  }
}
