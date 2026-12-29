/* cspell:ignore oxlint */
/* oxlint-disable no-magic-numbers, typescript/explicit-function-return-type -- Schema limits are part of the public API contract; Zod schema builder return types are deliberately inferred. */
/* eslint-disable max-lines, no-nested-ternary, regexp/require-unicode-sets-regexp, require-unicode-regexp -- Shared API schemas intentionally live together; base64 validation regexes are ASCII payload checks. */
import { z } from "zod";

import { getSendRateLimitPerMinute } from "./env.js";

const MAX_HTML_LENGTH = 200_000;
const MAX_TEXT_LENGTH = 100_000;
const MAX_ATTACHMENT_COUNT = 10;
const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
const MAX_TOTAL_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const EMAIL_ADDRESS_MESSAGE = "Must be a valid email address";
const CRLF_PATTERN = /[\r\n]/u;
const MAX_RECIPIENT_COUNT = 100;
const LINE_BREAK_MESSAGE = "Must not contain line breaks";
// RFC 5322 field name: printable ASCII without the colon.
const HEADER_NAME_PATTERN = /^[\u0021-\u0039\u003B-\u007E]+$/u;
const RESERVED_HEADER_PATTERN = /^(?:to|cc|bcc|reply-to|resent-.*)$/iu;

function getDecodedBase64Size(value: string): number {
  const normalized = value.replaceAll(/\s+/g, "");
  const padding = normalized.endsWith("==") ? 2 : normalized.endsWith("=") ? 1 : 0;

  return Math.floor((normalized.length * 3) / 4) - padding;
}

export const emailAddressSchema = z.string().trim().min(1).check(z.email(EMAIL_ADDRESS_MESSAGE));

// Mailbox of the structured addressing fields: line breaks are rejected before trimming.
const strictMailboxSchema = z
  .string()
  .refine((value) => !CRLF_PATTERN.test(value), LINE_BREAK_MESSAGE)
  .trim()
  .min(1)
  .check(z.email(EMAIL_ADDRESS_MESSAGE));

function recipientListSchema(field: string) {
  return z
    .array(strictMailboxSchema)
    .max(MAX_RECIPIENT_COUNT, `${field} must not exceed ${MAX_RECIPIENT_COUNT} entries`);
}

const toListSchema = recipientListSchema("to").min(1, "to must contain at least one recipient");

/**
 * `to` is a single mailbox or a non-empty list. A union reports type errors only as a
 * generic "invalid union", so every value that is not a string is checked against the one
 * schema it can match first. This keeps the issue path (`to` or `to.<index>`) and leaves
 * the issues of scalar requests unchanged.
 */
const toRecipientsSchema = z.preprocess(
  (value, context) => {
    if (typeof value === "string") {
      return value;
    }

    const result = (Array.isArray(value) ? toListSchema : emailAddressSchema).safeParse(value);

    for (const issue of result.error?.issues ?? []) {
      context.addIssue({ ...issue });
    }

    return value;
  },
  z.union([
    emailAddressSchema.meta({ examples: ["anna@example.com"] }),
    toListSchema.meta({ examples: [["anna@example.com", "ben@example.com"]] }),
  ]),
);

export const tlsVersionSchema = z.enum(["TLSv1.2", "TLSv1.3"]);

export const apiFailureReasonSchema = z.enum([
  "auth_missing",
  "auth_invalid",
  "scope_missing",
  "validation",
  "domain_error",
  "method_not_allowed",
  "rate_limited",
  "other",
]);

export const tokenScopeSchema = z.enum([
  "send",
  "validate",
  "readStatus",
  "readConfig",
  "manageTokens",
  "manageApplications",
]);

export const tokenKindSchema = z.enum(["application", "applicationAdmin"]);

export const deliveryModeSchema = z.enum(["queued", "direct"]);

export const mailJobStatusSchema = z.enum([
  "queued",
  "paused",
  "processing",
  "sent",
  "failed",
  "retry_scheduled",
  "delivery_uncertain",
  "cancelled",
]);

export const mailerErrorCategorySchema = z.enum([
  "auth",
  "config",
  "content",
  "network",
  "rate_limit",
  "tls",
  "unknown",
]);

export const deliveryStatusSchema = z.enum([
  "queued",
  "processing",
  "retrying",
  "delivered",
  "bounced",
  "rejected",
  "permanently_failed",
  "cancelled",
  "unknown",
  "expired",
]);

export const deliveryFailureCategorySchema = z.enum([
  "recipient_suppressed",
  "unknown_recipient",
  "mailbox_unavailable",
  "relay_rejection",
  "provider_rejection",
  "delivery_uncertain",
  "expired_or_unknown",
]);

/**
 * Delivery outcome of one tracked SMTP handoff, as reported by the controlled relay.
 */
export const smtpDeliveryStatusSchema = z.enum(["relay_accepted", "delayed", "bounced"]);

export const recipientRoleSchema = z.enum(["to", "cc", "bcc"]);

export const recipientOutcomeStatusSchema = z.enum([
  "suppressed",
  "pending",
  "accepted",
  "deferred",
  "rejected",
  "uncertain",
  "exhausted",
]);

export const deliveryStatusBatchInputSchema = z.object({
  jobIds: z.array(z.string().trim().min(1, "jobId must not be empty")).min(1).max(50),
});

function requiredString(field: string) {
  return z
    .string({ error: `${field} is required` })
    .trim()
    .min(1, `${field} is required`);
}

function optionalString(field: string) {
  return z
    .string({ error: `${field} must be a string` })
    .trim()
    .min(1, `${field} must not be empty`);
}

function headerSafeString(field: string) {
  return requiredString(field).refine(
    (value) => !CRLF_PATTERN.test(value),
    `${field} must not contain line breaks`,
  );
}

function retentionDaysField(field: string) {
  return z
    .number({ error: `${field} must be a number` })
    .int(`${field} must be a whole number`)
    .min(1, `${field} must be at least 1`)
    .max(365, `${field} must be at most 365`)
    .default(30);
}

function timeoutMsField(field: string, fallback: number) {
  return z
    .number({ error: `${field} must be a number` })
    .int(`${field} must be a whole number`)
    .min(100, `${field} must be at least 100 ms`)
    .max(120_000, `${field} must be at most 120000 ms`)
    .default(fallback);
}

function sendRateLimitPerMinuteField(field: string, fallback: number) {
  return z
    .number({ error: `${field} must be a number` })
    .int(`${field} must be a whole number`)
    .min(0, `${field} must be at least 0`)
    .max(10_000, `${field} must be at most 10000`)
    .default(fallback);
}

export const attachmentSchema = z.object({
  cid: z.string().trim().optional(),
  contentBase64: requiredString("contentBase64").refine(
    (value) => getDecodedBase64Size(value) <= MAX_ATTACHMENT_BYTES,
    `Each attachment must not exceed ${MAX_ATTACHMENT_BYTES} bytes`,
  ),
  contentDisposition: z.enum(["attachment", "inline"]).default("attachment"),
  contentType: requiredString("contentType"),
  filename: requiredString("filename"),
});

/**
 * Static destination policy for attachment URLs: HTTPS on port 443 without
 * embedded credentials. `URL` normalizes an explicit `:443` to an empty port.
 *
 * @param url - The parsed attachment URL or redirect target.
 * @returns `true` if the URL itself is permitted. Resolved addresses are checked separately.
 */
export function isPermittedAttachmentUrl(url: URL): boolean {
  return url.protocol === "https:" && url.port === "" && url.username === "" && url.password === "";
}

const HTTPS_URL_PATTERN = /^[Hh][Tt][Tt][Pp][Ss]:\/\//u;
const ATTACHMENT_URL_MESSAGE = "url must be an absolute HTTPS URL";

const urlAttachmentSchema = attachmentSchema.omit({ contentBase64: true }).extend({
  url: requiredString("url")
    .regex(HTTPS_URL_PATTERN, { abort: true, error: ATTACHMENT_URL_MESSAGE })
    .refine((value) => URL.parse(value) !== null, { abort: true, error: ATTACHMENT_URL_MESSAGE })
    .refine(
      (value) => isPermittedAttachmentUrl(new URL(value)),
      "url must use port 443 and must not contain credentials",
    ),
});

/**
 * Marks validation issues about the choice of an attachment source or about a
 * URL entry. The HTTP layer uses it to tell them apart from size and count
 * limits, which share the `attachments` path.
 */
const ATTACHMENT_INPUT_RULE = "attachment_input";

/**
 * Returns whether a validation issue concerns the attachment source selection or
 * a field of a URL attachment, as opposed to a size or count limit.
 *
 * @param issue - A validation issue raised by {@link parseSendMailRequest}.
 * @param issue.params - Custom issue parameters, if any.
 * @returns `true` if the issue describes malformed attachment input.
 */
export function isAttachmentInputIssue(issue: { params?: Record<string, unknown> }): boolean {
  return issue.params?.rule === ATTACHMENT_INPUT_RULE;
}

function getAttachmentSources(entry: unknown): { hasBase64: boolean; hasUrl: boolean } {
  if (typeof entry !== "object" || entry === null) {
    return { hasBase64: false, hasUrl: false };
  }

  return {
    hasBase64: "contentBase64" in entry && entry.contentBase64 !== undefined,
    hasUrl: "url" in entry && entry.url !== undefined,
  };
}

function parseBase64Entry(entry: unknown, context: z.RefinementCtx): MailAttachment {
  const result = attachmentSchema.safeParse(entry);

  if (result.success) {
    return result.data;
  }

  for (const issue of result.error.issues) {
    context.addIssue({ ...issue });
  }

  return z.NEVER;
}

function parseUrlEntry(entry: unknown, context: z.RefinementCtx): MailUrlAttachment {
  const result = urlAttachmentSchema.safeParse(entry);

  if (result.success) {
    return result.data;
  }

  for (const issue of result.error.issues) {
    context.addIssue({
      code: "custom",
      message: issue.message,
      params: { rule: ATTACHMENT_INPUT_RULE },
      path: issue.path,
    });
  }

  return z.NEVER;
}

// Selects the branch before validating any field. A union would report both
// branches at once and change the issues of Base64 entries.
const requestAttachmentSchema = z
  .unknown()
  .transform((entry, context): MailAttachment | MailUrlAttachment => {
    const { hasBase64, hasUrl } = getAttachmentSources(entry);

    if (hasBase64 === hasUrl) {
      context.addIssue({
        code: "custom",
        message: "Each attachment must have exactly one of contentBase64 or url",
        params: { rule: ATTACHMENT_INPUT_RULE },
      });

      return z.NEVER;
    }

    return hasBase64 ? parseBase64Entry(entry, context) : parseUrlEntry(entry, context);
  });

// Boundary schemas used to validate JSON columns and token scope arrays read
// back from SQLite. They mirror the structures produced on the write path, so a
// corrupted or unexpected row fails fast instead of flowing through as `any`.
export const storedAttachmentsSchema = z.array(attachmentSchema);

export const storedHeadersSchema = z.record(z.string(), z.string());

export const storedTokenScopesSchema = z.array(tokenScopeSchema);

export const createApplicationAdminInputSchema = z.object({
  label: requiredString("label"),
});

export const createApplicationInputSchema = z.object({
  applicationAdminId: requiredString("applicationAdminId"),
  label: requiredString("label"),
});

export const renameApplicationAdminInputSchema = z.object({
  applicationAdminId: requiredString("applicationAdminId"),
  label: requiredString("label"),
});

export const renameApplicationInputSchema = z.object({
  applicationId: requiredString("applicationId"),
  label: requiredString("label"),
});

export const upsertSmtpConfigInputSchema = z.object({
  applicationId: requiredString("applicationId"),
  connectionTimeoutMs: timeoutMsField("connectionTimeoutMs", 10_000),
  defaultFromAddress: emailAddressSchema,
  greetingTimeoutMs: timeoutMsField("greetingTimeoutMs", 10_000),
  host: requiredString("host").refine(
    (value) => !value.includes("://") && !value.includes("/"),
    "Host must be a hostname or IP",
  ),
  minTlsVersion: tlsVersionSchema.default("TLSv1.2"),
  name: requiredString("name"),
  password: optionalString("password").optional(),
  port: z
    .number({ error: "port must be a number" })
    .int("port must be a whole number")
    .min(1, "port must be at least 1")
    .max(65_535, "port must be at most 65535"),
  requireTls: z.boolean().default(true),
  secure: z.boolean().default(false),
  sendRateLimitPerMinute: sendRateLimitPerMinuteField(
    "sendRateLimitPerMinute",
    getSendRateLimitPerMinute(),
  ),
  socketTimeoutMs: timeoutMsField("socketTimeoutMs", 20_000),
  username: requiredString("username"),
});

const SCOPES_ARRAY_MESSAGE = "scopes must be an array of token scopes";
const SCOPES_MIN_MESSAGE = "scopes must contain at least one entry";

const scopesField = z
  .array(tokenScopeSchema, { error: SCOPES_ARRAY_MESSAGE })
  .min(1, SCOPES_MIN_MESSAGE);

const retentionSchema = {
  retainAttachmentsDays: retentionDaysField("retainAttachmentsDays"),
  retainErrorDetailsDays: retentionDaysField("retainErrorDetailsDays"),
  retainFailedJobsDays: retentionDaysField("retainFailedJobsDays"),
  retainSentJobsDays: retentionDaysField("retainSentJobsDays"),
};

export const createApplicationAdminTokenInputSchema = z.object({
  applicationAdminId: requiredString("applicationAdminId"),
  label: requiredString("label"),
  scopes: scopesField,
  ...retentionSchema,
});

export const createApplicationTokenInputSchema = z.object({
  applicationId: requiredString("applicationId"),
  label: requiredString("label"),
  scopes: scopesField,
  ...retentionSchema,
});

/** Owner reference of a token created for an SMTP config: an application or application admin ID. */
export const configTokenPrincipalSchema = z.object({
  principalId: requiredString("principalId"),
});

export const updateTokenScopesInputSchema = z.object({
  scopes: scopesField,
});

export const issueClientAccessTokenInputSchema = z.object({
  clientId: requiredString("clientId"),
  clientSecret: requiredString("clientSecret"),
});

export const listApiFailuresFilterSchema = z.object({
  applicationId: optionalString("applicationId").optional(),
  fromTimestamp: optionalString("fromTimestamp").optional(),
  httpStatus: z
    .number({ error: "httpStatus must be a number" })
    .int("httpStatus must be a whole number")
    .min(100, "httpStatus must be a valid HTTP status code")
    .max(599, "httpStatus must be a valid HTTP status code")
    .optional(),
  limit: z
    .number({ error: "limit must be a number" })
    .int("limit must be a whole number")
    .min(1, "limit must be at least 1")
    .max(500, "limit must be at most 500")
    .optional(),
  reasonCategory: apiFailureReasonSchema.optional(),
  toTimestamp: optionalString("toTimestamp").optional(),
});

const TEXT_NONEMPTY_MESSAGE = "text must be a nonempty string or be omitted";

// Shared by supplied and derived text so that stored jobs meet one contract.
export const mailTextSchema = z
  .string({ error: TEXT_NONEMPTY_MESSAGE })
  .trim()
  .min(1, TEXT_NONEMPTY_MESSAGE)
  .max(MAX_TEXT_LENGTH, `Text body must not exceed ${MAX_TEXT_LENGTH} characters`);

const MAX_SCHEDULE_HORIZON_MS = 365 * 24 * 60 * 60 * 1000;
const RFC3339_DATE_TIME_PATTERN =
  /^(?<date>\d{4}-\d{2}-\d{2})t(?<time>\d{2}:\d{2}:\d{2})(?<fraction>\.\d{3}|\.\d{2}|\.\d|)(?<zone>z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i;
const SCHEDULED_AT_FORMAT_MESSAGE =
  "scheduledAt must be a valid RFC 3339 date-time with an explicit time zone";
const SCHEDULED_AT_HORIZON_MESSAGE = "scheduledAt must not be more than 365 days in the future";

/**
 * Normalizes an RFC 3339 date-time to `YYYY-MM-DDTHH:MM:SS.sssZ`.
 *
 * `Date.parse` silently rolls over invalid calendar days (Feb 30) and hour 24, so the
 * wall-clock part must survive a round trip unchanged before the offset is applied.
 *
 * @param value - The timestamp as supplied by the client.
 * @returns The UTC timestamp, or `undefined` if the value is not acceptable.
 */
function normalizeRfc3339(value: string): string | undefined {
  const groups = RFC3339_DATE_TIME_PATTERN.exec(value)?.groups;

  // RFC 3339 reserves `-00:00` for "local offset unknown".
  if (!groups || groups.zone === "-00:00") {
    return undefined;
  }

  const { date, fraction, time, zone } = groups;
  const wallClock = `${date}T${time}.${fraction.slice(1).padEnd(3, "0")}`;
  const wallClockMs = Date.parse(`${wallClock}Z`);

  if (Number.isNaN(wallClockMs) || new Date(wallClockMs).toISOString().slice(0, -1) !== wallClock) {
    return undefined;
  }

  const normalized = new Date(`${wallClock}${zone.toUpperCase()}`).toISOString();

  // An offset can move the instant out of years 0000-9999, which adds a sign prefix.
  return /^\d/.test(normalized) ? normalized : undefined;
}

// Accepts an RFC 3339 instant and normalizes it to fixed-width UTC milliseconds, so
// the stored TEXT values compare chronologically.
const scheduledAtSchema = z
  .string({ error: SCHEDULED_AT_FORMAT_MESSAGE })
  .meta({
    description:
      "Earliest delivery time as an RFC 3339 date-time with `Z` or a numeric UTC offset and at most three fractional digits. Past values are eligible immediately; values more than 365 days ahead are rejected.",
    format: "date-time",
  })
  .transform((value, context) => {
    const normalized = normalizeRfc3339(value);

    if (normalized === undefined) {
      context.addIssue({ code: "custom", message: SCHEDULED_AT_FORMAT_MESSAGE });

      return z.NEVER;
    }

    if (Date.parse(normalized) - Date.now() > MAX_SCHEDULE_HORIZON_MS) {
      context.addIssue({ code: "custom", message: SCHEDULED_AT_HORIZON_MESSAGE });

      return z.NEVER;
    }

    return normalized;
  });

export const rescheduleJobInputSchema = z.object({
  scheduledAt: scheduledAtSchema,
});

type AddressingInput = {
  bcc?: string[];
  cc?: string[];
  replyTo?: string;
  to: string | string[];
};

/**
 * Tells whether a send request uses structured addressing, i.e. supplies a `to` list or
 * any of `cc`, `bcc` and `replyTo`. All other requests keep the scalar path.
 *
 * @param input - Addressing fields of the request.
 * @param input.bcc - Blind-copy list, if supplied.
 * @param input.cc - Copy list, if supplied.
 * @param input.replyTo - Reply address, if supplied.
 * @param input.to - Single recipient or recipient list.
 * @returns `true` for structured addressing.
 */
export function usesStructuredAddressing(input: {
  bcc?: unknown;
  cc?: unknown;
  replyTo?: unknown;
  to?: unknown;
}): boolean {
  return (
    Array.isArray(input.to) ||
    input.cc !== undefined ||
    input.bcc !== undefined ||
    input.replyTo !== undefined
  );
}

/**
 * Tells whether a custom header may be used on a structured message. Names must be valid
 * field names, because Nodemailer drops invalid characters and could turn `B cc` into
 * `Bcc`. Address headers are generated from the structured fields only.
 *
 * @param name - Custom header name.
 * @returns `true` when the header does not conflict with structured addressing.
 */
export function isAllowedStructuredHeader(name: string): boolean {
  return HEADER_NAME_PATTERN.test(name) && !RESERVED_HEADER_PATTERN.test(name);
}

type AddIssue = (issue: { code: "custom"; message: string; path: Array<number | string> }) => void;

function checkRecipientCount(value: AddressingInput, addIssue: AddIssue): void {
  let remaining = MAX_RECIPIENT_COUNT;

  for (const [field, entries] of [
    ["to", Array.isArray(value.to) ? value.to : [value.to]],
    ["cc", value.cc ?? []],
    ["bcc", value.bcc ?? []],
  ] as const) {
    // A single list above the limit is already reported by its own schema.
    if (entries.length > MAX_RECIPIENT_COUNT) {
      return;
    }

    if (entries.length > remaining) {
      addIssue({
        code: "custom",
        message: `to, cc and bcc must not exceed ${MAX_RECIPIENT_COUNT} recipients in total`,
        path: [field, remaining],
      });
      return;
    }

    remaining -= entries.length;
  }
}

function checkBlindRecipients(value: AddressingInput, addIssue: AddIssue): void {
  const visible = new Set(
    [value.to, value.cc ?? []].flat().map((address) => address.toLowerCase()),
  );

  for (const [index, address] of (value.bcc ?? []).entries()) {
    if (visible.has(address.toLowerCase())) {
      addIssue({
        code: "custom",
        message: "bcc recipients must not also be listed in to or cc",
        path: ["bcc", index],
      });
    }
  }
}

function checkStructuredHeaders(headers: Record<string, string>, addIssue: AddIssue): void {
  for (const name of Object.keys(headers)) {
    if (!isAllowedStructuredHeader(name)) {
      addIssue({
        code: "custom",
        message:
          "Custom headers must have valid names and must not set To, Cc, Bcc, Reply-To or Resent-* together with to lists, cc, bcc or replyTo",
        path: ["headers", name],
      });
    }
  }
}

// Shared by the Base64 schema and the URL request schema, so both apply the same rules.
function checkStructuredAddressing(
  value: AddressingInput & { headers: Record<string, string> },
  context: z.RefinementCtx,
): void {
  if (usesStructuredAddressing(value)) {
    const addIssue: AddIssue = (issue) => {
      context.addIssue(issue);
    };

    checkRecipientCount(value, addIssue);
    checkBlindRecipients(value, addIssue);
    checkStructuredHeaders(value.headers, addIssue);
  }
}

function rejectStructuredScalarLineBreak(value: unknown, context: z.RefinementCtx): unknown {
  if (
    value !== null &&
    typeof value === "object" &&
    "to" in value &&
    typeof value.to === "string" &&
    CRLF_PATTERN.test(value.to) &&
    usesStructuredAddressing(value)
  ) {
    context.addIssue({ code: "custom", message: LINE_BREAK_MESSAGE, path: ["to"] });
  }

  return value;
}

const sendMailObjectSchema = z
  .object({
    attachments: z
      .array(attachmentSchema)
      .max(MAX_ATTACHMENT_COUNT, `Attachments must not exceed ${MAX_ATTACHMENT_COUNT} items`)
      .default([]),
    bcc: recipientListSchema("bcc")
      .optional()
      .meta({
        description:
          "Blind-copy recipients. They receive the message through the SMTP envelope only and never appear in generated headers. An address that is also listed in `to` or `cc` is rejected; the sender and `replyTo` are allowed.",
        examples: [["audit@example.com"]],
      }),
    cc: recipientListSchema("cc")
      .optional()
      .meta({
        description: "Visible copy recipients.",
        examples: [["team@example.com"]],
      }),
    from: emailAddressSchema.optional(),
    headers: z
      .record(z.string(), z.string())
      .refine(
        (value) =>
          Object.entries(value).every(
            ([key, headerValue]) => !CRLF_PATTERN.test(key) && !CRLF_PATTERN.test(headerValue),
          ),
        "Header names and values must not contain line breaks",
      )
      .default({}),
    html: requiredString("html").max(
      MAX_HTML_LENGTH,
      `HTML body must not exceed ${MAX_HTML_LENGTH} characters`,
    ),
    idempotencyKey: z
      .string({ error: "idempotencyKey must be a string" })
      .trim()
      .min(1, "idempotencyKey must not be empty")
      .max(255, "idempotencyKey must not exceed 255 characters")
      .optional(),
    messageId: headerSafeString("messageId"),
    replyTo: strictMailboxSchema.optional().meta({
      description: "Single address for the generated `Reply-To` header.",
      examples: ["support@example.com"],
    }),
    scheduledAt: scheduledAtSchema.optional(),
    subject: headerSafeString("subject"),
    text: mailTextSchema
      .optional()
      .describe(
        "Plain-text body. When omitted, it is generated from `html`. The request fails with HTTP 400 if no valid text can be generated; supply `text` in that case.",
      ),
    to: toRecipientsSchema.describe(
      "A single recipient or a non-empty list. `to`, `cc` and `bcc` together accept at most 100 submitted entries; duplicates are collapsed after this check.",
    ),
  })
  .refine(
    (value) =>
      value.attachments.reduce(
        (sum, attachment) => sum + getDecodedBase64Size(attachment.contentBase64),
        0,
      ) <= MAX_TOTAL_ATTACHMENT_BYTES,
    {
      error: `Attachments must not exceed ${MAX_TOTAL_ATTACHMENT_BYTES} bytes in total`,
      path: ["attachments"],
      // Same as Zod's default (skip after an aborting issue), except that an invalid
      // scheduledAt does not hide an exceeded attachment limit.
      when: ({ issues }) =>
        issues.every((issue) => issue.continue === true || issue.path?.[0] === "scheduledAt"),
    },
  )
  .superRefine((value, context) => {
    checkStructuredAddressing(value, context);
  });

/**
 * Request body of a send. A scalar `to` is trimmed as before, but together with structured
 * fields it follows their rule that line breaks are rejected before normalization.
 */
export const sendMailInputSchema = z.preprocess(
  rejectStructuredScalarLineBreak,
  sendMailObjectSchema,
);

/**
 * Sums the bytes that the Base64 entries of a request take from the combined
 * attachment budget. A malformed entry can have a negative size estimate, which
 * must not grant extra download capacity.
 *
 * @param attachments - The validated request attachments.
 * @returns The number of bytes already used before any download.
 */
export function getReservedAttachmentBytes(attachments: MailRequestAttachment[]): number {
  let reservedBytes = 0;

  for (const attachment of attachments) {
    if (!("url" in attachment)) {
      reservedBytes += Math.max(0, getDecodedBase64Size(attachment.contentBase64));
    }
  }

  return reservedBytes;
}

/**
 * Request schema of `POST /api/v1/send` for submissions with URL attachments.
 * It only checks the request; {@link sendMailInputSchema} keeps describing the
 * resolved mail with Base64 content. Use {@link parseSendMailRequest} to parse
 * untrusted input.
 */
export const sendMailRequestSchema = z.preprocess(
  rejectStructuredScalarLineBreak,
  z
    .object({
      ...sendMailObjectSchema.shape,
      attachments: z
        .array(requestAttachmentSchema)
        .max(MAX_ATTACHMENT_COUNT, `Attachments must not exceed ${MAX_ATTACHMENT_COUNT} items`)
        .default([]),
    })
    .refine(
      (value) => getReservedAttachmentBytes(value.attachments) <= MAX_TOTAL_ATTACHMENT_BYTES,
      {
        error: `Attachments must not exceed ${MAX_TOTAL_ATTACHMENT_BYTES} bytes in total`,
        path: ["attachments"],
        // As in sendMailObjectSchema: an invalid scheduledAt does not hide an exceeded
        // attachment limit.
        when: ({ issues }) =>
          issues.every((issue) => issue.continue === true || issue.path?.[0] === "scheduledAt"),
      },
    )
    .superRefine((value, context) => {
      checkStructuredAddressing(value, context);
    }),
);

const CONTENT_BASE64_DESCRIPTION = `Base64-encoded file content, at most ${MAX_ATTACHMENT_BYTES} bytes after decoding.`;
const ATTACHMENT_URL_DESCRIPTION = `Public HTTPS URL on port 443 without credentials. The server downloads the file before it accepts the mail, at most ${MAX_ATTACHMENT_BYTES} bytes.`;

/**
 * Documented form of a request attachment. JSON Schema conversion drops
 * refinements and transforms, so each alternative forbids the other source
 * structurally. It must accept the same source combinations as
 * {@link sendMailRequestSchema}.
 */
export const sendMailAttachmentDocumentSchema = z
  .union([
    attachmentSchema.extend({
      contentBase64: attachmentSchema.shape.contentBase64.describe(CONTENT_BASE64_DESCRIPTION),
      url: z.never().optional(),
    }),
    urlAttachmentSchema.extend({
      contentBase64: z.never().optional(),
      url: urlAttachmentSchema.shape.url.meta({
        description: ATTACHMENT_URL_DESCRIPTION,
        format: "uri",
      }),
    }),
  ])
  .describe("An attachment with exactly one source: either `contentBase64` or `url`.");

/** Documented form of {@link sendMailRequestSchema} for the OpenAPI specification. */
export const sendMailRequestDocumentSchema = z.object({
  ...sendMailObjectSchema.shape,
  attachments: z
    .array(sendMailAttachmentDocumentSchema)
    .max(MAX_ATTACHMENT_COUNT)
    .default([])
    .describe(
      `Up to ${MAX_ATTACHMENT_COUNT} attachments with at most ${MAX_TOTAL_ATTACHMENT_BYTES} bytes in total, counting decoded Base64 content and downloaded files together. Both sources can be mixed.`,
    ),
});

/**
 * Validates a mail submission that may reference attachments by URL.
 *
 * Submissions without a URL or an ambiguous entry use the unchanged
 * {@link sendMailInputSchema}, so their issues and their size check stay the same.
 *
 * @param input - The untrusted request payload.
 * @returns The validated submission with its attachments still unresolved.
 * @throws {z.ZodError} If the submission is invalid.
 */
export function parseSendMailRequest(input: SendMailRequest): SendMailRequest {
  const entries: unknown = input.attachments;
  const hasOnlyBase64Sources =
    !Array.isArray(entries) ||
    entries.every((entry: unknown) => {
      const { hasBase64, hasUrl } = getAttachmentSources(entry);

      return hasBase64 && !hasUrl;
    });

  return hasOnlyBase64Sources
    ? sendMailInputSchema.parse(input)
    : sendMailRequestSchema.parse(input);
}

export const sendMailPayloadLimits = {
  maxAttachmentBytes: MAX_ATTACHMENT_BYTES,
  maxAttachmentCount: MAX_ATTACHMENT_COUNT,
  maxHtmlLength: MAX_HTML_LENGTH,
  maxRecipientCount: MAX_RECIPIENT_COUNT,
  maxTextLength: MAX_TEXT_LENGTH,
  maxTotalAttachmentBytes: MAX_TOTAL_ATTACHMENT_BYTES,
} as const;

export type TokenScope = z.infer<typeof tokenScopeSchema>;
export type TokenKind = z.infer<typeof tokenKindSchema>;
export type ApiFailureReason = z.infer<typeof apiFailureReasonSchema>;
export type ListApiFailuresFilter = z.infer<typeof listApiFailuresFilterSchema>;
export type MailJobStatus = z.infer<typeof mailJobStatusSchema>;
export type DeliveryMode = z.infer<typeof deliveryModeSchema>;
export type DeliveryStatus = z.infer<typeof deliveryStatusSchema>;
export type SmtpDeliveryStatus = z.infer<typeof smtpDeliveryStatusSchema>;
export type DeliveryFailureCategory = z.infer<typeof deliveryFailureCategorySchema>;
export type DeliveryStatusBatchInput = z.infer<typeof deliveryStatusBatchInputSchema>;
export type CreateApplicationAdminInput = z.infer<typeof createApplicationAdminInputSchema>;
export type CreateApplicationInput = z.infer<typeof createApplicationInputSchema>;
export type RenameApplicationAdminInput = z.infer<typeof renameApplicationAdminInputSchema>;
export type RenameApplicationInput = z.infer<typeof renameApplicationInputSchema>;
export type UpsertSmtpConfigInput = z.infer<typeof upsertSmtpConfigInputSchema>;
export type CreateApplicationAdminTokenInput = z.infer<
  typeof createApplicationAdminTokenInputSchema
>;
export type CreateApplicationTokenInput = z.infer<typeof createApplicationTokenInputSchema>;
export type UpdateTokenScopesInput = z.infer<typeof updateTokenScopesInputSchema>;
export type IssueClientAccessTokenInput = z.infer<typeof issueClientAccessTokenInputSchema>;
export type RescheduleJobInput = z.infer<typeof rescheduleJobInputSchema>;
export type SendMailInput = z.infer<typeof sendMailInputSchema>;
/** A mail submission whose attachments may still reference a URL. */
export type SendMailRequest = z.infer<typeof sendMailRequestSchema>;
export type ResolvedSendMailInput = SendMailInput & { from: string; text: string };

export type ApplicationAdmin = {
  createdAt: string;
  id: string;
  label: string;
  updatedAt: string;
};

export type Application = {
  applicationAdminId: string;
  createdAt: string;
  id: string;
  label: string;
  updatedAt: string;
};

export type SmtpConfig = {
  applicationId: string;
  connectionTimeoutMs: number;
  createdAt: string;
  defaultFromAddress: string;
  disabledAt?: string;
  greetingTimeoutMs: number;
  host: string;
  id: string;
  lockedAt?: string;
  minTlsVersion: "TLSv1.2" | "TLSv1.3";
  name: string;
  port: number;
  requireTls: boolean;
  secure: boolean;
  sendRateLimitPerMinute: number;
  socketTimeoutMs: number;
  updatedAt: string;
  username: string;
};

export type SmtpConfigSecret = SmtpConfig & {
  password: string;
};

export type SmtpConfigView = SmtpConfig & {
  applicationAdminId: string;
  applicationLabel: string;
  hasPassword: boolean;
};

export type MailerToken = {
  clientId: string;
  createdAt: string;
  id: string;
  kind: TokenKind;
  label: string;
  lastUsedAt?: string;
  revokedAt?: string;
  scopes: TokenScope[];
  updatedAt: string;
};

export type ApplicationAdminToken = Omit<MailerToken, "kind"> & {
  applicationAdminId: string;
  kind: "applicationAdmin";
};

export type ApplicationToken = Omit<MailerToken, "kind"> & {
  applicationId: string;
  configId?: string;
  kind: "application";
};

export type CreatedApplicationAdminToken = ApplicationAdminToken & {
  clientSecret: string;
};

export type CreatedApplicationToken = ApplicationToken & {
  clientSecret: string;
};

export type CreatedMailerToken = CreatedApplicationAdminToken | CreatedApplicationToken;

export type IssuedAccessToken = {
  accessToken: string;
  expiresIn: number;
  ok: true;
  tokenType: "Bearer";
};

export type RecipientRole = z.infer<typeof recipientRoleSchema>;
export type RecipientOutcomeStatus = z.infer<typeof recipientOutcomeStatusSchema>;

/** What happened to one recipient of a structured job at the SMTP relay. */
export type RecipientOutcome = {
  address: string;
  role: RecipientRole;
  /** Numeric SMTP reply of a refusal or deferral, removed by error-detail retention. */
  smtpCode?: number;
  status: RecipientOutcomeStatus;
};

export type MailAttachment = z.infer<typeof attachmentSchema>;

/** A request attachment whose content the server still has to download. */
export type MailUrlAttachment = z.infer<typeof urlAttachmentSchema>;

export type MailRequestAttachment = MailAttachment | MailUrlAttachment;

export type MailAttachmentStatusMetadata = Omit<MailAttachment, "contentBase64">;

export type MailerErrorCategory = z.infer<typeof mailerErrorCategorySchema>;

export type MailerDebugAttempt = {
  address: string;
  code?: string;
  family: number;
  message?: string;
  outcome: "failed" | "succeeded";
  phase: "send" | "verify";
};

export type MailerDebugInfo = {
  attempts: MailerDebugAttempt[];
  host: string;
  minTlsVersion: "TLSv1.2" | "TLSv1.3";
  port: number;
  requireTls: boolean;
  resolvedTargets: string[];
  secure: boolean;
};

export type MailerErrorResult = {
  category: MailerErrorCategory;
  code?: string;
  debug?: MailerDebugInfo;
  message: string;
  ok: false;
  permanent: boolean;
  providerResponseCode?: number;
  retryAfterMs?: number;
};

export type MailJob = {
  acceptedAt?: string;
  applicationId: string;
  attachments: MailAttachment[];
  configId: string;
  createdAt: string;
  deletedAt?: string;
  deliveryMode: DeliveryMode;
  errorCategory?: MailerErrorCategory;
  errorCode?: string;
  errorPermanent?: boolean;
  from: string;
  headers: Record<string, string>;
  html: string;
  id: string;
  idempotencyKey?: string;
  lastError?: string;
  messageId: string;
  nextRetryAt?: string;
  processingStartedAt?: string;
  providerMessageId?: string;
  providerResponseCode?: number;
  retryCount: number;
  scheduledAt?: string;
  sentAt?: string;
  status: MailJobStatus;
  subject: string;
  text: string;
  to: string;
  tokenId?: string;
  tokenKind?: TokenKind;
  updatedAt: string;
};

/**
 * Result of `enqueueMail`. `structuredAdmission` is only set when the stored job uses
 * structured addressing and tells whether this call inserted the job.
 */
export type EnqueuedMailJob = MailJob & { structuredAdmission?: { created: boolean } };

export type MailJobStatusView = Omit<MailJob, "attachments" | "headers" | "html" | "text"> & {
  attachments: MailAttachmentStatusMetadata[];
};

/**
 * Observed SMTP delivery facts of a tracked job. They are independent of the send
 * projection (`deliveryStatus`, `terminal`) and can still change after a terminal send.
 */
export type SmtpDelivery = {
  /** The job's recipient that the facts apply to. */
  recipient: string;
  /** When the relay accepted the message. Absent if the acceptance is unconfirmed. */
  relayAcceptedAt?: string;
  /** When the first delivery report with the current status was recorded. */
  reportedAt?: string;
  status: SmtpDeliveryStatus;
  /** Enhanced status code (RFC 3463) of the delivery report, e.g. `5.1.1`. */
  statusCode?: string;
};

export type DeliveryStatusResult = {
  deliveryStatus: DeliveryStatus;
  errorCode?: string;
  failureCategory?: DeliveryFailureCategory;
  failureReason?: string;
  jobId: string;
  jobStatus?: MailJobStatus;
  nextRetryAt?: string;
  providerMessageId?: string;
  providerResponseCode?: number;
  recipientOutcomes?: RecipientOutcome[];
  retryCount?: number;
  scheduledAt?: string;
  sentAt?: string;
  smtpDelivery?: SmtpDelivery;
  terminal: boolean;
  updatedAt?: string;
};

export type ApiRequestFailure = {
  applicationId?: string;
  clientId?: string;
  createdAt: string;
  details?: Record<string, unknown>;
  /** Set when stored details exist but do not parse to a JSON object (e.g. legacy rows cut mid-token). */
  detailsUnreadable?: boolean;
  httpStatus: number;
  id: string;
  reasonCategory: ApiFailureReason;
  reasonMessage: string;
  requestMethod: string;
  requestPath: string;
  tokenId?: string;
  tokenKind?: TokenKind;
};

export type AuthenticatedToken =
  | {
      applicationAdminId: string;
      clientId: string;
      kind: "applicationAdmin";
      scopes: TokenScope[];
      tokenId: string;
    }
  | {
      applicationId: string;
      clientId: string;
      configId: string;
      kind: "application";
      scopes: TokenScope[];
      tokenId: string;
    };
