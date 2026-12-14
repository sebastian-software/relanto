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
  createApplication,
  createApplicationAdmin,
  createApplicationToken,
  enqueueMail,
  getJobDeliveryStatus,
  listJobDeliveryStatuses,
  processDueJobs,
  processJob,
  reapTimedOutProcessingJobs,
  resetSmtpTestDependencies,
  retryJob,
  setSmtpTestDependencies,
  upsertSmtpConfig,
} from "./service.ts";

// Bounce tracking of structured jobs (#86 addressing): only a job whose effective SMTP
// envelope has exactly one recipient is tracked (S-DEC of the bounce plan).

const BOUNCE_ADDRESS = "bounces@mail.example.com";
const BOUNCE_ENV = {
  SMTP_BOUNCE_ADDRESS: BOUNCE_ADDRESS,
  SMTP_BOUNCE_IMAP_HOST: "imap.example.com",
  SMTP_BOUNCE_IMAP_PASSWORD: "imap-secret",
  SMTP_BOUNCE_IMAP_USERNAME: "bounces",
};
const TO = "Recipient@example.com";
const SECOND_TO = "second@example.com";
const CC = "copy@example.com";
const BCC = "blind@example.com";
const TARGET = "203.0.114.10";
const FALLBACK_TARGET = "203.0.114.11";

let tempDir = "";
let fixture;
let peers = [];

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

function approve() {
  const revision = getDatabase()
    .prepare("SELECT dashboard_revision FROM smtp_configs WHERE id = ?")
    .pluck()
    .get(fixture.configId);

  process.env.SMTP_BOUNCE_APPROVED_PROFILES = `${fixture.configId}:${revision}`;
}

/** Enqueues a structured job; `to` is an array of one unless overridden. */
function enqueueStructured(overrides = {}) {
  return enqueueMail(
    fixture.authToken,
    {
      attachments: [],
      from: "sender@example.com",
      headers: {},
      html: "<p>Hello</p>",
      messageId: `msg-${Math.random()}`,
      subject: "Hello",
      text: "Hello",
      to: [TO],
      ...overrides,
    },
    "queued",
  );
}

function handoffs() {
  return getDatabase().prepare("SELECT * FROM smtp_handoffs ORDER BY id").all();
}

function smtpDelivery(jobId) {
  const { smtpDelivery: single } = getJobDeliveryStatus(jobId);
  // All read paths must show the same facts.
  expect(listJobDeliveryStatuses([jobId])[0].smtpDelivery).toEqual(single);
  expect(listDashboardJobs().jobs.find((job) => job.id === jobId)?.smtpDelivery).toEqual(single);
  return single;
}

function errorStage(jobId) {
  return getDatabase().prepare("SELECT error_stage FROM mail_jobs WHERE id = ?").pluck().get(jobId);
}

function loggedText() {
  return JSON.stringify(
    ["error", "info", "log", "warn"].flatMap((method) => vi.mocked(console[method]).mock.calls),
  );
}

/** Everything a tracked attempt may persist or log outside `smtp_handoffs`. */
function visibleOutput(jobId, processed) {
  const database = getDatabase();

  return JSON.stringify([
    processed,
    getJobDeliveryStatus(jobId),
    database.prepare("SELECT * FROM mail_jobs").all(),
    database.prepare("SELECT * FROM job_events").all(),
    database.prepare("SELECT * FROM audit_logs").all(),
    loggedText(),
  ]);
}

/**
 * Starts a scripted SMTP peer that advertises DSN. A script entry is a reply text or a
 * function of the envelope ID announced by the last `MAIL FROM`. `rcpt` may also map an
 * address to its reply; other addresses are admitted. `final` may also be `"hang"`: the
 * message is read, but never answered.
 */
async function startPeer(script = {}) {
  const peer = {
    commands: [],
    connections: 0,
    messages: [],
    script: {
      data: "354 go ahead",
      final: "250 2.0.0 queued",
      greeting: true,
      mail: "250 2.1.0 ok",
      rcpt: "250 2.1.5 ok",
      ...script,
    },
  };
  const sockets = new Set();
  const server = createServer((socket) => {
    peer.connections += 1;
    sockets.add(socket);
    socket.on("error", () => undefined);
    socket.on("close", () => sockets.delete(socket));
    let buffer = "";
    let inData = false;
    let envelopeId = "";
    const reply = (entry) =>
      socket.write(`${typeof entry === "function" ? entry(envelopeId) : entry}\r\n`);
    const answer = (line) => {
      if (/^(?:EHLO|HELO)\b/iu.test(line)) {
        socket.write("250-peer\r\n250-DSN\r\n250 ENHANCEDSTATUSCODES\r\n");
      } else if (line.startsWith("MAIL FROM:")) {
        envelopeId = /ENVID=(\S+)/u.exec(line)?.[1] ?? "";
        reply(peer.script.mail);
      } else if (line.startsWith("RCPT TO:")) {
        const { rcpt } = peer.script;
        const address = /^RCPT TO:<([^>]*)>/u.exec(line)[1];
        // Per-recipient replies are plain strings looked up by an own key, so a peer-supplied
        // address never selects a callable.
        const perRecipient =
          typeof rcpt === "object" && Object.hasOwn(rcpt, address) ? rcpt[address] : undefined;
        if (typeof rcpt === "object") {
          socket.write(`${perRecipient ?? "250 2.1.5 ok"}\r\n`);
        } else {
          reply(rcpt);
        }
      } else if (line === "DATA") {
        inData = true;
        reply(peer.script.data);
      } else if (line === "QUIT") {
        socket.end("221 bye\r\n");
      } else {
        reply("250 ok");
      }
    };
    const consume = () => {
      for (;;) {
        if (inData) {
          const end = buffer.indexOf("\r\n.\r\n");
          if (end === -1) {
            return;
          }
          peer.messages.push(buffer.slice(0, end + 2));
          buffer = buffer.slice(end + 5);
          inData = false;
          if (peer.script.final !== "hang") {
            reply(peer.script.final);
          }
          continue;
        }
        const lineEnd = buffer.indexOf("\r\n");
        if (lineEnd === -1) {
          return;
        }
        const line = buffer.slice(0, lineEnd);
        buffer = buffer.slice(lineEnd + 2);
        peer.commands.push(line);
        answer(line);
      }
    };
    socket.on("data", (chunk) => {
      buffer += chunk.toString("latin1");
      consume();
    });
    if (peer.script.greeting) {
      reply("220 peer ESMTP");
    }
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  peer.port = server.address().port;
  peer.close = async () => {
    for (const socket of sockets) {
      socket.destroy();
    }
    await new Promise((resolve) => server.close(resolve));
  };
  peer.recipients = () =>
    peer.commands
      .filter((command) => command.startsWith("RCPT TO:"))
      .map((command) => /^RCPT TO:<([^>]*)>/u.exec(command)[1]);
  peer.senders = () => peer.commands.filter((command) => command.startsWith("MAIL FROM:"));
  peers.push(peer);
  return peer;
}

/**
 * Redirects the transport factory onto local peers by the public-looking address a target
 * resolves to. `routes` is an ordered list of `[address, peer]` entries; the lookup returns
 * the addresses in that order. The production options, including the evidence logger, reach
 * the real Nodemailer unchanged; `route.options` may override single values such as timeouts.
 */
function routeToPeers(routes) {
  const failures = [];
  const byAddress = new Map(routes);
  setSmtpTestDependencies({
    createMailerTransport: (options) => {
      const { auth: _auth, tls: _tls, ...rest } = options;
      const route = byAddress.get(options.host);
      const transport = createTransport({
        ...rest,
        host: "127.0.0.1",
        ignoreTLS: true,
        port: route.port,
        requireTLS: false,
        secure: false,
        ...route.options,
      });
      const send = transport.sendMail.bind(transport);
      transport.sendMail = (message) =>
        send(message).catch((error) => {
          failures.push(error);
          throw error;
        });
      return transport;
    },
    lookupSmtpHost: async () => routes.map(([address]) => ({ address, family: 4 })),
  });
  return { failures };
}

/** Uses a fake transport without transcript; `send` receives the nodemailer message. */
function useTransport(send, addresses = [TARGET]) {
  setSmtpTestDependencies({
    createMailerTransport: () => ({ close: () => {}, sendMail: send }),
    lookupSmtpHost: async () => addresses.map((address) => ({ address, family: 4 })),
  });
}

async function findClosedPort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function report(envelopeId, { action = "failed", recipient = TO, status } = {}) {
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

/** Polls an in-memory mailbox holding the given messages once. */
async function pollMailbox(sources) {
  const messages = new Map(sources.map((source, index) => [index + 1, source]));
  const closed = Promise.withResolvers();
  setBounceImapTestDependencies({
    createImapClient: () => ({
      close: () => closed.resolve(),
      connect: async () => {},
      fetchOne: async (range, query) => {
        const uid = Number(range);
        const source = messages.get(uid);
        if (source === undefined) {
          return false;
        }
        return query.source
          ? { source: source.subarray(0, query.source.maxLength), uid }
          : { size: source.length, uid };
      },
      mailboxOpen: async () => ({ uidValidity: 1n }),
      on: () => {},
      search: async () => [...messages.keys()],
    }),
  });
  const intake = startBounceIntake(getSmtpBounceConfig());
  await closed.promise;
  await new Promise((resolve) => setImmediate(resolve));
  await intake.stop();
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "relanto-smtp-bounces-structured-"));
  process.env.MAILER_DB_PATH = join(tempDir, "mailer.sqlite");
  process.env.MAILER_SECRET_KEY = "test-mailer-secret-with-at-least-32-chars";
  Object.assign(process.env, BOUNCE_ENV);
  resetDatabase();
  fixture = createFixture();
  approve();
  for (const method of ["error", "info", "log", "warn"]) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
});

afterEach(async () => {
  vi.restoreAllMocks();
  resetSmtpTestDependencies();
  resetBounceImapTestDependencies();
  await Promise.all(peers.map((peer) => peer.close()));
  peers = [];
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

describe("tracked structured handoff", () => {
  it.each([
    ["a single `to` array", { to: [TO] }],
    ["a string `to` with `replyTo`", { replyTo: "reply@example.com", to: TO }],
  ])("tracks a structured job with %s and applies a later DSN", async (_label, addressing) => {
    const peer = await startPeer();
    routeToPeers([[TARGET, peer]]);
    const job = enqueueStructured(addressing);
    const processed = await processJob(job.id);

    expect(processed.status).toBe("sent");
    const [handoff] = handoffs();
    expect(handoff).toMatchObject({ acceptance: "accepted", job_id: job.id });
    expect(handoff.envelope_id).toMatch(/^[\da-f]{48}$/u);
    expect(peer.senders()).toStrictEqual([
      `MAIL FROM:<${BOUNCE_ADDRESS}> RET=HDRS ENVID=${handoff.envelope_id}`,
    ]);
    expect(peer.commands.filter((line) => line.startsWith("RCPT TO:"))).toStrictEqual([
      `RCPT TO:<${TO}> NOTIFY=FAILURE,DELAY ORCPT=rfc822;${TO}`,
    ]);
    expect(peer.recipients()).toStrictEqual([TO]);
    // The visible addressing stays the caller's.
    const headers = peer.messages[0].split("\r\n\r\n")[0];
    expect(headers).toMatch(/^From: sender@example\.com$/imu);
    expect(headers).toMatch(/^To: Recipient@example\.com$/imu);
    if (addressing.replyTo) {
      expect(headers).toMatch(/^Reply-To: reply@example\.com$/imu);
    }

    expect(smtpDelivery(job.id)).toStrictEqual({
      recipient: TO,
      relayAcceptedAt: expect.any(String),
      status: "relay_accepted",
    });
    expect(getJobDeliveryStatus(job.id).recipientOutcomes).toStrictEqual([
      { address: TO, role: "to", status: "accepted" },
    ]);
    expect(JSON.stringify(getJobDeliveryStatus(job.id))).not.toContain(handoff.envelope_id);

    await pollMailbox([report(handoff.envelope_id)]);
    expect(smtpDelivery(job.id)).toMatchObject({
      recipient: TO,
      relayAcceptedAt: expect.any(String),
      status: "bounced",
      statusCode: "5.1.1",
    });
    expect(getJobDeliveryStatus(job.id)).toMatchObject({ jobStatus: "sent" });
    expect(loggedText()).not.toContain(handoff.envelope_id);
  });

  it.each([
    ["two `to` recipients", { to: [TO, SECOND_TO] }, [TO, SECOND_TO]],
    ["a `cc` recipient", { cc: [CC], to: [TO] }, [TO, CC]],
    ["a `bcc` recipient", { bcc: [BCC], to: TO }, [TO, BCC]],
  ])(
    "keeps the job's envelope and tracks nothing for %s",
    async (_label, addressing, recipients) => {
      const peer = await startPeer();
      routeToPeers([[TARGET, peer]]);
      const job = enqueueStructured(addressing);
      const processed = await processJob(job.id);

      expect(processed.status).toBe("sent");
      expect(peer.senders()).toStrictEqual(["MAIL FROM:<sender@example.com>"]);
      expect(peer.recipients()).toStrictEqual(recipients);
      // The peer offers DSN, so the missing parameters are the decision, not a fallback.
      expect(peer.commands.join("\n")).not.toMatch(/ENVID|ORCPT|NOTIFY|RET=/u);
      expect(handoffs()).toStrictEqual([]);

      const status = getJobDeliveryStatus(job.id);
      expect(status).toMatchObject({ deliveryStatus: "delivered", smtpDelivery: undefined });
      expect(smtpDelivery(job.id)).toBeUndefined();
      expect(
        status.recipientOutcomes.map(({ address, status: outcome }) => [address, outcome]),
      ).toStrictEqual(recipients.map((address) => [address, "accepted"]));
    },
  );

  it("does not track the retry of a two-`to` job whose remaining envelope has one recipient", async () => {
    const peer = await startPeer({ rcpt: { [TO]: "450 4.2.0 try later" } });
    routeToPeers([[TARGET, peer]]);
    const job = enqueueStructured({ to: [TO, SECOND_TO] });
    const first = await processJob(job.id);

    expect(first.status).toBe("retry_scheduled");
    expect(getJobDeliveryStatus(job.id).recipientOutcomes).toStrictEqual([
      { address: TO, role: "to", smtpCode: 450, status: "deferred" },
      { address: SECOND_TO, role: "to", status: "accepted" },
    ]);

    peer.script.rcpt = "250 2.1.5 ok";
    const retryFrom = peer.commands.length;
    getDatabase()
      .prepare("UPDATE mail_jobs SET next_retry_at = '2000-01-01T00:00:00.000Z' WHERE id = ?")
      .run(job.id);
    await processDueJobs();

    // Only the job's own `to` remains eligible, yet the job has two recipients.
    const retry = peer.commands.slice(retryFrom);
    expect(retry.filter((line) => line.startsWith("RCPT TO:"))).toStrictEqual([`RCPT TO:<${TO}>`]);
    expect(retry.filter((line) => line.startsWith("MAIL FROM:"))).toStrictEqual([
      "MAIL FROM:<sender@example.com>",
    ]);
    expect(retry.join("\n")).not.toMatch(/ENVID|ORCPT|NOTIFY|RET=/u);
    expect(getJobDeliveryStatus(job.id)).toMatchObject({
      jobStatus: "sent",
      smtpDelivery: undefined,
    });
    expect(handoffs()).toStrictEqual([]);
    expect(smtpDelivery(job.id)).toBeUndefined();
  });

  it("supersedes the handoff of a target that failed early and accepts only the fallback", async () => {
    const sends = [];
    useTransport(
      async (message) => {
        sends.push({ handoffs: handoffs(), message });
        if (sends.length === 1) {
          // Positive early-failure evidence that only the raw error carries.
          throw Object.assign(new Error("Greeting never received"), {
            code: "ETIMEDOUT",
            command: "CONN",
            timeoutType: "GREETING_TIMEOUT",
          });
        }
        return { accepted: [TO], messageId: "provider-1", rejected: [] };
      },
      [TARGET, FALLBACK_TARGET],
    );
    const job = enqueueStructured();
    const processed = await processJob(job.id);

    expect(processed.status).toBe("sent");
    expect(sends).toHaveLength(2);
    const [first, second] = sends.map(({ message }) => message.dsn.envid);
    expect(first).not.toBe(second);
    for (const { message } of sends) {
      expect(message.envelope).toStrictEqual({ from: BOUNCE_ADDRESS, to: [TO] });
    }
    // Each SMTP transaction reserved its own handoff and dropped the previous one.
    expect(sends[0].handoffs).toMatchObject([{ acceptance: "unresolved", envelope_id: first }]);
    expect(sends[1].handoffs).toMatchObject([{ acceptance: "unresolved", envelope_id: second }]);
    expect(handoffs()).toMatchObject([{ acceptance: "accepted", envelope_id: second }]);
    expect(smtpDelivery(job.id)).toMatchObject({ status: "relay_accepted" });

    await pollMailbox([report(first), report(second, { action: "delayed" })]);
    expect(smtpDelivery(job.id)).toMatchObject({ status: "delayed", statusCode: "4.4.1" });
  });

  it("uses a fresh handoff on the fallback after a refused connection on the wire", async () => {
    const closedPort = await findClosedPort();
    const fallback = await startPeer();
    const { failures } = routeToPeers([
      [TARGET, { port: closedPort }],
      [FALLBACK_TARGET, fallback],
    ]);
    const job = enqueueStructured();
    const processed = await processJob(job.id);

    expect(failures.map((error) => error.originalCode ?? error.code)).toStrictEqual([
      "ECONNREFUSED",
    ]);
    expect(processed.status).toBe("sent");
    const [handoff] = handoffs();
    expect(handoffs()).toHaveLength(1);
    expect(handoff.acceptance).toBe("accepted");
    expect(fallback.senders()).toStrictEqual([
      `MAIL FROM:<${BOUNCE_ADDRESS}> RET=HDRS ENVID=${handoff.envelope_id}`,
    ]);
  });
});

describe("interrupted structured handoff", () => {
  function openSend() {
    const started = Promise.withResolvers();
    const answer = Promise.withResolvers();
    useTransport((message) => {
      started.resolve(message);
      return answer.promise;
    });
    return { answer, started: started.promise };
  }

  it("keeps a reaped handoff unresolved while its callback is pending and accepts the late success", async () => {
    const send = openSend();
    const job = enqueueStructured();
    const attempt = processDueJobs();
    const { dsn } = await send.started;

    reapTimedOutProcessingJobs(new Date(Date.now() + 1000).toISOString(), 0);
    expect(getJobDeliveryStatus(job.id).jobStatus).toBe("delivery_uncertain");
    expect(handoffs()).toMatchObject([{ acceptance: "unresolved", envelope_id: dsn.envid }]);
    expect(smtpDelivery(job.id)).toBeUndefined();

    send.answer.resolve({ accepted: [TO], messageId: "late", rejected: [] });
    await attempt;

    expect(getJobDeliveryStatus(job.id)).toMatchObject({
      jobStatus: "sent",
      recipientOutcomes: [{ address: TO, role: "to", status: "accepted" }],
    });
    expect(handoffs()).toMatchObject([{ acceptance: "accepted", envelope_id: dsn.envid }]);
    expect(smtpDelivery(job.id)).toMatchObject({
      relayAcceptedAt: expect.any(String),
      status: "relay_accepted",
    });
  });

  it("discards the old handoff on a manual retry, so a stale success records nothing", async () => {
    const first = openSend();
    const job = enqueueStructured();
    const firstAttempt = processDueJobs();
    const { dsn: firstDsn } = await first.started;
    reapTimedOutProcessingJobs(new Date(Date.now() + 1000).toISOString(), 0);
    retryJob("system", "systemAdmin", job.id);

    const secondEnvelopeIds = [];
    useTransport(async (message) => {
      secondEnvelopeIds.push(message.dsn.envid);
      // No proof of an early failure: the outcome stays uncertain.
      throw Object.assign(new Error("Connection timed out"), { code: "ETIMEDOUT" });
    });
    await processDueJobs();
    expect(getJobDeliveryStatus(job.id).jobStatus).toBe("delivery_uncertain");
    expect(secondEnvelopeIds).toHaveLength(1);
    expect(secondEnvelopeIds[0]).not.toBe(firstDsn.envid);
    expect(handoffs().map((handoff) => handoff.envelope_id)).toStrictEqual(secondEnvelopeIds);

    first.answer.resolve({ accepted: [TO], messageId: "late", rejected: [] });
    await firstAttempt;

    expect(getJobDeliveryStatus(job.id)).toMatchObject({
      jobStatus: "delivery_uncertain",
      recipientOutcomes: [{ address: TO, role: "to", status: "uncertain" }],
    });
    expect(handoffs()).toMatchObject([
      { acceptance: "unknown", envelope_id: secondEnvelopeIds[0] },
    ]);
    expect(smtpDelivery(job.id)).toBeUndefined();
    // The stale success is kept as a late event only.
    expect(
      getDatabase()
        .prepare("SELECT details_json FROM job_events WHERE job_id = ? ORDER BY rowid DESC")
        .pluck()
        .get(job.id),
    ).toContain('"lateOutcome":"sent"');
  });
});

describe("tracked structured failures", () => {
  it("withholds an envelope ID echoed in the final reply", async () => {
    const peer = await startPeer({ final: (envelopeId) => `451 4.3.0 queue error ${envelopeId}` });
    const { failures } = routeToPeers([[TARGET, peer]]);
    const job = enqueueStructured();
    const processed = await processJob(job.id);
    const envelopeId = /ENVID=(\S+)/u.exec(peer.senders()[0])?.[1];

    expect(envelopeId).toMatch(/^[\da-f]{48}$/u);
    // The echo reached Nodemailer's error, so its absence below is meaningful.
    expect(failures.map((error) => error.message).join("\n")).toContain(envelopeId);
    expect(visibleOutput(job.id, processed)).not.toContain(envelopeId);
    expect(processed.status).toBe("retry_scheduled");
    expect(getJobDeliveryStatus(job.id).recipientOutcomes).toStrictEqual([
      { address: TO, role: "to", smtpCode: 451, status: "deferred" },
    ]);
    expect(handoffs()).toStrictEqual([]);
  });

  it("classifies a timeout after DATA as uncertain on the wire without leaking the envelope ID", async () => {
    const second = await startPeer();
    const peer = await startPeer({
      data: (envelopeId) => `354 go ahead ${envelopeId}`,
      final: "hang",
    });
    const { failures } = routeToPeers([
      [TARGET, { options: { socketTimeout: 300 }, port: peer.port }],
      [FALLBACK_TARGET, second],
    ]);
    const job = enqueueStructured();
    const processed = await processJob(job.id);
    const envelopeId = /ENVID=(\S+)/u.exec(peer.senders()[0])?.[1];

    expect(failures).toHaveLength(1);
    expect(failures[0].code).toBe("ETIMEDOUT");
    expect(peer.messages).toHaveLength(1);
    expect(second.connections).toBe(0);
    expect(processed).toMatchObject({
      errorCode: "handoff_interrupted",
      status: "delivery_uncertain",
    });
    expect(getJobDeliveryStatus(job.id).recipientOutcomes).toStrictEqual([
      { address: TO, role: "to", status: "uncertain" },
    ]);
    expect(visibleOutput(job.id, processed)).not.toContain(envelopeId);
    expect(handoffs()).toMatchObject([{ acceptance: "unknown", envelope_id: envelopeId }]);
    expect(smtpDelivery(job.id)).toBeUndefined();
  });

  it("classifies a raw timeout after DATA whose text echoes the envelope ID as uncertain", async () => {
    // The GREETING_TIMEOUT fallback test above pins the raw-error rule; this one guards redaction.
    let envelopeId = "";
    let sendCalls = 0;
    useTransport(
      async (message) => {
        sendCalls += 1;
        envelopeId = message.dsn.envid;
        throw Object.assign(new Error(`Timeout waiting for reply to ENVID=${envelopeId}`), {
          code: "ETIMEDOUT",
          command: "DATA",
          response: `451 lost ${envelopeId}`,
        });
      },
      [TARGET, FALLBACK_TARGET],
    );
    const job = enqueueStructured();
    const processed = await processJob(job.id);

    expect(envelopeId).toMatch(/^[\da-f]{48}$/u);
    expect(processed).toMatchObject({
      errorCode: "handoff_interrupted",
      status: "delivery_uncertain",
    });
    expect(getJobDeliveryStatus(job.id).recipientOutcomes).toStrictEqual([
      { address: TO, role: "to", status: "uncertain" },
    ]);
    // No fallback after a possible delivery.
    expect(sendCalls).toBe(1);
    expect(handoffs()).toMatchObject([{ acceptance: "unknown", envelope_id: envelopeId }]);
    expect(visibleOutput(job.id, processed)).not.toContain(envelopeId);
  });

  it("separates a refused bounce address from a refused recipient", async () => {
    const senderPeer = await startPeer({ mail: "550 5.7.1 sender refused" });
    routeToPeers([[TARGET, senderPeer]]);
    const senderRefused = enqueueStructured();
    await processJob(senderRefused.id);
    expect(senderPeer.senders()[0]).toMatch(new RegExp(`^MAIL FROM:<${BOUNCE_ADDRESS}> `, "u"));

    const recipientPeer = await startPeer({ rcpt: "550 5.1.1 unknown mailbox" });
    routeToPeers([[TARGET, recipientPeer]]);
    const recipientRefused = enqueueStructured();
    await processJob(recipientRefused.id);
    expect(recipientPeer.senders()[0]).toMatch(new RegExp(`^MAIL FROM:<${BOUNCE_ADDRESS}> `, "u"));

    expect(errorStage(senderRefused.id)).toBe("envelope_sender");
    expect(getJobDeliveryStatus(senderRefused.id)).toMatchObject({
      deliveryStatus: "rejected",
      failureCategory: "relay_rejection",
      jobStatus: "failed",
      recipientOutcomes: [{ address: TO, role: "to", status: "exhausted" }],
    });

    expect(errorStage(recipientRefused.id)).toBeNull();
    expect(getJobDeliveryStatus(recipientRefused.id)).toMatchObject({
      failureCategory: "unknown_recipient",
      jobStatus: "failed",
      providerResponseCode: 550,
      recipientOutcomes: [{ address: TO, role: "to", smtpCode: 550, status: "rejected" }],
    });
    // Both handoffs were definitively rejected.
    expect(handoffs()).toStrictEqual([]);
  });
});
