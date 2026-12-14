import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getDatabase, resetDatabase } from "./db.ts";
import {
  createApplication,
  createApplicationAdmin,
  createApplicationToken,
  enqueueMail,
  getJobRecipientOutcomes,
  resetSmtpTestDependencies,
  setSmtpTestDependencies,
  upsertSmtpConfig,
} from "./service.ts";
import { sendMailPayloadLimits } from "./types.ts";

function createBase64Payload(byteLength) {
  return Buffer.alloc(byteLength, "a").toString("base64");
}

function createSendMailInput(overrides = {}) {
  return {
    attachments: [],
    from: "sender@example.com",
    headers: {},
    html: "<p>Hello</p>",
    messageId: "msg-1",
    subject: "Hello",
    text: "Hello",
    to: "recipient@example.com",
    ...overrides,
  };
}

// Runs an enqueue that must be rejected by the request schema and returns its issues.
function captureIssues(run) {
  try {
    run();
  } catch (error) {
    return (error.issues ?? []).map(({ message, path }) => ({ message, path }));
  }

  throw new Error("Expected the request to be rejected");
}

function createAddresses(prefix, count) {
  return Array.from({ length: count }, (_, index) => `${prefix}${index}@example.com`);
}

function countJobs() {
  return getDatabase().prepare("SELECT COUNT(*) AS count FROM mail_jobs").get().count;
}

describe("send mail payload limits", () => {
  let authToken;
  let tempDir = "";

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "relanto-send-mail-test-"));
    process.env.MAILER_DB_PATH = join(tempDir, "mailer.sqlite");
    process.env.MAILER_SECRET_KEY = "test-mailer-secret-with-at-least-32-chars";
    resetDatabase();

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
      label: "Send token",
      retainAttachmentsDays: 30,
      retainErrorDetailsDays: 30,
      retainFailedJobsDays: 30,
      retainSentJobsDays: 30,
      scopes: ["send", "readStatus"],
    });

    authToken = {
      applicationId: application.id,
      configId: config.id,
      kind: "application",
      scopes: ["send", "readStatus"],
      tokenId: token.id,
    };
  });

  afterEach(() => {
    resetSmtpTestDependencies();
    resetDatabase();
    delete process.env.MAILER_DB_PATH;
    delete process.env.MAILER_SECRET_KEY;
    rmSync(tempDir, { force: true, recursive: true });
  });

  it("accepts payloads at the configured boundaries", () => {
    const input = createSendMailInput({
      attachments: Array.from({ length: sendMailPayloadLimits.maxAttachmentCount }, (_, index) => ({
        contentBase64: createBase64Payload(1024),
        contentDisposition: "attachment",
        contentType: "text/plain",
        filename: `file-${index}.txt`,
      })),
      html: "h".repeat(sendMailPayloadLimits.maxHtmlLength),
      text: "t".repeat(sendMailPayloadLimits.maxTextLength),
    });

    const job = enqueueMail(authToken, input, "queued");

    expect(job.status).toBe("queued");
    expect(job.attachments).toHaveLength(sendMailPayloadLimits.maxAttachmentCount);
  });

  it("accepts payloads without an explicit from address", () => {
    const job = enqueueMail(
      authToken,
      createSendMailInput({
        from: undefined,
        messageId: "msg-default-from",
      }),
      "queued",
    );

    expect(job.from).toBe("sender@example.com");
  });

  it("rejects invalid from addresses", () => {
    expect(() =>
      enqueueMail(
        authToken,
        createSendMailInput({
          from: "invalid-address",
          messageId: "msg-invalid-from",
        }),
        "queued",
      ),
    ).toThrowError("Must be a valid email address");
  });

  it("rejects invalid recipient addresses", () => {
    expect(() =>
      enqueueMail(
        authToken,
        createSendMailInput({
          messageId: "msg-invalid-to",
          to: "invalid-recipient",
        }),
        "queued",
      ),
    ).toThrowError("Must be a valid email address");
  });

  it("rejects subjects with embedded line breaks", () => {
    expect(() =>
      enqueueMail(
        authToken,
        createSendMailInput({
          messageId: "msg-subject-crlf",
          subject: "Hello\r\nBcc: victim@example.com",
        }),
        "queued",
      ),
    ).toThrowError("subject must not contain line breaks");
  });

  it("rejects message ids with embedded line breaks", () => {
    expect(() =>
      enqueueMail(
        authToken,
        createSendMailInput({
          messageId: "msg-crlf\r\nBcc: victim@example.com",
        }),
        "queued",
      ),
    ).toThrowError("messageId must not contain line breaks");
  });

  it("rejects header values with embedded line breaks", () => {
    expect(() =>
      enqueueMail(
        authToken,
        createSendMailInput({
          headers: { "X-Custom": "value\r\nBcc: victim@example.com" },
          messageId: "msg-header-value-crlf",
        }),
        "queued",
      ),
    ).toThrowError("Header names and values must not contain line breaks");
  });

  it("rejects header names with embedded line breaks", () => {
    expect(() =>
      enqueueMail(
        authToken,
        createSendMailInput({
          headers: { "X-Custom\r\nBcc: victim@example.com": "value" },
          messageId: "msg-header-name-crlf",
        }),
        "queued",
      ),
    ).toThrowError("Header names and values must not contain line breaks");
  });

  it("accepts recipients and headers without line breaks", () => {
    const job = enqueueMail(
      authToken,
      createSendMailInput({
        headers: { "X-Custom": "safe-value" },
        messageId: "msg-safe-headers",
        subject: "Safe subject",
        to: "recipient@example.com",
      }),
      "queued",
    );

    expect(job.status).toBe("queued");
    expect(job.to).toBe("recipient@example.com");
  });

  it("rejects HTML bodies above the limit", () => {
    expect(() =>
      enqueueMail(
        authToken,
        createSendMailInput({
          html: "h".repeat(sendMailPayloadLimits.maxHtmlLength + 1),
        }),
        "queued",
      ),
    ).toThrowError(`HTML body must not exceed ${sendMailPayloadLimits.maxHtmlLength} characters`);
  });

  it("rejects text bodies above the limit", () => {
    expect(() =>
      enqueueMail(
        authToken,
        createSendMailInput({
          text: "t".repeat(sendMailPayloadLimits.maxTextLength + 1),
        }),
        "queued",
      ),
    ).toThrowError(`Text body must not exceed ${sendMailPayloadLimits.maxTextLength} characters`);
  });

  it("rejects too many attachments", () => {
    expect(() =>
      enqueueMail(
        authToken,
        createSendMailInput({
          attachments: Array.from(
            { length: sendMailPayloadLimits.maxAttachmentCount + 1 },
            (_, index) => ({
              contentBase64: createBase64Payload(1024),
              contentDisposition: "attachment",
              contentType: "text/plain",
              filename: `file-${index}.txt`,
            }),
          ),
        }),
        "queued",
      ),
    ).toThrowError(`Attachments must not exceed ${sendMailPayloadLimits.maxAttachmentCount} items`);
  });

  it("rejects single attachments above the limit", () => {
    expect(() =>
      enqueueMail(
        authToken,
        createSendMailInput({
          attachments: [
            {
              contentBase64: createBase64Payload(sendMailPayloadLimits.maxAttachmentBytes + 1),
              contentDisposition: "attachment",
              contentType: "application/octet-stream",
              filename: "too-large.bin",
            },
          ],
        }),
        "queued",
      ),
    ).toThrowError(
      `Each attachment must not exceed ${sendMailPayloadLimits.maxAttachmentBytes} bytes`,
    );
  });

  it("rejects total attachment size above the limit", () => {
    const chunkSize = Math.floor(sendMailPayloadLimits.maxTotalAttachmentBytes / 5) + 1;

    expect(() =>
      enqueueMail(
        authToken,
        createSendMailInput({
          attachments: Array.from({ length: 5 }, (_, index) => ({
            contentBase64: createBase64Payload(chunkSize),
            contentDisposition: "attachment",
            contentType: "application/octet-stream",
            filename: `chunk-${index}.bin`,
          })),
        }),
        "queued",
      ),
    ).toThrowError(
      `Attachments must not exceed ${sendMailPayloadLimits.maxTotalAttachmentBytes} bytes in total`,
    );
  });

  describe("structured addressing", () => {
    let createMailerTransport;

    beforeEach(() => {
      // Rejected requests must never reach the transport.
      createMailerTransport = vi.fn();
      setSmtpTestDependencies({ createMailerTransport });
    });

    function expectRejected(overrides, expectedIssue) {
      const before = countJobs();
      const issues = captureIssues(() =>
        enqueueMail(authToken, createSendMailInput(overrides), "queued"),
      );

      expect(issues).toContainEqual(expect.objectContaining(expectedIssue));
      expect(countJobs()).toBe(before);
      expect(createMailerTransport).not.toHaveBeenCalled();
      return issues;
    }

    it("keeps a scalar to request on the scalar path", () => {
      const job = enqueueMail(
        authToken,
        createSendMailInput({ messageId: "msg-scalar" }),
        "queued",
      );

      expect(job.to).toBe("recipient@example.com");
      expect(job.structuredAdmission).toBeUndefined();
      expect(getJobRecipientOutcomes(job.id)).toBeUndefined();
      expect(
        getDatabase()
          .prepare("SELECT addressing_json, recipient_outcomes_json FROM mail_jobs WHERE id = ?")
          .get(job.id),
      ).toStrictEqual({ addressing_json: null, recipient_outcomes_json: null });
    });

    it("accepts an array to with cc, bcc and replyTo and keeps the first to as projection", () => {
      const job = enqueueMail(
        authToken,
        createSendMailInput({
          bcc: ["blind@example.com"],
          cc: ["copy@example.com"],
          messageId: "msg-structured",
          replyTo: "reply@example.com",
          to: ["first@example.com", "second@example.com"],
        }),
        "queued",
      );

      expect(job.to).toBe("first@example.com");
      expect(job.structuredAdmission).toStrictEqual({ created: true });
      expect(getJobRecipientOutcomes(job.id)).toStrictEqual([
        { address: "first@example.com", role: "to", status: "pending" },
        { address: "second@example.com", role: "to", status: "pending" },
        { address: "copy@example.com", role: "cc", status: "pending" },
        { address: "blind@example.com", role: "bcc", status: "pending" },
      ]);
      expect(
        JSON.parse(
          getDatabase().prepare("SELECT addressing_json FROM mail_jobs WHERE id = ?").get(job.id)
            .addressing_json,
        ),
      ).toStrictEqual({
        bccCount: 1,
        cc: ["copy@example.com"],
        replyTo: "reply@example.com",
        to: ["first@example.com", "second@example.com"],
      });
    });

    it("treats a scalar to with replyTo as structured", () => {
      const job = enqueueMail(
        authToken,
        createSendMailInput({ messageId: "msg-reply-to", replyTo: "reply@example.com" }),
        "queued",
      );

      expect(job.structuredAdmission).toStrictEqual({ created: true });
      expect(getJobRecipientOutcomes(job.id)).toStrictEqual([
        { address: "recipient@example.com", role: "to", status: "pending" },
      ]);
    });

    it("accepts empty cc and bcc arrays", () => {
      const job = enqueueMail(
        authToken,
        createSendMailInput({ bcc: [], cc: [], messageId: "msg-empty-lists" }),
        "queued",
      );

      expect(getJobRecipientOutcomes(job.id)).toStrictEqual([
        { address: "recipient@example.com", role: "to", status: "pending" },
      ]);
    });

    it("rejects an empty to array", () => {
      expectRejected({ to: [] }, { path: ["to"] });
    });

    it("reports an invalid entry by field and index", () => {
      expectRejected(
        { to: ["ok@example.com", "broken"] },
        { message: "Must be a valid email address", path: ["to", 1] },
      );
      expectRejected(
        { cc: ["ok@example.com", "ok2@example.com", "broken"] },
        { message: "Must be a valid email address", path: ["cc", 2] },
      );
      expectRejected(
        { bcc: ["broken"] },
        { message: "Must be a valid email address", path: ["bcc", 0] },
      );
      expectRejected(
        { replyTo: "broken" },
        { message: "Must be a valid email address", path: ["replyTo"] },
      );
    });

    it("rejects a scalar to with other structured fields only on the to field", () => {
      expectRejected(
        { replyTo: "reply@example.com", to: "broken" },
        { message: "Must be a valid email address", path: ["to"] },
      );
    });

    it("rejects line breaks in every addressing field before normalization", () => {
      const injected = "victim@example.com\r\nBcc: other@example.com";
      const message = "Must not contain line breaks";

      expectRejected({ to: [injected] }, { message, path: ["to", 0] });
      expectRejected({ to: ["ok@example.com", "a@example.com\n"] }, { message, path: ["to", 1] });
      expectRejected({ cc: [injected] }, { message, path: ["cc", 0] });
      expectRejected({ bcc: ["\rb@example.com"] }, { message, path: ["bcc", 0] });
      expectRejected({ replyTo: injected }, { message, path: ["replyTo"] });
      expectRejected({ cc: ["ok@example.com"], to: "a@example.com\n" }, { message, path: ["to"] });
    });

    it("keeps the scalar line break behavior unchanged", () => {
      expect(() =>
        enqueueMail(
          authToken,
          createSendMailInput({ to: "victim@example.com\r\nBcc: other@example.com" }),
          "queued",
        ),
      ).toThrowError("Must be a valid email address");
    });

    it("accepts exactly 100 recipients and rejects the 101st across all fields", () => {
      const job = enqueueMail(
        authToken,
        createSendMailInput({
          bcc: createAddresses("bcc", 20),
          cc: createAddresses("cc", 30),
          messageId: "msg-limit",
          to: createAddresses("to", 50),
        }),
        "queued",
      );

      expect(getJobRecipientOutcomes(job.id)).toHaveLength(100);

      expectRejected(
        {
          bcc: createAddresses("bcc", 20),
          cc: createAddresses("cc", 31),
          to: createAddresses("to", 50),
        },
        { path: ["bcc", 19] },
      );
      expectRejected({ to: createAddresses("to", 101) }, { path: ["to"] });
      expectRejected({ cc: createAddresses("cc", 101) }, { path: ["cc"] });
      expectRejected({ bcc: createAddresses("bcc", 101) }, { path: ["bcc"] });
    });

    it("counts the limit before deduplication", () => {
      const to = createAddresses("to", 100);

      // 100 distinct addresses are accepted, one duplicate more is already over the limit.
      expectRejected({ cc: [to[0]], to }, { path: ["cc", 0] });

      const duplicated = createAddresses("to", 50);
      const job = enqueueMail(
        authToken,
        createSendMailInput({ cc: duplicated, messageId: "msg-dup-limit", to: duplicated }),
        "queued",
      );

      expect(getJobRecipientOutcomes(job.id)).toHaveLength(50);
    });

    it("rejects a bcc that overlaps to or cc and reports it on bcc with its index", () => {
      expectRejected(
        { bcc: ["blind@example.com", "first@example.com"], to: ["first@example.com"] },
        { path: ["bcc", 1] },
      );
      expectRejected({ bcc: ["copy@example.com"], cc: ["copy@example.com"] }, { path: ["bcc", 0] });
      expectRejected({ bcc: ["recipient@example.com"] }, { path: ["bcc", 0] });
    });

    it("rejects a bcc overlap with a different capitalization", () => {
      expectRejected(
        { bcc: ["blind@example.com", "FIRST@EXAMPLE.COM"], to: ["first@example.com"] },
        { path: ["bcc", 1] },
      );
      expectRejected({ bcc: ["Copy@Example.com"], cc: ["copy@example.com"] }, { path: ["bcc", 0] });
    });

    it("allows a blind copy to the sender or to replyTo", () => {
      const job = enqueueMail(
        authToken,
        createSendMailInput({
          bcc: ["sender@example.com", "reply@example.com"],
          messageId: "msg-bcc-sender",
          replyTo: "reply@example.com",
        }),
        "queued",
      );

      expect(
        getJobRecipientOutcomes(job.id)
          .filter(({ role }) => role === "bcc")
          .map(({ address }) => address),
      ).toStrictEqual(["sender@example.com", "reply@example.com"]);
    });

    it("rejects reserved custom headers in any case on structured requests", () => {
      for (const name of [
        "To",
        "cc",
        "BCC",
        "Reply-To",
        "reply-to",
        "Resent-From",
        "RESENT-BCC",
        "resent-x",
      ]) {
        expectRejected(
          { cc: ["copy@example.com"], headers: { [name]: "x@example.com" } },
          { path: ["headers", name] },
        );
      }

      expectRejected(
        { headers: { Bcc: "x@example.com" }, to: ["a@example.com"] },
        { path: ["headers", "Bcc"] },
      );
      expectRejected(
        { headers: { To: "x@example.com" }, replyTo: "reply@example.com" },
        { path: ["headers", "To"] },
      );
    });

    it("rejects invalid custom header names on structured requests", () => {
      expectRejected(
        { headers: { "B cc": "x@example.com" }, to: ["a@example.com"] },
        { path: ["headers", "B cc"] },
      );
      expectRejected(
        { headers: { "X:Colon": "value" }, replyTo: "reply@example.com" },
        { path: ["headers", "X:Colon"] },
      );
      expectRejected(
        { headers: { "X Space": "value" }, bcc: [] },
        { path: ["headers", "X Space"] },
      );
    });

    it("accepts ordinary custom headers on structured requests", () => {
      const job = enqueueMail(
        authToken,
        createSendMailInput({
          headers: { "List-Unsubscribe": "<mailto:u@example.com>", "X-Custom": "value" },
          messageId: "msg-structured-headers",
          to: ["a@example.com"],
        }),
        "queued",
      );

      expect(job.headers).toStrictEqual({
        "List-Unsubscribe": "<mailto:u@example.com>",
        "X-Custom": "value",
      });
    });

    it("keeps the scalar header behavior unchanged", () => {
      const job = enqueueMail(
        authToken,
        createSendMailInput({
          headers: { Bcc: "x@example.com", "B cc": "y", "Reply-To": "r@example.com" },
          messageId: "msg-scalar-headers",
        }),
        "queued",
      );

      expect(job.headers).toStrictEqual({
        Bcc: "x@example.com",
        "B cc": "y",
        "Reply-To": "r@example.com",
      });
      expect(job.structuredAdmission).toBeUndefined();
    });

    it("collapses duplicates in original order with exact local part and case-insensitive domain", () => {
      const job = enqueueMail(
        authToken,
        createSendMailInput({
          bcc: ["blind@example.com", "blind@EXAMPLE.com", "Blind@example.com"],
          cc: ["Mixed@example.com", "mixed@example.com", "second@example.com", "first@example.com"],
          messageId: "msg-normalize",
          to: ["First@Example.com", "first@example.com", "First@EXAMPLE.COM", "other@example.com"],
        }),
        "queued",
      );

      expect(getJobRecipientOutcomes(job.id)).toStrictEqual([
        { address: "First@Example.com", role: "to", status: "pending" },
        { address: "first@example.com", role: "to", status: "pending" },
        { address: "other@example.com", role: "to", status: "pending" },
        { address: "Mixed@example.com", role: "cc", status: "pending" },
        { address: "mixed@example.com", role: "cc", status: "pending" },
        { address: "second@example.com", role: "cc", status: "pending" },
        { address: "blind@example.com", role: "bcc", status: "pending" },
        { address: "Blind@example.com", role: "bcc", status: "pending" },
      ]);
    });

    it("prefers to over cc for an address listed in both", () => {
      const job = enqueueMail(
        authToken,
        createSendMailInput({
          cc: ["Shared@Example.com", "only-cc@example.com"],
          messageId: "msg-to-over-cc",
          to: ["shared@example.com", "Shared@example.com"],
        }),
        "queued",
      );
      const outcomes = getJobRecipientOutcomes(job.id);

      expect(outcomes.map(({ address, role }) => [address, role])).toStrictEqual([
        ["shared@example.com", "to"],
        ["Shared@example.com", "to"],
        ["only-cc@example.com", "cc"],
      ]);
    });
  });
});
