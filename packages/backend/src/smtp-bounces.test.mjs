import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createTransport } from "nodemailer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  resetBounceImapTestDependencies,
  setBounceImapTestDependencies,
} from "./bounce-imap-client.ts";
import { startBounceIntake } from "./bounce-intake.ts";
import { listDashboardJobs } from "./dashboard-queries.ts";
import { getDatabase, resetDatabase } from "./db.ts";
import { getSmtpBounceConfig } from "./env.ts";
import {
  cancelScheduledJob,
  createApplication,
  createApplicationAdmin,
  createApplicationToken,
  deleteJob,
  enqueueMail,
  getJobDeliveryStatus,
  getJobDeliveryStatusForToken,
  listJobDeliveryStatuses,
  listJobDeliveryStatusesForToken,
  processDueJobs,
  processJob,
  reapTimedOutProcessingJobs,
  reclaimStuckProcessingJobs,
  resetSmtpTestDependencies,
  retryJob,
  runRetention,
  setSmtpTestDependencies,
  upsertSmtpConfig,
} from "./service.ts";
import { resetPendingSmtpCallbacks } from "./smtp-handoffs.ts";
import { addSuppression, listSuppressions, removeSuppression } from "./suppressions.ts";
import { shutdownWorker, startWorkerLoop, stopWorkerLoop } from "./worker.ts";

const BOUNCE_ENV = {
  SMTP_BOUNCE_ADDRESS: "bounces@mail.example.com",
  SMTP_BOUNCE_IMAP_HOST: "imap.example.com",
  SMTP_BOUNCE_IMAP_PASSWORD: "imap-secret",
  SMTP_BOUNCE_IMAP_USERNAME: "bounces",
};

let tempDir = "";
let fixture;
let servers = [];

function createFixture() {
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
  const token = createApplicationToken("system", "systemAdmin", {
    applicationId: application.id,
    label: "Application token",
    retainAttachmentsDays: 30,
    retainErrorDetailsDays: 30,
    retainFailedJobsDays: 30,
    retainSentJobsDays: 30,
    scopes: ["send", "readStatus"],
  });

  return {
    authToken: {
      applicationId: application.id,
      configId: config.id,
      kind: "application",
      scopes: ["send", "readStatus"],
      tokenId: token.id,
    },
    configId: config.id,
  };
}

function currentRevision() {
  return getDatabase()
    .prepare("SELECT dashboard_revision FROM smtp_configs WHERE id = ?")
    .pluck()
    .get(fixture.configId);
}

function approve(revision = currentRevision()) {
  process.env.SMTP_BOUNCE_APPROVED_PROFILES = `${fixture.configId}:${revision}`;
}

function enqueue(overrides = {}) {
  return enqueueMail(
    fixture.authToken,
    {
      attachments: [],
      from: "sender@example.com",
      headers: {},
      html: "<p>Hello</p>",
      messageId: "msg-1",
      subject: "Hello",
      text: "Hello",
      to: "Recipient@example.com",
      ...overrides,
    },
    "queued",
  );
}

function smtpDelivery(jobId) {
  const { smtpDelivery: single } = getJobDeliveryStatus(jobId);
  // All read paths must show the same facts.
  expect(listJobDeliveryStatuses([jobId])[0].smtpDelivery).toEqual(single);
  expect(listDashboardJobs().jobs.find((job) => job.id === jobId)?.smtpDelivery).toEqual(single);
  return single;
}

function handoffs() {
  return getDatabase().prepare("SELECT * FROM smtp_handoffs ORDER BY id").all();
}

/** Uses a fake transport; `send` receives the nodemailer message. */
function useTransport(send, lookup = async () => [{ address: "8.8.8.8", family: 4 }]) {
  setSmtpTestDependencies({
    createMailerTransport: () => ({ close: () => {}, sendMail: send }),
    lookupSmtpHost: lookup,
  });
}

function accept(message) {
  return { accepted: [message.envelope?.to[0] ?? message.to], messageId: "provider-1" };
}

function smtpError(details) {
  return Object.assign(new Error(details.message ?? "SMTP error"), details);
}

function openSend() {
  const started = Promise.withResolvers();
  const answer = Promise.withResolvers();
  useTransport((message) => {
    started.resolve(message);
    return answer.promise;
  });
  return { answer, started: started.promise };
}

/** Minimal SMTP relay. `reply` may override the answer to a command line. */
async function useRelay({ dsn = true, reply = () => undefined } = {}) {
  const commands = [];
  const server = createServer((socket) => {
    let isData = false;
    let buffer = "";
    socket.on("error", () => {});
    socket.write("220 relay ready\r\n");
    socket.on("data", (chunk) => {
      buffer += chunk;
      for (let end = buffer.indexOf("\r\n"); end !== -1; end = buffer.indexOf("\r\n")) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (isData) {
          if (line === ".") {
            isData = false;
            socket.write("250 queued\r\n");
          }
          continue;
        }
        commands.push(line);
        isData = line === "DATA";
        socket.write(
          `${
            reply(line) ??
            (line.startsWith("EHLO")
              ? dsn
                ? "250-relay\r\n250 DSN"
                : "250 relay"
              : isData
                ? "354 go"
                : "250 ok")
          }\r\n`,
        );
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  setSmtpTestDependencies({
    createMailerTransport: () =>
      createTransport({ host: "127.0.0.1", ignoreTLS: true, port: server.address().port }),
    lookupSmtpHost: async () => [{ address: "8.8.8.8", family: 4 }],
  });
  return commands;
}

function report(
  envelopeId,
  { action = "failed", recipient = "Recipient@example.com", status } = {},
) {
  return Buffer.from(
    [
      'Content-Type: multipart/report; report-type=delivery-status; boundary="b1"',
      "",
      "--b1",
      "",
      "Report",
      "--b1",
      "Content-Type: message/delivery-status",
      "",
      "Reporting-MTA: dns; relay.example.com",
      `Original-Envelope-Id: ${envelopeId}`,
      "",
      `Original-Recipient: rfc822;${recipient}`,
      `Final-Recipient: rfc822;${recipient}`,
      `Action: ${action}`,
      `Status: ${status ?? (action === "failed" ? "5.1.1" : "4.4.1")}`,
      "",
      "--b1--",
      "",
    ].join("\r\n"),
  );
}

/** In-memory mailbox behind the injected IMAP client. */
function useMailbox() {
  const mailbox = { fetched: [], messages: new Map(), overrides: {}, uidValidity: 1n };
  mailbox.add = (source) => {
    const uid = Math.max(0, ...mailbox.messages.keys()) + 1;
    mailbox.messages.set(uid, source);
    return uid;
  };
  setBounceImapTestDependencies({
    createImapClient: () => ({
      close: () => mailbox.closed.resolve(),
      connect: async () => {},
      fetchOne: async (range, query) => {
        const uid = Number(range);
        const source = mailbox.messages.get(uid);
        if (source === undefined) {
          return false;
        }
        if (query.source) {
          mailbox.fetched.push(uid);
        }
        return query.source
          ? { source: source.subarray(0, query.source.maxLength), uid }
          : { size: source.length, uid };
      },
      mailboxOpen: async (_path, options) => {
        expect(options).toEqual({ readOnly: true });
        return { uidValidity: mailbox.uidValidity };
      },
      on: () => {},
      search: async ({ uid }) => {
        const [first, last] = uid.split(":");
        const uids = [...mailbox.messages.keys()];
        return last === undefined
          ? uids.filter((entry) => entry === Number(first))
          : // `n:*` always contains the last message.
            uids.filter((entry) => entry >= Number(first) || entry === Math.max(...uids));
      },
      ...mailbox.overrides,
    }),
  });
  mailbox.poll = async (settings = {}) => {
    mailbox.closed = Promise.withResolvers();
    const config = getSmtpBounceConfig();
    const intake = startBounceIntake({ ...config, imap: { ...config.imap, ...settings } });
    await mailbox.closed.promise;
    await new Promise((resolve) => setImmediate(resolve));
    await intake.stop();
  };
  return mailbox;
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "relanto-smtp-bounces-"));
  process.env.MAILER_DB_PATH = join(tempDir, "mailer.sqlite");
  process.env.MAILER_SECRET_KEY = "test-mailer-secret-with-at-least-32-chars";
  Object.assign(process.env, BOUNCE_ENV);
  resetDatabase();
  fixture = createFixture();
  approve();
  for (const method of ["error", "log", "warn"]) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
});

afterEach(() => {
  stopWorkerLoop();
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetSmtpTestDependencies();
  resetBounceImapTestDependencies();
  for (const server of servers) {
    server.close();
  }
  servers = [];
  resetDatabase();
  for (const name of Object.keys(process.env)) {
    if (name.startsWith("SMTP_BOUNCE_")) {
      delete process.env[name];
    }
  }
  delete process.env.MAILER_DB_PATH;
  delete process.env.MAILER_SECRET_KEY;
  rmSync(tempDir, { force: true, recursive: true });
});

function loggedText() {
  return JSON.stringify(
    ["error", "log", "warn"].flatMap((method) => vi.mocked(console[method]).mock.calls),
  );
}

describe("tracked SMTP handoff", () => {
  it("submits the bounce envelope with DSN options and records the acceptance", async () => {
    const commands = await useRelay();
    const job = enqueue();
    await processDueJobs();

    const [handoff] = handoffs();
    expect(handoff.envelope_id).toMatch(/^[\da-f]{48}$/u);
    expect(commands).toContain(
      `MAIL FROM:<bounces@mail.example.com> RET=HDRS ENVID=${handoff.envelope_id}`,
    );
    expect(commands).toContain(
      "RCPT TO:<Recipient@example.com> NOTIFY=FAILURE,DELAY ORCPT=rfc822;Recipient@example.com",
    );
    expect(smtpDelivery(job.id)).toEqual({
      recipient: "Recipient@example.com",
      relayAcceptedAt: expect.any(String),
      status: "relay_accepted",
    });
    expect(JSON.stringify(getJobDeliveryStatus(job.id))).not.toContain(handoff.envelope_id);
    expect(loggedText()).not.toContain(handoff.envelope_id);
  });

  it("still sends through a relay without DSN support", async () => {
    const commands = await useRelay({ dsn: false });
    const job = enqueue();
    await processDueJobs();

    expect(commands).toContain("MAIL FROM:<bounces@mail.example.com>");
    expect(smtpDelivery(job.id).status).toBe("relay_accepted");
  });

  it.each([
    ["an unapproved revision", () => approve(currentRevision() + 1), {}],
    ["an incomplete configuration", () => delete process.env.SMTP_BOUNCE_IMAP_HOST, {}],
    ["a Cc header", () => {}, { headers: { cc: "copy@example.com" } }],
    ["a Bcc header", () => {}, { headers: { BCC: "copy@example.com" } }],
  ])("keeps the previous envelope for %s", async (_label, arrange, overrides) => {
    arrange();
    const send = vi.fn(async (message) => accept(message));
    useTransport(send);
    const job = enqueue(overrides);
    await processDueJobs();

    expect(send.mock.calls[0][0]).not.toHaveProperty("envelope");
    expect(send.mock.calls[0][0]).not.toHaveProperty("dsn");
    expect(handoffs()).toEqual([]);
    expect(getJobDeliveryStatus(job.id)).toMatchObject({
      deliveryStatus: "delivered",
      smtpDelivery: undefined,
    });
  });

  it("submits every header recipient with the previous envelope and tracks nothing", async () => {
    const commands = await useRelay();
    const job = enqueue({ headers: { cc: "copy@example.com", BCC: "blind@example.com" } });
    await processDueJobs();

    expect(commands.filter((line) => line.startsWith("MAIL FROM"))).toEqual([
      "MAIL FROM:<sender@example.com>",
    ]);
    expect(
      commands
        .filter((line) => line.startsWith("RCPT TO"))
        .map((line) => /<(.+)>/u.exec(line)?.[1])
        .toSorted(),
    ).toEqual(["Recipient@example.com", "blind@example.com", "copy@example.com"]);
    expect(commands.join("\n")).not.toMatch(/ENVID|ORCPT|NOTIFY/u);
    expect(handoffs()).toEqual([]);
    expect(getJobDeliveryStatus(job.id)).toMatchObject({
      deliveryStatus: "delivered",
      smtpDelivery: undefined,
    });
  });

  it("tracks a job whose caller To header is overridden by the job recipient", async () => {
    const commands = await useRelay();
    const job = enqueue({ headers: { To: "other@example.com" } });
    await processDueJobs();

    expect(commands.filter((line) => line.startsWith("RCPT TO"))).toHaveLength(1);
    expect(commands.join("\n")).not.toContain("other@example.com");
    expect(handoffs()).toHaveLength(1);
    expect(smtpDelivery(job.id).status).toBe("relay_accepted");
  });

  it("tracks a direct send like a queued one", async () => {
    const commands = await useRelay();
    const job = enqueueMail(
      fixture.authToken,
      {
        attachments: [],
        from: "sender@example.com",
        headers: {},
        html: "<p>Hello</p>",
        messageId: "direct-1",
        subject: "Hello",
        text: "Hello",
        to: "Recipient@example.com",
      },
      "direct",
    );
    await processJob(job.id);

    const [handoff] = handoffs();
    expect(commands).toContain(
      `MAIL FROM:<bounces@mail.example.com> RET=HDRS ENVID=${handoff.envelope_id}`,
    );
    expect(smtpDelivery(job.id)).toMatchObject({ status: "relay_accepted" });

    const mailbox = useMailbox();
    mailbox.add(report("unrelated-id"));
    mailbox.add(report(handoff.envelope_id));
    await mailbox.poll();
    expect(smtpDelivery(job.id)).toMatchObject({
      relayAcceptedAt: expect.any(String),
      status: "bounced",
      statusCode: "5.1.1",
    });
    expect(getJobDeliveryStatus(job.id)).toMatchObject({ jobStatus: "sent" });
  });

  it("limits delivery data to the owning application and keeps untracked payloads", async () => {
    useTransport(async (message) => accept(message));
    const tracked = enqueue();
    await processJob(tracked.id);
    approve(currentRevision() + 1);
    const untracked = enqueue({ messageId: "msg-2" });
    await processJob(untracked.id);
    const foreign = createFixture().authToken;

    expect(getJobDeliveryStatusForToken(fixture.authToken, tracked.id).smtpDelivery).toEqual(
      smtpDelivery(tracked.id),
    );
    expect(
      listJobDeliveryStatusesForToken(fixture.authToken, [tracked.id, untracked.id]).map(
        (entry) => entry.smtpDelivery?.status,
      ),
    ).toEqual(["relay_accepted", undefined]);
    expect(() => getJobDeliveryStatusForToken(foreign, tracked.id)).toThrowError();
    expect(() =>
      listJobDeliveryStatusesForToken(foreign, [untracked.id, tracked.id]),
    ).toThrowError();
    expect(JSON.stringify(getJobDeliveryStatus(untracked.id))).not.toContain("smtpDelivery");
  });

  it("reports a changed revision once", async () => {
    approve(currentRevision() + 1);
    useTransport(async (message) => accept(message));
    enqueue();
    enqueue({ messageId: "msg-2" });
    await processDueJobs();

    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(loggedText()).toContain(fixture.configId);
  });

  it("separates a refused bounce address from a refused recipient", async () => {
    await useRelay({ reply: (line) => (line.startsWith("MAIL") ? "550 no" : undefined) });
    const senderRefused = enqueue();
    await processDueJobs();
    await useRelay({ reply: (line) => (line.startsWith("RCPT") ? "550 no" : undefined) });
    const recipientRefused = enqueue({ messageId: "msg-2" });
    await processDueJobs();

    expect(getJobDeliveryStatus(senderRefused.id)).toMatchObject({
      deliveryStatus: "rejected",
      failureCategory: "relay_rejection",
      providerResponseCode: 550,
    });
    expect(getJobDeliveryStatus(recipientRefused.id)).toMatchObject({
      deliveryStatus: "bounced",
      failureCategory: "unknown_recipient",
    });
    expect(handoffs()).toEqual([]);

    retryJob("system", "systemAdmin", senderRefused.id);
    expect(
      getDatabase()
        .prepare("SELECT error_stage FROM mail_jobs WHERE id = ?")
        .pluck()
        .get(senderRefused.id),
    ).toBeNull();
  });

  it.each([
    ["verbatim", (id) => id],
    ["cut off", (id) => `${id.slice(0, 12)}...`],
    ["in base64", (id) => Buffer.from(`ENVID=${id}`).toString("base64")],
    ["in hexadecimal", (id) => Buffer.from(id).toString("hex")],
  ])("drops an SMTP reply that echoes the envelope ID %s", async (_label, encode) => {
    let echo = "";
    await useRelay({
      reply: (line) => {
        const envelopeId = /ENVID=(\S+)/u.exec(line)?.[1];
        if (envelopeId === undefined) {
          return undefined;
        }
        echo = encode(envelopeId);
        return `550 rejected ${echo}`;
      },
    });
    const job = enqueue();
    const processed = await processJob(job.id);

    expect(echo).not.toBe("");
    const visible = JSON.stringify([
      processed,
      getJobDeliveryStatus(job.id),
      getDatabase().prepare("SELECT * FROM mail_jobs").all(),
      getDatabase().prepare("SELECT * FROM job_events").all(),
      loggedText(),
    ]);
    expect(visible).not.toContain(echo);
    expect(processed.lastError).toContain("550");
  });

  it("uses a new handoff per fallback target and drops the superseded one", async () => {
    const envelopeIds = [];
    useTransport(
      async (message) => {
        envelopeIds.push(message.dsn.envid);
        if (envelopeIds.length === 1) {
          throw smtpError({ code: "ETIMEDOUT" });
        }
        return accept(message);
      },
      async () => [
        { address: "8.8.8.8", family: 4 },
        { address: "8.8.4.4", family: 4 },
      ],
    );
    enqueue();
    await processDueJobs();

    expect(new Set(envelopeIds).size).toBe(2);
    expect(handoffs()).toMatchObject([{ acceptance: "accepted", envelope_id: envelopeIds[1] }]);
  });

  it("ignores a stale success after a newer attempt took over", async () => {
    const first = openSend();
    const job = enqueue();
    const firstAttempt = processDueJobs();
    await first.started;
    reapTimedOutProcessingJobs(new Date(Date.now() + 1000).toISOString(), 0);
    retryJob("system", "systemAdmin", job.id);

    useTransport(async () => {
      throw smtpError({ code: "ETIMEDOUT" });
    });
    getDatabase().prepare("UPDATE mail_jobs SET retry_count = 4").run();
    await processDueJobs();
    expect(getJobDeliveryStatus(job.id).jobStatus).toBe("delivery_uncertain");

    first.answer.resolve({ accepted: ["Recipient@example.com"], messageId: "late" });
    await firstAttempt;

    expect(getJobDeliveryStatus(job.id).jobStatus).toBe("delivery_uncertain");
    expect(smtpDelivery(job.id)).toBeUndefined();
  });
});

describe("bounce intake", () => {
  async function sendTracked(overrides) {
    useTransport(async (message) => accept(message));
    const job = enqueue(overrides);
    await processJob(job.id);
    return { envelopeId: handoffs().at(-1).envelope_id, job };
  }

  it("records outcomes monotonically and ignores replays", async () => {
    const mailbox = useMailbox();
    const { envelopeId, job } = await sendTracked();
    const before = getJobDeliveryStatus(job.id);

    mailbox.add(report(envelopeId, { action: "delayed" }));
    await mailbox.poll();
    expect(smtpDelivery(job.id)).toMatchObject({ status: "delayed", statusCode: "4.4.1" });

    mailbox.add(report(envelopeId, { status: "4.4.7" }));
    await mailbox.poll();
    const bounced = smtpDelivery(job.id);
    expect(bounced).toMatchObject({
      relayAcceptedAt: expect.any(String),
      status: "bounced",
      statusCode: "4.4.7",
    });

    mailbox.add(report(envelopeId, { status: "5.9.9" }));
    mailbox.add(report(envelopeId, { action: "delayed" }));
    await mailbox.poll();
    mailbox.uidValidity = 2n;
    await mailbox.poll();
    expect(smtpDelivery(job.id)).toEqual(bounced);
    // The cursor of the replaced generation is gone.
    expect(
      getDatabase().prepare("SELECT uid_validity, last_uid FROM smtp_bounce_cursors").all(),
    ).toEqual([{ last_uid: 4, uid_validity: "2" }]);

    const after = getJobDeliveryStatus(job.id);
    expect({ ...after, smtpDelivery: undefined }).toEqual({ ...before, smtpDelivery: undefined });
    expect(loggedText()).not.toContain(envelopeId);
    expect(loggedText()).not.toContain("ecipient@example.com");
  });

  it("blocks a queued single recipient before SMTP resolution", async () => {
    const lookup = vi.fn(async () => []);
    const send = vi.fn(async (message) => accept(message));
    useTransport(send, lookup);
    const job = enqueue();
    const entry = addSuppression({ email: job.to, reason: "Manual" });

    await processDueJobs();

    expect(lookup).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(getJobDeliveryStatus(job.id)).toMatchObject({
      errorCode: "recipient_suppressed",
      failureCategory: "recipient_suppressed",
      jobStatus: "failed",
    });
    removeSuppression(entry.id);
  });

  it("suppresses on permanent DSNs once even after removal and mailbox replay", async () => {
    const mailbox = useMailbox();
    const { envelopeId, job } = await sendTracked();
    mailbox.add(report(envelopeId, { action: "delayed" }));
    await mailbox.poll();
    expect(listSuppressions().entries).toEqual([]);

    mailbox.add(report(envelopeId, { status: "5.1.1" }));
    await mailbox.poll();
    const [suppression] = listSuppressions().entries;
    expect(suppression).toMatchObject({ email: job.to, source: "bounce" });

    removeSuppression(suppression.id);
    mailbox.add(report(envelopeId, { status: "5.1.1" }));
    mailbox.uidValidity = 2n;
    await mailbox.poll();
    expect(listSuppressions().entries).toEqual([]);
  });

  it("processes only UIDs above the cursor and restarts for another mailbox", async () => {
    const mailbox = useMailbox();
    mailbox.add(Buffer.from("Subject: no report\r\n\r\nHello"));
    await mailbox.poll();
    await mailbox.poll();
    expect(mailbox.fetched).toEqual([1]);

    await mailbox.poll({ host: "imap2.example.com" });
    await mailbox.poll({ mailbox: "Bounces" });
    expect(mailbox.fetched).toEqual([1, 1, 1]);
  });

  it("passes oversized and expunged messages", async () => {
    const mailbox = useMailbox();
    const { envelopeId, job } = await sendTracked();
    const oversized = mailbox.add(Buffer.alloc(2_097_153, "a"));
    const expunged = mailbox.add(Buffer.from("x"));
    mailbox.add(report(envelopeId));
    mailbox.messages.delete(expunged);
    let searches = 0;
    mailbox.overrides.search = async ({ uid }) => {
      searches += 1;
      return searches === 1
        ? [3, 1, 2]
        : [...mailbox.messages.keys()].filter((id) => `${id}` === uid);
    };
    await mailbox.poll();

    expect(mailbox.fetched).not.toContain(oversized);
    expect(smtpDelivery(job.id).status).toBe("bounced");
  });

  it("keeps a message eligible after an incomplete fetch", async () => {
    const mailbox = useMailbox();
    const { envelopeId, job } = await sendTracked();
    mailbox.add(report(envelopeId));
    for (const fetchOne of [
      async () => false,
      async () => ({ uid: 1 }),
      async () => {
        throw new Error("Connection lost for bounces@mail.example.com");
      },
    ]) {
      mailbox.overrides.fetchOne = fetchOne;
      await mailbox.poll();
      expect(smtpDelivery(job.id).status).toBe("relay_accepted");
    }
    expect(loggedText()).toContain("fetch_failed");
    expect(loggedText()).not.toContain("bounces@mail.example.com");

    mailbox.overrides = {};
    await mailbox.poll();
    expect(smtpDelivery(job.id).status).toBe("bounced");
  });

  it("reports a UID that blocks the cursor once per stall", async () => {
    vi.useFakeTimers({ toFake: ["clearTimeout", "setTimeout"] });
    const mailbox = useMailbox();
    const { envelopeId, job } = await sendTracked();
    mailbox.add(report(envelopeId, { action: "delayed" }));
    const failingFetch = async () => {
      throw new Error("Connection lost for bounces@mail.example.com");
    };
    mailbox.overrides.fetchOne = failingFetch;
    const stalledWarnings = () =>
      vi.mocked(console.warn).mock.calls.filter(([text]) => text.includes("stalled"));
    const nextPoll = async () => {
      mailbox.closed = Promise.withResolvers();
      await vi.advanceTimersByTimeAsync(60_000);
      await mailbox.closed.promise;
      await vi.advanceTimersByTimeAsync(0);
    };

    mailbox.closed = Promise.withResolvers();
    const intake = startBounceIntake(getSmtpBounceConfig());
    await mailbox.closed.promise;
    await vi.advanceTimersByTimeAsync(0);
    for (let poll = 2; poll <= 4; poll += 1) {
      // eslint-disable-next-line no-await-in-loop -- Polls run one after another.
      await nextPoll();
    }
    expect(stalledWarnings()).toEqual([]);

    await nextPoll();
    await nextPoll();
    expect(stalledWarnings()).toHaveLength(1);
    expect(stalledWarnings()[0][0]).toContain("UID 1");
    expect(stalledWarnings()[0][0]).toContain("fetch_failed");
    expect(loggedText()).not.toContain("bounces@mail.example.com");

    // Progress ends the stall; a later block is reported again.
    mailbox.overrides = {};
    await nextPoll();
    expect(smtpDelivery(job.id).status).toBe("delayed");
    mailbox.add(report(envelopeId));
    mailbox.overrides.fetchOne = failingFetch;
    for (let poll = 1; poll <= 5; poll += 1) {
      // eslint-disable-next-line no-await-in-loop -- Polls run one after another.
      await nextPoll();
    }
    expect(stalledWarnings()).toHaveLength(2);
    expect(stalledWarnings()[1][0]).toContain("UID 2");
    await intake.stop();
  });

  it("reports an unexpected error as an internal error, not as a connection failure", async () => {
    // IMAP operations are wrapped in categories, so the unexpected error comes from the
    // client factory.
    setBounceImapTestDependencies({
      createImapClient: () => {
        throw new TypeError("broken client for bounces@mail.example.com");
      },
    });
    const intake = startBounceIntake(getSmtpBounceConfig());
    await vi.waitFor(() => {
      expect(console.warn).toHaveBeenCalled();
    });
    await intake.stop();

    expect(loggedText()).toContain("internal_error");
    expect(loggedText()).not.toContain("connection_failed");
    expect(loggedText()).not.toContain("bounces@mail.example.com");
  });

  it("shows a report for a handoff the relay did not accept for the recipient", async () => {
    const mailbox = useMailbox();
    useTransport(async () => ({ accepted: [], messageId: "provider-1" }));
    const job = enqueue();
    await processJob(job.id);
    const [handoff] = handoffs();
    expect(handoff.acceptance).toBe("unknown");

    mailbox.add(report(handoff.envelope_id));
    await mailbox.poll();
    expect(handoffs()).toMatchObject([{ acceptance: "unknown", dsn_disposition: "bounced" }]);
    const delivery = smtpDelivery(job.id);
    expect(delivery).toMatchObject({ status: "bounced", statusCode: "5.1.1" });
    expect(delivery).not.toHaveProperty("relayAcceptedAt");
  });

  it("rejects unknown IDs, other recipients, deleted and expired jobs", async () => {
    const mailbox = useMailbox();
    const { envelopeId, job } = await sendTracked();
    mailbox.add(report("unknown"));
    mailbox.add(report(envelopeId, { recipient: "other@example.com" }));
    await mailbox.poll();
    expect(smtpDelivery(job.id).status).toBe("relay_accepted");

    // The retention sweep has not run yet, but the window has ended.
    getDatabase().prepare("UPDATE mail_jobs SET sent_at = '2020-01-01T00:00:00.000Z'").run();
    mailbox.add(report(envelopeId));
    await mailbox.poll();
    expect(handoffs()).toMatchObject([{ dsn_disposition: null }]);

    runRetention();
    expect(handoffs()).toEqual([]);
  });

  it("keeps a report provisional until the SMTP answer is known", async () => {
    const mailbox = useMailbox();
    const send = openSend();
    const job = enqueue();
    const attempt = processDueJobs();
    const { dsn } = await send.started;
    mailbox.add(report(dsn.envid));
    await mailbox.poll();
    expect(smtpDelivery(job.id)).toBeUndefined();
    expect(listSuppressions().entries).toEqual([]);

    reapTimedOutProcessingJobs(new Date(Date.now() + 1000).toISOString(), 0);
    expect(smtpDelivery(job.id)).toBeUndefined();

    send.answer.resolve({ accepted: ["Recipient@example.com"], messageId: "late" });
    await attempt;
    expect(smtpDelivery(job.id)).toMatchObject({
      relayAcceptedAt: expect.any(String),
      status: "bounced",
    });
  });

  it.each([
    ["processing", false],
    ["already reaped", true],
  ])("shows a report without acceptance after a restart (%s)", async (_label, isReaped) => {
    const mailbox = useMailbox();
    const send = openSend();
    const job = enqueue();
    void processDueJobs();
    const { dsn } = await send.started;
    mailbox.add(report(dsn.envid, { action: "delayed" }));
    await mailbox.poll();
    if (isReaped) {
      reapTimedOutProcessingJobs(new Date(Date.now() + 1000).toISOString(), 0);
    }

    resetPendingSmtpCallbacks();
    reclaimStuckProcessingJobs();
    expect(getJobDeliveryStatus(job.id).jobStatus).toBe("delivery_uncertain");
    expect(smtpDelivery(job.id)).toEqual({
      recipient: "Recipient@example.com",
      reportedAt: expect.any(String),
      status: "delayed",
      statusCode: "4.4.1",
    });

    mailbox.add(report(dsn.envid));
    await mailbox.poll();
    expect(smtpDelivery(job.id)).toMatchObject({ status: "bounced" });

    deleteJob("system", "systemAdmin", job.id);
    expect(handoffs()).toEqual([]);
    expect(listSuppressions().entries).toMatchObject([{ email: job.to, source: "bounce" }]);
  });

  it("shows a stored report when the last retry fails before SMTP", async () => {
    const mailbox = useMailbox();
    useTransport(async () => {
      throw smtpError({ code: "ETIMEDOUT" });
    });
    const job = enqueue();
    getDatabase().prepare("UPDATE mail_jobs SET retry_count = 3").run();
    await processDueJobs();
    mailbox.add(report(handoffs()[0].envelope_id));
    await mailbox.poll();
    expect(smtpDelivery(job.id)).toBeUndefined();

    useTransport(
      async () => {},
      async () => {
        throw new Error("DNS failure");
      },
    );
    getDatabase().prepare("UPDATE mail_jobs SET next_retry_at = '2020-01-01T00:00:00.000Z'").run();
    await processDueJobs();

    expect(getJobDeliveryStatus(job.id).jobStatus).toBe("delivery_uncertain");
    expect(smtpDelivery(job.id)).toMatchObject({ status: "bounced" });
    expect(smtpDelivery(job.id)).not.toHaveProperty("relayAcceptedAt");
  });

  it("discards the open handoff of a cancelled scheduled job and ignores its later report", async () => {
    // Only `Date` is faked: the MIME parser of the intake needs the real `setImmediate`.
    vi.useFakeTimers({ toFake: ["Date"] });
    const mailbox = useMailbox();
    useTransport(async () => {
      throw smtpError({ code: "ETIMEDOUT" });
    });
    const scheduledAt = new Date(Date.now() + 60_000).toISOString();
    const job = enqueue({ scheduledAt });
    vi.setSystemTime(new Date(scheduledAt));
    await processDueJobs();

    // The timed-out attempt leaves a pending scheduled retry with an open handoff.
    expect(getJobDeliveryStatus(job.id)).toMatchObject({ jobStatus: "retry_scheduled" });
    const [handoff] = handoffs();
    expect(handoff).toMatchObject({ acceptance: "unresolved", job_id: job.id });
    // A report for the open handoff is stored provisionally, so the ID did match.
    mailbox.add(report(handoff.envelope_id, { action: "delayed" }));
    await mailbox.poll();
    expect(handoffs()).toMatchObject([{ dsn_disposition: "delayed" }]);

    cancelScheduledJob(fixture.authToken, job.id);
    expect(handoffs()).toEqual([]);

    mailbox.add(report(handoff.envelope_id));
    await mailbox.poll();
    expect(handoffs()).toEqual([]);
    expect(getDatabase().prepare("SELECT last_uid FROM smtp_bounce_cursors").pluck().all()).toEqual(
      [2],
    );
    expect(getJobDeliveryStatus(job.id).smtpDelivery).toBeUndefined();
    expect(listDashboardJobs().jobs.find((entry) => entry.id === job.id)?.smtpDelivery).toBe(
      undefined,
    );
    expect(loggedText()).not.toContain(handoff.envelope_id);
  });

  it("still applies reports to tracked handoffs after the approval was removed", async () => {
    const mailbox = useMailbox();
    const { envelopeId, job } = await sendTracked();
    process.env.SMTP_BOUNCE_APPROVED_PROFILES = "";

    mailbox.add(report(envelopeId, { action: "delayed" }));
    await mailbox.poll();
    expect(smtpDelivery(job.id)).toMatchObject({ status: "delayed" });

    // New sends return to the previous envelope, the outstanding handoff stays eligible.
    const send = vi.fn(async (message) => accept(message));
    useTransport(send);
    const next = enqueue({ messageId: "msg-2" });
    await processJob(next.id);
    expect(send.mock.calls[0][0]).not.toHaveProperty("dsn");
    expect(handoffs()).toHaveLength(1);

    mailbox.add(report(envelopeId));
    await mailbox.poll();
    expect(smtpDelivery(job.id)).toMatchObject({ status: "bounced" });
    expect(smtpDelivery(next.id)).toBeUndefined();
  });

  it("keeps the cursor and the outcome unchanged when the commit fails, then replays", async () => {
    const mailbox = useMailbox();
    const { envelopeId, job } = await sendTracked();
    mailbox.add(report(envelopeId));
    const database = getDatabase();
    // The outcome is written before the cursor, so the failure must roll both back.
    database.exec(`
      CREATE TRIGGER fail_cursor BEFORE INSERT ON smtp_bounce_cursors
      BEGIN SELECT RAISE(ABORT, 'disk full'); END;
    `);

    await mailbox.poll();
    expect(database.prepare("SELECT * FROM smtp_bounce_cursors").all()).toEqual([]);
    expect(handoffs()).toMatchObject([{ dsn_disposition: null, dsn_reported_at: null }]);
    expect(smtpDelivery(job.id).status).toBe("relay_accepted");
    expect(loggedText()).toContain("storage_failed");

    database.exec("DROP TRIGGER fail_cursor");
    await mailbox.poll();
    expect(smtpDelivery(job.id)).toMatchObject({ status: "bounced", statusCode: "5.1.1" });
    expect(database.prepare("SELECT last_uid FROM smtp_bounce_cursors").pluck().all()).toEqual([1]);
  });

  it("progresses to a later UID while an earlier handoff is unresolved", async () => {
    const mailbox = useMailbox();
    const open = Promise.withResolvers();
    const started = Promise.withResolvers();
    let calls = 0;
    useTransport(async (message) => {
      calls += 1;
      if (calls === 1) {
        started.resolve(message);
        return open.promise;
      }
      return accept(message);
    });
    const slow = enqueue();
    const slowAttempt = processDueJobs();
    const { dsn } = await started.promise;
    const fast = enqueue({ messageId: "msg-2", to: "other@example.com" });
    await processJob(fast.id);
    const fastEnvelopeId = handoffs().find((handoff) => handoff.job_id === fast.id).envelope_id;

    mailbox.add(report(dsn.envid));
    mailbox.add(report(fastEnvelopeId, { recipient: "other@example.com" }));
    await mailbox.poll();

    expect(smtpDelivery(fast.id)).toMatchObject({ status: "bounced" });
    expect(smtpDelivery(slow.id)).toBeUndefined();
    expect(getDatabase().prepare("SELECT last_uid FROM smtp_bounce_cursors").pluck().all()).toEqual(
      [2],
    );

    open.resolve({ accepted: ["Recipient@example.com"], messageId: "late" });
    await slowAttempt;
    expect(smtpDelivery(slow.id)).toMatchObject({ status: "bounced" });
  });

  it("processes at most 100 messages per poll and continues quickly with the backlog", async () => {
    // The MIME parser needs the real `setImmediate`; only the polling timer is controlled.
    vi.useFakeTimers({ toFake: ["clearTimeout", "setTimeout"] });
    const mailbox = useMailbox();
    for (let index = 0; index < 101; index += 1) {
      mailbox.add(Buffer.from("Subject: no report\r\n\r\nHello"));
    }
    mailbox.closed = Promise.withResolvers();
    const config = getSmtpBounceConfig();
    const intake = startBounceIntake(config);

    await mailbox.closed.promise;
    await vi.advanceTimersByTimeAsync(0);
    expect(mailbox.fetched).toHaveLength(100);
    expect(mailbox.fetched.at(-1)).toBe(100);

    // A backlog is not left waiting for the regular polling interval.
    mailbox.closed = Promise.withResolvers();
    await vi.advanceTimersByTimeAsync(999);
    expect(mailbox.fetched).toHaveLength(100);
    await vi.advanceTimersByTimeAsync(1);
    await mailbox.closed.promise;
    await vi.advanceTimersByTimeAsync(0);
    expect(mailbox.fetched).toHaveLength(101);
    expect(getDatabase().prepare("SELECT last_uid FROM smtp_bounce_cursors").pluck().all()).toEqual(
      [101],
    );
    await intake.stop();
  });

  it("ends a stuck poll at its time limit and keeps the earlier results", async () => {
    vi.useFakeTimers();
    const mailbox = useMailbox();
    const { envelopeId, job } = await sendTracked();
    const first = mailbox.add(report(envelopeId, { action: "delayed" }));
    const stuck = mailbox.add(report(envelopeId));
    mailbox.overrides.fetchOne = async (range, query) => {
      const uid = Number(range);
      if (uid === stuck) {
        return new Promise(() => {});
      }
      const source = mailbox.messages.get(uid);
      return query.source ? { source, uid } : { size: source.length, uid };
    };
    mailbox.closed = Promise.withResolvers();
    const intake = startBounceIntake(getSmtpBounceConfig());

    await vi.advanceTimersByTimeAsync(59_000);
    expect(smtpDelivery(job.id)).toMatchObject({ status: "delayed" });
    expect(loggedText()).not.toContain("time_limit_reached");

    await vi.advanceTimersByTimeAsync(1000);
    await mailbox.closed.promise;
    expect(loggedText()).toContain("time_limit_reached");
    expect(getDatabase().prepare("SELECT last_uid FROM smtp_bounce_cursors").pluck().all()).toEqual(
      [first],
    );
    expect(smtpDelivery(job.id).status).toBe("delayed");
    await intake.stop();
  });

  it("shows no recipient data for a purged job in the send ledger view", async () => {
    const { job } = await sendTracked();
    const through = new Date(Date.now() + 60_000).toISOString();
    const ledgerJob = () => listDashboardJobs({ sentThrough: through }).jobs[0];

    expect(ledgerJob()).toMatchObject({
      id: job.id,
      smtpDelivery: { recipient: "Recipient@example.com", status: "relay_accepted" },
    });

    getDatabase().prepare("UPDATE mail_jobs SET retain_sent_jobs_days = 0").run();
    runRetention();
    const purged = ledgerJob();
    expect(purged).toMatchObject({ detailsUnavailable: true, id: job.id });
    expect(purged.smtpDelivery).toBeUndefined();
    expect(JSON.stringify(purged)).not.toContain("ecipient@example.com");
  });

  it("reports an approval for another revision once at startup", async () => {
    approve(currentRevision() + 1);
    const mailbox = useMailbox();
    mailbox.closed = Promise.withResolvers();
    startWorkerLoop();
    await mailbox.closed.promise;
    await shutdownWorker({ exit: false, timeoutMs: 5000 });

    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(console.error).not.toHaveBeenCalled();
    const [[warning]] = vi.mocked(console.warn).mock.calls;
    expect(warning).toContain(fixture.configId);
    expect(warning).toContain("approved for another revision");
    expect(loggedText()).not.toContain("imap-secret");
    expect(loggedText()).not.toContain("bounces@mail.example.com");
  });

  it("aborts an open fetch on shutdown without touching the database again", async () => {
    const mailbox = useMailbox();
    mailbox.closed = Promise.withResolvers();
    mailbox.add(report("unknown"));
    const fetching = Promise.withResolvers();
    const answer = Promise.withResolvers();
    mailbox.overrides.fetchOne = () => {
      fetching.resolve();
      return answer.promise;
    };
    startWorkerLoop();
    await fetching.promise;

    const startedAt = Date.now();
    await shutdownWorker({ exit: false, timeoutMs: 5000 });
    expect(Date.now() - startedAt).toBeLessThan(1000);
    await mailbox.closed.promise;

    answer.resolve({ size: 1, source: Buffer.from("x"), uid: 1 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(getDatabase().prepare("SELECT * FROM smtp_bounce_cursors").all()).toEqual([]);
  });
});
