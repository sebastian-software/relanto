import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getDashboardStats, listDashboardJobs } from "./dashboard-queries.ts";
import { getDatabase, resetDatabase } from "./db.ts";
import { createApplication, createApplicationAdmin, upsertSmtpConfig } from "./service.ts";

const through = "2026-12-07T12:00:00.000Z";
const cutoff = "2026-11-30T12:00:00.000Z";
const inside = "2026-12-01T12:00:00.000Z";
const actor = "local-admin";

function profile(group, label) {
  const application = createApplication(actor, "systemAdmin", {
    applicationAdminId: group.id,
    label,
  });
  const config = upsertSmtpConfig(actor, "systemAdmin", {
    applicationId: application.id,
    defaultFromAddress: "sender@example.com",
    host: "smtp.example.com",
    name: "SMTP",
    password: "example-secret",
    port: 587,
    username: "mailer",
  });
  return { application, config };
}

function insertJob({ application, config }, id, status, sentAt = null) {
  getDatabase()
    .prepare(`
    INSERT INTO mail_jobs (id, application_id, config_id, message_id, from_address, to_address,
      subject, html, text_body, headers_json, attachments_json, status, delivery_mode, retry_count,
      created_at, updated_at, sent_at)
    VALUES (?, ?, ?, ?, 'sender@example.com', 'recipient@example.com',
      ?, '', '', '{}', '[]', ?, 'queued', 0, ?, ?, ?)
  `)
    .run(id, application.id, config.id, id, id, status, inside, inside, sentAt);
}

describe("dashboard operation scopes", () => {
  let directory;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "relanto-ops-"));
    vi.stubEnv("MAILER_DB_PATH", join(directory, "mailer.sqlite"));
    vi.stubEnv("MAILER_SECRET_KEY", "test-mailer-secret-with-at-least-32-chars");
  });

  afterEach(() => {
    resetDatabase();
    vi.unstubAllEnvs();
    rmSync(directory, { force: true, recursive: true });
  });

  it("uses the metric's ledger window through every page, including purged jobs", () => {
    const group = createApplicationAdmin(actor, "systemAdmin", { label: "Portal" });
    insertJob(profile(group, "Website"), "job-01", "sent", inside);
    insertJob(profile(group, "Updates"), "dashboard-test", "sent", inside);
    const insertLedger = getDatabase().prepare("INSERT INTO dashboard_send_ledger VALUES (?, ?)");
    for (let index = 1; index <= 53; index += 1) {
      insertLedger.run(`job-${String(index).padStart(2, "0")}`, index === 53 ? through : inside);
    }
    insertLedger.run("at-cutoff", cutoff);
    insertLedger.run("after-window", "2026-12-07T12:00:00.001Z");

    const first = listDashboardJobs({ sentThrough: through });
    const second = listDashboardJobs({ before: first.nextBefore, sentThrough: through });
    const all = [...first.jobs, ...second.jobs];

    expect(first.jobs).toHaveLength(50);
    expect(second.nextBefore).toBeUndefined();
    expect(new Set(all.map(({ id }) => id)).size).toBe(getDashboardStats(new Date(through)).sent);
    expect(all.at(0)?.id).toBe("job-53");
    expect(all.at(0)?.detailsUnavailable).toBe(true);
    expect(all.at(-1)).toMatchObject({ id: "job-01", sentAt: inside, subject: "job-01" });
    expect(all.map(({ id }) => id)).not.toContain("dashboard-test");
  });

  it("uses the queue metric's statuses and narrows to every profile of an application", () => {
    const portal = createApplicationAdmin(actor, "systemAdmin", { label: "Portal" });
    const elsewhere = createApplicationAdmin(actor, "systemAdmin", { label: "Elsewhere" });
    const first = profile(portal, "Website");
    const second = profile(portal, "Updates");
    insertJob(first, "queued", "queued");
    insertJob(second, "scheduled", "retry_scheduled");
    insertJob(second, "processing", "processing");
    insertJob(second, "paused", "paused");
    insertJob(profile(elsewhere, "Reports"), "other", "queued");

    const queue = listDashboardJobs({ status: "queue" });
    expect(queue.jobs).toHaveLength(getDashboardStats(new Date(through)).queueDepth);
    expect(
      listDashboardJobs({ groupId: portal.id, status: "queue" }).jobs.map(({ id }) => id),
    ).toEqual(["scheduled", "queued", "processing"]);
    expect(
      listDashboardJobs({
        applicationId: second.application.id,
        groupId: portal.id,
        status: "waiting",
      }).jobs.map(({ id }) => id),
    ).toEqual(["scheduled"]);
  });
});
