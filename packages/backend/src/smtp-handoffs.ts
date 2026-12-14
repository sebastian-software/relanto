import { randomBytes } from "node:crypto";

import { getDatabase } from "./db.js";
import { type DeliveryReport, matchRecipientOutcome } from "./delivery-report.js";
import { JOB_EXPIRED_SQL } from "./job-retention.js";
import { suppressBouncedRecipient } from "./suppressions.js";
import { type SmtpDelivery, smtpDeliveryStatusSchema } from "./types.js";

/**
 * Persistence of tracked SMTP handoffs and the delivery reports correlated with them.
 *
 * Lifecycle of a handoff row: it is reserved as `unresolved` immediately before the SMTP
 * transaction. It becomes `accepted` together with the job's success write, or `unknown`
 * once the job is terminal and no SMTP callback can answer any more. Definitively rejected
 * and superseded handoffs are deleted together with any report stored for them. A report
 * stored on an `unresolved` handoff is provisional and not projected.
 *
 * None of these functions reads or writes the queue state in `mail_jobs`.
 */

const ENVELOPE_ID_BYTES = 24;

/**
 * Envelope IDs whose SMTP callback is still pending in this process. After a restart the
 * set is empty, which is what proves that the callbacks of a previous process are gone.
 */
const pendingCallbacks = new Set<string>();

/**
 * Drops every handoff of the job that has not recorded an acceptance, including its
 * provisional or visible report. Called inside the transaction that starts a new SMTP
 * transaction (tracked or not) or soft-deletes the job.
 *
 * @param jobId - The job whose open handoffs are superseded or discarded.
 */
export function discardOpenSmtpHandoffs(jobId: string): void {
  getDatabase()
    .prepare("DELETE FROM smtp_handoffs WHERE job_id = ? AND acceptance <> 'accepted'")
    .run(jobId);
}

/**
 * Reserves a tracked handoff and supersedes the job's earlier open ones. Must run in the
 * same transaction as the claim guard, before `sendMail`.
 *
 * @param jobId - The claimed job.
 * @param reservedAt - ISO timestamp of the reservation.
 * @returns The opaque envelope ID for this single SMTP transaction.
 */
export function reserveSmtpHandoff(jobId: string, reservedAt: string): string {
  const envelopeId = randomBytes(ENVELOPE_ID_BYTES).toString("hex");

  discardOpenSmtpHandoffs(jobId);
  getDatabase()
    .prepare("INSERT INTO smtp_handoffs (job_id, envelope_id, reserved_at) VALUES (?, ?, ?)")
    .run(jobId, envelopeId, reservedAt);

  return envelopeId;
}

/**
 * Runs the SMTP transaction of a reserved handoff and marks its callback as pending meanwhile.
 *
 * @param envelopeId - The reserved handoff.
 * @param send - Performs the SMTP transaction.
 * @returns The value returned by `send`.
 */
export async function withPendingSmtpCallback<T>(
  envelopeId: string,
  send: () => Promise<T>,
): Promise<T> {
  pendingCallbacks.add(envelopeId);
  try {
    return await send();
  } finally {
    pendingCallbacks.delete(envelopeId);
  }
}

/**
 * Forgets all pending callbacks, as a process restart does. Only for tests that simulate a
 * restart while a fake SMTP transaction is still open.
 */
export function resetPendingSmtpCallbacks(): void {
  pendingCallbacks.clear();
}

/**
 * Checks that the handoff still exists, i.e. that no newer SMTP transaction superseded it.
 *
 * @param envelopeId - The handoff of a returning SMTP callback.
 * @returns `true` while a success of this handoff may still be recorded.
 */
export function isSmtpHandoffCurrent(envelopeId: string): boolean {
  return (
    getDatabase().prepare("SELECT 1 FROM smtp_handoffs WHERE envelope_id = ?").get(envelopeId) !==
    undefined
  );
}

/**
 * Records the relay's acceptance. Must run in the transaction of the guarded success write.
 *
 * @param envelopeId - The accepted handoff.
 * @param acceptedAt - ISO timestamp of the acceptance.
 */
export function acceptSmtpHandoff(envelopeId: string, acceptedAt: string): void {
  const updated = getDatabase()
    .prepare<[string, string], { id: number }>(
      `UPDATE smtp_handoffs SET acceptance = 'accepted', accepted_at = ?
      WHERE envelope_id = ? AND acceptance <> 'accepted'
      RETURNING id`,
    )
    .get(acceptedAt, envelopeId);

  if (updated) {
    applyHandoffSuppression(updated.id, acceptedAt);
  }
}

/**
 * Deletes a handoff that the relay definitively rejected.
 *
 * @param envelopeId - The rejected handoff.
 */
export function rejectSmtpHandoff(envelopeId: string): void {
  getDatabase()
    .prepare("DELETE FROM smtp_handoffs WHERE envelope_id = ? AND acceptance <> 'accepted'")
    .run(envelopeId);
}

/**
 * Ends every unresolved handoff whose job is terminal and whose SMTP callback is gone: the
 * acceptance stays unknown and a stored report becomes visible.
 *
 * Runs in the transaction of each terminal job transition and of each recovery pass. The
 * recovery pass on startup also covers jobs that a previous process already marked
 * `delivery_uncertain`.
 */
export function finalizeLostSmtpHandoffs(): void {
  const pending = [...pendingCallbacks];

  const updated = getDatabase()
    .prepare<string[], { id: number }>(
      `UPDATE smtp_handoffs SET acceptance = 'unknown'
      WHERE acceptance = 'unresolved'
        AND envelope_id NOT IN (${pending.map(() => "?").join(", ")})
        AND EXISTS (
          SELECT 1 FROM mail_jobs
          WHERE mail_jobs.id = smtp_handoffs.job_id
            AND mail_jobs.status IN ('cancelled', 'delivery_uncertain', 'failed', 'sent')
        ) RETURNING id`,
    )
    .all(...pending);
  const now = new Date().toISOString();
  for (const { id } of updated) {
    applyHandoffSuppression(id, now);
  }
}

type SmtpDeliveryRow = {
  accepted_at: null | string;
  dsn_disposition: null | string;
  dsn_reported_at: null | string;
  dsn_status_code: null | string;
  job_id: string;
  to_address: string;
};

function mapSmtpDelivery(row: SmtpDeliveryRow): SmtpDelivery {
  return {
    recipient: row.to_address,
    ...(row.accepted_at === null ? {} : { relayAcceptedAt: row.accepted_at }),
    ...(row.dsn_reported_at === null ? {} : { reportedAt: row.dsn_reported_at }),
    status: smtpDeliveryStatusSchema.parse(row.dsn_disposition ?? "relay_accepted"),
    ...(row.dsn_status_code === null ? {} : { statusCode: row.dsn_status_code }),
  };
}

/**
 * Loads the public delivery facts for a batch of jobs in one query.
 *
 * Projects each job's most recent handoff that has a recorded acceptance or a visible
 * report. Untracked, deleted and unknown jobs have no entry. Envelope IDs are never returned.
 *
 * @param jobIds - The jobs of the current page or status request.
 * @returns Delivery facts by job ID.
 */
export function loadSmtpDeliveries(jobIds: string[]): Map<string, SmtpDelivery> {
  const uniqueJobIds = [...new Set(jobIds)];

  if (uniqueJobIds.length === 0) {
    return new Map();
  }

  const rows = getDatabase()
    .prepare<string[], SmtpDeliveryRow>(
      `SELECT handoff.job_id, handoff.accepted_at, handoff.dsn_disposition,
        handoff.dsn_status_code, handoff.dsn_reported_at, mail_jobs.to_address
      FROM smtp_handoffs handoff
      INNER JOIN mail_jobs ON mail_jobs.id = handoff.job_id AND mail_jobs.deleted_at IS NULL
      WHERE handoff.id IN (
        SELECT MAX(id) FROM smtp_handoffs
        WHERE job_id IN (${uniqueJobIds.map(() => "?").join(", ")})
          AND (
            acceptance = 'accepted'
            OR (acceptance = 'unknown' AND dsn_disposition IS NOT NULL)
          )
        GROUP BY job_id
      )`,
    )
    .all(...uniqueJobIds);

  return new Map(rows.map((row) => [row.job_id, mapSmtpDelivery(row)]));
}

/** Identifies one generation of one mailbox. UIDs are only unique within it. */
export type BounceMailboxGeneration = {
  mailboxKey: string;
  uidValidity: string;
};

/**
 * Reads the high-water UID of a mailbox generation.
 *
 * @param generation - The mailbox and its current UIDVALIDITY.
 * @returns The highest UID that was fully processed, or 0.
 */
export function readBounceCursor(generation: BounceMailboxGeneration): number {
  const row = getDatabase()
    .prepare<[string, string], { last_uid: number }>(
      "SELECT last_uid FROM smtp_bounce_cursors WHERE mailbox_key = ? AND uid_validity = ?",
    )
    .get(generation.mailboxKey, generation.uidValidity);

  return row?.last_uid ?? 0;
}

/**
 * Advances the cursor of a mailbox generation. Must run in the transaction of the committed
 * message result.
 *
 * Cursors of earlier UIDVALIDITY generations of the same mailbox are removed at the same time:
 * their UIDs can never be addressed again. Should an old generation ever return, its messages
 * are replayed, which is idempotent.
 *
 * @param generation - The mailbox and its current UIDVALIDITY.
 * @param uid - The UID whose result was committed.
 * @param now - ISO timestamp of the commit.
 */
function advanceBounceCursor(generation: BounceMailboxGeneration, uid: number, now: string): void {
  const database = getDatabase();
  database
    .prepare(
      `INSERT INTO smtp_bounce_cursors (mailbox_key, uid_validity, last_uid, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(mailbox_key, uid_validity) DO UPDATE SET
        last_uid = MAX(last_uid, excluded.last_uid), updated_at = excluded.updated_at`,
    )
    .run(generation.mailboxKey, generation.uidValidity, uid, now);
  database
    .prepare("DELETE FROM smtp_bounce_cursors WHERE mailbox_key = ? AND uid_validity <> ?")
    .run(generation.mailboxKey, generation.uidValidity);
}

/** Result of one processed mailbox message, used for sanitized counts only. */
export type BounceMessageOutcome =
  | "applied"
  | "conflicting"
  | "invalid"
  | "oversized"
  | "unchanged"
  | "unmatched";

/**
 * Consumes a permanent report once, inside its intake or settlement transaction.
 *
 * @param handoffId - The handoff that just acquired a report or settled.
 * @param now - Observation time and retention reference.
 */
function applyHandoffSuppression(handoffId: number, now: string): void {
  const database = getDatabase();
  const recipient = database
    .prepare<{ handoffId: number; now: string }, { to_address: string }>(
      `SELECT mail_jobs.to_address
    FROM smtp_handoffs
    INNER JOIN mail_jobs ON mail_jobs.id = smtp_handoffs.job_id
    WHERE smtp_handoffs.id = @handoffId AND suppression_applied = 0
      AND acceptance IN ('accepted', 'unknown')
      AND dsn_disposition = 'bounced' AND dsn_status_code LIKE '5.%'
      AND mail_jobs.deleted_at IS NULL AND NOT ${JOB_EXPIRED_SQL}`,
    )
    .get({ handoffId, now });

  if (recipient) {
    suppressBouncedRecipient(recipient.to_address, now);
    database
      .prepare("UPDATE smtp_handoffs SET suppression_applied = 1 WHERE id = ?")
      .run(handoffId);
  }
}

function applyDeliveryReport(report: DeliveryReport, now: string): BounceMessageOutcome {
  const database = getDatabase();
  // The live retention window is part of the guard: a delayed sweep must not keep an expired
  // job eligible. Soft-deleted jobs have no handoff left and are excluded as well.
  const handoff = database
    .prepare<{ envelopeId: string; now: string }, { id: number; to_address: string }>(
      `SELECT smtp_handoffs.id, mail_jobs.to_address
      FROM smtp_handoffs
      INNER JOIN mail_jobs ON mail_jobs.id = smtp_handoffs.job_id
      WHERE smtp_handoffs.envelope_id = @envelopeId
        AND mail_jobs.deleted_at IS NULL
        AND NOT ${JOB_EXPIRED_SQL}`,
    )
    .get({ envelopeId: report.envelopeId, now });

  if (handoff === undefined) {
    return "unmatched";
  }

  const outcome = matchRecipientOutcome(report, handoff.to_address);
  if (typeof outcome === "string") {
    return outcome;
  }

  // The first report of a disposition fixes its time and code. Only a final outcome
  // replaces an earlier one, and only if that was a temporary delay.
  const updated = database
    .prepare(
      `UPDATE smtp_handoffs
      SET dsn_disposition = @disposition, dsn_status_code = @statusCode, dsn_reported_at = @now
      WHERE id = @id
        AND (
          dsn_disposition IS NULL
          OR (dsn_disposition = 'delayed' AND @disposition = 'bounced')
        )`,
    )
    .run({ ...outcome, id: handoff.id, now });

  if (updated.changes === 0) {
    return "unchanged";
  }

  applyHandoffSuppression(handoff.id, now);
  return "applied";
}

/**
 * Commits the result of one mailbox message: the normalized outcome, if any, and the
 * advanced cursor in a single transaction.
 *
 * @param position - The processed UID and its mailbox generation.
 * @param position.generation - The mailbox generation the UID belongs to.
 * @param position.uid - The processed UID.
 * @param message - The parsed report, or why the message is definitively not usable.
 * @param now - ISO timestamp used as observation time and for the retention check.
 * @returns What the message led to.
 */
export function commitBounceMessage(
  { generation, uid }: { generation: BounceMailboxGeneration; uid: number },
  message: "invalid" | "oversized" | DeliveryReport,
  now = new Date().toISOString(),
): BounceMessageOutcome {
  return getDatabase()
    .transaction(() => {
      const outcome = typeof message === "string" ? message : applyDeliveryReport(message, now);
      advanceBounceCursor(generation, uid, now);
      return outcome;
    })
    .immediate();
}
