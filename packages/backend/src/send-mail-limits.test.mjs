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
});
