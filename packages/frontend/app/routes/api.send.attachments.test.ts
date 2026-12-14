/* cspell:ignore oxlint */
/* oxlint-disable no-magic-numbers, require-unicode-regexp -- Test literals (status codes, byte sizes, addresses) are intentional. */
/* eslint-disable @typescript-eslint/no-unsafe-type-assertion, max-params, no-await-in-loop, vitest/require-top-level-describe -- The cleanup hooks apply to every suite of this file, the rows of the it.each tables are positional, and the fakes are cast to the Node HTTP types. */
import type { ClientRequest, IncomingMessage } from "node:http";
import type { RequestOptions } from "node:https";

import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { format } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.APP_SESSION_SECRET ??= "test-session-secret-with-at-least-32-chars";
});

// Starting the runtime would start the background worker loop; everything else
// of the route, the backend and the authentication is real.
vi.mock("../lib/server/bootstrap.server", () => ({
  ensureRuntimeStarted: () => undefined,
}));

type Backend = typeof import("@relanto/backend");
type Database = typeof import("../../../backend/src/db");
type Download = typeof import("../../../backend/src/attachment-download");
type Service = typeof import("../../../backend/src/service");
type SendAction = typeof import("./api.send").action;

const PUBLIC_ADDRESS = "93.184.216.34";
const SECOND_PUBLIC_ADDRESS = "93.184.216.35";
const MIB = 1024 * 1024;
const SECRET_VALUES = ["sup3rs3cretvalue", "AKIAEXAMPLEKEY"];
const SIGNED_QUERY = `X-Amz-Signature=${SECRET_VALUES[0]}&X-Amz-Credential=${SECRET_VALUES[1]}`;
const SOURCE_MESSAGE = "Each attachment must have exactly one of contentBase64 or url";
const SATURATION_MESSAGE = "Too many concurrent attachment downloads";
const INVALID_RESPONSE_MESSAGE =
  "Attachment URL did not return a complete HTTP 200 response without encoding";
const TARGET_MESSAGE = "Attachment URL or redirect target is not allowed";
const DEADLINE_MESSAGE = "Attachment downloads exceeded the time limit of 10000 ms";

// -----------------------------------------------------------------------------
// Fakes for the two outbound boundaries: DNS and the HTTPS transport
// -----------------------------------------------------------------------------

type Hop =
  | {
      chunks?: Array<Buffer | string>;
      headers?: Record<string, string>;
      statusCode?: number;
      stream?: Readable;
      type: "response";
    }
  | { type: "connect-error" }
  | { type: "never-responds" };

type FakeResponse = IncomingMessage & { complete: boolean };

class FakeRequest extends EventEmitter {
  public destroyed = false;

  public response: FakeResponse | undefined;

  private readonly hop: Hop;

  public constructor(hop: Hop) {
    super();
    this.hop = hop;
  }

  public destroy(): this {
    if (!this.destroyed) {
      this.destroyed = true;
      queueMicrotask(() => {
        this.emit("close");
      });
    }

    return this;
  }

  public end(): this {
    queueMicrotask(() => {
      this.run();
    });

    return this;
  }

  private run(): void {
    const { hop } = this;
    const socket = new EventEmitter();

    this.emit("socket", socket);

    if (hop.type === "connect-error") {
      this.emit(
        "error",
        new Error(`connect ECONNREFUSED https://files.example.com/?${SIGNED_QUERY}`),
      );

      return;
    }

    socket.emit("secureConnect");

    if (hop.type === "never-responds") {
      return;
    }

    const stream =
      hop.stream ??
      Readable.from(
        (hop.chunks ?? []).map((chunk) => Buffer.from(chunk)),
        { objectMode: true },
      );

    const headers = hop.headers ?? {};

    this.response = Object.assign(stream, {
      complete: true,
      // Node.js reports chunked framing for a response without Content-Length.
      headers:
        "content-length" in headers ? headers : { "transfer-encoding": "chunked", ...headers },
      statusCode: hop.statusCode ?? 200,
    }) as unknown as FakeResponse;
    this.emit("response", this.response);
  }
}

function ok(content: Buffer | string, headers: Record<string, string> = {}): Hop {
  return { chunks: [content], headers, type: "response" };
}

function status(statusCode: number): Hop {
  return { statusCode, type: "response" };
}

function redirectTo(location: string): Hop {
  return { headers: { location }, statusCode: 302, type: "response" };
}

type PausedLookup = { hostname: string; resolve: () => void };

class Network {
  public readonly lookups: string[] = [];

  public readonly requests: FakeRequest[] = [];

  public readonly transportCalls: RequestOptions[] = [];

  /** Maps a request path (without query) to the way the storage host answers it. */
  public routes: Record<string, Hop> = {};

  /** Maps a hostname to its DNS answers. Other hostnames resolve to one public address. */
  public dns: Record<string, string[]> = {};

  private isHolding = false;

  private readonly paused: PausedLookup[] = [];

  private readonly waiters: Array<() => void> = [];

  public readonly lookup = vi.fn(async (hostname: string): Promise<Array<{ address: string }>> => {
    this.lookups.push(hostname);

    if (this.isHolding) {
      await new Promise<void>((resolve) => {
        this.paused.push({ hostname, resolve });
        for (const notify of this.waiters.splice(0)) {
          notify();
        }
      });
    }

    return (this.dns[hostname] ?? [PUBLIC_ADDRESS]).map((address) => ({ address }));
  });

  public readonly transport = vi.fn((options: RequestOptions): ClientRequest => {
    this.transportCalls.push(options);
    const [path = ""] = (options.path ?? "").split("?");
    const request = new FakeRequest(this.routes[path] ?? status(404));

    this.requests.push(request);

    return request as unknown as ClientRequest;
  });

  /** Makes every following lookup wait until {@link release} is called. */
  public hold(): void {
    this.isHolding = true;
  }

  /** Lets every waiting lookup answer and stops holding new ones. */
  public release(): void {
    this.isHolding = false;

    for (const { resolve } of this.paused.splice(0)) {
      resolve();
    }
  }

  public async waitForPausedLookups(count: number): Promise<void> {
    while (this.paused.length < count) {
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
      });
    }
  }
}

// -----------------------------------------------------------------------------
// The real route, backend and database
// -----------------------------------------------------------------------------

type TestApp = {
  accessToken: string;
  applicationId: string;
  tokenId: string;
};

type SendOptions = {
  attachments?: unknown[];
  authorization?: null | string;
  deliveryMode?: "direct" | "queued";
  idempotencyKey?: string;
  messageId?: string;
};

let action: SendAction;
let backend: Backend;
let database: Database;
let download: Download;
let network: Network;
let service: Service;
let sendMail: ReturnType<typeof vi.fn>;
let tempDir = "";
let messageCounter = 0;
let logs: string[] = [];

function createApp(
  label: string,
  options: { rateLimit?: number; scopes?: Array<"readStatus" | "send"> } = {},
): TestApp {
  const admin = backend.createApplicationAdmin("system-admin-1", "systemAdmin", {
    label: `${label} admin`,
  });
  const application = backend.createApplication("system-admin-1", "systemAdmin", {
    applicationAdminId: admin.id,
    label,
  });

  backend.upsertSmtpConfig(admin.id, "applicationAdmin", {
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
    sendRateLimitPerMinute: options.rateLimit ?? 1000,
    socketTimeoutMs: 20_000,
    username: "mailer",
  });

  const token = backend.createApplicationToken("system-admin-1", "systemAdmin", {
    applicationId: application.id,
    label: `${label} token`,
    retainAttachmentsDays: 30,
    retainErrorDetailsDays: 30,
    retainFailedJobsDays: 30,
    retainSentJobsDays: 30,
    scopes: options.scopes ?? ["send"],
  });
  const { accessToken } = backend.issueClientAccessToken({
    clientId: token.clientId,
    clientSecret: token.clientSecret,
  });

  return { accessToken, applicationId: application.id, tokenId: token.id };
}

async function send(app: TestApp, options: SendOptions = {}): Promise<Response> {
  messageCounter += 1;
  const authorization =
    options.authorization === undefined ? `Bearer ${app.accessToken}` : options.authorization;

  return action({
    request: new Request("http://localhost/api/v1/send", {
      body: JSON.stringify({
        attachments: options.attachments ?? [urlAttachment("/a.pdf")],
        deliveryMode: options.deliveryMode ?? "queued",
        from: "sender@example.com",
        html: "<p>Hello</p>",
        idempotencyKey: options.idempotencyKey,
        messageId: options.messageId ?? `msg-${messageCounter}`,
        subject: "Subject",
        text: "Hello",
        to: "recipient@example.com",
      }),
      headers: {
        ...(authorization === null ? {} : { authorization }),
        "content-type": "application/json",
      },
      method: "POST",
    }),
  });
}

function urlAttachment(
  path: string,
  overrides: Record<string, unknown> = {},
  host = "files.example.com",
): Record<string, unknown> {
  return {
    contentType: "application/pdf",
    filename: "report.pdf",
    url: `https://${host}${path}?${SIGNED_QUERY}`,
    ...overrides,
  };
}

function base64Attachment(content = "inline-content", overrides = {}): Record<string, unknown> {
  return {
    contentBase64: Buffer.from(content).toString("base64"),
    contentDisposition: "attachment",
    contentType: "text/plain",
    filename: "note.txt",
    ...overrides,
  };
}

function encode(content: string): string {
  return Buffer.from(content).toString("base64");
}

function dumpDatabase(): string {
  const connection = database.getDatabase();
  const tables = connection
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all() as Array<{ name: string }>;

  return tables
    .map(({ name }) => JSON.stringify(connection.prepare(`SELECT * FROM "${name}"`).all()))
    .join("\n");
}

function expectNoSecret(text: string): void {
  for (const secret of SECRET_VALUES) {
    expect(text).not.toContain(secret);
  }
}

function expectNothingFetched(): void {
  expect(network.lookups).toStrictEqual([]);
  expect(network.transportCalls).toStrictEqual([]);
}

function expectNoJob(): void {
  expect(backend.listJobs()).toStrictEqual([]);
  expect(sendMail).not.toHaveBeenCalled();
}

function expectNoHeldSlots(): void {
  const slots = [
    download.acquireAttachmentDownloadSlot("guard-a"),
    download.acquireAttachmentDownloadSlot("guard-a"),
    download.acquireAttachmentDownloadSlot("guard-b"),
    download.acquireAttachmentDownloadSlot("guard-b"),
  ];

  expect(() => download.acquireAttachmentDownloadSlot("guard-c")).toThrow(
    expect.objectContaining({ code: "saturated" }),
  );

  for (const slot of slots) {
    slot.release();
  }
}

beforeEach(async () => {
  tempDir = mkdtempSync(join(tmpdir(), "relanto-send-attachments-test-"));
  process.env.MAILER_DB_PATH = join(tempDir, "mailer.sqlite");
  process.env.MAILER_SECRET_KEY = "test-mailer-secret-with-at-least-32-chars";
  vi.useRealTimers();
  vi.resetModules();

  backend = await import("@relanto/backend");
  database = await import("../../../backend/src/db.ts");
  download = await import("../../../backend/src/attachment-download.ts");
  service = await import("../../../backend/src/service.ts");
  ({ action } = await import("./api.send"));
  backend.resetDatabase();

  network = new Network();
  network.routes = { "/a.pdf": ok("content-a"), "/b.pdf": ok("content-b") };
  download.setAttachmentDownloadTestDependencies({
    lookupAttachmentHost: network.lookup,
    requestAttachment: network.transport,
  });

  sendMail = vi.fn().mockResolvedValue({ messageId: "provider-1" });
  service.setSmtpTestDependencies({
    createMailerTransport: () => ({ close: vi.fn(), sendMail, verify: vi.fn() }) as never,
    lookupSmtpHost: vi.fn().mockResolvedValue([{ address: "203.0.114.42", family: 4 }]),
  });

  logs = [];

  for (const method of ["debug", "error", "info", "log", "warn"] as const) {
    vi.spyOn(console, method).mockImplementation((...parts: unknown[]) => {
      logs.push(format(...parts));
    });
  }
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  // The reset keeps held slots: a test that left a download unsettled fails here.
  expectNoHeldSlots();
  download.resetAttachmentDownloadTestDependencies();
  service.resetSmtpTestDependencies();
  backend.resetDatabase();
  delete process.env.MAILER_DB_PATH;
  delete process.env.MAILER_SECRET_KEY;
  rmSync(tempDir, { force: true, recursive: true });
});

// -----------------------------------------------------------------------------
// AC1: input and compatibility
// -----------------------------------------------------------------------------

describe("api.send with URL and Base64 attachments", () => {
  it("accepts a queued mix of URL and Base64 attachments and stores the downloaded content", async () => {
    const app = createApp("App");
    const inline = base64Attachment("inline-content", {
      cid: "logo",
      contentDisposition: "inline",
    });
    const response = await send(app, {
      attachments: [
        urlAttachment("/a.pdf"),
        inline,
        urlAttachment("/b.pdf", { filename: "b.pdf" }),
      ],
    });
    const body = (await response.json()) as { jobId: string };

    expect(response.status).toBe(200);
    expect(body).toStrictEqual({
      acceptedAt: expect.any(String),
      jobId: expect.any(String),
      ok: true,
      status: "queued",
    });
    expect(backend.getJob(body.jobId).attachments).toStrictEqual([
      {
        contentBase64: encode("content-a"),
        contentDisposition: "attachment",
        contentType: "application/pdf",
        filename: "report.pdf",
      },
      inline,
      {
        contentBase64: encode("content-b"),
        contentDisposition: "attachment",
        contentType: "application/pdf",
        filename: "b.pdf",
      },
    ]);
    expect(sendMail).not.toHaveBeenCalled();
    expectNoSecret(dumpDatabase());
  });

  it("accepts a direct mix of URL and Base64 attachments and hands the complete content to SMTP", async () => {
    const app = createApp("App");
    const response = await send(app, {
      attachments: [urlAttachment("/a.pdf"), base64Attachment(), urlAttachment("/b.pdf")],
      deliveryMode: "direct",
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ ok: true, status: "sent" });
    expect(sendMail).toHaveBeenCalledTimes(1);
    expect(
      (sendMail.mock.calls[0][0] as { attachments: Array<{ content: Buffer }> }).attachments.map(
        ({ content }) => content.toString(),
      ),
    ).toStrictEqual(["content-a", "inline-content", "content-b"]);
  });

  it("connects to the checked address with the hostname for TLS and the unchanged path and query", async () => {
    const app = createApp("App");

    network.dns["files.example.com"] = [PUBLIC_ADDRESS];
    await send(app, { attachments: [urlAttachment("/a.pdf")] });

    expect(network.transportCalls).toHaveLength(1);
    expect(network.transportCalls[0]).toMatchObject({
      host: PUBLIC_ADDRESS,
      method: "GET",
      path: `/a.pdf?${SIGNED_QUERY}`,
      port: 443,
      rejectUnauthorized: true,
      servername: "files.example.com",
    });
  });

  it("keeps Base64-only requests and their errors working without any network access", async () => {
    const app = createApp("App");
    const accepted = await send(app, { attachments: [base64Attachment()] });
    const rejected = await send(app, {
      attachments: [
        base64Attachment("x", { contentBase64: Buffer.alloc(5 * MIB + 1).toString("base64") }),
      ],
    });

    expect(accepted.status).toBe(200);
    expect(rejected.status).toBe(413);
    await expect(rejected.json()).resolves.toStrictEqual({
      error: "Validation failed",
      issues: [
        {
          code: "custom",
          message: "Each attachment must not exceed 5242880 bytes",
          path: ["attachments", 0, "contentBase64"],
        },
      ],
      ok: false,
    });
    expectNothingFetched();
    expect(backend.listJobs()).toHaveLength(1);
  });

  describe("source selection and validation", () => {
    it.each([
      [
        "both sources in one entry",
        [
          urlAttachment("/a.pdf"),
          { ...base64Attachment(), url: "https://files.example.com/a.pdf" },
        ],
        400,
        ["attachments", 1],
        SOURCE_MESSAGE,
      ],
      [
        "no source",
        [{ contentType: "application/pdf", filename: "report.pdf" }],
        400,
        ["attachments", 0],
        SOURCE_MESSAGE,
      ],
      [
        "a plain HTTP URL",
        [urlAttachment("/a.pdf", { url: "http://files.example.com/a.pdf" })],
        400,
        ["attachments", 0, "url"],
        "url must be an absolute HTTPS URL",
      ],
      [
        "another port",
        [urlAttachment("/a.pdf", { url: "https://files.example.com:8443/a.pdf" })],
        400,
        ["attachments", 0, "url"],
        "url must use port 443 and must not contain credentials",
      ],
      [
        "credentials in the URL",
        [urlAttachment("/a.pdf", { url: "https://user:pw@files.example.com/a.pdf" })],
        400,
        ["attachments", 0, "url"],
        "url must use port 443 and must not contain credentials",
      ],
      [
        "a scoped IPv6 literal",
        [urlAttachment("/a.pdf", { url: "https://[fe80::1%25eth0]/a.pdf" })],
        400,
        ["attachments", 0, "url"],
        "url must be an absolute HTTPS URL",
      ],
      [
        "a missing filename on a URL entry",
        [urlAttachment("/a.pdf", { filename: "" })],
        400,
        ["attachments", 0, "filename"],
        "filename is required",
      ],
      [
        "a missing filename on a Base64 entry",
        [urlAttachment("/a.pdf"), base64Attachment("x", { filename: "" })],
        413,
        ["attachments", 1, "filename"],
        "filename is required",
      ],
      [
        "an oversized Base64 entry next to a URL entry",
        [
          urlAttachment("/a.pdf"),
          base64Attachment("x", { contentBase64: Buffer.alloc(5 * MIB + 1).toString("base64") }),
        ],
        413,
        ["attachments", 1, "contentBase64"],
        "Each attachment must not exceed 5242880 bytes",
      ],
      [
        "too many attachments",
        Array.from({ length: 11 }, (_, index) =>
          index % 2 === 0 ? urlAttachment("/a.pdf") : base64Attachment("x"),
        ),
        413,
        ["attachments"],
        "Attachments must not exceed 10 items",
      ],
    ])(
      "rejects %s without a fetch, a job or a mail",
      async (_name, attachments, httpStatus, path, message) => {
        const app = createApp("App");
        const response = await send(app, { attachments, deliveryMode: "direct" });

        expect(response.status).toBe(httpStatus);
        await expect(response.json()).resolves.toMatchObject({
          error: "Validation failed",
          issues: expect.arrayContaining([expect.objectContaining({ message, path })]),
          ok: false,
        });
        expectNothingFetched();
        expectNoJob();
        expect(backend.listApiFailures()).toMatchObject([
          { httpStatus, reasonCategory: "validation", requestPath: "/api/v1/send" },
        ]);
      },
    );

    it("rejects Base64 content above the combined limit of a mixed request before any fetch", async () => {
      const app = createApp("App");
      const chunk = Buffer.alloc(Math.floor((20 * MIB) / 5) + 1).toString("base64");
      const response = await send(app, {
        attachments: [
          urlAttachment("/a.pdf"),
          ...Array.from({ length: 5 }, (_, index) =>
            base64Attachment("x", { contentBase64: chunk, filename: `chunk-${index}.bin` }),
          ),
        ],
      });

      expect(response.status).toBe(413);
      await expect(response.json()).resolves.toMatchObject({
        issues: [
          {
            message: "Attachments must not exceed 20971520 bytes in total",
            path: ["attachments"],
          },
        ],
      });
      expectNothingFetched();
      expectNoJob();
    });
  });
});

// -----------------------------------------------------------------------------
// AC2 and AC3: atomic acceptance and the address policy through the route
// -----------------------------------------------------------------------------

describe("api.send failed downloads", () => {
  it.each(["queued", "direct"] as const)(
    "creates no job and makes no SMTP call when a later attachment fails in %s mode",
    async (deliveryMode) => {
      const app = createApp("App");
      const response = await send(app, {
        attachments: [urlAttachment("/a.pdf"), base64Attachment(), urlAttachment("/missing.pdf")],
        deliveryMode,
      });

      expect(response.status).toBe(502);
      await expect(response.json()).resolves.toStrictEqual({
        error: INVALID_RESPONSE_MESSAGE,
        issues: [{ message: INVALID_RESPONSE_MESSAGE, path: ["attachments", 2] }],
        ok: false,
      });
      expect(network.transportCalls).toHaveLength(2);
      expectNoJob();
      expect(await backend.processDueJobs()).toStrictEqual([]);
      expect(sendMail).not.toHaveBeenCalled();
      expectNoSecret(dumpDatabase());
    },
  );

  it.each<[string, Hop, number, string, string]>([
    ["an HTTP error status", status(403), 502, INVALID_RESPONSE_MESSAGE, "other"],
    [
      "a failing connection",
      { type: "connect-error" },
      502,
      "Attachment host could not be reached",
      "other",
    ],
    ["an empty file", { type: "response" }, 502, "Attachment URL returned an empty file", "other"],
    [
      "a partial response",
      { chunks: ["part"], statusCode: 206, type: "response" },
      502,
      INVALID_RESPONSE_MESSAGE,
      "other",
    ],
    [
      "an encoded response",
      { chunks: ["zip"], headers: { "content-encoding": "gzip" }, type: "response" },
      502,
      INVALID_RESPONSE_MESSAGE,
      "other",
    ],
    [
      "a declared length above the file limit",
      { headers: { "content-length": String(5 * MIB + 1) }, type: "response" },
      413,
      "Each attachment must not exceed 5242880 bytes",
      "validation",
    ],
    [
      "a redirect loop",
      redirectTo("/file.pdf"),
      400,
      "Attachment URL exceeded the limit of 3 redirects",
      "validation",
    ],
    [
      "a redirect to a loopback address",
      redirectTo("https://127.0.0.1/secret"),
      400,
      TARGET_MESSAGE,
      "validation",
    ],
  ])(
    "answers %s with the documented status, a fixed message and the attachment index",
    async (_name, hop, httpStatus, message, reasonCategory) => {
      const app = createApp("App");

      network.routes["/file.pdf"] = hop;

      const response = await send(app, {
        attachments: [urlAttachment("/a.pdf"), urlAttachment("/file.pdf")],
      });

      expect(response.status).toBe(httpStatus);
      await expect(response.json()).resolves.toStrictEqual({
        error: message,
        issues: [{ message, path: ["attachments", 1] }],
        ok: false,
      });
      expect(backend.listApiFailures()).toMatchObject([
        {
          applicationId: app.applicationId,
          details: { issueCount: 1, issuePaths: ["attachments.1"] },
          httpStatus,
          reasonCategory,
          reasonMessage: message,
          requestMethod: "POST",
          requestPath: "/api/v1/send",
          tokenId: app.tokenId,
          tokenKind: "application",
        },
      ]);
      expectNoJob();
    },
  );

  it("follows at most three redirects of an attachment", async () => {
    const app = createApp("App");

    network.routes["/start.pdf"] = redirectTo("/one.pdf");
    network.routes["/one.pdf"] = redirectTo("/two.pdf");
    network.routes["/two.pdf"] = redirectTo("/three.pdf");
    network.routes["/three.pdf"] = ok("after-three-redirects");

    const response = await send(app, { attachments: [urlAttachment("/start.pdf")] });

    expect(response.status).toBe(200);
    expect(network.transportCalls.map(({ path }) => (path ?? "").split("?")[0])).toStrictEqual([
      "/start.pdf",
      "/one.pdf",
      "/two.pdf",
      "/three.pdf",
    ]);
  });

  describe("address policy", () => {
    it.each([
      ["an IPv4-mapped IPv6 literal", "https://[::ffff:7f00:1]/a.pdf"],
      ["a NAT64 literal", "https://[64:ff9b::7f00:1]/a.pdf"],
      ["a 6to4 literal", "https://[2002:7f00:1::]/a.pdf"],
      ["a decimal IPv4 literal", "https://2130706433/a.pdf"],
      ["a hexadecimal IPv4 literal", "https://0x7f000001/a.pdf"],
      ["a loopback literal", "https://127.0.0.1/a.pdf"],
      ["the metadata address", "https://169.254.169.254/latest/meta-data"],
      ["a private literal", "https://10.0.0.8/a.pdf"],
    ])("never contacts %s", async (_name, url) => {
      const app = createApp("App");
      const response = await send(app, {
        attachments: [
          urlAttachment("/a.pdf"),
          urlAttachment("/a.pdf", { url: `${url}?${SIGNED_QUERY}` }),
        ],
      });

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toStrictEqual({
        error: TARGET_MESSAGE,
        issues: [{ message: TARGET_MESSAGE, path: ["attachments", 1] }],
        ok: false,
      });
      expectNothingFetched();
      expectNoJob();
    });

    it.each([
      ["a loopback answer", ["127.0.0.1"]],
      ["a mapped answer", ["::ffff:7f00:1"]],
      ["a NAT64 answer", ["64:ff9b::7f00:1"]],
      ["a 6to4 answer", ["2002:7f00:1::"]],
      ["a scoped answer", ["fe80::1%eth0"]],
      ["an unparsable answer", ["not-an-ip"]],
      [
        "one prohibited answer among public ones",
        [PUBLIC_ADDRESS, "10.1.2.3", SECOND_PUBLIC_ADDRESS],
      ],
    ])("never connects when DNS answers with %s", async (_name, answers) => {
      const app = createApp("App");

      network.dns["files.example.com"] = answers;

      const response = await send(app, { attachments: [urlAttachment("/a.pdf")] });

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({ error: TARGET_MESSAGE });
      expect(network.lookups).toStrictEqual(["files.example.com"]);
      expect(network.transportCalls).toStrictEqual([]);
      expectNoJob();
    });

    it("rejects the same prohibited answers on a redirect hop after one request", async () => {
      const app = createApp("App");

      network.dns["internal.example.net"] = ["::ffff:7f00:1"];
      network.routes["/a.pdf"] = redirectTo("https://internal.example.net/secret");

      const response = await send(app, { attachments: [urlAttachment("/a.pdf")] });

      expect(response.status).toBe(400);
      expect(network.lookups).toStrictEqual(["files.example.com", "internal.example.net"]);
      expect(network.transportCalls).toHaveLength(1);
      expectNoJob();
    });

    it("hands the checked address to the transport and falls back to the next approved address", async () => {
      const app = createApp("App");
      let call = 0;

      network.dns["files.example.com"] = [PUBLIC_ADDRESS, "::ffff:808:808"];
      network.transport.mockImplementation((options: RequestOptions) => {
        network.transportCalls.push(options);
        call += 1;
        const request = new FakeRequest(call === 1 ? { type: "connect-error" } : ok("fallback"));

        network.requests.push(request);

        return request as unknown as ClientRequest;
      });

      const response = await send(app, { attachments: [urlAttachment("/a.pdf")] });

      expect(response.status).toBe(200);
      expect(network.lookups).toStrictEqual(["files.example.com"]);
      expect(
        network.transportCalls.map(({ host, servername }) => ({ host, servername })),
      ).toStrictEqual([
        { host: PUBLIC_ADDRESS, servername: "files.example.com" },
        { host: "8.8.8.8", servername: "files.example.com" },
      ]);
    });
  });
});

// -----------------------------------------------------------------------------
// AC3: authentication, quota and capacity
// -----------------------------------------------------------------------------

describe("api.send before any download", () => {
  it.each([
    ["no credentials", null, 401],
    ["an unknown bearer token", "Bearer not.a.token", 401],
  ])("makes no network call for %s", async (_name, authorization, httpStatus) => {
    const app = createApp("App");
    const response = await send(app, { authorization });

    expect(response.status).toBe(httpStatus);
    expectNothingFetched();
    expectNoJob();
  });

  it("makes no network call for a token without the send scope", async () => {
    const app = createApp("App", { scopes: ["readStatus"] });
    const response = await send(app);

    expect(response.status).toBe(403);
    expectNothingFetched();
    expectNoJob();
  });

  it("makes no network call for a request over the send quota and answers with the quota response", async () => {
    const app = createApp("App", { rateLimit: 1 });

    expect((await send(app)).status).toBe(200);
    expect(network.lookups).toHaveLength(1);

    const limited = await send(app);

    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(limited.headers.get("Retry-After")).not.toBe("10");
    await expect(limited.json()).resolves.toStrictEqual({
      error: "Rate limit exceeded",
      ok: false,
    });
    expect(network.lookups).toHaveLength(1);
    expect(network.transportCalls).toHaveLength(1);
    expect(backend.listJobs()).toHaveLength(1);
  });
});

describe("api.send download capacity", () => {
  async function expectSaturated(response: Response): Promise<void> {
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("10");
    await expect(response.json()).resolves.toStrictEqual({ error: SATURATION_MESSAGE, ok: false });
  }

  it("rejects a third concurrent URL submission of one application and recovers when one finishes", async () => {
    const app = createApp("App");

    network.hold();
    const first = send(app);
    const second = send(app);

    await network.waitForPausedLookups(2);

    const third = await send(app);

    await expectSaturated(third);
    expect(network.lookups).toHaveLength(2);
    expect(backend.listApiFailures()[0]).toMatchObject({
      httpStatus: 429,
      reasonCategory: "rate_limited",
      reasonMessage: SATURATION_MESSAGE,
    });

    // Base64-only requests are not limited by the download capacity.
    expect((await send(app, { attachments: [base64Attachment()] })).status).toBe(200);

    network.release();
    expect((await first).status).toBe(200);
    expect((await second).status).toBe(200);
    expect((await send(app)).status).toBe(200);
    expect(backend.listJobs()).toHaveLength(4);
  });

  it("rejects a fifth concurrent URL submission of the process even for another application", async () => {
    const first = createApp("First");
    const second = createApp("Second");
    const third = createApp("Third");

    network.hold();
    const held = [send(first), send(first), send(second), send(second)];

    await network.waitForPausedLookups(4);

    await expectSaturated(await send(third));
    expect(network.lookups).toHaveLength(4);

    network.release();
    expect((await Promise.all(held)).map((response) => response.status)).toStrictEqual([
      200, 200, 200, 200,
    ]);
    expect((await send(third)).status).toBe(200);
  });

  it("keeps the saturation response distinguishable from the quota response", async () => {
    const app = createApp("App", { rateLimit: 3 });

    network.hold();
    const held = [send(app), send(app)];

    await network.waitForPausedLookups(2);
    const saturated = await send(app);

    await expectSaturated(saturated);

    network.release();
    await Promise.all(held);

    const limited = await send(app);

    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).not.toBe("10");
    await expect(limited.json()).resolves.toStrictEqual({
      error: "Rate limit exceeded",
      ok: false,
    });
  });
});

// -----------------------------------------------------------------------------
// AC3: idempotency
// -----------------------------------------------------------------------------

describe("api.send idempotency", () => {
  it("replays an existing job without a download, also after the URL has expired", async () => {
    const app = createApp("App");
    const first = await send(app, { idempotencyKey: "key-1" });
    const { jobId } = (await first.json()) as { jobId: string };

    expect(first.status).toBe(200);
    expect(network.transportCalls).toHaveLength(1);

    // The signed URL has expired: the storage host answers 403 from now on.
    network.routes = {};
    network.lookups.length = 0;
    network.transportCalls.length = 0;

    for (const deliveryMode of ["queued", "direct"] as const) {
      const replay = await send(app, { deliveryMode, idempotencyKey: "key-1" });

      expect(replay.status).toBe(200);
      await expect(replay.json()).resolves.toMatchObject({ jobId, ok: true });
    }

    expectNothingFetched();
    expect(backend.listJobs()).toHaveLength(1);
  });

  it("replays a direct send without fetching or sending the mail twice", async () => {
    const app = createApp("App");
    const first = await send(app, { deliveryMode: "direct", idempotencyKey: "key-direct" });
    const { jobId } = (await first.json()) as { jobId: string };

    network.routes = {};
    network.lookups.length = 0;
    network.transportCalls.length = 0;

    const replay = await send(app, { deliveryMode: "direct", idempotencyKey: "key-direct" });

    expect(replay.status).toBe(200);
    await expect(replay.json()).resolves.toMatchObject({ jobId, ok: true, status: "sent" });
    expect(sendMail).toHaveBeenCalledTimes(1);
    expectNothingFetched();
  });

  it("replays while the download capacity is exhausted", async () => {
    const app = createApp("App");
    const { jobId } = (await (await send(app, { idempotencyKey: "key-busy" })).json()) as {
      jobId: string;
    };

    network.hold();
    const held = [
      send(app, { idempotencyKey: "other-1" }),
      send(app, { idempotencyKey: "other-2" }),
    ];

    await network.waitForPausedLookups(2);

    const replay = await send(app, { idempotencyKey: "key-busy" });

    expect(replay.status).toBe(200);
    await expect(replay.json()).resolves.toMatchObject({ jobId });
    expect(network.lookups).toHaveLength(3);

    network.release();
    await Promise.all(held);
  });

  it("creates one job for two concurrent submissions with the same key", async () => {
    const app = createApp("App");

    network.hold();
    const first = send(app, { idempotencyKey: "key-race" });
    const second = send(app, { idempotencyKey: "key-race" });

    await network.waitForPausedLookups(2);
    expect(backend.listJobs()).toStrictEqual([]);
    network.release();

    const bodies: Array<{ jobId: string }> = [];

    for (const pending of [first, second]) {
      bodies.push((await (await pending).json()) as { jobId: string });
    }

    expect(bodies[1].jobId).toBe(bodies[0].jobId);
    expect(backend.listJobs()).toHaveLength(1);
  });

  it("lets a retry with the same key succeed after a failed fetch", async () => {
    const app = createApp("App");

    network.routes = {};
    expect((await send(app, { idempotencyKey: "key-retry" })).status).toBe(502);
    expect(backend.listJobs()).toStrictEqual([]);

    network.routes = { "/a.pdf": ok("now-available") };
    const retry = await send(app, { idempotencyKey: "key-retry" });

    expect(retry.status).toBe(200);
    expect(backend.listJobs()).toHaveLength(1);
    expect(backend.listJobs()[0].attachments[0].contentBase64).toBe(encode("now-available"));
  });
});

// -----------------------------------------------------------------------------
// AC3: authorization at request entry
// -----------------------------------------------------------------------------

describe("api.send token changes during a download", () => {
  it.each([
    [
      "revoked",
      (app: TestApp) => {
        backend.revokeToken("system-admin-1", "systemAdmin", app.tokenId);
      },
    ],
    [
      "deleted",
      (app: TestApp) => {
        backend.deleteToken("system-admin-1", "systemAdmin", app.tokenId);
      },
    ],
  ])(
    "completes a request whose token was %s during the download and denies the next one without a fetch",
    async (_name, removeToken) => {
      const app = createApp("App");

      network.hold();
      const started = send(app);

      await network.waitForPausedLookups(1);
      removeToken(app);
      network.release();

      const completed = await started;

      expect(completed.status).toBe(200);
      expect(backend.listJobs()).toHaveLength(1);
      expect(backend.listJobs()[0].attachments[0].contentBase64).toBe(encode("content-a"));

      const lookupsBefore = network.lookups.length;
      const transportBefore = network.transportCalls.length;
      const next = await send(app);

      expect(next.status).toBe(401);
      expect(network.lookups).toHaveLength(lookupsBefore);
      expect(network.transportCalls).toHaveLength(transportBefore);
      expect(backend.listJobs()).toHaveLength(1);
    },
  );
});

// -----------------------------------------------------------------------------
// AC2: the shared deadline through the route
// -----------------------------------------------------------------------------

describe("api.send shared deadline", () => {
  const deadlineMs = 10_000;

  it("answers 504 when DNS does not finish, keeps the slot until the lookup settles and opens no late connection", async () => {
    const app = createApp("App");

    vi.useFakeTimers();
    network.hold();
    const timedOut = send(app);

    await network.waitForPausedLookups(1);
    await vi.advanceTimersByTimeAsync(deadlineMs);

    const response = await timedOut;

    expect(response.status).toBe(504);
    await expect(response.json()).resolves.toStrictEqual({
      error: DEADLINE_MESSAGE,
      issues: [{ message: DEADLINE_MESSAGE, path: ["attachments", 0] }],
      ok: false,
    });
    expectNoJob();
    expect(backend.listApiFailures()).toMatchObject([
      { httpStatus: 504, reasonCategory: "other", reasonMessage: DEADLINE_MESSAGE },
    ]);

    // The unfinished lookup still holds one of the two slots of the application.
    const second = send(app);

    await network.waitForPausedLookups(2);
    const rejected = await send(app);

    expect(rejected.status).toBe(429);
    expect(rejected.headers.get("Retry-After")).toBe("10");

    network.release();
    expect((await second).status).toBe(200);
    // Only the second submission opened a connection: the late answer of the first one did not.
    expect(network.transportCalls).toHaveLength(1);

    expect((await send(app)).status).toBe(200);
    expect(network.transportCalls).toHaveLength(2);
  });

  it("answers 504 when the body does not arrive in time and closes the connection", async () => {
    const app = createApp("App");
    let isPushed = false;
    const stream = new Readable({
      read() {
        if (!isPushed) {
          isPushed = true;
          this.push(Buffer.from("first-chunk"));
        }
      },
    });

    network.routes["/slow.pdf"] = { stream, type: "response" };
    vi.useFakeTimers();

    const pending = send(app, {
      attachments: [urlAttachment("/a.pdf"), urlAttachment("/slow.pdf")],
    });

    await vi.advanceTimersByTimeAsync(deadlineMs);

    const response = await pending;

    expect(response.status).toBe(504);
    await expect(response.json()).resolves.toMatchObject({
      issues: [{ message: DEADLINE_MESSAGE, path: ["attachments", 1] }],
    });
    expect(stream.destroyed).toBe(true);
    expect(network.requests.every((request) => request.destroyed)).toBe(true);
    expectNoJob();
  });
});

// -----------------------------------------------------------------------------
// AC3: redaction of signed URLs
// -----------------------------------------------------------------------------

describe("api.send redaction of signed URLs", () => {
  function expectRedacted(responseText: string): void {
    const failures = JSON.stringify(backend.listApiFailures());
    const output = logs.join("\n");

    expect(failures).not.toBe("[]");
    expect(output).toContain("[api-failure]");
    expect(output).toContain("api_request_rejected");

    for (const text of [responseText, output, failures, dumpDatabase()]) {
      expectNoSecret(text);
      expect(text).not.toContain("files.example.com/");
    }
  }

  it.each([
    [
      "a validation failure",
      [urlAttachment("/a.pdf", { url: `http://files.example.com/a.pdf?${SIGNED_QUERY}` })],
      400,
    ],
    [
      "a prohibited target",
      [urlAttachment("/a.pdf", { url: `https://127.0.0.1/a.pdf?${SIGNED_QUERY}` })],
      400,
    ],
    ["an HTTP error status", [urlAttachment("/denied.pdf")], 502],
    ["a failing connection", [urlAttachment("/refused.pdf")], 502],
    ["a prohibited redirect target", [urlAttachment("/moved.pdf")], 400],
    ["a size violation", [urlAttachment("/huge.pdf")], 413],
  ])(
    "keeps the URL out of the response, the log and the failure record for %s",
    async (_name, attachments, expected) => {
      const app = createApp("App");

      network.routes["/denied.pdf"] = status(403);
      network.routes["/refused.pdf"] = { type: "connect-error" };
      network.routes["/moved.pdf"] = redirectTo(`https://127.0.0.1/moved?${SIGNED_QUERY}`);
      network.routes["/huge.pdf"] = {
        headers: { "content-length": String(6 * MIB) },
        type: "response",
      };

      const response = await send(app, { attachments });

      expect(response.status).toBe(expected);
      expectRedacted(await response.text());
    },
  );

  it("keeps the URL out of the response, the log and the failure record for a timeout", async () => {
    const app = createApp("App");

    vi.useFakeTimers();
    network.hold();
    const pending = send(app, {
      attachments: [
        urlAttachment("/a.pdf", { url: `https://files.example.com/a.pdf?${SIGNED_QUERY}` }),
      ],
    });

    await network.waitForPausedLookups(1);
    await vi.advanceTimersByTimeAsync(10_000);

    const response = await pending;

    expect(response.status).toBe(504);
    expectRedacted(await response.text());
    network.release();
    await vi.advanceTimersByTimeAsync(0);
  });

  it("keeps the URL out of everything that is stored for an accepted job", async () => {
    const app = createApp("App");
    const response = await send(app, { deliveryMode: "direct" });

    expect(response.status).toBe(200);
    expectNoSecret(`${logs.join("\n")}\n${dumpDatabase()}\n${JSON.stringify(backend.listJobs())}`);
  });
});
