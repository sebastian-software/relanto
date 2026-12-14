import { z } from "zod";

import { getDatabase } from "./db.js";
import { recipientKey } from "./recipients.js";
import { createId } from "./security.js";
import { emailAddressSchema } from "./types.js";

export const recipientSuppressedCode = "recipient_suppressed";
const pageSize = 50;
const reasonLimit = 500;
const maxCursorLength = 512;

export const suppressionInputSchema = z.object({
  email: emailAddressSchema,
  reason: z.string().trim().min(1).max(reasonLimit),
});

export const suppressionSchema = z.object({
  createdAt: z.iso.datetime(),
  email: emailAddressSchema,
  id: z.string(),
  reason: z.string(),
  source: z.enum(["manual", "bounce"]),
});

const cursorSchema = z.tuple([z.iso.datetime(), z.string().min(1)]);

export const suppressionCursorSchema = z
  .string()
  .max(maxCursorLength)
  .transform((cursor, context) => {
    const decoded = Buffer.from(cursor, "base64url");
    try {
      return cursorSchema.parse(JSON.parse(decoded.toString("utf8")));
    } catch {
      context.addIssue({ code: "custom", message: "Invalid suppression cursor" });
      return z.NEVER;
    }
  });

export type Suppression = z.infer<typeof suppressionSchema>;

const projection = "id, mailbox AS email, reason, source, created_at AS createdAt";

export function listSuppressions(before?: z.output<typeof suppressionCursorSchema>): {
  entries: Suppression[];
  nextBefore?: string;
} {
  const filter = before === undefined ? "" : "WHERE (created_at, id) < (?, ?)";
  const rows = getDatabase()
    .prepare(`SELECT ${projection} FROM recipient_suppressions ${filter}
      ORDER BY created_at DESC, id DESC LIMIT ?`)
    .all(...(before ?? []), pageSize + 1);
  const entries = rows.slice(0, pageSize).map((row) => suppressionSchema.parse(row));
  const tail = entries.at(-1);

  return rows.length > pageSize && tail
    ? {
        entries,
        nextBefore: Buffer.from(JSON.stringify([tail.createdAt, tail.id])).toString("base64url"),
      }
    : { entries };
}

function insertSuppression(entry: Omit<Suppression, "id">): void {
  const { createdAt, email, reason, source } = entry;
  getDatabase()
    .prepare(`INSERT INTO recipient_suppressions (id, mailbox, reason, source, created_at)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT(mailbox) DO NOTHING`)
    .run(createId("suppression"), email, reason, source, createdAt);
}

export function addSuppression(input: z.input<typeof suppressionInputSchema>): Suppression {
  const { email, reason } = suppressionInputSchema.parse(input);
  const mailbox = recipientKey(email);
  const database = getDatabase();

  return database
    .transaction(() => {
      insertSuppression({
        createdAt: new Date().toISOString(),
        email: mailbox,
        reason,
        source: "manual",
      });
      return suppressionSchema.parse(
        database
          .prepare(`SELECT ${projection} FROM recipient_suppressions WHERE mailbox = ?`)
          .get(mailbox),
      );
    })
    .immediate();
}

export function removeSuppression(id: string): void {
  getDatabase().prepare("DELETE FROM recipient_suppressions WHERE id = ?").run(id);
}

export function suppressBouncedRecipient(email: string, now: string): void {
  insertSuppression({
    createdAt: now,
    email: recipientKey(email),
    reason: "Permanent delivery failure",
    source: "bounce",
  });
}

export function getSuppressedKeys(addresses: string[]): Set<string> {
  const keys = [...new Set(addresses.map((address) => recipientKey(address)))];
  if (keys.length === 0) {
    return new Set();
  }

  const rows = getDatabase()
    .prepare<[string], { mailbox: string }>(`SELECT mailbox FROM recipient_suppressions
      WHERE mailbox IN (SELECT value FROM json_each(?))`)
    .all(JSON.stringify(keys));
  return new Set(rows.map(({ mailbox }) => mailbox));
}
