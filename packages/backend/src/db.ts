/* cspell:ignore oxlint */
/* oxlint-disable no-magic-numbers -- Migration versions are historical SQLite schema constants. */
/* eslint-disable @typescript-eslint/no-unsafe-type-assertion, max-lines, max-lines-per-function -- Legacy SQLite schema and migrations stay together; better-sqlite3 returns untyped rows at the database boundary. */
import BetterSqlite3 from "better-sqlite3";

import { migrateDashboardDelivery } from "./dashboard-delivery-schema.js";
import { getMailerDbPath as getMailerDatabasePath, getSendRateLimitPerMinute } from "./env.js";

type DatabaseSync = InstanceType<typeof BetterSqlite3>;

let database: DatabaseSync | undefined;

function execute(databaseInstance: DatabaseSync, sql: string): void {
  databaseInstance.exec(sql);
}

function getUserVersion(databaseInstance: DatabaseSync): number {
  const result = databaseInstance.prepare("PRAGMA user_version").get() as
    | undefined
    | { user_version?: number };

  return result?.user_version ?? 0;
}

function setUserVersion(databaseInstance: DatabaseSync, version: number): void {
  execute(databaseInstance, `PRAGMA user_version = ${version}`);
}

function tableExists(databaseInstance: DatabaseSync, tableName: string): boolean {
  const row = databaseInstance
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName) as undefined | { name?: string };

  return row?.name === tableName;
}

function hasColumn(databaseInstance: DatabaseSync, tableName: string, columnName: string): boolean {
  if (!tableExists(databaseInstance, tableName)) {
    return false;
  }

  const rows = databaseInstance.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{
    name?: string;
  }>;

  return rows.some((row) => row.name === columnName);
}

function hasPrimaryKeyColumn(
  databaseInstance: DatabaseSync,
  tableName: string,
  columnName: string,
): boolean {
  if (!tableExists(databaseInstance, tableName)) {
    return false;
  }

  const rows = databaseInstance.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{
    name?: string;
    pk?: number;
  }>;

  return rows.some((row) => row.name === columnName && (row.pk ?? 0) > 0);
}

function initializeSchema(databaseInstance: DatabaseSync): void {
  const sendRateLimitPerMinute = getSendRateLimitPerMinute();

  execute(
    databaseInstance,
    `
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS application_admins (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS applications (
        id TEXT PRIMARY KEY,
        application_admin_id TEXT REFERENCES application_admins(id) ON DELETE SET NULL,
        label TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS smtp_configs (
        id TEXT PRIMARY KEY,
        application_id TEXT NOT NULL UNIQUE REFERENCES applications(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        host TEXT NOT NULL,
        port INTEGER NOT NULL,
        username TEXT NOT NULL,
        default_from_address TEXT NOT NULL,
        password_encrypted TEXT,
        secure INTEGER NOT NULL,
        require_tls INTEGER NOT NULL,
        min_tls_version TEXT NOT NULL,
        connection_timeout_ms INTEGER NOT NULL,
        greeting_timeout_ms INTEGER NOT NULL,
        socket_timeout_ms INTEGER NOT NULL,
        send_rate_limit_per_minute INTEGER NOT NULL DEFAULT ${sendRateLimitPerMinute},
        disabled_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS application_admin_tokens (
        id TEXT PRIMARY KEY,
        application_admin_id TEXT NOT NULL REFERENCES application_admins(id) ON DELETE CASCADE,
        client_id TEXT NOT NULL UNIQUE,
        label TEXT NOT NULL,
        hashed_token TEXT NOT NULL UNIQUE,
        token_preview TEXT NOT NULL,
        scopes_json TEXT NOT NULL,
        retain_sent_jobs_days INTEGER NOT NULL,
        retain_failed_jobs_days INTEGER NOT NULL,
        retain_attachments_days INTEGER NOT NULL,
        retain_error_details_days INTEGER NOT NULL,
        last_used_at TEXT,
        revoked_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS application_tokens (
        id TEXT PRIMARY KEY,
        application_id TEXT NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
        client_id TEXT NOT NULL UNIQUE,
        label TEXT NOT NULL,
        hashed_token TEXT NOT NULL UNIQUE,
        token_preview TEXT NOT NULL,
        scopes_json TEXT NOT NULL,
        retain_sent_jobs_days INTEGER NOT NULL,
        retain_failed_jobs_days INTEGER NOT NULL,
        retain_attachments_days INTEGER NOT NULL,
        retain_error_details_days INTEGER NOT NULL,
        last_used_at TEXT,
        revoked_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS mail_jobs (
        id TEXT PRIMARY KEY,
        application_id TEXT NOT NULL REFERENCES applications(id) ON DELETE RESTRICT,
        config_id TEXT NOT NULL REFERENCES smtp_configs(id) ON DELETE RESTRICT,
        token_id TEXT,
        token_kind TEXT,
        idempotency_key TEXT,
        message_id TEXT NOT NULL,
        from_address TEXT NOT NULL,
        to_address TEXT NOT NULL,
        subject TEXT NOT NULL,
        html TEXT NOT NULL,
        text_body TEXT NOT NULL,
        headers_json TEXT NOT NULL,
        attachments_json TEXT NOT NULL,
        retain_sent_jobs_days INTEGER NOT NULL DEFAULT 30,
        retain_failed_jobs_days INTEGER NOT NULL DEFAULT 30,
        retain_attachments_days INTEGER NOT NULL DEFAULT 30,
        retain_error_details_days INTEGER NOT NULL DEFAULT 30,
        status TEXT NOT NULL,
        delivery_mode TEXT NOT NULL,
        retry_count INTEGER NOT NULL,
        next_retry_at TEXT,
        last_error TEXT,
        error_category TEXT,
        error_permanent INTEGER,
        error_code TEXT,
        error_stage TEXT,
        provider_response_code INTEGER,
        provider_message_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        accepted_at TEXT,
        processing_started_at TEXT,
        handoff_started_at TEXT,
        sent_at TEXT,
        deleted_at TEXT,
        addressing_json TEXT,
        recipient_outcomes_json TEXT,
        delivery_attempt_id TEXT,
        delivery_attempt_recipients_json TEXT,
        scheduled_at TEXT
      );

      CREATE UNIQUE INDEX IF NOT EXISTS mail_jobs_application_idempotency_key
      ON mail_jobs(application_id, idempotency_key)
      WHERE idempotency_key IS NOT NULL;

      CREATE TABLE IF NOT EXISTS job_events (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES mail_jobs(id) ON DELETE CASCADE,
        status TEXT NOT NULL,
        details_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_logs (
        id TEXT PRIMARY KEY,
        actor_type TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        action TEXT NOT NULL,
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        details_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS api_request_failures (
        id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        http_status INTEGER NOT NULL,
        request_method TEXT NOT NULL,
        request_path TEXT NOT NULL,
        reason_category TEXT NOT NULL,
        reason_message TEXT NOT NULL,
        client_id TEXT,
        token_id TEXT,
        token_kind TEXT,
        application_id TEXT,
        details_json TEXT
      );

      CREATE INDEX IF NOT EXISTS api_request_failures_created_at
      ON api_request_failures(created_at);

      CREATE INDEX IF NOT EXISTS api_request_failures_application_created_at
      ON api_request_failures(application_id, created_at);

      CREATE INDEX IF NOT EXISTS api_request_failures_reason_created_at
      ON api_request_failures(reason_category, created_at);
    `,
  );
}

function migrateRetentionPolicySchema(databaseInstance: DatabaseSync): void {
  const userVersion = getUserVersion(databaseInstance);

  if (userVersion >= 4) {
    return;
  }

  if (!hasColumn(databaseInstance, "mail_jobs", "retain_sent_jobs_days")) {
    execute(
      databaseInstance,
      "ALTER TABLE mail_jobs ADD COLUMN retain_sent_jobs_days INTEGER NOT NULL DEFAULT 30",
    );
  }

  if (!hasColumn(databaseInstance, "mail_jobs", "retain_failed_jobs_days")) {
    execute(
      databaseInstance,
      "ALTER TABLE mail_jobs ADD COLUMN retain_failed_jobs_days INTEGER NOT NULL DEFAULT 30",
    );
  }

  if (!hasColumn(databaseInstance, "mail_jobs", "retain_attachments_days")) {
    execute(
      databaseInstance,
      "ALTER TABLE mail_jobs ADD COLUMN retain_attachments_days INTEGER NOT NULL DEFAULT 30",
    );
  }

  if (!hasColumn(databaseInstance, "mail_jobs", "retain_error_details_days")) {
    execute(
      databaseInstance,
      "ALTER TABLE mail_jobs ADD COLUMN retain_error_details_days INTEGER NOT NULL DEFAULT 30",
    );
  }

  execute(
    databaseInstance,
    `
      UPDATE mail_jobs
      SET
        retain_sent_jobs_days = COALESCE(
          (
            SELECT application_tokens.retain_sent_jobs_days
            FROM application_tokens
            WHERE mail_jobs.token_kind = 'application'
              AND application_tokens.id = mail_jobs.token_id
          ),
          (
            SELECT application_admin_tokens.retain_sent_jobs_days
            FROM application_admin_tokens
            WHERE mail_jobs.token_kind = 'applicationAdmin'
              AND application_admin_tokens.id = mail_jobs.token_id
          ),
          retain_sent_jobs_days
        ),
        retain_failed_jobs_days = COALESCE(
          (
            SELECT application_tokens.retain_failed_jobs_days
            FROM application_tokens
            WHERE mail_jobs.token_kind = 'application'
              AND application_tokens.id = mail_jobs.token_id
          ),
          (
            SELECT application_admin_tokens.retain_failed_jobs_days
            FROM application_admin_tokens
            WHERE mail_jobs.token_kind = 'applicationAdmin'
              AND application_admin_tokens.id = mail_jobs.token_id
          ),
          retain_failed_jobs_days
        ),
        retain_attachments_days = COALESCE(
          (
            SELECT application_tokens.retain_attachments_days
            FROM application_tokens
            WHERE mail_jobs.token_kind = 'application'
              AND application_tokens.id = mail_jobs.token_id
          ),
          (
            SELECT application_admin_tokens.retain_attachments_days
            FROM application_admin_tokens
            WHERE mail_jobs.token_kind = 'applicationAdmin'
              AND application_admin_tokens.id = mail_jobs.token_id
          ),
          retain_attachments_days
        ),
        retain_error_details_days = COALESCE(
          (
            SELECT application_tokens.retain_error_details_days
            FROM application_tokens
            WHERE mail_jobs.token_kind = 'application'
              AND application_tokens.id = mail_jobs.token_id
          ),
          (
            SELECT application_admin_tokens.retain_error_details_days
            FROM application_admin_tokens
            WHERE mail_jobs.token_kind = 'applicationAdmin'
              AND application_admin_tokens.id = mail_jobs.token_id
          ),
          retain_error_details_days
        )
    `,
  );

  setUserVersion(databaseInstance, 4);
}

function migrateDefaultFromAddressSchema(databaseInstance: DatabaseSync): void {
  const userVersion = getUserVersion(databaseInstance);

  if (userVersion >= 5) {
    return;
  }

  if (!hasColumn(databaseInstance, "smtp_configs", "default_from_address")) {
    execute(
      databaseInstance,
      "ALTER TABLE smtp_configs ADD COLUMN default_from_address TEXT NOT NULL DEFAULT ''",
    );
  }

  execute(
    databaseInstance,
    `
      UPDATE smtp_configs
      SET default_from_address = username
      WHERE TRIM(COALESCE(default_from_address, '')) = ''
    `,
  );

  setUserVersion(databaseInstance, 5);
}

function migrateClientCredentialsSchema(databaseInstance: DatabaseSync): void {
  const userVersion = getUserVersion(databaseInstance);

  if (userVersion >= 6) {
    return;
  }

  if (!hasColumn(databaseInstance, "application_tokens", "client_id")) {
    execute(
      databaseInstance,
      "ALTER TABLE application_tokens ADD COLUMN client_id TEXT NOT NULL DEFAULT ''",
    );
  }

  if (!hasColumn(databaseInstance, "application_admin_tokens", "client_id")) {
    execute(
      databaseInstance,
      "ALTER TABLE application_admin_tokens ADD COLUMN client_id TEXT NOT NULL DEFAULT ''",
    );
  }

  execute(
    databaseInstance,
    `
      UPDATE application_tokens
      SET client_id = id
      WHERE TRIM(COALESCE(client_id, '')) = ''
    `,
  );

  execute(
    databaseInstance,
    `
      UPDATE application_admin_tokens
      SET client_id = id
      WHERE TRIM(COALESCE(client_id, '')) = ''
    `,
  );

  execute(
    databaseInstance,
    "CREATE UNIQUE INDEX IF NOT EXISTS application_tokens_client_id ON application_tokens(client_id)",
  );
  execute(
    databaseInstance,
    "CREATE UNIQUE INDEX IF NOT EXISTS application_admin_tokens_client_id ON application_admin_tokens(client_id)",
  );

  setUserVersion(databaseInstance, 6);
}

function migrateLockedAtSchema(databaseInstance: DatabaseSync): void {
  if (!hasColumn(databaseInstance, "smtp_configs", "locked_at")) {
    execute(databaseInstance, "ALTER TABLE smtp_configs ADD COLUMN locked_at TEXT");
  }
}

function migrateApiRequestFailuresSchema(databaseInstance: DatabaseSync): void {
  const userVersion = getUserVersion(databaseInstance);

  if (userVersion >= 7) {
    return;
  }

  if (!tableExists(databaseInstance, "api_request_failures")) {
    execute(
      databaseInstance,
      `
        CREATE TABLE api_request_failures (
          id TEXT PRIMARY KEY,
          created_at TEXT NOT NULL,
          http_status INTEGER NOT NULL,
          request_method TEXT NOT NULL,
          request_path TEXT NOT NULL,
          reason_category TEXT NOT NULL,
          reason_message TEXT NOT NULL,
          client_id TEXT,
          token_id TEXT,
          token_kind TEXT,
          application_id TEXT,
          details_json TEXT
        );

        CREATE INDEX IF NOT EXISTS api_request_failures_created_at
        ON api_request_failures(created_at);

        CREATE INDEX IF NOT EXISTS api_request_failures_application_created_at
        ON api_request_failures(application_id, created_at);

        CREATE INDEX IF NOT EXISTS api_request_failures_reason_created_at
        ON api_request_failures(reason_category, created_at);
      `,
    );
  }

  setUserVersion(databaseInstance, 7);
}

function migrateMailJobsIndexesSchema(databaseInstance: DatabaseSync): void {
  const userVersion = getUserVersion(databaseInstance);

  if (userVersion >= 8) {
    return;
  }

  execute(
    databaseInstance,
    `
      -- Claim query (claimNextDueJob), queue counts (getQueueCounts) and the
      -- oldest-pending lookup (getActivity) filter on status with deleted_at IS NULL
      -- and order by created_at.
      CREATE INDEX IF NOT EXISTS mail_jobs_status_created_at
      ON mail_jobs(status, created_at)
      WHERE deleted_at IS NULL;

      -- Failure metrics (getActivity failed count, getErrorsLastHour) filter on
      -- status with an updated_at lower bound and deleted_at IS NULL.
      CREATE INDEX IF NOT EXISTS mail_jobs_status_updated_at
      ON mail_jobs(status, updated_at)
      WHERE deleted_at IS NULL;

      -- listJobs / listJobStatusViews filter by application_id and order by created_at.
      CREATE INDEX IF NOT EXISTS mail_jobs_application_created_at
      ON mail_jobs(application_id, created_at);

      -- listJobs / listJobStatusViews look up jobs by message_id.
      CREATE INDEX IF NOT EXISTS mail_jobs_message_id
      ON mail_jobs(message_id);
    `,
  );

  setUserVersion(databaseInstance, 8);
}

function migrateSmtpConfigSendRateLimitSchema(databaseInstance: DatabaseSync): void {
  const userVersion = getUserVersion(databaseInstance);

  if (userVersion >= 9) {
    return;
  }

  if (!hasColumn(databaseInstance, "smtp_configs", "send_rate_limit_per_minute")) {
    execute(
      databaseInstance,
      `ALTER TABLE smtp_configs
       ADD COLUMN send_rate_limit_per_minute INTEGER NOT NULL DEFAULT ${getSendRateLimitPerMinute()}`,
    );
  }

  setUserVersion(databaseInstance, 9);
}

function migrateSmtpConfigsPrimaryKeySchema(databaseInstance: DatabaseSync): void {
  const userVersion = getUserVersion(databaseInstance);

  if (userVersion >= 10) {
    return;
  }

  if (hasPrimaryKeyColumn(databaseInstance, "smtp_configs", "id")) {
    setUserVersion(databaseInstance, 10);
    return;
  }

  execute(
    databaseInstance,
    `
      PRAGMA foreign_keys = OFF;
      BEGIN;

      DROP TABLE IF EXISTS smtp_configs_v10;
      CREATE TABLE smtp_configs_v10 (
        id TEXT PRIMARY KEY,
        application_id TEXT NOT NULL UNIQUE REFERENCES applications(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        host TEXT NOT NULL,
        port INTEGER NOT NULL,
        username TEXT NOT NULL,
        default_from_address TEXT NOT NULL,
        password_encrypted TEXT,
        secure INTEGER NOT NULL,
        require_tls INTEGER NOT NULL,
        min_tls_version TEXT NOT NULL,
        connection_timeout_ms INTEGER NOT NULL,
        greeting_timeout_ms INTEGER NOT NULL,
        socket_timeout_ms INTEGER NOT NULL,
        send_rate_limit_per_minute INTEGER NOT NULL DEFAULT ${getSendRateLimitPerMinute()},
        disabled_at TEXT,
        locked_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      INSERT INTO smtp_configs_v10 (
        id,
        application_id,
        name,
        host,
        port,
        username,
        default_from_address,
        password_encrypted,
        secure,
        require_tls,
        min_tls_version,
        connection_timeout_ms,
        greeting_timeout_ms,
        socket_timeout_ms,
        send_rate_limit_per_minute,
        disabled_at,
        locked_at,
        created_at,
        updated_at
      )
      SELECT
        id,
        application_id,
        name,
        host,
        port,
        username,
        default_from_address,
        password_encrypted,
        secure,
        require_tls,
        min_tls_version,
        connection_timeout_ms,
        greeting_timeout_ms,
        socket_timeout_ms,
        send_rate_limit_per_minute,
        disabled_at,
        locked_at,
        created_at,
        updated_at
      FROM smtp_configs;

      DROP TABLE smtp_configs;
      ALTER TABLE smtp_configs_v10 RENAME TO smtp_configs;

      COMMIT;
      PRAGMA foreign_keys = ON;
    `,
  );

  setUserVersion(databaseInstance, 10);
}

function migrateLegacyTokenScopesSchema(databaseInstance: DatabaseSync): void {
  const userVersion = getUserVersion(databaseInstance);

  if (userVersion >= 11) {
    return;
  }

  if (tableExists(databaseInstance, "application_tokens")) {
    execute(
      databaseInstance,
      `
        UPDATE application_tokens
        SET scopes_json = '["send"]'
        WHERE scopes_json = '["mail:send"]'
      `,
    );
  }

  if (tableExists(databaseInstance, "application_admin_tokens")) {
    execute(
      databaseInstance,
      `
        UPDATE application_admin_tokens
        SET scopes_json = '["manageApplications","manageTokens","readStatus","validate"]'
        WHERE scopes_json = '["admin"]'
      `,
    );
  }

  setUserVersion(databaseInstance, 11);
}

function migrateLegacyTlsVersionSchema(databaseInstance: DatabaseSync): void {
  const userVersion = getUserVersion(databaseInstance);

  if (userVersion >= 12) {
    return;
  }

  if (tableExists(databaseInstance, "smtp_configs")) {
    execute(
      databaseInstance,
      `
        UPDATE smtp_configs
        SET min_tls_version = 'TLSv1.2'
        WHERE min_tls_version NOT IN ('TLSv1.2', 'TLSv1.3')
      `,
    );
  }

  setUserVersion(databaseInstance, 12);
}

/**
 * Adds the internal SMTP handoff marker `mail_jobs.handoff_started_at` (schema version 13).
 *
 * The worker sets the marker immediately before handing a message to the SMTP transport.
 * Jobs that are still `processing` at upgrade time get the marker backfilled, so the first
 * startup reclaim after the upgrade treats them as possibly delivered instead of resending them.
 *
 * @param databaseInstance - The SQLite connection to migrate.
 */
function migrateHandoffMarkerSchema(databaseInstance: DatabaseSync): void {
  const userVersion = getUserVersion(databaseInstance);

  if (userVersion >= 13) {
    return;
  }

  if (!hasColumn(databaseInstance, "mail_jobs", "handoff_started_at")) {
    execute(databaseInstance, "ALTER TABLE mail_jobs ADD COLUMN handoff_started_at TEXT");
  }

  execute(
    databaseInstance,
    `
      UPDATE mail_jobs
      SET handoff_started_at = COALESCE(processing_started_at, updated_at)
      WHERE status = 'processing'
    `,
  );

  setUserVersion(databaseInstance, 13);
}

/**
 * Adds the nullable columns for structured addressing to `mail_jobs` (schema version 14).
 *
 * - `addressing_json`: visible `to`/`cc` lists and `replyTo` used for the headers.
 * - `recipient_outcomes_json`: role, address and relay outcome of every envelope recipient.
 * - `delivery_attempt_id` / `delivery_attempt_recipients_json`: identity and envelope of the
 *   attempt that owns the current or last interrupted SMTP handoff.
 *
 * Existing and scalar jobs keep NULL in all four columns and recover their single recipient
 * from `to_address`.
 *
 * @param databaseInstance - The SQLite connection to migrate.
 */
function migrateStructuredRecipientsSchema(databaseInstance: DatabaseSync): void {
  const userVersion = getUserVersion(databaseInstance);

  if (userVersion >= 14) {
    return;
  }

  for (const column of [
    "addressing_json",
    "recipient_outcomes_json",
    "delivery_attempt_id",
    "delivery_attempt_recipients_json",
  ]) {
    if (!hasColumn(databaseInstance, "mail_jobs", column)) {
      execute(databaseInstance, `ALTER TABLE mail_jobs ADD COLUMN ${column} TEXT`);
    }
  }

  setUserVersion(databaseInstance, 14);
}

/**
 * Adds the nullable earliest delivery time `mail_jobs.scheduled_at` (schema version 15).
 *
 * Existing jobs keep `NULL` and stay eligible under the previous rules. The covering index
 * serves the claim query and the queue metrics: `scheduled_at` is stored after the message
 * content, so reading it from the table walks every page of each waiting job. `deleted_at`
 * is always `NULL` in this index, but without it SQLite does not treat the index as covering
 * and picks another one for the claim.
 *
 * @param databaseInstance - The SQLite connection to migrate.
 */
function migrateScheduledAtSchema(databaseInstance: DatabaseSync): void {
  const userVersion = getUserVersion(databaseInstance);

  if (userVersion >= 15) {
    return;
  }

  if (!hasColumn(databaseInstance, "mail_jobs", "scheduled_at")) {
    execute(databaseInstance, "ALTER TABLE mail_jobs ADD COLUMN scheduled_at TEXT");
  }

  execute(
    databaseInstance,
    `
      CREATE INDEX IF NOT EXISTS mail_jobs_due_lookup
      ON mail_jobs(status, created_at, scheduled_at, next_retry_at, id, deleted_at)
      WHERE deleted_at IS NULL
    `,
  );

  setUserVersion(databaseInstance, 15);
}

/**
 * Adds the storage for asynchronous SMTP bounces (schema version 16).
 *
 * - `mail_jobs.error_stage` keeps the normalized SMTP stage of the last failure.
 * - `smtp_handoffs` holds one row per tracked SMTP transaction. `acceptance` is
 *   `unresolved` while the relay's answer is open, `accepted` once the job recorded the
 *   acceptance, and `unknown` when the job ended without an answer. The `dsn_*` columns
 *   hold the single current delivery report for the job's recipient. Rejected and
 *   superseded handoffs are deleted.
 * - `smtp_bounce_cursors` holds the highest processed UID per mailbox generation.
 *
 * @param databaseInstance - The SQLite connection to migrate.
 */
function migrateSmtpBounceSchema(databaseInstance: DatabaseSync): void {
  if (getUserVersion(databaseInstance) >= 16) {
    return;
  }

  databaseInstance
    .transaction(() => {
      if (!hasColumn(databaseInstance, "mail_jobs", "error_stage")) {
        execute(databaseInstance, "ALTER TABLE mail_jobs ADD COLUMN error_stage TEXT");
      }

      execute(
        databaseInstance,
        `
          CREATE TABLE IF NOT EXISTS smtp_handoffs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            job_id TEXT NOT NULL REFERENCES mail_jobs(id) ON DELETE CASCADE,
            envelope_id TEXT NOT NULL,
            acceptance TEXT NOT NULL DEFAULT 'unresolved'
              CHECK (acceptance IN ('unresolved', 'accepted', 'unknown')),
            reserved_at TEXT NOT NULL,
            accepted_at TEXT,
            dsn_disposition TEXT CHECK (dsn_disposition IN ('delayed', 'bounced')),
            dsn_status_code TEXT,
            dsn_reported_at TEXT,
            CHECK ((acceptance = 'accepted') = (accepted_at IS NOT NULL)),
            CHECK ((dsn_disposition IS NULL) = (dsn_status_code IS NULL)),
            CHECK ((dsn_disposition IS NULL) = (dsn_reported_at IS NULL))
          );

          CREATE UNIQUE INDEX IF NOT EXISTS smtp_handoffs_envelope_id
          ON smtp_handoffs(envelope_id);

          CREATE INDEX IF NOT EXISTS smtp_handoffs_job_id
          ON smtp_handoffs(job_id, id);

          CREATE INDEX IF NOT EXISTS smtp_handoffs_unresolved
          ON smtp_handoffs(job_id)
          WHERE acceptance = 'unresolved';

          CREATE TABLE IF NOT EXISTS smtp_bounce_cursors (
            mailbox_key TEXT NOT NULL,
            uid_validity TEXT NOT NULL,
            last_uid INTEGER NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (mailbox_key, uid_validity)
          );
        `,
      );

      setUserVersion(databaseInstance, 16);
    })
    .immediate();
}

function migrateRecipientSuppressions(databaseInstance: DatabaseSync): void {
  if (getUserVersion(databaseInstance) >= 17) {
    return;
  }

  databaseInstance
    .transaction(() => {
      execute(
        databaseInstance,
        `
      CREATE TABLE IF NOT EXISTS recipient_suppressions (
        id TEXT PRIMARY KEY NOT NULL,
        mailbox TEXT UNIQUE NOT NULL,
        reason TEXT NOT NULL,
        source TEXT NOT NULL CHECK (source IN ('manual', 'bounce')),
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS recipient_suppressions_created
      ON recipient_suppressions(created_at DESC, id DESC);
    `,
      );
      if (!hasColumn(databaseInstance, "smtp_handoffs", "suppression_applied")) {
        execute(
          databaseInstance,
          "ALTER TABLE smtp_handoffs ADD COLUMN suppression_applied INTEGER NOT NULL DEFAULT 0",
        );
      }
      setUserVersion(databaseInstance, 17);
    })
    .immediate();
}

/**
 * Clears the stored content of soft-deleted jobs (schema version 18).
 *
 * Content and structured recipient columns get the values that a deletion writes. A deleted
 * job in an open status becomes `cancelled`, because retention only removes terminal jobs.
 * `updated_at` stays unchanged, so the retention window keeps its start.
 *
 * The indexes serve the retention sweep, which also covers soft-deleted jobs:
 * `mail_jobs_status` spares it the content of waiting jobs, and `job_events_job_id` keeps the
 * cascade from scanning all events for every removed job.
 *
 * @param databaseInstance - The SQLite connection to migrate.
 */
function migrateDeletedJobContent(databaseInstance: DatabaseSync): void {
  if (getUserVersion(databaseInstance) >= 18) {
    return;
  }

  databaseInstance
    .transaction(() => {
      execute(
        databaseInstance,
        `
          UPDATE mail_jobs
          SET
            status = CASE
              WHEN status IN ('sent', 'failed', 'delivery_uncertain', 'cancelled') THEN status
              ELSE 'cancelled'
            END,
            html = '',
            text_body = '',
            headers_json = '{}',
            attachments_json = '[]',
            addressing_json = NULL,
            recipient_outcomes_json = NULL,
            delivery_attempt_id = NULL,
            delivery_attempt_recipients_json = NULL
          WHERE deleted_at IS NOT NULL;
          CREATE INDEX IF NOT EXISTS mail_jobs_status ON mail_jobs(status);
          CREATE INDEX IF NOT EXISTS job_events_job_id ON job_events(job_id);
        `,
      );
      setUserVersion(databaseInstance, 18);
    })
    .immediate();
}

function migrateLegacySchema(databaseInstance: DatabaseSync): void {
  const userVersion = getUserVersion(databaseInstance);

  if (userVersion >= 3) {
    return;
  }

  const needsLegacyMigration =
    tableExists(databaseInstance, "principals") ||
    (tableExists(databaseInstance, "smtp_configs") &&
      !hasColumn(databaseInstance, "smtp_configs", "application_id")) ||
    (tableExists(databaseInstance, "mail_jobs") &&
      !hasColumn(databaseInstance, "mail_jobs", "application_id"));

  if (!needsLegacyMigration) {
    setUserVersion(databaseInstance, 3);
    return;
  }

  execute(
    databaseInstance,
    `
      PRAGMA foreign_keys = OFF;
      BEGIN;

      CREATE TABLE IF NOT EXISTS application_admins (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS applications (
        id TEXT PRIMARY KEY,
        application_admin_id TEXT REFERENCES application_admins(id) ON DELETE SET NULL,
        label TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS application_admin_tokens (
        id TEXT PRIMARY KEY,
        application_admin_id TEXT NOT NULL REFERENCES application_admins(id) ON DELETE CASCADE,
        client_id TEXT NOT NULL UNIQUE,
        label TEXT NOT NULL,
        hashed_token TEXT NOT NULL UNIQUE,
        token_preview TEXT NOT NULL,
        scopes_json TEXT NOT NULL,
        retain_sent_jobs_days INTEGER NOT NULL,
        retain_failed_jobs_days INTEGER NOT NULL,
        retain_attachments_days INTEGER NOT NULL,
        retain_error_details_days INTEGER NOT NULL,
        last_used_at TEXT,
        revoked_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS application_tokens (
        id TEXT PRIMARY KEY,
        application_id TEXT NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
        client_id TEXT NOT NULL UNIQUE,
        label TEXT NOT NULL,
        hashed_token TEXT NOT NULL UNIQUE,
        token_preview TEXT NOT NULL,
        scopes_json TEXT NOT NULL,
        retain_sent_jobs_days INTEGER NOT NULL,
        retain_failed_jobs_days INTEGER NOT NULL,
        retain_attachments_days INTEGER NOT NULL,
        retain_error_details_days INTEGER NOT NULL,
        last_used_at TEXT,
        revoked_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      INSERT OR IGNORE INTO application_admins (id, label, created_at, updated_at)
      SELECT id, label, created_at, updated_at
      FROM principals
      WHERE type = 'applicationAdmin';

      INSERT OR IGNORE INTO applications (id, application_admin_id, label, created_at, updated_at)
      SELECT
        application_principal.id,
        COALESCE(
          (
            SELECT admin_principal.id
            FROM access_tokens admin_token
            INNER JOIN principals admin_principal ON admin_principal.id = admin_token.principal_id
            WHERE admin_principal.type = 'applicationAdmin'
              AND admin_token.config_id = app_token.config_id
            ORDER BY admin_token.created_at ASC
            LIMIT 1
          ),
          (
            SELECT admin_principal.id
            FROM principals admin_principal
            WHERE admin_principal.type = 'applicationAdmin'
            ORDER BY admin_principal.created_at ASC
            LIMIT 1
          )
        ),
        application_principal.label,
        application_principal.created_at,
        application_principal.updated_at
      FROM principals application_principal
      LEFT JOIN access_tokens app_token
        ON app_token.principal_id = application_principal.id
      WHERE application_principal.type = 'application';

      DROP TABLE IF EXISTS smtp_configs_v3;
      CREATE TABLE smtp_configs_v3 (
        id TEXT PRIMARY KEY,
        application_id TEXT NOT NULL UNIQUE REFERENCES applications(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        host TEXT NOT NULL,
        port INTEGER NOT NULL,
        username TEXT NOT NULL,
        password_encrypted TEXT,
        secure INTEGER NOT NULL,
        require_tls INTEGER NOT NULL,
        min_tls_version TEXT NOT NULL,
        connection_timeout_ms INTEGER NOT NULL,
        greeting_timeout_ms INTEGER NOT NULL,
        socket_timeout_ms INTEGER NOT NULL,
        disabled_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      INSERT INTO smtp_configs_v3 (
        id,
        application_id,
        name,
        host,
        port,
        username,
        password_encrypted,
        secure,
        require_tls,
        min_tls_version,
        connection_timeout_ms,
        greeting_timeout_ms,
        socket_timeout_ms,
        disabled_at,
        created_at,
        updated_at
      )
      SELECT
        smtp_configs.id,
        application_principal.id,
        smtp_configs.name,
        smtp_configs.host,
        smtp_configs.port,
        smtp_configs.username,
        smtp_configs.password_encrypted,
        smtp_configs.secure,
        smtp_configs.require_tls,
        smtp_configs.min_tls_version,
        smtp_configs.connection_timeout_ms,
        smtp_configs.greeting_timeout_ms,
        smtp_configs.socket_timeout_ms,
        smtp_configs.disabled_at,
        smtp_configs.created_at,
        smtp_configs.updated_at
      FROM smtp_configs
      INNER JOIN (
        SELECT principal_id, MIN(created_at) AS created_at, config_id
        FROM access_tokens
        GROUP BY principal_id, config_id
      ) token_map ON token_map.config_id = smtp_configs.id
      INNER JOIN principals application_principal
        ON application_principal.id = token_map.principal_id
       AND application_principal.type = 'application';

      DROP TABLE smtp_configs;
      ALTER TABLE smtp_configs_v3 RENAME TO smtp_configs;

      INSERT OR IGNORE INTO application_tokens (
        id,
        application_id,
        client_id,
        label,
        hashed_token,
        token_preview,
        scopes_json,
        retain_sent_jobs_days,
        retain_failed_jobs_days,
        retain_attachments_days,
        retain_error_details_days,
        last_used_at,
        revoked_at,
        created_at,
        updated_at
      )
      SELECT
        access_tokens.id,
        access_tokens.principal_id,
        access_tokens.id,
        access_tokens.label,
        access_tokens.hashed_token,
        access_tokens.token_preview,
        access_tokens.scopes_json,
        access_tokens.retain_sent_jobs_days,
        access_tokens.retain_failed_jobs_days,
        access_tokens.retain_attachments_days,
        access_tokens.retain_error_details_days,
        access_tokens.last_used_at,
        access_tokens.revoked_at,
        access_tokens.created_at,
        access_tokens.updated_at
      FROM access_tokens
      INNER JOIN principals ON principals.id = access_tokens.principal_id
      WHERE principals.type = 'application';

      INSERT OR IGNORE INTO application_admin_tokens (
        id,
        application_admin_id,
        client_id,
        label,
        hashed_token,
        token_preview,
        scopes_json,
        retain_sent_jobs_days,
        retain_failed_jobs_days,
        retain_attachments_days,
        retain_error_details_days,
        last_used_at,
        revoked_at,
        created_at,
        updated_at
      )
      SELECT
        access_tokens.id,
        access_tokens.principal_id,
        access_tokens.id,
        access_tokens.label,
        access_tokens.hashed_token,
        access_tokens.token_preview,
        access_tokens.scopes_json,
        access_tokens.retain_sent_jobs_days,
        access_tokens.retain_failed_jobs_days,
        access_tokens.retain_attachments_days,
        access_tokens.retain_error_details_days,
        access_tokens.last_used_at,
        access_tokens.revoked_at,
        access_tokens.created_at,
        access_tokens.updated_at
      FROM access_tokens
      INNER JOIN principals ON principals.id = access_tokens.principal_id
      WHERE principals.type = 'applicationAdmin';

      DROP TABLE IF EXISTS mail_jobs_v3;
      CREATE TABLE mail_jobs_v3 (
        id TEXT PRIMARY KEY,
        application_id TEXT NOT NULL REFERENCES applications(id) ON DELETE RESTRICT,
        config_id TEXT NOT NULL REFERENCES smtp_configs(id) ON DELETE RESTRICT,
        token_id TEXT,
        token_kind TEXT,
        idempotency_key TEXT,
        message_id TEXT NOT NULL,
        from_address TEXT NOT NULL,
        to_address TEXT NOT NULL,
        subject TEXT NOT NULL,
        html TEXT NOT NULL,
        text_body TEXT NOT NULL,
        headers_json TEXT NOT NULL,
        attachments_json TEXT NOT NULL,
        status TEXT NOT NULL,
        delivery_mode TEXT NOT NULL,
        retry_count INTEGER NOT NULL,
        next_retry_at TEXT,
        last_error TEXT,
        error_category TEXT,
        error_permanent INTEGER,
        error_code TEXT,
        provider_response_code INTEGER,
        provider_message_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        accepted_at TEXT,
        processing_started_at TEXT,
        sent_at TEXT,
        deleted_at TEXT
      );

      INSERT INTO mail_jobs_v3 (
        id,
        application_id,
        config_id,
        token_id,
        token_kind,
        idempotency_key,
        message_id,
        from_address,
        to_address,
        subject,
        html,
        text_body,
        headers_json,
        attachments_json,
        status,
        delivery_mode,
        retry_count,
        next_retry_at,
        last_error,
        error_category,
        error_permanent,
        error_code,
        provider_response_code,
        provider_message_id,
        created_at,
        updated_at,
        accepted_at,
        processing_started_at,
        sent_at,
        deleted_at
      )
      SELECT
        legacy_jobs.id,
        COALESCE(app_tokens.application_id, apps_by_config.id),
        legacy_jobs.config_id,
        legacy_jobs.token_id,
        CASE
          WHEN app_tokens.id IS NOT NULL THEN 'application'
          WHEN admin_tokens.id IS NOT NULL THEN 'applicationAdmin'
          ELSE NULL
        END,
        legacy_jobs.idempotency_key,
        legacy_jobs.message_id,
        legacy_jobs.from_address,
        legacy_jobs.to_address,
        legacy_jobs.subject,
        legacy_jobs.html,
        legacy_jobs.text_body,
        legacy_jobs.headers_json,
        legacy_jobs.attachments_json,
        legacy_jobs.status,
        legacy_jobs.delivery_mode,
        legacy_jobs.retry_count,
        legacy_jobs.next_retry_at,
        legacy_jobs.last_error,
        legacy_jobs.error_category,
        legacy_jobs.error_permanent,
        legacy_jobs.error_code,
        legacy_jobs.provider_response_code,
        legacy_jobs.provider_message_id,
        legacy_jobs.created_at,
        legacy_jobs.updated_at,
        legacy_jobs.accepted_at,
        legacy_jobs.processing_started_at,
        legacy_jobs.sent_at,
        legacy_jobs.deleted_at
      FROM mail_jobs legacy_jobs
      LEFT JOIN application_tokens app_tokens ON app_tokens.id = legacy_jobs.token_id
      LEFT JOIN application_admin_tokens admin_tokens ON admin_tokens.id = legacy_jobs.token_id
      LEFT JOIN applications apps_by_config ON apps_by_config.id = (
        SELECT application_id FROM smtp_configs WHERE smtp_configs.id = legacy_jobs.config_id
      );

      DROP TABLE mail_jobs;
      ALTER TABLE mail_jobs_v3 RENAME TO mail_jobs;

      DROP INDEX IF EXISTS mail_jobs_config_idempotency_key;
      CREATE UNIQUE INDEX IF NOT EXISTS mail_jobs_application_idempotency_key
      ON mail_jobs(application_id, idempotency_key)
      WHERE idempotency_key IS NOT NULL;

      DROP TABLE access_tokens;
      DROP TABLE principals;

      COMMIT;
      PRAGMA foreign_keys = ON;
    `,
  );

  setUserVersion(databaseInstance, 3);
}

/**
 * Applies connection-level PRAGMAs that harden concurrency and crash behavior.
 *
 * - `journal_mode = WAL` enables the write-ahead log for better concurrency and
 *   more robust crash recovery. It returns the resulting mode as a value.
 * - `busy_timeout = 5000` makes a busy connection wait up to 5 seconds for a lock
 *   instead of failing immediately with `SQLITE_BUSY`.
 * - `synchronous = NORMAL` is the recommended durability level when using WAL.
 *
 * @param databaseInstance - The freshly opened SQLite connection to configure.
 */
function configureConnection(databaseInstance: DatabaseSync): void {
  databaseInstance.pragma("journal_mode = WAL");
  databaseInstance.pragma("busy_timeout = 5000");
  databaseInstance.pragma("synchronous = NORMAL");
}

function migrateDashboardSetupSchema(databaseInstance: DatabaseSync): void {
  databaseInstance
    .transaction(() => {
      if (!hasColumn(databaseInstance, "application_admins", "dashboard_managed")) {
        execute(
          databaseInstance,
          "ALTER TABLE application_admins ADD COLUMN dashboard_managed INTEGER NOT NULL DEFAULT 0 CHECK (dashboard_managed IN (0, 1))",
        );
      }
      if (!hasColumn(databaseInstance, "applications", "external_reference")) {
        execute(databaseInstance, "ALTER TABLE applications ADD COLUMN external_reference TEXT");
      }
      if (!hasColumn(databaseInstance, "applications", "dashboard_smtp_required")) {
        execute(
          databaseInstance,
          "ALTER TABLE applications ADD COLUMN dashboard_smtp_required INTEGER NOT NULL DEFAULT 0",
        );
      }
      if (!hasColumn(databaseInstance, "smtp_configs", "dashboard_revision")) {
        execute(
          databaseInstance,
          "ALTER TABLE smtp_configs ADD COLUMN dashboard_revision INTEGER NOT NULL DEFAULT 0",
        );
      }
      if (!hasColumn(databaseInstance, "smtp_configs", "dkim_selector")) {
        execute(databaseInstance, "ALTER TABLE smtp_configs ADD COLUMN dkim_selector TEXT");
      }

      execute(
        databaseInstance,
        `
        CREATE TABLE IF NOT EXISTS dashboard_setup_drafts (
          id TEXT PRIMARY KEY NOT NULL,
          subject TEXT NOT NULL,
          application_admin_id TEXT REFERENCES application_admins(id),
          application_id TEXT UNIQUE REFERENCES applications(id) ON DELETE CASCADE,
          revision INTEGER NOT NULL DEFAULT 0,
          smtp_input_json TEXT,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS dashboard_setup_drafts_subject_updated_at
          ON dashboard_setup_drafts(subject, updated_at) WHERE application_id IS NULL;

        CREATE TABLE IF NOT EXISTS dashboard_test_success (
          application_id TEXT PRIMARY KEY NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
          config_id TEXT NOT NULL,
          config_revision INTEGER NOT NULL
        );

        CREATE TRIGGER IF NOT EXISTS smtp_configs_dashboard_revision
        AFTER UPDATE ON smtp_configs
        WHEN OLD.host IS NOT NEW.host OR OLD.port IS NOT NEW.port
          OR OLD.username IS NOT NEW.username
          OR OLD.password_encrypted IS NOT NEW.password_encrypted
          OR OLD.secure IS NOT NEW.secure OR OLD.require_tls IS NOT NEW.require_tls
          OR OLD.min_tls_version IS NOT NEW.min_tls_version
          OR OLD.default_from_address IS NOT NEW.default_from_address
          OR OLD.connection_timeout_ms IS NOT NEW.connection_timeout_ms
          OR OLD.greeting_timeout_ms IS NOT NEW.greeting_timeout_ms
          OR OLD.socket_timeout_ms IS NOT NEW.socket_timeout_ms
          OR OLD.send_rate_limit_per_minute IS NOT NEW.send_rate_limit_per_minute
          OR OLD.disabled_at IS NOT NEW.disabled_at
        BEGIN
          UPDATE smtp_configs SET dashboard_revision = OLD.dashboard_revision + 1
          WHERE id = NEW.id;
        END;
      `,
      );
    })
    .immediate();
}

// Order matters: every migration builds on the schema left by the previous one.
const migrations = [
  migrateLegacySchema,
  initializeSchema,
  migrateRetentionPolicySchema,
  migrateDefaultFromAddressSchema,
  migrateClientCredentialsSchema,
  migrateLockedAtSchema,
  migrateApiRequestFailuresSchema,
  migrateMailJobsIndexesSchema,
  migrateSmtpConfigSendRateLimitSchema,
  migrateSmtpConfigsPrimaryKeySchema,
  migrateLegacyTokenScopesSchema,
  migrateLegacyTlsVersionSchema,
  migrateHandoffMarkerSchema,
  migrateStructuredRecipientsSchema,
  migrateScheduledAtSchema,
  migrateSmtpBounceSchema,
  migrateRecipientSuppressions,
  migrateDeletedJobContent,
  migrateDashboardSetupSchema,
  migrateDashboardDelivery,
];

function migrateDatabase(databaseInstance: DatabaseSync): void {
  for (const migrate of migrations) {
    migrate(databaseInstance);
  }
}

export function getDatabase(): DatabaseSync {
  if (database) {
    return database;
  }

  database = new BetterSqlite3(getMailerDatabasePath());
  configureConnection(database);
  migrateDatabase(database);

  return database;
}

export function closeDatabase(): void {
  if (!database) {
    return;
  }

  database.close();
  database = undefined;
}

export function resetDatabase(): void {
  closeDatabase();
}
