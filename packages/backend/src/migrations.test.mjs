import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import BetterSqlite3 from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getDashboardSenderDnsSettings } from "./dashboard-sender-dns.ts";
import { getDatabase, resetDatabase } from "./db.ts";
import {
  applyJobRetention,
  createApplication,
  createApplicationAdmin,
  createApplicationToken,
  enqueueMail,
  getJob,
  getJobDeliveryStatus,
  getJobRecipientOutcomes,
  processJob,
  resetSmtpTestDependencies,
  retryJob,
  setSmtpTestDependencies,
  upsertSmtpConfig,
} from "./service.ts";

// These tests exercise the schema and data migrations run by getDatabase() against
// fixture databases that are written to disk in an old schema shape before the
// migrations run. This covers the legacy table-rewrite branch (DROP TABLE with
// foreign_keys = OFF) as well as the incremental ALTER/UPDATE migrations, none of
// which are reachable when a test starts from a fresh, already-current database.

let tempDir = "";
let databasePath = "";

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "relanto-db-migration-test-"));
  databasePath = join(tempDir, "mailer.sqlite");
  process.env.MAILER_DB_PATH = databasePath;
  process.env.MAILER_SECRET_KEY = "test-mailer-secret-with-at-least-32-chars";
  resetDatabase();
});

afterEach(() => {
  resetSmtpTestDependencies();
  resetDatabase();
  delete process.env.MAILER_DB_PATH;
  delete process.env.MAILER_SECRET_KEY;
  rmSync(tempDir, { force: true, recursive: true });
});

function tableExists(database, tableName) {
  const row = database
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName);

  return row?.name === tableName;
}

function columnNames(database, tableName) {
  const rows = database.prepare(`PRAGMA table_info(${tableName})`).all();

  return rows.map((row) => row.name);
}

function primaryKeyColumns(database, tableName) {
  const rows = database.prepare(`PRAGMA table_info(${tableName})`).all();

  return rows.filter((row) => row.pk > 0).map((row) => row.name);
}

function userVersion(database) {
  return database.prepare("PRAGMA user_version").get().user_version;
}

const DUE_LOOKUP_COLUMNS = [
  "status",
  "created_at",
  "scheduled_at",
  "next_retry_at",
  "id",
  "deleted_at",
];

function dueLookupColumns(database) {
  return database
    .prepare("PRAGMA index_info('mail_jobs_due_lookup')")
    .all()
    .map((row) => row.name);
}

// Builds a legacy (user_version = 2) database on disk: principals/access_tokens plus
// smtp_configs without application_id and mail_jobs without application_id. This is the
// exact shape that migrateLegacySchema() must rewrite with DROP TABLE while foreign
// keys are disabled.
function createLegacyDatabase(filePath) {
  const legacy = new BetterSqlite3(filePath);

  legacy.exec(`
    CREATE TABLE principals (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      label TEXT NOT NULL,
      oidc_subject TEXT UNIQUE,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE smtp_configs (
      id TEXT PRIMARY KEY,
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

    CREATE TABLE access_tokens (
      id TEXT PRIMARY KEY,
      config_id TEXT NOT NULL REFERENCES smtp_configs(id) ON DELETE CASCADE,
      principal_id TEXT NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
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

    CREATE TABLE mail_jobs (
      id TEXT PRIMARY KEY,
      config_id TEXT NOT NULL REFERENCES smtp_configs(id) ON DELETE RESTRICT,
      token_id TEXT REFERENCES access_tokens(id) ON DELETE SET NULL,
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

    CREATE UNIQUE INDEX mail_jobs_config_idempotency_key
    ON mail_jobs(config_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;

    CREATE TABLE job_events (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL REFERENCES mail_jobs(id) ON DELETE CASCADE,
      status TEXT NOT NULL,
      details_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE audit_logs (
      id TEXT PRIMARY KEY,
      actor_type TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      action TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      details_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);

  legacy
    .prepare(
      `INSERT INTO principals (id, type, label, oidc_subject, created_at, updated_at)
       VALUES (@id, @type, @label, @oidc_subject, @created_at, @updated_at)`,
    )
    .run({
      id: "admin-1",
      type: "applicationAdmin",
      label: "Admin One",
      oidc_subject: null,
      created_at: "2024-01-01T00:00:00.000Z",
      updated_at: "2024-01-01T00:00:00.000Z",
    });
  legacy
    .prepare(
      `INSERT INTO principals (id, type, label, oidc_subject, created_at, updated_at)
       VALUES (@id, @type, @label, @oidc_subject, @created_at, @updated_at)`,
    )
    .run({
      id: "app-1",
      type: "application",
      label: "App One",
      oidc_subject: null,
      created_at: "2024-01-02T00:00:00.000Z",
      updated_at: "2024-01-02T00:00:00.000Z",
    });

  legacy
    .prepare(
      `INSERT INTO smtp_configs (
         id, name, host, port, username, password_encrypted, secure, require_tls,
         min_tls_version, connection_timeout_ms, greeting_timeout_ms, socket_timeout_ms,
         disabled_at, created_at, updated_at
       ) VALUES (
         'config-1', 'Primary', 'smtp.example.com', 587, 'smtp-user@example.com',
         'enc-secret', 0, 1, 'TLSv1', 10000, 10000, 20000, NULL,
         '2024-01-03T00:00:00.000Z', '2024-01-03T00:00:00.000Z'
       )`,
    )
    .run();

  const insertToken = legacy.prepare(
    `INSERT INTO access_tokens (
       id, config_id, principal_id, label, hashed_token, token_preview, scopes_json,
       retain_sent_jobs_days, retain_failed_jobs_days, retain_attachments_days,
       retain_error_details_days, last_used_at, revoked_at, created_at, updated_at
     ) VALUES (
       @id, 'config-1', @principal_id, @label, @hashed_token, @token_preview, @scopes_json,
       @sent, @failed, @attachments, @error_details, NULL, NULL,
       @created_at, @created_at
     )`,
  );
  insertToken.run({
    id: "token-app-1",
    principal_id: "app-1",
    label: "App Token",
    hashed_token: "hash-app",
    token_preview: "prev-app",
    scopes_json: '["mail:send"]',
    sent: 10,
    failed: 11,
    attachments: 12,
    error_details: 13,
    created_at: "2024-01-04T00:00:00.000Z",
  });
  insertToken.run({
    id: "token-admin-1",
    principal_id: "admin-1",
    label: "Admin Token",
    hashed_token: "hash-admin",
    token_preview: "prev-admin",
    scopes_json: '["admin"]',
    sent: 20,
    failed: 21,
    attachments: 22,
    error_details: 23,
    created_at: "2024-01-05T00:00:00.000Z",
  });

  const insertJob = legacy.prepare(
    `INSERT INTO mail_jobs (
       id, config_id, token_id, idempotency_key, message_id, from_address, to_address,
       subject, html, text_body, headers_json, attachments_json, status, delivery_mode,
       retry_count, next_retry_at, last_error, error_category, error_permanent, error_code,
       provider_response_code, provider_message_id, created_at, updated_at, accepted_at,
       processing_started_at, sent_at, deleted_at
     ) VALUES (
       @id, 'config-1', @token_id, @idempotency_key, @message_id, 'from@example.com',
       'to@example.com', @subject, '<p>body</p>', 'body', '{}', '[]', @status, 'queue',
       0, NULL, NULL, NULL, NULL, NULL, NULL, NULL, @created_at, @created_at, NULL, NULL,
       @sent_at, NULL
     )`,
  );
  insertJob.run({
    id: "job-app",
    token_id: "token-app-1",
    idempotency_key: "idem-app",
    message_id: "msg-app",
    subject: "Application job",
    status: "sent",
    created_at: "2024-01-06T00:00:00.000Z",
    sent_at: "2024-01-06T01:00:00.000Z",
  });
  insertJob.run({
    id: "job-admin",
    token_id: "token-admin-1",
    idempotency_key: "idem-admin",
    message_id: "msg-admin",
    subject: "Admin job",
    status: "queued",
    created_at: "2024-01-07T00:00:00.000Z",
    sent_at: null,
  });
  insertJob.run({
    id: "job-none",
    token_id: null,
    idempotency_key: null,
    message_id: "msg-none",
    subject: "Tokenless job",
    status: "queued",
    created_at: "2024-01-08T00:00:00.000Z",
    sent_at: null,
  });

  legacy.exec("PRAGMA user_version = 2");
  legacy.close();
}

// Builds an intermediate (user_version = 3) database that already has the split
// application/admin ownership tables but predates the incremental ALTER/UPDATE
// migrations: mail_jobs lacks the retention columns, smtp_configs lacks
// default_from_address, and the token tables lack client_id.
function createPreAlterDatabase(filePath) {
  const database = new BetterSqlite3(filePath);

  database.exec(`
    CREATE TABLE application_admins (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE applications (
      id TEXT PRIMARY KEY,
      application_admin_id TEXT REFERENCES application_admins(id) ON DELETE SET NULL,
      label TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE smtp_configs (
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

    CREATE TABLE application_admin_tokens (
      id TEXT PRIMARY KEY,
      application_admin_id TEXT NOT NULL REFERENCES application_admins(id) ON DELETE CASCADE,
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

    CREATE TABLE application_tokens (
      id TEXT PRIMARY KEY,
      application_id TEXT NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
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

    CREATE TABLE mail_jobs (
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

    CREATE TABLE job_events (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL REFERENCES mail_jobs(id) ON DELETE CASCADE,
      status TEXT NOT NULL,
      details_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE audit_logs (
      id TEXT PRIMARY KEY,
      actor_type TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      action TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      details_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);

  database
    .prepare(
      `INSERT INTO application_admins (id, label, created_at, updated_at)
       VALUES ('admin-2', 'Admin Two', '2024-02-01T00:00:00.000Z', '2024-02-01T00:00:00.000Z')`,
    )
    .run();
  database
    .prepare(
      `INSERT INTO applications (id, application_admin_id, label, created_at, updated_at)
       VALUES ('app-2', 'admin-2', 'App Two', '2024-02-02T00:00:00.000Z', '2024-02-02T00:00:00.000Z')`,
    )
    .run();
  database
    .prepare(
      `INSERT INTO smtp_configs (
         id, application_id, name, host, port, username, password_encrypted, secure,
         require_tls, min_tls_version, connection_timeout_ms, greeting_timeout_ms,
         socket_timeout_ms, disabled_at, created_at, updated_at
       ) VALUES (
         'config-2', 'app-2', 'Primary', 'smtp.example.com', 587, 'cfg2@example.com',
         'enc-secret', 0, 1, 'TLSv1.1', 10000, 10000, 20000, NULL,
         '2024-02-03T00:00:00.000Z', '2024-02-03T00:00:00.000Z'
       )`,
    )
    .run();
  database
    .prepare(
      `INSERT INTO application_tokens (
         id, application_id, label, hashed_token, token_preview, scopes_json,
         retain_sent_jobs_days, retain_failed_jobs_days, retain_attachments_days,
         retain_error_details_days, last_used_at, revoked_at, created_at, updated_at
       ) VALUES (
         'token-app-2', 'app-2', 'App Token', 'hash-app-2', 'prev-app-2', '["mail:send"]',
         5, 6, 7, 8, NULL, NULL, '2024-02-04T00:00:00.000Z', '2024-02-04T00:00:00.000Z'
       )`,
    )
    .run();
  database
    .prepare(
      `INSERT INTO application_admin_tokens (
         id, application_admin_id, label, hashed_token, token_preview, scopes_json,
         retain_sent_jobs_days, retain_failed_jobs_days, retain_attachments_days,
         retain_error_details_days, last_used_at, revoked_at, created_at, updated_at
       ) VALUES (
         'token-admin-2', 'admin-2', 'Admin Token', 'hash-admin-2', 'prev-admin-2', '["admin"]',
         15, 16, 17, 18, NULL, NULL, '2024-02-05T00:00:00.000Z', '2024-02-05T00:00:00.000Z'
       )`,
    )
    .run();
  database
    .prepare(
      `INSERT INTO mail_jobs (
         id, application_id, config_id, token_id, token_kind, idempotency_key, message_id,
         from_address, to_address, subject, html, text_body, headers_json, attachments_json,
         status, delivery_mode, retry_count, next_retry_at, last_error, error_category,
         error_permanent, error_code, provider_response_code, provider_message_id,
         created_at, updated_at, accepted_at, processing_started_at, sent_at, deleted_at
       ) VALUES (
         'job-2', 'app-2', 'config-2', 'token-app-2', 'application', 'idem-2', 'msg-2',
         'from@example.com', 'to@example.com', 'Subject', '<p>body</p>', 'body', '{}', '[]',
         'sent', 'queue', 0, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
         '2024-02-06T00:00:00.000Z', '2024-02-06T00:00:00.000Z', NULL, NULL,
         '2024-02-06T01:00:00.000Z', NULL
       )`,
    )
    .run();

  database.exec("PRAGMA user_version = 3");
  database.close();
}

// Builds a database that already reports the latest pre-v10 migration version but
// has a broken smtp_configs table: mail_jobs references smtp_configs(id), while
// smtp_configs.id is not actually a primary or unique key. SQLite accepts that
// schema but later DML against mail_jobs fails with "foreign key mismatch".
function createBrokenSmtpConfigPrimaryKeyDatabase(filePath) {
  const database = new BetterSqlite3(filePath);

  database.exec(`
    CREATE TABLE application_admins (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE applications (
      id TEXT PRIMARY KEY,
      application_admin_id TEXT REFERENCES application_admins(id) ON DELETE SET NULL,
      label TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE smtp_configs (
      id TEXT NOT NULL,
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
      send_rate_limit_per_minute INTEGER NOT NULL DEFAULT 60,
      disabled_at TEXT,
      locked_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE mail_jobs (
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
      provider_response_code INTEGER,
      provider_message_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      accepted_at TEXT,
      processing_started_at TEXT,
      sent_at TEXT,
      deleted_at TEXT
    );

    INSERT INTO application_admins (id, label, created_at, updated_at)
    VALUES ('admin-broken', 'Admin Broken', '2024-03-01T00:00:00.000Z', '2024-03-01T00:00:00.000Z');

    INSERT INTO applications (id, application_admin_id, label, created_at, updated_at)
    VALUES ('app-broken', 'admin-broken', 'App Broken', '2024-03-02T00:00:00.000Z', '2024-03-02T00:00:00.000Z');

    INSERT INTO smtp_configs (
      id, application_id, name, host, port, username, default_from_address,
      password_encrypted, secure, require_tls, min_tls_version, connection_timeout_ms,
      greeting_timeout_ms, socket_timeout_ms, send_rate_limit_per_minute, disabled_at,
      locked_at, created_at, updated_at
    ) VALUES (
      'config-broken', 'app-broken', 'Primary', 'smtp.example.com', 587,
      'smtp@example.com', 'smtp@example.com', 'enc-secret', 0, 1, 'TLSv1.2',
      10000, 10000, 20000, 60, NULL, NULL,
      '2024-03-03T00:00:00.000Z', '2024-03-03T00:00:00.000Z'
    );

    PRAGMA user_version = 9;
  `);

  database.close();
}

describe("legacy schema migration (table rewrite)", () => {
  it("rewrites the legacy principals/access_tokens schema and reaches the current version", () => {
    createLegacyDatabase(databasePath);

    const database = getDatabase();

    expect(userVersion(database)).toBe(18);
    expect(dueLookupColumns(database)).toEqual(DUE_LOOKUP_COLUMNS);

    // The table-rewrite branch drops the legacy tables entirely.
    expect(tableExists(database, "principals")).toBe(false);
    expect(tableExists(database, "access_tokens")).toBe(false);

    // The current ownership tables exist after the rewrite.
    for (const tableName of [
      "application_admins",
      "applications",
      "application_tokens",
      "application_admin_tokens",
      "smtp_configs",
      "mail_jobs",
      "api_request_failures",
    ]) {
      expect(tableExists(database, tableName)).toBe(true);
    }
  });

  it("migrates principals into application_admins and applications", () => {
    createLegacyDatabase(databasePath);

    const database = getDatabase();

    const admins = database.prepare("SELECT id, label FROM application_admins").all();
    expect(admins).toEqual([{ id: "admin-1", label: "Admin One" }]);

    const application = database
      .prepare("SELECT id, application_admin_id, label FROM applications")
      .get();
    expect(application).toEqual({
      id: "app-1",
      application_admin_id: "admin-1",
      label: "App One",
    });
  });

  it("migrates access_tokens into application and admin token tables with client_id backfill", () => {
    createLegacyDatabase(databasePath);

    const database = getDatabase();

    const applicationToken = database
      .prepare(
        "SELECT id, application_id, client_id, hashed_token, scopes_json FROM application_tokens",
      )
      .get();
    expect(applicationToken).toEqual({
      id: "token-app-1",
      application_id: "app-1",
      client_id: "token-app-1",
      hashed_token: "hash-app",
      scopes_json: '["send"]',
    });

    const adminToken = database
      .prepare(
        "SELECT id, application_admin_id, client_id, hashed_token, scopes_json FROM application_admin_tokens",
      )
      .get();
    expect(adminToken).toEqual({
      id: "token-admin-1",
      application_admin_id: "admin-1",
      client_id: "token-admin-1",
      hashed_token: "hash-admin",
      scopes_json: '["manageApplications","manageTokens","readStatus","validate"]',
    });
  });

  it("backfills smtp_configs.application_id and default_from_address from the legacy config", () => {
    createLegacyDatabase(databasePath);

    const database = getDatabase();

    expect(columnNames(database, "smtp_configs")).toContain("application_id");
    expect(columnNames(database, "smtp_configs")).toContain("default_from_address");
    expect(columnNames(database, "smtp_configs")).toContain("locked_at");

    const config = database
      .prepare(
        "SELECT id, application_id, username, default_from_address, min_tls_version FROM smtp_configs",
      )
      .get();
    expect(config).toEqual({
      id: "config-1",
      application_id: "app-1",
      username: "smtp-user@example.com",
      default_from_address: "smtp-user@example.com",
      min_tls_version: "TLSv1.2",
    });
  });

  it("backfills mail_jobs application_id, token_kind and retention from the owning token", () => {
    createLegacyDatabase(databasePath);

    const database = getDatabase();

    const rows = database
      .prepare(
        `SELECT id, application_id, token_id, token_kind,
                retain_sent_jobs_days, retain_failed_jobs_days,
                retain_attachments_days, retain_error_details_days
         FROM mail_jobs ORDER BY id`,
      )
      .all();

    expect(rows).toEqual([
      {
        id: "job-admin",
        application_id: "app-1",
        token_id: "token-admin-1",
        token_kind: "applicationAdmin",
        retain_sent_jobs_days: 20,
        retain_failed_jobs_days: 21,
        retain_attachments_days: 22,
        retain_error_details_days: 23,
      },
      {
        id: "job-app",
        application_id: "app-1",
        token_id: "token-app-1",
        token_kind: "application",
        retain_sent_jobs_days: 10,
        retain_failed_jobs_days: 11,
        retain_attachments_days: 12,
        retain_error_details_days: 13,
      },
      {
        id: "job-none",
        application_id: "app-1",
        token_id: null,
        token_kind: null,
        retain_sent_jobs_days: 30,
        retain_failed_jobs_days: 30,
        retain_attachments_days: 30,
        retain_error_details_days: 30,
      },
    ]);
  });
});

describe("incremental ALTER/UPDATE migrations", () => {
  it("adds and backfills retention, default_from_address and client_id columns", () => {
    createPreAlterDatabase(databasePath);

    const database = getDatabase();

    expect(userVersion(database)).toBe(18);
    expect(dueLookupColumns(database)).toEqual(DUE_LOOKUP_COLUMNS);

    // Retention columns added to mail_jobs and backfilled from the owning token.
    const job = database
      .prepare(
        `SELECT retain_sent_jobs_days, retain_failed_jobs_days,
                retain_attachments_days, retain_error_details_days
         FROM mail_jobs WHERE id = 'job-2'`,
      )
      .get();
    expect(job).toEqual({
      retain_sent_jobs_days: 5,
      retain_failed_jobs_days: 6,
      retain_attachments_days: 7,
      retain_error_details_days: 8,
    });

    // default_from_address added and backfilled from username.
    const config = database
      .prepare(
        "SELECT default_from_address, min_tls_version, send_rate_limit_per_minute FROM smtp_configs WHERE id = 'config-2'",
      )
      .get();
    expect(config).toEqual({
      default_from_address: "cfg2@example.com",
      min_tls_version: "TLSv1.2",
      send_rate_limit_per_minute: 60,
    });

    // client_id added and backfilled with the token id.
    const applicationToken = database
      .prepare("SELECT client_id, scopes_json FROM application_tokens WHERE id = 'token-app-2'")
      .get();
    expect(applicationToken).toEqual({ client_id: "token-app-2", scopes_json: '["send"]' });

    const adminToken = database
      .prepare(
        "SELECT client_id, scopes_json FROM application_admin_tokens WHERE id = 'token-admin-2'",
      )
      .get();
    expect(adminToken).toEqual({
      client_id: "token-admin-2",
      scopes_json: '["manageApplications","manageTokens","readStatus","validate"]',
    });

    // locked_at column added by migrateLockedAtSchema.
    expect(columnNames(database, "smtp_configs")).toContain("locked_at");
    expect(columnNames(database, "smtp_configs")).toContain("send_rate_limit_per_minute");
  });

  it("creates unique client_id indexes on the token tables", () => {
    createPreAlterDatabase(databasePath);

    const database = getDatabase();

    const indexes = database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
      .all()
      .map((row) => row.name);

    expect(indexes).toContain("application_tokens_client_id");
    expect(indexes).toContain("application_admin_tokens_client_id");
  });
});

describe("no-op migration path", () => {
  it("leaves an already-current database at the current version without legacy tables", () => {
    // First open creates a fresh, fully-migrated database on disk.
    getDatabase();
    resetDatabase();

    // Second open must take the no-op path for every migration.
    const database = getDatabase();

    expect(userVersion(database)).toBe(18);
    expect(dueLookupColumns(database)).toEqual(DUE_LOOKUP_COLUMNS);
    expect(tableExists(database, "principals")).toBe(false);
    expect(tableExists(database, "access_tokens")).toBe(false);
    expect(tableExists(database, "applications")).toBe(true);
  });
});

describe("smtp config primary-key repair migration", () => {
  it("rebuilds smtp_configs when id is not a primary key", () => {
    createBrokenSmtpConfigPrimaryKeyDatabase(databasePath);

    const database = getDatabase();

    expect(userVersion(database)).toBe(18);
    expect(dueLookupColumns(database)).toEqual(DUE_LOOKUP_COLUMNS);
    expect(primaryKeyColumns(database, "smtp_configs")).toContain("id");
    expect(
      database
        .prepare("SELECT id, application_id FROM smtp_configs WHERE id = ?")
        .get("config-broken"),
    ).toEqual({
      id: "config-broken",
      application_id: "app-broken",
    });

    expect(() => {
      database
        .prepare(
          `INSERT INTO mail_jobs (
            id, application_id, config_id, token_id, token_kind, idempotency_key,
            message_id, from_address, to_address, subject, html, text_body, headers_json,
            attachments_json, retain_sent_jobs_days, retain_failed_jobs_days,
            retain_attachments_days, retain_error_details_days, status, delivery_mode,
            retry_count, next_retry_at, last_error, error_category, error_permanent,
            error_code, provider_response_code, provider_message_id, created_at, updated_at,
            accepted_at, processing_started_at, sent_at, deleted_at
          ) VALUES (
            'job-broken', 'app-broken', 'config-broken', NULL, NULL, NULL,
            'msg-broken', 'from@example.com', 'to@example.com', 'Subject', '<p>body</p>',
            'body', '{}', '[]', 30, 30, 30, 30, 'sent', 'queue', 0, NULL, NULL, NULL,
            NULL, NULL, NULL, NULL, '2024-03-04T00:00:00.000Z',
            '2024-03-04T00:00:00.000Z', NULL, NULL, '2024-03-04T01:00:00.000Z', NULL
          )`,
        )
        .run();
      database.prepare("DELETE FROM mail_jobs WHERE id = ?").run("job-broken");
    }).not.toThrow();
  });
});

describe("handoff marker migration (v12 to v13)", () => {
  it("adds handoff_started_at and backfills processing rows", () => {
    // Build a fully migrated database, then rewind it to the v12 shape.
    getDatabase();
    resetDatabase();

    const legacy = new BetterSqlite3(databasePath);
    legacy.pragma("foreign_keys = OFF");

    if (columnNames(legacy, "mail_jobs").includes("handoff_started_at")) {
      legacy.exec("ALTER TABLE mail_jobs DROP COLUMN handoff_started_at");
    }

    const insertJob = legacy.prepare(
      `INSERT INTO mail_jobs (
         id, application_id, config_id, message_id, from_address, to_address, subject, html,
         text_body, headers_json, attachments_json, status, delivery_mode, retry_count,
         created_at, updated_at, processing_started_at
       ) VALUES (?, 'app-x', 'config-x', 'm', 'a@example.com', 'b@example.com', 's', 'h',
         't', '{}', '[]', ?, 'queued', 0, '2024-04-01T00:00:00.000Z', ?, ?)`,
    );
    insertJob.run(
      "job-processing",
      "processing",
      "2024-04-02T00:00:00.000Z",
      "2024-04-01T12:00:00.000Z",
    );
    insertJob.run("job-processing-no-start", "processing", "2024-04-03T00:00:00.000Z", null);
    insertJob.run("job-queued", "queued", "2024-04-04T00:00:00.000Z", null);
    legacy.pragma("user_version = 12");
    legacy.close();

    const database = getDatabase();

    expect(userVersion(database)).toBe(18);
    expect(dueLookupColumns(database)).toEqual(DUE_LOOKUP_COLUMNS);
    expect(columnNames(database, "mail_jobs")).toContain("handoff_started_at");

    const marker = (id) =>
      database.prepare("SELECT handoff_started_at AS marker FROM mail_jobs WHERE id = ?").get(id)
        .marker;

    expect(marker("job-processing")).toBe("2024-04-01T12:00:00.000Z");
    expect(marker("job-processing-no-start")).toBe("2024-04-03T00:00:00.000Z");
    expect(marker("job-queued")).toBeNull();
  });
});

describe("DKIM selector column migration", () => {
  function selectorColumn(database) {
    return database
      .prepare("PRAGMA table_info(smtp_configs)")
      .all()
      .find((column) => column.name === "dkim_selector");
  }

  it("creates a nullable text selector column on a fresh database", () => {
    const database = getDatabase();

    expect(selectorColumn(database)).toMatchObject({ notnull: 0, type: "TEXT" });
  });

  it("adds the column to an upgraded database and leaves existing configs unset", () => {
    createPreAlterDatabase(databasePath);
    const beforeUpgrade = new BetterSqlite3(databasePath);
    try {
      expect(selectorColumn(beforeUpgrade)).toBeUndefined();
    } finally {
      beforeUpgrade.close();
    }
    resetDatabase();

    const database = getDatabase();

    expect(selectorColumn(database)).toMatchObject({ notnull: 0, type: "TEXT" });
    expect(
      database.prepare("SELECT dkim_selector FROM smtp_configs WHERE id = 'config-2'").get(),
    ).toEqual({ dkim_selector: null });
    expect(getDashboardSenderDnsSettings("app-2")).toMatchObject({
      configId: "config-2",
      selector: null,
    });
  });

  it("is idempotent, keeps a saved selector across reopen and restores a missing column", () => {
    createPreAlterDatabase(databasePath);
    resetDatabase();
    getDatabase()
      .prepare("UPDATE smtp_configs SET dkim_selector = 'sel1' WHERE id = 'config-2'")
      .run();
    resetDatabase();

    expect(
      getDatabase().prepare("SELECT dkim_selector FROM smtp_configs WHERE id = 'config-2'").get(),
    ).toEqual({ dkim_selector: "sel1" });

    getDatabase().exec("ALTER TABLE smtp_configs DROP COLUMN dkim_selector");
    resetDatabase();

    const reopened = getDatabase();
    expect(selectorColumn(reopened)).toBeDefined();
    expect(
      reopened.prepare("SELECT dkim_selector FROM smtp_configs WHERE id = 'config-2'").get(),
    ).toEqual({ dkim_selector: null });
  });
});

describe("structured recipients migration (v13 to v14)", () => {
  const STRUCTURED_COLUMNS = [
    "addressing_json",
    "recipient_outcomes_json",
    "delivery_attempt_id",
    "delivery_attempt_recipients_json",
  ];

  // Creates a current database with one scalar job per status, then rewinds it to v13.
  function createVersion13Database() {
    const admin = createApplicationAdmin("system", "systemAdmin", { label: "Admin" });
    const application = createApplication("system", "systemAdmin", {
      applicationAdminId: admin.id,
      label: "App",
    });
    const config = upsertSmtpConfig("system", "systemAdmin", {
      applicationId: application.id,
      connectionTimeoutMs: 10_000,
      defaultFromAddress: "sender@example.com",
      greetingTimeoutMs: 10_000,
      host: "smtp.example.com",
      minTlsVersion: "TLSv1.2",
      name: "Primary SMTP",
      password: "secret",
      port: 587,
      requireTls: true,
      secure: false,
      socketTimeoutMs: 20_000,
      username: "mailer",
    });
    const created = createApplicationToken("system", "systemAdmin", {
      applicationId: application.id,
      label: "Send token",
      retainAttachmentsDays: 30,
      retainErrorDetailsDays: 30,
      retainFailedJobsDays: 30,
      retainSentJobsDays: 30,
      scopes: ["send"],
    });
    const token = {
      applicationId: application.id,
      configId: config.id,
      kind: "application",
      scopes: ["send"],
      tokenId: created.id,
    };

    const job = enqueueMail(
      token,
      {
        attachments: [],
        from: "sender@example.com",
        headers: { "X-Legacy": "1" },
        html: "<p>Hello</p>",
        messageId: "msg-v13",
        subject: "Old subject",
        text: "Hello",
        to: "old-recipient@example.com",
      },
      "queued",
    );

    resetDatabase();

    const legacy = new BetterSqlite3(databasePath);

    for (const column of STRUCTURED_COLUMNS) {
      legacy.exec(`ALTER TABLE mail_jobs DROP COLUMN ${column}`);
    }

    legacy.pragma("user_version = 13");
    const before = legacy.prepare("SELECT * FROM mail_jobs WHERE id = ?").get(job.id);
    legacy.close();

    return { before, job };
  }

  it("adds nullable columns, keeps existing jobs and reads them as scalar", () => {
    const { before, job } = createVersion13Database();

    expect(Object.keys(before)).not.toContain("addressing_json");

    const database = getDatabase();

    expect(userVersion(database)).toBe(18);
    expect(columnNames(database, "mail_jobs")).toStrictEqual(
      expect.arrayContaining(STRUCTURED_COLUMNS),
    );

    const after = database.prepare("SELECT * FROM mail_jobs WHERE id = ?").get(job.id);

    expect(after).toStrictEqual({
      ...before,
      addressing_json: null,
      delivery_attempt_id: null,
      delivery_attempt_recipients_json: null,
      recipient_outcomes_json: null,
    });
    expect(getJob(job.id)).toMatchObject({
      messageId: "msg-v13",
      status: "queued",
      subject: "Old subject",
      to: "old-recipient@example.com",
    });
    expect(getJobRecipientOutcomes(job.id)).toBeUndefined();
    expect(getJobDeliveryStatus(job.id)).not.toHaveProperty("recipientOutcomes");
  });

  it("sends an existing queued job through the scalar path", async () => {
    const { job } = createVersion13Database();
    const sendMail = vi.fn().mockResolvedValue({ messageId: "provider-v13" });
    const createMailerTransport = vi.fn(() => ({ close: vi.fn(), sendMail, verify: vi.fn() }));

    setSmtpTestDependencies({
      createMailerTransport,
      lookupSmtpHost: vi.fn().mockResolvedValue([{ address: "203.0.114.70", family: 4 }]),
    });

    const processed = await processJob(job.id);

    expect(processed.status).toBe("sent");
    expect(sendMail).toHaveBeenCalledTimes(1);
    expect(sendMail.mock.calls[0][0]).toMatchObject({ to: "old-recipient@example.com" });
    expect(sendMail.mock.calls[0][0]).not.toHaveProperty("envelope");
    expect(createMailerTransport.mock.calls[0][0]).not.toHaveProperty("transactionLog");
    expect(getJobRecipientOutcomes(job.id)).toBeUndefined();
    expect(getJobDeliveryStatus(job.id)).toMatchObject({ deliveryStatus: "delivered" });
  });

  it("retries an existing failed job manually without creating structured state", () => {
    const { job } = createVersion13Database();

    getDatabase().prepare("UPDATE mail_jobs SET status = 'failed' WHERE id = ?").run(job.id);

    expect(retryJob("system", "systemAdmin", job.id).status).toBe("queued");
    expect(
      getDatabase()
        .prepare("SELECT recipient_outcomes_json AS outcomes FROM mail_jobs WHERE id = ?")
        .get(job.id).outcomes,
    ).toBeNull();
  });

  it("is idempotent when the migrated database is opened again", () => {
    const { job } = createVersion13Database();

    getDatabase();
    resetDatabase();

    const reopened = getDatabase();

    expect(userVersion(reopened)).toBe(18);
    expect(
      columnNames(reopened, "mail_jobs").filter((name) => STRUCTURED_COLUMNS.includes(name)),
    ).toHaveLength(STRUCTURED_COLUMNS.length);
    expect(
      reopened.prepare("SELECT COUNT(*) AS count FROM mail_jobs WHERE id = ?").get(job.id).count,
    ).toBe(1);

    resetDatabase();

    expect(userVersion(getDatabase())).toBe(18);
  });

  it("keeps structured data when a v14 database is opened again", () => {
    createVersion13Database();
    getDatabase();
    resetDatabase();

    const database = getDatabase();
    const application = database.prepare("SELECT id FROM applications").get();
    const config = database.prepare("SELECT id FROM smtp_configs").get();
    const tokenId = database.prepare("SELECT id FROM application_tokens").get().id;
    const job = enqueueMail(
      {
        applicationId: application.id,
        configId: config.id,
        kind: "application",
        scopes: ["send"],
        tokenId,
      },
      {
        attachments: [],
        bcc: ["blind@example.com"],
        from: "sender@example.com",
        headers: {},
        html: "<p>Hi</p>",
        messageId: "msg-structured-v14",
        subject: "New",
        text: "Hi",
        to: ["a@example.com", "b@example.com"],
      },
      "queued",
    );

    resetDatabase();
    getDatabase();

    expect(getJobRecipientOutcomes(job.id)).toStrictEqual([
      { address: "a@example.com", role: "to", status: "pending" },
      { address: "b@example.com", role: "to", status: "pending" },
      { address: "blind@example.com", role: "bcc", status: "pending" },
    ]);
  });
});

describe("scheduled delivery migration (v14 to v15)", () => {
  it("adds a nullable scheduled_at column and leaves existing jobs unscheduled", () => {
    // Build a fully migrated database, then rewind it to the v14 shape.
    getDatabase();
    resetDatabase();

    const legacy = new BetterSqlite3(databasePath);
    legacy.pragma("foreign_keys = OFF");

    legacy.exec("DROP INDEX mail_jobs_due_lookup");

    if (columnNames(legacy, "mail_jobs").includes("scheduled_at")) {
      legacy.exec("ALTER TABLE mail_jobs DROP COLUMN scheduled_at");
    }

    const insertJob = legacy.prepare(
      `INSERT INTO mail_jobs (
         id, application_id, config_id, message_id, from_address, to_address, subject, html,
         text_body, headers_json, attachments_json, status, delivery_mode, retry_count,
         next_retry_at, created_at, updated_at
       ) VALUES (?, 'app-x', 'config-x', 'm', 'a@example.com', 'b@example.com', 's', 'h',
         't', '{}', '[]', ?, 'queued', 0, ?, '2024-04-01T00:00:00.000Z', '2024-04-01T00:00:00.000Z')`,
    );
    insertJob.run("job-queued", "queued", null);
    insertJob.run("job-retry", "retry_scheduled", "2024-04-01T00:00:05.000Z");
    insertJob.run("job-paused", "paused", null);
    legacy.pragma("user_version = 14");
    legacy.close();

    const database = getDatabase();

    expect(userVersion(database)).toBe(18);
    expect(dueLookupColumns(database)).toEqual(DUE_LOOKUP_COLUMNS);
    expect(columnNames(database, "mail_jobs")).toContain("scheduled_at");

    const scheduledColumn = database
      .prepare("PRAGMA table_info(mail_jobs)")
      .all()
      .find((column) => column.name === "scheduled_at");

    expect(scheduledColumn).toMatchObject({ notnull: 0, type: "TEXT" });

    const rows = database
      .prepare("SELECT id, status, scheduled_at, next_retry_at FROM mail_jobs ORDER BY id")
      .all();

    expect(rows).toEqual([
      { id: "job-paused", next_retry_at: null, scheduled_at: null, status: "paused" },
      {
        id: "job-queued",
        next_retry_at: null,
        scheduled_at: null,
        status: "queued",
      },
      {
        id: "job-retry",
        next_retry_at: "2024-04-01T00:00:05.000Z",
        scheduled_at: null,
        status: "retry_scheduled",
      },
    ]);
  });

  it("is idempotent when the column already exists at user_version 14", () => {
    getDatabase();
    resetDatabase();

    const legacy = new BetterSqlite3(databasePath);

    legacy.pragma("user_version = 14");
    legacy.close();

    const database = getDatabase();

    expect(userVersion(database)).toBe(18);
    expect(dueLookupColumns(database)).toEqual(DUE_LOOKUP_COLUMNS);
    expect(
      columnNames(database, "mail_jobs").filter((name) => name === "scheduled_at"),
    ).toHaveLength(1);
  });
});

describe("SMTP bounce migration (v15 to v16)", () => {
  it("adds the failure stage, handoffs and mailbox cursors without changing jobs", () => {
    getDatabase();
    resetDatabase();

    const legacy = new BetterSqlite3(databasePath);
    legacy.exec(`
      DROP TABLE smtp_handoffs;
      DROP TABLE smtp_bounce_cursors;
      ALTER TABLE mail_jobs DROP COLUMN error_stage;
    `);
    legacy.pragma("foreign_keys = OFF");
    legacy
      .prepare(
        `INSERT INTO mail_jobs (
           id, application_id, config_id, message_id, from_address, to_address, subject, html,
           text_body, headers_json, attachments_json, status, delivery_mode, retry_count,
           created_at, updated_at, scheduled_at
         ) VALUES ('job-sent', 'app-x', 'config-x', 'm', 'a@example.com', 'b@example.com', 's',
           'h', 't', '{}', '[]', 'sent', 'queued', 0, '2024-04-01', '2024-04-01',
           '2024-04-01T00:00:00.000Z')`,
      )
      .run();
    legacy.pragma("user_version = 15");
    legacy.close();

    const database = getDatabase();

    expect(userVersion(database)).toBe(18);
    expect(dueLookupColumns(database)).toEqual(DUE_LOOKUP_COLUMNS);
    expect(
      database.prepare("SELECT status, error_stage, scheduled_at FROM mail_jobs").all(),
    ).toEqual([{ error_stage: null, scheduled_at: "2024-04-01T00:00:00.000Z", status: "sent" }]);
    expect(database.prepare("SELECT * FROM smtp_handoffs").all()).toEqual([]);

    const insert = database.prepare(
      "INSERT INTO smtp_handoffs (job_id, envelope_id, reserved_at) VALUES ('job-sent', 'e1', 'now')",
    );
    insert.run();
    expect(() => insert.run()).toThrowError(/UNIQUE/u);
    database.prepare("DELETE FROM mail_jobs").run();
    expect(database.prepare("SELECT * FROM smtp_handoffs").all()).toEqual([]);
  });
});

describe("recipient suppression migration (v16 to v17)", () => {
  it("adds the list and its replay marker without backfilling existing reports", () => {
    getDatabase();
    resetDatabase();

    const legacy = new BetterSqlite3(databasePath);
    legacy.exec(`
      DROP TABLE recipient_suppressions;
      ALTER TABLE smtp_handoffs DROP COLUMN suppression_applied;
      PRAGMA user_version = 16;
    `);
    legacy.close();

    const database = getDatabase();
    expect(userVersion(database)).toBe(18);
    expect(columnNames(database, "smtp_handoffs")).toContain("suppression_applied");
    expect(database.prepare("SELECT * FROM recipient_suppressions").all()).toStrictEqual([]);
  });
});

describe("deleted job content migration (v17 to v18)", () => {
  const CREATED_AT = "2024-04-01T00:00:00.000Z";
  const CLEARED = {
    addressing_json: null,
    attachments_json: "[]",
    delivery_attempt_id: null,
    delivery_attempt_recipients_json: null,
    headers_json: "{}",
    html: "",
    recipient_outcomes_json: null,
    text_body: "",
  };

  // Creates a current database with filled content columns, then rewinds it to v17.
  function createVersion17Database() {
    getDatabase();
    resetDatabase();

    const legacy = new BetterSqlite3(databasePath);
    legacy.pragma("foreign_keys = OFF");

    const insertJob = legacy.prepare(
      `INSERT INTO mail_jobs (
         id, application_id, config_id, message_id, from_address, to_address, subject, html,
         text_body, headers_json, attachments_json, addressing_json, recipient_outcomes_json,
         delivery_attempt_id, delivery_attempt_recipients_json, status, delivery_mode,
         retry_count, created_at, updated_at, deleted_at
       ) VALUES (?, 'app-x', 'config-x', 'm', 'a@example.com', 'b@example.com', 's', 'h', 't',
         '{"X-A":"1"}', '[{"filename":"a.txt"}]', '{"to":[]}', '[]', 'attempt-1', '[]', ?,
         'queued', 0, '2024-04-01T00:00:00.000Z', '2024-04-01T00:00:00.000Z', ?)`,
    );
    insertJob.run("deleted-cancelled", "cancelled", CREATED_AT);
    insertJob.run("deleted-retry", "retry_scheduled", CREATED_AT);
    insertJob.run("deleted-sent", "sent", CREATED_AT);
    insertJob.run("live-failed", "failed", null);
    insertJob.run("live-queued", "queued", null);
    insertJob.run("live-sent", "sent", null);
    legacy.pragma("user_version = 17");

    const before = legacy.prepare("SELECT * FROM mail_jobs ORDER BY id").all();
    legacy.close();

    return before;
  }

  function allJobs(database) {
    return database.prepare("SELECT * FROM mail_jobs ORDER BY id").all();
  }

  it("clears the content of deleted jobs, leaves other jobs unchanged and runs once", () => {
    const before = createVersion17Database();

    const database = getDatabase();

    expect(userVersion(database)).toBe(18);

    const expected = before.map((row) => {
      if (row.deleted_at === null) {
        return row;
      }

      const status = row.status === "retry_scheduled" ? "cancelled" : row.status;

      return { ...row, ...CLEARED, status };
    });
    expect(allJobs(database)).toStrictEqual(expected);

    resetDatabase();
    const reopened = getDatabase();

    expect(userVersion(reopened)).toBe(18);
    expect(allJobs(reopened)).toStrictEqual(expected);
  });

  it("closes a deleted job in an open status so that a later sweep removes it", () => {
    createVersion17Database();

    const database = getDatabase();
    const findRetryJob = () =>
      database.prepare("SELECT status FROM mail_jobs WHERE id = 'deleted-retry'").get();

    expect(findRetryJob()).toStrictEqual({ status: "cancelled" });

    applyJobRetention("2024-06-01T00:00:00.000Z");

    expect(findRetryJob()).toBeUndefined();
  });
});
