/* cspell:ignore oxlint sonarjs */
/* oxlint-disable no-magic-numbers, no-shadow, typescript/explicit-function-return-type, unicorn/no-array-callback-reference, unicorn/no-await-expression-member, unicorn/numeric-separators-style, unicorn/prefer-native-coercion-functions -- This legacy service boundary still mixes validation, persistence, and orchestration details. */
/* eslint-disable @typescript-eslint/prefer-nullish-coalescing, @typescript-eslint/strict-boolean-expressions, complexity, max-lines, max-lines-per-function, max-params, max-statements, no-await-in-loop, no-nested-ternary, sonarjs/cognitive-complexity, sonarjs/no-duplicate-string -- This service module is the legacy persistence/API boundary; narrowing database rows and decomposing workflows requires a separate behavior-preserving refactor. */
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { createTransport } from "nodemailer";
import { z } from "zod";

import { acquireAttachmentDownloadSlot, downloadAttachments } from "./attachment-download.js";
import {
  buildTrackedSendOptions,
  composeLegacyEnvelope,
  ENVELOPE_SENDER_STAGE,
  isRecipientAccepted,
  resetBounceTrackingNotices,
  resolveTrackedEnvelope,
  sanitizeTrackedSmtpError,
  type TrackedEnvelope,
  TrackedSmtpError,
} from "./bounce-tracking.js";
import { dashboardSendCutoff } from "./dashboard-queries.js";
import { getDatabase } from "./db.js";
import { isSameMailAddress } from "./delivery-report.js";
import {
  getApiFailureRetentionDays,
  getProcessingTimeoutMs,
  getSendRateLimitPerMinute,
} from "./env.js";
import { htmlToPlainText } from "./html-to-plain-text.js";
import { JOB_EXPIRED_SQL, JOB_TERMINAL_AT_SQL, retentionCutoffSql } from "./job-retention.js";
import {
  createStructuredDelivery,
  exhaustEligibleRecipients,
  getEligibleAddresses,
  getSharedSmtpCode,
  markInterruptedRecipients,
  mergeAttemptResults,
  readStoredDelivery,
  type RecipientAttemptResult,
  recipientKey,
  resetUnacceptedRecipients,
  type StoredDelivery,
  type StructuredDelivery,
  type VisibleAddressing,
} from "./recipients.js";
import {
  createId,
  createPlainToken,
  decryptSecret,
  encryptSecret,
  getTokenPreview,
  hashToken,
  sanitizeErrorMessage,
  signJwt,
  verifyJwt,
  verifyTokenHash,
} from "./security.js";
import {
  classifySmtpFailure,
  classifySmtpSuccess,
  createSmtpEvidenceCollector,
  type SmtpEvidenceCollector,
} from "./smtp-evidence.js";
import {
  acceptSmtpHandoff,
  discardOpenSmtpHandoffs,
  finalizeLostSmtpHandoffs,
  isSmtpHandoffCurrent,
  loadSmtpDeliveries,
  rejectSmtpHandoff,
  reserveSmtpHandoff,
  resetPendingSmtpCallbacks,
  withPendingSmtpCallback,
} from "./smtp-handoffs.js";
import { logJobResult } from "./structured-log.js";
import { getSuppressedKeys, recipientSuppressedCode } from "./suppressions.js";
import {
  type ApiFailureReason,
  apiFailureReasonSchema,
  type ApiRequestFailure,
  type Application,
  type ApplicationAdmin,
  type ApplicationAdminToken,
  type ApplicationToken,
  type AuthenticatedToken,
  configTokenPrincipalSchema,
  type CreateApplicationAdminInput,
  createApplicationAdminInputSchema,
  type CreateApplicationAdminTokenInput,
  createApplicationAdminTokenInputSchema,
  type CreateApplicationInput,
  createApplicationInputSchema,
  type CreateApplicationTokenInput,
  createApplicationTokenInputSchema,
  type CreatedApplicationAdminToken,
  type CreatedApplicationToken,
  type CreatedMailerToken,
  type DeliveryFailureCategory,
  type DeliveryMode,
  deliveryModeSchema,
  type DeliveryStatus,
  type DeliveryStatusResult,
  type EnqueuedMailJob,
  isAllowedStructuredHeader,
  type IssueClientAccessTokenInput,
  issueClientAccessTokenInputSchema,
  type IssuedAccessToken,
  type ListApiFailuresFilter,
  type MailAttachment,
  type MailAttachmentStatusMetadata,
  type MailerDebugAttempt,
  type MailerDebugInfo,
  type MailerErrorCategory,
  mailerErrorCategorySchema,
  type MailerErrorResult,
  type MailerToken,
  type MailJob,
  mailJobStatusSchema,
  type MailJobStatusView,
  parseSendMailRequest,
  type RecipientOutcome,
  type RenameApplicationAdminInput,
  renameApplicationAdminInputSchema,
  type RenameApplicationInput,
  renameApplicationInputSchema,
  type RescheduleJobInput,
  rescheduleJobInputSchema,
  type ResolvedSendMailInput,
  type SendMailInput,
  sendMailInputSchema,
  type SendMailRequest,
  type SmtpConfigSecret,
  type SmtpConfigView,
  type SmtpDelivery,
  storedAttachmentsSchema,
  storedHeadersSchema,
  storedTokenScopesSchema,
  tlsVersionSchema,
  tokenKindSchema,
  type TokenScope,
  tokenScopeSchema,
  type UpdateTokenScopesInput,
  updateTokenScopesInputSchema,
  type UpsertSmtpConfigInput,
  upsertSmtpConfigInputSchema,
} from "./types.js";

type DatabaseRecord = Record<string, null | number | string>;
type ActorType = "application" | "applicationAdmin" | "systemAdmin";
type TokenRetentionPolicy = {
  retainAttachmentsDays: number;
  retainErrorDetailsDays: number;
  retainFailedJobsDays: number;
  retainSentJobsDays: number;
};
type LegacyCreateTokenInput = {
  configId: string;
  label: string;
  principalId: string;
  retainAttachmentsDays: number;
  retainErrorDetailsDays: number;
  retainFailedJobsDays: number;
  retainSentJobsDays: number;
  scopes: TokenScope[];
};
/** SMTP settings together with the configuration revision from the same database read. */
type SmtpConfigSnapshot = SmtpConfigSecret & { revision: number };
type SmtpResolvedTarget = {
  address: string;
  family: number;
};

type AccessTokenPayload = {
  applicationAdminId?: string;
  applicationId?: string;
  aud: string;
  clientId: string;
  configId?: string;
  credentialUpdatedAt: string;
  exp: number;
  iat: number;
  kind: "application" | "applicationAdmin";
  scopes: TokenScope[];
  sub: string;
  tokenId: string;
};

const ACCESS_TOKEN_AUDIENCE = "relanto-api";
const ACCESS_TOKEN_LIFETIME_SECONDS = 15 * 60;

let lookupSmtpHost = dnsLookup;
let createMailerTransport = createTransport;

const BLOCKED_IPV4_RANGES: Array<[number, number]> = [
  [ipv4ToInteger("0.0.0.0"), ipv4ToInteger("0.255.255.255")],
  [ipv4ToInteger("10.0.0.0"), ipv4ToInteger("10.255.255.255")],
  [ipv4ToInteger("100.64.0.0"), ipv4ToInteger("100.127.255.255")],
  [ipv4ToInteger("127.0.0.0"), ipv4ToInteger("127.255.255.255")],
  [ipv4ToInteger("169.254.0.0"), ipv4ToInteger("169.254.255.255")],
  [ipv4ToInteger("172.16.0.0"), ipv4ToInteger("172.31.255.255")],
  [ipv4ToInteger("192.0.0.0"), ipv4ToInteger("192.0.0.255")],
  [ipv4ToInteger("192.0.2.0"), ipv4ToInteger("192.0.2.255")],
  [ipv4ToInteger("192.168.0.0"), ipv4ToInteger("192.168.255.255")],
  [ipv4ToInteger("198.18.0.0"), ipv4ToInteger("198.19.255.255")],
  [ipv4ToInteger("198.51.100.0"), ipv4ToInteger("198.51.100.255")],
  [ipv4ToInteger("203.0.113.0"), ipv4ToInteger("203.0.113.255")],
  [ipv4ToInteger("224.0.0.0"), ipv4ToInteger("255.255.255.255")],
];

const IPV6_UNSPECIFIED = ipv6ToBigInt("::");
const IPV6_LOOPBACK = ipv6ToBigInt("::1");
const IPV6_DOCUMENTATION_START = ipv6ToBigInt("2001:db8::");
const IPV6_DOCUMENTATION_END = ipv6ToBigInt("2001:db8:ffff:ffff:ffff:ffff:ffff:ffff");
const IPV6_UNIQUE_LOCAL_START = ipv6ToBigInt("fc00::");
const IPV6_UNIQUE_LOCAL_END = ipv6ToBigInt("fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff");
const IPV6_LINK_LOCAL_START = ipv6ToBigInt("fe80::");
const IPV6_LINK_LOCAL_END = ipv6ToBigInt("febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff");
const IPV6_MULTICAST_START = ipv6ToBigInt("ff00::");
const IPV6_MULTICAST_END = ipv6ToBigInt("ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff");

function nowIso(): string {
  return new Date().toISOString();
}

/**
 * Returns an ISO timestamp that is strictly greater than `previous`.
 *
 * Token invalidation on rotation relies on `updated_at` changing so that
 * access tokens issued before the rotation (which embed the prior
 * `credentialUpdatedAt`) stop matching. Because `nowIso()` only has
 * millisecond resolution, a rotation happening in the same millisecond as the
 * previous update would otherwise reuse the same timestamp and leave the old
 * credential valid. Advancing by one millisecond guarantees invalidation.
 *
 * @param previous - The current ISO timestamp that the result must exceed.
 * @returns An ISO timestamp strictly greater than `previous`.
 */
function advanceIsoTimestamp(previous: string): string {
  const previousMs = new Date(previous).getTime();
  const nowMs = Date.now();
  const nextMs = Number.isFinite(previousMs) && nowMs <= previousMs ? previousMs + 1 : nowMs;

  return new Date(nextMs).toISOString();
}

function nowEpochSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function createClientId(kind: "application" | "applicationAdmin"): string {
  return createId(kind === "application" ? "appcli" : "admcli");
}

function ipv4ToInteger(address: string): number {
  const octets = address.split(".").map((part) => Number(part));
  if (
    octets.length !== 4 ||
    octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)
  ) {
    throw new Error(`Invalid IPv4 address: ${address}`);
  }

  return octets[0] * 256 ** 3 + octets[1] * 256 ** 2 + octets[2] * 256 + octets[3];
}

function expandIpv6Address(address: string): string[] {
  const [head, tail = ""] = address.toLowerCase().split("::");
  const headParts = head ? head.split(":").filter(Boolean) : [];
  const tailParts = tail ? tail.split(":").filter(Boolean) : [];
  const missingGroups = 8 - (headParts.length + tailParts.length);

  if (missingGroups < 0) {
    throw new Error(`Invalid IPv6 address: ${address}`);
  }

  return [...headParts, ...Array.from({ length: missingGroups }, () => "0"), ...tailParts];
}

function ipv6ToBigInt(address: string): bigint {
  return expandIpv6Address(address).reduce(
    (result, part) => (result << 16n) + BigInt(`0x${part || "0"}`),
    0n,
  );
}

function isIpv4MappedIpv6(address: string): boolean {
  return address.toLowerCase().startsWith("::ffff:");
}

function getMappedIpv4Address(address: string): string {
  return address.slice(address.lastIndexOf(":") + 1);
}

function isIpv4Blocked(address: string): boolean {
  const value = ipv4ToInteger(address);
  return BLOCKED_IPV4_RANGES.some(([start, end]) => value >= start && value <= end);
}

function isIpv6Blocked(address: string): boolean {
  if (isIpv4MappedIpv6(address)) {
    return isIpv4Blocked(getMappedIpv4Address(address));
  }

  const value = ipv6ToBigInt(address);
  return (
    value === IPV6_UNSPECIFIED ||
    value === IPV6_LOOPBACK ||
    (value >= IPV6_DOCUMENTATION_START && value <= IPV6_DOCUMENTATION_END) ||
    (value >= IPV6_UNIQUE_LOCAL_START && value <= IPV6_UNIQUE_LOCAL_END) ||
    (value >= IPV6_LINK_LOCAL_START && value <= IPV6_LINK_LOCAL_END) ||
    (value >= IPV6_MULTICAST_START && value <= IPV6_MULTICAST_END)
  );
}

/**
 * Guards against SSRF by asserting that a resolved SMTP host address is publicly routable.
 *
 * Blocks all loopback, private, link-local, documentation, and multicast ranges for
 * both IPv4 and IPv6, including IPv4-mapped IPv6 addresses (`::ffff:x.x.x.x`). Called
 * for every address returned by DNS before a transport connection is opened.
 *
 * @param address - A resolved IP address string (IPv4 dotted-decimal or IPv6 colon notation).
 * @param family - The IP family as returned by DNS lookup: `4` for IPv4, `6` for IPv6.
 * @throws {Error} If the resolved address falls within a non-globally-routable IP range.
 */
export function assertSafeResolvedAddress(address: string, family: number): void {
  if (family === 4 && isIpv4Blocked(address)) {
    throw new Error(`Non-global SMTP target is not allowed: ${address}`);
  }

  if (family === 6 && isIpv6Blocked(address)) {
    throw new Error(`Non-global SMTP target is not allowed: ${address}`);
  }
}

function databaseAll(sql: string, ...parameters: Array<null | number | string>): DatabaseRecord[] {
  const statement = getDatabase().prepare(sql);

  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- better-sqlite3 returns `unknown`; rows are shaped as string/number/null columns.
  return statement.all(...parameters) as DatabaseRecord[];
}

function databaseGet(
  sql: string,
  ...parameters: Array<null | number | string>
): DatabaseRecord | undefined {
  const statement = getDatabase().prepare(sql);

  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- better-sqlite3 returns `unknown`; rows are shaped as string/number/null columns.
  return statement.get(...parameters) as DatabaseRecord | undefined;
}

function databaseRun(sql: string, ...parameters: Array<null | number | string>): void {
  getDatabase()
    .prepare(sql)
    .run(...parameters);
}

// Single untyped JSON boundary. `JSON.parse` returns `any`; funneling every DB
// column parse through this helper keeps the `any` contained here and hands
// callers an `unknown` they must narrow with Zod before use.
function parseJson(value: string): unknown {
  return JSON.parse(value);
}

function appendNotDeletedClause(clauses: string[]): string[] {
  return ["deleted_at IS NULL", ...clauses];
}

// Binds two parameters, the retry gate and the schedule gate. Callers must pass the same
// captured instant for both. The status list comes first and is logically redundant: it
// lets SQLite search an index by status instead of reading the late columns of every row.
function isJobDueConditionSql(alias = ""): string {
  const prefix = alias.length > 0 ? `${alias}.` : "";

  return `(
    ${prefix}status IN ('queued', 'retry_scheduled')
    AND (
      ${prefix}status = 'queued'
      OR (${prefix}status = 'retry_scheduled' AND ${prefix}next_retry_at IS NOT NULL AND ${prefix}next_retry_at <= ?)
    )
    AND (${prefix}scheduled_at IS NULL OR ${prefix}scheduled_at <= ?)
  )`;
}

function mapApplicationAdmin(record: DatabaseRecord): ApplicationAdmin {
  return {
    createdAt: String(record.created_at),
    id: String(record.id),
    label: String(record.label),
    updatedAt: String(record.updated_at),
  };
}

function mapApplication(record: DatabaseRecord): Application {
  return {
    applicationAdminId: String(record.application_admin_id),
    createdAt: String(record.created_at),
    id: String(record.id),
    label: String(record.label),
    updatedAt: String(record.updated_at),
  };
}

function mapSmtpConfigView(record: DatabaseRecord): SmtpConfigView {
  return {
    applicationAdminId: String(record.application_admin_id),
    applicationId: String(record.application_id),
    applicationLabel: String(record.application_label),
    connectionTimeoutMs: Number(record.connection_timeout_ms),
    createdAt: String(record.created_at),
    defaultFromAddress: String(record.default_from_address),
    disabledAt: record.disabled_at ? String(record.disabled_at) : undefined,
    greetingTimeoutMs: Number(record.greeting_timeout_ms),
    hasPassword: Number(record.has_password) > 0,
    host: String(record.host),
    id: String(record.id),
    lockedAt: record.locked_at ? String(record.locked_at) : undefined,
    minTlsVersion: tlsVersionSchema.parse(record.min_tls_version),
    name: String(record.name),
    port: Number(record.port),
    requireTls: Number(record.require_tls) > 0,
    secure: Number(record.secure) > 0,
    sendRateLimitPerMinute: Number(record.send_rate_limit_per_minute),
    socketTimeoutMs: Number(record.socket_timeout_ms),
    updatedAt: String(record.updated_at),
    username: String(record.username),
  };
}

function mapApplicationToken(record: DatabaseRecord): ApplicationToken {
  return {
    applicationId: String(record.application_id),
    clientId: String(record.client_id),
    configId: record.config_id ? String(record.config_id) : undefined,
    createdAt: String(record.created_at),
    id: String(record.id),
    kind: "application",
    label: String(record.label),
    lastUsedAt: record.last_used_at ? String(record.last_used_at) : undefined,
    revokedAt: record.revoked_at ? String(record.revoked_at) : undefined,
    scopes: storedTokenScopesSchema.parse(parseJson(String(record.scopes_json))),
    updatedAt: String(record.updated_at),
  };
}

function mapApplicationAdminToken(record: DatabaseRecord): ApplicationAdminToken {
  return {
    applicationAdminId: String(record.application_admin_id),
    clientId: String(record.client_id),
    createdAt: String(record.created_at),
    id: String(record.id),
    kind: "applicationAdmin",
    label: String(record.label),
    lastUsedAt: record.last_used_at ? String(record.last_used_at) : undefined,
    revokedAt: record.revoked_at ? String(record.revoked_at) : undefined,
    scopes: storedTokenScopesSchema.parse(parseJson(String(record.scopes_json))),
    updatedAt: String(record.updated_at),
  };
}

function mapMailJob(record: DatabaseRecord): MailJob {
  return {
    acceptedAt: record.accepted_at ? String(record.accepted_at) : undefined,
    applicationId: String(record.application_id),
    attachments: storedAttachmentsSchema.parse(parseJson(String(record.attachments_json))),
    configId: String(record.config_id),
    createdAt: String(record.created_at),
    deletedAt: record.deleted_at ? String(record.deleted_at) : undefined,
    deliveryMode: deliveryModeSchema.parse(record.delivery_mode),
    errorCategory: record.error_category
      ? mailerErrorCategorySchema.parse(record.error_category)
      : undefined,
    errorCode: record.error_code ? String(record.error_code) : undefined,
    errorPermanent:
      record.error_permanent === null ? undefined : Number(record.error_permanent) > 0,
    from: String(record.from_address),
    headers: storedHeadersSchema.parse(parseJson(String(record.headers_json))),
    html: String(record.html),
    id: String(record.id),
    idempotencyKey: record.idempotency_key ? String(record.idempotency_key) : undefined,
    lastError: record.last_error ? String(record.last_error) : undefined,
    messageId: String(record.message_id),
    nextRetryAt: record.next_retry_at ? String(record.next_retry_at) : undefined,
    processingStartedAt: record.processing_started_at
      ? String(record.processing_started_at)
      : undefined,
    providerMessageId: record.provider_message_id ? String(record.provider_message_id) : undefined,
    providerResponseCode:
      record.provider_response_code === null ? undefined : Number(record.provider_response_code),
    retryCount: Number(record.retry_count),
    scheduledAt: record.scheduled_at ? String(record.scheduled_at) : undefined,
    sentAt: record.sent_at ? String(record.sent_at) : undefined,
    status: mailJobStatusSchema.parse(record.status),
    subject: String(record.subject),
    text: String(record.text_body),
    to: String(record.to_address),
    tokenId: record.token_id ? String(record.token_id) : undefined,
    tokenKind: record.token_kind ? tokenKindSchema.parse(record.token_kind) : undefined,
    updatedAt: String(record.updated_at),
  };
}

function mapAttachmentStatusMetadata(attachment: {
  cid?: string;
  contentDisposition: "attachment" | "inline";
  contentType: string;
  filename: string;
}): MailAttachmentStatusMetadata {
  return {
    cid: attachment.cid,
    contentDisposition: attachment.contentDisposition,
    contentType: attachment.contentType,
    filename: attachment.filename,
  };
}

function mapMailJobStatusView(record: DatabaseRecord): MailJobStatusView {
  return {
    acceptedAt: record.accepted_at ? String(record.accepted_at) : undefined,
    applicationId: String(record.application_id),
    attachments: storedAttachmentsSchema
      .parse(parseJson(String(record.attachments_json)))
      .map(mapAttachmentStatusMetadata),
    configId: String(record.config_id),
    createdAt: String(record.created_at),
    deletedAt: record.deleted_at ? String(record.deleted_at) : undefined,
    deliveryMode: deliveryModeSchema.parse(record.delivery_mode),
    errorCategory: record.error_category
      ? mailerErrorCategorySchema.parse(record.error_category)
      : undefined,
    errorCode: record.error_code ? String(record.error_code) : undefined,
    errorPermanent:
      record.error_permanent === null ? undefined : Number(record.error_permanent) > 0,
    from: String(record.from_address),
    id: String(record.id),
    idempotencyKey: record.idempotency_key ? String(record.idempotency_key) : undefined,
    lastError: record.last_error ? String(record.last_error) : undefined,
    messageId: String(record.message_id),
    nextRetryAt: record.next_retry_at ? String(record.next_retry_at) : undefined,
    processingStartedAt: record.processing_started_at
      ? String(record.processing_started_at)
      : undefined,
    providerMessageId: record.provider_message_id ? String(record.provider_message_id) : undefined,
    providerResponseCode:
      record.provider_response_code === null ? undefined : Number(record.provider_response_code),
    retryCount: Number(record.retry_count),
    scheduledAt: record.scheduled_at ? String(record.scheduled_at) : undefined,
    sentAt: record.sent_at ? String(record.sent_at) : undefined,
    status: mailJobStatusSchema.parse(record.status),
    subject: String(record.subject),
    to: String(record.to_address),
    tokenId: record.token_id ? String(record.token_id) : undefined,
    tokenKind: record.token_kind ? tokenKindSchema.parse(record.token_kind) : undefined,
    updatedAt: String(record.updated_at),
  };
}

function unknownDeliveryStatus(jobId: string): DeliveryStatusResult {
  return {
    deliveryStatus: "unknown",
    failureCategory: "expired_or_unknown",
    failureReason: "The job is unknown, expired, deleted or already purged by retention.",
    jobId,
    terminal: true,
  };
}

/** Internal facts that complete the delivery projection of a job but are not part of its view. */
type JobDeliveryFacts = {
  relayRefusedSender: boolean;
  smtpDelivery?: SmtpDelivery;
};

/**
 * Batch-loads the stored failure stages and the tracked SMTP delivery outcomes.
 *
 * @param jobIds - The jobs to project.
 * @returns A lookup that returns the facts of one of these jobs.
 */
function loadJobDeliveryFacts(jobIds: string[]): (jobId: string) => JobDeliveryFacts {
  const uniqueJobIds = [...new Set(jobIds)];
  const smtpDeliveries = loadSmtpDeliveries(uniqueJobIds);
  const refusedSenderJobIds = new Set(
    databaseAll(
      `SELECT id FROM mail_jobs
      WHERE error_stage = ? AND id IN (${uniqueJobIds.map(() => "?").join(", ")})`,
      ENVELOPE_SENDER_STAGE,
      ...uniqueJobIds,
    ).map((record) => String(record.id)),
  );

  return (jobId) => ({
    relayRefusedSender: refusedSenderJobIds.has(jobId),
    smtpDelivery: smtpDeliveries.get(jobId),
  });
}

function getFailureCategory(
  job: MailJobStatusView,
  relayRefusedSender: boolean,
): DeliveryFailureCategory | undefined {
  if (job.status === "delivery_uncertain") {
    return "delivery_uncertain";
  }

  if (job.status !== "failed") {
    return undefined;
  }

  if (job.errorCode === recipientSuppressedCode) {
    return recipientSuppressedCode;
  }

  // The reply code alone cannot tell a refused bounce address from a refused recipient.
  if (relayRefusedSender) {
    return "relay_rejection";
  }

  const providerResponseCode = job.providerResponseCode;

  if (providerResponseCode === 550) {
    return "unknown_recipient";
  }

  if (providerResponseCode === 551 || providerResponseCode === 552) {
    return "mailbox_unavailable";
  }

  if (providerResponseCode === 553 || providerResponseCode === 554) {
    return "relay_rejection";
  }

  if (providerResponseCode !== undefined && providerResponseCode >= 500) {
    return "provider_rejection";
  }

  if (
    job.errorCategory === "auth" ||
    job.errorCategory === "config" ||
    job.errorCategory === "tls"
  ) {
    return "provider_rejection";
  }

  return undefined;
}

function getDeliveryStatus(
  job: MailJobStatusView,
  failureCategory: DeliveryFailureCategory | undefined,
): DeliveryStatus {
  switch (job.status) {
    case "cancelled": {
      return "cancelled";
    }
    case "delivery_uncertain": {
      return "permanently_failed";
    }
    case "failed": {
      return failureCategory === "unknown_recipient" || failureCategory === "mailbox_unavailable"
        ? "bounced"
        : failureCategory === "relay_rejection" || failureCategory === "provider_rejection"
          ? "rejected"
          : "permanently_failed";
    }
    case "paused":
    case "queued": {
      return "queued";
    }
    case "processing": {
      return "processing";
    }
    case "retry_scheduled": {
      return "retrying";
    }
    case "sent": {
      return "delivered";
    }
  }
}

function isDeliveryStatusTerminal(deliveryStatus: DeliveryStatus): boolean {
  return [
    "bounced",
    "cancelled",
    "delivered",
    "expired",
    "permanently_failed",
    "rejected",
    "unknown",
  ].includes(deliveryStatus);
}

// Callers must authorize the job before this projection decodes the recipient data.
function mapJobDeliveryStatus(
  job: MailJobStatusView,
  record: DatabaseRecord,
  facts: JobDeliveryFacts = loadJobDeliveryFacts([job.id])(job.id),
): DeliveryStatusResult {
  const stored = readStoredDelivery(record);
  const recipientOutcomes = stored.kind === "structured" ? stored.delivery.recipients : undefined;
  const failureCategory = getFailureCategory(job, facts.relayRefusedSender);
  // A partly accepted message was neither bounced nor rejected as a whole, even when the
  // remaining recipients failed for an aggregate cause such as authentication.
  const isPartlyAcceptedFailure =
    job.status === "failed" && hasAcceptedRecipient(recipientOutcomes ?? []);
  const deliveryStatus = isPartlyAcceptedFailure
    ? "permanently_failed"
    : getDeliveryStatus(job, failureCategory);

  return {
    deliveryStatus,
    errorCode: job.errorCode,
    failureCategory,
    failureReason: job.lastError,
    jobId: job.id,
    jobStatus: job.status,
    nextRetryAt: job.nextRetryAt,
    providerMessageId: job.providerMessageId,
    providerResponseCode: job.providerResponseCode,
    ...(recipientOutcomes ? { recipientOutcomes } : {}),
    retryCount: job.retryCount,
    scheduledAt: job.scheduledAt,
    sentAt: job.sentAt,
    smtpDelivery: facts.smtpDelivery,
    terminal: isDeliveryStatusTerminal(deliveryStatus),
    updatedAt: job.updatedAt,
  };
}

function hasAcceptedRecipient(recipients: RecipientOutcome[]): boolean {
  return recipients.some((recipient) => recipient.status === "accepted");
}

function isDashboardTestJob(jobId: string): boolean {
  return databaseGet("SELECT 1 FROM dashboard_test_attempts WHERE job_id = ?", jobId) !== undefined;
}

function canTokenAccessJobStatusView(
  authToken: AuthenticatedToken,
  job: MailJobStatusView,
): boolean {
  if (isDashboardTestJob(job.id)) {
    return false;
  }

  if (authToken.kind === "application") {
    return job.applicationId === authToken.applicationId;
  }

  return getApplicationById(job.applicationId).applicationAdminId === authToken.applicationAdminId;
}

function getJobStatusViewRecord(jobId: string): DatabaseRecord | undefined {
  return databaseGet(
    `SELECT
      id,
      application_id,
      config_id,
      token_id,
      token_kind,
      idempotency_key,
      message_id,
      from_address,
      to_address,
      subject,
      attachments_json,
      status,
      delivery_mode,
      retry_count,
      next_retry_at,
      scheduled_at,
      last_error,
      error_category,
      error_permanent,
      error_code,
      provider_response_code,
      provider_message_id,
      created_at,
      updated_at,
      accepted_at,
      processing_started_at,
      sent_at,
      deleted_at,
      addressing_json,
      recipient_outcomes_json
    FROM mail_jobs
    WHERE id = ?
      AND deleted_at IS NULL`,
    jobId,
  );
}

function listJobStatusViewRecordsByIds(
  jobIds: string[],
): Map<string, { job: MailJobStatusView; record: DatabaseRecord }> {
  const uniqueJobIds = [...new Set(jobIds)];

  if (uniqueJobIds.length === 0) {
    return new Map();
  }

  const placeholders = uniqueJobIds.map(() => "?").join(", ");
  const records = databaseAll(
    `SELECT
      id,
      application_id,
      config_id,
      token_id,
      token_kind,
      idempotency_key,
      message_id,
      from_address,
      to_address,
      subject,
      attachments_json,
      status,
      delivery_mode,
      retry_count,
      next_retry_at,
      scheduled_at,
      last_error,
      error_category,
      error_permanent,
      error_code,
      provider_response_code,
      provider_message_id,
      created_at,
      updated_at,
      accepted_at,
      processing_started_at,
      sent_at,
      deleted_at,
      addressing_json,
      recipient_outcomes_json
    FROM mail_jobs
    WHERE deleted_at IS NULL
      AND id IN (${placeholders})`,
    ...uniqueJobIds,
  );

  return new Map(
    records.map((record) => [String(record.id), { job: mapMailJobStatusView(record), record }]),
  );
}

function getTokenRetentionPolicy(
  tokenId: string,
  tokenKind: "application" | "applicationAdmin",
): TokenRetentionPolicy {
  const record =
    tokenKind === "application"
      ? databaseGet(
          `SELECT
            retain_attachments_days,
            retain_error_details_days,
            retain_failed_jobs_days,
            retain_sent_jobs_days
          FROM application_tokens
          WHERE id = ?`,
          tokenId,
        )
      : databaseGet(
          `SELECT
            retain_attachments_days,
            retain_error_details_days,
            retain_failed_jobs_days,
            retain_sent_jobs_days
          FROM application_admin_tokens
          WHERE id = ?`,
          tokenId,
        );

  if (!record) {
    throw new Error("Token retention policy not found");
  }

  return {
    retainAttachmentsDays: Number(record.retain_attachments_days),
    retainErrorDetailsDays: Number(record.retain_error_details_days),
    retainFailedJobsDays: Number(record.retain_failed_jobs_days),
    retainSentJobsDays: Number(record.retain_sent_jobs_days),
  };
}

function calculateRetentionCutoff(now: Date, retainDays: number): string {
  return new Date(now.getTime() - retainDays * 24 * 60 * 60 * 1000).toISOString();
}

/**
 * Enforces per-token retention policies on mail jobs in a single database transaction.
 *
 * Executes three operations in order:
 * 1. **Purge** — removes the rows of terminal jobs past their retention window, including
 *    soft-deleted ones.
 * 2. **Attachment redaction** — replaces `attachments_json` with `'[]'` for eligible jobs.
 * 3. **Error detail redaction** — nullifies `last_error` and related error columns and
 *    removes the SMTP codes of individual recipients, also on soft-deleted jobs.
 *
 * Redaction leaves `updated_at` unchanged, because the retention window of unsent jobs
 * starts there.
 *
 * Counts are captured before purging so jobs that are both redacted and purged in the
 * same sweep still appear in the redaction totals, matching the previous per-row semantics.
 *
 * @param now - ISO timestamp used as the reference point for all cutoff calculations.
 * @returns Counts of purged jobs, redacted attachment rows, and redacted error-detail rows.
 */
export function applyJobRetention(now = nowIso()): {
  purgedJobs: number;
  redactedAttachments: number;
  redactedErrorDetails: number;
} {
  const database = getDatabase();

  const attachmentCondition = `
    deleted_at IS NULL
    AND status IN ('cancelled', 'delivery_uncertain', 'failed', 'sent')
    AND attachments_json <> '[]'
    AND ${JOB_TERMINAL_AT_SQL} <= ${retentionCutoffSql("retain_attachments_days")}`;

  // CASE fixes the evaluation order, so an unreadable value never reaches json_each.
  const hasRecipientCodes = `
    CASE WHEN json_valid(recipient_outcomes_json) THEN EXISTS (
      SELECT 1 FROM json_each(recipient_outcomes_json)
      WHERE CASE WHEN type = 'object' THEN json_extract(value, '$.smtpCode') END IS NOT NULL
    ) ELSE 0 END`;

  const errorCondition = `
    status IN ('cancelled', 'delivery_uncertain', 'failed')
    AND ((last_error IS NOT NULL AND last_error <> '') OR ${hasRecipientCodes})
    AND ${JOB_TERMINAL_AT_SQL} <= ${retentionCutoffSql("retain_error_details_days")}`;

  const applyRetention = database.transaction((nowValue: string) => {
    const parameters = { now: nowValue };

    // Counts are captured against the original row set so that jobs which are both
    // redacted and purged in the same sweep still count as redacted, matching the
    // previous per-row loop semantics exactly.
    const attachmentCountRow = database
      .prepare(`SELECT COUNT(*) AS count FROM mail_jobs WHERE ${attachmentCondition}`)
      .get(parameters);
    const errorCountRow = database
      .prepare(`SELECT COUNT(*) AS count FROM mail_jobs WHERE ${errorCondition}`)
      .get(parameters);
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- COUNT(*) AS count always yields a numeric column.
    const redactedAttachments = (attachmentCountRow as undefined | { count?: number })?.count ?? 0;
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- COUNT(*) AS count always yields a numeric column.
    const redactedErrorDetails = (errorCountRow as undefined | { count?: number })?.count ?? 0;

    // Purge after counting and before redacting, so expired rows are counted above but
    // not rewritten below.
    const purgeResult = database
      .prepare(`DELETE FROM mail_jobs WHERE ${JOB_EXPIRED_SQL}`)
      .run(parameters);
    const purgedJobs = purgeResult.changes;

    // A single UPDATE evaluates both redaction branches against the pre-update row.
    database
      .prepare(
        `UPDATE mail_jobs
        SET
          attachments_json = CASE WHEN (${attachmentCondition}) THEN '[]' ELSE attachments_json END,
          last_error = CASE WHEN (${errorCondition}) THEN NULL ELSE last_error END,
          error_category = CASE WHEN (${errorCondition}) THEN NULL ELSE error_category END,
          error_permanent = CASE WHEN (${errorCondition}) THEN NULL ELSE error_permanent END,
          error_code = CASE WHEN (${errorCondition}) AND error_code IS NOT 'recipient_suppressed' THEN NULL ELSE error_code END,
          provider_response_code = CASE WHEN (${errorCondition}) THEN NULL ELSE provider_response_code END,
          error_stage = CASE WHEN (${errorCondition}) THEN NULL ELSE error_stage END,
          recipient_outcomes_json = CASE WHEN (${errorCondition}) AND ${hasRecipientCodes} THEN (
            SELECT json_group_array(json(
              CASE WHEN type = 'object' THEN json_remove(value, '$.smtpCode') ELSE json_quote(value) END
            ))
            FROM json_each(recipient_outcomes_json)
          ) ELSE recipient_outcomes_json END
        WHERE (${attachmentCondition}) OR (${errorCondition})`,
      )
      .run(parameters);

    return { purgedJobs, redactedAttachments, redactedErrorDetails };
  });

  return applyRetention(now);
}

const MAX_REASON_MESSAGE_LENGTH = 500;
const MAX_REQUEST_PATH_LENGTH = 2_048;
const MAX_DETAILS_JSON_LENGTH = 2_000;

type RecordApiFailureInput = {
  applicationId?: string;
  clientId?: string;
  details?: Record<string, unknown>;
  httpStatus: number;
  reasonCategory: ApiFailureReason;
  reasonMessage: string;
  requestMethod: string;
  requestPath: string;
  tokenId?: string;
  tokenKind?: "application" | "applicationAdmin";
};

function truncateString(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : value.slice(0, maxLength);
}

/** Key appended as the last property of failure details that had to be shortened. */
const DETAILS_TRUNCATED_KEY = "detailsTruncated";
const TRUNCATED_DETAILS_FALLBACK_JSON = JSON.stringify({ [DETAILS_TRUNCATED_KEY]: true });

type DetailsScalar = boolean | null | number | string;
type DetailsEntry = readonly [key: string, value: DetailsScalar | DetailsScalar[]];

function isDetailsScalar(value: unknown): value is DetailsScalar {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  );
}

/**
 * Cuts `value` to at most `maxLength` UTF-16 units without splitting a surrogate pair.
 *
 * @param value - String to shorten.
 * @param maxLength - Maximum number of UTF-16 code units to keep.
 * @returns The unchanged string, or its longest prefix within `maxLength` that does not end inside a surrogate pair.
 */
function truncateWithoutSplittingSurrogates(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }

  let end = maxLength;
  const lastKept = value.charCodeAt(end - 1);
  const firstDropped = value.charCodeAt(end);
  if (
    lastKept >= 0xd8_00 &&
    lastKept <= 0xdb_ff &&
    firstDropped >= 0xdc_00 &&
    firstDropped <= 0xdf_ff
  ) {
    end -= 1;
  }

  return value.slice(0, end);
}

/**
 * Binary search over a monotonic predicate (true up to a threshold, false above it).
 *
 * @param low - Smallest candidate value.
 * @param high - Largest candidate value.
 * @param fits - Monotonic predicate tested for each probed value.
 * @returns The largest value in `[low, high]` for which `fits` holds, or `low` when no value fits.
 */
function findLargestFitting(low: number, high: number, fits: (value: number) => boolean): number {
  let best = low;
  let lower = low;
  let upper = high;

  while (lower <= upper) {
    const middle = lower + Math.floor((upper - lower) / 2);
    if (fits(middle)) {
      best = middle;
      lower = middle + 1;
    } else {
      upper = middle - 1;
    }
  }

  return best;
}

const DETAILS_TRUNCATED_ENTRY: DetailsEntry = [DETAILS_TRUNCATED_KEY, true];

function serializeTruncatedDetails(entries: readonly DetailsEntry[]): string {
  return JSON.stringify(Object.fromEntries([...entries, DETAILS_TRUNCATED_ENTRY]));
}

function fitsDetailsLimit(json: string): boolean {
  return json.length <= MAX_DETAILS_JSON_LENGTH;
}

function leadingScalars(items: readonly unknown[]): DetailsScalar[] {
  const scalars: DetailsScalar[] = [];
  for (const item of items) {
    if (!isDetailsScalar(item)) {
      break;
    }
    scalars.push(item);
  }
  return scalars;
}

/**
 * Reduces normalized details to a flat record for truncation.
 *
 * @param details - Normalized (JSON round-tripped) failure details.
 * @returns Entries holding scalar values and arrays cut before their first non-scalar entry; nested values and the reserved marker key are dropped.
 */
function flattenDetails(details: Record<string, unknown>): DetailsEntry[] {
  const entries: DetailsEntry[] = [];

  for (const [key, value] of Object.entries(details)) {
    if (key === DETAILS_TRUNCATED_KEY) {
      continue;
    }

    if (isDetailsScalar(value)) {
      entries.push([key, value]);
    } else if (Array.isArray(value)) {
      entries.push([key, leadingScalars(value)]);
    }
  }

  return entries;
}

function limitArrayEntries(entries: readonly DetailsEntry[], maxEntries: number): DetailsEntry[] {
  return entries.map(([key, value]) => [
    key,
    Array.isArray(value) ? value.slice(0, maxEntries) : value,
  ]);
}

function capStringValues(entries: readonly DetailsEntry[], maxLength: number): DetailsEntry[] {
  const cap = (value: DetailsScalar): DetailsScalar =>
    typeof value === "string" ? truncateWithoutSplittingSurrogates(value, maxLength) : value;

  return entries.map(([key, value]) => [
    key,
    Array.isArray(value) ? value.map((item) => cap(item)) : cap(value),
  ]);
}

function longestArrayLength(entries: readonly DetailsEntry[]): number {
  let longest = 0;
  for (const [, value] of entries) {
    if (Array.isArray(value)) {
      longest = Math.max(longest, value.length);
    }
  }
  return longest;
}

function longestStringLength(entries: readonly DetailsEntry[]): number {
  let longest = 0;
  for (const [, value] of entries) {
    for (const item of Array.isArray(value) ? value : [value]) {
      if (typeof item === "string") {
        longest = Math.max(longest, item.length);
      }
    }
  }
  return longest;
}

/**
 * Serializes failure details to JSON of at most `MAX_DETAILS_JSON_LENGTH` characters.
 *
 * Details within the limit are stored as `JSON.stringify(details)`. Oversized details
 * are treated as a flat record and shortened step by step until they fit: nested values
 * are dropped, strings are pre-capped, then binary searches find a shared array entry
 * count (at least one), a shared string length, and the number of leading keys to keep.
 * The result is always a JSON object ending in `detailsTruncated: true`; if nothing
 * else fits, only that marker is stored.
 *
 * @param details - Failure details as passed to `recordApiFailure`.
 * @returns JSON text of at most `MAX_DETAILS_JSON_LENGTH` characters.
 */
function boundDetailsJson(details: Record<string, unknown>): string {
  const serialized = JSON.stringify(details);
  if (fitsDetailsLimit(serialized)) {
    return serialized;
  }

  // The normalized form drops `undefined` values and resolves `toJSON`.
  const normalized: unknown = JSON.parse(serialized);
  if (!normalized || typeof normalized !== "object" || Array.isArray(normalized)) {
    return TRUNCATED_DETAILS_FALLBACK_JSON;
  }

  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- Guarded above to a non-array object parsed from JSON.
  let entries = flattenDetails(normalized as Record<string, unknown>);
  let json = serializeTruncatedDetails(entries);
  if (fitsDetailsLimit(json)) {
    return json;
  }

  entries = capStringValues(entries, MAX_DETAILS_JSON_LENGTH);
  json = serializeTruncatedDetails(entries);
  if (fitsDetailsLimit(json)) {
    return json;
  }

  const maxArrayEntries = longestArrayLength(entries);
  if (maxArrayEntries > 1) {
    const current = entries;
    const keptEntries = findLargestFitting(1, maxArrayEntries, (count) =>
      fitsDetailsLimit(serializeTruncatedDetails(limitArrayEntries(current, count))),
    );
    entries = limitArrayEntries(entries, keptEntries);
    json = serializeTruncatedDetails(entries);
    if (fitsDetailsLimit(json)) {
      return json;
    }
  }

  const maxStringLength = longestStringLength(entries);
  if (maxStringLength > 0) {
    const current = entries;
    const stringCap = findLargestFitting(0, maxStringLength, (length) =>
      fitsDetailsLimit(serializeTruncatedDetails(capStringValues(current, length))),
    );
    entries = capStringValues(entries, stringCap);
    json = serializeTruncatedDetails(entries);
    if (fitsDetailsLimit(json)) {
      return json;
    }
  }

  const current = entries;
  const keptKeys = findLargestFitting(1, entries.length, (count) =>
    fitsDetailsLimit(serializeTruncatedDetails(current.slice(0, count))),
  );
  json = serializeTruncatedDetails(entries.slice(0, keptKeys));
  return fitsDetailsLimit(json) ? json : TRUNCATED_DETAILS_FALLBACK_JSON;
}

function mapApiRequestFailure(record: DatabaseRecord): ApiRequestFailure {
  const detailsRaw = record.details_json ? String(record.details_json) : null;
  let details: Record<string, unknown> | undefined;
  let detailsUnreadable: true | undefined;

  if (detailsRaw) {
    try {
      const parsed: unknown = JSON.parse(detailsRaw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- Guarded above to a non-array object; stored details are a flat record.
        details = parsed as Record<string, unknown>;
      } else {
        detailsUnreadable = true;
      }
    } catch {
      details = undefined;
      detailsUnreadable = true;
    }
  }

  return {
    applicationId: record.application_id ? String(record.application_id) : undefined,
    clientId: record.client_id ? String(record.client_id) : undefined,
    createdAt: String(record.created_at),
    details,
    detailsUnreadable,
    httpStatus: Number(record.http_status),
    id: String(record.id),
    reasonCategory: apiFailureReasonSchema.parse(record.reason_category),
    reasonMessage: String(record.reason_message),
    requestMethod: String(record.request_method),
    requestPath: String(record.request_path),
    tokenId: record.token_id ? String(record.token_id) : undefined,
    tokenKind: record.token_kind ? tokenKindSchema.parse(record.token_kind) : undefined,
  };
}

/**
 * Persists a structured record of an API request failure for audit and monitoring.
 *
 * Applies application-defined length limits before inserting (the columns themselves
 * are unbounded `TEXT`): `reasonMessage` and `requestPath` are cut to
 * `MAX_REASON_MESSAGE_LENGTH` and `MAX_REQUEST_PATH_LENGTH` characters, and `details`
 * is stored as JSON of at most `MAX_DETAILS_JSON_LENGTH` characters. Oversized details
 * are shortened to a valid JSON object (see `boundDetailsJson`) that ends with the
 * marker `detailsTruncated: true`, so readers can tell that context was omitted.
 *
 * @param input - Failure metadata including HTTP status, reason category, request context, and caller identity.
 * @param now - ISO timestamp for the `created_at` column. Defaults to the current time.
 */
export function recordApiFailure(input: RecordApiFailureInput, now = nowIso()): void {
  const detailsJson = input.details ? boundDetailsJson(input.details) : null;

  databaseRun(
    `INSERT INTO api_request_failures (
      id,
      created_at,
      http_status,
      request_method,
      request_path,
      reason_category,
      reason_message,
      client_id,
      token_id,
      token_kind,
      application_id,
      details_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    createId("apifail"),
    now,
    input.httpStatus,
    input.requestMethod,
    truncateString(input.requestPath, MAX_REQUEST_PATH_LENGTH),
    input.reasonCategory,
    truncateString(input.reasonMessage, MAX_REASON_MESSAGE_LENGTH),
    input.clientId ?? null,
    input.tokenId ?? null,
    input.tokenKind ?? null,
    input.applicationId ?? null,
    detailsJson,
  );
}

const DEFAULT_API_FAILURE_LIST_LIMIT = 100;

export function listApiFailures(filter: ListApiFailuresFilter = {}): ApiRequestFailure[] {
  const conditions: string[] = [];
  const parameters: Array<null | number | string> = [];

  if (filter.fromTimestamp) {
    conditions.push("created_at >= ?");
    parameters.push(filter.fromTimestamp);
  }

  if (filter.toTimestamp) {
    conditions.push("created_at <= ?");
    parameters.push(filter.toTimestamp);
  }

  if (filter.httpStatus !== undefined) {
    conditions.push("http_status = ?");
    parameters.push(filter.httpStatus);
  }

  if (filter.reasonCategory) {
    conditions.push("reason_category = ?");
    parameters.push(filter.reasonCategory);
  }

  if (filter.applicationId) {
    conditions.push("application_id = ?");
    parameters.push(filter.applicationId);
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const limit = filter.limit ?? DEFAULT_API_FAILURE_LIST_LIMIT;

  const rows = databaseAll(
    `SELECT
      id,
      created_at,
      http_status,
      request_method,
      request_path,
      reason_category,
      reason_message,
      client_id,
      token_id,
      token_kind,
      application_id,
      details_json
    FROM api_request_failures
    ${where}
    ORDER BY created_at DESC, id DESC
    LIMIT ?`,
    ...parameters,
    limit,
  );

  return rows.map(mapApiRequestFailure);
}

export function applyApiFailureRetention(
  retentionDays: number,
  now = nowIso(),
): { purgedFailures: number } {
  const cutoff = calculateRetentionCutoff(new Date(now), retentionDays);
  const before = databaseGet(
    "SELECT COUNT(*) AS count FROM api_request_failures WHERE created_at < ?",
    cutoff,
  );
  const purgedFailures = Number(before?.count ?? 0);

  if (purgedFailures > 0) {
    databaseRun("DELETE FROM api_request_failures WHERE created_at < ?", cutoff);
  }

  return { purgedFailures };
}

function assertApplicationAdminExists(applicationAdminId: string): void {
  const existing = databaseGet(
    "SELECT id FROM application_admins WHERE id = ?",
    applicationAdminId,
  );

  if (!existing) {
    throw new Error("Application admin not found");
  }
}

function assertApplicationExists(applicationId: string): void {
  const existing = databaseGet("SELECT id FROM applications WHERE id = ?", applicationId);

  if (!existing) {
    throw new Error("Application not found");
  }
}

function getApplicationRecord(applicationId: string): DatabaseRecord {
  const record = databaseGet(
    `SELECT id, application_admin_id, label, created_at, updated_at
    FROM applications
    WHERE id = ?`,
    applicationId,
  );

  if (!record) {
    throw new Error("Application not found");
  }

  return record;
}

function assertApplicationManagedByApplicationAdmin(
  applicationAdminId: string,
  applicationId: string,
): void {
  const application = getApplicationRecord(applicationId);

  if (String(application.application_admin_id) !== applicationAdminId) {
    throw new Error("Application admin cannot manage a foreign application");
  }
}

function getConfigRecord(configId: string): DatabaseRecord {
  const record = databaseGet(
    `SELECT
      smtp_configs.id,
      smtp_configs.application_id,
      smtp_configs.name,
      smtp_configs.host,
      smtp_configs.port,
      smtp_configs.username,
      smtp_configs.default_from_address,
      smtp_configs.password_encrypted,
      smtp_configs.secure,
      smtp_configs.require_tls,
      smtp_configs.min_tls_version,
      smtp_configs.connection_timeout_ms,
      smtp_configs.greeting_timeout_ms,
      smtp_configs.socket_timeout_ms,
      smtp_configs.send_rate_limit_per_minute,
      smtp_configs.disabled_at,
      smtp_configs.dashboard_revision,
      smtp_configs.locked_at,
      smtp_configs.created_at,
      smtp_configs.updated_at,
      applications.application_admin_id,
      applications.label AS application_label
    FROM smtp_configs
    INNER JOIN applications ON applications.id = smtp_configs.application_id
    WHERE smtp_configs.id = ?`,
    configId,
  );

  if (!record) {
    throw new Error("SMTP config not found");
  }

  return record;
}

function getApplicationConfigByApplicationId(applicationId: string): DatabaseRecord | undefined {
  return databaseGet(
    `SELECT
      smtp_configs.id,
      smtp_configs.application_id,
      smtp_configs.name,
      smtp_configs.host,
      smtp_configs.port,
      smtp_configs.username,
      smtp_configs.default_from_address,
      smtp_configs.password_encrypted,
      smtp_configs.secure,
      smtp_configs.require_tls,
      smtp_configs.min_tls_version,
      smtp_configs.connection_timeout_ms,
      smtp_configs.greeting_timeout_ms,
      smtp_configs.socket_timeout_ms,
      smtp_configs.send_rate_limit_per_minute,
      smtp_configs.disabled_at,
      smtp_configs.locked_at,
      smtp_configs.created_at,
      smtp_configs.updated_at,
      applications.application_admin_id,
      applications.label AS application_label
    FROM smtp_configs
    INNER JOIN applications ON applications.id = smtp_configs.application_id
    WHERE smtp_configs.application_id = ?`,
    applicationId,
  );
}

function readConfigSecret(configId: string): SmtpConfigSnapshot {
  const record = getConfigRecord(configId);

  if (!record.password_encrypted) {
    throw new Error("SMTP config password is not set");
  }

  return {
    ...mapSmtpConfigView({
      ...record,
      has_password: record.password_encrypted ? 1 : 0,
    }),
    password: decryptSecret(String(record.password_encrypted)),
    revision: Number(record.dashboard_revision),
  };
}

function getMailerTokenRecord(tokenId: string): DatabaseRecord {
  const applicationToken = databaseGet(
    `SELECT
      id,
      application_id,
      client_id,
      label,
      scopes_json,
      last_used_at,
      revoked_at,
      created_at,
      updated_at
    FROM application_tokens
    WHERE id = ?`,
    tokenId,
  );

  if (applicationToken) {
    return {
      ...applicationToken,
      config_id:
        getApplicationConfigByApplicationId(String(applicationToken.application_id))?.id ?? null,
      kind: "application",
    };
  }

  const adminToken = databaseGet(
    `SELECT
      id,
      application_admin_id,
      client_id,
      label,
      scopes_json,
      last_used_at,
      revoked_at,
      created_at,
      updated_at
    FROM application_admin_tokens
    WHERE id = ?`,
    tokenId,
  );

  if (adminToken) {
    return { ...adminToken, kind: "applicationAdmin" };
  }

  throw new Error("Token not found");
}

export function logAudit(
  actorType: "system" | ActorType,
  actorId: string,
  action: string,
  entityType: string,
  entityId: string,
  details: Record<string, unknown>,
): void {
  databaseRun(
    `INSERT INTO audit_logs (
      id,
      actor_type,
      actor_id,
      action,
      entity_type,
      entity_id,
      details_json,
      created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    createId("audit"),
    actorType,
    actorId,
    action,
    entityType,
    entityId,
    JSON.stringify(details),
    nowIso(),
  );
}

async function resolveSafeSmtpTargets(host: string): Promise<SmtpResolvedTarget[]> {
  const lookupResult = await lookupSmtpHost(host, { all: true });

  if (lookupResult.length === 0) {
    throw new Error(`SMTP host could not be resolved: ${host}`);
  }

  for (const entry of lookupResult) {
    assertSafeResolvedAddress(entry.address, entry.family);
  }

  return lookupResult.map((entry) => ({
    address: entry.address,
    family: entry.family,
  }));
}

/**
 * Internal sentinel thrown when a send attempt no longer owns its job: the guarded
 * handoff marker write or the fallback re-check matched no row because a recovery path,
 * a newer attempt or an operator already changed the job. It is never classified as a
 * mailer error and never leads to `sendMail`.
 */
class HandoffAbortedError extends Error {
  public constructor() {
    super("SMTP handoff aborted: the job is no longer owned by this attempt");
    this.name = "HandoffAbortedError";
  }
}

class SuppressedHandoffError extends HandoffAbortedError {
  public constructor() {
    super();
    this.name = "SuppressedHandoffError";
  }
}

/**
 * Resolves the SMTP host to safe targets and runs `operation` against them in order,
 * falling back to the next target only after a network-category failure.
 *
 * A {@link HandoffAbortedError} thrown by `operation` is rethrown immediately: it is
 * not classified, no further target is tried and no debug attempt is recorded.
 *
 * @param config - SMTP host and TLS settings used for resolution and debug output.
 * @param phase - Debug phase recorded for each target attempt.
 * @param operation - The verify or send operation to run against one resolved target.
 * @param canFallBack - Decides whether a failed network attempt can try another target.
 * @returns The operation's value with debug info, or the last error with debug info.
 * @throws {HandoffAbortedError} If `operation` reports that the attempt no longer owns its job.
 */
async function withResolvedSmtpTargets<T>(
  config: Pick<SmtpConfigSecret, "host" | "minTlsVersion" | "port" | "requireTls" | "secure">,
  phase: MailerDebugAttempt["phase"],
  operation: (target: SmtpResolvedTarget, hasFallback: boolean) => Promise<T>,
  canFallBack: (error: unknown) => boolean = () => true,
): Promise<
  | { debug: MailerDebugInfo; ok: true; value: T }
  | { debug?: MailerDebugInfo; error: unknown; ok: false }
> {
  let targets: SmtpResolvedTarget[];

  try {
    targets = await resolveSafeSmtpTargets(config.host);
  } catch (error) {
    return { error, ok: false };
  }

  const debug: MailerDebugInfo = {
    attempts: [],
    host: config.host,
    minTlsVersion: config.minTlsVersion,
    port: config.port,
    requireTls: config.requireTls,
    resolvedTargets: targets.map((target) => target.address),
    secure: config.secure,
  };

  for (let index = 0; index < targets.length; index += 1) {
    const target = targets[index];

    try {
      const value = await operation(target, index + 1 < targets.length);
      debug.attempts.push({
        address: target.address,
        family: target.family,
        outcome: "succeeded",
        phase,
      });
      return { debug, ok: true, value };
    } catch (error) {
      if (error instanceof HandoffAbortedError) {
        throw error;
      }

      const classified = classifyMailerError(error);
      debug.attempts.push({
        address: target.address,
        code: classified.code,
        family: target.family,
        message: classified.message,
        outcome: "failed",
        phase,
      });

      if (
        classified.category !== "network" ||
        index === targets.length - 1 ||
        !canFallBack(error)
      ) {
        return { debug, error, ok: false };
      }
    }
  }

  return {
    debug,
    error: new Error(`SMTP host could not be resolved: ${config.host}`),
    ok: false,
  };
}

function calculateRetryDelayMs(retryCount: number): number {
  return Math.min(60_000, 2_000 * 2 ** retryCount);
}

function classifyMailerError(error: unknown, debug?: MailerDebugInfo): MailerErrorResult {
  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- Nodemailer throws loosely typed errors; each field is accessed defensively below.
  const candidate = error as {
    code?: string;
    message?: string;
    responseCode?: number;
  };
  const message = sanitizeErrorMessage(candidate.message || "Unknown mailer error");
  const responseCode =
    typeof candidate.responseCode === "number" ? candidate.responseCode : undefined;

  // Authentication failures are terminal regardless of their SMTP response
  // code, so they take precedence over the generic response-code handling
  // below (an EAUTH error typically carries a 5xx code such as 535).
  if (candidate.code === "EAUTH") {
    return {
      category: "auth",
      code: candidate.code,
      debug,
      message,
      ok: false,
      permanent: true,
      providerResponseCode: responseCode,
    };
  }

  if (
    candidate.code === "ESOCKET" ||
    candidate.code === "ECONNECTION" ||
    candidate.code === "ETIMEDOUT"
  ) {
    return {
      category: "network",
      code: candidate.code,
      debug,
      message,
      ok: false,
      permanent: false,
      providerResponseCode: responseCode,
    };
  }

  if (candidate.code === "ETLS") {
    return {
      category: "tls",
      code: candidate.code,
      debug,
      message,
      ok: false,
      permanent: true,
      providerResponseCode: responseCode,
    };
  }

  // Server-side rejections (nodemailer EENVELOPE/EMESSAGE carry a numeric SMTP
  // responseCode). A 5xx reply is a final rejection (e.g. 550/553/501), so the
  // message is permanently undeliverable and must not be retried. A 4xx reply is
  // a temporary failure and should be retried.
  if (responseCode !== undefined && responseCode >= 400) {
    if (responseCode >= 500) {
      return {
        category: "content",
        code: candidate.code,
        debug,
        message,
        ok: false,
        permanent: true,
        providerResponseCode: responseCode,
      };
    }

    // Transient 4xx: 421 (service not available) is connection-oriented, while
    // 450/451/452 (mailbox busy, local error, out of storage) behave like rate
    // limiting.
    const transientCategory: MailerErrorCategory = responseCode === 421 ? "network" : "rate_limit";
    return {
      category: transientCategory,
      code: candidate.code,
      debug,
      message,
      ok: false,
      permanent: false,
      providerResponseCode: responseCode,
    };
  }

  // Envelope/message rejections without a numeric response code: classify as a
  // content error and retry, since there is no reliable permanence signal.
  if (candidate.code === "EENVELOPE" || candidate.code === "EMESSAGE") {
    return {
      category: "content",
      code: candidate.code,
      debug,
      message,
      ok: false,
      permanent: false,
      providerResponseCode: responseCode,
    };
  }

  return {
    category: "unknown",
    code: candidate.code,
    debug,
    message,
    ok: false,
    permanent: false,
    providerResponseCode: responseCode,
  };
}

function createTransportForConfig(
  config: SmtpConfigSecret,
  target: SmtpResolvedTarget,
  evidence?: SmtpEvidenceCollector,
) {
  return createMailerTransport({
    ...(evidence ? { logger: evidence.logger, transactionLog: true } : {}),
    auth: {
      pass: config.password,
      user: config.username,
    },
    connectionTimeout: config.connectionTimeoutMs,
    greetingTimeout: config.greetingTimeoutMs,
    host: target.address,
    port: config.port,
    requireTLS: config.requireTls,
    secure: config.secure,
    socketTimeout: config.socketTimeoutMs,
    tls: {
      minVersion: config.minTlsVersion,
      servername: isIP(config.host) === 0 ? config.host : undefined,
    },
  });
}

function writeJobEvent(jobId: string, status: string, details: Record<string, unknown>): void {
  databaseRun(
    "INSERT INTO job_events (id, job_id, status, details_json, created_at) VALUES (?, ?, ?, ?, ?)",
    createId("evt"),
    jobId,
    status,
    JSON.stringify(details),
    nowIso(),
  );
}

function validateApplicationScopes(scopes: TokenScope[]): void {
  if (scopes.some((scope) => ["manageApplications", "manageTokens"].includes(scope))) {
    throw new Error("Application tokens cannot include management scopes");
  }
}

function validateApplicationAdminScopes(scopes: TokenScope[]): void {
  if (scopes.includes("send")) {
    throw new Error("Application admin tokens cannot send mail directly");
  }

  if (scopes.includes("readConfig")) {
    throw new Error("Application admin tokens cannot read application SMTP configs directly");
  }
}

export function listApplicationAdmins(): ApplicationAdmin[] {
  return databaseAll(
    `SELECT id, label, created_at, updated_at
    FROM application_admins
    ORDER BY label ASC`,
  ).map(mapApplicationAdmin);
}

export function createApplicationAdmin(
  actorId: string,
  actorType: "systemAdmin" | ActorType,
  input: CreateApplicationAdminInput,
): ApplicationAdmin {
  const parsed = createApplicationAdminInputSchema.parse(input);
  const id = createId("appadm");
  const timestamp = nowIso();

  databaseRun(
    `INSERT INTO application_admins (id, label, created_at, updated_at)
    VALUES (?, ?, ?, ?)`,
    id,
    parsed.label,
    timestamp,
    timestamp,
  );

  logAudit(actorType, actorId, "application_admin.created", "application_admin", id, {});

  return getApplicationAdminById(id);
}

export function getApplicationAdminById(applicationAdminId: string): ApplicationAdmin {
  const record = databaseGet(
    `SELECT id, label, created_at, updated_at
    FROM application_admins
    WHERE id = ?`,
    applicationAdminId,
  );

  if (!record) {
    throw new Error("Application admin not found");
  }

  return mapApplicationAdmin(record);
}

export function listApplications(applicationAdminId?: string): Application[] {
  const records = applicationAdminId
    ? databaseAll(
        `SELECT id, application_admin_id, label, created_at, updated_at
        FROM applications
        WHERE application_admin_id = ?
        ORDER BY label ASC`,
        applicationAdminId,
      )
    : databaseAll(
        `SELECT id, application_admin_id, label, created_at, updated_at
        FROM applications
        ORDER BY label ASC`,
      );

  return records.map(mapApplication);
}

export function createApplication(
  actorId: string,
  actorType: "systemAdmin" | ActorType,
  input: CreateApplicationInput,
): Application {
  const parsed = createApplicationInputSchema.parse(input);
  assertApplicationAdminExists(parsed.applicationAdminId);
  const id = createId("app");
  const timestamp = nowIso();

  databaseRun(
    `INSERT INTO applications (id, application_admin_id, label, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?)`,
    id,
    parsed.applicationAdminId,
    parsed.label,
    timestamp,
    timestamp,
  );

  logAudit(actorType, actorId, "application.created", "application", id, {
    applicationAdminId: parsed.applicationAdminId,
  });

  return getApplicationById(id);
}

export function renameApplicationAdmin(
  actorId: string,
  actorType: "systemAdmin" | ActorType,
  input: RenameApplicationAdminInput,
): ApplicationAdmin {
  const parsed = renameApplicationAdminInputSchema.parse(input);
  const previous = getApplicationAdminById(parsed.applicationAdminId);
  const timestamp = nowIso();

  databaseRun(
    `UPDATE application_admins SET label = ?, updated_at = ? WHERE id = ?`,
    parsed.label,
    timestamp,
    parsed.applicationAdminId,
  );

  logAudit(
    actorType,
    actorId,
    "application_admin.renamed",
    "application_admin",
    parsed.applicationAdminId,
    { nextLabel: parsed.label, previousLabel: previous.label },
  );

  return getApplicationAdminById(parsed.applicationAdminId);
}

export function renameApplication(
  actorId: string,
  actorType: "systemAdmin" | ActorType,
  input: RenameApplicationInput,
): Application {
  const parsed = renameApplicationInputSchema.parse(input);
  const previous = getApplicationById(parsed.applicationId);
  const timestamp = nowIso();

  databaseRun(
    `UPDATE applications SET label = ?, updated_at = ? WHERE id = ?`,
    parsed.label,
    timestamp,
    parsed.applicationId,
  );

  logAudit(actorType, actorId, "application.renamed", "application", parsed.applicationId, {
    nextLabel: parsed.label,
    previousLabel: previous.label,
  });

  return getApplicationById(parsed.applicationId);
}

export function getApplicationById(applicationId: string): Application {
  return mapApplication(getApplicationRecord(applicationId));
}

export function listSmtpConfigs(
  filters: {
    applicationAdminId?: string;
    configId?: string;
  } = {},
): SmtpConfigView[] {
  const clauses = ["1 = 1"];
  const values: Array<null | number | string> = [];

  // Restrict to a single config (application tokens only ever see their own config).
  if (filters.configId) {
    clauses.push("smtp_configs.id = ?");
    values.push(filters.configId);
  }

  // Restrict to configs whose owning application belongs to the admin (application admin tokens).
  if (filters.applicationAdminId) {
    clauses.push("applications.application_admin_id = ?");
    values.push(filters.applicationAdminId);
  }

  return databaseAll(
    `SELECT
      smtp_configs.id,
      smtp_configs.application_id,
      smtp_configs.name,
      smtp_configs.host,
      smtp_configs.port,
      smtp_configs.username,
      smtp_configs.default_from_address,
      smtp_configs.password_encrypted,
      smtp_configs.secure,
      smtp_configs.require_tls,
      smtp_configs.min_tls_version,
      smtp_configs.connection_timeout_ms,
      smtp_configs.greeting_timeout_ms,
      smtp_configs.socket_timeout_ms,
      smtp_configs.send_rate_limit_per_minute,
      smtp_configs.disabled_at,
      smtp_configs.locked_at,
      smtp_configs.created_at,
      smtp_configs.updated_at,
      applications.application_admin_id,
      applications.label AS application_label,
      CASE WHEN smtp_configs.password_encrypted IS NULL THEN 0 ELSE 1 END AS has_password
    FROM smtp_configs
    INNER JOIN applications ON applications.id = smtp_configs.application_id
    WHERE ${clauses.join(" AND ")}
    ORDER BY applications.label ASC`,
    ...values,
  ).map(mapSmtpConfigView);
}

export function getSmtpConfig(configId: string): SmtpConfigView {
  const record = getConfigRecord(configId);
  return mapSmtpConfigView({ ...record, has_password: record.password_encrypted ? 1 : 0 });
}

export function getSmtpConfigByApplicationId(applicationId: string): null | SmtpConfigView {
  const record = getApplicationConfigByApplicationId(applicationId);

  if (!record) {
    return null;
  }

  return mapSmtpConfigView({
    ...record,
    has_password: record.password_encrypted ? 1 : 0,
  });
}

export function getSendRateLimitPerMinuteForConfig(configId: string): number {
  const record = databaseGet(
    "SELECT send_rate_limit_per_minute FROM smtp_configs WHERE id = ?",
    configId,
  );

  if (!record) {
    return getSendRateLimitPerMinute();
  }

  return Number(record.send_rate_limit_per_minute);
}

/**
 * Creates or updates the SMTP configuration for an application.
 *
 * When `configId` is omitted the function looks up an existing config for the
 * application and updates it if found, or inserts a new record if none exists.
 * Providing `configId` forces an update of that specific record.
 *
 * Invariants enforced before writing:
 * - The owning application must exist.
 * - Application admin actors may only modify configs belonging to their managed applications.
 * - A locked config (`locked_at IS NOT NULL`) cannot be updated.
 * - The `applicationId` of an existing config cannot be changed.
 * - Omitting `password` in the input preserves the stored encrypted password
 *   (`COALESCE(?, password_encrypted)`).
 *
 * @param actorId - ID of the actor performing the operation.
 * @param actorType - Role of the actor (`systemAdmin`, `application`, or `applicationAdmin`).
 * @param input - SMTP configuration fields to write.
 * @param configId - Optional ID of an existing config to update explicitly.
 * @returns The saved SMTP configuration view (without the plaintext password).
 * @throws {Error} If the application does not exist, the config is locked, or ownership checks fail.
 */
export function upsertSmtpConfig(
  actorId: string,
  actorType: "systemAdmin" | ActorType,
  input: UpsertSmtpConfigInput,
  configId?: string,
): SmtpConfigView {
  const parsed = upsertSmtpConfigInputSchema.parse(input);
  return getDatabase()
    .transaction(() => writeSmtpConfig(actorId, actorType, parsed, configId))
    .immediate();
}

function writeSmtpConfig(
  actorId: string,
  actorType: "systemAdmin" | ActorType,
  parsed: UpsertSmtpConfigInput,
  configId?: string,
): SmtpConfigView {
  assertApplicationExists(parsed.applicationId);

  if (actorType === "applicationAdmin") {
    assertApplicationManagedByApplicationAdmin(actorId, parsed.applicationId);
  }

  const timestamp = nowIso();

  if (configId) {
    const existing = getConfigRecord(configId);

    if (existing.locked_at) {
      throw new Error("SMTP config is locked");
    }

    if (actorType === "applicationAdmin" && String(existing.application_admin_id) !== actorId) {
      throw new Error("Application admin cannot update a foreign SMTP config");
    }

    if (String(existing.application_id) !== parsed.applicationId) {
      throw new Error("SMTP config application cannot be changed");
    }

    databaseRun(
      `UPDATE smtp_configs
      SET
        name = ?,
        host = ?,
        port = ?,
        username = ?,
        default_from_address = ?,
        password_encrypted = COALESCE(?, password_encrypted),
        secure = ?,
        require_tls = ?,
        min_tls_version = ?,
        connection_timeout_ms = ?,
        greeting_timeout_ms = ?,
        socket_timeout_ms = ?,
        send_rate_limit_per_minute = ?,
        updated_at = ?
      WHERE id = ?`,
      parsed.name,
      parsed.host,
      parsed.port,
      parsed.username,
      parsed.defaultFromAddress,
      encryptChangedSmtpPassword(parsed.password, existing.password_encrypted),
      parsed.secure ? 1 : 0,
      parsed.requireTls ? 1 : 0,
      parsed.minTlsVersion,
      parsed.connectionTimeoutMs,
      parsed.greetingTimeoutMs,
      parsed.socketTimeoutMs,
      parsed.sendRateLimitPerMinute,
      timestamp,
      configId,
    );

    logAudit(actorType, actorId, "smtp_config.updated", "smtp_config", configId, {
      applicationId: parsed.applicationId,
    });

    return getSmtpConfig(configId);
  }

  const existingForApplication = getApplicationConfigByApplicationId(parsed.applicationId);

  if (existingForApplication) {
    return writeSmtpConfig(actorId, actorType, parsed, String(existingForApplication.id));
  }

  const id = createId("cfg");

  databaseRun(
    `INSERT INTO smtp_configs (
      id,
      application_id,
      name,
      host,
      port,
      username,
      default_from_address,
      password_encrypted,
      secure,
      require_tls,
      min_tls_version,
      connection_timeout_ms,
      greeting_timeout_ms,
      socket_timeout_ms,
      send_rate_limit_per_minute,
      disabled_at,
      created_at,
      updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    parsed.applicationId,
    parsed.name,
    parsed.host,
    parsed.port,
    parsed.username,
    parsed.defaultFromAddress,
    parsed.password ? encryptSecret(parsed.password) : null,
    parsed.secure ? 1 : 0,
    parsed.requireTls ? 1 : 0,
    parsed.minTlsVersion,
    parsed.connectionTimeoutMs,
    parsed.greetingTimeoutMs,
    parsed.socketTimeoutMs,
    parsed.sendRateLimitPerMinute,
    null,
    timestamp,
    timestamp,
  );

  logAudit(actorType, actorId, "smtp_config.created", "smtp_config", id, {
    applicationId: parsed.applicationId,
  });

  return getSmtpConfig(id);
}

/**
 * Opens a live SMTP connection to verify that the stored configuration is reachable
 * and the credentials are accepted by the server.
 *
 * Resolves all IP addresses for the configured host, rejects non-globally-routable
 * addresses (SSRF protection via {@link assertSafeResolvedAddress}), and attempts
 * each address in sequence. The connection is closed immediately after the SMTP
 * handshake regardless of the outcome.
 *
 * @param configId - The ID of the SMTP configuration to validate.
 * @returns `{ ok: true }` on success, or a classified {@link MailerErrorResult} on failure.
 */
export async function validateSmtpConfig(
  configId: string,
): Promise<MailerErrorResult | { ok: true }> {
  return verifySmtpCandidate(readConfigSecret(configId));
}

function encryptChangedSmtpPassword(
  password: string | undefined,
  existing: unknown,
): null | string {
  if (!password) {
    return null;
  }

  if (typeof existing === "string") {
    try {
      if (decryptSecret(existing) === password) {
        return null;
      }
    } catch {
      // Allow an administrator to replace an unreadable stored credential.
    }
  }

  return encryptSecret(password);
}

export async function validateDashboardSmtpCandidate(
  input: UpsertSmtpConfigInput,
): Promise<MailerErrorResult | { ok: true }> {
  const parsed = upsertSmtpConfigInputSchema.parse(input);
  const record = getApplicationConfigByApplicationId(parsed.applicationId);
  const existing = record ? mapSmtpConfigView(record) : null;
  if (existing?.lockedAt) {
    throw new Error("SMTP config is locked");
  }

  const password =
    parsed.password ?? reuseDashboardSmtpPassword(parsed, existing, record?.password_encrypted);
  return verifySmtpCandidate({
    ...parsed,
    createdAt: existing?.createdAt ?? nowIso(),
    id: existing?.id ?? "",
    password,
    updatedAt: nowIso(),
  });
}

function reuseDashboardSmtpPassword(
  next: UpsertSmtpConfigInput,
  existing: null | SmtpConfigView,
  passwordEncrypted: unknown,
): string {
  if (
    !existing ||
    typeof passwordEncrypted !== "string" ||
    existing.host.toLowerCase() !== next.host.toLowerCase() ||
    existing.port !== next.port ||
    existing.secure !== next.secure ||
    existing.requireTls !== next.requireTls ||
    existing.minTlsVersion !== next.minTlsVersion ||
    existing.username !== next.username
  ) {
    throw new Error("Re-enter the SMTP password to verify this configuration");
  }

  return decryptSecret(passwordEncrypted);
}

async function verifySmtpCandidate(
  config: SmtpConfigSecret,
): Promise<MailerErrorResult | { ok: true }> {
  const result = await withResolvedSmtpTargets(config, "verify", async (target) => {
    const transport = createTransportForConfig(config, target);
    try {
      await transport.verify();
    } finally {
      transport.close();
    }
  });

  if (result.ok) {
    return { ok: true };
  }

  return classifyMailerError(result.error, result.debug);
}

/**
 * Locks an SMTP configuration, preventing further updates until it is unlocked.
 *
 * A locked config also blocks the creation of new application tokens (which require
 * the config to be writable). Calling this on an already-locked config is a no-op
 * that returns the current config view without writing to the database.
 *
 * @param actorId - ID of the actor performing the lock.
 * @param actorType - Role of the actor.
 * @param configId - ID of the SMTP configuration to lock.
 * @returns The SMTP configuration view with `lockedAt` set.
 */
export function lockSmtpConfig(
  actorId: string,
  actorType: "systemAdmin" | ActorType,
  configId: string,
): SmtpConfigView {
  const config = getSmtpConfig(configId);

  if (config.lockedAt) {
    return config;
  }

  const timestamp = nowIso();
  databaseRun(
    `UPDATE smtp_configs SET locked_at = ?, updated_at = ? WHERE id = ?`,
    timestamp,
    timestamp,
    configId,
  );
  logAudit(actorType, actorId, "smtp_config.locked", "smtp_config", configId, {});

  return getSmtpConfig(configId);
}

/**
 * Removes the lock from an SMTP configuration, re-enabling updates and new token creation.
 *
 * Calling this on an already-unlocked config is a no-op that returns the current
 * config view without writing to the database.
 *
 * @param actorId - ID of the actor performing the unlock.
 * @param actorType - Role of the actor.
 * @param configId - ID of the SMTP configuration to unlock.
 * @returns The SMTP configuration view with `lockedAt` cleared.
 */
export function unlockSmtpConfig(
  actorId: string,
  actorType: "systemAdmin" | ActorType,
  configId: string,
): SmtpConfigView {
  const config = getSmtpConfig(configId);

  if (!config.lockedAt) {
    return config;
  }

  const timestamp = nowIso();
  databaseRun(
    `UPDATE smtp_configs SET locked_at = NULL, updated_at = ? WHERE id = ?`,
    timestamp,
    configId,
  );
  logAudit(actorType, actorId, "smtp_config.unlocked", "smtp_config", configId, {});

  return getSmtpConfig(configId);
}

export function listApplicationAdminTokens(applicationAdminId: string): ApplicationAdminToken[] {
  assertApplicationAdminExists(applicationAdminId);

  return databaseAll(
    `SELECT
      id,
      application_admin_id,
      client_id,
      label,
      scopes_json,
      last_used_at,
      revoked_at,
      created_at,
      updated_at
    FROM application_admin_tokens
    WHERE application_admin_id = ?
    ORDER BY created_at DESC`,
    applicationAdminId,
  ).map(mapApplicationAdminToken);
}

export function listApplicationTokensByApplication(applicationId: string): ApplicationToken[] {
  assertApplicationExists(applicationId);

  return databaseAll(
    `SELECT
      application_tokens.id,
      application_tokens.application_id,
      application_tokens.client_id,
      application_tokens.label,
      application_tokens.scopes_json,
      application_tokens.last_used_at,
      application_tokens.revoked_at,
      application_tokens.created_at,
      application_tokens.updated_at,
      smtp_configs.id AS config_id
    FROM application_tokens
    LEFT JOIN smtp_configs ON smtp_configs.application_id = application_tokens.application_id
    WHERE application_tokens.application_id = ?
    ORDER BY application_tokens.created_at DESC`,
    applicationId,
  ).map(mapApplicationToken);
}

export function listTokensByConfig(configId: string): MailerToken[] {
  const config = getConfigRecord(configId);
  const applicationTokens = listApplicationTokensByApplication(String(config.application_id));
  const adminTokens = listApplicationAdminTokens(String(config.application_admin_id));

  return [...applicationTokens, ...adminTokens];
}

function getApplicationTokenByClientId(clientId: string): DatabaseRecord | undefined {
  return databaseGet(
    `SELECT
      application_tokens.id,
      application_tokens.application_id,
      application_tokens.client_id,
      application_tokens.hashed_token,
      application_tokens.scopes_json,
      application_tokens.revoked_at,
      application_tokens.updated_at,
      smtp_configs.id AS config_id
    FROM application_tokens
    INNER JOIN smtp_configs ON smtp_configs.application_id = application_tokens.application_id
    WHERE application_tokens.client_id = ?`,
    clientId,
  );
}

function getApplicationAdminTokenByClientId(clientId: string): DatabaseRecord | undefined {
  return databaseGet(
    `SELECT
      id,
      application_admin_id,
      client_id,
      hashed_token,
      scopes_json,
      revoked_at,
      updated_at
    FROM application_admin_tokens
    WHERE client_id = ?`,
    clientId,
  );
}

function updateTokenLastUsed(kind: "application" | "applicationAdmin", tokenId: string): void {
  const table = kind === "application" ? "application_tokens" : "application_admin_tokens";

  try {
    databaseRun(`UPDATE ${table} SET last_used_at = ? WHERE id = ?`, nowIso(), tokenId);
  } catch (error) {
    // Recording the last-used timestamp is best-effort telemetry. A failure here
    // — most notably a read-only database — must never break authentication or
    // the authenticated request, so the error is logged and swallowed instead of
    // propagating out of `authenticateAccessToken`. Read-only endpoints then keep
    // working even when the database cannot be written.
    console.error(
      `[token-last-used] failed to update last_used_at: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

function issueSignedAccessToken(payload: AccessTokenPayload): IssuedAccessToken {
  return {
    accessToken: signJwt(payload),
    expiresIn: ACCESS_TOKEN_LIFETIME_SECONDS,
    ok: true,
    tokenType: "Bearer",
  };
}

/**
 * Creates a new long-lived application admin token.
 *
 * The generated `clientSecret` is returned exactly once in the result; only its
 * SHA-256 hash is stored in the database. Scope validation rejects the `send` and
 * `readConfig` scopes, which are reserved for application tokens.
 *
 * @param actorId - ID of the actor performing the operation.
 * @param actorType - Role of the actor.
 * @param input - Token configuration including admin ID, label, scopes, and data retention settings.
 * @returns The new token record plus the one-time-visible `clientSecret`.
 * @throws {Error} If the application admin does not exist or the requested scopes are invalid for this token kind.
 */
export function createApplicationAdminToken(
  actorId: string,
  actorType: "systemAdmin" | ActorType,
  input: CreateApplicationAdminTokenInput,
): CreatedApplicationAdminToken {
  const parsed = createApplicationAdminTokenInputSchema.parse(input);
  validateApplicationAdminScopes(parsed.scopes);
  assertApplicationAdminExists(parsed.applicationAdminId);
  const id = createId("admtok");
  const clientId = createClientId("applicationAdmin");
  const timestamp = nowIso();
  const clientSecret = createPlainToken();

  databaseRun(
    `INSERT INTO application_admin_tokens (
      id,
      application_admin_id,
      client_id,
      label,
      hashed_token,
      token_preview,
      scopes_json,
      retain_sent_jobs_days,
      retain_failed_jobs_days,
      retain_attachments_days,
      retain_error_details_days,
      created_at,
      updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    parsed.applicationAdminId,
    clientId,
    parsed.label,
    hashToken(clientSecret),
    getTokenPreview(clientSecret),
    JSON.stringify(parsed.scopes),
    parsed.retainSentJobsDays,
    parsed.retainFailedJobsDays,
    parsed.retainAttachmentsDays,
    parsed.retainErrorDetailsDays,
    timestamp,
    timestamp,
  );

  logAudit(actorType, actorId, "application_admin_token.created", "application_admin_token", id, {
    applicationAdminId: parsed.applicationAdminId,
  });

  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- Just inserted an admin token, so getTokenById resolves to the applicationAdmin union member.
  return {
    ...getTokenById(id),
    clientSecret,
  } as CreatedApplicationAdminToken;
}

/**
 * Creates a new long-lived application token.
 *
 * Requires that the application already has a non-locked SMTP configuration. The
 * configuration ID is embedded in access tokens so the worker knows which SMTP
 * server to use for mail delivery. Scope validation rejects management scopes
 * (`manageApplications`, `manageTokens`), which are reserved for admin tokens.
 *
 * The generated `clientSecret` is returned exactly once; only its SHA-256 hash is persisted.
 *
 * @param actorId - ID of the actor performing the operation.
 * @param actorType - Role of the actor.
 * @param input - Token configuration including application ID, label, scopes, and data retention settings.
 * @returns The new token record plus the one-time-visible `clientSecret`.
 * @throws {Error} If the application or its SMTP config does not exist, the config is locked, or scopes are invalid.
 */
export function createApplicationToken(
  actorId: string,
  actorType: "systemAdmin" | ActorType,
  input: CreateApplicationTokenInput,
): CreatedApplicationToken {
  const parsed = createApplicationTokenInputSchema.parse(input);
  validateApplicationScopes(parsed.scopes);
  assertApplicationExists(parsed.applicationId);

  const applicationConfig = getApplicationConfigByApplicationId(parsed.applicationId);

  if (!applicationConfig) {
    throw new Error("Application requires an SMTP config before tokens can be issued");
  }

  if (applicationConfig.locked_at) {
    throw new Error("SMTP config is locked");
  }

  const id = createId("apptok");
  const clientId = createClientId("application");
  const timestamp = nowIso();
  const clientSecret = createPlainToken();

  databaseRun(
    `INSERT INTO application_tokens (
      id,
      application_id,
      client_id,
      label,
      hashed_token,
      token_preview,
      scopes_json,
      retain_sent_jobs_days,
      retain_failed_jobs_days,
      retain_attachments_days,
      retain_error_details_days,
      created_at,
      updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    parsed.applicationId,
    clientId,
    parsed.label,
    hashToken(clientSecret),
    getTokenPreview(clientSecret),
    JSON.stringify(parsed.scopes),
    parsed.retainSentJobsDays,
    parsed.retainFailedJobsDays,
    parsed.retainAttachmentsDays,
    parsed.retainErrorDetailsDays,
    timestamp,
    timestamp,
  );

  logAudit(actorType, actorId, "application_token.created", "application_token", id, {
    applicationId: parsed.applicationId,
  });

  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- Just inserted an application token, so getTokenById resolves to the application union member.
  return {
    ...getTokenById(id),
    clientSecret,
  } as CreatedApplicationToken;
}

const PRINCIPAL_MISMATCH_MESSAGE =
  "principalId must identify the application or application admin that owns the SMTP config";

export function createToken(
  actorId: string,
  actorType: "systemAdmin" | ActorType,
  input: LegacyCreateTokenInput,
): CreatedMailerToken {
  const config = getConfigRecord(input.configId);
  const application = getApplicationById(String(config.application_id));
  const { principalId } = configTokenPrincipalSchema.parse(input);

  const admin = databaseGet("SELECT id FROM application_admins WHERE id = ?", principalId);
  if (admin) {
    if (String(config.application_admin_id) !== principalId) {
      throw new Error(PRINCIPAL_MISMATCH_MESSAGE);
    }

    return createApplicationAdminToken(actorId, actorType, {
      applicationAdminId: principalId,
      label: input.label,
      retainAttachmentsDays: input.retainAttachmentsDays,
      retainErrorDetailsDays: input.retainErrorDetailsDays,
      retainFailedJobsDays: input.retainFailedJobsDays,
      retainSentJobsDays: input.retainSentJobsDays,
      scopes: input.scopes,
    });
  }

  if (application.id !== principalId) {
    throw new Error(PRINCIPAL_MISMATCH_MESSAGE);
  }

  return createApplicationToken(actorId, actorType, {
    applicationId: principalId,
    label: input.label,
    retainAttachmentsDays: input.retainAttachmentsDays,
    retainErrorDetailsDays: input.retainErrorDetailsDays,
    retainFailedJobsDays: input.retainFailedJobsDays,
    retainSentJobsDays: input.retainSentJobsDays,
    scopes: input.scopes,
  });
}

export function getTokenById(tokenId: string): ApplicationAdminToken | ApplicationToken {
  const record = getMailerTokenRecord(tokenId);
  return record.kind === "application"
    ? mapApplicationToken(record)
    : mapApplicationAdminToken(record);
}

/**
 * Replaces the secret of an existing token without changing its identity or scopes.
 *
 * Advances `updated_at` by at least one millisecond (see `advanceIsoTimestamp`) so
 * that any access tokens already signed against the previous `credentialUpdatedAt`
 * are immediately rejected on their next use. The old secret cannot be recovered
 * after rotation.
 *
 * @param actorId - ID of the actor performing the rotation.
 * @param actorType - Role of the actor.
 * @param tokenId - ID of the token to rotate.
 * @returns The updated token record plus the new one-time-visible `clientSecret`.
 * @throws {Error} If the token does not exist or is revoked.
 */
export function rotateToken(
  actorId: string,
  actorType: "systemAdmin" | ActorType,
  tokenId: string,
): CreatedMailerToken {
  const token = getTokenById(tokenId);
  const clientSecret = createPlainToken();
  const table = token.kind === "application" ? "application_tokens" : "application_admin_tokens";

  const rotated = databaseGet(
    `UPDATE ${table}
    SET
      hashed_token = ?,
      token_preview = ?,
      updated_at = ?
    WHERE id = ?
      AND revoked_at IS NULL
    RETURNING id`,
    hashToken(clientSecret),
    getTokenPreview(clientSecret),
    advanceIsoTimestamp(token.updatedAt),
    tokenId,
  );

  if (!rotated) {
    throw new Error("Revoked tokens cannot be rotated");
  }

  logAudit(actorType, actorId, `${token.kind}_token.rotated`, `${token.kind}_token`, tokenId, {});

  return {
    ...getTokenById(tokenId),
    clientSecret,
  };
}

/**
 * Exchanges a long-lived client credential pair for a short-lived Bearer access token.
 *
 * Looks up the token by `clientId` (trying application tokens first, then admin tokens),
 * verifies the secret against the stored hash, and issues a signed JWT valid for
 * `ACCESS_TOKEN_LIFETIME_SECONDS` seconds. The JWT embeds the token's current
 * `updated_at` as `credentialUpdatedAt`; token rotation, revocation or a scope update
 * changes `updated_at`, causing {@link authenticateAccessToken} to reject previously issued
 * JWTs on their next use without waiting for expiry.
 *
 * @param input - The `clientId` and `clientSecret` to authenticate.
 * @returns A signed Bearer JWT with its expiry duration and token type.
 * @throws {Error} If the credentials are invalid, the token is revoked, or the client ID is unknown.
 */
export function issueClientAccessToken(input: IssueClientAccessTokenInput): IssuedAccessToken {
  const parsed = issueClientAccessTokenInputSchema.parse(input);
  const now = nowEpochSeconds();
  const applicationToken = getApplicationTokenByClientId(parsed.clientId);
  const adminToken = getApplicationAdminTokenByClientId(parsed.clientId);
  const applicationSecretMatches = verifyTokenHash(
    parsed.clientSecret,
    applicationToken ? String(applicationToken.hashed_token) : undefined,
  );
  const adminSecretMatches = verifyTokenHash(
    parsed.clientSecret,
    adminToken ? String(adminToken.hashed_token) : undefined,
  );

  if (applicationToken) {
    if (applicationToken.revoked_at || !applicationSecretMatches) {
      throw new Error("Invalid or revoked client credentials");
    }

    const scopes = storedTokenScopesSchema.parse(parseJson(String(applicationToken.scopes_json)));

    return issueSignedAccessToken({
      applicationId: String(applicationToken.application_id),
      aud: ACCESS_TOKEN_AUDIENCE,
      clientId: String(applicationToken.client_id),
      configId: String(applicationToken.config_id),
      credentialUpdatedAt: String(applicationToken.updated_at),
      exp: now + ACCESS_TOKEN_LIFETIME_SECONDS,
      iat: now,
      kind: "application",
      scopes,
      sub: String(applicationToken.client_id),
      tokenId: String(applicationToken.id),
    });
  }

  if (!adminToken || adminToken.revoked_at || !adminSecretMatches) {
    throw new Error("Invalid or revoked client credentials");
  }

  const scopes = storedTokenScopesSchema.parse(parseJson(String(adminToken.scopes_json)));

  return issueSignedAccessToken({
    applicationAdminId: String(adminToken.application_admin_id),
    aud: ACCESS_TOKEN_AUDIENCE,
    clientId: String(adminToken.client_id),
    credentialUpdatedAt: String(adminToken.updated_at),
    exp: now + ACCESS_TOKEN_LIFETIME_SECONDS,
    iat: now,
    kind: "applicationAdmin",
    scopes,
    sub: String(adminToken.client_id),
    tokenId: String(adminToken.id),
  });
}

/**
 * Marks a token as revoked, preventing further access token issuance.
 *
 * Outstanding access tokens issued before revocation will be rejected on their
 * next use because {@link authenticateAccessToken} checks `revoked_at` during
 * the live database lookup. The token record is retained; use {@link deleteToken}
 * for a hard delete.
 *
 * @param actorId - ID of the actor revoking the token.
 * @param actorType - Role of the actor.
 * @param tokenId - ID of the token to revoke.
 * @returns The updated token record with `revokedAt` set.
 */
export function revokeToken(
  actorId: string,
  actorType: "systemAdmin" | ActorType,
  tokenId: string,
): MailerToken {
  const token = getTokenById(tokenId);
  const table = token.kind === "application" ? "application_tokens" : "application_admin_tokens";

  databaseRun(
    `UPDATE ${table} SET revoked_at = ?, updated_at = ? WHERE id = ?`,
    nowIso(),
    nowIso(),
    tokenId,
  );
  logAudit(actorType, actorId, `${token.kind}_token.revoked`, `${token.kind}_token`, tokenId, {});

  return getTokenById(tokenId);
}

/**
 * Permanently removes a token from the database.
 *
 * Unlike {@link revokeToken}, which retains the record, this is a hard delete.
 * Any outstanding access tokens for this credential will be rejected on their
 * next authenticated request because the token row will no longer be found
 * during {@link authenticateAccessToken}'s live lookup.
 *
 * @param actorId - ID of the actor deleting the token.
 * @param actorType - Role of the actor.
 * @param tokenId - ID of the token to delete.
 */
export function deleteToken(
  actorId: string,
  actorType: "systemAdmin" | ActorType,
  tokenId: string,
): void {
  const token = getTokenById(tokenId);
  const table = token.kind === "application" ? "application_tokens" : "application_admin_tokens";

  databaseRun(`DELETE FROM ${table} WHERE id = ?`, tokenId);
  logAudit(actorType, actorId, `${token.kind}_token.deleted`, `${token.kind}_token`, tokenId, {});
}

/**
 * Replaces the scope set of an existing token.
 *
 * Scope validation is kind-specific: application tokens reject management scopes
 * (`manageApplications`, `manageTokens`); application admin tokens reject `send`
 * and `readConfig`. The updated scopes take effect on the next access token issuance.
 * Access tokens issued before the update are rejected afterwards, even if the scopes are
 * unchanged, because `updated_at` no longer matches their `credentialUpdatedAt`. The client
 * secret stays valid and can be exchanged for a new access token.
 *
 * @param actorId - ID of the actor performing the update.
 * @param actorType - Role of the actor.
 * @param tokenId - ID of the token whose scopes to replace.
 * @param input - The new scope list.
 * @returns The updated token record.
 * @throws {Error} If the requested scopes are invalid for the token kind.
 */
export function updateTokenScopes(
  actorId: string,
  actorType: "systemAdmin" | ActorType,
  tokenId: string,
  input: UpdateTokenScopesInput,
): ApplicationAdminToken | ApplicationToken {
  const parsed = updateTokenScopesInputSchema.parse(input);
  const token = getTokenById(tokenId);

  if (token.kind === "application") {
    validateApplicationScopes(parsed.scopes);
  } else {
    validateApplicationAdminScopes(parsed.scopes);
  }

  const table = token.kind === "application" ? "application_tokens" : "application_admin_tokens";

  databaseRun(
    `UPDATE ${table} SET scopes_json = ?, updated_at = ? WHERE id = ?`,
    JSON.stringify(parsed.scopes),
    nowIso(),
    tokenId,
  );

  logAudit(
    actorType,
    actorId,
    `${token.kind}_token.scopes_updated`,
    `${token.kind}_token`,
    tokenId,
    { scopes: parsed.scopes },
  );

  return getTokenById(tokenId);
}

/**
 * Validates a Bearer access token and returns its typed authentication context.
 *
 * Performs the following checks in order:
 * 1. JWT signature and structural validity via {@link verifyJwt}.
 * 2. `aud`, `exp`, `iat` and claim type guards.
 * 3. Optional scope check: throws if `requiredScope` is present but absent from the token.
 * 4. Live database lookup: verifies the token has not been revoked, rotated or given new
 *    scopes since issuance (the `credentialUpdatedAt` claim must match the stored
 *    `updated_at`).
 *
 * Updates `last_used_at` on success.
 *
 * @param rawToken - The compact JWT string from the `Authorization: Bearer` header.
 * @param requiredScope - If provided, the token must include this scope or the call throws.
 * @returns A typed {@link AuthenticatedToken} describing the principal and their scopes.
 * @throws {Error} If the token is invalid, expired, revoked, rotated, issued before a scope update,
 *   or missing the required scope.
 */
export function authenticateAccessToken(
  rawToken: string,
  requiredScope?: TokenScope,
): AuthenticatedToken {
  const payload = verifyJwt(rawToken);
  const aud = payload.aud;
  const exp = payload.exp;
  const iat = payload.iat;
  const tokenId = payload.tokenId;
  const kind = payload.kind;
  const clientId = payload.clientId;
  const credentialUpdatedAt = payload.credentialUpdatedAt;

  if (
    aud !== ACCESS_TOKEN_AUDIENCE ||
    typeof credentialUpdatedAt !== "string" ||
    typeof exp !== "number" ||
    typeof iat !== "number" ||
    typeof tokenId !== "string" ||
    typeof clientId !== "string"
  ) {
    throw new Error("Invalid or revoked token");
  }

  const now = nowEpochSeconds();

  if (exp <= now || iat > now + 30) {
    throw new Error("Invalid or revoked token");
  }

  const scopes = Array.isArray(payload.scopes)
    ? payload.scopes.map((scope) => tokenScopeSchema.parse(scope))
    : undefined;

  if (!scopes) {
    throw new Error("Invalid or revoked token");
  }

  if (requiredScope && !scopes.includes(requiredScope)) {
    throw new Error(`Token is missing required scope: ${requiredScope}`);
  }

  if (kind === "application") {
    const applicationToken = databaseGet(
      `SELECT
        application_tokens.id,
        application_tokens.application_id,
        application_tokens.client_id,
        application_tokens.revoked_at,
        application_tokens.updated_at,
        smtp_configs.id AS config_id
      FROM application_tokens
      INNER JOIN smtp_configs ON smtp_configs.application_id = application_tokens.application_id
      WHERE application_tokens.id = ?`,
      tokenId,
    );

    if (
      !applicationToken ||
      applicationToken.revoked_at ||
      String(applicationToken.client_id) !== clientId ||
      String(applicationToken.updated_at) !== credentialUpdatedAt
    ) {
      throw new Error("Invalid or revoked token");
    }

    updateTokenLastUsed("application", String(applicationToken.id));

    return {
      applicationId: String(applicationToken.application_id),
      clientId,
      configId: String(applicationToken.config_id),
      kind: "application",
      scopes,
      tokenId: String(applicationToken.id),
    };
  }

  if (kind !== "applicationAdmin") {
    throw new Error("Invalid or revoked token");
  }

  const adminToken = databaseGet(
    `SELECT
      id,
      application_admin_id,
      client_id,
      revoked_at,
      updated_at
    FROM application_admin_tokens
    WHERE id = ?`,
    tokenId,
  );

  if (
    !adminToken ||
    adminToken.revoked_at ||
    String(adminToken.client_id) !== clientId ||
    String(adminToken.updated_at) !== credentialUpdatedAt
  ) {
    throw new Error("Invalid or revoked token");
  }

  updateTokenLastUsed("applicationAdmin", String(adminToken.id));

  return {
    applicationAdminId: String(adminToken.application_admin_id),
    clientId,
    kind: "applicationAdmin",
    scopes,
    tokenId: String(adminToken.id),
  };
}

/**
 * Returns whether `authToken` may access the SMTP config identified by `configId`.
 *
 * Application tokens are restricted to their own config. Application admin tokens
 * can access any config whose owning application belongs to their admin account.
 *
 * @param authToken - The authenticated principal.
 * @param configId - The SMTP configuration ID to check.
 * @returns `true` if the token may access the config, `false` otherwise.
 */
export function canTokenAccessConfig(authToken: AuthenticatedToken, configId: string): boolean {
  const config = getConfigRecord(configId);

  if (authToken.kind === "application") {
    return authToken.configId === configId;
  }

  return String(config.application_admin_id) === authToken.applicationAdminId;
}

/**
 * Returns whether `authToken` may access the token identified by `tokenId`.
 *
 * Application tokens may only access tokens belonging to the same application.
 * Application admin tokens can access admin tokens for the same admin account and
 * application tokens for applications managed by that admin.
 *
 * @param authToken - The authenticated principal.
 * @param tokenId - The token ID to check.
 * @returns `true` if the token may access the target token, `false` otherwise.
 */
export function canTokenAccessToken(authToken: AuthenticatedToken, tokenId: string): boolean {
  const token = getTokenById(tokenId);

  if (authToken.kind === "application") {
    if (token.kind !== "application") {
      return false;
    }

    return token.applicationId === authToken.applicationId;
  }

  if (token.kind === "applicationAdmin") {
    return token.applicationAdminId === authToken.applicationAdminId;
  }

  return (
    getApplicationById(token.applicationId).applicationAdminId === authToken.applicationAdminId
  );
}

/**
 * Returns whether `authToken` may access the mail job identified by `jobId`.
 *
 * Application tokens are restricted to jobs belonging to their own application.
 * Application admin tokens can access jobs for any application they manage.
 *
 * @param authToken - The authenticated principal.
 * @param jobId - The mail job ID to check.
 * @returns `true` if the token may access the job, `false` otherwise.
 */
export function canTokenAccessJob(authToken: AuthenticatedToken, jobId: string): boolean {
  if (isDashboardTestJob(jobId)) {
    return false;
  }

  const job = getJob(jobId);

  if (authToken.kind === "application") {
    return job.applicationId === authToken.applicationId;
  }

  return getApplicationById(job.applicationId).applicationAdminId === authToken.applicationAdminId;
}

const jobInstant = z.iso
  .datetime({ offset: true })
  .refine((value) => Number.isFinite(Date.parse(value)));
const jobWindow = z.object({
  createdAfter: jobInstant.optional(),
  createdBefore: jobInstant.optional(),
});

function appendJobTimeFilters(
  clauses: string[],
  values: Array<null | number | string>,
  filters: { createdAfter?: string; createdBefore?: string },
) {
  const { createdAfter, createdBefore } = jobWindow.parse(filters);
  if (createdAfter) {
    clauses.push("created_at > ?");
    values.push(new Date(createdAfter).toISOString());
  }
  if (createdBefore) {
    // Jobs have millisecond precision. A finer upper bound still includes the
    // job at the start of that millisecond, unless all extra digits are zero.
    // eslint-disable-next-line regexp/require-unicode-sets-regexp -- The frontend typecheck compiles this source for a target without the `v` flag.
    const betweenTicks = /\.\d{3,}[1-9]/u.test(createdBefore);
    clauses.push(betweenTicks ? "created_at <= ?" : "created_at < ?");
    values.push(new Date(createdBefore).toISOString());
  }
}

export function listJobs(
  filters: {
    applicationAdminId?: string;
    applicationId?: string;
    configId?: string;
    createdAfter?: string;
    createdBefore?: string;
    messageId?: string;
    status?: string;
  } = {},
): MailJob[] {
  const clauses = appendNotDeletedClause(["1 = 1"]);
  const values: Array<null | number | string> = [];

  if (filters.applicationId) {
    clauses.push("application_id = ?");
    values.push(filters.applicationId);
  }

  // Restrict to jobs whose owning application belongs to the admin (application admin tokens).
  // Kept as a subquery to avoid a JOIN and the resulting column-name ambiguity in the SELECT list.
  if (filters.applicationAdminId) {
    clauses.push("application_id IN (SELECT id FROM applications WHERE application_admin_id = ?)");
    values.push(filters.applicationAdminId);
  }

  if (filters.configId) {
    clauses.push("config_id = ?");
    values.push(filters.configId);
  }

  appendJobTimeFilters(clauses, values, filters);

  if (filters.messageId) {
    clauses.push("message_id = ?");
    values.push(filters.messageId);
  }

  if (filters.status) {
    clauses.push("status = ?");
    values.push(filters.status);
  }

  return databaseAll(
    `SELECT
      id,
      application_id,
      config_id,
      token_id,
      token_kind,
      idempotency_key,
      message_id,
      from_address,
      to_address,
      subject,
      html,
      text_body,
      headers_json,
      attachments_json,
      status,
      delivery_mode,
      retry_count,
      next_retry_at,
      scheduled_at,
      last_error,
      error_category,
      error_permanent,
      error_code,
      provider_response_code,
      provider_message_id,
      created_at,
      updated_at,
      accepted_at,
      processing_started_at,
      sent_at,
      deleted_at
    FROM mail_jobs
    WHERE ${clauses.join(" AND ")}
    ORDER BY created_at DESC`,
    ...values,
  ).map(mapMailJob);
}

export function listJobStatusViews(
  filters: {
    applicationAdminId?: string;
    applicationId?: string;
    configId?: string;
    createdAfter?: string;
    createdBefore?: string;
    excludeDashboardTests?: boolean;
    messageId?: string;
    status?: string;
  } = {},
): MailJobStatusView[] {
  const clauses = appendNotDeletedClause(["1 = 1"]);
  const values: Array<null | number | string> = [];

  if (filters.excludeDashboardTests) {
    clauses.push("NOT EXISTS (SELECT 1 FROM dashboard_test_attempts WHERE job_id = mail_jobs.id)");
  }

  if (filters.applicationId) {
    clauses.push("application_id = ?");
    values.push(filters.applicationId);
  }

  // Restrict to jobs whose owning application belongs to the admin (application admin tokens).
  // Kept as a subquery to avoid a JOIN and the resulting column-name ambiguity in the SELECT list.
  if (filters.applicationAdminId) {
    clauses.push("application_id IN (SELECT id FROM applications WHERE application_admin_id = ?)");
    values.push(filters.applicationAdminId);
  }

  if (filters.configId) {
    clauses.push("config_id = ?");
    values.push(filters.configId);
  }

  appendJobTimeFilters(clauses, values, filters);

  if (filters.messageId) {
    clauses.push("message_id = ?");
    values.push(filters.messageId);
  }

  if (filters.status) {
    clauses.push("status = ?");
    values.push(filters.status);
  }

  return databaseAll(
    `SELECT
      id,
      application_id,
      config_id,
      token_id,
      token_kind,
      idempotency_key,
      message_id,
      from_address,
      to_address,
      subject,
      attachments_json,
      status,
      delivery_mode,
      retry_count,
      next_retry_at,
      scheduled_at,
      last_error,
      error_category,
      error_permanent,
      error_code,
      provider_response_code,
      provider_message_id,
      created_at,
      updated_at,
      accepted_at,
      processing_started_at,
      sent_at,
      deleted_at
    FROM mail_jobs
    WHERE ${clauses.join(" AND ")}
    ORDER BY created_at DESC`,
    ...values,
  ).map(mapMailJobStatusView);
}

export function getJob(jobId: string): MailJob {
  const job = getJobIncludingDeleted(jobId);

  if (job.deletedAt !== undefined) {
    throw new Error("Job not found");
  }

  return job;
}

// Also returns soft-deleted jobs: a job can be cancelled while a send attempt that lost
// its claim is still running, and that attempt must still be able to report its end.
function getJobIncludingDeleted(jobId: string): MailJob {
  const record = databaseGet(
    `SELECT
      id,
      application_id,
      config_id,
      token_id,
      token_kind,
      idempotency_key,
      message_id,
      from_address,
      to_address,
      subject,
      html,
      text_body,
      headers_json,
      attachments_json,
      status,
      delivery_mode,
      retry_count,
      next_retry_at,
      scheduled_at,
      last_error,
      error_category,
      error_permanent,
      error_code,
      provider_response_code,
      provider_message_id,
      created_at,
      updated_at,
      accepted_at,
      processing_started_at,
      sent_at,
      deleted_at
    FROM mail_jobs
    WHERE id = ?`,
    jobId,
  );

  if (!record) {
    throw new Error("Job not found");
  }

  return mapMailJob(record);
}

export function getJobStatusView(jobId: string): MailJobStatusView {
  const record = getJobStatusViewRecord(jobId);

  if (!record) {
    throw new Error("Job not found");
  }

  return mapMailJobStatusView(record);
}

export function getJobDeliveryStatus(jobId: string): DeliveryStatusResult {
  const record = getJobStatusViewRecord(jobId);

  return record
    ? mapJobDeliveryStatus(mapMailJobStatusView(record), record)
    : unknownDeliveryStatus(jobId);
}

export function getJobDeliveryStatusForToken(
  authToken: AuthenticatedToken,
  jobId: string,
): DeliveryStatusResult {
  const record = getJobStatusViewRecord(jobId);

  if (!record) {
    return unknownDeliveryStatus(jobId);
  }

  const job = mapMailJobStatusView(record);

  if (!canTokenAccessJobStatusView(authToken, job)) {
    throw new Error("Token cannot read a job outside its ownership");
  }

  return mapJobDeliveryStatus(job, record);
}

function mapJobDeliveryStatuses(
  jobIds: string[],
  jobsById: Map<string, { job: MailJobStatusView; record: DatabaseRecord }>,
): DeliveryStatusResult[] {
  const getFacts = loadJobDeliveryFacts([...jobsById.keys()]);

  return jobIds.map((jobId) => {
    const entry = jobsById.get(jobId);

    return entry
      ? mapJobDeliveryStatus(entry.job, entry.record, getFacts(jobId))
      : unknownDeliveryStatus(jobId);
  });
}

export function listJobDeliveryStatuses(jobIds: string[]): DeliveryStatusResult[] {
  const jobsById = listJobStatusViewRecordsByIds(jobIds);

  return mapJobDeliveryStatuses(jobIds, jobsById);
}

export function listJobDeliveryStatusesForToken(
  authToken: AuthenticatedToken,
  jobIds: string[],
): DeliveryStatusResult[] {
  const jobsById = listJobStatusViewRecordsByIds(jobIds);

  for (const { job } of jobsById.values()) {
    if (!canTokenAccessJobStatusView(authToken, job)) {
      throw new Error("Token cannot read a job outside its ownership");
    }
  }

  return mapJobDeliveryStatuses(jobIds, jobsById);
}

/**
 * Creates a mail job for delivery via the authenticated application's SMTP configuration.
 *
 * Only application tokens (not admin tokens) may enqueue mail. When the input includes
 * an `idempotencyKey` and a non-deleted job with that key already exists for the same
 * application, the existing job is returned without creating a duplicate — enabling safe
 * retries from the caller. The `from` address falls back to the config's
 * `defaultFromAddress` when not provided. For a new job, a missing `text` is derived
 * from `html` and stored, so every delivery attempt sends the same text. Retention
 * settings are read from the token's policy at enqueue time.
 *
 * An optional `scheduledAt` sets the earliest delivery time and requires `"queued"`. An
 * idempotent match keeps the stored schedule.
 *
 * @param authToken - The authenticated application token.
 * @param input - Mail content, optional idempotency key and optional `scheduledAt`.
 * @param deliveryMode - `"queued"` to hand off to the worker, `"direct"` to process inline.
 * @returns The newly created mail job in `queued` status, or the idempotently matched job.
 *   For structured jobs `structuredAdmission` tells whether this call inserted the job; only
 *   then may the caller start an immediate delivery.
 * @throws {Error} If `authToken` is not an application token.
 * @throws {z.ZodError} If the input is invalid, combines `scheduledAt` with `"direct"`, or
 *   no valid `text` can be derived from `html`.
 */
export function enqueueMail(
  authToken: AuthenticatedToken,
  input: SendMailInput,
  deliveryMode: DeliveryMode,
): EnqueuedMailJob {
  if (authToken.kind !== "application") {
    throw new Error("Only application tokens can enqueue mail");
  }

  const parsed = sendMailInputSchema.parse(input);

  if (deliveryMode === "direct" && parsed.scheduledAt !== undefined) {
    throw new z.ZodError([
      {
        code: "custom",
        message: "scheduledAt cannot be combined with direct delivery",
        path: ["scheduledAt"],
      },
    ]);
  }

  const config = getSmtpConfig(authToken.configId);
  const retentionPolicy = getTokenRetentionPolicy(authToken.tokenId, authToken.kind);

  return (
    findIdempotentJob(authToken.applicationId, parsed.idempotencyKey) ??
    createApplicationMailJob(
      authToken,
      { ...parsed, from: parsed.from ?? config.defaultFromAddress },
      deliveryMode,
      retentionPolicy,
    )
  );
}

/**
 * Accepts a mail submission from the API, including attachments referenced by URL.
 *
 * URL attachments are downloaded before the job is created, so the job stores the
 * resolved content and neither the worker nor an SMTP retry fetches anything. A
 * submission without URL attachments behaves like {@link enqueueMail}. As there, a new
 * job derives a missing `text` from `html`; with URL attachments this happens after the
 * download. A replayed `idempotencyKey` returns the existing job without a download. If
 * the download or the job creation fails while another submission with the same key has
 * created its job in the meantime, that job is returned instead of the error.
 *
 * The authorization at entry covers the whole call: revoking or deleting the token
 * during the download does not stop the job from being created.
 *
 * @param authToken - The authenticated application token.
 * @param input - Mail content whose attachments carry either Base64 content or a URL.
 * @param deliveryMode - `"queued"` to hand off to the worker, `"direct"` to process inline.
 * @returns The newly created (or idempotently matched) mail job. For structured jobs
 *   `structuredAdmission` tells whether this call inserted the job, as in {@link enqueueMail}.
 * @throws {Error} If `authToken` is not an application token, or an `AttachmentDownloadError`
 *   if an attachment cannot be resolved or the download capacity is exhausted.
 * @throws {z.ZodError} If the input is invalid, combines `scheduledAt` with `"direct"`, or
 *   no valid `text` can be derived from `html`.
 */
export async function submitMail(
  authToken: AuthenticatedToken,
  input: SendMailRequest,
  deliveryMode: DeliveryMode,
): Promise<EnqueuedMailJob> {
  if (authToken.kind !== "application") {
    throw new Error("Only application tokens can enqueue mail");
  }

  const { attachments, ...mail } = parseSendMailRequest(input);

  if (deliveryMode === "direct" && mail.scheduledAt !== undefined) {
    throw new z.ZodError([
      {
        code: "custom",
        message: "scheduledAt cannot be combined with direct delivery",
        path: ["scheduledAt"],
      },
    ]);
  }

  // Fail on a missing config before any download. Read the retention settings now,
  // because the token record may be gone once the downloads have finished.
  getSmtpConfig(authToken.configId);
  const retentionPolicy = getTokenRetentionPolicy(authToken.tokenId, authToken.kind);
  const createJob = (resolvedAttachments: MailAttachment[]): EnqueuedMailJob => {
    const config = getSmtpConfig(authToken.configId);

    return createApplicationMailJob(
      authToken,
      {
        ...mail,
        attachments: resolvedAttachments,
        from: mail.from ?? config.defaultFromAddress,
      },
      deliveryMode,
      retentionPolicy,
    );
  };
  const existing = findIdempotentJob(authToken.applicationId, mail.idempotencyKey);

  if (existing) {
    return existing;
  }

  const base64Attachments = attachments.filter(
    (attachment): attachment is MailAttachment => !("url" in attachment),
  );

  if (base64Attachments.length === attachments.length) {
    return createJob(base64Attachments);
  }

  const slot = acquireAttachmentDownloadSlot(authToken.applicationId);

  try {
    const resolvedAttachments = await downloadAttachments(attachments, slot);

    // Another submission with the same key may have finished during the download.
    return (
      findIdempotentJob(authToken.applicationId, mail.idempotencyKey) ??
      createJob(resolvedAttachments)
    );
  } catch (error) {
    // Whether the download failed or the insert lost a race against the same key,
    // another submission may have created the job meanwhile; a retry then gets
    // that job instead of an error that no longer describes its outcome.
    const winner = findIdempotentJob(authToken.applicationId, mail.idempotencyKey);

    if (winner) {
      return winner;
    }

    throw error;
  } finally {
    slot.release();
  }
}

function findIdempotentJob(
  applicationId: string,
  idempotencyKey: string | undefined,
): EnqueuedMailJob | undefined {
  if (idempotencyKey === undefined) {
    return undefined;
  }

  const record = databaseGet(
    `SELECT
      id,
      application_id,
      config_id,
      token_id,
      token_kind,
      idempotency_key,
      message_id,
      from_address,
      to_address,
      subject,
      html,
      text_body,
      headers_json,
      attachments_json,
      status,
      delivery_mode,
      retry_count,
      next_retry_at,
      scheduled_at,
      last_error,
      error_category,
      error_permanent,
      error_code,
      provider_response_code,
      provider_message_id,
      created_at,
      updated_at,
      accepted_at,
      processing_started_at,
      sent_at,
      deleted_at,
      addressing_json,
      recipient_outcomes_json
    FROM mail_jobs
    WHERE application_id = ?
      AND idempotency_key = ?
      AND deleted_at IS NULL`,
    applicationId,
    idempotencyKey,
  );

  if (!record) {
    return undefined;
  }

  const job = mapMailJob(record);

  return readStoredDelivery(record).kind === "scalar"
    ? job
    : { ...job, structuredAdmission: { created: false } };
}

function createApplicationMailJob(
  authToken: Extract<AuthenticatedToken, { kind: "application" }>,
  resolvedInput: SendMailInput & { from: string },
  deliveryMode: DeliveryMode,
  retentionPolicy: TokenRetentionPolicy,
): EnqueuedMailJob {
  const delivery = createStructuredDelivery(resolvedInput);
  const { idempotencyKey } = resolvedInput;

  // The write lock is taken before the second lookup, so a request that loses the race for
  // a new idempotency key replays the winning job instead of inserting its own.
  return getDatabase()
    .transaction((): EnqueuedMailJob => {
      const winner = findIdempotentJob(authToken.applicationId, idempotencyKey);

      if (winner) {
        return winner;
      }

      // Text is derived only once the job is known to be new, so a replay never converts
      // the retry's HTML. A conversion failure rolls back before anything is written.
      const input: ResolvedSendMailInput = {
        ...resolvedInput,
        text: resolvedInput.text ?? htmlToPlainText(resolvedInput.html),
      };
      const job = createMailJob({
        applicationId: authToken.applicationId,
        auditActorId: authToken.applicationId,
        auditActorType: "application",
        auditMeta: {
          applicationId: authToken.applicationId,
          configId: authToken.configId,
          tokenId: authToken.tokenId,
        },
        configId: authToken.configId,
        delivery,
        deliveryMode,
        eventMeta: { deliveryMode },
        input,
        retentionPolicy,
        tokenId: authToken.tokenId,
        tokenKind: "application",
      });

      return delivery ? { ...job, structuredAdmission: { created: true } } : job;
    })
    .immediate();
}

function createMailJob(options: {
  applicationId: string;
  auditActorId: string;
  auditActorType: "systemAdmin" | ActorType;
  auditMeta: Record<string, unknown>;
  configId: string;
  delivery?: null | StructuredDelivery;
  deliveryMode: DeliveryMode;
  eventMeta: Record<string, unknown>;
  initialClaim?: string;
  input: ResolvedSendMailInput;
  retentionPolicy: {
    retainAttachmentsDays: number;
    retainErrorDetailsDays: number;
    retainFailedJobsDays: number;
    retainSentJobsDays: number;
  };
  tokenId: null | string;
  tokenKind: "application" | null;
}): MailJob {
  const jobId = createId("job");
  const timestamp = nowIso();
  // Existing job views keep showing one address: the first `to` recipient.
  const [toAddress] = [options.input.to].flat();

  getDatabase().transaction(() => {
    databaseRun(
      `INSERT INTO mail_jobs (
      id,
      application_id,
      config_id,
      token_id,
      token_kind,
      idempotency_key,
      message_id,
      from_address,
      to_address,
      subject,
      html,
      text_body,
      headers_json,
      attachments_json,
      retain_sent_jobs_days,
      retain_failed_jobs_days,
      retain_attachments_days,
      retain_error_details_days,
      status,
      delivery_mode,
      retry_count,
      created_at,
      updated_at,
      accepted_at,
      processing_started_at,
      addressing_json,
      recipient_outcomes_json,
      scheduled_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      jobId,
      options.applicationId,
      options.configId,
      options.tokenId,
      options.tokenKind,
      options.input.idempotencyKey || null,
      options.input.messageId,
      options.input.from,
      toAddress,
      options.input.subject,
      options.input.html,
      options.input.text,
      JSON.stringify(options.input.headers),
      JSON.stringify(options.input.attachments),
      options.retentionPolicy.retainSentJobsDays,
      options.retentionPolicy.retainFailedJobsDays,
      options.retentionPolicy.retainAttachmentsDays,
      options.retentionPolicy.retainErrorDetailsDays,
      options.initialClaim ? "processing" : "queued",
      options.deliveryMode,
      0,
      timestamp,
      timestamp,
      timestamp,
      options.initialClaim ?? null,
      options.delivery ? JSON.stringify(options.delivery.addressing) : null,
      options.delivery ? JSON.stringify(options.delivery.recipients) : null,
      options.input.scheduledAt ?? null,
    );

    writeJobEvent(jobId, "queued", options.eventMeta);
    if (options.initialClaim) {
      writeJobEvent(jobId, "processing", {});
    }
    logAudit(
      options.auditActorType,
      options.auditActorId,
      "mail_job.created",
      "mail_job",
      jobId,
      options.auditMeta,
    );
  })();

  return getJob(jobId);
}

/**
 * Reads the recorded relay outcomes of a structured job. The result names blind recipients,
 * so it may only be returned to the sending application.
 *
 * @param jobId - ID of the mail job.
 * @returns The outcomes, or `undefined` for a scalar, unknown or undecodable job.
 */
export function getJobRecipientOutcomes(jobId: string): RecipientOutcome[] | undefined {
  const stored = readJobDelivery(jobId);

  return stored.kind === "structured" ? stored.delivery.recipients : undefined;
}

function readJobDelivery(jobId: string): StoredDelivery {
  const record = databaseGet(
    `SELECT addressing_json, recipient_outcomes_json
    FROM mail_jobs
    WHERE id = ?
      AND deleted_at IS NULL`,
    jobId,
  );

  return record ? readStoredDelivery(record) : { kind: "scalar" };
}

/**
 * Enqueues and immediately delivers a test email as a system admin action.
 *
 * Creates a simple test job in `"direct"` mode using the SMTP config identified by
 * `configId` and processes it synchronously. The job is created with a 30-day
 * retention policy and is not associated with any application token.
 *
 * @param actorId - ID of the system admin initiating the test.
 * @param configId - ID of the SMTP configuration to test.
 * @param recipientEmail - The address to deliver the test message to.
 * @returns `{ ok: true, job }` on successful delivery, or a classified {@link MailerErrorResult} on failure.
 */
export async function sendSystemAdminTestMail(
  actorId: string,
  configId: string,
  recipientEmail: string,
): Promise<MailerErrorResult | { job: MailJob; ok: true }> {
  const start = getDatabase()
    .transaction(() => {
      const record = getConfigRecord(configId);
      return createDashboardTestClaim(actorId, recipientEmail, createId("testreq"), record);
    })
    .immediate();
  const result = await processClaimedJobDetailed(start.job, start);
  const finalJob = result.job;

  if (finalJob.status === "sent") {
    return { job: finalJob, ok: true };
  }

  return {
    category: finalJob.errorCategory ?? "unknown",
    code: finalJob.errorCode,
    debug: result.error?.debug,
    message: finalJob.lastError ?? "Test email could not be sent",
    ok: false,
    permanent: finalJob.errorPermanent ?? finalJob.status === "failed",
    providerResponseCode: finalJob.providerResponseCode,
  };
}

function createTestMailJob(
  actorId: string,
  config: SmtpConfigSecret,
  recipientEmail: string,
  initialClaim?: string,
): MailJob {
  const text = "This is a Relanto test email.";
  const parsedInput = sendMailInputSchema.parse({
    attachments: [],
    from: config.defaultFromAddress,
    headers: {},
    html: "<p>This is a Relanto test email.</p>",
    messageId: `<${createId("testmail")}@relanto.local>`,
    subject: "Relanto SMTP test email",
    text,
    to: recipientEmail,
  } satisfies SendMailInput);
  const resolvedInput: ResolvedSendMailInput = {
    ...parsedInput,
    from: config.defaultFromAddress,
    text,
  };
  return createMailJob({
    applicationId: config.applicationId,
    auditActorId: actorId,
    auditActorType: "systemAdmin",
    auditMeta: {
      applicationId: config.applicationId,
      configId: config.id,
      testMail: true,
    },
    configId: config.id,
    deliveryMode: "direct",
    eventMeta: { deliveryMode: "direct", testMail: true },
    initialClaim,
    input: resolvedInput,
    retentionPolicy: {
      retainAttachmentsDays: 30,
      retainErrorDetailsDays: 30,
      retainFailedJobsDays: 30,
      retainSentJobsDays: 30,
    },
    tokenId: null,
    tokenKind: null,
  });
}

type DashboardTestAttempt = {
  jobId: string;
  recipientSuppressed?: true;
  status: "expired" | MailJob["status"];
};

export function getDashboardTestConfig(
  applicationId: string,
): null | { id: string; revision: number } {
  const row = databaseGet(
    "SELECT id, dashboard_revision FROM smtp_configs WHERE application_id = ?",
    applicationId,
  );
  return row ? { id: String(row.id), revision: Number(row.dashboard_revision) } : null;
}

export function getDashboardTestAttempt(applicationId: string): DashboardTestAttempt | null {
  const row = databaseGet(
    `SELECT attempts.job_id, jobs.status, jobs.error_code
    FROM dashboard_test_attempts attempts
    LEFT JOIN mail_jobs jobs ON jobs.id = attempts.job_id AND jobs.deleted_at IS NULL
    LEFT JOIN smtp_configs config ON config.application_id = attempts.application_id
    WHERE attempts.application_id = ?
      AND (
        jobs.status IN ('processing', 'delivery_uncertain')
        OR (config.dashboard_revision = attempts.config_revision
          AND (jobs.id IS NULL OR config.id = jobs.config_id))
      )
    ORDER BY jobs.status IS 'processing' DESC, attempts.created_at DESC, attempts.rowid DESC LIMIT 1`,
    applicationId,
  );
  return row ? mapDashboardTestAttempt(row) : null;
}

function mapDashboardTestAttempt(row: DatabaseRecord): DashboardTestAttempt {
  return {
    jobId: String(row.job_id),
    ...(row.error_code === recipientSuppressedCode ? { recipientSuppressed: true } : {}),
    status: row.status === null ? "expired" : mailJobStatusSchema.parse(row.status),
  };
}

export async function runDashboardTestMail({
  actorId,
  applicationId,
  expectedConfig,
  recipientEmail,
  requestId,
}: {
  actorId: string;
  applicationId: string;
  expectedConfig: { id: string; revision: number };
  recipientEmail: string;
  requestId: string;
}): Promise<DashboardTestAttempt> {
  const start = getDatabase()
    .transaction(() => {
      const existing = databaseGet(
        `SELECT attempts.job_id, jobs.status, jobs.error_code FROM dashboard_test_attempts attempts
      LEFT JOIN mail_jobs jobs ON jobs.id = attempts.job_id AND jobs.deleted_at IS NULL
      WHERE attempts.application_id = ? AND attempts.request_id = ?`,
        applicationId,
        requestId,
      );
      if (existing) {
        return { attempt: mapDashboardTestAttempt(existing) };
      }

      const record = databaseGet(
        "SELECT id, dashboard_revision FROM smtp_configs WHERE application_id = ?",
        applicationId,
      );
      if (!record) {
        throw new Error("SMTP config not found");
      }

      if (
        record.id !== expectedConfig.id ||
        record.dashboard_revision !== expectedConfig.revision
      ) {
        throw new Error("SMTP config changed before testing");
      }
      const active = getDashboardTestAttempt(applicationId);
      if (active?.status === "processing") {
        return { attempt: active };
      }
      return createDashboardTestClaim(actorId, recipientEmail, requestId, record);
    })
    .immediate();

  if ("attempt" in start) {
    return start.attempt;
  }
  const { job } = await processClaimedJobDetailed(start.job, {
    config: start.config,
    revision: start.revision,
  });
  return {
    jobId: job.id,
    ...(job.errorCode === recipientSuppressedCode ? { recipientSuppressed: true } : {}),
    status: job.status,
  };
}

function createDashboardTestClaim(
  actorId: string,
  recipientEmail: string,
  requestId: string,
  record: DatabaseRecord,
): { config: SmtpConfigSecret; job: MailJob; revision: number } {
  const config = readConfigSecret(String(record.id));
  const revision = Number(record.dashboard_revision);
  const job = createTestMailJob(actorId, config, recipientEmail, nowIso());
  databaseRun(
    `INSERT INTO dashboard_test_attempts (application_id, request_id, job_id, config_revision, created_at)
    VALUES (?, ?, ?, ?, ?)`,
    config.applicationId,
    requestId,
    job.id,
    revision,
    job.createdAt,
  );
  return { config, job, revision };
}

/**
 * Runs an operator transition in a transaction that takes the write lock first, so its
 * status check and its write see the same row state.
 *
 * @param transition - Checks the current job state and writes the new one.
 */
function runJobTransition(transition: () => void): void {
  getDatabase().transaction(transition).immediate();
}

/**
 * Pauses a pending mail job, preventing it from being picked up by the worker.
 *
 * Only jobs in `queued`, `retry_scheduled`, `paused`, or `cancelled` status can be
 * paused. Attempting to pause a job that is `processing`, `sent`, `failed`, or
 * `delivery_uncertain` throws. Use {@link resumeJob} to re-queue a paused job.
 *
 * @param actorId - ID of the actor performing the pause.
 * @param actorType - Role of the actor.
 * @param jobId - ID of the mail job to pause.
 * @returns The updated mail job with `status = "paused"`.
 * @throws {Error} If the job is in a terminal or in-progress status.
 */
export function pauseJob(
  actorId: string,
  actorType: "systemAdmin" | ActorType,
  jobId: string,
): MailJob {
  runJobTransition(() => {
    const job = getJob(jobId);

    if (
      job.status === "processing" ||
      job.status === "sent" ||
      job.status === "failed" ||
      job.status === "delivery_uncertain"
    ) {
      throw new Error("Only pending jobs can be paused");
    }

    databaseRun(
      "UPDATE mail_jobs SET status = ?, updated_at = ? WHERE id = ?",
      "paused",
      nowIso(),
      jobId,
    );
    writeJobEvent(jobId, "paused", {});
    logAudit(actorType, actorId, "mail_job.paused", "mail_job", jobId, {});
  });

  return getJob(jobId);
}

/**
 * Re-queues a paused mail job for processing.
 *
 * The accumulated `retry_count` is intentionally preserved so that the automatic
 * exponential backoff continues from where it left off. To start a fresh delivery
 * attempt with a reset counter, use {@link retryJob} instead.
 *
 * @param actorId - ID of the actor performing the resume.
 * @param actorType - Role of the actor.
 * @param jobId - ID of the mail job to resume.
 * @returns The updated mail job with `status = "queued"`.
 * @throws {Error} If the job is not currently in `paused` status.
 */
export function resumeJob(
  actorId: string,
  actorType: "systemAdmin" | ActorType,
  jobId: string,
): MailJob {
  runJobTransition(() => {
    const job = getJob(jobId);

    if (job.status !== "paused") {
      throw new Error("Only paused jobs can be resumed");
    }

    // Resuming only lifts the manual pause; the accumulated retry_count reflects real
    // delivery attempts and is intentionally preserved so the automatic backoff
    // progression continues where it left off.
    databaseRun(
      "UPDATE mail_jobs SET status = ?, next_retry_at = NULL, updated_at = ? WHERE id = ?",
      "queued",
      nowIso(),
      jobId,
    );
    writeJobEvent(jobId, "queued", { resumed: true });
    logAudit(actorType, actorId, "mail_job.resumed", "mail_job", jobId, {});
  });

  return getJob(jobId);
}

/**
 * Manually re-queues a failed or delivery-uncertain job as a fresh delivery attempt.
 *
 * Unlike automatic retries (which increment `retry_count` and advance the exponential
 * backoff), a manual retry resets `retry_count` to 0 so the next failure starts the
 * backoff sequence from the beginning. All error fields are also cleared so the job
 * appears clean for the next attempt. On a structured job every unaccepted recipient
 * becomes eligible again, including rejected and uncertain ones, while recorded acceptances
 * are kept. Clearing the attempt identity makes a late result of an earlier attempt stale.
 *
 * @param actorId - ID of the actor requesting the retry.
 * @param actorType - Role of the actor.
 * @param jobId - ID of the mail job to retry.
 * @returns The updated mail job with `status = "queued"` and `retryCount = 0`.
 * @throws {Error} If the job is not in `failed` or `delivery_uncertain` status, or if its
 *   stored recipient data is unreadable.
 */
export function retryJob(
  actorId: string,
  actorType: "systemAdmin" | ActorType,
  jobId: string,
): MailJob {
  if (isDashboardTestJob(jobId)) {
    throw new Error("Send a new test mail from the application instead");
  }

  runJobTransition(() => {
    const job = getJob(jobId);

    if (!["delivery_uncertain", "failed"].includes(job.status)) {
      throw new Error("Only failed or uncertain jobs can be retried manually");
    }

    const stored = readJobDelivery(jobId);

    if (stored.kind === "malformed") {
      throw new Error("Job recipient data is unreadable and cannot be retried");
    }

    // A manual retry is an operator-initiated fresh start: reset retry_count so the
    // exponential backoff restarts from the beginning instead of immediately hitting
    // the delivery_uncertain threshold (and the maximum delay) on the next failure.
    databaseRun(
      `UPDATE mail_jobs
    SET
      status = ?,
      retry_count = 0,
      next_retry_at = NULL,
      last_error = NULL,
      error_category = NULL,
      error_permanent = NULL,
      error_code = NULL,
      error_stage = NULL,
      provider_response_code = NULL,
      handoff_started_at = NULL,
      delivery_attempt_id = NULL,
      delivery_attempt_recipients_json = NULL,
      recipient_outcomes_json = ?,
      updated_at = ?
    WHERE id = ?`,
      "queued",
      stored.kind === "structured"
        ? JSON.stringify(resetUnacceptedRecipients(stored.delivery.recipients))
        : null,
      nowIso(),
      jobId,
    );
    writeJobEvent(jobId, "queued", { manualRetry: true });
    logAudit(actorType, actorId, "mail_job.retry_requested", "mail_job", jobId, {});
  });

  return getJob(jobId);
}

/**
 * Cancels and soft-deletes a mail job.
 *
 * Sets `status = "cancelled"`, stamps `deleted_at`, and clears `idempotency_key` so
 * the same key can be reused for a new job. Jobs that are currently `processing` or
 * have already been `sent` cannot be deleted. The status is checked by the write itself,
 * so a job claimed in the meantime is never deleted. The same write clears the message
 * content, custom headers and attachments. Retention removes the row after the
 * failed-job period.
 *
 * @param actorId - ID of the actor deleting the job.
 * @param actorType - Role of the actor.
 * @param jobId - ID of the mail job to cancel and delete.
 * @throws {Error} If the job is currently being processed or has already been sent.
 */
export function deleteJob(
  actorId: string,
  actorType: "systemAdmin" | ActorType,
  jobId: string,
): void {
  const now = nowIso();

  runJobTransition(() => {
    // The row stays until retention removes it, so content and structured recipient data
    // are cleared here.
    const deleted = databaseGet(
      `UPDATE mail_jobs
      SET
        status = 'cancelled',
        deleted_at = ?,
        idempotency_key = NULL,
        html = '',
        text_body = '',
        headers_json = '{}',
        attachments_json = '[]',
        addressing_json = NULL,
        recipient_outcomes_json = NULL,
        delivery_attempt_id = NULL,
        delivery_attempt_recipients_json = NULL,
        updated_at = ?
      WHERE id = ?
        AND deleted_at IS NULL
        AND status NOT IN ('processing', 'sent')
      RETURNING id`,
      now,
      now,
      jobId,
    );

    if (!deleted) {
      throw new Error(
        getJob(jobId).status === "sent"
          ? "Sent jobs cannot be deleted"
          : "Processing jobs cannot be deleted",
      );
    }

    discardOpenSmtpHandoffs(jobId);
    writeJobEvent(jobId, "cancelled", { deleted: true });
    logAudit(actorType, actorId, "mail_job.deleted", "mail_job", jobId, {});
  });
}

// Binds two parameters, the job ID and the owning application ID.
const MUTABLE_SCHEDULED_JOB_CONDITION = `id = ?
        AND application_id = ?
        AND deleted_at IS NULL
        AND scheduled_at IS NOT NULL
        AND status IN ('queued', 'paused', 'retry_scheduled')
        AND NOT EXISTS (SELECT 1 FROM dashboard_test_attempts WHERE job_id = mail_jobs.id)`;

function assertTokenOwnsJob(
  authToken: AuthenticatedToken,
  jobId: string,
): asserts authToken is Extract<AuthenticatedToken, { kind: "application" }> {
  if (authToken.kind !== "application" || !canTokenAccessJob(authToken, jobId)) {
    throw new Error("Token cannot read a job outside its ownership");
  }
}

// Explains why a conditional schedule write matched no row of an owned job.
function scheduledJobConflict(jobId: string): Error {
  return new Error(
    getJob(jobId).scheduledAt === undefined
      ? "Job has no schedule"
      : "Only pending scheduled jobs can be rescheduled or cancelled",
  );
}

/**
 * Moves the earliest delivery time of a pending scheduled job.
 *
 * Only the owning application may do this. Status, payload, retry state and idempotency
 * key stay unchanged. Ownership, schedule and status are part of the write, so a job the
 * worker claimed first is not changed and nothing is recorded.
 *
 * @param authToken - The authenticated application token.
 * @param jobId - ID of the scheduled mail job.
 * @param input - The new `scheduledAt`.
 * @returns The job ID and the normalized `scheduledAt`.
 * @throws {Error} If the job is missing, not owned, unscheduled or no longer pending.
 * @throws {z.ZodError} If `scheduledAt` is invalid.
 */
export function rescheduleJob(
  authToken: AuthenticatedToken,
  jobId: string,
  input: RescheduleJobInput,
): { jobId: string; scheduledAt: string } {
  assertTokenOwnsJob(authToken, jobId);

  const { applicationId } = authToken;
  const { scheduledAt } = rescheduleJobInputSchema.parse(input);

  getDatabase()
    .transaction(() => {
      const previous = databaseGet("SELECT scheduled_at FROM mail_jobs WHERE id = ?", jobId);
      const updated = databaseGet(
        `UPDATE mail_jobs
      SET scheduled_at = ?, updated_at = ?
      WHERE ${MUTABLE_SCHEDULED_JOB_CONDITION}
      RETURNING status`,
        scheduledAt,
        nowIso(),
        jobId,
        applicationId,
      );

      if (!previous || !updated) {
        throw scheduledJobConflict(jobId);
      }

      const change = { previousScheduledAt: previous.scheduled_at, scheduledAt };
      writeJobEvent(jobId, String(updated.status), { rescheduled: true, ...change });
      logAudit("application", applicationId, "mail_job.rescheduled", "mail_job", jobId, change);
    })
    .immediate();

  return { jobId, scheduledAt };
}

/**
 * Cancels a pending scheduled job on behalf of its owning application.
 *
 * Soft-deletes the job, releases its idempotency key and clears the message content, custom
 * headers and attachments like {@link deleteJob}. A job the worker claimed first is not
 * changed and nothing is recorded.
 *
 * @param authToken - The authenticated application token.
 * @param jobId - ID of the scheduled mail job.
 * @throws {Error} If the job is missing, not owned, unscheduled or no longer pending.
 */
export function cancelScheduledJob(authToken: AuthenticatedToken, jobId: string): void {
  assertTokenOwnsJob(authToken, jobId);

  const { applicationId } = authToken;
  const now = nowIso();

  getDatabase().transaction(() => {
    const cancelled = databaseGet(
      `UPDATE mail_jobs
      SET
        status = 'cancelled',
        deleted_at = ?,
        idempotency_key = NULL,
        html = '',
        text_body = '',
        headers_json = '{}',
        attachments_json = '[]',
        addressing_json = NULL,
        recipient_outcomes_json = NULL,
        delivery_attempt_id = NULL,
        delivery_attempt_recipients_json = NULL,
        updated_at = ?
      WHERE ${MUTABLE_SCHEDULED_JOB_CONDITION}
      RETURNING id`,
      now,
      now,
      jobId,
      applicationId,
    );

    if (!cancelled) {
      throw scheduledJobConflict(jobId);
    }

    discardOpenSmtpHandoffs(jobId);
    writeJobEvent(jobId, "cancelled", { deleted: true, scheduleCancelled: true });
    logAudit("application", applicationId, "mail_job.schedule_cancelled", "mail_job", jobId, {});
  })();
}

const HANDOFF_INTERRUPTED_ERROR_CODE = "handoff_interrupted";
const HANDOFF_INTERRUPTED_MESSAGE =
  "Process was interrupted after the SMTP handoff started; the message may already have been delivered.";

/**
 * Moves `processing` jobs whose SMTP handoff marker is set to `delivery_uncertain`.
 *
 * Shared by {@link reclaimStuckProcessingJobs} and {@link reapTimedOutProcessingJobs}.
 * Such a job may already have been accepted by the relay, so it is never resent
 * automatically; operators resolve it through the manual retry. `retry_count` stays
 * unchanged. On a structured job only the envelope of the interrupted attempt becomes
 * uncertain. Also ends tracked handoffs whose SMTP callback is gone. Must run inside a
 * transaction.
 *
 * @param now - ISO timestamp used as the new `updated_at` value.
 * @param extraCondition - Additional SQL condition (e.g. the reaper cutoff).
 * @param parameters - Bound parameters for `extraCondition`.
 * @returns The IDs of the jobs marked `delivery_uncertain`.
 */
function markHandoffInterruptedJobsUncertain(
  now: string,
  extraCondition: string,
  ...parameters: Array<null | number | string>
): string[] {
  const rows = databaseAll(
    `UPDATE mail_jobs
    SET
      status = 'delivery_uncertain',
      error_code = ?,
      last_error = ?,
      error_category = 'unknown',
      error_permanent = 0,
      error_stage = NULL,
      provider_response_code = NULL,
      next_retry_at = NULL,
      processing_started_at = NULL,
      handoff_started_at = NULL,
      updated_at = ?
    WHERE status = 'processing'
      AND deleted_at IS NULL
      AND handoff_started_at IS NOT NULL
      ${extraCondition}
    RETURNING id, addressing_json, recipient_outcomes_json, delivery_attempt_recipients_json`,
    HANDOFF_INTERRUPTED_ERROR_CODE,
    HANDOFF_INTERRUPTED_MESSAGE,
    now,
    ...parameters,
  );

  for (const record of rows) {
    const stored = readStoredDelivery(record);

    // The attempt identity stays in place, so a late result can still be reconciled.
    if (stored.kind === "structured") {
      writeRecipientOutcomes(
        String(record.id),
        markInterruptedRecipients(
          stored.delivery.recipients,
          record.delivery_attempt_recipients_json,
        ),
      );
    }
  }

  // Not limited to the rows above: after a restart this also ends the handoffs of jobs that
  // the previous process had already marked. Handoffs with a live callback stay provisional.
  finalizeLostSmtpHandoffs();

  return rows.map((record) => String(record.id));
}

function writeRecipientOutcomes(jobId: string, recipients: RecipientOutcome[]): void {
  databaseRun(
    "UPDATE mail_jobs SET recipient_outcomes_json = ? WHERE id = ?",
    JSON.stringify(recipients),
    jobId,
  );
}

function interruptDashboardTests(now: string, cutoff: string): void {
  for (const record of databaseAll(
    `UPDATE mail_jobs SET status = 'failed', last_error = 'Test interrupted before SMTP handoff',
      processing_started_at = NULL, updated_at = ?
    WHERE status = 'processing' AND deleted_at IS NULL AND handoff_started_at IS NULL
      AND processing_started_at <= ?
      AND EXISTS (SELECT 1 FROM dashboard_test_attempts WHERE job_id = mail_jobs.id)
    RETURNING id`,
    now,
    cutoff,
  )) {
    writeJobEvent(String(record.id), "failed", { interrupted: true });
  }
}

/**
 * Recovers all jobs stuck in `processing` status on worker startup.
 *
 * In the single-process SQLite setup, any job still marked `processing` at boot was
 * orphaned by a crash or hard kill between the claim write and the final status update.
 * This function is called once on worker startup, before the tick loop begins, so no
 * such jobs are silently abandoned. In one transaction:
 *
 * - jobs without a handoff marker never reached `sendMail` and return to `queued`;
 * - jobs with a handoff marker may already have been delivered and become
 *   `delivery_uncertain` with `error_code = "handoff_interrupted"` instead of being resent.
 *
 * @param now - ISO timestamp used as the new `updated_at` value for reclaimed rows.
 * @returns The number of jobs requeued and the number marked `delivery_uncertain`.
 */
export function reclaimStuckProcessingJobs(now = nowIso()): {
  requeued: number;
  uncertain: number;
} {
  return getDatabase().transaction(() => {
    const uncertainIds = markHandoffInterruptedJobsUncertain(now, "");

    for (const jobId of uncertainIds) {
      writeJobEvent(jobId, "delivery_uncertain", {
        handoffInterrupted: true,
        reclaimedOnStartup: true,
      });
    }

    interruptDashboardTests(now, now);

    const reclaimed = databaseAll(
      `UPDATE mail_jobs
    SET status = ?, processing_started_at = NULL, handoff_started_at = NULL, updated_at = ?
    WHERE status = ? AND deleted_at IS NULL AND handoff_started_at IS NULL
    RETURNING id`,
      "queued",
      now,
      "processing",
    );

    for (const record of reclaimed) {
      writeJobEvent(String(record.id), "queued", { reclaimedOnStartup: true });
    }

    return { requeued: reclaimed.length, uncertain: uncertainIds.length };
  })();
}

/**
 * Recovers jobs that have been in `processing` status longer than `timeoutMs`.
 *
 * A job becomes stuck in `processing` when the worker crashes after claiming it but
 * before recording the outcome. Unlike {@link reclaimStuckProcessingJobs} (which runs
 * once at startup), this function is called on every worker tick to catch jobs that
 * time out after a crash-free start. In one transaction:
 *
 * - timed-out jobs without a handoff marker move to `retry_scheduled`, so the worker
 *   can attempt them again on the next tick;
 * - timed-out jobs with a handoff marker become `delivery_uncertain` with
 *   `error_code = "handoff_interrupted"`, so a send that may still be in flight or
 *   already delivered is not repeated automatically.
 *
 * @param now - ISO timestamp for both the cutoff calculation and new `updated_at` values.
 * @param timeoutMs - Maximum milliseconds a job may remain in `processing` before being reaped.
 * @returns The number of jobs moved to `retry_scheduled` and the number marked `delivery_uncertain`.
 */
export function reapTimedOutProcessingJobs(
  now = nowIso(),
  timeoutMs = getProcessingTimeoutMs(),
): { rescheduled: number; uncertain: number } {
  const cutoff = new Date(new Date(now).getTime() - timeoutMs).toISOString();

  return getDatabase().transaction(() => {
    const uncertainIds = markHandoffInterruptedJobsUncertain(
      now,
      "AND processing_started_at IS NOT NULL AND processing_started_at <= ?",
      cutoff,
    );

    for (const jobId of uncertainIds) {
      writeJobEvent(jobId, "delivery_uncertain", {
        handoffInterrupted: true,
        reapedAfterTimeoutMs: timeoutMs,
      });
    }

    interruptDashboardTests(now, cutoff);

    const reaped = databaseAll(
      `UPDATE mail_jobs
    SET status = ?, next_retry_at = ?, updated_at = ?
    WHERE status = ?
      AND deleted_at IS NULL
      AND handoff_started_at IS NULL
      AND processing_started_at IS NOT NULL
      AND processing_started_at <= ?
    RETURNING id`,
      "retry_scheduled",
      now,
      now,
      "processing",
      cutoff,
    );

    for (const record of reaped) {
      writeJobEvent(String(record.id), "retry_scheduled", { reapedAfterTimeoutMs: timeoutMs });
    }

    return { rescheduled: reaped.length, uncertain: uncertainIds.length };
  })();
}

function claimJobById(jobId: string, now: string): "unreadable" | MailJob | undefined {
  const claimed = getDatabase().transaction(() => {
    const claimedRow = databaseGet(
      `UPDATE mail_jobs
    SET
      status = ?,
      processing_started_at = ?,
      handoff_started_at = NULL,
      delivery_attempt_id = NULL,
      delivery_attempt_recipients_json = NULL,
      updated_at = ?
    WHERE id = ?
      AND deleted_at IS NULL
      AND ${isJobDueConditionSql()}
    RETURNING id`,
      "processing",
      now,
      now,
      jobId,
      now,
      now,
    );

    if (!claimedRow) {
      return false;
    }

    writeJobEvent(jobId, "processing", {});

    return true;
  })();

  if (!claimed) {
    return undefined;
  }

  return readClaimedJob(jobId, now);
}

// The index mail_jobs_due_lookup must cover every queued_jobs column read here, otherwise
// the scan loads the full content of each waiting job. rowid keeps insertion order for
// jobs created in the same millisecond.
function claimNextDueJob(now: string): "unreadable" | MailJob | undefined {
  const jobId = getDatabase().transaction(() => {
    const claimed = databaseGet(
      `UPDATE mail_jobs
    SET
      status = ?,
      processing_started_at = ?,
      handoff_started_at = NULL,
      delivery_attempt_id = NULL,
      delivery_attempt_recipients_json = NULL,
      updated_at = ?
    WHERE id = (
      SELECT queued_jobs.id
      FROM mail_jobs queued_jobs
      WHERE queued_jobs.deleted_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM dashboard_test_attempts WHERE job_id = queued_jobs.id)
        AND ${isJobDueConditionSql("queued_jobs")}
      ORDER BY queued_jobs.created_at ASC, queued_jobs.rowid ASC
      LIMIT 1
    )
    RETURNING id`,
      "processing",
      now,
      now,
      now,
      now,
    );

    if (!claimed) {
      return;
    }

    const claimedJobId = String(claimed.id);
    writeJobEvent(claimedJobId, "processing", {});

    return claimedJobId;
  })();

  if (!jobId) {
    return undefined;
  }

  return readClaimedJob(jobId, now);
}

/**
 * Reads a job after its claim. If a structured job cannot even be mapped, only this job
 * fails, so the worker can go on with the next one. Scalar jobs keep throwing.
 *
 * @param jobId - ID written to the claim event.
 * @param claimedAt - The `processing_started_at` written by the claim.
 * @returns The job, or `"unreadable"` after the job was failed.
 */
function readClaimedJob(jobId: string, claimedAt: string): "unreadable" | MailJob {
  try {
    return getJob(jobId);
  } catch (error) {
    if (readJobDelivery(jobId).kind === "scalar") {
      throw error;
    }

    failUnreadableJob(jobId, claimedAt);
    return "unreadable";
  }
}

/**
 * Commits the SMTP handoff marker for the current attempt immediately before the first
 * `sendMail`. The write only matches while the job is still `processing`, carries no
 * marker yet and is still owned by the claim that started this attempt.
 *
 * @param jobId - The claimed job.
 * @param claimedAt - The `processing_started_at` written by this attempt's claim.
 * @returns The marker value `:t` that was written.
 * @throws {HandoffAbortedError} If no row matched, i.e. the attempt no longer owns the job.
 */
function beginSmtpHandoff(jobId: string, claimedAt: null | string): string {
  const handoffStartedAt = nowIso();
  const marked = databaseGet(
    `UPDATE mail_jobs
    SET handoff_started_at = ?
    WHERE id = ?
      AND status = 'processing'
      AND handoff_started_at IS NULL
      AND processing_started_at IS ?
    RETURNING id`,
    handoffStartedAt,
    jobId,
    claimedAt,
  );

  if (!marked) {
    throw new HandoffAbortedError();
  }

  return handoffStartedAt;
}

/**
 * Checks before a fallback `sendMail` that the job is still `processing` with this
 * attempt's handoff marker, i.e. no recovery path classified it in the meantime.
 *
 * @param jobId - The job of this attempt.
 * @param handoffStartedAt - The marker value `:t` written by this attempt.
 * @returns `true` while this attempt still owns the job.
 */
function isSmtpHandoffStillOwned(jobId: string, handoffStartedAt: string): boolean {
  return (
    databaseGet(
      `SELECT id FROM mail_jobs
    WHERE id = ? AND status = 'processing' AND handoff_started_at = ?`,
      jobId,
      handoffStartedAt,
    ) !== undefined
  );
}

/**
 * Prepares the job's handoff records for the SMTP transaction that starts next. Every new
 * transaction supersedes earlier unaccepted handoffs, also if it is not tracked itself. Must
 * run in the same transaction as the ownership check of the attempt.
 *
 * @param jobId - The job of this attempt.
 * @param tracked - Whether the next transaction is tracked.
 * @returns The envelope ID of the next transaction, or `null` if it is not tracked.
 */
function prepareSmtpTransaction(jobId: string, tracked: boolean): null | string {
  if (tracked) {
    return reserveSmtpHandoff(jobId, nowIso());
  }

  discardOpenSmtpHandoffs(jobId);
  return null;
}

/**
 * Settles a tracked handoff whose SMTP transaction ended with an error. A definitive
 * rejection removes it; any other error leaves its acceptance open until the job is
 * terminal. Must run after the job's final write in the same transaction.
 *
 * @param envelopeId - The handoff of the failed transaction, or `null` if there is none.
 * @param error - The error as returned by the send operation.
 */
function settleFailedSmtpHandoff(envelopeId: null | string, error: unknown): void {
  if (envelopeId !== null && error instanceof TrackedSmtpError && error.isDefinitiveRejection) {
    rejectSmtpHandoff(envelopeId);
  }

  // Also covers an earlier attempt's open handoff if this attempt never reached SMTP.
  finalizeLostSmtpHandoffs();
}

/**
 * Records the outcome of a send whose final write no longer matched the job, because a
 * recovery path, a newer attempt or an operator already changed it. Only a `job_events`
 * entry is written under the job's current status; no status, error text or log line.
 *
 * @param jobId - The job whose late outcome is recorded.
 * @param details - Event details (`lateOutcome` plus classification fields, never error text).
 */
function recordLateOutcome(jobId: string, details: Record<string, unknown>): void {
  const current = databaseGet("SELECT status FROM mail_jobs WHERE id = ?", jobId);

  if (!current) {
    return;
  }

  writeJobEvent(jobId, String(current.status), details);
}

function lateErrorDetails(classified: MailerErrorResult): Record<string, unknown> {
  return {
    code: classified.code,
    lateOutcome: "error",
    permanent: classified.permanent,
    providerResponseCode: classified.providerResponseCode,
  };
}

const MAX_AUTOMATIC_ATTEMPTS = 5;

function mapTransportAttachments(job: MailJob) {
  return job.attachments.map((attachment) => ({
    cid: attachment.cid,
    content: Buffer.from(attachment.contentBase64, "base64"),
    contentDisposition: attachment.contentDisposition,
    contentType: attachment.contentType,
    filename: attachment.filename,
  }));
}

function recordDashboardSend(job: MailJob, sentAt: string): void {
  if (job.tokenKind === "application" && job.tokenId) {
    databaseRun(
      "INSERT OR IGNORE INTO dashboard_send_ledger (job_id, sent_at) VALUES (?, ?)",
      job.id,
      sentAt,
    );
  }
}

function resolveScalarSuppression(
  job: MailJob,
  claimedAt: null | string,
  previous: { error?: unknown; evidence?: SmtpEvidenceCollector; startedAt: null | string },
): "blocked" | "promoted" | "unchanged" {
  const hasCustomHeaders = Object.keys(job.headers).length > 0;
  const envelope = hasCustomHeaders ? composeLegacyEnvelope(job) : { from: job.from, to: [job.to] };
  const suppressed = getSuppressedKeys(envelope.to);
  if (suppressed.size === 0) {
    return "unchanged";
  }

  const { startedAt } = previous;
  if (startedAt !== null) {
    // A changed envelope can safely fall back only when the earlier target was unreached.
    if (!isSmtpHandoffStillOwned(job.id, startedAt)) {
      throw new HandoffAbortedError();
    }
    const previousUnreached =
      previous.evidence !== undefined &&
      classifySmtpFailure(envelope.to, previous.error, previous.evidence.evidence).every(
        ({ status }) => status === "unreached",
      );

    if (!previousUnreached) {
      databaseRun(
        `UPDATE mail_jobs SET status = 'delivery_uncertain', error_code = ?,
        error_category = 'unknown', error_permanent = 0, last_error = ?,
        next_retry_at = NULL, processing_started_at = NULL, handoff_started_at = NULL,
        updated_at = ? WHERE id = ?`,
        HANDOFF_INTERRUPTED_ERROR_CODE,
        "A later SMTP target was skipped because a recipient is suppressed.",
        nowIso(),
        job.id,
      );
      writeJobEvent(job.id, "delivery_uncertain", { fallbackSkipped: recipientSuppressedCode });
      finalizeLostSmtpHandoffs();
      return "blocked";
    }

    discardOpenSmtpHandoffs(job.id);
    databaseRun("UPDATE mail_jobs SET handoff_started_at = NULL WHERE id = ?", job.id);
  }

  const owned = databaseGet(
    `SELECT id FROM mail_jobs WHERE id = ? AND status = 'processing'
      AND processing_started_at IS ? AND handoff_started_at IS NULL AND deleted_at IS NULL`,
    job.id,
    claimedAt,
  );
  if (!owned) {
    throw new HandoffAbortedError();
  }

  if (envelope.to.length > 1) {
    const visibleHeaders = Object.fromEntries(
      Object.entries(job.headers).filter(([key]) => key.toLowerCase() !== "bcc"),
    );
    const visible = new Set(
      composeLegacyEnvelope({ ...job, headers: visibleHeaders }).to.map(recipientKey),
    );
    const unique = new Map(envelope.to.map((address) => [recipientKey(address), address]));
    const recipients: RecipientOutcome[] = [...unique].map(([key, address]) => ({
      address,
      role: key === recipientKey(job.to) ? "to" : visible.has(key) ? "cc" : "bcc",
      status: "pending",
    }));
    databaseRun(
      "UPDATE mail_jobs SET addressing_json = ?, recipient_outcomes_json = ? WHERE id = ?",
      JSON.stringify({
        bccCount: recipients.filter(({ role }) => role === "bcc").length,
        cc: [],
        legacyEnvelopeFrom: envelope.from,
        to: [job.to],
      }),
      JSON.stringify(recipients),
      job.id,
    );
    return "promoted";
  }

  databaseRun(
    `UPDATE mail_jobs SET status = 'failed', error_code = ?, error_category = 'content',
      error_permanent = 1, last_error = ?, next_retry_at = NULL, processing_started_at = NULL,
      updated_at = ? WHERE id = ?`,
    recipientSuppressedCode,
    "The recipient is suppressed.",
    nowIso(),
    job.id,
  );
  writeJobEvent(job.id, "failed", { code: recipientSuppressedCode, permanent: true });
  return "blocked";
}

/**
 * Sends a claimed job and records the outcome. Structured jobs are handed to
 * {@link processStructuredJob}; the rules below describe the scalar path.
 *
 * Immediately before the first `sendMail` the attempt commits the handoff marker
 * (`handoff_started_at`), bound to this attempt's claim; before each fallback target it
 * re-checks that the marker is still in place. If either check finds that the attempt no
 * longer owns the job, the attempt aborts without calling `sendMail`, without a final
 * write and without a log line, and returns the current job.
 *
 * The final writes are guarded against this attempt's marker (NULL-safe, so failures
 * before the handoff are still recorded) and clear it. The success write also matches a
 * job that a recovery path already moved to `delivery_uncertain`. A final write that
 * matches no row only adds a `lateOutcome` job event.
 *
 * A send that qualifies for bounce tracking additionally reserves one handoff per SMTP
 * transaction together with the marker or its re-check. Its success is only recorded while
 * that handoff was not superseded by a newer transaction.
 *
 * @param job - The job as returned by the claim of this attempt.
 * @param test - SMTP snapshot and revision used for an interactive test.
 * @param test.config - Snapshot used for the sender and transport.
 * @param test.revision - Configuration revision captured at claim time.
 * @returns The current job, plus the classified error when this attempt recorded a failure.
 *   A job deleted during the attempt is returned as `cancelled` with `deletedAt` set.
 */
async function processClaimedJobDetailed(
  job: MailJob,
  test?: { config: SmtpConfigSecret; revision: number },
): Promise<{ error?: MailerErrorResult; job: MailJob }> {
  const jobId = job.id;
  const claimedAt = job.processingStartedAt ?? null;
  const stored = test ? undefined : readJobDelivery(jobId);

  if (stored && stored.kind !== "scalar") {
    return { job: await processStructuredJob(job, stored) };
  }

  let suppression = getDatabase()
    .transaction(() => resolveScalarSuppression(job, claimedAt, { startedAt: null }))
    .immediate();

  if (suppression === "blocked") {
    return { job: getJobIncludingDeleted(jobId) };
  }
  if (suppression === "promoted") {
    const promoted = readJobDelivery(jobId);
    if (promoted.kind !== "scalar") {
      return { job: await processStructuredJob(job, promoted) };
    }
  }

  let config: SmtpConfigSecret;
  let trackedEnvelope: TrackedEnvelope | undefined;
  if (test) {
    config = test.config;
  } else {
    const snapshot = readConfigSecret(job.configId);
    config = snapshot;
    trackedEnvelope = resolveTrackedEnvelope(snapshot.id, snapshot.revision, job);
  }
  const handoff: { envelopeId: null | string; startedAt: null | string } = {
    envelopeId: null,
    startedAt: null,
  };
  let previousTargetError: unknown;
  let previousEvidence: SmtpEvidenceCollector | undefined;

  const attempt = await withResolvedSmtpTargets(
    config,
    "send",
    async (target, hasFallback) => {
      if (handoff.startedAt === null) {
        const started = getDatabase()
          .transaction(() => {
            if (
              test &&
              !databaseGet(
                "SELECT id FROM smtp_configs WHERE id = ? AND dashboard_revision = ?",
                job.configId,
                test.revision,
              )
            ) {
              throw new Error("SMTP configuration changed before the test could send");
            }
            suppression = resolveScalarSuppression(job, claimedAt, { startedAt: null });
            if (suppression !== "unchanged") {
              return null;
            }
            const startedAt = beginSmtpHandoff(jobId, claimedAt);
            return {
              envelopeId: prepareSmtpTransaction(jobId, trackedEnvelope !== undefined),
              startedAt,
            };
          })
          .immediate();
        if (started === null) {
          throw new HandoffAbortedError();
        }
        handoff.startedAt = started.startedAt;
        handoff.envelopeId = started.envelopeId;
      } else {
        const { envelopeId: previousEnvelopeId, startedAt } = handoff;
        const isOwned = getDatabase()
          .transaction(() => {
            if (isSmtpHandoffStillOwned(jobId, startedAt)) {
              suppression = resolveScalarSuppression(job, claimedAt, {
                error: previousTargetError,
                evidence: previousEvidence,
                startedAt,
              });
              if (suppression !== "unchanged") {
                return false;
              }
              handoff.envelopeId = prepareSmtpTransaction(jobId, trackedEnvelope !== undefined);
              return true;
            }

            // A recovery path classified the job while the previous target was failing:
            // keep that target's classified failure as an event, then stop without a fallback send.
            if (previousTargetError !== undefined) {
              recordLateOutcome(jobId, lateErrorDetails(classifyMailerError(previousTargetError)));
            }
            settleFailedSmtpHandoff(previousEnvelopeId, previousTargetError);
            return false;
          })
          .immediate();
        if (!isOwned) {
          throw new HandoffAbortedError();
        }
      }

      previousTargetError = undefined;

      previousEvidence =
        hasFallback && test === undefined ? createSmtpEvidenceCollector() : undefined;
      const transport = createTransportForConfig(config, target, previousEvidence);
      try {
        const message = {
          attachments: mapTransportAttachments(job),
          from: job.from,
          headers: job.headers,
          html: job.html,
          messageId: job.messageId,
          subject: job.subject,
          text: job.text,
          to: job.to,
        };
        const { envelopeId } = handoff;
        if (trackedEnvelope === undefined || envelopeId === null) {
          return await transport.sendMail(message);
        }

        const trackedMessage = {
          ...message,
          ...buildTrackedSendOptions(trackedEnvelope, envelopeId),
        };
        try {
          return await withPendingSmtpCallback(envelopeId, async () =>
            transport.sendMail(trackedMessage),
          );
        } catch (error) {
          // The relay may echo the envelope ID. Nothing below sees the original error.
          throw sanitizeTrackedSmtpError(error, envelopeId);
        }
      } catch (error) {
        previousTargetError = error;
        throw error;
      } finally {
        transport.close();
      }
    },
    () => test === undefined,
  ).catch((error: unknown) => {
    if (error instanceof HandoffAbortedError) {
      return null;
    }

    throw error;
  });

  if (attempt === null) {
    if (suppression === "promoted") {
      const promoted = readJobDelivery(jobId);
      if (promoted.kind !== "scalar") {
        return { job: await processStructuredJob(job, promoted) };
      }
    }
    // This attempt no longer owns the job: no send, no final write, no log line.
    return { job: getJobIncludingDeleted(jobId) };
  }

  if (attempt.ok) {
    const result = attempt.value;
    const providerMessageId = result.messageId || null;
    const sentAt = nowIso();
    const { envelopeId } = handoff;
    const sentRecorded = getDatabase().transaction(() => {
      // A tracked success counts only for a handoff that no newer SMTP transaction replaced.
      const isSuperseded = envelopeId !== null && !isSmtpHandoffCurrent(envelopeId);
      const updated = isSuperseded
        ? undefined
        : databaseGet(
            `UPDATE mail_jobs
      SET
        status = ?,
        provider_message_id = ?,
        sent_at = ?,
        next_retry_at = NULL,
        last_error = NULL,
        error_category = NULL,
        error_permanent = NULL,
        error_code = NULL,
        error_stage = NULL,
        provider_response_code = NULL,
        handoff_started_at = NULL,
        updated_at = ?
      WHERE id = ?
        AND (
          (status = 'processing' AND handoff_started_at IS ?)
          OR status = 'delivery_uncertain'
        )
      RETURNING id`,
            "sent",
            providerMessageId,
            sentAt,
            sentAt,
            jobId,
            handoff.startedAt,
          );

      if (!updated) {
        recordLateOutcome(jobId, { lateOutcome: "sent", providerMessageId });
        finalizeLostSmtpHandoffs();
        return false;
      }

      if (
        envelopeId !== null &&
        trackedEnvelope !== undefined &&
        isRecipientAccepted(result.accepted, trackedEnvelope.recipient)
      ) {
        acceptSmtpHandoff(envelopeId, sentAt);
      }
      finalizeLostSmtpHandoffs();

      if (test) {
        databaseRun(
          `INSERT INTO dashboard_test_success (application_id, config_id, config_revision)
          SELECT application_id, id, dashboard_revision FROM smtp_configs
          WHERE id = ? AND application_id = ? AND dashboard_revision = ?
          ON CONFLICT(application_id) DO UPDATE SET
            config_id = excluded.config_id, config_revision = excluded.config_revision`,
          job.configId,
          job.applicationId,
          test.revision,
        );
      } else {
        recordDashboardSend(job, sentAt);
      }
      writeJobEvent(jobId, "sent", { providerMessageId });
      return true;
    })();

    if (sentRecorded) {
      logJobResult({ jobId, retryCount: job.retryCount, status: "sent" });
    }

    return { job: getJobIncludingDeleted(jobId) };
  }

  const { error: attemptError } = attempt;
  const classified = classifyMailerError(attemptError, attempt.debug);
  const errorStage = attemptError instanceof TrackedSmtpError ? attemptError.stage : undefined;
  const retryCount = job.retryCount + 1;
  const nextRetryAt = classified.permanent
    ? null
    : new Date(Date.now() + calculateRetryDelayMs(job.retryCount)).toISOString();
  const nextStatus =
    test && !classified.permanent && handoff.startedAt !== null
      ? "delivery_uncertain"
      : classified.permanent || test
        ? "failed"
        : retryCount >= MAX_AUTOMATIC_ATTEMPTS
          ? "delivery_uncertain"
          : "retry_scheduled";

  const errorRecorded = getDatabase().transaction(() => {
    // NULL-safe guard: without a marker (failure before the handoff) the write is
    // additionally bound to this attempt's claim, so it cannot overwrite a newer attempt.
    const updated = databaseGet(
      `UPDATE mail_jobs
    SET
      status = ?,
      retry_count = ?,
      next_retry_at = ?,
      last_error = ?,
      error_category = ?,
      error_permanent = ?,
      error_code = ?,
      error_stage = ?,
      provider_response_code = ?,
      handoff_started_at = NULL,
      updated_at = ?
    WHERE id = ?
      AND status = 'processing'
      AND handoff_started_at IS ?
      AND (? IS NOT NULL OR processing_started_at IS ?)
    RETURNING id`,
      nextStatus,
      retryCount,
      nextStatus === "retry_scheduled" ? nextRetryAt : null,
      classified.message,
      classified.category,
      classified.permanent ? 1 : 0,
      classified.code || null,
      errorStage ?? null,
      classified.providerResponseCode || null,
      nowIso(),
      jobId,
      handoff.startedAt,
      handoff.startedAt,
      claimedAt,
    );
    settleFailedSmtpHandoff(handoff.envelopeId, attemptError);

    if (!updated) {
      recordLateOutcome(jobId, lateErrorDetails(classified));
      return false;
    }

    writeJobEvent(jobId, nextStatus, {
      code: classified.code,
      permanent: classified.permanent,
      providerResponseCode: classified.providerResponseCode,
    });
    return true;
  })();

  if (!errorRecorded) {
    return { job: getJobIncludingDeleted(jobId) };
  }

  logJobResult({
    errorCategory: classified.category,
    errorCode: classified.code,
    jobId,
    retryCount,
    status: nextStatus,
  });

  return { error: classified, job: getJob(jobId) };
}

const UNREADABLE_RECIPIENTS_ERROR_CODE = "recipient_data_unreadable";

/**
 * Fails a structured job whose stored data cannot be decoded, before any SMTP handoff.
 * The write is bound to the claim of this attempt and stops automatic retries.
 *
 * @param jobId - The claimed job.
 * @param claimedAt - The `processing_started_at` written by this attempt's claim.
 */
function failUnreadableJob(jobId: string, claimedAt: null | string): void {
  const failed = getDatabase().transaction(() => {
    const updated = databaseGet(
      `UPDATE mail_jobs
      SET
        status = 'failed',
        next_retry_at = NULL,
        last_error = 'Stored recipient data is unreadable; the message was not sent.',
        error_category = 'unknown',
        error_permanent = 1,
        error_code = ?,
        error_stage = NULL,
        provider_response_code = NULL,
        updated_at = ?
      WHERE id = ?
        AND status = 'processing'
        AND handoff_started_at IS NULL
        AND processing_started_at IS ?
      RETURNING id`,
      UNREADABLE_RECIPIENTS_ERROR_CODE,
      nowIso(),
      jobId,
      claimedAt,
    );

    if (updated) {
      writeJobEvent(jobId, "failed", { code: UNREADABLE_RECIPIENTS_ERROR_CODE, permanent: true });
      // An earlier attempt may have left a tracked handoff open.
      finalizeLostSmtpHandoffs();
    }

    return updated !== undefined;
  })();

  if (failed) {
    logJobResult({
      errorCategory: "unknown",
      errorCode: UNREADABLE_RECIPIENTS_ERROR_CODE,
      jobId,
      status: "failed",
    });
  }
}

type StructuredAttempt = {
  claimedAt: null | string;
  /** Tracked handoff of the current SMTP transaction, or `null` if it is not tracked. */
  envelopeId: null | string;
  handoffStartedAt: null | string;
  id: string;
  job: MailJob;
  /** Envelope of this attempt, fixed with the handoff marker. */
  recipients: string[];
  /** Envelope addresses of a tracked attempt, fixed with the handoff marker. */
  trackedEnvelope?: TrackedEnvelope;
};

/**
 * Decides whether a structured attempt qualifies for bounce tracking. Like a scalar send,
 * only an approved profile revision and a job whose single recipient is its `to` projection
 * qualify, so its envelope has exactly that recipient. A job with further `to`, `cc` or
 * `bcc` recipients never does. Never throws.
 *
 * @param config - SMTP snapshot of this attempt.
 * @param job - The claimed job.
 * @param recipients - Recipient outcomes as decoded after the claim.
 * @returns The candidate envelope, or `undefined` to send exactly as without tracking.
 */
function resolveStructuredTracking(
  config: SmtpConfigSnapshot,
  job: MailJob,
  recipients: RecipientOutcome[],
): TrackedEnvelope | undefined {
  const tracked = resolveTrackedEnvelope(config.id, config.revision, {
    from: job.from,
    headers: {},
    to: job.to,
  });
  const eligible = getEligibleAddresses(recipients);

  return tracked !== undefined &&
    recipients.length === 1 &&
    eligible.length === 1 &&
    recipients[0].role === "to" &&
    isSameMailAddress(eligible[0], tracked.recipient)
    ? { from: tracked.from, recipient: eligible[0] }
    : undefined;
}

/**
 * Resolves current suppression for recipients that remain eligible for SMTP.
 *
 * @param attempt - The claimed job and its attempt identity.
 * @param commit - Whether the filtered outcomes should be written now.
 * @returns The outcomes used to calculate the next envelope.
 */
function filterStructuredRecipients(
  attempt: StructuredAttempt,
  commit: boolean,
): RecipientOutcome[] {
  const stored = readJobDelivery(attempt.job.id);
  if (stored.kind !== "structured") {
    throw new Error("Job recipient data is unreadable");
  }

  const recipients = stored.delivery.recipients;
  const eligible = getEligibleAddresses(recipients);
  const suppressed = getSuppressedKeys(eligible);
  const eligibleKeys = new Set(eligible.map(recipientKey));
  const filtered = recipients.map((recipient): RecipientOutcome => {
    const key = recipientKey(recipient.address);
    return eligibleKeys.has(key) && suppressed.has(key)
      ? { address: recipient.address, role: recipient.role, status: "suppressed" }
      : recipient;
  });
  if (commit && suppressed.size > 0) {
    writeRecipientOutcomes(attempt.job.id, filtered);
  }
  return filtered;
}

function stopSuppressedStructuredAttempt(
  attempt: StructuredAttempt,
  recipients: RecipientOutcome[],
): void {
  discardOpenSmtpHandoffs(attempt.job.id);
  writeStructuredTransition(
    attempt,
    { providerMessageId: null, results: [] },
    recipients,
    attempt.job.retryCount,
  );
}

function isStructuredAttemptOwned(attempt: StructuredAttempt): boolean {
  const { claimedAt, handoffStartedAt, job } = attempt;
  return (
    databaseGet(
      `SELECT id FROM mail_jobs WHERE id = ? AND status = 'processing'
      AND processing_started_at IS ? AND handoff_started_at IS ? AND deleted_at IS NULL`,
      job.id,
      claimedAt,
      handoffStartedAt,
    ) !== undefined
  );
}

function stopBeforeResolution(attempt: StructuredAttempt): boolean {
  return getDatabase()
    .transaction(() => {
      if (!isStructuredAttemptOwned(attempt)) {
        return true;
      }
      const recipients = filterStructuredRecipients(attempt, false);
      if (getEligibleAddresses(recipients).length > 0) {
        return false;
      }
      stopSuppressedStructuredAttempt(attempt, recipients);
      return true;
    })
    .immediate();
}

function beginStructuredHandoff(
  attempt: StructuredAttempt,
  candidate: TrackedEnvelope | undefined,
): null | Pick<
  StructuredAttempt,
  "envelopeId" | "handoffStartedAt" | "recipients" | "trackedEnvelope"
> {
  const jobId = attempt.job.id;

  return getDatabase()
    .transaction(() => {
      if (!isStructuredAttemptOwned(attempt)) {
        throw new HandoffAbortedError();
      }
      const outcomes = filterStructuredRecipients(attempt, true);
      const recipients = getEligibleAddresses(outcomes);
      if (recipients.length === 0) {
        stopSuppressedStructuredAttempt(attempt, outcomes);
        return null;
      }

      const handoffStartedAt =
        attempt.handoffStartedAt ?? beginSmtpHandoff(jobId, attempt.claimedAt);
      databaseRun(
        `UPDATE mail_jobs SET delivery_attempt_id = ?, delivery_attempt_recipients_json = ?
      WHERE id = ?`,
        attempt.id,
        JSON.stringify(recipients),
        jobId,
      );

      const trackedEnvelope =
        candidate !== undefined &&
        recipients.length === 1 &&
        isSameMailAddress(recipients[0], candidate.recipient)
          ? candidate
          : undefined;
      return {
        envelopeId: prepareSmtpTransaction(jobId, trackedEnvelope !== undefined),
        handoffStartedAt,
        recipients,
        trackedEnvelope,
      };
    })
    .immediate();
}

/**
 * Settles the tracked handoff of a structured attempt after its result was written, in the
 * same transaction. The relay's acceptance counts only for a recorded `sent` transition of
 * a handoff that no newer SMTP transaction superseded; a failure follows the scalar rules.
 *
 * @param attempt - The finished attempt.
 * @param result - Its classified result.
 * @param transition - The transition recorded for it, if any.
 */
function settleStructuredHandoff(
  attempt: StructuredAttempt,
  result: StructuredAttemptResult,
  transition: StructuredTransition | undefined,
): void {
  const { envelopeId, job, trackedEnvelope } = attempt;

  if (result.error !== undefined) {
    settleFailedSmtpHandoff(envelopeId, result.error);
    return;
  }

  if (
    envelopeId !== null &&
    trackedEnvelope !== undefined &&
    transition?.status === "sent" &&
    isSmtpHandoffCurrent(envelopeId) &&
    result.results.some(
      ({ address, status }) =>
        status === "accepted" && isSameMailAddress(address, trackedEnvelope.recipient),
    )
  ) {
    const sentAt = databaseGet("SELECT sent_at FROM mail_jobs WHERE id = ?", job.id)?.sent_at;
    acceptSmtpHandoff(envelopeId, typeof sentAt === "string" ? sentAt : nowIso());
  }
  finalizeLostSmtpHandoffs();
}

function buildStructuredMessage(
  job: MailJob,
  addressing: VisibleAddressing,
  envelopeRecipients: string[],
) {
  if (addressing.legacyEnvelopeFrom !== undefined) {
    return {
      attachments: mapTransportAttachments(job),
      envelope: { from: addressing.legacyEnvelopeFrom, to: envelopeRecipients },
      from: job.from,
      headers: job.headers,
      html: job.html,
      messageId: job.messageId,
      subject: job.subject,
      text: job.text,
      to: [job.to],
    };
  }

  return {
    attachments: mapTransportAttachments(job),
    cc: addressing.cc.length > 0 ? addressing.cc : undefined,
    envelope: { from: job.from, to: envelopeRecipients },
    from: job.from,
    // Second check after the request validation. The list form keeps Nodemailer from
    // reading custom headers named `key` and `value` as one header definition.
    headers: Object.entries(job.headers)
      .filter(([key]) => isAllowedStructuredHeader(key))
      .map(([key, value]) => ({ key, value })),
    html: job.html,
    messageId: job.messageId,
    replyTo: addressing.replyTo,
    subject: job.subject,
    text: job.text,
    to: addressing.to,
  };
}

type StructuredFailure = {
  category: MailerErrorCategory;
  code?: string;
  message: string;
  permanent: boolean;
};

const STRUCTURED_FAILURE_MESSAGES: Record<MailerErrorCategory, string> = {
  auth: "SMTP authentication failed; the message was not sent.",
  config: "The SMTP configuration was rejected; the message was not sent.",
  content: "The SMTP relay refused this attempt before it accepted a recipient.",
  network: "The SMTP connection failed before the relay could accept the message.",
  rate_limit: "The SMTP relay temporarily refused this attempt before it accepted a recipient.",
  tls: "The SMTP connection could not be secured; the message was not sent.",
  unknown: "The delivery attempt failed before the relay could accept the message.",
};

/**
 * Describes why a structured job is not fully accepted. Uses fixed texts only, because the
 * provider's reply can name a blind recipient and these fields appear in general job views.
 *
 * @param results - Results of this attempt.
 * @param recipients - Merged outcomes of the job.
 * @param error - Error thrown by the transport, if any.
 * @returns The sanitized aggregate diagnosis.
 */
function describeStructuredFailure(
  results: RecipientAttemptResult[],
  recipients: RecipientOutcome[],
  error: unknown,
): StructuredFailure {
  if (recipients.some((recipient) => recipient.status === "uncertain")) {
    return {
      category: "unknown",
      code: HANDOFF_INTERRUPTED_ERROR_CODE,
      message:
        "The SMTP relay did not confirm the outcome for every recipient; the message may already have been delivered.",
      permanent: false,
    };
  }

  if (
    recipients.some(({ status }) => status === "suppressed") &&
    recipients.every(({ status }) => status === "accepted" || status === "suppressed")
  ) {
    return {
      category: "content",
      code: recipientSuppressedCode,
      message: "One or more recipients are suppressed.",
      permanent: true,
    };
  }

  const classified = classifyMailerError(error ?? {});
  // eslint-disable-next-line regexp/require-unicode-sets-regexp -- The frontend typecheck compiles this source for a target without the `v` flag.
  const code = /^[A-Z][A-Z\d_]{1,39}$/u.test(classified.code ?? "") ? classified.code : undefined;

  if (results.some((result) => result.status === "unreached")) {
    const { category, permanent } = classified;

    return { category, code, message: STRUCTURED_FAILURE_MESSAGES[category], permanent };
  }

  const isPermanent = recipients.every(
    (recipient) =>
      recipient.status === "accepted" ||
      recipient.status === "rejected" ||
      recipient.status === "suppressed",
  );

  return {
    category: isPermanent ? "content" : "rate_limit",
    code: code ?? "EENVELOPE",
    message: isPermanent
      ? "The SMTP relay permanently refused at least one recipient."
      : "The SMTP relay temporarily refused at least one recipient.",
    permanent: isPermanent,
  };
}

type StructuredAttemptResult = {
  error?: unknown;
  providerMessageId: null | string;
  results: RecipientAttemptResult[];
};

type StructuredTransition = {
  failure?: StructuredFailure;
  retryCount: number;
  status: "delivery_uncertain" | "failed" | "retry_scheduled" | "sent";
};

/**
 * Writes the merged outcomes, the job status and its event for one structured attempt.
 * Must run inside the transaction that checked the ownership of the attempt.
 *
 * @param attempt - The attempt that owns the job.
 * @param result - Classified result of the attempt.
 * @param recipients - Merged outcomes.
 * @param previousRetryCount - The stored `retry_count` before this attempt.
 * @returns The transition for the job log.
 */
function writeStructuredTransition(
  attempt: StructuredAttempt,
  result: StructuredAttemptResult,
  recipients: RecipientOutcome[],
  previousRetryCount: number,
): StructuredTransition {
  const { job } = attempt;
  const now = nowIso();

  if (recipients.every((recipient) => recipient.status === "accepted")) {
    databaseRun(
      `UPDATE mail_jobs
      SET
        status = 'sent',
        provider_message_id = ?,
        recipient_outcomes_json = ?,
        sent_at = ?,
        next_retry_at = NULL,
        last_error = NULL,
        error_category = NULL,
        error_permanent = NULL,
        error_code = NULL,
        error_stage = NULL,
        provider_response_code = NULL,
        handoff_started_at = NULL,
        delivery_attempt_id = NULL,
        delivery_attempt_recipients_json = NULL,
        updated_at = ?
      WHERE id = ?`,
      result.providerMessageId,
      JSON.stringify(recipients),
      now,
      now,
      job.id,
    );
    recordDashboardSend(job, now);
    writeJobEvent(job.id, "sent", { providerMessageId: result.providerMessageId });

    return { retryCount: previousRetryCount, status: "sent" };
  }

  const failure = describeStructuredFailure(result.results, recipients, result.error);
  const retryCount = previousRetryCount + (result.results.length === 0 ? 0 : 1);
  const isUncertain = failure.code === HANDOFF_INTERRUPTED_ERROR_CODE;
  const canRetry =
    !isUncertain &&
    retryCount < MAX_AUTOMATIC_ATTEMPTS &&
    getEligibleAddresses(recipients).length > 0;
  const status = isUncertain ? "delivery_uncertain" : canRetry ? "retry_scheduled" : "failed";
  // Only a scheduled retry attempts the eligible recipients again; every other outcome ends
  // their automatic attempts, so their state must not promise one.
  const finalRecipients =
    status === "retry_scheduled" ? recipients : exhaustEligibleRecipients(recipients);
  const providerResponseCode = getSharedSmtpCode(finalRecipients);

  databaseRun(
    `UPDATE mail_jobs
    SET
      status = ?,
      retry_count = ?,
      next_retry_at = ?,
      provider_message_id = COALESCE(?, provider_message_id),
      recipient_outcomes_json = ?,
      last_error = ?,
      error_category = ?,
      error_permanent = ?,
      error_code = ?,
      error_stage = ?,
      provider_response_code = ?,
      handoff_started_at = NULL,
      delivery_attempt_id = NULL,
      delivery_attempt_recipients_json = NULL,
      updated_at = ?
    WHERE id = ?`,
    status,
    retryCount,
    canRetry
      ? new Date(Date.now() + calculateRetryDelayMs(previousRetryCount)).toISOString()
      : null,
    result.providerMessageId,
    JSON.stringify(finalRecipients),
    failure.message,
    failure.category,
    failure.permanent ? 1 : 0,
    failure.code ?? null,
    (result.error instanceof TrackedSmtpError ? result.error.stage : undefined) ?? null,
    providerResponseCode ?? null,
    now,
    job.id,
  );
  writeJobEvent(job.id, status, {
    code: failure.code,
    permanent: failure.permanent,
    providerResponseCode,
  });

  return { failure, retryCount, status };
}

/**
 * Reconciles a result that arrived after recovery already marked the attempt as uncertain.
 * All outcomes are merged, but the job never gets another automatic attempt: it becomes
 * `sent` when every recipient is accepted, `failed` with `recipient_suppressed` when all
 * recipients are accepted or suppressed and at least one is suppressed, and otherwise stays
 * `delivery_uncertain`.
 *
 * @param attempt - The attempt that recovery interrupted.
 * @param result - Its late result.
 * @param record - Current row, already checked to belong to this attempt.
 * @returns The transition for the job log, or `undefined` while the job stays uncertain.
 */
function mergeLateStructuredResult(
  attempt: StructuredAttempt,
  result: StructuredAttemptResult,
  record: DatabaseRecord,
): StructuredTransition | undefined {
  const stored = readStoredDelivery(record);

  if (stored.kind === "structured") {
    const recipients = mergeAttemptResults(stored.delivery.recipients, result.results, true);

    if (recipients.every(({ status }) => status === "accepted" || status === "suppressed")) {
      return writeStructuredTransition(attempt, result, recipients, Number(record.retry_count));
    }

    databaseRun(
      `UPDATE mail_jobs
      SET
        provider_message_id = COALESCE(?, provider_message_id),
        recipient_outcomes_json = ?,
        updated_at = ?
      WHERE id = ?`,
      result.providerMessageId,
      // The job stays uncertain and gets no automatic attempt, so nothing remains eligible.
      JSON.stringify(exhaustEligibleRecipients(recipients)),
      nowIso(),
      attempt.job.id,
    );
  }

  recordLateStructuredOutcome(attempt, result);
  return undefined;
}

// Event details carry the classification only, never an address or provider text.
function recordLateStructuredOutcome(
  attempt: StructuredAttempt,
  result: StructuredAttemptResult,
): void {
  const acceptedCount = result.results.filter(({ status }) => status === "accepted").length;

  if (acceptedCount > 0 && acceptedCount === result.results.length) {
    recordLateOutcome(attempt.job.id, {
      lateOutcome: "sent",
      providerMessageId: result.providerMessageId,
    });
    return;
  }

  const outcomes = mergeAttemptResults(
    result.results.map(({ address }) => ({ address, role: "to", status: "pending" })),
    result.results,
    false,
  );
  const failure = describeStructuredFailure(result.results, outcomes, result.error);

  recordLateOutcome(attempt.job.id, {
    code: failure.code,
    lateOutcome: acceptedCount > 0 ? "partial" : "error",
    permanent: failure.permanent,
    providerResponseCode: getSharedSmtpCode(outcomes),
  });
}

/**
 * Applies the result of a structured attempt to the job row. Must run inside the
 * transaction of {@link recordStructuredResult}.
 *
 * @param attempt - The finished attempt.
 * @param result - Its classified result.
 * @returns The transition for the job log, or `undefined` if none was recorded.
 */
function applyStructuredResult(
  attempt: StructuredAttempt,
  result: StructuredAttemptResult,
): StructuredTransition | undefined {
  const jobId = attempt.job.id;
  const record = databaseGet(
    `SELECT
      status,
      retry_count,
      processing_started_at,
      handoff_started_at,
      delivery_attempt_id,
      addressing_json,
      recipient_outcomes_json
    FROM mail_jobs
    WHERE id = ?
      AND deleted_at IS NULL`,
    jobId,
  );
  const isInterrupted =
    record?.status === "delivery_uncertain" && record.delivery_attempt_id === attempt.id;
  // Without a handoff the attempt is identified by its claim alone.
  const isOwner =
    record?.status === "processing" &&
    record.processing_started_at === attempt.claimedAt &&
    record.handoff_started_at === attempt.handoffStartedAt &&
    record.delivery_attempt_id === (attempt.handoffStartedAt === null ? null : attempt.id);

  if (record && isInterrupted) {
    return mergeLateStructuredResult(attempt, result, record);
  }

  if (!record || !isOwner) {
    recordLateStructuredOutcome(attempt, result);
    return undefined;
  }

  const stored = readStoredDelivery(record);

  if (stored.kind !== "structured") {
    if (attempt.handoffStartedAt === null) {
      failUnreadableJob(jobId, attempt.claimedAt);
      return undefined;
    }

    // Damaged while the attempt was running: the outcome cannot be recorded, so the
    // job stops as uncertain. Reads omit the recipients and a manual retry refuses.
    return stopUnreadableAttempt(jobId, Number(record.retry_count));
  }

  const recipients = mergeAttemptResults(
    stored.delivery.recipients,
    result.results,
    classifyMailerError(result.error ?? {}).permanent,
  );

  return writeStructuredTransition(attempt, result, recipients, Number(record.retry_count));
}

/**
 * Records the result of a structured attempt in one transaction that is fenced by the
 * attempt's claim and handoff identity. Outcomes are always merged into the state read
 * inside this transaction, so a concurrent reconciliation is never overwritten. The same
 * transaction settles the attempt's tracked handoff.
 *
 * @param attempt - The finished attempt.
 * @param result - Its classified result.
 */
function recordStructuredResult(attempt: StructuredAttempt, result: StructuredAttemptResult): void {
  const jobId = attempt.job.id;
  const transition = getDatabase()
    .transaction((): StructuredTransition | undefined => {
      const recorded = applyStructuredResult(attempt, result);
      settleStructuredHandoff(attempt, result, recorded);
      return recorded;
    })
    .immediate();

  if (transition) {
    logJobResult({
      errorCategory: transition.failure?.category,
      errorCode: transition.failure?.code,
      jobId,
      retryCount: transition.retryCount,
      status: transition.status,
    });
  }
}

function stopUnreadableAttempt(jobId: string, retryCount: number): StructuredTransition {
  const failure: StructuredFailure = {
    category: "unknown",
    code: HANDOFF_INTERRUPTED_ERROR_CODE,
    message:
      "Stored recipient data became unreadable; the message may already have been delivered.",
    permanent: false,
  };

  databaseRun(
    `UPDATE mail_jobs
    SET
      status = 'delivery_uncertain',
      next_retry_at = NULL,
      last_error = ?,
      error_category = ?,
      error_permanent = 0,
      error_code = ?,
      error_stage = NULL,
      provider_response_code = NULL,
      handoff_started_at = NULL,
      updated_at = ?
    WHERE id = ?`,
    failure.message,
    failure.category,
    HANDOFF_INTERRUPTED_ERROR_CODE,
    nowIso(),
    jobId,
  );
  writeJobEvent(jobId, "delivery_uncertain", { code: failure.code, permanent: false });

  return { failure, retryCount, status: "delivery_uncertain" };
}

/**
 * Sends a claimed structured job to its eligible recipients and records one explicit
 * outcome per attempted recipient.
 *
 * The visible headers always carry the original addressing, while the SMTP envelope holds
 * the pending and deferred recipients only. Another resolved target is tried only after
 * evidence that the previous one could not have accepted the message and refused no
 * recipient. Ownership checks follow the scalar path, see {@link processClaimedJobDetailed}.
 *
 * @param job - The job as returned by the claim of this attempt.
 * @param stored - Structured state as decoded after the claim.
 * @returns The current job.
 */
async function processStructuredJob(
  job: MailJob,
  stored: Exclude<StoredDelivery, { kind: "scalar" }>,
): Promise<MailJob> {
  const claimedAt = job.processingStartedAt ?? null;

  if (
    stored.kind === "malformed" ||
    getEligibleAddresses(stored.delivery.recipients).length === 0
  ) {
    failUnreadableJob(job.id, claimedAt);
    return getJob(job.id);
  }

  const { addressing, recipients } = stored.delivery;
  const attempt: StructuredAttempt = {
    claimedAt,
    envelopeId: null,
    handoffStartedAt: null,
    id: createId("attempt"),
    job,
    recipients: getEligibleAddresses(recipients),
  };
  if (stopBeforeResolution(attempt)) {
    return getJobIncludingDeleted(job.id);
  }
  const config = readConfigSecret(job.configId);
  const trackingCandidate =
    addressing.legacyEnvelopeFrom === undefined
      ? resolveStructuredTracking(config, job, recipients)
      : undefined;
  // Evidence of the latest target; stays unset until a message is handed to a transport.
  let evidence: SmtpEvidenceCollector | undefined;
  let lastError: unknown;
  // Unsanitized error of a tracked transaction. It stays in memory for the recipient
  // classification, which keeps only phases and reply codes.
  let lastRawError: unknown;

  const classifyFailure = (error: unknown): RecipientAttemptResult[] =>
    evidence
      ? classifySmtpFailure(
          attempt.recipients,
          error === lastError ? lastRawError : error,
          evidence.evidence,
        )
      : attempt.recipients.map((address) => ({ address, status: "unreached" }));

  const sent = await withResolvedSmtpTargets(
    config,
    "send",
    async (target) => {
      const next = beginStructuredHandoff(attempt, trackingCandidate);
      if (next === null) {
        throw new SuppressedHandoffError();
      }
      Object.assign(attempt, next);

      const collector = createSmtpEvidenceCollector();
      const transport = createTransportForConfig(config, target, collector);
      evidence = collector;

      const message = buildStructuredMessage(job, addressing, attempt.recipients);
      const { envelopeId, trackedEnvelope } = attempt;

      try {
        if (trackedEnvelope === undefined || envelopeId === null) {
          return await transport.sendMail(message);
        }

        const trackedMessage = {
          ...message,
          ...buildTrackedSendOptions(trackedEnvelope, envelopeId),
        };
        return await withPendingSmtpCallback(envelopeId, async () =>
          transport.sendMail(trackedMessage),
        );
      } catch (error) {
        lastRawError = error;
        // The relay may echo the envelope ID: only the sanitized error leaves this attempt.
        lastError = envelopeId === null ? error : sanitizeTrackedSmtpError(error, envelopeId);
        throw lastError;
      } finally {
        transport.close();
      }
    },
    (error) => classifyFailure(error).every(({ status }) => status === "unreached"),
  ).catch((error: unknown) => {
    if (error instanceof SuppressedHandoffError) {
      return "suppressed" as const;
    }
    if (error instanceof HandoffAbortedError) {
      return null;
    }

    throw error;
  });

  if (sent === "suppressed") {
    return getJobIncludingDeleted(job.id);
  }
  if (sent === null) {
    // This attempt no longer owns the job. A target that already failed is still reported,
    // because recovery may be waiting for the outcome of this attempt.
    if (evidence) {
      recordStructuredResult(attempt, {
        error: lastError,
        providerMessageId: null,
        results: classifyFailure(lastError),
      });
    }
  } else if (sent.ok && evidence) {
    recordStructuredResult(attempt, {
      providerMessageId: sent.value.messageId || null,
      results: classifySmtpSuccess(attempt.recipients, sent.value, evidence.evidence),
    });
  } else if (!sent.ok) {
    recordStructuredResult(attempt, {
      error: sent.error,
      providerMessageId: null,
      results: classifyFailure(sent.error),
    });
  }

  return getJob(job.id);
}

async function processClaimedJob(job: MailJob): Promise<MailJob> {
  return (await processClaimedJobDetailed(job)).job;
}

export function setSmtpTestDependencies(
  dependencies: Partial<{
    createMailerTransport: typeof createMailerTransport;
    lookupSmtpHost: typeof lookupSmtpHost;
  }>,
): void {
  if (dependencies.lookupSmtpHost) {
    lookupSmtpHost = dependencies.lookupSmtpHost;
  }

  if (dependencies.createMailerTransport) {
    createMailerTransport = dependencies.createMailerTransport;
  }
}

export function resetSmtpTestDependencies(): void {
  lookupSmtpHost = dnsLookup;
  createMailerTransport = createTransport;
  resetPendingSmtpCallbacks();
  resetBounceTrackingNotices();
}

/**
 * Runs the full retention sweep: mail job purge/redaction and API failure purge.
 *
 * Delegates to {@link applyJobRetention} and {@link applyApiFailureRetention} using
 * the configured `API_FAILURE_RETENTION_DAYS` value. Called periodically by the
 * worker's retention timer.
 *
 * @param now - ISO timestamp used as the reference point for all cutoff calculations.
 */
export function runRetention(now = nowIso()): void {
  const cutoff = dashboardSendCutoff(new Date(now));
  databaseRun("DELETE FROM dashboard_send_ledger WHERE sent_at <= ?", cutoff);
  applyJobRetention(now);
  applyApiFailureRetention(getApiFailureRetentionDays(), now);
}

/**
 * Processes up to `limit` due mail jobs in a single worker tick.
 *
 * First reaps any timed-out processing jobs (see {@link reapTimedOutProcessingJobs}),
 * then claims and processes queued or retry-scheduled jobs one at a time, oldest
 * first, until the limit is reached or the queue is empty. Each job is claimed
 * atomically via a conditional UPDATE to prevent double-processing.
 *
 * @param limit - Maximum number of jobs to process in this tick. Defaults to 10.
 * @param options - Optional controls for this tick.
 * @param options.shouldStop - Checked before every claim, never after one. When it
 *   returns `true`, the tick stops without claiming another job. A job that has
 *   already been claimed always finishes processing; jobs not yet claimed stay
 *   `queued` or `retry_scheduled` for a later tick.
 * @returns The final state of each processed job.
 */
export async function processDueJobs(
  limit = 10,
  options: { shouldStop?: () => boolean } = {},
): Promise<MailJob[]> {
  reapTimedOutProcessingJobs();
  const processed: MailJob[] = [];

  for (let index = 0; index < limit; index += 1) {
    if (options.shouldStop?.()) {
      break;
    }

    const claimedJob = claimNextDueJob(nowIso());

    if (!claimedJob) {
      break;
    }

    if (claimedJob !== "unreadable") {
      processed.push(await processClaimedJob(claimedJob));
    }
  }

  return processed;
}

/**
 * Claims and processes a single mail job by ID.
 *
 * Returns the current job state unchanged if the job is deleted, paused, already
 * sent, or currently being processed by another concurrent tick. The claim is
 * performed atomically with a conditional UPDATE so only one worker tick can
 * process the job at a time.
 *
 * @param jobId - The ID of the job to process.
 * @returns The final state of the job after processing, or the unchanged state if the job was skipped.
 */
export async function processJob(jobId: string): Promise<MailJob> {
  const current = getJob(jobId);

  if (
    current.deletedAt ||
    current.status === "paused" ||
    current.status === "sent" ||
    current.status === "processing"
  ) {
    return current;
  }

  const claimedJob = claimJobById(jobId, nowIso());

  if (!claimedJob || claimedJob === "unreadable") {
    return getJob(jobId);
  }

  return processClaimedJob(claimedJob);
}
