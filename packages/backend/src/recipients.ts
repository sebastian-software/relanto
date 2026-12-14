/**
 * Structured addressing and per-recipient outcomes of a mail job: normalization at
 * enqueue, the stored JSON columns and the pure state transitions. Persistence, fencing
 * and the SMTP exchange stay in `service.ts` and `smtp-evidence.ts`.
 */
import { z } from "zod";

import {
  emailAddressSchema,
  type RecipientOutcome,
  recipientOutcomeStatusSchema,
  type RecipientRole,
  recipientRoleSchema,
  type SendMailInput,
  sendMailPayloadLimits,
  usesStructuredAddressing,
} from "./types.js";

const MIN_REPLY_CODE = 100;
const MAX_REPLY_CODE = 599;

const storedAddressingSchema = z.object({
  // Blind recipients are stored with their outcomes only; the count detects a lost entry.
  bccCount: z.number().int().min(0),
  cc: z.array(emailAddressSchema),
  legacyEnvelopeFrom: z.union([z.string(), z.literal(false)]).optional(),
  replyTo: emailAddressSchema.optional(),
  to: z.array(emailAddressSchema).min(1),
});

const storedRecipientsSchema = z
  .array(
    z.object({
      address: z.string().min(1),
      role: recipientRoleSchema,
      smtpCode: z.number().int().min(MIN_REPLY_CODE).max(MAX_REPLY_CODE).optional(),
      status: recipientOutcomeStatusSchema,
    }),
  )
  .min(1);

const storedAttemptRecipientsSchema = z.array(z.string());

/** Visible addressing used for the generated headers of every attempt, plus the BCC count. */
export type VisibleAddressing = z.infer<typeof storedAddressingSchema>;

export type StructuredDelivery = {
  addressing: VisibleAddressing;
  recipients: RecipientOutcome[];
};

export type StoredDelivery =
  | { delivery: StructuredDelivery; kind: "structured" }
  | { kind: "malformed" }
  | { kind: "scalar" };

/**
 * What one SMTP attempt proved about one recipient. `unreached` means that the attempt
 * failed before the relay could accept the message and without refusing this recipient.
 */
export type RecipientAttemptResult = {
  address: string;
  smtpCode?: number;
  status: "accepted" | "deferred" | "rejected" | "uncertain" | "unreached";
};

/**
 * Identity of a mailbox: exact local part, case-insensitive domain.
 *
 * @param address - Mailbox address.
 * @returns Key for comparing addresses.
 */
export function recipientKey(address: string): string {
  const separator = address.lastIndexOf("@");

  return address.slice(0, separator + 1) + address.slice(separator + 1).toLowerCase();
}

function createPendingRecipients(role: RecipientRole, addresses: string[]): RecipientOutcome[] {
  return addresses.map((address) => ({ address, role, status: "pending" }));
}

/**
 * Normalizes the addressing of a validated request. Duplicates are collapsed in their
 * original order; an address listed in `to` and `cc` stays in `to`.
 *
 * @param input - Validated send request.
 * @returns The structured state with pending recipients, or `null` for a scalar request.
 */
export function createStructuredDelivery(
  input: Pick<SendMailInput, "bcc" | "cc" | "replyTo" | "to">,
): null | StructuredDelivery {
  if (!usesStructuredAddressing(input)) {
    return null;
  }

  const seen = new Set<string>();
  const unique = (addresses: string[]): string[] =>
    addresses.filter((address) => {
      const key = recipientKey(address);
      const isNew = !seen.has(key);
      seen.add(key);
      return isNew;
    });
  const to = unique([input.to].flat());
  const cc = unique(input.cc ?? []);
  const bcc = unique(input.bcc ?? []);

  return {
    addressing: { bccCount: bcc.length, cc, replyTo: input.replyTo, to },
    recipients: [
      ...createPendingRecipients("to", to),
      ...createPendingRecipients("cc", cc),
      ...createPendingRecipients("bcc", bcc),
    ],
  };
}

function parseStored<T>(schema: z.ZodType<T>, json: unknown): T | undefined {
  if (typeof json !== "string") {
    return undefined;
  }

  try {
    return schema.safeParse(JSON.parse(json)).data;
  } catch {
    return undefined;
  }
}

function hasSameAddresses(
  recipients: RecipientOutcome[],
  role: RecipientRole,
  expected: string[],
): boolean {
  const addresses = recipients
    .filter((recipient) => recipient.role === role)
    .map((recipient) => recipient.address);

  return (
    addresses.length === expected.length &&
    addresses.every((address, index) => address === expected[index])
  );
}

function matchesAddressing(recipients: RecipientOutcome[], addressing: VisibleAddressing): boolean {
  const uniqueCount = new Set(recipients.map(({ address }) => recipientKey(address))).size;
  const bccCount = recipients.filter(({ role }) => role === "bcc").length;

  if (addressing.legacyEnvelopeFrom !== undefined) {
    return uniqueCount === recipients.length && bccCount === addressing.bccCount;
  }

  return (
    recipients.length <= sendMailPayloadLimits.maxRecipientCount &&
    recipients.every(({ address }) => emailAddressSchema.safeParse(address).success) &&
    uniqueCount === recipients.length &&
    bccCount === addressing.bccCount &&
    hasSameAddresses(recipients, "to", addressing.to) &&
    hasSameAddresses(recipients, "cc", addressing.cc)
  );
}

/**
 * Decodes the structured columns of a mail job row. The outcome list must match the
 * visible addressing and the number of blind recipients, so a damaged row can neither drop
 * nor invent a recipient.
 *
 * @param record - Row with `addressing_json` and `recipient_outcomes_json`.
 * @returns The decoded state, `scalar` without structured data, or `malformed`.
 */
export function readStoredDelivery(record: Record<string, unknown>): StoredDelivery {
  const addressingJson = record.addressing_json ?? null;
  const recipientsJson = record.recipient_outcomes_json ?? null;

  if (addressingJson === null && recipientsJson === null) {
    return { kind: "scalar" };
  }

  const addressing = parseStored(storedAddressingSchema, addressingJson);
  const recipients = parseStored(storedRecipientsSchema, recipientsJson);

  if (!addressing || !recipients) {
    return { kind: "malformed" };
  }

  return matchesAddressing(recipients, addressing)
    ? { delivery: { addressing, recipients }, kind: "structured" }
    : { kind: "malformed" };
}

/**
 * The envelope of the next attempt. Accepted recipients are never part of it.
 *
 * @param recipients - Current outcomes of the job.
 * @returns Addresses of all pending and deferred recipients.
 */
export function getEligibleAddresses(recipients: RecipientOutcome[]): string[] {
  return recipients
    .filter((recipient) => isEligible(recipient))
    .map((recipient) => recipient.address);
}

function isEligible(recipient: RecipientOutcome): boolean {
  return recipient.status === "pending" || recipient.status === "deferred";
}

/**
 * Merges the results of one attempt into the recorded outcomes. A recorded acceptance is
 * never changed.
 *
 * @param recipients - Outcomes as currently stored.
 * @param results - Results of the attempted envelope.
 * @param stopUnreached - Whether unreached recipients get no automatic attempt anymore.
 * @returns The merged outcomes.
 */
export function mergeAttemptResults(
  recipients: RecipientOutcome[],
  results: RecipientAttemptResult[],
  stopUnreached: boolean,
): RecipientOutcome[] {
  const resultsByKey = new Map(results.map((result) => [recipientKey(result.address), result]));

  return recipients.map((recipient): RecipientOutcome => {
    const result = resultsByKey.get(recipientKey(recipient.address));

    if (!result || recipient.status === "accepted" || recipient.status === "suppressed") {
      return recipient;
    }

    const { address, role } = recipient;

    if (result.status === "unreached") {
      return stopUnreached ? { address, role, status: "exhausted" } : recipient;
    }

    return result.smtpCode === undefined
      ? { address, role, status: result.status }
      : { address, role, smtpCode: result.smtpCode, status: result.status };
  });
}

/**
 * Ends the automatic attempts. A deferral keeps its SMTP code as the last known reply.
 *
 * @param recipients - Current outcomes of the job.
 * @returns Outcomes without any recipient that is eligible for an automatic attempt.
 */
export function exhaustEligibleRecipients(recipients: RecipientOutcome[]): RecipientOutcome[] {
  return recipients.map((recipient) =>
    isEligible(recipient) ? { ...recipient, status: "exhausted" } : recipient,
  );
}

/**
 * Makes every unaccepted recipient eligible again for a manual retry.
 *
 * @param recipients - Current outcomes of the job.
 * @returns Outcomes in which only accepted recipients keep their state.
 */
export function resetUnacceptedRecipients(recipients: RecipientOutcome[]): RecipientOutcome[] {
  return recipients.map(({ address, role, status }) => ({
    address,
    role,
    status: status === "accepted" ? "accepted" : "pending",
  }));
}

/**
 * Marks the envelope of an interrupted attempt as uncertain.
 *
 * @param recipients - Outcomes as currently stored.
 * @param attemptRecipientsJson - Stored envelope of the attempt. Without a readable value
 *   every eligible recipient counts as attempted.
 * @returns The updated outcomes.
 */
export function markInterruptedRecipients(
  recipients: RecipientOutcome[],
  attemptRecipientsJson: unknown,
): RecipientOutcome[] {
  const attempted =
    parseStored(storedAttemptRecipientsSchema, attemptRecipientsJson) ??
    getEligibleAddresses(recipients);

  return mergeAttemptResults(
    recipients,
    attempted.map((address) => ({ address, status: "uncertain" })),
    false,
  );
}

/**
 * The aggregate SMTP code of a job.
 *
 * @param recipients - Current outcomes of the job.
 * @returns The common code when no recipient was accepted and all share one, else `undefined`.
 */
export function getSharedSmtpCode(recipients: RecipientOutcome[]): number | undefined {
  const [first] = recipients;

  return recipients.every(
    (recipient) => recipient.status !== "accepted" && recipient.smtpCode === first.smtpCode,
  )
    ? first.smtpCode
    : undefined;
}
