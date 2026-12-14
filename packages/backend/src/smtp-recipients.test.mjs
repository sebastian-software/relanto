import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createTransport } from "nodemailer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getDatabase, resetDatabase } from "./db.ts";
import { addSuppression, removeSuppression } from "./suppressions.ts";
import {
  authenticateAccessToken,
  createApplication,
  createApplicationAdmin,
  createApplicationToken,
  enqueueMail,
  getJob,
  getJobDeliveryStatus,
  issueClientAccessToken,
  listJobs,
  listJobStatusViews,
  processJob,
  reclaimStuckProcessingJobs,
  resetSmtpTestDependencies,
  retryJob,
  setSmtpTestDependencies,
  upsertSmtpConfig,
} from "./service.ts";

// Wire tests: real Nodemailer talks to a scripted SMTP peer on the loopback interface.
// Only the transport factory is redirected. Host resolution and the check of the resolved
// addresses of the production code stay in place, because the lookup returns public-looking
// addresses that the factory maps onto the local peers.

const TO = "to1@example.com";
const CC = "cc1@example.com";
const BCC = "bcc1@example.com";
const LEAK_MARKER = "LEAKMARKER-relay-text";

function createSendAuthToken() {
  const admin = createApplicationAdmin("system-admin-1", "systemAdmin", { label: "Admin" });
  const application = createApplication("system-admin-1", "systemAdmin", {
    applicationAdminId: admin.id,
    label: "App",
  });

  upsertSmtpConfig(admin.id, "applicationAdmin", {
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
    username: "mailer@example.com",
  });

  const token = createApplicationToken("system-admin-1", "systemAdmin", {
    applicationId: application.id,
    label: "App Token",
    retainAttachmentsDays: 30,
    retainErrorDetailsDays: 30,
    retainFailedJobsDays: 30,
    retainSentJobsDays: 30,
    scopes: ["send"],
  });

  return authenticateAccessToken(
    issueClientAccessToken({ clientId: token.clientId, clientSecret: token.clientSecret })
      .accessToken,
    "send",
  );
}

function enqueueStructuredMail(authToken, overrides = {}) {
  return enqueueMail(
    authToken,
    {
      attachments: [],
      bcc: [BCC],
      cc: [CC],
      from: "sender@example.com",
      headers: { "X-Custom": "kept" },
      html: "<p>Hello</p>",
      messageId: `msg-wire-${Math.random()}`,
      replyTo: "reply@example.com",
      subject: "Subject",
      text: "Hello",
      to: [TO],
      ...overrides,
    },
    "queued",
  );
}

/**
 * Starts a scripted SMTP peer. Commands are answered strictly in the order they arrive, so
 * a pipelined client gets its replies in sequence.
 */
async function startPeer({ pipelining = false, ...script } = {}) {
  const peer = {
    commands: [],
    connections: 0,
    /** Largest number of commands that arrived in one network chunk. */
    maxBatch: 0,
    messages: [],
    script: {
      data: "354 go ahead",
      defaultRcpt: "250 2.1.5 ok",
      final: "250 2.0.0 queued as WIRE1",
      greeting: true,
      mail: "250 2.1.0 ok",
      rcpt: {},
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
    let acceptedRecipients = 0;
    let hasSender = false;

    const reply = (line) => socket.write(`${line}\r\n`);

    const answer = (line) => {
      if (/^(?:EHLO|HELO)\b/iu.test(line)) {
        socket.write(
          ["250-peer", ...(pipelining ? ["250-PIPELINING"] : []), "250 ENHANCEDSTATUSCODES"].join(
            "\r\n",
          ) + "\r\n",
        );
      } else if (line.startsWith("MAIL FROM:")) {
        hasSender = peer.script.mail.startsWith("2");
        reply(peer.script.mail);
      } else if (line.startsWith("RCPT TO:")) {
        const address = /^RCPT TO:<([^>]*)>/u.exec(line)[1].toLowerCase();
        const text = hasSender
          ? (peer.script.rcpt[address] ?? peer.script.defaultRcpt)
          : "503 5.5.1 need MAIL command";

        acceptedRecipients += text.startsWith("2") ? 1 : 0;
        reply(text);
      } else if (line === "DATA") {
        const text =
          hasSender && acceptedRecipients > 0 ? peer.script.data : "554 5.5.1 no valid recipients";

        inData = text.startsWith("354");
        reply(text);
      } else if (line === "QUIT") {
        socket.end("221 bye\r\n");
      } else if (line === "STARTTLS") {
        reply("502 5.5.1 not supported");
      } else {
        reply("250 ok");
      }
    };

    const consume = () => {
      let batch = 0;

      for (;;) {
        if (inData) {
          const end = buffer.indexOf("\r\n.\r\n");

          if (end === -1) {
            return;
          }

          peer.messages.push(buffer.slice(0, end + 2));
          buffer = buffer.slice(end + 5);
          inData = false;

          if (peer.script.final === null) {
            socket.destroy();
            return;
          }

          reply(peer.script.final);
          continue;
        }

        const lineEnd = buffer.indexOf("\r\n");

        if (lineEnd === -1) {
          return;
        }

        const line = buffer.slice(0, lineEnd);

        buffer = buffer.slice(lineEnd + 2);
        peer.commands.push(line);
        batch += 1;
        peer.maxBatch = Math.max(peer.maxBatch, batch);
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
  peer.recipients = (from = 0) =>
    peer.commands
      .slice(from)
      .filter((command) => command.startsWith("RCPT TO:"))
      .map((command) => /^RCPT TO:<([^>]*)>/u.exec(command)[1]);

  return peer;
}

async function findClosedPort() {
  const server = createServer();

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  const { port } = server.address();

  await new Promise((resolve) => server.close(resolve));

  return port;
}

/**
 * Redirects the transport factory onto local peers. The public-looking address a target
 * resolves to selects the peer; everything else of the transport configuration, including
 * the evidence logger, is passed to the real Nodemailer unchanged.
 */
function routeToPeers(routes) {
  const addresses = Object.keys(routes);
  const failures = [];
  const results = [];
  const transcript = [];
  const createMailerTransport = vi.fn((options) => {
    const { auth: _auth, logger, tls: _tls, ...rest } = options;
    // Records what the collector gets to see, then passes every entry on unchanged.
    const recordingLogger =
      logger === undefined
        ? undefined
        : Object.fromEntries(
            Object.entries(logger).map(([name, method]) => [
              name,
              (...args) => {
                transcript.push(args.filter((arg) => typeof arg === "string"));
                return method(...args);
              },
            ]),
          );
    const route = routes[options.host];
    const transport = createTransport({
      ...rest,
      host: "127.0.0.1",
      ignoreTLS: true,
      ...(recordingLogger ? { logger: recordingLogger } : {}),
      port: route.port,
      requireTLS: false,
      secure: false,
      ...route.options,
    });
    const send = transport.sendMail.bind(transport);

    transport.sendMail = (message) =>
      send(message).then(
        (result) => {
          results.push(result);
          return result;
        },
        (error) => {
          failures.push(error);
          throw error;
        },
      );

    return transport;
  });
  const lookupSmtpHost = vi
    .fn()
    .mockResolvedValue(addresses.map((address) => ({ address, family: 4 })));

  setSmtpTestDependencies({ createMailerTransport, lookupSmtpHost });

  return { createMailerTransport, failures, lookupSmtpHost, results, transcript };
}

function readHeaders(rawMessage) {
  return rawMessage.split("\r\n\r\n")[0].replaceAll(/\r\n[\t ]+/gu, " ");
}

function readVisibleLines(rawMessage) {
  return readHeaders(rawMessage)
    .split("\r\n")
    .filter((line) => /^(?:From|To|Cc|Reply-To|Subject|X-Custom):/iu.test(line));
}

function readOutcomes(jobId) {
  return JSON.parse(
    getDatabase()
      .prepare("SELECT recipient_outcomes_json AS json FROM mail_jobs WHERE id = ?")
      .get(jobId).json,
  );
}

function makeDue(jobId) {
  getDatabase()
    .prepare("UPDATE mail_jobs SET next_retry_at = '2000-01-01T00:00:00.000Z' WHERE id = ?")
    .run(jobId);
}

function expectVisibleAddressing(rawMessage) {
  const headers = readHeaders(rawMessage);

  expect(headers).toMatch(/^To: .*to1@example\.com/imu);
  expect(headers).toMatch(/^Cc: .*cc1@example\.com/imu);
  expect(headers).toMatch(/^Reply-To: .*reply@example\.com/imu);
  expect(headers).toMatch(/^X-Custom: kept$/imu);
  expect(headers).not.toMatch(/^Bcc:/imu);
  expect(headers.toLowerCase()).not.toContain(BCC);
}

describe.each([
  { label: "without PIPELINING", pipelining: false },
  { label: "with PIPELINING", pipelining: true },
])("SMTP wire behavior of structured recipients $label", ({ pipelining }) => {
  let authToken = null;
  let peers = [];
  let tempDir = "";

  async function startTrackedPeer(script = {}) {
    const peer = await startPeer({ pipelining, ...script });

    peers.push(peer);
    return peer;
  }

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "relanto-smtp-wire-test-"));
    process.env.MAILER_DB_PATH = join(tempDir, "mailer.sqlite");
    process.env.MAILER_SECRET_KEY = "test-mailer-secret-with-at-least-32-chars";
    resetDatabase();
    authToken = createSendAuthToken();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    resetSmtpTestDependencies();
    await Promise.all(peers.map((peer) => peer.close()));
    peers = [];
    resetDatabase();
    delete process.env.MAILER_DB_PATH;
    delete process.env.MAILER_SECRET_KEY;
    rmSync(tempDir, { force: true, recursive: true });
  });

  describe("envelope and MIME", () => {
    it("puts to, cc and bcc into the envelope and keeps bcc out of every header", async () => {
      const peer = await startTrackedPeer();

      routeToPeers({ "203.0.114.10": peer });

      const job = enqueueStructuredMail(authToken);
      const processed = await processJob(job.id);

      expect(processed.status).toBe("sent");
      expect(peer.recipients()).toStrictEqual([TO, CC, BCC]);
      expect(peer.commands).toContain("MAIL FROM:<sender@example.com>");
      expect(peer.messages).toHaveLength(1);
      expectVisibleAddressing(peer.messages[0]);
      // The envelope and DATA only arrive in one chunk when PIPELINING is in use.
      expect(peer.maxBatch > 1).toBe(pipelining);
      expect(readOutcomes(job.id).map(({ status }) => status)).toStrictEqual([
        "accepted",
        "accepted",
        "accepted",
      ]);
    });

    it("sends only the deferred subset on a retry while the visible headers stay unchanged", async () => {
      const peer = await startTrackedPeer({
        rcpt: { [BCC]: "550 5.1.1 unknown mailbox", [CC]: "450 4.2.0 try later" },
      });

      routeToPeers({ "203.0.114.10": peer });

      const job = enqueueStructuredMail(authToken);
      const first = await processJob(job.id);

      expect(first.status).toBe("retry_scheduled");
      expect(peer.recipients()).toStrictEqual([TO, CC, BCC]);
      expectVisibleAddressing(peer.messages[0]);

      const commandsBeforeRetry = peer.commands.length;

      peer.script.rcpt = {};
      makeDue(job.id);

      const second = await processJob(job.id);

      expect(peer.recipients(commandsBeforeRetry)).toStrictEqual([CC]);
      expect(peer.messages).toHaveLength(2);
      // Same visible addressing, although only one address is in the envelope.
      expectVisibleAddressing(peer.messages[1]);
      expect(readVisibleLines(peer.messages[1])).toStrictEqual(readVisibleLines(peer.messages[0]));
      // The rejected blind recipient keeps the job from being fully delivered.
      expect(second.status).toBe("failed");
      expect(readOutcomes(job.id)).toStrictEqual([
        { address: TO, role: "to", status: "accepted" },
        { address: CC, role: "cc", status: "accepted" },
        { address: BCC, role: "bcc", smtpCode: 550, status: "rejected" },
      ]);
    });

    it("filters a suppressed Bcc recipient while preserving the original visible addressing", async () => {
      const peer = await startTrackedPeer();
      routeToPeers({ "203.0.114.10": peer });
      const job = enqueueStructuredMail(authToken);
      addSuppression({ email: BCC.replace("example.com", "EXAMPLE.COM"), reason: "Manual" });

      const processed = await processJob(job.id);

      expect(processed.status).toBe("failed");
      expect(processed.errorCode).toBe("recipient_suppressed");
      expect(peer.recipients()).toStrictEqual([TO, CC]);
      expectVisibleAddressing(peer.messages[0]);
      expect(readOutcomes(job.id)).toContainEqual({
        address: BCC,
        role: "bcc",
        status: "suppressed",
      });
    });

    it("retries just the newly unsuppressed recipient of a legacy envelope", async () => {
      const peer = await startTrackedPeer();
      routeToPeers({ "203.0.114.10": peer });
      const job = enqueueStructuredMail(authToken, {
        bcc: undefined,
        cc: undefined,
        headers: { Bcc: BCC },
        replyTo: undefined,
        to: TO,
      });
      const suppression = addSuppression({ email: BCC, reason: "Manual" });
      await processJob(job.id);
      expect(peer.recipients()).toStrictEqual([TO]);
      expect(readHeaders(peer.messages[0])).not.toContain(BCC);
      expect(readOutcomes(job.id)).toContainEqual({
        address: BCC,
        role: "bcc",
        status: "suppressed",
      });

      removeSuppression(suppression.id);
      const commandsBeforeRetry = peer.commands.length;
      retryJob("system", "systemAdmin", job.id);
      const retried = await processJob(job.id);

      expect(peer.recipients(commandsBeforeRetry)).toStrictEqual([BCC]);
      expect(retried.status).toBe("sent");
    });

    it("keeps a legacy blocked recipient suppressed through handoff recovery and a late acceptance", async () => {
      const started = Promise.withResolvers();
      const answered = Promise.withResolvers();
      setSmtpTestDependencies({
        lookupSmtpHost: async () => [{ address: "203.0.114.10", family: 4 }],
        createMailerTransport: () => ({
          close: () => {},
          sendMail: (message) => {
            started.resolve(message);
            return answered.promise;
          },
        }),
      });
      const job = enqueueStructuredMail(authToken, {
        bcc: undefined,
        cc: undefined,
        headers: { Bcc: BCC },
        replyTo: undefined,
        to: TO,
      });
      addSuppression({ email: BCC, reason: "Manual" });
      const delivery = processJob(job.id);
      const message = await started.promise;
      expect(message.envelope.to).toStrictEqual([TO]);

      reclaimStuckProcessingJobs();
      expect(getJob(job.id).status).toBe("delivery_uncertain");
      expect(readOutcomes(job.id)).toStrictEqual([
        { address: BCC, role: "bcc", status: "suppressed" },
        { address: TO, role: "to", status: "uncertain" },
      ]);

      answered.resolve({ accepted: [TO], messageId: "late" });
      await delivery;
      expect(getJob(job.id)).toMatchObject({ errorCode: "recipient_suppressed", status: "failed" });
      expect(readOutcomes(job.id)).toStrictEqual([
        { address: BCC, role: "bcc", status: "suppressed" },
        { address: TO, role: "to", status: "accepted" },
      ]);
    });

    it("keeps the production address check in place", async () => {
      const peer = await startTrackedPeer();
      const { createMailerTransport } = routeToPeers({ "127.0.0.1": peer });
      const job = enqueueStructuredMail(authToken);

      const processed = await processJob(job.id);

      expect(processed.status).not.toBe("sent");
      expect(createMailerTransport).not.toHaveBeenCalled();
      expect(peer.connections).toBe(0);
    });
  });

  describe("RCPT replies", () => {
    it("keeps accepted, deferred and rejected recipients apart", async () => {
      const peer = await startTrackedPeer({
        rcpt: { [BCC]: "550 5.1.1 unknown mailbox", [CC]: "450 4.2.0 try later" },
      });

      routeToPeers({ "203.0.114.10": peer });

      const job = enqueueStructuredMail(authToken);
      const processed = await processJob(job.id);

      expect(processed.status).toBe("retry_scheduled");
      expect(readOutcomes(job.id)).toStrictEqual([
        { address: TO, role: "to", status: "accepted" },
        { address: CC, role: "cc", smtpCode: 450, status: "deferred" },
        { address: BCC, role: "bcc", smtpCode: 550, status: "rejected" },
      ]);
      expect(getJobDeliveryStatus(job.id).providerResponseCode).toBeUndefined();
    });

    it("defers recipients beyond a relay limit reported as 552", async () => {
      const peer = await startTrackedPeer({
        rcpt: { [BCC]: "552 5.5.3 too many recipients", [CC]: "552 5.5.3 too many recipients" },
      });

      routeToPeers({ "203.0.114.10": peer });

      const job = enqueueStructuredMail(authToken);
      const processed = await processJob(job.id);

      expect(processed.status).toBe("retry_scheduled");
      expect(readOutcomes(job.id)).toStrictEqual([
        { address: TO, role: "to", status: "accepted" },
        { address: CC, role: "cc", smtpCode: 552, status: "deferred" },
        { address: BCC, role: "bcc", smtpCode: 552, status: "deferred" },
      ]);
    });

    it("rejects a 552 permanently when no recipient was admitted", async () => {
      const full = "552 5.2.2 mailbox full";
      const peer = await startTrackedPeer({ rcpt: { [BCC]: full, [CC]: full, [TO]: full } });

      routeToPeers({ "203.0.114.10": peer });

      const job = enqueueStructuredMail(authToken);
      const processed = await processJob(job.id);

      expect(processed.status).toBe("failed");
      expect(readOutcomes(job.id).map(({ status }) => status)).toStrictEqual([
        "rejected",
        "rejected",
        "rejected",
      ]);
    });

    it("classifies every recipient from its own reply when all recipients are refused", async () => {
      const peer = await startTrackedPeer({
        rcpt: {
          [BCC]: "550 5.1.1 unknown mailbox",
          [CC]: "451 4.3.0 local error",
          [TO]: "554 5.7.1 refused",
        },
      });

      routeToPeers({ "203.0.114.10": peer });

      const job = enqueueStructuredMail(authToken);
      const processed = await processJob(job.id);

      expect(processed.status).toBe("retry_scheduled");
      expect(peer.messages).toHaveLength(0);
      expect(readOutcomes(job.id)).toStrictEqual([
        { address: TO, role: "to", smtpCode: 554, status: "rejected" },
        { address: CC, role: "cc", smtpCode: 451, status: "deferred" },
        { address: BCC, role: "bcc", smtpCode: 550, status: "rejected" },
      ]);
    });
  });

  describe("definitive DATA rejection after mixed RCPT replies", () => {
    const rcpt = { [BCC]: "550 5.1.1 unknown mailbox", [CC]: "450 4.2.0 try later" };

    it("fails the admitted recipient permanently on a 5xx reply to the message", async () => {
      const peer = await startTrackedPeer({ final: "554 5.7.1 message refused", rcpt });

      routeToPeers({ "203.0.114.10": peer });

      const job = enqueueStructuredMail(authToken);
      const processed = await processJob(job.id);

      expect(peer.messages).toHaveLength(1);
      expect(readOutcomes(job.id)).toStrictEqual([
        { address: TO, role: "to", smtpCode: 554, status: "rejected" },
        { address: CC, role: "cc", smtpCode: 450, status: "deferred" },
        { address: BCC, role: "bcc", smtpCode: 550, status: "rejected" },
      ]);
      // The RCPT decisions survive the final rejection; only the deferred one is retried.
      expect(processed.status).toBe("retry_scheduled");
    });

    it("defers the admitted recipient on a 4xx reply to the message", async () => {
      const peer = await startTrackedPeer({ final: "451 4.3.0 try again", rcpt });

      routeToPeers({ "203.0.114.10": peer });

      const job = enqueueStructuredMail(authToken);
      const processed = await processJob(job.id);

      expect(processed.status).toBe("retry_scheduled");
      expect(readOutcomes(job.id)).toStrictEqual([
        { address: TO, role: "to", smtpCode: 451, status: "deferred" },
        { address: CC, role: "cc", smtpCode: 450, status: "deferred" },
        { address: BCC, role: "bcc", smtpCode: 550, status: "rejected" },
      ]);

      const commandsBeforeRetry = peer.commands.length;

      peer.script = { ...peer.script, final: "250 2.0.0 queued", rcpt: {} };
      makeDue(job.id);
      await processJob(job.id);

      expect(peer.recipients(commandsBeforeRetry)).toStrictEqual([TO, CC]);
    });

    it("keeps the RCPT replies when the relay refuses the DATA command itself", async () => {
      const peer = await startTrackedPeer({ data: "554 5.5.1 transaction failed", rcpt });

      routeToPeers({ "203.0.114.10": peer });

      const job = enqueueStructuredMail(authToken);
      const processed = await processJob(job.id);

      expect(peer.messages).toHaveLength(0);
      expect(processed.status).toBe("retry_scheduled");
      expect(readOutcomes(job.id)).toStrictEqual([
        { address: TO, role: "to", smtpCode: 554, status: "rejected" },
        { address: CC, role: "cc", smtpCode: 450, status: "deferred" },
        { address: BCC, role: "bcc", smtpCode: 550, status: "rejected" },
      ]);
    });

    it("defers the admitted recipient when the relay refuses DATA temporarily", async () => {
      const peer = await startTrackedPeer({ data: "451 4.3.0 try again", rcpt });

      routeToPeers({ "203.0.114.10": peer });

      const job = enqueueStructuredMail(authToken);

      await processJob(job.id);

      expect(readOutcomes(job.id).map(({ smtpCode, status }) => [status, smtpCode])).toStrictEqual([
        ["deferred", 451],
        ["deferred", 450],
        ["rejected", 550],
      ]);
    });
  });

  describe("lost final reply after DATA", () => {
    it("keeps RCPT refusals, marks the rest uncertain and never sends to a second target", async () => {
      const first = await startTrackedPeer({
        final: null,
        rcpt: { [BCC]: "550 5.1.1 unknown mailbox", [CC]: "450 4.2.0 try later" },
      });
      const second = await startTrackedPeer();
      const { failures } = routeToPeers({ "203.0.114.10": first, "203.0.114.11": second });

      const job = enqueueStructuredMail(authToken);
      const processed = await processJob(job.id);

      // Precondition of the plan: Nodemailer 10 labels the lost reply as a connection error.
      expect(failures).toHaveLength(1);
      expect(failures[0].command).toBe("CONN");
      expect(first.messages).toHaveLength(1);
      expect(second.connections).toBe(0);
      expect(processed.status).toBe("delivery_uncertain");
      expect(processed.errorCode).toBe("handoff_interrupted");
      expect(processed.nextRetryAt).toBeUndefined();
      expect(readOutcomes(job.id)).toStrictEqual([
        { address: TO, role: "to", status: "uncertain" },
        { address: CC, role: "cc", smtpCode: 450, status: "exhausted" },
        { address: BCC, role: "bcc", smtpCode: 550, status: "rejected" },
      ]);
    });

    it("marks every recipient uncertain when all of them were admitted", async () => {
      const first = await startTrackedPeer({ final: null });
      const second = await startTrackedPeer();

      routeToPeers({ "203.0.114.10": first, "203.0.114.11": second });

      const job = enqueueStructuredMail(authToken);
      const processed = await processJob(job.id);

      expect(second.connections).toBe(0);
      expect(processed.status).toBe("delivery_uncertain");
      expect(readOutcomes(job.id).map(({ status }) => status)).toStrictEqual([
        "uncertain",
        "uncertain",
        "uncertain",
      ]);
    });

    it("lets a manual retry resend only the unaccepted recipients", async () => {
      const first = await startTrackedPeer({
        final: null,
        rcpt: { [BCC]: "550 5.1.1 unknown mailbox" },
      });

      routeToPeers({ "203.0.114.10": first });

      const job = enqueueStructuredMail(authToken);

      await processJob(job.id);
      expect(getJob(job.id).status).toBe("delivery_uncertain");

      first.script = { ...first.script, final: "250 2.0.0 queued", rcpt: {} };

      const commandsBeforeRetry = first.commands.length;

      retryJob("system-admin-1", "systemAdmin", job.id);
      await processJob(job.id);

      expect(first.recipients(commandsBeforeRetry)).toStrictEqual([TO, CC, BCC]);
      expect(getJob(job.id).status).toBe("sent");
    });
  });

  describe("failures before any recipient reply", () => {
    it("falls back to the next target after a refused connection", async () => {
      const closedPort = await findClosedPort();
      const second = await startTrackedPeer();
      const { failures } = routeToPeers({
        "203.0.114.10": { port: closedPort },
        "203.0.114.11": second,
      });

      const job = enqueueStructuredMail(authToken);
      const processed = await processJob(job.id);

      expect(failures).toHaveLength(1);
      expect(failures[0].originalCode).toBe("ECONNREFUSED");
      expect(processed.status).toBe("sent");
      expect(second.recipients()).toStrictEqual([TO, CC, BCC]);
      expectVisibleAddressing(second.messages[0]);
    });

    it("does not try the next target when STARTTLS is required but missing", async () => {
      const first = await startTrackedPeer();
      const second = await startTrackedPeer();

      routeToPeers({
        "203.0.114.10": { options: { ignoreTLS: false, requireTLS: true }, port: first.port },
        "203.0.114.11": second,
      });

      const job = enqueueStructuredMail(authToken);
      const processed = await processJob(job.id);

      expect(processed.status).toBe("failed");
      expect(processed.errorCategory).toBe("tls");
      expect(first.recipients()).toStrictEqual([]);
      expect(second.commands).toStrictEqual([]);
      expect(readOutcomes(job.id).map(({ status }) => status)).toStrictEqual([
        "exhausted",
        "exhausted",
        "exhausted",
      ]);
    });

    it("falls back to the next target after a greeting timeout", async () => {
      const silent = await startTrackedPeer({ greeting: false });
      const second = await startTrackedPeer();
      const { failures } = routeToPeers({
        "203.0.114.10": { options: { greetingTimeout: 300 }, port: silent.port },
        "203.0.114.11": second,
      });

      const job = enqueueStructuredMail(authToken);
      const processed = await processJob(job.id);

      expect(failures[0].timeoutType).toBe("GREETING_TIMEOUT");
      expect(silent.commands).toStrictEqual([]);
      expect(processed.status).toBe("sent");
      expect(second.messages).toHaveLength(1);
    });

    it("keeps the recipients eligible after a transient MAIL FROM refusal", async () => {
      const peer = await startTrackedPeer({ mail: "451 4.3.0 sender temporarily refused" });

      routeToPeers({ "203.0.114.10": peer });

      const job = enqueueStructuredMail(authToken);
      const processed = await processJob(job.id);

      expect(processed.status).toBe("retry_scheduled");
      expect(peer.messages).toHaveLength(0);
      expect(readOutcomes(job.id)).toStrictEqual([
        { address: TO, role: "to", status: "pending" },
        { address: CC, role: "cc", status: "pending" },
        { address: BCC, role: "bcc", status: "pending" },
      ]);
    });

    it("exhausts the recipients at once after a permanent MAIL FROM refusal", async () => {
      const peer = await startTrackedPeer({ mail: "550 5.7.1 sender refused" });

      routeToPeers({ "203.0.114.10": peer });

      const job = enqueueStructuredMail(authToken);
      const processed = await processJob(job.id);

      expect(processed.status).toBe("failed");
      expect(readOutcomes(job.id)).toStrictEqual([
        { address: TO, role: "to", status: "exhausted" },
        { address: CC, role: "cc", status: "exhausted" },
        { address: BCC, role: "bcc", status: "exhausted" },
      ]);
    });
  });

  describe("relay reply text", () => {
    function collectObservableOutput(jobId) {
      const database = getDatabase();
      const { addressing_json, delivery_attempt_recipients_json, recipient_outcomes_json, ...row } =
        database.prepare("SELECT * FROM mail_jobs WHERE id = ?").get(jobId);

      return {
        audit: database.prepare("SELECT * FROM audit_logs").all(),
        events: database.prepare("SELECT * FROM job_events WHERE job_id = ?").all(jobId),
        logs: [console.log, console.info, console.warn, console.error].flatMap((method) =>
          vi.isMockFunction(method) ? method.mock.calls : [],
        ),
        row,
        views: [getJob(jobId), listJobs(), listJobStatusViews()],
        // The authorized projection names the recipients, but must not carry relay text.
        status: getJobDeliveryStatus(jobId),
      };
    }

    const scenarios = [
      {
        label: "mixed RCPT replies",
        script: {
          rcpt: {
            [BCC]: `550 5.1.1 <${BCC}> ${LEAK_MARKER} unknown`,
            [CC]: `450 4.2.0 <${BCC}> ${LEAK_MARKER} greylisted`,
          },
        },
      },
      {
        label: "a final DATA rejection",
        script: {
          final: `554 5.7.1 <${BCC}> ${LEAK_MARKER} spam`,
          rcpt: { [BCC]: `550 5.1.1 <${BCC}> ${LEAK_MARKER}` },
        },
      },
      {
        label: "a refused DATA command",
        script: { data: `554 5.5.1 <${BCC}> ${LEAK_MARKER}` },
      },
      {
        label: "a refused sender",
        script: { mail: `550 5.7.1 <${BCC}> ${LEAK_MARKER}` },
      },
      {
        label: "a lost final reply",
        script: { final: null, rcpt: { [BCC]: `550 5.1.1 <${BCC}> ${LEAK_MARKER}` } },
      },
    ];

    it.each(scenarios)(
      "never reaches logs, events, audit entries or job views with $label",
      async ({ script }) => {
        const peer = await startTrackedPeer(script);

        const { failures, results, transcript } = routeToPeers({ "203.0.114.10": peer });

        const job = enqueueStructuredMail(authToken);

        await processJob(job.id);

        // The relay text did reach Nodemailer or its transaction log, so absence below is
        // meaningful.
        expect(JSON.stringify({ failures, results, transcript })).toContain(LEAK_MARKER);

        const observable = collectObservableOutput(job.id);
        const { status, ...general } = observable;
        const text = JSON.stringify(general);

        expect(observable.events.length).toBeGreaterThan(0);
        expect(observable.logs.length).toBeGreaterThan(0);
        expect(text).not.toContain(LEAK_MARKER);
        expect(text.toLowerCase()).not.toContain(BCC);
        expect(JSON.stringify(status)).not.toContain(LEAK_MARKER);
      },
    );
  });
});
