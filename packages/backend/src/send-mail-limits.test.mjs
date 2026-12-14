import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  acquireAttachmentDownloadSlot,
  AttachmentDownloadError,
  resetAttachmentDownloadTestDependencies,
  setAttachmentDownloadTestDependencies,
} from "./attachment-download.ts";
import { getDatabase, resetDatabase } from "./db.ts";
import {
  createApplication,
  createApplicationAdmin,
  createApplicationToken,
  enqueueMail,
  getJobRecipientOutcomes,
  resetSmtpTestDependencies,
  setSmtpTestDependencies,
  submitMail,
  upsertSmtpConfig,
} from "./service.ts";
import {
  isAttachmentInputIssue,
  parseSendMailRequest,
  sendMailInputSchema,
  sendMailPayloadLimits,
} from "./types.ts";

const PUBLIC_ADDRESS = "93.184.216.34";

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

// Fakes for the two outbound boundaries of URL attachments: DNS and the HTTPS transport.
function createFakeRequest(createResponse) {
  const request = new EventEmitter();

  request.destroyed = false;
  request.destroy = () => {
    request.destroyed = true;

    return request;
  };
  request.end = () => {
    queueMicrotask(() => {
      const socket = new EventEmitter();

      request.emit("socket", socket);
      socket.emit("secureConnect");
      request.emit("response", createResponse());
    });

    return request;
  };

  return request;
}

function createFakeResponse(content, { headers = {}, statusCode = 200 } = {}) {
  return Object.assign(Readable.from([Buffer.from(content)], { objectMode: true }), {
    complete: true,
    headers: { "transfer-encoding": "chunked", ...headers },
    statusCode,
  });
}

// `files` maps a request path to its content, or to `{ statusCode }` for an error response.
function installDownloadFakes(files = {}) {
  const lookup = vi.fn(async () => [{ address: PUBLIC_ADDRESS }]);
  const transport = vi.fn((options) =>
    createFakeRequest(() => {
      const file = files[options.path];

      if (file === undefined || (typeof file === "object" && "statusCode" in file)) {
        return createFakeResponse("", { statusCode: file?.statusCode ?? 404 });
      }

      return createFakeResponse(file);
    }),
  );

  setAttachmentDownloadTestDependencies({
    lookupAttachmentHost: lookup,
    requestAttachment: transport,
  });

  return { lookup, transport };
}

function expectNoHeldDownloadSlots() {
  const slots = [
    acquireAttachmentDownloadSlot("guard-a"),
    acquireAttachmentDownloadSlot("guard-a"),
    acquireAttachmentDownloadSlot("guard-b"),
    acquireAttachmentDownloadSlot("guard-b"),
  ];

  expect(() => acquireAttachmentDownloadSlot("guard-c")).toThrowError(
    expect.objectContaining({ code: "saturated" }),
  );

  for (const slot of slots) {
    slot.release();
  }
}

function urlEntry(path, overrides = {}) {
  return {
    contentType: "application/pdf",
    filename: "report.pdf",
    url: `https://files.example.com${path}`,
    ...overrides,
  };
}

function base64Entry(content = "inline-content", overrides = {}) {
  return {
    contentBase64: Buffer.from(content).toString("base64"),
    contentDisposition: "attachment",
    contentType: "text/plain",
    filename: "note.txt",
    ...overrides,
  };
}

function getIssues(input) {
  try {
    parseSendMailRequest(input);
  } catch (error) {
    return error.issues;
  }

  throw new Error("Expected the request to be invalid");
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

  describe("attachments referenced by URL", () => {
    let fakes;

    beforeEach(() => {
      fakes = installDownloadFakes({
        "/a.pdf": "content-a",
        "/b.pdf": "content-b",
        "/gone.pdf": { statusCode: 404 },
      });
    });

    afterEach(() => {
      resetAttachmentDownloadTestDependencies();
      expectNoHeldDownloadSlots();
    });

    function countRows(table) {
      return getDatabase().prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count;
    }

    it("stores the downloaded and the inline content of a mixed submission in the stored form", async () => {
      const inline = base64Entry("inline-content", { cid: "logo", contentDisposition: "inline" });
      const job = await submitMail(
        authToken,
        createSendMailInput({
          attachments: [urlEntry("/a.pdf", { unknownKey: "ignored" }), inline, urlEntry("/b.pdf")],
        }),
        "queued",
      );
      const stored = getDatabase()
        .prepare("SELECT attachments_json FROM mail_jobs WHERE id = ?")
        .get(job.id).attachments_json;

      expect(job.status).toBe("queued");
      expect(job.attachments).toStrictEqual([
        {
          contentBase64: Buffer.from("content-a").toString("base64"),
          contentDisposition: "attachment",
          contentType: "application/pdf",
          filename: "report.pdf",
        },
        inline,
        {
          contentBase64: Buffer.from("content-b").toString("base64"),
          contentDisposition: "attachment",
          contentType: "application/pdf",
          filename: "report.pdf",
        },
      ]);
      expect(stored).not.toContain("files.example.com");
      expect(stored).not.toContain("unknownKey");
      expect(JSON.parse(stored).every((attachment) => !("url" in attachment))).toBe(true);
    });

    it("accepts the maximum number of mixed attachments and trims the metadata of a URL entry", async () => {
      const attachments = Array.from(
        { length: sendMailPayloadLimits.maxAttachmentCount },
        (_, index) =>
          index % 2 === 0
            ? urlEntry("/a.pdf", { filename: ` file-${index}.pdf ` })
            : base64Entry("x", { filename: `file-${index}.txt` }),
      );
      const job = await submitMail(authToken, createSendMailInput({ attachments }), "queued");

      expect(job.attachments.map(({ filename }) => filename)).toStrictEqual(
        attachments.map(({ filename }) => filename.trim()),
      );
      expect(fakes.transport).toHaveBeenCalledTimes(5);
    });

    it("returns the job without any download for Base64-only attachments", async () => {
      const job = await submitMail(
        authToken,
        createSendMailInput({ attachments: [base64Entry()] }),
        "queued",
      );

      expect(job.attachments).toStrictEqual([base64Entry()]);
      expect(fakes.lookup).not.toHaveBeenCalled();
      expect(fakes.transport).not.toHaveBeenCalled();
    });

    it("keeps the messages of Base64-only submissions unchanged", async () => {
      await expect(
        submitMail(
          authToken,
          createSendMailInput({
            attachments: [
              base64Entry(undefined, {
                contentBase64: createBase64Payload(sendMailPayloadLimits.maxAttachmentBytes + 1),
              }),
            ],
          }),
          "queued",
        ),
      ).rejects.toThrowError(
        `Each attachment must not exceed ${sendMailPayloadLimits.maxAttachmentBytes} bytes`,
      );

      const chunkSize = Math.floor(sendMailPayloadLimits.maxTotalAttachmentBytes / 5) + 1;

      await expect(
        submitMail(
          authToken,
          createSendMailInput({
            attachments: Array.from({ length: 5 }, (_, index) =>
              base64Entry(undefined, {
                contentBase64: createBase64Payload(chunkSize),
                filename: `chunk-${index}.bin`,
              }),
            ),
          }),
          "queued",
        ),
      ).rejects.toThrowError(
        `Attachments must not exceed ${sendMailPayloadLimits.maxTotalAttachmentBytes} bytes in total`,
      );
    });

    describe("source selection and URL validation", () => {
      const sourceMessage = "Each attachment must have exactly one of contentBase64 or url";

      it.each([
        ["both sources", { ...base64Entry(), url: "https://files.example.com/a.pdf" }],
        ["no source", { contentType: "application/pdf", filename: "report.pdf" }],
        ["an empty object", {}],
        ["a string", "https://files.example.com/a.pdf"],
        ["null", null],
        ["an array", []],
      ])(
        "reports %s as one issue at the attachment and marks it as source selection",
        (_name, entry) => {
          const issues = getIssues(createSendMailInput({ attachments: [base64Entry(), entry] }));

          expect(issues).toHaveLength(1);
          expect(issues[0]).toMatchObject({ message: sourceMessage, path: ["attachments", 1] });
          expect(isAttachmentInputIssue(issues[0])).toBe(true);
        },
      );

      it("reports an entry with no source also when it is the only one", () => {
        const issues = getIssues(
          createSendMailInput({ attachments: [{ contentType: "text/plain", filename: "a.txt" }] }),
        );

        expect(issues).toMatchObject([{ message: sourceMessage, path: ["attachments", 0] }]);
        expect(isAttachmentInputIssue(issues[0])).toBe(true);
      });

      it("lets the source selection take precedence over other issues of the same entry", () => {
        const issues = getIssues(
          createSendMailInput({
            attachments: [{ ...base64Entry(), filename: "", url: "http://insecure.example.com" }],
          }),
        );

        expect(issues).toHaveLength(1);
        expect(issues[0].message).toBe(sourceMessage);
      });

      it.each([
        ["a plain HTTP URL", "http://files.example.com/a.pdf", "url must be an absolute HTTPS URL"],
        ["another scheme", "ftp://files.example.com/a.pdf", "url must be an absolute HTTPS URL"],
        ["a relative URL", "/a.pdf", "url must be an absolute HTTPS URL"],
        ["free text", "not a url", "url must be an absolute HTTPS URL"],
        ["an empty host", "https://", "url must be an absolute HTTPS URL"],
        [
          "a scoped IPv6 literal",
          "https://[fe80::1%25eth0]/a.pdf",
          "url must be an absolute HTTPS URL",
        ],
        [
          "a custom port",
          "https://files.example.com:8443/a.pdf",
          "url must use port 443 and must not contain credentials",
        ],
        [
          "credentials",
          "https://user:pw@files.example.com/a.pdf",
          "url must use port 443 and must not contain credentials",
        ],
        [
          "a user name only",
          "https://user@files.example.com/a.pdf",
          "url must use port 443 and must not contain credentials",
        ],
      ])("rejects %s as a malformed URL", (_name, url, message) => {
        const issues = getIssues(
          createSendMailInput({ attachments: [urlEntry("/a.pdf", { url })] }),
        );

        expect(issues).toMatchObject([{ message, path: ["attachments", 0, "url"] }]);
        expect(isAttachmentInputIssue(issues[0])).toBe(true);
      });

      it("rejects an empty URL as a missing value", () => {
        const issues = getIssues(
          createSendMailInput({ attachments: [urlEntry("/a.pdf", { url: "" })] }),
        );

        expect(issues[0]).toMatchObject({
          message: "url is required",
          path: ["attachments", 0, "url"],
        });
        expect(issues.every((issue) => isAttachmentInputIssue(issue))).toBe(true);
      });

      it("accepts a URL with an explicit port 443, mixed case scheme and a query string", () => {
        const parsed = parseSendMailRequest(
          createSendMailInput({
            attachments: [
              urlEntry("/a.pdf", { url: "HTTPS://files.example.com:443/a.pdf?sig=abc" }),
            ],
          }),
        );

        expect(parsed.attachments[0].url).toBe("HTTPS://files.example.com:443/a.pdf?sig=abc");
      });

      it.each([
        ["filename", { filename: "" }, "filename is required"],
        ["contentType", { contentType: "" }, "contentType is required"],
        ["contentDisposition", { contentDisposition: "sideways" }, undefined],
      ])("marks an invalid %s of a URL entry as an input issue", (field, overrides, message) => {
        const issues = getIssues(
          createSendMailInput({ attachments: [urlEntry("/a.pdf", overrides)] }),
        );

        expect(issues).toHaveLength(1);
        expect(issues[0].path).toStrictEqual(["attachments", 0, field]);
        expect(isAttachmentInputIssue(issues[0])).toBe(true);

        if (message !== undefined) {
          expect(issues[0].message).toBe(message);
        }
      });

      it("applies the default content disposition to a URL entry", () => {
        const parsed = parseSendMailRequest(
          createSendMailInput({ attachments: [urlEntry("/a.pdf")] }),
        );

        expect(parsed.attachments[0].contentDisposition).toBe("attachment");
      });

      it.each([
        [
          "an oversized content",
          { contentBase64: createBase64Payload(sendMailPayloadLimits.maxAttachmentBytes + 1) },
        ],
        ["a missing filename", { filename: "" }],
        ["a missing content type", { contentType: "" }],
        ["an invalid disposition", { contentDisposition: "sideways" }],
        ["a non-string content", { contentBase64: 42 }],
        ["an empty content", { contentBase64: "" }],
      ])(
        "keeps the issues of a Base64 entry with %s unchanged next to a URL entry",
        (_name, overrides) => {
          const invalid = base64Entry(undefined, overrides);
          const expected = sendMailInputSchema.safeParse(
            createSendMailInput({ attachments: [invalid] }),
          ).error.issues;
          const mixed = getIssues(
            createSendMailInput({ attachments: [urlEntry("/a.pdf"), invalid] }),
          );

          expect(expected.length).toBeGreaterThan(0);
          expect(mixed.map(({ code, message, path }) => ({ code, message, path }))).toStrictEqual(
            expected.map(({ code, message, path }) => ({
              code,
              message,
              path: ["attachments", 1, ...path.slice(2)],
            })),
          );
          expect(mixed.some((issue) => isAttachmentInputIssue(issue))).toBe(false);
        },
      );

      it("keeps the issues of a Base64-only request identical to the unchanged schema", () => {
        const input = createSendMailInput({
          attachments: [
            base64Entry(undefined, { filename: "" }),
            base64Entry(undefined, {
              contentBase64: createBase64Payload(sendMailPayloadLimits.maxAttachmentBytes + 1),
            }),
          ],
        });

        expect(getIssues(input)).toStrictEqual(sendMailInputSchema.safeParse(input).error.issues);
        expect(getIssues(input).some((issue) => isAttachmentInputIssue(issue))).toBe(false);
      });

      it("reports the count limit of a mixed request with the unchanged message and no input marker", () => {
        const issues = getIssues(
          createSendMailInput({
            attachments: Array.from(
              { length: sendMailPayloadLimits.maxAttachmentCount + 1 },
              (_, index) => (index % 2 === 0 ? urlEntry("/a.pdf") : base64Entry("x")),
            ),
          }),
        );

        expect(issues).toMatchObject([
          {
            message: `Attachments must not exceed ${sendMailPayloadLimits.maxAttachmentCount} items`,
            path: ["attachments"],
          },
        ]);
        expect(isAttachmentInputIssue(issues[0])).toBe(false);
      });

      it("reports Base64 content above the combined limit of a mixed request before any download", async () => {
        const chunkSize = Math.floor(sendMailPayloadLimits.maxTotalAttachmentBytes / 5) + 1;
        const input = createSendMailInput({
          attachments: [
            urlEntry("/a.pdf"),
            ...Array.from({ length: 5 }, (_, index) =>
              base64Entry(undefined, {
                contentBase64: createBase64Payload(chunkSize),
                filename: `chunk-${index}.bin`,
              }),
            ),
          ],
        });
        const issues = getIssues(input);

        expect(issues).toMatchObject([
          {
            message: `Attachments must not exceed ${sendMailPayloadLimits.maxTotalAttachmentBytes} bytes in total`,
            path: ["attachments"],
          },
        ]);
        expect(isAttachmentInputIssue(issues[0])).toBe(false);
        await expect(submitMail(authToken, input, "queued")).rejects.toThrowError("in total");
        expect(fakes.lookup).not.toHaveBeenCalled();
      });

      it("validates the whole submission before the first download and holds no slot", async () => {
        await expect(
          submitMail(
            authToken,
            createSendMailInput({
              attachments: [
                urlEntry("/a.pdf"),
                { filename: "no-source.txt", contentType: "text/plain" },
              ],
            }),
            "queued",
          ),
        ).rejects.toThrowError(/exactly one of contentBase64 or url/u);
        expect(fakes.lookup).not.toHaveBeenCalled();
        expect(fakes.transport).not.toHaveBeenCalled();
        expect(countRows("mail_jobs")).toBe(0);
      });
    });

    describe("atomic acceptance", () => {
      it("creates no job, event or audit entry when a later attachment cannot be fetched", async () => {
        const auditEntriesBefore = countRows("audit_logs");

        await expect(
          submitMail(
            authToken,
            createSendMailInput({
              attachments: [urlEntry("/a.pdf"), base64Entry(), urlEntry("/gone.pdf")],
            }),
            "direct",
          ),
        ).rejects.toMatchObject({ attachmentIndex: 2, code: "invalid_response" });

        expect(fakes.transport).toHaveBeenCalledTimes(2);
        expect(countRows("mail_jobs")).toBe(0);
        expect(countRows("job_events")).toBe(0);
        expect(countRows("audit_logs")).toBe(auditEntriesBefore);
      });

      it("makes no job visible while the downloads are running", async () => {
        let startLookup;
        const lookupStarted = new Promise((resolve) => {
          startLookup = resolve;
        });
        let answerLookup;
        setAttachmentDownloadTestDependencies({
          lookupAttachmentHost: vi.fn(async () => {
            startLookup();

            return new Promise((resolve) => {
              answerLookup = () => {
                resolve([{ address: PUBLIC_ADDRESS }]);
              };
            });
          }),
        });

        const pending = submitMail(
          authToken,
          createSendMailInput({ attachments: [urlEntry("/a.pdf")] }),
          "queued",
        );

        await lookupStarted;
        expect(countRows("mail_jobs")).toBe(0);

        answerLookup();
        const job = await pending;

        expect(countRows("mail_jobs")).toBe(1);
        expect(job.attachments[0].contentBase64).toBe(Buffer.from("content-a").toString("base64"));
      });

      it("accepts only application tokens before it downloads anything", async () => {
        await expect(
          submitMail(
            { ...authToken, kind: "applicationAdmin" },
            createSendMailInput({ attachments: [urlEntry("/a.pdf")] }),
            "queued",
          ),
        ).rejects.toThrowError("Only application tokens can enqueue mail");
        expect(fakes.lookup).not.toHaveBeenCalled();
      });

      it("fails on a missing SMTP config before it downloads anything", async () => {
        await expect(
          submitMail(
            { ...authToken, configId: "cfg_missing" },
            createSendMailInput({ attachments: [urlEntry("/a.pdf")] }),
            "queued",
          ),
        ).rejects.toThrowError("SMTP config not found");
        expect(fakes.lookup).not.toHaveBeenCalled();
        expect(fakes.transport).not.toHaveBeenCalled();
      });
    });

    describe("download capacity", () => {
      it("rejects a URL submission at the per-application limit but lets a Base64-only one through", async () => {
        const held = [
          acquireAttachmentDownloadSlot(authToken.applicationId),
          acquireAttachmentDownloadSlot(authToken.applicationId),
        ];

        await expect(
          submitMail(
            authToken,
            createSendMailInput({ attachments: [urlEntry("/a.pdf")] }),
            "queued",
          ),
        ).rejects.toMatchObject({ attachmentIndex: undefined, code: "saturated" });
        expect(fakes.lookup).not.toHaveBeenCalled();
        expect(countRows("mail_jobs")).toBe(0);

        await expect(
          submitMail(
            authToken,
            createSendMailInput({ attachments: [base64Entry()], messageId: "msg-base64" }),
            "queued",
          ),
        ).resolves.toMatchObject({ status: "queued" });

        held[0].release();
        await expect(
          submitMail(
            authToken,
            createSendMailInput({ attachments: [urlEntry("/a.pdf")], messageId: "msg-url" }),
            "queued",
          ),
        ).resolves.toMatchObject({ status: "queued" });

        held[1].release();
      });

      it("rejects a URL submission at the process limit and recovers when a slot is freed", async () => {
        const held = [
          acquireAttachmentDownloadSlot("other-a"),
          acquireAttachmentDownloadSlot("other-a"),
          acquireAttachmentDownloadSlot("other-b"),
          acquireAttachmentDownloadSlot("other-b"),
        ];

        await expect(
          submitMail(
            authToken,
            createSendMailInput({ attachments: [urlEntry("/a.pdf")] }),
            "queued",
          ),
        ).rejects.toMatchObject({ code: "saturated" });

        held[0].release();
        await expect(
          submitMail(
            authToken,
            createSendMailInput({ attachments: [urlEntry("/a.pdf")] }),
            "queued",
          ),
        ).resolves.toMatchObject({ status: "queued" });

        for (const slot of held.slice(1)) {
          slot.release();
        }
      });

      it("releases the slot after a failed and after a successful submission", async () => {
        for (const path of ["/gone.pdf", "/a.pdf", "/gone.pdf", "/a.pdf"]) {
          await submitMail(
            authToken,
            createSendMailInput({ attachments: [urlEntry(path)], messageId: `msg-${path}` }),
            "queued",
          ).catch((error) => {
            expect(error).toBeInstanceOf(AttachmentDownloadError);
          });
        }

        expectNoHeldDownloadSlots();
      });
    });

    describe("combined size limit of mixed submissions", () => {
      const fileBytes = sendMailPayloadLimits.maxAttachmentBytes;
      const full = Buffer.alloc(fileBytes, "a");

      beforeEach(() => {
        installDownloadFakes({
          "/0.bin": full,
          "/1.bin": full,
          "/2.bin": full,
          "/3.bin": full,
          "/one-byte.bin": "x",
        });
      });

      function fiveMibEntries(count) {
        return Array.from({ length: count }, (_, index) =>
          urlEntry(`/${index}.bin`, { filename: `${index}.bin` }),
        );
      }

      it("accepts exactly 20 MiB across decoded Base64 content and downloaded files", async () => {
        const job = await submitMail(
          authToken,
          createSendMailInput({
            attachments: [
              base64Entry(undefined, { contentBase64: full.toString("base64"), filename: "x.bin" }),
              base64Entry(undefined, { contentBase64: full.toString("base64"), filename: "y.bin" }),
              ...fiveMibEntries(2),
            ],
          }),
          "queued",
        );

        expect(job.attachments).toHaveLength(4);
      });

      it("rejects one byte above 20 MiB across Base64 content and downloaded files", async () => {
        await expect(
          submitMail(
            authToken,
            createSendMailInput({
              attachments: [
                base64Entry(undefined, {
                  contentBase64: full.toString("base64"),
                  filename: "x.bin",
                }),
                base64Entry(undefined, {
                  contentBase64: full.toString("base64"),
                  filename: "y.bin",
                }),
                ...fiveMibEntries(2),
                urlEntry("/one-byte.bin"),
              ],
            }),
            "queued",
          ),
        ).rejects.toMatchObject({ attachmentIndex: 4, code: "total_too_large" });
        expect(countRows("mail_jobs")).toBe(0);
      });

      it("grants no additional budget for a Base64 entry whose size estimate is negative", async () => {
        // The content "=" is accepted for legacy reasons and estimated at -1 byte.
        const legacy = base64Entry(undefined, { contentBase64: "=", filename: "legacy.bin" });

        await expect(
          submitMail(
            authToken,
            createSendMailInput({
              attachments: [legacy, ...fiveMibEntries(4), urlEntry("/one-byte.bin")],
            }),
            "queued",
          ),
        ).rejects.toMatchObject({ attachmentIndex: 5, code: "total_too_large" });
        expect(countRows("mail_jobs")).toBe(0);

        const job = await submitMail(
          authToken,
          createSendMailInput({
            attachments: [legacy, ...fiveMibEntries(4)],
            messageId: "msg-legacy",
          }),
          "queued",
        );

        expect(job.attachments).toHaveLength(5);
      });
    });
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
