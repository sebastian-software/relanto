import type BetterSqlite3 from "better-sqlite3";

export function migrateDashboardDelivery(database: InstanceType<typeof BetterSqlite3>): void {
  database.transaction(() => {
    database.exec(`
      CREATE TABLE IF NOT EXISTS dashboard_test_attempts (
        application_id TEXT NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
        request_id TEXT NOT NULL,
        job_id TEXT NOT NULL UNIQUE,
        config_revision INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (application_id, request_id)
      );
      CREATE INDEX IF NOT EXISTS dashboard_test_attempts_created
        ON dashboard_test_attempts(application_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS dashboard_send_ledger (
        job_id TEXT PRIMARY KEY,
        sent_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS dashboard_send_ledger_time ON dashboard_send_ledger(sent_at);
      CREATE TABLE IF NOT EXISTS dashboard_send_collection (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        started_at TEXT NOT NULL
      );
    `);

    const startedAt = new Date().toISOString();
    const initialized = database
      .prepare("INSERT OR IGNORE INTO dashboard_send_collection VALUES (1, ?)")
      .run(startedAt);
    if (initialized.changes === 0) {
      return;
    }

    database
      .prepare(`
      INSERT INTO dashboard_send_ledger (job_id, sent_at)
      SELECT id, sent_at
      FROM mail_jobs
      WHERE status = 'sent'
        AND sent_at > strftime('%Y-%m-%dT%H:%M:%fZ', ?, '-7 days')
        AND sent_at <= ?
        AND token_kind = 'application'
        AND token_id IS NOT NULL AND token_id <> ''
        AND NOT EXISTS (
          SELECT 1 FROM job_events
          WHERE job_id = mail_jobs.id
            AND CASE WHEN json_valid(details_json) THEN json_extract(details_json, '$.testMail') END = 1
        )
    `)
      .run(startedAt, startedAt);
  })();
}
