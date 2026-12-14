/**
 * SQL fragments that define when a mail job leaves its retention window.
 *
 * The retention sweep and the write guard for delivery reports share them, so a
 * delayed sweep cannot keep an expired job eligible. All fragments address
 * `mail_jobs` columns and expect the reference time as the named parameter `@now`.
 */

/**
 * Time that counts for retention. Mirrors the JS expression `sent_at || updated_at`:
 * an empty or null `sent_at` falls back to `updated_at`, otherwise `sent_at` wins.
 */
export const JOB_TERMINAL_AT_SQL = "COALESCE(NULLIF(mail_jobs.sent_at, ''), mail_jobs.updated_at)";

/**
 * Builds the per-row cutoff (`@now` minus N days) in the exact ISO 8601 millisecond format
 * `YYYY-MM-DDTHH:MM:SS.sss` with a trailing Z, so TEXT comparisons match JS string comparisons.
 *
 * @param retentionDaysColumn - `mail_jobs` column that holds the number of days.
 * @returns A SQL expression for the cutoff timestamp.
 */
export function retentionCutoffSql(retentionDaysColumn: string): string {
  return `strftime('%Y-%m-%dT%H:%M:%fZ', @now, '-' || mail_jobs.${retentionDaysColumn} || ' days')`;
}

/** Matches terminal jobs whose retention window has ended. Non-terminal jobs never match. */
export const JOB_EXPIRED_SQL = `(
  (
    mail_jobs.status = 'sent'
    AND ${JOB_TERMINAL_AT_SQL} <= ${retentionCutoffSql("retain_sent_jobs_days")}
  )
  OR (
    mail_jobs.status IN ('cancelled', 'delivery_uncertain', 'failed')
    AND ${JOB_TERMINAL_AT_SQL} <= ${retentionCutoffSql("retain_failed_jobs_days")}
  )
)`;
