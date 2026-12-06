import { getDatabase } from "./db.js";
import { mailerErrorCategorySchema, type MailJob, mailJobStatusSchema } from "./types.js";

export type DashboardJob = { purpose: "admin_test" | "delivery" } & Pick<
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
>;

const jobPageSize = 50;
const sendWindowMilliseconds = 604_800_000;

type DashboardJobFilters = {
  applicationId?: string;
  before?: string;
  jobId?: string;
  status?: string;
};

function appendJobCursor(conditions: string[], values: string[], before?: string): void {
  const [createdAt = "", id = ""] = before?.split("|") ?? [];
  if (createdAt.length > 0 && id.length > 0) {
    conditions.push("(created_at, id) < (?, ?)");
    values.push(createdAt, id);
  }
}

function dashboardJobWhere({ applicationId, before, jobId, status }: DashboardJobFilters): {
  conditions: string[];
  values: string[];
} {
  const conditions = ["deleted_at IS NULL"];
  const values: string[] = [];
  for (const [condition, value] of [
    ["id = ?", jobId ?? ""],
    ["application_id = ?", applicationId ?? ""],
  ] as const) {
    if (value.length > 0) {
      conditions.push(condition);
      values.push(value);
    }
  }
  if (status === "waiting") {
    conditions.push("status IN ('queued', 'retry_scheduled')");
  } else if (status !== undefined && mailJobStatusSchema.safeParse(status).success) {
    conditions.push("status = ?");
    values.push(status);
  }

  appendJobCursor(conditions, values, before);
  return { conditions, values };
}

export function listDashboardJobs(filters: DashboardJobFilters = {}): {
  jobs: DashboardJob[];
  nextBefore?: string;
} {
  const { conditions, values } = dashboardJobWhere(filters);
  const rows = getDatabase()
    .prepare<Array<number | string>, Record<string, unknown>>(`
    SELECT application_id, created_at, error_category, error_code, id, last_error,
      retry_count, sent_at, status, subject, updated_at,
      EXISTS (SELECT 1 FROM dashboard_test_attempts WHERE job_id = mail_jobs.id) AS is_test
    FROM mail_jobs
    WHERE ${conditions.join(" AND ")}
    ORDER BY created_at DESC, id DESC
    LIMIT ?
  `)
    .all(...values, jobPageSize + 1);

  const jobs = rows.slice(0, jobPageSize).map(
    (row): DashboardJob => ({
      applicationId: String(row.application_id),
      createdAt: String(row.created_at),
      errorCategory: mailerErrorCategorySchema.safeParse(row.error_category).data,
      errorCode: typeof row.error_code === "string" ? row.error_code : undefined,
      id: String(row.id),
      lastError: typeof row.last_error === "string" ? row.last_error : undefined,
      purpose: row.is_test === 1 ? "admin_test" : "delivery",
      retryCount: Number(row.retry_count),
      sentAt: typeof row.sent_at === "string" ? row.sent_at : undefined,
      status: mailJobStatusSchema.parse(row.status),
      subject: String(row.subject),
      updatedAt: String(row.updated_at),
    }),
  );
  const last = jobs.at(-1);
  return {
    jobs,
    nextBefore:
      rows.length > jobs.length && last !== undefined ? `${last.createdAt}|${last.id}` : undefined,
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
    .prepare("SELECT count(*) FROM dashboard_send_ledger WHERE sent_at > ? AND sent_at <= ?")
    .pluck()
    .get(cutoff, now.toISOString());
  const failed = database
    .prepare("SELECT count(*) FROM mail_jobs WHERE deleted_at IS NULL AND status = 'failed'")
    .pluck()
    .get();
  const queueDepth = database
    .prepare(`
    SELECT count(*) FROM mail_jobs
    WHERE deleted_at IS NULL AND status IN ('queued', 'retry_scheduled', 'processing')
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
