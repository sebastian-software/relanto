import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { getDatabase, resetDatabase } from "./db.ts";
import {
  createApplication,
  createApplicationAdmin,
  createApplicationToken,
  enqueueMail,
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

function countMailJobs() {
  return getDatabase().prepare("SELECT COUNT(*) AS count FROM mail_jobs").get().count;
}

function captureError(action) {
  try {
    action();
  } catch (error) {
    return error;
  }

  throw new Error("Expected the action to throw");
}

// A table-based newsletter in the style of common mail builders, close to the HTML limit.
function createLargeNewsletterHtml() {
  const rowCount = 1_150;
  const rows = Array.from(
    { length: rowCount },
    (_, index) =>
      `<tr><td align="left" style="padding:0 0 12px 0;font-family:Arial,sans-serif;font-size:14px"><p style="margin:0">${
        index === 0
          ? "NEWSLETTER-START"
          : index === rowCount - 1
            ? "NEWSLETTER-END"
            : `Item ${index}`
      } with a short description of the offer.</p></td></tr>`,
  ).join("");

  return `<table width="600" cellpadding="0" cellspacing="0"><tr><td><table width="100%">${rows}</table></td></tr></table>`;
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
  describe("derived plain text", () => {
    it("trims supplied text and prefers it over conversion, even if the HTML cannot be converted", () => {
      const job = enqueueMail(
        authToken,
        createSendMailInput({ html: "<p> </p>", messageId: "msg-supplied", text: "  Supplied\n" }),
        "queued",
      );

      expect(job.text).toBe("Supplied");
    });

    it("derives and stores text for HTML-only requests", () => {
      const job = enqueueMail(
        authToken,
        createSendMailInput({
          html: "<p>Hello &amp; welcome</p>",
          messageId: "msg-derived",
          text: undefined,
        }),
        "queued",
      );

      expect(job.text).toBe("Hello & welcome");
      expect(
        getDatabase().prepare("SELECT text_body FROM mail_jobs WHERE id = ?").get(job.id),
      ).toStrictEqual({ text_body: "Hello & welcome" });
    });

    it.each([
      ["null", null],
      ["an empty string", ""],
      ["whitespace only", " \n\t "],
    ])("rejects explicit text that is %s", (_name, text) => {
      const error = captureError(() =>
        enqueueMail(authToken, createSendMailInput({ messageId: "msg-bad-text", text }), "queued"),
      );

      expect(error.issues[0].path).toStrictEqual(["text"]);
      expect(error.issues[0].message).toBe("text must be a nonempty string or be omitted");
      expect(countMailJobs()).toBe(0);
    });

    it("rejects oversized explicit text at the text path", () => {
      const error = captureError(() =>
        enqueueMail(
          authToken,
          createSendMailInput({ text: "t".repeat(sendMailPayloadLimits.maxTextLength + 1) }),
          "queued",
        ),
      );

      expect(error.issues[0].path).toStrictEqual(["text"]);
      expect(countMailJobs()).toBe(0);
    });

    it.each([
      ["no readable content", "<p> </p><script>alert(1)</script><!-- note -->"],
      ["only a tracking pixel", '<img src="https://example.com/pixel.gif" width="1" height="1">'],
      [
        "derived text above the limit",
        `<p>${"a".repeat(sendMailPayloadLimits.maxTextLength + 1)}</p>`,
      ],
      ["nesting that is too deep", `${"<div>".repeat(300)}content${"</div>".repeat(300)}`],
      [
        "unclosed tags followed by unmatched closing tags",
        `${"<div>".repeat(30_000)}content${"</span>".repeat(7_000)}`,
      ],
    ])("rejects HTML-only requests with %s and stores no job", (_name, html) => {
      expect(html.length).toBeLessThanOrEqual(sendMailPayloadLimits.maxHtmlLength);

      const error = captureError(() =>
        enqueueMail(
          authToken,
          createSendMailInput({ html, messageId: "msg-unconvertible", text: undefined }),
          "queued",
        ),
      );

      expect(error.issues[0].path).toStrictEqual(["text"]);
      expect(error.issues[0].message).toContain("supply text explicitly");
      expect(countMailJobs()).toBe(0);
    });

    it("converts a table-based newsletter near the HTML limit", () => {
      const html = createLargeNewsletterHtml();
      expect(html.length).toBeGreaterThan(190_000);
      expect(html.length).toBeLessThanOrEqual(sendMailPayloadLimits.maxHtmlLength);

      const job = enqueueMail(
        authToken,
        createSendMailInput({ html, messageId: "msg-newsletter", text: undefined }),
        "queued",
      );

      expect(job.text.length).toBeLessThan(sendMailPayloadLimits.maxTextLength);
      expect(job.text).toContain("NEWSLETTER-START with a short description of the offer.");
      expect(job.text).toContain("Item 575 with a short description of the offer.");
      expect(job.text).toContain("NEWSLETTER-END with a short description of the offer.");
    });

    function deriveText(html) {
      return enqueueMail(
        authToken,
        createSendMailInput({ html, messageId: "msg-structure", text: undefined }),
        "queued",
      ).text;
    }

    function getLines(text) {
      return text.split("\n").map((line) => line.trim());
    }

    it.each([
      [
        "Roman numbering from zero",
        '<ol type="i" start="0"><li>Zero</li><li>One</li></ol>',
        ["0. Zero", "1. One"],
      ],
      [
        "letter numbering from a negative start",
        '<ol type="a" start="-3"><li>Minus three</li><li>Minus two</li></ol>',
        ["-3. Minus three", "-2. Minus two"],
      ],
      [
        "Roman numbering beyond 3999",
        `<ol type="I" start="3995">${Array.from(
          { length: 10 },
          (_, index) => `<li>Item ${index + 1}</li>`,
        ).join("")}</ol>`,
        Array.from({ length: 10 }, (_, index) => `${3995 + index}. Item ${index + 1}`),
      ],
      [
        "a start that is not a number",
        '<ol start="abc"><li>First</li><li>Second</li></ol>',
        ["1. First", "2. Second"],
      ],
      [
        "Roman numbering within range",
        '<ol type="i" start="3"><li>Third</li><li>Fourth</li></ol>',
        // Markers are padded to the width of the longest one.
        ["iii. Third", "iv.  Fourth"],
      ],
    ])("converts an ordered list with %s", (_name, html, expectedLines) => {
      expect(getLines(deriveText(html))).toStrictEqual(expectedLines);
    });

    it("prefixes quoted lines", () => {
      const text = deriveText(
        "<p>Before</p><blockquote><p>Quoted line</p><p>Second line</p></blockquote><p>After</p>",
      );

      expect(text.split("\n")).toStrictEqual([
        "Before",
        "",
        "> Quoted line",
        "> ",
        "> Second line",
        "",
        "After",
      ]);
    });

    it("keeps markers and indentation of nested lists", () => {
      const text = deriveText(
        "<ul><li>Outer<ol><li>Inner one</li><li>Inner two</li></ol></li><li>Last</li></ul>",
      );

      expect(getLines(text)).toStrictEqual(["* Outer", "1. Inner one", "2. Inner two", "* Last"]);
      expect(text).toMatch(/^ +1\. Inner one$/mu);
    });

    // Every level prefixes each of the 1,000 lines, so 100 levels yield about 200,000
    // characters from HTML that nests well within the depth limit.
    it.each([
      ["quotes", "<blockquote>", "</blockquote>"],
      ["unordered lists", "<ul><li>", "</li></ul>"],
      ["ordered lists", "<ol><li>", "</li></ol>"],
    ])("rejects nested %s whose markers exceed the text limit", (_name, open, close) => {
      const lines = Array.from({ length: 1_000 }, () => "x").join("<br>");
      const html = `${open.repeat(100)}${lines}${close.repeat(100)}`;
      expect(html.length).toBeLessThanOrEqual(sendMailPayloadLimits.maxHtmlLength);
      expect(lines.length).toBeLessThan(sendMailPayloadLimits.maxTextLength);

      const error = captureError(() =>
        enqueueMail(
          authToken,
          createSendMailInput({ html, messageId: "msg-growth", text: undefined }),
          "queued",
        ),
      );

      expect(error.issues[0].path).toStrictEqual(["text"]);
      // The per-level check stops the growth before the final length check runs.
      expect(error.issues[0].message).toBe(
        `text could not be generated from html: a nested list or quote exceeds ${sendMailPayloadLimits.maxTextLength} characters; supply text explicitly`,
      );
      expect(countMailJobs()).toBe(0);
    });

    // The converter marks skipped content with this sentinel. Planting it in the input
    // exercises the rejection, because the pinned limits never make the converter skip.
    const truncationSentinel = `${String.fromCodePoint(0xe000)}relanto-html-to-text-truncated${String.fromCodePoint(0xe000)}`;

    it("rejects derived text that contains the truncation sentinel", () => {
      const error = captureError(() =>
        enqueueMail(
          authToken,
          createSendMailInput({
            html: `<p>Before ${truncationSentinel} after</p>`,
            messageId: "msg-sentinel",
            text: undefined,
          }),
          "queued",
        ),
      );

      expect(error.issues[0].path).toStrictEqual(["text"]);
      expect(error.issues[0].message).toBe(
        "text could not be generated from html: the converter skipped content; supply text explicitly",
      );
      expect(countMailJobs()).toBe(0);
    });

    it("accepts ordinary text that contains the sentinel phrase", () => {
      expect(deriveText("<p>relanto-html-to-text-truncated</p>")).toBe(
        "relanto-html-to-text-truncated",
      );
    });
  });

  describe("idempotent replays", () => {
    it("returns the original job and stored text even if the replacement HTML cannot be converted", () => {
      const first = enqueueMail(
        authToken,
        createSendMailInput({
          html: "<p>Original body</p>",
          idempotencyKey: "replay-1",
          messageId: "msg-replay-1",
          text: undefined,
        }),
        "queued",
      );

      const replay = enqueueMail(
        authToken,
        createSendMailInput({
          html: "<p> </p>",
          idempotencyKey: "replay-1",
          messageId: "msg-replay-2",
          text: undefined,
        }),
        "queued",
      );

      expect(first.text).toBe("Original body");
      expect(replay.id).toBe(first.id);
      expect(replay.text).toBe("Original body");
      expect(countMailJobs()).toBe(1);
    });

    it("still validates explicit text on a replay", () => {
      enqueueMail(
        authToken,
        createSendMailInput({ idempotencyKey: "replay-2", messageId: "msg-replay-3" }),
        "queued",
      );

      const error = captureError(() =>
        enqueueMail(
          authToken,
          createSendMailInput({ idempotencyKey: "replay-2", messageId: "msg-replay-4", text: " " }),
          "queued",
        ),
      );

      expect(error.issues[0].path).toStrictEqual(["text"]);
      expect(countMailJobs()).toBe(1);
    });
  });
});
