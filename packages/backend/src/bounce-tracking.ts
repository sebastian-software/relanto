/* eslint-disable regexp/require-unicode-sets-regexp -- The frontend type-checks this source with an ES2022 target, which has no v flag. */
import type { SendMailOptions } from "nodemailer";

import MailComposer from "nodemailer/lib/mail-composer";

import type { MailJob } from "./types.js";

import { getDatabase } from "./db.js";
import { isSameMailAddress } from "./delivery-report.js";
import { getSmtpBounceConfigIfValid, type SmtpBounceConfig } from "./env.js";

/**
 * Send-side rules of asynchronous bounce tracking: which sends are tracked, which SMTP
 * options they use, and how their SMTP errors are sanitized.
 */

/** SMTP stage stored in `mail_jobs.error_stage` when the relay refused the bounce address. */
export const ENVELOPE_SENDER_STAGE = "envelope_sender";

/** Envelope addresses of a send that qualifies for bounce tracking. */
export type TrackedEnvelope = {
  from: string;
  recipient: string;
};

type TrackedMessage = Pick<MailJob, "from" | "headers" | "to">;

/** Profile revisions that were already reported as unapproved by an affected send. */
const reportedRevisions = new Set<string>();

/**
 * Reads the effective envelope using the same composer as the SMTP transport.
 *
 * @param message - Message addressing and its original headers.
 * @returns The sender and actual routing destinations.
 */
export function composeLegacyEnvelope(message: TrackedMessage): {
  from: false | string;
  to: string[];
} {
  const { from, to } = new MailComposer({
    from: message.from,
    headers: message.headers,
    to: message.to,
  })
    .compile()
    .getEnvelope();

  return { from, to: typeof to === "string" ? [to] : to };
}

/**
 * Determines the SMTP recipient as nodemailer does for the same message. Caller headers can
 * add `Cc` and `Bcc` recipients in any spelling, so nodemailer's own composer decides.
 *
 * @param message - Sender, recipient and caller headers of the job.
 * @returns The only SMTP recipient if it is the job's `to`, otherwise `undefined`.
 */
function getSingleRecipient(message: TrackedMessage): string | undefined {
  const { to: recipients } = composeLegacyEnvelope(message);
  const recipient = recipients.at(0);

  return recipients.length === 1 &&
    recipient !== undefined &&
    isSameMailAddress(recipient, message.to)
    ? recipient
    : undefined;
}

function logUnapprovedRevision(configId: string, revision: number): void {
  console.warn(
    `[smtp-bounce] SMTP profile ${configId} is approved for another revision; current revision is ${String(revision)}. Its sends use the previous return path and are not tracked.`,
  );
}

function reportUnapprovedSend(configId: string, revision: number): void {
  const key = `${configId}:${String(revision)}`;

  if (!reportedRevisions.has(key)) {
    reportedRevisions.add(key);
    logUnapprovedRevision(configId, revision);
  }
}

/**
 * Decides whether a send is tracked. Only an approved profile in exactly its approved
 * revision qualifies, and only for a message whose single SMTP recipient is the job's `to`.
 * Never throws: an unusable configuration or message means an untracked send.
 *
 * @param configId - SMTP profile used for the send.
 * @param revision - Revision from the same configuration snapshot as the send.
 * @param message - Sender, recipient and caller headers of the job.
 * @returns The envelope to use, or `undefined` to send exactly as without tracking.
 */
export function resolveTrackedEnvelope(
  configId: string,
  revision: number,
  message: TrackedMessage,
): TrackedEnvelope | undefined {
  const bounceConfig = getSmtpBounceConfigIfValid();
  const approval = bounceConfig?.approvals.find((entry) => entry.configId === configId);

  if (bounceConfig === undefined || approval === undefined) {
    return undefined;
  }

  if (approval.revision !== revision) {
    reportUnapprovedSend(configId, revision);
    return undefined;
  }

  try {
    const recipient = getSingleRecipient(message);
    return recipient === undefined ? undefined : { from: bounceConfig.envelopeFrom, recipient };
  } catch {
    return undefined;
  }
}

/**
 * Logs one notice per approved profile whose current revision differs from the approved one.
 *
 * @param bounceConfig - The active bounce configuration.
 */
export function reportUnapprovedRevisions(bounceConfig: SmtpBounceConfig): void {
  const readRevision = getDatabase()
    .prepare<[string], number>("SELECT dashboard_revision FROM smtp_configs WHERE id = ?")
    .pluck();

  for (const approval of bounceConfig.approvals) {
    const revision = readRevision.get(approval.configId);
    if (revision !== undefined && revision !== approval.revision) {
      logUnapprovedRevision(approval.configId, revision);
    }
  }
}

/**
 * Builds the additional nodemailer options of a tracked send. The visible `From` header and
 * the recipient stay unchanged. A relay without the DSN extension ignores the `dsn` options.
 *
 * @param envelope - Envelope addresses from {@link resolveTrackedEnvelope}.
 * @param envelopeId - The handoff's opaque envelope ID.
 * @returns Options to merge into the `sendMail` call.
 */
export function buildTrackedSendOptions(
  envelope: TrackedEnvelope,
  envelopeId: string,
): Pick<SendMailOptions, "envelope"> & {
  dsn: { envid: string; notify: ["FAILURE", "DELAY"]; orcpt: string; ret: "HDRS" };
} {
  return {
    dsn: {
      envid: envelopeId,
      notify: ["FAILURE", "DELAY"],
      orcpt: `rfc822;${envelope.recipient}`,
      ret: "HDRS",
    },
    envelope: { from: envelope.from, to: [envelope.recipient] },
  };
}

/**
 * Checks that the relay confirmed the tracked recipient.
 *
 * @param accepted - The `accepted` list of nodemailer's send result.
 * @param recipient - The recipient of the tracked envelope.
 * @returns `true` if the relay accepted the recipient.
 */
export function isRecipientAccepted(accepted: unknown, recipient: string): boolean {
  return (
    Array.isArray(accepted) &&
    accepted.some((entry) => typeof entry === "string" && isSameMailAddress(entry, recipient))
  );
}

/** Shortest run of envelope ID characters that counts as a partial echo. */
const ENVELOPE_ID_FRAGMENT_LENGTH = 8;
const ENCODED_BYTE_PATTERN = /[%+=](?<hex>[\da-f]{2})/giu;
const BASE64_TOKEN_PATTERN = /[\w+/-]{11,}/gu;

const MINIMUM_REJECTION_CODE = 400;

function containsFragment(text: string, secret: string): boolean {
  for (let start = 0; start + ENVELOPE_ID_FRAGMENT_LENGTH <= secret.length; start += 1) {
    if (text.includes(secret.slice(start, start + ENVELOPE_ID_FRAGMENT_LENGTH))) {
      return true;
    }
  }
  return false;
}

/**
 * Detects the envelope ID in SMTP reply text, also if the relay cut, wrapped or re-encoded it
 * (xtext, percent, quoted-printable, hexadecimal or base64).
 *
 * @param text - Reply text of the relay.
 * @param envelopeId - The envelope ID of the transaction.
 * @returns `true` if the text can reveal at least a part of the ID.
 */
function echoesEnvelopeId(text: string, envelopeId: string): boolean {
  const decoded = text.replaceAll(ENCODED_BYTE_PATTERN, (_match, hex: string) =>
    String.fromCodePoint(Number.parseInt(hex, 16)),
  );
  const base64Decoded = (text.match(BASE64_TOKEN_PATTERN) ?? []).map((token) =>
    Buffer.from(token, "base64").toString("latin1"),
  );
  const hexEncodedId = Buffer.from(envelopeId, "latin1").toString("hex");

  return [text, decoded, ...base64Decoded].some((candidate) => {
    // The ID is lowercase hexadecimal, so separators and line breaks can simply be dropped.
    const compact = candidate.toLowerCase().replaceAll(/[^\da-f]/gu, "");
    return containsFragment(compact, envelopeId) || containsFragment(compact, hexEncodedId);
  });
}

/** SMTP failure of a tracked send, reduced to fields that cannot carry the envelope ID. */
export class TrackedSmtpError extends Error {
  public readonly code?: string;
  public readonly command?: string;
  public readonly responseCode?: number;

  public constructor(
    message: string,
    details: { code?: string; command?: string; responseCode?: number },
  ) {
    super(message);
    this.name = "TrackedSmtpError";
    this.code = details.code;
    this.command = details.command;
    this.responseCode = details.responseCode;
  }

  /**
   * Whether the relay answered the envelope or the message with a refusal. Connection
   * failures are no proof, because the acknowledgement itself may have been lost.
   *
   * @returns `true` if the relay definitively did not accept the message.
   */
  public get isDefinitiveRejection(): boolean {
    return (
      (this.code === "EENVELOPE" || this.code === "EMESSAGE") &&
      this.responseCode !== undefined &&
      this.responseCode >= MINIMUM_REJECTION_CODE
    );
  }

  /**
   * Normalized stage for `mail_jobs.error_stage`.
   *
   * @returns The stage of a refused envelope sender, otherwise `undefined`.
   */
  public get stage(): string | undefined {
    return this.isDefinitiveRejection && this.command === "MAIL FROM"
      ? ENVELOPE_SENDER_STAGE
      : undefined;
  }
}

/**
 * Converts an SMTP error of a tracked send before it reaches the shared failure path.
 *
 * The result has no `cause`: the original error object carries the raw relay reply, which
 * may echo the envelope ID. If the reply text echoes the ID, it is replaced as a whole and
 * only the reply code remains.
 *
 * @param error - The error thrown by nodemailer.
 * @param envelopeId - The envelope ID of the failed transaction.
 * @returns An error that is safe to classify, persist and log.
 */
export function sanitizeTrackedSmtpError(error: unknown, envelopeId: string): TrackedSmtpError {
  const read = (key: string): unknown =>
    typeof error === "object" && error !== null ? Reflect.get(error, key) : undefined;
  const code = read("code");
  const command = read("command");
  const responseCode = read("responseCode");
  const details = {
    code: typeof code === "string" ? code : undefined,
    command: typeof command === "string" ? command : undefined,
    responseCode: typeof responseCode === "number" ? responseCode : undefined,
  };
  const message = error instanceof Error ? error.message : "Unknown mailer error";

  if (!echoesEnvelopeId(message, envelopeId)) {
    return new TrackedSmtpError(message, details);
  }

  return new TrackedSmtpError(
    details.responseCode === undefined
      ? "SMTP transaction failed (details withheld)"
      : `SMTP relay replied with ${String(details.responseCode)} (reply text withheld)`,
    details,
  );
}

/** Forgets which revisions were reported. Only for tests. */
export function resetBounceTrackingNotices(): void {
  reportedRevisions.clear();
}
