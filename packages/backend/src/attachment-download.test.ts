/* cspell:ignore oxlint sonarjs */
/* oxlint-disable no-magic-numbers, no-await-in-loop, require-unicode-regexp, vitest/expect-expect, vitest/no-conditional-in-test, vitest/require-top-level-describe -- Test literals (addresses, byte sizes, timings) are intentional; assertions live in the expectFailure helper; fixtures script the fake transport by call index; the cleanup hooks apply to every suite of this file. */
/* eslint-disable @typescript-eslint/no-unsafe-type-assertion, @typescript-eslint/promise-function-async, no-await-in-loop, vitest/require-top-level-describe -- The cleanup hooks apply to every suite of this file, and the fakes are cast to the Node HTTP types. */
import type { ClientRequest, IncomingMessage } from "node:http";
import type { RequestOptions } from "node:https";

import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  acquireAttachmentDownloadSlot,
  AttachmentDownloadError,
  type AttachmentDownloadErrorCode,
  attachmentDownloadLimits,
  type AttachmentResolver,
  downloadAttachments,
  resetAttachmentDownloadTestDependencies,
  setAttachmentDownloadTestDependencies,
  toPublicAddress,
} from "./attachment-download.js";
import {
  getReservedAttachmentBytes,
  type MailAttachment,
  type MailRequestAttachment,
  type MailUrlAttachment,
  sendMailPayloadLimits,
} from "./types.js";

const MIB = 1024 * 1024;
const PUBLIC_ADDRESS = "93.184.216.34";
const SECOND_PUBLIC_ADDRESS = "93.184.216.35";
const SECRET_QUERY = "X-Signature=s3cr3t-signature-value&X-Credential=AKIA-secret";
const DEADLINE_MS = attachmentDownloadLimits.deadlineMs;

// -----------------------------------------------------------------------------
// Fakes for the two boundaries: DNS and the HTTPS transport
// -----------------------------------------------------------------------------

type ResponseHop = {
  chunks?: Array<Buffer | string>;
  complete?: boolean;
  /** `close` sends neither Content-Length nor Transfer-Encoding, as a body delimited by the connection close does. */
  framing?: "close";
  headers?: Record<string, string>;
  statusCode?: number;
  stream?: Readable;
  type: "response";
};

type Hop =
  | ResponseHop
  | { type: "close-before-connect" }
  | { type: "connect-error" }
  | { type: "error-after-connect" }
  | { type: "never-connects" }
  | { type: "never-responds" };

type FakeResponse = IncomingMessage & { complete: boolean };

class FakeRequest extends EventEmitter {
  public destroyed = false;

  public ended = false;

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
    this.ended = true;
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
        new Error(`connect ECONNREFUSED https://files.example.com/?${SECRET_QUERY}`),
      );

      return;
    }

    if (hop.type === "close-before-connect") {
      this.emit("close");

      return;
    }

    if (hop.type === "never-connects") {
      return;
    }

    socket.emit("secureConnect");

    if (hop.type === "error-after-connect") {
      this.emit("error", new Error(`socket hang up for ?${SECRET_QUERY}`));

      return;
    }

    if (hop.type === "never-responds") {
      return;
    }

    this.response = createResponse(hop);
    this.emit("response", this.response);
  }
}

function createResponse(hop: ResponseHop): FakeResponse {
  const stream =
    hop.stream ??
    Readable.from(
      (hop.chunks ?? []).map((chunk) => Buffer.from(chunk)),
      { objectMode: true },
    );

  return Object.assign(stream, {
    complete: hop.complete ?? true,
    headers: withFraming(hop),
    statusCode: hop.statusCode ?? 200,
  }) as unknown as FakeResponse;
}

/**
 * Adds the chunked framing that Node.js reports for a response without Content-Length,
 * unless the hop sets its own framing.
 *
 * @param hop - The scripted response.
 * @returns The response headers including the framing header.
 */
function withFraming(hop: ResponseHop): Record<string, string> {
  const headers = hop.headers ?? {};

  if (hop.framing === "close" || "content-length" in headers || "transfer-encoding" in headers) {
    return headers;
  }

  return { ...headers, "transfer-encoding": "chunked" };
}

function createTransport(script: ((options: RequestOptions, call: number) => Hop) | Hop[]) {
  const calls: RequestOptions[] = [];
  const requests: FakeRequest[] = [];
  const request = vi.fn((options: RequestOptions): ClientRequest => {
    const call = calls.length;
    const hop =
      typeof script === "function"
        ? script(options, call)
        : (script as Array<Hop | undefined>)[call];

    if (hop === undefined) {
      throw new Error(`Unexpected transport call ${call + 1}`);
    }

    calls.push(options);
    const fake = new FakeRequest(hop);
    requests.push(fake);

    return fake as unknown as ClientRequest;
  });

  return { calls, request, requests };
}

function createLookup(table: Record<string, string[]>) {
  return vi.fn((hostname: string): Promise<Array<{ address: string }>> => {
    const answers = (table as Record<string, string[] | undefined>)[hostname];

    if (answers === undefined) {
      return Promise.reject(new Error(`getaddrinfo ENOTFOUND ${hostname}`));
    }

    return Promise.resolve(answers.map((address) => ({ address })));
  });
}

function createDeferredLookup() {
  const deferred = Promise.withResolvers<Array<{ address: string }>>();
  const lookup = vi.fn(async () => deferred.promise);

  return {
    lookup,
    reject(error: Error) {
      deferred.reject(error);
    },
    resolve(answers: string[]) {
      deferred.resolve(answers.map((address) => ({ address })));
    },
  };
}

type ResolverAnswer = "pending" | Error | string[];

function dnsError(code: string): Error {
  return Object.assign(new Error(`query ${code} files.example.com`), { code });
}

/**
 * Fakes the c-ares resolver behind the default lookup. A `pending` query settles
 * only through `cancel()`, which rejects it with `ECANCELLED` as c-ares does.
 *
 * @param answers - The answer per record type.
 * @param answers.v4 - Answer to the A query.
 * @param answers.v6 - Answer to the AAAA query.
 * @returns The resolver factory to inject and the spies on the resolver.
 */
function createFakeResolver(answers: { v4: ResolverAnswer; v6: ResolverAnswer }) {
  const pending: Array<(error: Error) => void> = [];
  const answer = async (value: ResolverAnswer): Promise<string[]> => {
    if (value === "pending") {
      return new Promise<string[]>((_resolve, reject) => {
        pending.push(reject);
      });
    }

    return value instanceof Error ? Promise.reject(value) : Promise.resolve(value);
  };
  const resolver = {
    cancel: vi.fn(() => {
      for (const reject of pending.splice(0)) {
        reject(dnsError("ECANCELLED"));
      }
    }),
    resolve4: vi.fn(async (_hostname: string) => answer(answers.v4)),
    resolve6: vi.fn(async (_hostname: string) => answer(answers.v6)),
  };

  return {
    createAttachmentResolver: () => resolver as unknown as AttachmentResolver,
    resolver,
  };
}

function ok(body: Buffer | string = "file-content", headers: Record<string, string> = {}): Hop {
  return { chunks: [body], headers, type: "response" };
}

function redirect(location: string | undefined, statusCode = 302): Hop {
  return {
    headers: location === undefined ? {} : { location },
    statusCode,
    type: "response",
  };
}

function chunksOf(size: number): Buffer[] {
  const full = Buffer.alloc(MIB, "a");
  const chunks: Buffer[] = [];

  for (let remaining = size; remaining > 0; remaining -= MIB) {
    chunks.push(remaining >= MIB ? full : full.subarray(0, remaining));
  }

  return chunks;
}

function sizedResponse(size: number, declareLength = true): Hop {
  return {
    chunks: chunksOf(size),
    headers: declareLength ? { "content-length": String(size) } : {},
    type: "response",
  };
}

function countingStream(totalChunks: number) {
  const state = { yielded: 0 };
  const chunk = Buffer.alloc(MIB, "a");
  const stream = Readable.from(
    (function* produce() {
      for (let index = 0; index < totalChunks; index += 1) {
        state.yielded += 1;
        yield chunk;
      }
    })(),
    { highWaterMark: 1, objectMode: true },
  );

  return { state, stream };
}

function createSlowBody(delayMs: number): Readable {
  return Readable.from(
    (async function* produce() {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, delayMs);
      });
      yield Buffer.from("slow-but-complete");
    })(),
    { objectMode: true },
  );
}

function urlAttachment(url: string, overrides: Partial<MailUrlAttachment> = {}): MailUrlAttachment {
  return {
    contentDisposition: "attachment",
    contentType: "application/pdf",
    filename: "report.pdf",
    url,
    ...overrides,
  };
}

function base64Attachment(overrides: Partial<MailAttachment> = {}): MailAttachment {
  return {
    contentBase64: Buffer.from("inline-content").toString("base64"),
    contentDisposition: "attachment",
    contentType: "text/plain",
    filename: "note.txt",
    ...overrides,
  };
}

let applicationCounter = 0;

function nextApplicationId(): string {
  applicationCounter += 1;

  return `app-download-${applicationCounter}`;
}

async function download(
  attachments: MailRequestAttachment[],
  applicationId = nextApplicationId(),
): Promise<MailAttachment[]> {
  const slot = acquireAttachmentDownloadSlot(applicationId);

  try {
    return await downloadAttachments(attachments, slot);
  } finally {
    slot.release();
  }
}

async function downloadOne(hop: Hop, index = 0): Promise<MailAttachment[]> {
  const transport = createTransport([hop]);

  setAttachmentDownloadTestDependencies({ requestAttachment: transport.request });

  try {
    return await download([
      ...Array.from({ length: index }, () => base64Attachment()),
      urlAttachment("https://files.example.com/a.pdf"),
    ]);
  } finally {
    expectAllClosed(transport);
  }
}

async function captureError(operation: Promise<unknown>): Promise<AttachmentDownloadError> {
  const outcome = await operation.then(
    (): null => null,
    (error: unknown) => error,
  );

  expect(outcome).toBeInstanceOf(AttachmentDownloadError);

  return outcome as AttachmentDownloadError;
}

async function expectFailure(
  operation: Promise<unknown>,
  code: AttachmentDownloadErrorCode,
  attachmentIndex = 0,
): Promise<void> {
  const error = await captureError(operation);

  expect({ attachmentIndex: error.attachmentIndex, code: error.code }).toStrictEqual({
    attachmentIndex,
    code,
  });
}

function expectNoHeldSlots(): void {
  const first = nextApplicationId();
  const second = nextApplicationId();
  const slots = [
    acquireAttachmentDownloadSlot(first),
    acquireAttachmentDownloadSlot(first),
    acquireAttachmentDownloadSlot(second),
    acquireAttachmentDownloadSlot(second),
  ];

  expect(() => acquireAttachmentDownloadSlot(nextApplicationId())).toThrow(
    expect.objectContaining({ code: "saturated" }),
  );

  for (const slot of slots) {
    slot.release();
  }
}

function expectAllClosed(transport: ReturnType<typeof createTransport>): void {
  for (const request of transport.requests) {
    expect(request.destroyed).toBe(true);
    expect(request.response?.destroyed ?? true).toBe(true);
  }
}

beforeEach(() => {
  vi.useRealTimers();
});

afterEach(() => {
  vi.useRealTimers();
  resetAttachmentDownloadTestDependencies();
  // The reset keeps held slots, so a test that leaves one behind fails here.
  expectNoHeldSlots();
});

// -----------------------------------------------------------------------------
// Destination policy
// -----------------------------------------------------------------------------

describe("toPublicAddress", () => {
  it.each([
    "93.184.216.34",
    "8.8.8.8",
    "11.0.0.0",
    "100.63.255.255",
    "100.128.0.0",
    "126.255.255.255",
    "128.0.0.1",
    "172.15.255.255",
    "172.32.0.0",
    "192.0.1.1",
    "192.169.0.1",
    "198.17.255.255",
    "198.20.0.0",
    "223.255.255.255",
  ])("returns the public IPv4 address %s unchanged", (address) => {
    expect(toPublicAddress(address)).toBe(address);
  });

  it.each([
    "0.0.0.1",
    "10.1.2.3",
    "100.64.0.1",
    "100.127.255.255",
    "127.0.0.1",
    "127.255.255.254",
    "169.254.169.254",
    "172.16.0.1",
    "172.31.255.255",
    "192.0.0.8",
    "192.0.2.1",
    "192.31.196.1",
    "192.52.193.1",
    "192.88.99.1",
    "192.168.1.1",
    "192.175.48.1",
    "198.18.0.1",
    "198.19.255.255",
    "198.51.100.1",
    "203.0.113.1",
    "224.0.0.1",
    "239.255.255.255",
    "240.0.0.1",
    "255.255.255.255",
  ])("rejects the special-purpose IPv4 address %s", (address) => {
    expect(toPublicAddress(address)).toBeUndefined();
  });

  it.each([
    "2606:4700:4700::1111",
    "2001:4860:4860::8888",
    "2001:200::1",
    "2003::1",
    "2620:4f:8001::1",
    "3fff:1000::1",
    "2a00:1450:4001:81b::200e",
  ])("returns the global unicast IPv6 address %s unchanged", (address) => {
    expect(toPublicAddress(address)).toBe(address);
  });

  it.each([
    "::",
    "::1",
    "::127.0.0.1",
    "fe80::1",
    "fc00::1",
    "fd12:3456::1",
    "ff02::1",
    "2001::1",
    "2001:1ff::1",
    "2001:db8::1",
    "2002:808:808::",
    "2620:4f:8000:1::1",
    "3fff::1",
    "3fff:fff::1",
    "64:ff9b::808:808",
    "64:ff9b:1::1",
  ])("rejects the non-public IPv6 address %s", (address) => {
    expect(toPublicAddress(address)).toBeUndefined();
  });

  it.each(["::ffff:7f00:1", "::ffff:127.0.0.1", "::ffff:a00:1", "::ffff:c0a8:101"])(
    "reduces the mapped address %s to the private IPv4 address it reaches and rejects it",
    (address) => {
      expect(toPublicAddress(address)).toBeUndefined();
    },
  );

  it.each([
    ["::ffff:808:808", "8.8.8.8"],
    ["::ffff:8.8.8.8", "8.8.8.8"],
    ["0:0:0:0:0:ffff:5db8:d822", PUBLIC_ADDRESS],
  ])("connects to the public IPv4 address behind the mapped address %s", (address, expected) => {
    expect(toPublicAddress(address)).toBe(expected);
  });

  it.each(["64:ff9b::7f00:1", "2002:7f00:1::", "2002:a00:1::"])(
    "rejects the translation address %s that embeds a private IPv4 address",
    (address) => {
      expect(toPublicAddress(address)).toBeUndefined();
    },
  );

  it.each([
    "fe80::1%eth0",
    "2606:4700:4700::1111%eth0",
    "2606:4700:4700::1111%1",
    "not-an-ip",
    "",
    " ",
    "[::1]",
    "1.2.3",
    "1.2.3.4.5",
    "256.1.1.1",
    "2130706433",
    "0x7f000001",
    "0x7f.1",
    "127.1",
    "010.0.0.1",
    "0177.0.0.1",
    "2606:4700:4700::zz",
    "2606:4700:4700::1111::1",
    "93.184.216.34/32",
  ])("fails closed for the scoped or unparsable address %j", (address) => {
    expect(toPublicAddress(address)).toBeUndefined();
  });
});

describe("getReservedAttachmentBytes", () => {
  it("counts only Base64 entries and treats a negative size estimate as zero", () => {
    expect(
      getReservedAttachmentBytes([
        base64Attachment({ contentBase64: Buffer.alloc(10).toString("base64") }),
        urlAttachment("https://files.example.com/a.pdf"),
        base64Attachment({ contentBase64: "=" }),
      ]),
    ).toBe(10);
  });
});

// -----------------------------------------------------------------------------
// Concurrency slots
// -----------------------------------------------------------------------------

describe("acquireAttachmentDownloadSlot", () => {
  it("lets one application hold at most two slots", () => {
    const application = nextApplicationId();
    const first = acquireAttachmentDownloadSlot(application);
    const second = acquireAttachmentDownloadSlot(application);

    expect(() => acquireAttachmentDownloadSlot(application)).toThrow(
      expect.objectContaining({
        attachmentIndex: undefined,
        code: "saturated",
        message: "Too many concurrent attachment downloads",
      }),
    );

    const other = acquireAttachmentDownloadSlot(nextApplicationId());

    other.release();
    second.release();
    first.release();
  });

  it("allows four slots per process and rejects the fifth from any application", () => {
    const slots = [
      acquireAttachmentDownloadSlot(nextApplicationId()),
      acquireAttachmentDownloadSlot(nextApplicationId()),
      acquireAttachmentDownloadSlot(nextApplicationId()),
      acquireAttachmentDownloadSlot(nextApplicationId()),
    ];

    expect(() => acquireAttachmentDownloadSlot(nextApplicationId())).toThrow(
      expect.objectContaining({ code: "saturated" }),
    );

    for (const slot of slots) {
      slot.release();
    }
  });

  it("recovers capacity after a release at the global and the per-application limit", () => {
    const busy = nextApplicationId();
    const first = acquireAttachmentDownloadSlot(busy);
    const second = acquireAttachmentDownloadSlot(busy);
    const third = acquireAttachmentDownloadSlot(nextApplicationId());
    const fourth = acquireAttachmentDownloadSlot(nextApplicationId());

    expect(() => acquireAttachmentDownloadSlot(busy)).toThrow(
      expect.objectContaining({ code: "saturated" }),
    );
    expect(() => acquireAttachmentDownloadSlot(nextApplicationId())).toThrow(
      expect.objectContaining({ code: "saturated" }),
    );

    third.release();
    // A global slot is free again, but the application is still at its own limit.
    expect(() => acquireAttachmentDownloadSlot(busy)).toThrow(
      expect.objectContaining({ code: "saturated" }),
    );
    const replacement = acquireAttachmentDownloadSlot(nextApplicationId());

    second.release();
    const again = acquireAttachmentDownloadSlot(busy);

    for (const slot of [first, again, fourth, replacement]) {
      slot.release();
    }
  });

  it("frees the capacity only once when a slot is released twice", () => {
    const application = nextApplicationId();
    const first = acquireAttachmentDownloadSlot(application);
    const second = acquireAttachmentDownloadSlot(application);

    first.release();
    first.release();
    const third = acquireAttachmentDownloadSlot(application);

    expect(() => acquireAttachmentDownloadSlot(application)).toThrow(
      expect.objectContaining({ code: "saturated" }),
    );

    second.release();
    third.release();
  });

  it("keeps a released slot occupied until a tracked operation settles", async () => {
    const application = nextApplicationId();
    const first = acquireAttachmentDownloadSlot(application);
    const second = acquireAttachmentDownloadSlot(application);
    const pending = Promise.withResolvers<string>();
    const tracked = first.track(pending.promise);

    first.release();
    expect(() => acquireAttachmentDownloadSlot(application)).toThrow(
      expect.objectContaining({ code: "saturated" }),
    );

    pending.resolve("late");
    await expect(tracked).resolves.toBe("late");
    const replacement = acquireAttachmentDownloadSlot(application);

    second.release();
    replacement.release();
  });

  it("frees the slot after a tracked operation rejected and still reports the rejection", async () => {
    const application = nextApplicationId();
    const first = acquireAttachmentDownloadSlot(application);
    const second = acquireAttachmentDownloadSlot(application);
    const tracked = first.track(Promise.reject(new Error("lookup failed")));

    first.release();
    await expect(tracked).rejects.toThrow("lookup failed");
    const replacement = acquireAttachmentDownloadSlot(application);

    second.release();
    replacement.release();
  });
});

// -----------------------------------------------------------------------------
// Static URL policy: no lookup and no connection
// -----------------------------------------------------------------------------

describe("downloadAttachments destination policy before any request", () => {
  it.each([
    ["a plain HTTP URL", "http://files.example.com/a.pdf"],
    ["an uppercase HTTP scheme", "HTTP://files.example.com/a.pdf"],
    ["a URL with userinfo", "https://user:password@files.example.com/a.pdf"],
    ["a URL with a user only", "https://token@files.example.com/a.pdf"],
    ["another port", "https://files.example.com:8443/a.pdf"],
    ["port 80", "https://files.example.com:80/a.pdf"],
    ["an IPv4 loopback literal", "https://127.0.0.1/a.pdf"],
    ["a private IPv4 literal", "https://10.0.0.1/a.pdf"],
    ["the metadata address", "https://169.254.169.254/latest/meta-data"],
    ["an IPv6 loopback literal", "https://[::1]/a.pdf"],
    ["an IPv4-mapped IPv6 loopback literal", "https://[::ffff:7f00:1]/a.pdf"],
    ["a dotted IPv4-mapped literal", "https://[::ffff:127.0.0.1]/a.pdf"],
    ["a NAT64 literal embedding loopback", "https://[64:ff9b::7f00:1]/a.pdf"],
    ["a 6to4 literal embedding loopback", "https://[2002:7f00:1::]/a.pdf"],
    ["a decimal IPv4 literal", "https://2130706433/a.pdf"],
    ["a hexadecimal IPv4 literal", "https://0x7f000001/a.pdf"],
    ["an octal IPv4 literal", "https://0177.0.0.1/a.pdf"],
    ["a shortened IPv4 literal", "https://127.1/a.pdf"],
    ["a unique local IPv6 literal", "https://[fd00::1]/a.pdf"],
    ["a link-local IPv6 literal", "https://[fe80::1]/a.pdf"],
  ])("rejects %s without a lookup or a connection", async (_name, url) => {
    const lookup = createLookup({ "files.example.com": [PUBLIC_ADDRESS] });
    const transport = createTransport([]);

    setAttachmentDownloadTestDependencies({
      lookupAttachmentHost: lookup,
      requestAttachment: transport.request,
    });

    await expectFailure(download([urlAttachment(url)]), "target_not_allowed");
    expect(lookup).not.toHaveBeenCalled();
    expect(transport.request).not.toHaveBeenCalled();
  });

  it("rejects a prohibited later attachment before the first attachment is requested", async () => {
    const lookup = createLookup({ "files.example.com": [PUBLIC_ADDRESS] });
    const transport = createTransport([ok()]);

    setAttachmentDownloadTestDependencies({
      lookupAttachmentHost: lookup,
      requestAttachment: transport.request,
    });

    await expectFailure(
      download([
        urlAttachment("https://files.example.com/first.pdf"),
        base64Attachment(),
        urlAttachment("https://127.0.0.1/second.pdf"),
      ]),
      "target_not_allowed",
      2,
    );
    expect(lookup).not.toHaveBeenCalled();
    expect(transport.request).not.toHaveBeenCalled();
  });

  it("accepts an explicit port 443 and connects to port 443", async () => {
    const transport = createTransport([ok()]);

    setAttachmentDownloadTestDependencies({
      lookupAttachmentHost: createLookup({ "files.example.com": [PUBLIC_ADDRESS] }),
      requestAttachment: transport.request,
    });

    await download([urlAttachment("https://files.example.com:443/a.pdf")]);

    expect(transport.calls[0]).toMatchObject({ host: PUBLIC_ADDRESS, port: 443 });
  });
});

// -----------------------------------------------------------------------------
// Address policy at connection time
// -----------------------------------------------------------------------------

describe("downloadAttachments address policy", () => {
  it("connects to the checked address with hostname based TLS verification and fixed request options", async () => {
    const lookup = createLookup({ "files.example.com": [PUBLIC_ADDRESS] });
    const transport = createTransport([ok("pdf-bytes")]);

    setAttachmentDownloadTestDependencies({
      lookupAttachmentHost: lookup,
      requestAttachment: transport.request,
    });

    const [resolved] = await download([
      urlAttachment(`https://files.example.com/a/b.pdf?${SECRET_QUERY}`),
    ]);

    expect(lookup).toHaveBeenCalledExactlyOnceWith("files.example.com", expect.any(AbortSignal));
    expect(transport.calls).toStrictEqual([
      {
        agent: false,
        headers: {
          Accept: "*/*",
          "Accept-Encoding": "identity",
          Host: "files.example.com",
          "User-Agent": "relanto",
        },
        host: PUBLIC_ADDRESS,
        method: "GET",
        path: `/a/b.pdf?${SECRET_QUERY}`,
        port: 443,
        rejectUnauthorized: true,
        servername: "files.example.com",
      },
    ]);
    expect(Buffer.from(resolved.contentBase64, "base64").toString()).toBe("pdf-bytes");
  });

  it("sends the hostname without a trailing dot as TLS server name", async () => {
    const transport = createTransport([ok()]);

    setAttachmentDownloadTestDependencies({
      lookupAttachmentHost: createLookup({ "files.example.com.": [PUBLIC_ADDRESS] }),
      requestAttachment: transport.request,
    });

    await download([urlAttachment("https://files.example.com./a.pdf")]);

    expect(transport.calls[0]).toMatchObject({
      host: PUBLIC_ADDRESS,
      servername: "files.example.com",
    });
  });

  it("connects to a public IPv4 literal directly with an empty server name and no lookup", async () => {
    const lookup = createLookup({});
    const transport = createTransport([ok()]);

    setAttachmentDownloadTestDependencies({
      lookupAttachmentHost: lookup,
      requestAttachment: transport.request,
    });

    await download([urlAttachment(`https://${PUBLIC_ADDRESS}/a.pdf`)]);

    expect(lookup).not.toHaveBeenCalled();
    expect(transport.calls[0]).toMatchObject({ host: PUBLIC_ADDRESS, servername: "" });
  });

  it("connects to a public IPv6 literal and reduces a public mapped literal to its IPv4 address", async () => {
    const lookup = createLookup({});
    const transport = createTransport([ok(), ok()]);

    setAttachmentDownloadTestDependencies({
      lookupAttachmentHost: lookup,
      requestAttachment: transport.request,
    });

    await download([
      urlAttachment("https://[2606:4700:4700::1111]/a.pdf"),
      urlAttachment("https://[::ffff:808:808]/b.pdf"),
    ]);

    expect(lookup).not.toHaveBeenCalled();
    expect(transport.calls.map(({ host, servername }) => ({ host, servername }))).toStrictEqual([
      { host: "2606:4700:4700::1111", servername: "" },
      { host: "8.8.8.8", servername: "" },
    ]);
  });

  it("reduces a public IPv4-mapped DNS answer to the IPv4 address it reaches", async () => {
    const transport = createTransport([ok()]);

    setAttachmentDownloadTestDependencies({
      lookupAttachmentHost: createLookup({ "files.example.com": ["::ffff:808:808"] }),
      requestAttachment: transport.request,
    });

    await download([urlAttachment("https://files.example.com/a.pdf")]);

    expect(transport.calls[0]).toMatchObject({ host: "8.8.8.8", servername: "files.example.com" });
  });

  it.each([
    "127.0.0.1",
    "10.0.0.1",
    "169.254.169.254",
    "::1",
    "::ffff:7f00:1",
    "64:ff9b::7f00:1",
    "2002:7f00:1::",
    "fe80::1%eth0",
    "2606:4700:4700::1111%eth0",
    "not-an-ip",
    "",
    "2130706433",
    "0x7f.1",
  ])("never connects when the only DNS answer is %j", async (answer) => {
    const transport = createTransport([]);

    setAttachmentDownloadTestDependencies({
      lookupAttachmentHost: createLookup({ "files.example.com": [answer] }),
      requestAttachment: transport.request,
    });

    await expectFailure(
      download([urlAttachment("https://files.example.com/a.pdf")]),
      "target_not_allowed",
    );
    expect(transport.request).not.toHaveBeenCalled();
  });

  it("rejects the whole host when one DNS answer is prohibited among public ones", async () => {
    const transport = createTransport([]);

    setAttachmentDownloadTestDependencies({
      lookupAttachmentHost: createLookup({
        "files.example.com": [PUBLIC_ADDRESS, "10.0.0.5", SECOND_PUBLIC_ADDRESS],
      }),
      requestAttachment: transport.request,
    });

    await expectFailure(
      download([urlAttachment("https://files.example.com/a.pdf")]),
      "target_not_allowed",
    );
    expect(transport.request).not.toHaveBeenCalled();
  });

  it("reports an unresolvable host as a retrieval failure without connecting", async () => {
    const transport = createTransport([]);

    setAttachmentDownloadTestDependencies({
      lookupAttachmentHost: createLookup({}),
      requestAttachment: transport.request,
    });

    await expectFailure(
      download([urlAttachment("https://missing.example.com/a.pdf")]),
      "connection_failed",
    );
    expect(transport.request).not.toHaveBeenCalled();
  });

  it("reports an empty DNS answer as a retrieval failure without connecting", async () => {
    const transport = createTransport([]);

    setAttachmentDownloadTestDependencies({
      lookupAttachmentHost: createLookup({ "files.example.com": [] }),
      requestAttachment: transport.request,
    });

    await expectFailure(
      download([urlAttachment("https://files.example.com/a.pdf")]),
      "connection_failed",
    );
    expect(transport.request).not.toHaveBeenCalled();
  });

  it("looks the host up once and tries the approved addresses in order", async () => {
    const lookup = createLookup({
      "files.example.com": [PUBLIC_ADDRESS, "2606:4700:4700::1111", SECOND_PUBLIC_ADDRESS],
    });
    const transport = createTransport([
      { type: "connect-error" },
      { type: "close-before-connect" },
      ok(),
    ]);

    setAttachmentDownloadTestDependencies({
      lookupAttachmentHost: lookup,
      requestAttachment: transport.request,
    });

    await download([urlAttachment("https://files.example.com/a.pdf")]);

    expect(lookup).toHaveBeenCalledTimes(1);
    expect(transport.calls.map(({ host }) => host)).toStrictEqual([
      PUBLIC_ADDRESS,
      "2606:4700:4700::1111",
      SECOND_PUBLIC_ADDRESS,
    ]);
    expectAllClosed(transport);
  });

  it("succeeds through the second approved address when the first is unreachable", async () => {
    const transport = createTransport([{ type: "connect-error" }, ok("second")]);

    setAttachmentDownloadTestDependencies({
      lookupAttachmentHost: createLookup({
        "files.example.com": [PUBLIC_ADDRESS, SECOND_PUBLIC_ADDRESS],
      }),
      requestAttachment: transport.request,
    });

    const [resolved] = await download([urlAttachment("https://files.example.com/a.pdf")]);

    expect(Buffer.from(resolved.contentBase64, "base64").toString()).toBe("second");
    expect(transport.calls.map(({ host }) => host)).toStrictEqual([
      PUBLIC_ADDRESS,
      SECOND_PUBLIC_ADDRESS,
    ]);
  });

  it("reports a retrieval failure when every approved address is unreachable", async () => {
    const transport = createTransport([{ type: "connect-error" }, { type: "connect-error" }]);

    setAttachmentDownloadTestDependencies({
      lookupAttachmentHost: createLookup({
        "files.example.com": [PUBLIC_ADDRESS, SECOND_PUBLIC_ADDRESS],
      }),
      requestAttachment: transport.request,
    });

    await expectFailure(
      download([urlAttachment("https://files.example.com/a.pdf")]),
      "connection_failed",
    );
    expect(transport.request).toHaveBeenCalledTimes(2);
  });

  it("does not try another address after the connection was established and then failed", async () => {
    const transport = createTransport([{ type: "error-after-connect" }, ok()]);

    setAttachmentDownloadTestDependencies({
      lookupAttachmentHost: createLookup({
        "files.example.com": [PUBLIC_ADDRESS, SECOND_PUBLIC_ADDRESS],
      }),
      requestAttachment: transport.request,
    });

    await expectFailure(
      download([urlAttachment("https://files.example.com/a.pdf")]),
      "invalid_response",
    );
    expect(transport.request).toHaveBeenCalledTimes(1);
  });

  it("gives an address that drops packets only its share of the remaining time", async () => {
    vi.useFakeTimers();
    const transport = createTransport([{ type: "never-connects" }, ok("second")]);

    setAttachmentDownloadTestDependencies({
      lookupAttachmentHost: createLookup({
        "files.example.com": [PUBLIC_ADDRESS, SECOND_PUBLIC_ADDRESS],
      }),
      requestAttachment: transport.request,
    });

    const result = download([urlAttachment("https://files.example.com/a.pdf")]);

    await vi.advanceTimersByTimeAsync(DEADLINE_MS / 2 - 1);
    expect(transport.request).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);

    const [resolved] = await result;

    expect(Buffer.from(resolved.contentBase64, "base64").toString()).toBe("second");
    expect(transport.calls.map(({ host }) => host)).toStrictEqual([
      PUBLIC_ADDRESS,
      SECOND_PUBLIC_ADDRESS,
    ]);
    expect(transport.requests[0].destroyed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps no listener-less error event on the request after the download", async () => {
    const transport = createTransport([ok()]);

    setAttachmentDownloadTestDependencies({
      lookupAttachmentHost: createLookup({ "files.example.com": [PUBLIC_ADDRESS] }),
      requestAttachment: transport.request,
    });

    await download([urlAttachment("https://files.example.com/a.pdf")]);

    const [request] = transport.requests;

    expect(() => request.emit("error", new Error("late socket failure"))).not.toThrow();
    expect(() => request.response?.emit("error", new Error("late response failure"))).not.toThrow();
  });
});

// -----------------------------------------------------------------------------
// Redirects
// -----------------------------------------------------------------------------

describe("downloadAttachments redirects", () => {
  it.each([301, 302, 303, 307, 308])("follows a %i redirect", async (status) => {
    const transport = createTransport([redirect("/moved/a.pdf", status), ok("moved")]);

    setAttachmentDownloadTestDependencies({
      lookupAttachmentHost: createLookup({ "files.example.com": [PUBLIC_ADDRESS] }),
      requestAttachment: transport.request,
    });

    const [resolved] = await download([urlAttachment("https://files.example.com/a.pdf")]);

    expect(Buffer.from(resolved.contentBase64, "base64").toString()).toBe("moved");
    expect(transport.calls.map(({ path }) => path)).toStrictEqual(["/a.pdf", "/moved/a.pdf"]);
    expectAllClosed(transport);
  });

  it.each([300, 304, 305])("does not follow a %i response", async (status) => {
    const transport = createTransport([redirect("/moved/a.pdf", status)]);

    setAttachmentDownloadTestDependencies({
      lookupAttachmentHost: createLookup({ "files.example.com": [PUBLIC_ADDRESS] }),
      requestAttachment: transport.request,
    });

    await expectFailure(
      download([urlAttachment("https://files.example.com/a.pdf")]),
      "invalid_response",
    );
    expect(transport.request).toHaveBeenCalledTimes(1);
  });

  it("resolves relative, absolute and protocol-relative targets against the current URL", async () => {
    const transport = createTransport([
      redirect("next/b.pdf?page=2"),
      redirect("https://cdn.example.net/c.pdf?token=1"),
      redirect("//other.example.org/d.pdf"),
      ok("done"),
    ]);
    const lookup = createLookup({
      "cdn.example.net": [SECOND_PUBLIC_ADDRESS],
      "files.example.com": [PUBLIC_ADDRESS],
      "other.example.org": ["8.8.4.4"],
    });

    setAttachmentDownloadTestDependencies({
      lookupAttachmentHost: lookup,
      requestAttachment: transport.request,
    });

    await download([urlAttachment("https://files.example.com/dir/a.pdf")]);

    expect(
      transport.calls.map(({ host, path, servername }) => ({ host, path, servername })),
    ).toStrictEqual([
      { host: PUBLIC_ADDRESS, path: "/dir/a.pdf", servername: "files.example.com" },
      { host: PUBLIC_ADDRESS, path: "/dir/next/b.pdf?page=2", servername: "files.example.com" },
      { host: SECOND_PUBLIC_ADDRESS, path: "/c.pdf?token=1", servername: "cdn.example.net" },
      { host: "8.8.4.4", path: "/d.pdf", servername: "other.example.org" },
    ]);
  });

  it("sends the same fixed headers on every hop and never forwards caller data", async () => {
    const transport = createTransport([
      {
        headers: { location: "/b.pdf", "set-cookie": "session=1" },
        statusCode: 302,
        type: "response",
      },
      ok(),
    ]);

    setAttachmentDownloadTestDependencies({
      lookupAttachmentHost: createLookup({ "files.example.com": [PUBLIC_ADDRESS] }),
      requestAttachment: transport.request,
    });

    await download([urlAttachment(`https://files.example.com/a.pdf?${SECRET_QUERY}`)]);

    for (const options of transport.calls) {
      expect(options.method).toBe("GET");
      expect(options.headers).toStrictEqual({
        Accept: "*/*",
        "Accept-Encoding": "identity",
        Host: "files.example.com",
        "User-Agent": "relanto",
      });
    }
  });

  it("follows three redirects and rejects the fourth without another request", async () => {
    const accepted = createTransport([
      redirect("/1"),
      redirect("/2"),
      redirect("/3"),
      ok("after-three"),
    ]);

    setAttachmentDownloadTestDependencies({
      lookupAttachmentHost: createLookup({ "files.example.com": [PUBLIC_ADDRESS] }),
      requestAttachment: accepted.request,
    });

    await download([urlAttachment("https://files.example.com/a.pdf")]);
    expect(accepted.request).toHaveBeenCalledTimes(4);

    const rejected = createTransport([
      redirect("/1"),
      redirect("/2"),
      redirect("/3"),
      redirect("/4"),
      ok("never-requested"),
    ]);

    setAttachmentDownloadTestDependencies({ requestAttachment: rejected.request });

    await expectFailure(
      download([urlAttachment("https://files.example.com/a.pdf")]),
      "too_many_redirects",
    );
    expect(rejected.request).toHaveBeenCalledTimes(4);
    expectAllClosed(rejected);
  });

  it("counts redirects per attachment", async () => {
    const transport = createTransport([
      redirect("/1"),
      redirect("/2"),
      redirect("/3"),
      ok("first"),
      redirect("/1"),
      redirect("/2"),
      redirect("/3"),
      ok("second"),
    ]);

    setAttachmentDownloadTestDependencies({
      lookupAttachmentHost: createLookup({ "files.example.com": [PUBLIC_ADDRESS] }),
      requestAttachment: transport.request,
    });

    const resolved = await download([
      urlAttachment("https://files.example.com/a.pdf"),
      urlAttachment("https://files.example.com/b.pdf", { filename: "b.pdf" }),
    ]);

    expect(resolved).toHaveLength(2);
    expect(transport.request).toHaveBeenCalledTimes(8);
  });

  it.each([
    ["HTTP", "http://files.example.com/b.pdf"],
    ["another port", "https://files.example.com:8443/b.pdf"],
    ["userinfo", "https://user:secret@files.example.com/b.pdf"],
    ["an IPv4 loopback literal", "https://127.0.0.1/b.pdf"],
    ["a private IPv4 literal", "https://192.168.0.10/b.pdf"],
    ["the metadata address", "https://169.254.169.254/latest/meta-data"],
    ["an IPv6 loopback literal", "https://[::1]/b.pdf"],
    ["a mapped IPv6 literal", "https://[::ffff:7f00:1]/b.pdf"],
    ["a NAT64 literal", "https://[64:ff9b::7f00:1]/b.pdf"],
    ["a 6to4 literal", "https://[2002:7f00:1::]/b.pdf"],
    ["a decimal IPv4 literal", "https://2130706433/b.pdf"],
    ["a hexadecimal IPv4 literal", "https://0x7f000001/b.pdf"],
    ["a protocol-relative loopback literal", "//127.0.0.1/b.pdf"],
  ])("rejects a redirect to %s and makes no further request", async (_name, location) => {
    const transport = createTransport([redirect(location), ok("must-not-be-requested")]);
    const lookup = createLookup({ "files.example.com": [PUBLIC_ADDRESS] });

    setAttachmentDownloadTestDependencies({
      lookupAttachmentHost: lookup,
      requestAttachment: transport.request,
    });

    await expectFailure(
      download([urlAttachment("https://files.example.com/a.pdf")]),
      "target_not_allowed",
    );
    expect(transport.request).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledTimes(1);
    expectAllClosed(transport);
  });

  it("rejects a redirect to a host whose DNS answers are prohibited after looking it up", async () => {
    const transport = createTransport([redirect("https://internal.example.net/b.pdf"), ok()]);
    const lookup = createLookup({
      "files.example.com": [PUBLIC_ADDRESS],
      "internal.example.net": ["10.1.2.3"],
    });

    setAttachmentDownloadTestDependencies({
      lookupAttachmentHost: lookup,
      requestAttachment: transport.request,
    });

    await expectFailure(
      download([urlAttachment("https://files.example.com/a.pdf")]),
      "target_not_allowed",
    );
    expect(lookup).toHaveBeenCalledWith("internal.example.net", expect.any(AbortSignal));
    expect(transport.request).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a mapped answer", ["::ffff:7f00:1"]],
    ["a NAT64 answer", ["64:ff9b::7f00:1"]],
    ["a 6to4 answer", ["2002:7f00:1::"]],
    ["a scoped answer", ["fe80::1%eth0"]],
    ["an unparsable answer", ["not-an-ip"]],
    ["one prohibited answer among public ones", [SECOND_PUBLIC_ADDRESS, "172.16.0.1"]],
  ])("rejects a redirect whose host answers with %s", async (_name, answers) => {
    const transport = createTransport([redirect("https://cdn.example.net/b.pdf"), ok()]);

    setAttachmentDownloadTestDependencies({
      lookupAttachmentHost: createLookup({
        "cdn.example.net": answers,
        "files.example.com": [PUBLIC_ADDRESS],
      }),
      requestAttachment: transport.request,
    });

    await expectFailure(
      download([urlAttachment("https://files.example.com/a.pdf")]),
      "target_not_allowed",
    );
    expect(transport.request).toHaveBeenCalledTimes(1);
  });

  it("applies the address fallback on a redirect hop", async () => {
    const transport = createTransport([
      redirect("https://cdn.example.net/b.pdf"),
      { type: "connect-error" },
      ok("from-second-cdn-address"),
    ]);

    setAttachmentDownloadTestDependencies({
      lookupAttachmentHost: createLookup({
        "cdn.example.net": ["8.8.4.4", "8.8.8.8"],
        "files.example.com": [PUBLIC_ADDRESS],
      }),
      requestAttachment: transport.request,
    });

    await download([urlAttachment("https://files.example.com/a.pdf")]);

    expect(transport.calls.map(({ host }) => host)).toStrictEqual([
      PUBLIC_ADDRESS,
      "8.8.4.4",
      "8.8.8.8",
    ]);
  });

  it("reports a redirect without a usable Location header as an invalid response", async () => {
    for (const hop of [redirect(undefined), redirect("https://")]) {
      const transport = createTransport([hop]);

      setAttachmentDownloadTestDependencies({
        lookupAttachmentHost: createLookup({ "files.example.com": [PUBLIC_ADDRESS] }),
        requestAttachment: transport.request,
      });

      await expectFailure(
        download([urlAttachment("https://files.example.com/a.pdf")]),
        "invalid_response",
      );
      expect(transport.request).toHaveBeenCalledTimes(1);
    }
  });

  it("reports the index of the attachment whose redirect is rejected", async () => {
    const transport = createTransport([ok("first"), redirect("https://127.0.0.1/b.pdf")]);

    setAttachmentDownloadTestDependencies({
      lookupAttachmentHost: createLookup({ "files.example.com": [PUBLIC_ADDRESS] }),
      requestAttachment: transport.request,
    });

    await expectFailure(
      download([
        urlAttachment("https://files.example.com/a.pdf"),
        base64Attachment(),
        urlAttachment("https://files.example.com/b.pdf"),
      ]),
      "target_not_allowed",
      2,
    );
  });
});

// -----------------------------------------------------------------------------
// Responses and streamed limits
// -----------------------------------------------------------------------------

describe("downloadAttachments responses", () => {
  beforeEach(() => {
    setAttachmentDownloadTestDependencies({
      lookupAttachmentHost: createLookup({ "files.example.com": [PUBLIC_ADDRESS] }),
    });
  });

  it("returns every attachment in its stored form and keeps the original order and metadata", async () => {
    const transport = createTransport([ok("first-file"), ok("second-file")]);
    const inline = base64Attachment({ filename: "middle.txt" });

    setAttachmentDownloadTestDependencies({ requestAttachment: transport.request });

    const resolved = await download([
      urlAttachment("https://files.example.com/a.pdf", {
        cid: "logo",
        contentDisposition: "inline",
        contentType: "image/png",
        filename: "logo.png",
      }),
      inline,
      urlAttachment("https://files.example.com/b.pdf", { filename: "b.pdf" }),
    ]);

    expect(resolved).toStrictEqual([
      {
        cid: "logo",
        contentBase64: Buffer.from("first-file").toString("base64"),
        contentDisposition: "inline",
        contentType: "image/png",
        filename: "logo.png",
      },
      inline,
      {
        contentBase64: Buffer.from("second-file").toString("base64"),
        contentDisposition: "attachment",
        contentType: "application/pdf",
        filename: "b.pdf",
      },
    ]);
    expect(resolved.every((attachment) => !("url" in attachment))).toBe(true);
  });

  it("passes Base64-only attachments through without a lookup or a connection", async () => {
    const lookup = createLookup({});
    const transport = createTransport([]);
    const attachments = [base64Attachment(), base64Attachment({ filename: "other.txt" })];

    setAttachmentDownloadTestDependencies({
      lookupAttachmentHost: lookup,
      requestAttachment: transport.request,
    });

    await expect(download(attachments)).resolves.toStrictEqual(attachments);
    expect(lookup).not.toHaveBeenCalled();
    expect(transport.request).not.toHaveBeenCalled();
  });

  it("closes the request and the response of a successful download", async () => {
    const transport = createTransport([ok("done")]);

    setAttachmentDownloadTestDependencies({ requestAttachment: transport.request });

    await download([urlAttachment("https://files.example.com/a.pdf")]);

    expect(transport.requests[0].ended).toBe(true);
    expectAllClosed(transport);
  });

  it.each([201, 202, 204, 206, 400, 403, 404, 410, 500, 503])(
    "rejects the HTTP status %i",
    async (statusCode) => {
      await expectFailure(
        downloadOne({
          chunks: ["partial"],
          headers: { "content-range": "bytes 0-6/100" },
          statusCode,
          type: "response",
        }),
        "invalid_response",
      );
    },
  );

  it.each(["gzip", "br", "deflate", "gzip, br", "identity, gzip"])(
    "rejects the content encoding %j",
    async (encoding) => {
      await expectFailure(
        downloadOne({
          chunks: ["encoded"],
          headers: { "content-encoding": encoding },
          type: "response",
        }),
        "invalid_response",
      );
    },
  );

  it.each(["identity", "Identity", " IDENTITY "])(
    "accepts the identity content encoding %j",
    async (encoding) => {
      await expect(
        downloadOne({
          chunks: ["plain"],
          headers: { "content-encoding": encoding },
          type: "response",
        }),
      ).resolves.toHaveLength(1);
    },
  );

  it("rejects a transfer encoding other than chunked", async () => {
    await expectFailure(
      downloadOne({ chunks: ["x"], headers: { "transfer-encoding": "gzip" }, type: "response" }),
      "invalid_response",
    );
  });

  it("rejects an empty body", async () => {
    await expectFailure(downloadOne({ type: "response" }), "empty_response");
  });

  it("rejects an empty body that declares a length of zero", async () => {
    await expectFailure(
      downloadOne({ headers: { "content-length": "0" }, type: "response" }),
      "empty_response",
    );
  });

  it("reports the index of an empty file behind earlier Base64 attachments", async () => {
    await expectFailure(downloadOne({ type: "response" }, 2), "empty_response", 2);
  });

  it("rejects a truncated response that was not completed", async () => {
    await expectFailure(
      downloadOne({ chunks: ["trunc"], complete: false, type: "response" }),
      "invalid_response",
    );
  });

  it("rejects a body delimited only by the connection close, even when it reads as complete", async () => {
    await expectFailure(
      downloadOne({ chunks: ["trunc"], framing: "close", type: "response" }),
      "invalid_response",
    );
  });

  it("accepts a chunked response without Content-Length", async () => {
    await expect(
      downloadOne({
        chunks: ["chunked"],
        headers: { "transfer-encoding": "chunked" },
        type: "response",
      }),
    ).resolves.toHaveLength(1);
  });

  it("rejects a truncated response that declared more bytes than it delivered", async () => {
    await expectFailure(
      downloadOne({ chunks: ["12345"], headers: { "content-length": "10" }, type: "response" }),
      "invalid_response",
    );
  });

  it("rejects a response that delivers more bytes than it declared", async () => {
    await expectFailure(
      downloadOne({ chunks: ["1234567890"], headers: { "content-length": "5" }, type: "response" }),
      "invalid_response",
    );
  });

  it.each(["abc", "-1", "1e1", ""])("rejects the malformed Content-Length %j", async (length) => {
    await expectFailure(
      downloadOne({ chunks: ["12345"], headers: { "content-length": length }, type: "response" }),
      "invalid_response",
    );
  });

  it("accepts a matching Content-Length across several chunks", async () => {
    const [resolved] = await downloadOne({
      chunks: ["abc", "def", "g"],
      headers: { "content-length": "7" },
      type: "response",
    });

    expect(Buffer.from(resolved.contentBase64, "base64").toString()).toBe("abcdefg");
  });

  it("reports a body stream that fails as an invalid response", async () => {
    const stream = new Readable({
      read() {
        this.push(Buffer.from("first"));
        this.destroy(new Error(`aborted ?${SECRET_QUERY}`));
      },
    });

    await expectFailure(downloadOne({ stream, type: "response" }), "invalid_response");
  });

  describe("size limits", () => {
    const fileLimit = sendMailPayloadLimits.maxAttachmentBytes;
    const totalLimit = sendMailPayloadLimits.maxTotalAttachmentBytes;

    it("accepts exactly the per-file limit with and without Content-Length", async () => {
      for (const declareLength of [true, false]) {
        const [resolved] = await downloadOne(sizedResponse(fileLimit, declareLength));

        expect(Buffer.from(resolved.contentBase64, "base64")).toHaveLength(fileLimit);
      }
    });

    it("rejects one byte above the per-file limit with and without Content-Length", async () => {
      for (const declareLength of [true, false]) {
        await expectFailure(
          downloadOne(sizedResponse(fileLimit + 1, declareLength)),
          "file_too_large",
        );
      }
    });

    it("rejects a declared length above the limit before it reads any byte", async () => {
      const { state, stream } = countingStream(64);

      await expectFailure(
        downloadOne({
          headers: { "content-length": String(fileLimit + 1) },
          stream,
          type: "response",
        }),
        "file_too_large",
      );
      expect(state.yielded).toBe(0);
    });

    it("stops reading a body without Content-Length as soon as it exceeds the limit", async () => {
      const { state, stream } = countingStream(64);

      await expectFailure(downloadOne({ stream, type: "response" }), "file_too_large");
      expect(state.yielded).toBeLessThan(16);
      expect(stream.destroyed).toBe(true);
    });

    it("enforces the limit on the received bytes when the declared length is too small", async () => {
      const { state, stream } = countingStream(64);

      await expectFailure(
        downloadOne({ headers: { "content-length": "10" }, stream, type: "response" }),
        "file_too_large",
      );
      expect(state.yielded).toBeLessThan(16);
    });

    it("accepts four files that fill the combined limit exactly", async () => {
      const transport = createTransport(() => sizedResponse(fileLimit));

      setAttachmentDownloadTestDependencies({ requestAttachment: transport.request });

      const resolved = await download(
        Array.from({ length: totalLimit / fileLimit }, (_, index) =>
          urlAttachment(`https://files.example.com/${index}.bin`, { filename: `${index}.bin` }),
        ),
      );

      expect(resolved).toHaveLength(4);
    });

    it("rejects the file that exceeds the combined limit by one byte with the combined-limit error", async () => {
      const transport = createTransport((_options, call) =>
        call < 4 ? sizedResponse(fileLimit) : sizedResponse(1),
      );

      setAttachmentDownloadTestDependencies({ requestAttachment: transport.request });

      await expectFailure(
        download(
          Array.from({ length: 5 }, (_, index) =>
            urlAttachment(`https://files.example.com/${index}.bin`, { filename: `${index}.bin` }),
          ),
        ),
        "total_too_large",
        4,
      );
    });

    it("rejects a declared length above the remaining budget before it reads any byte", async () => {
      const { state, stream } = countingStream(64);
      const transport = createTransport((_options, call) =>
        call < 3
          ? sizedResponse(fileLimit)
          : { headers: { "content-length": String(fileLimit) }, stream, type: "response" },
      );

      setAttachmentDownloadTestDependencies({ requestAttachment: transport.request });

      // Three files use 15 MiB, a Base64 file another 1 MiB, so 4 MiB remain.
      await expectFailure(
        download([
          base64Attachment({ contentBase64: Buffer.alloc(MIB).toString("base64") }),
          ...Array.from({ length: 4 }, (_, index) =>
            urlAttachment(`https://files.example.com/${index}.bin`, { filename: `${index}.bin` }),
          ),
        ]),
        "total_too_large",
        4,
      );
      expect(state.yielded).toBe(0);
    });

    it("counts decoded Base64 attachments against the combined limit", async () => {
      const transport = createTransport((_options, call) =>
        call < 2 ? sizedResponse(fileLimit) : sizedResponse(1),
      );

      setAttachmentDownloadTestDependencies({ requestAttachment: transport.request });

      const base64Content = Buffer.alloc(fileLimit).toString("base64");

      // Two Base64 files and two downloads fill 20 MiB exactly, a further byte does not fit.
      await expectFailure(
        download([
          base64Attachment({ contentBase64: base64Content }),
          base64Attachment({ contentBase64: base64Content }),
          urlAttachment("https://files.example.com/0.bin"),
          urlAttachment("https://files.example.com/1.bin"),
          urlAttachment("https://files.example.com/2.bin"),
        ]),
        "total_too_large",
        4,
      );
    });

    it("lets a negative legacy Base64 size estimate grant no additional download budget", async () => {
      const transport = createTransport((_options, call) =>
        call < 4 ? sizedResponse(fileLimit) : sizedResponse(1),
      );

      setAttachmentDownloadTestDependencies({ requestAttachment: transport.request });

      // The entry "=" is estimated as -1 byte. Counting it would let 20 MiB + 1 byte through.
      await expectFailure(
        download([
          base64Attachment({ contentBase64: "=" }),
          ...Array.from({ length: 5 }, (_, index) =>
            urlAttachment(`https://files.example.com/${index}.bin`, { filename: `${index}.bin` }),
          ),
        ]),
        "total_too_large",
        5,
      );
    });
  });
});

// -----------------------------------------------------------------------------
// Default DNS lookup through the c-ares resolver
// -----------------------------------------------------------------------------

describe("downloadAttachments default DNS lookup", () => {
  const PUBLIC_IPV6_ADDRESS = "2606:4700:4700::1111";

  it("queries both record types and tries the IPv4 answers before the IPv6 answers", async () => {
    const fake = createFakeResolver({ v4: [PUBLIC_ADDRESS], v6: [PUBLIC_IPV6_ADDRESS] });
    const transport = createTransport([{ type: "connect-error" }, ok()]);

    setAttachmentDownloadTestDependencies({
      createAttachmentResolver: fake.createAttachmentResolver,
      requestAttachment: transport.request,
    });

    await download([urlAttachment("https://files.example.com/a.pdf")]);

    expect(fake.resolver.resolve4).toHaveBeenCalledExactlyOnceWith("files.example.com");
    expect(fake.resolver.resolve6).toHaveBeenCalledExactlyOnceWith("files.example.com");
    expect(transport.calls.map(({ host }) => host)).toStrictEqual([
      PUBLIC_ADDRESS,
      PUBLIC_IPV6_ADDRESS,
    ]);
    expect(fake.resolver.cancel).not.toHaveBeenCalled();
    expectAllClosed(transport);
  });

  it.each([
    ["IPv4 only", { v4: [PUBLIC_ADDRESS], v6: dnsError("ENODATA") }, PUBLIC_ADDRESS],
    ["IPv6 only", { v4: dnsError("ENODATA"), v6: [PUBLIC_IPV6_ADDRESS] }, PUBLIC_IPV6_ADDRESS],
  ])("connects to a host with %s answers", async (_name, answers, expectedHost) => {
    const fake = createFakeResolver(answers);
    const transport = createTransport([ok()]);

    setAttachmentDownloadTestDependencies({
      createAttachmentResolver: fake.createAttachmentResolver,
      requestAttachment: transport.request,
    });

    await download([urlAttachment("https://files.example.com/a.pdf")]);

    expect(transport.calls.map(({ host }) => host)).toStrictEqual([expectedHost]);
  });

  it.each([
    ["NXDOMAIN", { v4: dnsError("ENOTFOUND"), v6: dnsError("ENOTFOUND") }],
    ["no data", { v4: dnsError("ENODATA"), v6: dnsError("ENODATA") }],
    ["empty answers", { v4: [], v6: [] }],
  ])(
    "reports %s for both record types as a retrieval failure without connecting",
    async (_name, answers) => {
      const fake = createFakeResolver(answers);
      const transport = createTransport([]);

      setAttachmentDownloadTestDependencies({
        createAttachmentResolver: fake.createAttachmentResolver,
        requestAttachment: transport.request,
      });

      await expectFailure(
        download([urlAttachment("https://files.example.com/a.pdf")]),
        "connection_failed",
      );
      expect(transport.request).not.toHaveBeenCalled();
    },
  );

  it("rejects the host when an IPv6 answer is prohibited next to a public IPv4 answer", async () => {
    const fake = createFakeResolver({ v4: [PUBLIC_ADDRESS], v6: ["::1"] });
    const transport = createTransport([]);

    setAttachmentDownloadTestDependencies({
      createAttachmentResolver: fake.createAttachmentResolver,
      requestAttachment: transport.request,
    });

    await expectFailure(
      download([urlAttachment("https://files.example.com/a.pdf")]),
      "target_not_allowed",
    );
    expect(transport.request).not.toHaveBeenCalled();
  });
});

// -----------------------------------------------------------------------------
// Failures never leak the URL
// -----------------------------------------------------------------------------

describe("AttachmentDownloadError", () => {
  it.each<[AttachmentDownloadErrorCode, Hop]>([
    ["connection_failed", { type: "connect-error" }],
    ["invalid_response", { type: "error-after-connect" }],
    ["invalid_response", { statusCode: 403, type: "response" }],
    ["empty_response", { type: "response" }],
  ])("carries a fixed message without the URL or the upstream error for %s", async (code, hop) => {
    const transport = createTransport([hop]);

    setAttachmentDownloadTestDependencies({
      lookupAttachmentHost: createLookup({ "files.example.com": [PUBLIC_ADDRESS] }),
      requestAttachment: transport.request,
    });

    const error = await captureError(
      download([urlAttachment(`https://files.example.com/a.pdf?${SECRET_QUERY}`)]),
    );

    expect(error.code).toBe(code);
    expect(error.cause).toBeUndefined();
    const exposed = `${error.message} ${error.stack ?? ""} ${JSON.stringify(error)}`;

    for (const secret of ["s3cr3t", "AKIA", "files.example.com"]) {
      expect(exposed).not.toContain(secret);
    }
  });

  it("replaces the message of an unexpected lookup failure", async () => {
    setAttachmentDownloadTestDependencies({
      lookupAttachmentHost: vi.fn(() =>
        Promise.reject(
          new Error(`lookup of https://files.example.com/a.pdf?${SECRET_QUERY} failed`),
        ),
      ),
      requestAttachment: createTransport([]).request,
    });

    const error = await captureError(
      download([urlAttachment(`https://files.example.com/a.pdf?${SECRET_QUERY}`)]),
    );

    expect(error).toMatchObject({
      attachmentIndex: 0,
      code: "connection_failed",
      message: "Attachment host could not be reached",
    });
    expect(error.cause).toBeUndefined();
  });
});

// -----------------------------------------------------------------------------
// Shared deadline
// -----------------------------------------------------------------------------

describe("downloadAttachments shared deadline", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it("answers with a deadline error when DNS does not finish and opens no connection for a late answer", async () => {
    const deferred = createDeferredLookup();
    const transport = createTransport([ok()]);
    const application = nextApplicationId();

    setAttachmentDownloadTestDependencies({
      lookupAttachmentHost: deferred.lookup,
      requestAttachment: transport.request,
    });

    const first = acquireAttachmentDownloadSlot(application);
    const outcome = captureError(
      downloadAttachments([urlAttachment("https://files.example.com/a.pdf")], first),
    );

    await vi.advanceTimersByTimeAsync(DEADLINE_MS);
    await expect(outcome).resolves.toMatchObject({ attachmentIndex: 0, code: "deadline_exceeded" });

    // The caller releases the slot on every exit, but the lookup cannot be cancelled.
    first.release();
    const second = acquireAttachmentDownloadSlot(application);

    expect(() => acquireAttachmentDownloadSlot(application)).toThrow(
      expect.objectContaining({ code: "saturated" }),
    );

    deferred.resolve([PUBLIC_ADDRESS]);
    await vi.advanceTimersByTimeAsync(0);

    expect(transport.request).not.toHaveBeenCalled();

    // The settled lookup made the slot reusable.
    const third = acquireAttachmentDownloadSlot(application);

    second.release();
    third.release();
  });

  it("cancels the queries of the default lookup at the deadline and frees the slot at once", async () => {
    const fake = createFakeResolver({ v4: "pending", v6: "pending" });
    const transport = createTransport([ok()]);
    const application = nextApplicationId();

    setAttachmentDownloadTestDependencies({
      createAttachmentResolver: fake.createAttachmentResolver,
      requestAttachment: transport.request,
    });

    const slot = acquireAttachmentDownloadSlot(application);
    const outcome = captureError(
      downloadAttachments([urlAttachment("https://files.example.com/a.pdf")], slot),
    );

    await vi.advanceTimersByTimeAsync(DEADLINE_MS - 1);
    expect(fake.resolver.cancel).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    await expect(outcome).resolves.toMatchObject({ attachmentIndex: 0, code: "deadline_exceeded" });
    expect(fake.resolver.cancel).toHaveBeenCalledTimes(1);
    expect(transport.request).not.toHaveBeenCalled();

    slot.release();
    // The cancelled lookup has settled: both slots of the application are free again.
    const again = [
      acquireAttachmentDownloadSlot(application),
      acquireAttachmentDownloadSlot(application),
    ];

    for (const held of again) {
      held.release();
    }
  });

  it("keeps the slot occupied for a lookup that fails after the deadline and handles that failure", async () => {
    const deferred = createDeferredLookup();
    const application = nextApplicationId();

    setAttachmentDownloadTestDependencies({
      lookupAttachmentHost: deferred.lookup,
      requestAttachment: createTransport([]).request,
    });

    const first = acquireAttachmentDownloadSlot(application);
    const outcome = captureError(
      downloadAttachments([urlAttachment("https://files.example.com/a.pdf")], first),
    );

    await vi.advanceTimersByTimeAsync(DEADLINE_MS);
    await expect(outcome).resolves.toMatchObject({ code: "deadline_exceeded" });
    first.release();

    const second = acquireAttachmentDownloadSlot(application);

    expect(() => acquireAttachmentDownloadSlot(application)).toThrow(
      expect.objectContaining({ code: "saturated" }),
    );

    deferred.reject(new Error("late lookup failure"));
    await vi.advanceTimersByTimeAsync(0);

    const third = acquireAttachmentDownloadSlot(application);

    second.release();
    third.release();
  });

  it("frees the slot at once when the deadline passes during the body read", async () => {
    let isPushed = false;
    const stream = new Readable({
      read() {
        if (!isPushed) {
          isPushed = true;
          this.push(Buffer.from("first-chunk"));
        }
      },
    });
    const transport = createTransport([{ stream, type: "response" }]);
    const application = nextApplicationId();

    setAttachmentDownloadTestDependencies({
      lookupAttachmentHost: createLookup({ "files.example.com": [PUBLIC_ADDRESS] }),
      requestAttachment: transport.request,
    });

    const slot = acquireAttachmentDownloadSlot(application);
    const outcome = captureError(
      downloadAttachments([urlAttachment("https://files.example.com/a.pdf")], slot),
    );

    await vi.advanceTimersByTimeAsync(DEADLINE_MS - 1);
    expect(transport.request).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);

    await expect(outcome).resolves.toMatchObject({ attachmentIndex: 0, code: "deadline_exceeded" });
    expect(stream.destroyed).toBe(true);
    expectAllClosed(transport);

    slot.release();
    // Nothing is still pending: both slots of the application are free again.
    const again = [
      acquireAttachmentDownloadSlot(application),
      acquireAttachmentDownloadSlot(application),
    ];

    for (const held of again) {
      held.release();
    }

    expect(vi.getTimerCount()).toBe(0);
  });

  it("answers with a deadline error when the connection is never established", async () => {
    const transport = createTransport([{ type: "never-connects" }]);

    setAttachmentDownloadTestDependencies({
      lookupAttachmentHost: createLookup({ "files.example.com": [PUBLIC_ADDRESS] }),
      requestAttachment: transport.request,
    });

    const outcome = captureError(download([urlAttachment("https://files.example.com/a.pdf")]));

    await vi.advanceTimersByTimeAsync(DEADLINE_MS);

    await expect(outcome).resolves.toMatchObject({ code: "deadline_exceeded" });
    expect(transport.requests[0].destroyed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("answers with a deadline error when the server never sends response headers", async () => {
    const transport = createTransport([{ type: "never-responds" }]);

    setAttachmentDownloadTestDependencies({
      lookupAttachmentHost: createLookup({ "files.example.com": [PUBLIC_ADDRESS] }),
      requestAttachment: transport.request,
    });

    const outcome = captureError(download([urlAttachment("https://files.example.com/a.pdf")]));

    await vi.advanceTimersByTimeAsync(DEADLINE_MS);

    await expect(outcome).resolves.toMatchObject({ code: "deadline_exceeded" });
    expect(transport.requests[0].destroyed).toBe(true);
  });

  it("shares one deadline across the attachments and reports the index of the one in progress", async () => {
    const slowBody = createSlowBody(6000);
    const transport = createTransport([
      { stream: slowBody, type: "response" },
      { type: "never-responds" },
    ]);

    setAttachmentDownloadTestDependencies({
      lookupAttachmentHost: createLookup({ "files.example.com": [PUBLIC_ADDRESS] }),
      requestAttachment: transport.request,
    });

    const outcome = captureError(
      download([
        urlAttachment("https://files.example.com/a.pdf"),
        urlAttachment("https://files.example.com/b.pdf"),
      ]),
    );

    await vi.advanceTimersByTimeAsync(6000);
    expect(transport.request).toHaveBeenCalledTimes(2);
    // The second file got only the remaining four seconds, not a deadline of its own.
    await vi.advanceTimersByTimeAsync(DEADLINE_MS - 6000 - 1);
    expect(transport.requests[1].destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    await expect(outcome).resolves.toMatchObject({ attachmentIndex: 1, code: "deadline_exceeded" });
    expectAllClosed(transport);
  });

  it("applies the deadline across redirects", async () => {
    const transport = createTransport((_options, call) =>
      call < 3 ? redirect(`/${call + 1}`) : { type: "never-responds" },
    );

    setAttachmentDownloadTestDependencies({
      lookupAttachmentHost: createLookup({ "files.example.com": [PUBLIC_ADDRESS] }),
      requestAttachment: transport.request,
    });

    const outcome = captureError(download([urlAttachment("https://files.example.com/a.pdf")]));

    await vi.advanceTimersByTimeAsync(DEADLINE_MS);

    await expect(outcome).resolves.toMatchObject({ code: "deadline_exceeded" });
    expect(transport.request).toHaveBeenCalledTimes(4);
    expectAllClosed(transport);
  });

  it("leaves no timer behind after a successful or a failed download", async () => {
    const transport = createTransport([ok(), { statusCode: 404, type: "response" }]);

    setAttachmentDownloadTestDependencies({
      lookupAttachmentHost: createLookup({ "files.example.com": [PUBLIC_ADDRESS] }),
      requestAttachment: transport.request,
    });

    await download([urlAttachment("https://files.example.com/a.pdf")]);
    expect(vi.getTimerCount()).toBe(0);

    await captureError(download([urlAttachment("https://files.example.com/a.pdf")]));
    expect(vi.getTimerCount()).toBe(0);
  });
});
