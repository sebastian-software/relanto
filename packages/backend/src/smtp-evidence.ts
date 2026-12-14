/* eslint-disable regexp/require-unicode-sets-regexp -- The frontend typecheck compiles this source for a target without the `v` flag. */
/**
 * Evidence of one SMTP attempt of a structured job. The collector reduces Nodemailer's
 * transaction log to command phases and numeric reply codes; the classifiers turn that
 * evidence and Nodemailer's result or error into one explicit result per recipient.
 *
 * Reply texts can name blind recipients, so neither raw commands nor replies are kept.
 */
import type { RecipientAttemptResult } from "./recipients.js";

import { recipientKey } from "./recipients.js";

const FIRST_FAILURE_CODE = 400;
const FIRST_PERMANENT_CODE = 500;
const LAST_PERMANENT_CODE = 599;
const TOO_MANY_RECIPIENTS_CODE = 552;

type ExpectedReply =
  | { command: "data" | "mail" | "message" | "other" }
  | { command: "rcpt"; recipient: string };

type SmtpEvidence = {
  /** Recipients whose RCPT command got a positive reply. */
  admitted: Set<string>;
  /** Whether the relay admitted DATA, so the message content may have been sent. */
  dataAdmitted: boolean;
  /** Failure reply to DATA or, after DATA was admitted, to the completed message. */
  dataFailureCode?: number;
  mailRefused: boolean;
  /** Recipients whose RCPT command was refused, with the reply code when it was readable. */
  refused: Map<string, number | undefined>;
  /**
   * Whether Nodemailer used the logger at all. Its transaction log is then complete, so a
   * missing command proves that the command was not sent.
   */
  transcriptAttached: boolean;
};

type SmtpLogMethod = (entry: unknown, message?: unknown) => void;

export type SmtpEvidenceCollector = {
  readonly evidence: Readonly<SmtpEvidence>;
  /** Logger for exactly one transport, to be used with `transactionLog`, never `debug`. */
  readonly logger: Record<
    "debug" | "error" | "fatal" | "info" | "level" | "trace" | "warn",
    SmtpLogMethod
  >;
};

function readReplyCode(reply: string): number | undefined {
  const code = /^\d{3}(?!\d)/u.exec(reply)?.[0];

  return code === undefined ? undefined : Number(code);
}

// Nodemailer itself only checks the first digit of these replies.
function isPositiveReply(reply: string): boolean {
  return reply.startsWith("2");
}

function readCommand(command: string): ExpectedReply | undefined {
  const recipient = /^RCPT TO:<(?<address>[^>]*)>/u.exec(command)?.groups?.address;

  if (recipient !== undefined) {
    return { command: "rcpt", recipient: recipientKey(recipient) };
  }

  if (command.startsWith("MAIL FROM:")) {
    return { command: "mail" };
  }

  if (command === "DATA") {
    return { command: "data" };
  }

  // "." only ends an empty message. DATA already queued the reply for it.
  return command === "." ? undefined : { command: "other" };
}

/**
 * Creates the evidence collector for one attempt against one resolved target.
 *
 * Replies are matched to commands in order, which holds for sequential SMTP and for
 * PIPELINING, where DATA is sent before the RCPT replies arrive. Everything before
 * `MAIL FROM`, including authentication, is dropped.
 *
 * @returns The collector with its logger and live evidence.
 */
export function createSmtpEvidenceCollector(): SmtpEvidenceCollector {
  const evidence: SmtpEvidence = {
    admitted: new Set(),
    dataAdmitted: false,
    mailRefused: false,
    refused: new Map(),
    transcriptAttached: false,
  };
  const expectedReplies: ExpectedReply[] = [];
  let transactionStarted = false;

  function observeCommand(command: string): void {
    const expected = readCommand(command);
    transactionStarted ||= expected?.command === "mail";

    if (transactionStarted && expected) {
      expectedReplies.push(expected);
    }
  }

  function observeReply(reply: string): void {
    const expected = expectedReplies.shift();

    if (!expected) {
      return;
    }

    if (expected.command === "rcpt") {
      observeRecipientReply(expected.recipient, reply);
    } else if (expected.command === "mail") {
      evidence.mailRefused = !isPositiveReply(reply);
    } else if (expected.command === "data" && (isPositiveReply(reply) || reply.startsWith("3"))) {
      evidence.dataAdmitted = true;
      expectedReplies.push({ command: "message" });
    } else if (expected.command !== "other") {
      observeDataFailure(reply);
    }
  }

  function observeRecipientReply(recipient: string, reply: string): void {
    if (isPositiveReply(reply)) {
      evidence.admitted.add(recipient);
    } else {
      evidence.refused.set(recipient, readReplyCode(reply));
    }
  }

  function observeDataFailure(reply: string): void {
    const code = readReplyCode(reply);

    if (code !== undefined && code >= FIRST_FAILURE_CODE) {
      evidence.dataFailureCode = code;
    }
  }

  const observe: SmtpLogMethod = (entry, message) => {
    evidence.transcriptAttached = true;

    if (
      typeof message !== "string" ||
      typeof entry !== "object" ||
      entry === null ||
      !("tnx" in entry)
    ) {
      return;
    }

    if (entry.tnx === "client") {
      observeCommand(message);
    } else if (entry.tnx === "server") {
      observeReply(message);
    }
  };

  return {
    evidence,
    logger: {
      debug: observe,
      error: observe,
      fatal: observe,
      info: observe,
      level: observe,
      trace: observe,
      warn: observe,
    },
  };
}

type TransportReport = {
  accepted: Set<string>;
  code?: string;
  command?: string;
  originalCode?: string;
  refused: Map<string, number | undefined>;
  responseCode?: number;
  timeoutType?: string;
};

function readString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function readAddressKeys(value: unknown): string[] {
  return (Array.isArray(value) ? value : []).flatMap((entry: unknown) => {
    const address: unknown =
      typeof entry === "object" && entry !== null && "address" in entry ? entry.address : entry;

    return typeof address === "string" ? [recipientKey(address)] : [];
  });
}

function readField(source: unknown, field: string): unknown {
  return typeof source === "object" && source !== null ? Reflect.get(source, field) : undefined;
}

// Nodemailer's result and error types leave out several fields, so both are read as unknown.
function readTransportReport(source: unknown): TransportReport {
  const refused = new Map<string, number | undefined>();

  for (const key of readAddressKeys(readField(source, "rejected"))) {
    refused.set(key, undefined);
  }

  const rejectedErrors = readField(source, "rejectedErrors");

  for (const error of Array.isArray(rejectedErrors) ? rejectedErrors : []) {
    const code = readField(error, "responseCode");

    for (const key of readAddressKeys([readField(error, "recipient")])) {
      refused.set(key, typeof code === "number" ? code : undefined);
    }
  }

  const responseCode = readField(source, "responseCode");

  return {
    accepted: new Set(readAddressKeys(readField(source, "accepted"))),
    code: readString(readField(source, "code")),
    command: readString(readField(source, "command")),
    originalCode: readString(readField(source, "originalCode")),
    refused,
    responseCode: typeof responseCode === "number" ? responseCode : undefined,
    timeoutType: readString(readField(source, "timeoutType")),
  };
}

type ResultDetails = Omit<RecipientAttemptResult, "address">;

// A refusal without a readable code has no sign of permanence, so it stays retryable.
function describeRefusal(replyCode: number | undefined): ResultDetails {
  if (
    replyCode === undefined ||
    replyCode < FIRST_FAILURE_CODE ||
    replyCode > LAST_PERMANENT_CODE
  ) {
    return { status: "deferred" };
  }

  return {
    smtpCode: replyCode,
    status: replyCode >= FIRST_PERMANENT_CODE ? "rejected" : "deferred",
  };
}

/**
 * Describes the refusal of one RCPT command. Some relays answer 552 beyond their recipient
 * limit, which RFC 5321 (section 4.5.3.1.10) asks clients to treat as temporary.
 *
 * @param replyCode - Reply code, if it was readable.
 * @param hasAdmitted - Whether the same attempt had an admitted recipient.
 * @returns Status and code of the refused recipient.
 */
function describeRecipientRefusal(
  replyCode: number | undefined,
  hasAdmitted: boolean,
): ResultDetails {
  return replyCode === TOO_MANY_RECIPIENTS_CODE && hasAdmitted
    ? { smtpCode: replyCode, status: "deferred" }
    : describeRefusal(replyCode);
}

/**
 * Classifies a send that Nodemailer resolved, i.e. after the final positive DATA reply.
 *
 * @param attempted - Addresses of the attempted envelope.
 * @param info - Nodemailer's send result.
 * @param evidence - Evidence collected for this attempt.
 * @returns One result per attempted address; missing or contradictory data is `uncertain`.
 */
export function classifySmtpSuccess(
  attempted: string[],
  info: unknown,
  evidence: Readonly<SmtpEvidence>,
): RecipientAttemptResult[] {
  const report = readTransportReport(info);
  const hasAdmitted = report.accepted.size > 0 || evidence.admitted.size > 0;

  return attempted.map((address) => {
    const key = recipientKey(address);
    const isAccepted = report.accepted.has(key) || evidence.admitted.has(key);
    const isRefused = report.refused.has(key) || evidence.refused.has(key);

    if (isAccepted === isRefused) {
      return { address, status: "uncertain" };
    }

    return isAccepted
      ? { address, status: "accepted" }
      : {
          address,
          ...describeRecipientRefusal(
            report.refused.get(key) ?? evidence.refused.get(key),
            hasAdmitted,
          ),
        };
  });
}

const EARLY_FAILURE_CODES = new Set([
  "EAUTH",
  "ECONFIG",
  "ECONNREFUSED",
  "EDNS",
  "EENVELOPE",
  "ENOAUTH",
  "ENOTFOUND",
  "EOAUTH2",
  "EPROXY",
  "EREQUIRETLS",
  "ETLS",
]);
const EARLY_TIMEOUTS = new Set(["CONNECT_TIMEOUT", "GREETING_TIMEOUT"]);
const EARLY_COMMAND_PATTERN = /^(?:EHLO|HELO|STARTTLS|AUTH|MAIL FROM|RCPT TO)\b/u;

/**
 * Looks for positive evidence that a failure happened before the message content was sent.
 * A generic network code or `command: "CONN"` is none: Nodemailer 10 also reports a lost
 * connection after DATA that way.
 *
 * @param report - Fields read from the thrown error.
 * @returns `true` only for a proven early failure.
 */
function isProvenEarlyFailure(report: TransportReport): boolean {
  return (
    EARLY_FAILURE_CODES.has(report.code ?? "") ||
    EARLY_FAILURE_CODES.has(report.originalCode ?? "") ||
    EARLY_TIMEOUTS.has(report.timeoutType ?? "") ||
    EARLY_COMMAND_PATTERN.test(report.command ?? "")
  );
}

// Result for all recipients without an own RCPT refusal, when no transcript exists.
function classifyFromError(report: TransportReport, attemptedCount: number): ResultDetails {
  const { code, command, responseCode } = report;
  const isReplyToEnvelopeOrMessage =
    code === undefined || code === "EENVELOPE" || code === "EMESSAGE" || command === "DATA";

  if (
    isReplyToEnvelopeOrMessage &&
    responseCode !== undefined &&
    responseCode >= FIRST_FAILURE_CODE
  ) {
    const { smtpCode, status } = describeRefusal(responseCode);
    // For several refused RCPT commands the error only carries the reply of one of them.
    const isOwnReply = attemptedCount === 1 || command !== "RCPT TO";

    return isOwnReply ? { smtpCode, status } : { status };
  }

  return { status: isProvenEarlyFailure(report) ? "unreached" : "uncertain" };
}

function classifyRemaining(
  report: TransportReport,
  evidence: Readonly<SmtpEvidence>,
  attemptedCount: number,
): ResultDetails {
  if (!evidence.transcriptAttached) {
    return classifyFromError(report, attemptedCount);
  }

  if (evidence.dataFailureCode !== undefined) {
    return describeRefusal(evidence.dataFailureCode);
  }

  return { status: evidence.dataAdmitted ? "uncertain" : "unreached" };
}

/**
 * Classifies a send that failed after it was handed to the transport. Known RCPT refusals
 * are kept even when the final reply to the message is lost.
 *
 * @param attempted - Addresses of the attempted envelope.
 * @param error - Error thrown by the transport.
 * @param evidence - Evidence collected for this attempt.
 * @returns One result per attempted address.
 */
export function classifySmtpFailure(
  attempted: string[],
  error: unknown,
  evidence: Readonly<SmtpEvidence>,
): RecipientAttemptResult[] {
  const report = readTransportReport(error);

  // Without an accepted sender the relay answers pipelined RCPT commands with errors that
  // say nothing about the recipients.
  if (evidence.mailRefused || report.command === "MAIL FROM") {
    return attempted.map((address) => ({ address, status: "unreached" }));
  }

  const remaining = classifyRemaining(report, evidence, attempted.length);

  return attempted.map((address) => {
    const key = recipientKey(address);

    return report.refused.has(key) || evidence.refused.has(key)
      ? {
          address,
          ...describeRecipientRefusal(
            report.refused.get(key) ?? evidence.refused.get(key),
            evidence.admitted.size > 0,
          ),
        }
      : { address, ...remaining };
  });
}
