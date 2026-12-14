import { getDatabase } from "./db.js";
import { loadSmtpDeliveries } from "./smtp-handoffs.js";
import {
  mailerErrorCategorySchema,
  type MailJob,
  mailJobStatusSchema,
  type SmtpDelivery,
} from "./types.js";

export type DashboardJob = Pick<
  MailJob,
  | "applicationId"
  | "createdAt"
  | "errorCategory"
  | "errorCode"
  | "id"
  | "lastError"
  | "retryCount"
  | "sentAt"
  | "status"
  | "subject"
  | "updatedAt"
> & {
  detailsUnavailable?: true;
  hasSuppressedRecipients?: true;
  purpose: "admin_test" | "delivery";
  /** Observed SMTP delivery outcome of a tracked job, as on the Delivery Status API. */
  smtpDelivery?: SmtpDelivery;
};

function dashboardJobFlags(
  row: Record<string, unknown>,
): Pick<DashboardJob, "detailsUnavailable" | "hasSuppressedRecipients"> {
  return {
    ...(row.unavailable === 1 ? { detailsUnavailable: true } : {}),
    ...(row.has_suppression === 1 ? { hasSuppressedRecipients: true } : {}),
  };
}

const jobPageSize = 50;
const sendWindowMilliseconds = 604_800_000;
const queueCondition = "status IN ('queued', 'retry_scheduled', 'processing')";
const sendWindowCondition = "sent_at > ? AND sent_at <= ?";

type DashboardJobFilters = {
  applicationId?: string;
  before?: string;
  groupId?: string;
  jobId?: string;
  sentThrough?: string;
  status?: string;
};

type JobWhere = { conditions: string[]; values: string[] };

function appendJobCursor(query: JobWhere, columns: string, before?: string): void {
  const [timestamp = "", id = ""] = before?.split("|") ?? [];
  if (timestamp.length > 0 && id.length > 0) {
    query.conditions.push(`(${columns}) < (?, ?)`);
    query.values.push(timestamp, id);
  }
}

function appendJobStatus({ conditions, values }: JobWhere, status?: string): void {
  if (status === "waiting") {
    conditions.push("status IN ('queued', 'retry_scheduled')");
  } else if (status === "queue") {
    conditions.push(queueCondition);
  } else if (status !== undefined && mailJobStatusSchema.safeParse(status).success) {
    conditions.push("status = ?");
    values.push(status);
  }
}

function dashboardJobWhere(
  filters: DashboardJobFilters,
  sentThrough: string | undefined,
): JobWhere {
  const { applicationId, before, groupId, jobId, status } = filters;
  const ledger = sentThrough !== undefined;
  const query: JobWhere = ledger
    ? {
        conditions: [sendWindowCondition],
        values: [dashboardSendCutoff(new Date(sentThrough)), sentThrough],
      }
    : { conditions: ["deleted_at IS NULL"], values: [] };

  for (const [condition, value] of [
    [ledger ? "job_id = ?" : "id = ?", jobId],
    ["application_id = ?", applicationId],
    ["application_id IN (SELECT id FROM applications WHERE application_admin_id = ?)", groupId],
  ] as const) {
    if (value !== undefined && value.length > 0) {
      query.conditions.push(condition);
      query.values.push(value);
    }
  }

  if (!ledger) appendJobStatus(query, status);
  appendJobCursor(query, ledger ? "sent_at, job_id" : "created_at, id", before);
  return query;
}

export function listDashboardJobs(filters: DashboardJobFilters = {}): {
  jobs: DashboardJob[];
  nextBefore?: string;
} {
  const sentThrough =
    filters.sentThrough === undefined ? undefined : new Date(filters.sentThrough).toISOString();
  const ledger = sentThrough !== undefined;
  const { conditions, values } = dashboardJobWhere(filters, sentThrough);
  // Preserve the ledger entry after job history is purged or redacted.
  const source = ledger
    ? `(SELECT ledger.job_id, ledger.sent_at, job.id, job.application_id, job.created_at,
         job.subject, job.retry_count, job.updated_at, job.error_category, job.error_code,
         job.last_error, job.recipient_outcomes_json, 'sent' AS status, 0 AS is_test
       FROM dashboard_send_ledger ledger
       LEFT JOIN mail_jobs job ON job.id = ledger.job_id AND job.deleted_at IS NULL)`
    : `(SELECT *, EXISTS (SELECT 1 FROM dashboard_test_attempts WHERE job_id = mail_jobs.id)
        AS is_test FROM mail_jobs)`;
  const order = ledger ? "sent_at DESC, job_id DESC" : "created_at DESC, id DESC";
  const rows = getDatabase()
    .prepare<Array<number | string>, Record<string, unknown>>(`
    SELECT application_id, created_at, error_category, error_code, ${ledger ? "job_id" : "id"} AS job_id,
      last_error, retry_count, sent_at, status, subject, updated_at, is_test, id IS NULL AS unavailable,
      EXISTS (SELECT 1 FROM json_each(
        CASE WHEN json_valid(recipient_outcomes_json) THEN recipient_outcomes_json ELSE '[]' END
      ) WHERE type = 'object' AND json_extract(value, '$.status') = 'suppressed') AS has_suppression
    FROM ${source}
    WHERE ${conditions.join(" AND ")}
    ORDER BY ${order}
    LIMIT ?
  `)
    .all(...values, jobPageSize + 1);

  const pageRows = rows.slice(0, jobPageSize);
  // Purged and deleted jobs have no delivery facts left, so ledger-only rows stay without them.
  const smtpDeliveries = loadSmtpDeliveries(pageRows.map((row) => String(row.job_id)));
  const jobs = pageRows.map((row): DashboardJob => ({
    applicationId: typeof row.application_id === "string" ? row.application_id : "",
    createdAt: String(row.created_at ?? row.sent_at),
    ...dashboardJobFlags(row),
    errorCategory: mailerErrorCategorySchema.safeParse(row.error_category).data,
    errorCode: typeof row.error_code === "string" ? row.error_code : undefined,
    id: String(row.job_id),
    lastError: typeof row.last_error === "string" ? row.last_error : undefined,
    purpose: row.is_test === 1 ? "admin_test" : "delivery",
    retryCount: Number(row.retry_count),
    sentAt: typeof row.sent_at === "string" ? row.sent_at : undefined,
    smtpDelivery: smtpDeliveries.get(String(row.job_id)),
    status: mailJobStatusSchema.parse(row.status),
    subject: typeof row.subject === "string" ? row.subject : "",
    updatedAt: String(row.updated_at ?? row.sent_at),
  }));
  const last = jobs.at(-1);
  return {
    jobs,
    nextBefore:
      rows.length > jobs.length && last !== undefined
        ? `${ledger ? last.sentAt : last.createdAt}|${last.id}`
        : undefined,
  };
}

export function dashboardSendCutoff(now: Date): string {
  return new Date(now.getTime() - sendWindowMilliseconds).toISOString();
}

export function getDashboardStats(now = new Date()): {
  failed: number;
  partial: boolean;
  queueDepth: number;
  sent: number;
} {
  const database = getDatabase();
  const cutoff = dashboardSendCutoff(now);
  const collection = database
    .prepare("SELECT started_at FROM dashboard_send_collection WHERE id = 1")
    .pluck()
    .get();
  const sent = database
    .prepare(`SELECT count(*) FROM dashboard_send_ledger WHERE ${sendWindowCondition}`)
    .pluck()
    .get(cutoff, now.toISOString());
  const failed = database
    .prepare("SELECT count(*) FROM mail_jobs WHERE deleted_at IS NULL AND status = 'failed'")
    .pluck()
    .get();
  const queueDepth = database
    .prepare(`
    SELECT count(*) FROM mail_jobs
    WHERE deleted_at IS NULL AND ${queueCondition}
  `)
    .pluck()
    .get();
  return {
    failed: Number(failed),
    partial: String(collection) > cutoff,
    queueDepth: Number(queueDepth),
    sent: Number(sent),
  };
}

export function getDashboardLastSent(applicationId: string): string | undefined {
  return (
    getDatabase()
      .prepare<[string], null | string>(`
      SELECT max(sent_at)
      FROM mail_jobs
      WHERE application_id = ? AND status = 'sent' AND deleted_at IS NULL
        AND token_kind = 'application'
    `)
      .pluck()
      .get(applicationId) ?? undefined
  );
}
