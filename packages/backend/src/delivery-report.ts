/* eslint-disable regexp/require-unicode-sets-regexp -- The frontend type-checks this source with an ES2022 target, which has no v flag. */
import type { Readable } from "node:stream";

import { type MessageChunk, type MimeNode, Splitter, type SplitterChunk } from "@zone-eu/mailsplit";
// oxlint-disable-next-line unicorn/no-abusive-eslint-disable -- The rule name is given, but oxlint does not know it.
// eslint-disable-next-line node/no-unsupported-features/node-builtins -- Stable in the required Node.js version (>= 26).
import { MIMEType } from "node:util";

/**
 * Strict reader for machine-readable delivery status notifications (RFC 3464, RFC 6522).
 *
 * Only the canonical delivery-status part of a top-level report is evaluated. Returned
 * headers, message IDs, subjects and nested messages never contribute to a result.
 */

/** A normalized recipient block. Raw addresses stay in memory and are never persisted. */
export type DeliveryReportRecipient = {
  action: string;
  finalRecipient: string;
  originalRecipient?: string;
  status: string;
};

export type DeliveryReport = {
  envelopeId: string;
  recipients: DeliveryReportRecipient[];
};

/** Normalized effect of a report on the job's recipient. */
export type RecipientOutcome = {
  disposition: "bounced" | "delayed";
  statusCode: string;
};

const MAX_REPORT_HEAD_BYTES = 262_144;
const MAX_REPORT_PARTS = 100;
const STATUS_CODE_PATTERN = /^[245]\.\d{1,3}\.\d{1,3}$/u;
const FIELD_PATTERN = /^(?<name>[^\s:]+)[\t ]*:(?<value>.*)$/u;
const ENVELOPE_ID_FIELD = "original-envelope-id";
const ORIGINAL_RECIPIENT_FIELD = "original-recipient";
const FINAL_RECIPIENT_FIELD = "final-recipient";

type FieldGroup = Map<string, string[]>;

/** Fields that may appear at most once in their group (RFC 3464, sections 2.2 and 2.3). */
const SINGLE_REPORT_FIELDS = [
  ENVELOPE_ID_FIELD,
  "reporting-mta",
  "dsn-gateway",
  "received-from-mta",
  "arrival-date",
];
const SINGLE_RECIPIENT_FIELDS = [
  ORIGINAL_RECIPIENT_FIELD,
  FINAL_RECIPIENT_FIELD,
  "action",
  "status",
  "remote-mta",
  "diagnostic-code",
  "last-attempt-date",
  "final-log-id",
  "will-retry-until",
];

function parseMimeType(node: MimeNode): MIMEType | undefined {
  if (node.headers === false || node.headers.get("Content-Type").length !== 1) {
    return undefined;
  }

  try {
    return new MIMEType(node.headers.getFirst("Content-Type"));
  } catch {
    return undefined;
  }
}

function isDeliveryReportRoot(node: MimeNode): boolean {
  const type = parseMimeType(node);

  return (
    type?.essence === "multipart/report" &&
    type.params.get("report-type")?.toLowerCase() === "delivery-status"
  );
}

async function readStream(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function decodePart(node: MimeNode, body: Buffer): Promise<string> {
  const decoder = node.getDecoder();
  decoder.end(body);
  const decoded = await readStream(decoder);
  return decoded.toString("utf8");
}

/**
 * Extracts the text of the second direct part of a delivery report.
 *
 * @param source - The complete raw message.
 * @returns The decoded part, or `undefined` if the message has another structure.
 */
async function extractDeliveryStatusPart(source: Buffer): Promise<string | undefined> {
  const splitter = new Splitter({
    ignoreEmbedded: true,
    maxChildNodes: MAX_REPORT_PARTS,
    maxHeadSize: MAX_REPORT_HEAD_BYTES,
  });
  splitter.end(source);

  const nodes: MimeNode[] = [];
  const bodies: MessageChunk[] = [];
  for await (const chunk of splitter as AsyncIterable<SplitterChunk>) {
    if (chunk.type === "node") {
      nodes.push(chunk);
    } else if (chunk.type === "body") {
      bodies.push(chunk);
    }
  }

  const root = nodes.at(0);
  const statusPart = nodes.filter((node) => node.parentNode === root).at(1);
  if (
    root === undefined ||
    statusPart === undefined ||
    !isDeliveryReportRoot(root) ||
    parseMimeType(statusPart)?.essence !== "message/delivery-status"
  ) {
    return undefined;
  }

  const body = bodies.filter((chunk) => chunk.node === statusPart).map((chunk) => chunk.value);
  return decodePart(statusPart, Buffer.concat(body));
}

function parseFieldGroup(block: string): FieldGroup | undefined {
  const group: FieldGroup = new Map();

  for (const line of block.split("\n").filter((entry) => entry.trim() !== "")) {
    const field = FIELD_PATTERN.exec(line)?.groups;
    if (field === undefined) {
      return undefined;
    }
    const name = field.name.toLowerCase();
    group.set(name, [...(group.get(name) ?? []), field.value.trim()]);
  }

  return group;
}

/**
 * Splits the delivery-status text into its field groups.
 *
 * @param text - The decoded part.
 * @returns The groups, or `undefined` if a line is not a header field.
 */
function parseFieldGroups(text: string): FieldGroup[] | undefined {
  const unfolded = text.replaceAll("\r\n", "\n").replaceAll(/\n[\t ]+(?=\S)/gu, " ");
  const blocks = unfolded.split(/\n[\t ]*\n/u).filter((block) => block.trim() !== "");
  const groups = blocks.map((block) => parseFieldGroup(block));

  return groups.every((group) => group !== undefined) ? groups : undefined;
}

function hasDuplicates(group: FieldGroup, names: string[]): boolean {
  return names.some((name) => (group.get(name)?.length ?? 0) > 1);
}

/**
 * Reads a single keyword value.
 *
 * @param group - The field group.
 * @param name - The lowercase field name.
 * @returns The value without a trailing comment, or `undefined` if it is absent or empty.
 */
function readToken(group: FieldGroup, name: string): string | undefined {
  const value = group.get(name)?.at(0)?.split("(", 1).at(0)?.trim();
  return value === "" ? undefined : value;
}

function parseRecipient(group: FieldGroup): DeliveryReportRecipient | undefined {
  const finalRecipient = group.get(FINAL_RECIPIENT_FIELD)?.at(0);
  const action = readToken(group, "action")?.toLowerCase();
  const status = readToken(group, "status");

  if (
    hasDuplicates(group, SINGLE_RECIPIENT_FIELDS) ||
    // The envelope ID identifies the whole report and may not be repeated per recipient.
    group.has(ENVELOPE_ID_FIELD) ||
    finalRecipient === undefined ||
    action === undefined ||
    status === undefined ||
    !STATUS_CODE_PATTERN.test(status)
  ) {
    return undefined;
  }

  return {
    action,
    finalRecipient,
    originalRecipient: group.get(ORIGINAL_RECIPIENT_FIELD)?.at(0),
    status,
  };
}

/**
 * Reads the envelope ID from the per-message fields.
 *
 * @param group - The first field group.
 * @returns The envelope ID, or `undefined` if the group is absent, incomplete or ambiguous.
 */
function readEnvelopeId(group: FieldGroup | undefined): string | undefined {
  if (!group?.has("reporting-mta") || hasDuplicates(group, SINGLE_REPORT_FIELDS)) {
    return undefined;
  }

  const envelopeId = group.get(ENVELOPE_ID_FIELD)?.at(0);
  return envelopeId === "" ? undefined : envelopeId;
}

function parseDeliveryStatus(text: string): DeliveryReport | undefined {
  const groups = parseFieldGroups(text) ?? [];
  const envelopeId = readEnvelopeId(groups.at(0));
  const recipients = groups.slice(1).map((group) => parseRecipient(group));

  // One malformed recipient block makes the whole report unusable.
  return envelopeId !== undefined &&
    recipients.length > 0 &&
    recipients.every((recipient) => recipient !== undefined)
    ? { envelopeId, recipients }
    : undefined;
}

/**
 * Parses a raw message as a delivery report.
 *
 * @param source - The complete raw message, already limited in size by the caller.
 * @returns The report, or `undefined` if the message is not a well-formed delivery report.
 */
export async function parseDeliveryReport(source: Buffer): Promise<DeliveryReport | undefined> {
  let text: string | undefined;
  try {
    text = await extractDeliveryStatusPart(source);
  } catch {
    // The MIME reader only fails on the message itself (e.g. its structure limits). The same
    // bytes fail again on every replay, so this is a definitively invalid message.
    return undefined;
  }

  return text === undefined ? undefined : parseDeliveryStatus(text);
}

/**
 * Compares two addresses: the local part exactly, the domain without regard to case.
 *
 * @param left - First address.
 * @param right - Second address.
 * @returns `true` if both name the same mailbox.
 */
export function isSameMailAddress(left: string, right: string): boolean {
  const leftAt = left.lastIndexOf("@");
  const rightAt = right.lastIndexOf("@");

  return (
    leftAt > 0 &&
    rightAt > 0 &&
    left.slice(0, leftAt) === right.slice(0, rightAt) &&
    left.slice(leftAt + 1).toLowerCase() === right.slice(rightAt + 1).toLowerCase()
  );
}

/**
 * Reads a typed address field.
 *
 * @param field - The field value, e.g. `rfc822; user@example.com`.
 * @returns The address, or `undefined` for any address type other than `rfc822`.
 */
function readRfc822Address(field: string): string | undefined {
  const separator = field.indexOf(";");
  return separator > 0 && field.slice(0, separator).trim().toLowerCase() === "rfc822"
    ? field.slice(separator + 1).trim()
    : undefined;
}

function decodeXtext(value: string): string {
  return value.replaceAll(/\+(?<hex>[\dA-F]{2})/gu, (_match, hex: string) =>
    String.fromCodePoint(Number.parseInt(hex, 16)),
  );
}

function isRecipientBlock(block: DeliveryReportRecipient, jobRecipient: string): boolean {
  const address = readRfc822Address(block.originalRecipient ?? block.finalRecipient);

  if (address === undefined) {
    return false;
  }

  // The relay copies Original-Recipient from the ORCPT parameter. Some relays decode its
  // xtext form (`+` as `+2B`), others pass it on, so both spellings name the same address.
  return (
    isSameMailAddress(address, jobRecipient) ||
    (block.originalRecipient !== undefined && isSameMailAddress(decodeXtext(address), jobRecipient))
  );
}

/**
 * Determines what a report says about the job's only recipient.
 *
 * A block is identified by its `Original-Recipient`, or by its `Final-Recipient` only if the
 * original field is absent. Blocks of other recipients are ignored.
 *
 * @param report - The parsed report.
 * @param jobRecipient - The address the handoff was submitted for.
 * @returns The outcome, `"unmatched"` if no block reports a failure or delay for the
 *   recipient, or `"conflicting"` if matching blocks contradict each other.
 */
export function matchRecipientOutcome(
  report: DeliveryReport,
  jobRecipient: string,
): "conflicting" | "unmatched" | RecipientOutcome {
  const blocks = report.recipients.filter((entry) => isRecipientBlock(entry, jobRecipient));
  const block = blocks.at(0);

  if (block === undefined) {
    return "unmatched";
  }
  if (blocks.some(({ action, status }) => action !== block.action || status !== block.status)) {
    return "conflicting";
  }

  const statusClass = block.status.at(0);
  if (block.action === "failed" && (statusClass === "4" || statusClass === "5")) {
    return { disposition: "bounced", statusCode: block.status };
  }
  if (block.action === "delayed" && statusClass === "4") {
    return { disposition: "delayed", statusCode: block.status };
  }
  return "unmatched";
}
