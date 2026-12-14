/* cspell:ignore oxlint Teredo ORCHID */
/* oxlint-disable no-magic-numbers -- Address ranges, HTTP status codes and byte arithmetic are protocol constants. */
/* eslint-disable max-lines -- Destination policy, capacity and download form one outbound security boundary. */
import type { ClientRequest, IncomingMessage } from "node:http";

import { Resolver } from "node:dns/promises";
import { request as httpsRequest, type RequestOptions } from "node:https";
import { isIP } from "node:net";

import {
  getReservedAttachmentBytes,
  isPermittedAttachmentUrl,
  type MailAttachment,
  type MailRequestAttachment,
  sendMailPayloadLimits,
} from "./types.js";

/** Limits for downloading URL attachments. Sizes are in {@link sendMailPayloadLimits}. */
export const attachmentDownloadLimits = {
  /** Shared by DNS, connections, redirects, and body reads of one submission. */
  deadlineMs: 10_000,
  maxConcurrentSubmissions: 4,
  maxConcurrentSubmissionsPerApplication: 2,
  maxRedirects: 3,
  saturationRetryAfterSeconds: 10,
} as const;

const ERROR_MESSAGES = {
  connection_failed: "Attachment host could not be reached",
  deadline_exceeded: `Attachment downloads exceeded the time limit of ${attachmentDownloadLimits.deadlineMs} ms`,
  empty_response: "Attachment URL returned an empty file",
  file_too_large: `Each attachment must not exceed ${sendMailPayloadLimits.maxAttachmentBytes} bytes`,
  invalid_response: "Attachment URL did not return a complete HTTP 200 response without encoding",
  saturated: "Too many concurrent attachment downloads",
  target_not_allowed: "Attachment URL or redirect target is not allowed",
  too_many_redirects: `Attachment URL exceeded the limit of ${attachmentDownloadLimits.maxRedirects} redirects`,
  total_too_large: `Attachments must not exceed ${sendMailPayloadLimits.maxTotalAttachmentBytes} bytes in total`,
} as const;

export type AttachmentDownloadErrorCode = keyof typeof ERROR_MESSAGES;

/**
 * Expected failure while resolving URL attachments.
 *
 * The message is fixed per code. The original error is deliberately not kept as
 * `cause`, because it can contain the (possibly presigned) URL.
 */
export class AttachmentDownloadError extends Error {
  /** Zero-based index of the failed attachment; unset for request-wide failures. */
  public readonly attachmentIndex: number | undefined;

  public readonly code: AttachmentDownloadErrorCode;

  public constructor(code: AttachmentDownloadErrorCode, attachmentIndex?: number) {
    super(ERROR_MESSAGES[code]);
    this.name = "AttachmentDownloadError";
    this.attachmentIndex = attachmentIndex;
    this.code = code;
  }
}

/**
 * Resolves a hostname to all of its addresses.
 *
 * `signal` aborts at the shared deadline; a lookup that supports it settles promptly then.
 */
export type AttachmentHostLookup = (
  hostname: string,
  signal?: AbortSignal,
) => Promise<Array<{ address: string }>>;

/** Creates an HTTPS request without sending it; `options.host` is the pinned address. */
export type AttachmentTransport = (options: RequestOptions) => ClientRequest;

/** The part of a DNS resolver that the default lookup uses. */
export type AttachmentResolver = Pick<Resolver, "cancel" | "resolve4" | "resolve6">;

/**
 * Per-query settings of the resolver. The shared deadline still bounds the whole
 * lookup, because it cancels all outstanding queries.
 */
const RESOLVER_OPTIONS = { timeout: 2000, tries: 2 } as const;

const createDefaultResolver = (): AttachmentResolver => new Resolver(RESOLVER_OPTIONS);

let createAttachmentResolver: () => AttachmentResolver = createDefaultResolver;

/**
 * Queries A and AAAA records through c-ares instead of `dns.lookup`.
 *
 * `dns.lookup` runs `getaddrinfo` on the libuv thread pool, which also serves the
 * SMTP host lookup, async file system access and zlib. A nameserver that drops
 * queries would hold those threads beyond the deadline. c-ares queries run off
 * the pool and can be cancelled. They do not consult `/etc/hosts`, which only
 * matters for local names that the destination policy rejects anyway.
 *
 * @param hostname - The hostname of the current hop.
 * @param signal - Aborted at the shared deadline; cancels all outstanding queries.
 * @returns The addresses of both families, IPv4 first.
 * @throws {Error} If neither family yields an address, for example for NXDOMAIN, or after cancellation.
 */
const lookupAllAddresses: AttachmentHostLookup = async (hostname, signal) => {
  const resolver = createAttachmentResolver();
  const cancel = (): void => {
    resolver.cancel();
  };

  signal?.throwIfAborted();
  signal?.addEventListener("abort", cancel, { once: true });

  try {
    const results = await Promise.allSettled([
      resolver.resolve4(hostname),
      resolver.resolve6(hostname),
    ]);
    const addresses = results.flatMap((result) =>
      result.status === "fulfilled" ? result.value : [],
    );

    if (addresses.length === 0) {
      // The caller maps the failure to a fixed error code; the reason is not reported.
      throw new Error("Attachment host has no address");
    }

    return addresses.map((address) => ({ address }));
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
};

let lookupAttachmentHost: AttachmentHostLookup = lookupAllAddresses;
let requestAttachment: AttachmentTransport = httpsRequest;

export function setAttachmentDownloadTestDependencies(
  dependencies: Partial<{
    createAttachmentResolver: () => AttachmentResolver;
    lookupAttachmentHost: AttachmentHostLookup;
    requestAttachment: AttachmentTransport;
  }>,
): void {
  if (dependencies.createAttachmentResolver) {
    createAttachmentResolver = dependencies.createAttachmentResolver;
  }

  if (dependencies.lookupAttachmentHost) {
    lookupAttachmentHost = dependencies.lookupAttachmentHost;
  }

  if (dependencies.requestAttachment) {
    requestAttachment = dependencies.requestAttachment;
  }
}

export function resetAttachmentDownloadTestDependencies(): void {
  createAttachmentResolver = createDefaultResolver;
  lookupAttachmentHost = lookupAllAddresses;
  requestAttachment = httpsRequest;
}

// -----------------------------------------------------------------------------
// Destination policy
// -----------------------------------------------------------------------------

type AddressRange = { bytes: number[]; prefixLength: number };

function parseIpv4Bytes(address: string): number[] {
  return address.split(".").map(Number);
}

function parseIpv6Groups(part: string): number[] {
  if (part === "") {
    return [];
  }

  return part.split(":").flatMap((group) => {
    if (group.includes(".")) {
      return parseIpv4Bytes(group);
    }

    const value = Number.parseInt(group, 16);

    return [Math.floor(value / 256), value % 256];
  });
}

/**
 * Parses an IP address into its bytes.
 *
 * @param address - Textual IPv4 or IPv6 address without brackets.
 * @returns Four or sixteen bytes, or `undefined` for anything else, including scoped addresses.
 */
function parseAddressBytes(address: string): number[] | undefined {
  const family = isIP(address);

  if (family === 4) {
    return parseIpv4Bytes(address);
  }

  if (family !== 6 || address.includes("%")) {
    return undefined;
  }

  const [head = "", tail = ""] = address.split("::");
  const headBytes = parseIpv6Groups(head);
  const tailBytes = parseIpv6Groups(tail);
  const zeroBytes = Array.from({ length: 16 - headBytes.length - tailBytes.length }, () => 0);

  return [...headBytes, ...zeroBytes, ...tailBytes];
}

function range(cidr: string): AddressRange {
  const [address = "", prefixLength] = cidr.split("/");
  const bytes = parseAddressBytes(address);

  if (bytes === undefined) {
    throw new Error(`Invalid address range: ${cidr}`);
  }

  return { bytes, prefixLength: Number(prefixLength) };
}

function isInRange(bytes: number[], { bytes: network, prefixLength }: AddressRange): boolean {
  const fullBytes = Math.floor(prefixLength / 8);
  const divisor = 2 ** (8 - (prefixLength % 8));

  return (
    bytes.slice(0, fullBytes).every((byte, index) => byte === network[index]) &&
    (prefixLength % 8 === 0 ||
      Math.floor(bytes[fullBytes] / divisor) === Math.floor(network[fullBytes] / divisor))
  );
}

// IANA IPv4 special-purpose registry, plus multicast. Entries that IANA marks as
// globally reachable are blocked as well: they are protocol anycast services.
const PROHIBITED_IPV4_RANGES = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.31.196.0/24",
  "192.52.193.0/24",
  "192.88.99.0/24",
  "192.168.0.0/16",
  "192.175.48.0/24",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/4",
  "240.0.0.0/4",
].map((cidr) => range(cidr));

const IPV4_MAPPED_RANGE = range("::ffff:0:0/96");

// Only global unicast space can be public. This already rejects IPv4-compatible
// addresses, both NAT64 prefixes (64:ff9b::/96, 64:ff9b:1::/48), unique local,
// link-local and multicast addresses.
const GLOBAL_UNICAST_RANGE = range("2000::/3");

// IANA IPv6 special-purpose registry inside global unicast space. 2001::/23
// includes Teredo, benchmarking and ORCHID; 2002::/16 is 6to4.
const PROHIBITED_GLOBAL_UNICAST_RANGES = [
  "2001::/23",
  "2001:db8::/32",
  "2002::/16",
  "2620:4f:8000::/48",
  "3fff::/20",
].map((cidr) => range(cidr));

/**
 * Classifies an address and returns the form to connect to.
 *
 * Fails closed: an address that cannot be parsed or classified is not public.
 * IPv4-mapped IPv6 addresses are reduced to the IPv4 address they reach.
 *
 * @param address - Textual IPv4 or IPv6 address without brackets.
 * @returns The address to connect to, or `undefined` if it is not public.
 */
export function toPublicAddress(address: string): string | undefined {
  const bytes = parseAddressBytes(address);

  if (bytes === undefined) {
    return undefined;
  }

  const isMapped = bytes.length === 16 && isInRange(bytes, IPV4_MAPPED_RANGE);

  if (bytes.length === 4 || isMapped) {
    const ipv4Bytes = bytes.slice(-4);

    return PROHIBITED_IPV4_RANGES.some((prohibited) => isInRange(ipv4Bytes, prohibited))
      ? undefined
      : ipv4Bytes.join(".");
  }

  const isPublic =
    isInRange(bytes, GLOBAL_UNICAST_RANGE) &&
    !PROHIBITED_GLOBAL_UNICAST_RANGES.some((prohibited) => isInRange(bytes, prohibited));

  return isPublic ? address : undefined;
}

/**
 * Extracts an IP literal from a URL. `URL` has already normalized octal,
 * hexadecimal and shortened IPv4 forms to dotted decimal.
 *
 * @param url - The attachment URL or redirect target.
 * @returns The address without brackets, or `undefined` for a hostname.
 */
function getAddressLiteral(url: URL): string | undefined {
  const host = url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;

  return isIP(host) === 0 ? undefined : host;
}

function isPermittedTarget(url: URL): boolean {
  const literal = getAddressLiteral(url);

  return (
    isPermittedAttachmentUrl(url) &&
    (literal === undefined || toPublicAddress(literal) !== undefined)
  );
}

// -----------------------------------------------------------------------------
// Concurrency slots
// -----------------------------------------------------------------------------

const activeSubmissionsByApplication = new Map<string, number>();

/** Capacity held by one submission from before its first download until its job exists. */
export type AttachmentDownloadSlot = {
  /** Frees the capacity once, but not before every tracked operation has settled. */
  release: () => void;
  /** Keeps the slot occupied until an operation that cannot be cancelled settles. */
  track: <T>(operation: Promise<T>) => Promise<T>;
};

/**
 * Reserves download capacity for one submission.
 *
 * @param applicationId - Application that submits the mail.
 * @returns The slot; the caller must release it on every exit.
 * @throws {AttachmentDownloadError} `saturated` if the process or the application is at its limit.
 */
export function acquireAttachmentDownloadSlot(applicationId: string): AttachmentDownloadSlot {
  const activeForApplication = activeSubmissionsByApplication.get(applicationId) ?? 0;
  const activeInProcess = [...activeSubmissionsByApplication.values()].reduce(
    (sum, count) => sum + count,
    0,
  );

  if (
    activeInProcess >= attachmentDownloadLimits.maxConcurrentSubmissions ||
    activeForApplication >= attachmentDownloadLimits.maxConcurrentSubmissionsPerApplication
  ) {
    throw new AttachmentDownloadError("saturated");
  }

  activeSubmissionsByApplication.set(applicationId, activeForApplication + 1);

  let isFreed = false;
  let isReleased = false;
  let pendingOperations = 0;

  const freeWhenIdle = (): void => {
    if (isFreed || !isReleased || pendingOperations > 0) {
      return;
    }

    isFreed = true;
    const remaining = (activeSubmissionsByApplication.get(applicationId) ?? 0) - 1;

    if (remaining > 0) {
      activeSubmissionsByApplication.set(applicationId, remaining);
    } else {
      activeSubmissionsByApplication.delete(applicationId);
    }
  };

  return {
    release() {
      isReleased = true;
      freeWhenIdle();
    },
    async track(operation) {
      pendingOperations += 1;

      try {
        return await operation;
      } finally {
        pendingOperations -= 1;
        freeWhenIdle();
      }
    },
  };
}

// -----------------------------------------------------------------------------
// Download
// -----------------------------------------------------------------------------

type DownloadContext = {
  deadlineAt: number;
  signal: AbortSignal;
  slot: AttachmentDownloadSlot;
};

type OpenResponse = { request: ClientRequest; response: IncomingMessage };

/**
 * Stops waiting for an operation at the deadline. The operation keeps its
 * handlers, so a late rejection stays handled and a late result is dropped.
 *
 * @param operation - The operation to wait for.
 * @param signal - Aborted when the shared deadline expires.
 * @returns The result of the operation.
 * @throws {AttachmentDownloadError} `deadline_exceeded` if the signal aborts first.
 */
async function waitUntilDeadline<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(new AttachmentDownloadError("deadline_exceeded"));
    };

    if (signal.aborted) {
      onAbort();
    }

    signal.addEventListener("abort", onAbort, { once: true });
    operation.then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", onAbort);
    });
  });
}

async function lookupHost(hostname: string, signal: AbortSignal): Promise<string[]> {
  const answers = await lookupAttachmentHost(hostname, signal);

  return answers.map(({ address }) => address);
}

async function resolvePublicAddresses(url: URL, context: DownloadContext): Promise<string[]> {
  const literal = getAddressLiteral(url);
  // The slot stays occupied until the lookup settles. The default lookup cancels
  // its queries at the deadline, so it settles promptly; an injected lookup may not.
  const answers =
    literal === undefined
      ? await waitUntilDeadline(
          context.slot.track(lookupHost(url.hostname, context.signal)),
          context.signal,
        )
      : [literal];

  return answers.map((answer) => {
    const address = toPublicAddress(answer);

    // One prohibited answer rejects the hop: the host is not exclusively public.
    if (address === undefined) {
      throw new AttachmentDownloadError("target_not_allowed");
    }

    return address;
  });
}

/**
 * Returns the name that TLS sends as SNI and verifies the certificate against.
 *
 * @param url - The current hop.
 * @returns The hostname without a trailing dot, or an empty string for an IP literal, which TLS verifies against the connected address.
 */
function getTlsServerName(url: URL): string {
  if (getAddressLiteral(url) !== undefined) {
    return "";
  }

  return url.hostname.endsWith(".") ? url.hostname.slice(0, -1) : url.hostname;
}

function buildRequestOptions(url: URL, address: string): RequestOptions {
  return {
    // A fresh agent per request ignores proxy settings and never reuses a socket
    // that was opened for another, possibly unchecked, address.
    agent: false,
    headers: {
      Accept: "*/*",
      "Accept-Encoding": "identity",
      Host: url.host,
      "User-Agent": "relanto",
    },
    // The checked address, so that no second lookup can change the destination.
    host: address,
    method: "GET",
    path: `${url.pathname}${url.search}`,
    port: 443,
    rejectUnauthorized: true,
    servername: getTlsServerName(url),
  };
}

/**
 * Sends the GET request to one checked address and waits for response headers.
 *
 * @param options - Request options with the checked address as `host`.
 * @param connectTimeoutMs - Limit for TCP and TLS setup, or `undefined` for the shared deadline only.
 * @param signal - Aborted when the shared deadline expires.
 * @returns The response, or `undefined` if no connection was established and the request was not sent.
 * @throws {AttachmentDownloadError} If the exchange fails after the connection was established.
 */
async function requestFromAddress(
  options: RequestOptions,
  connectTimeoutMs: number | undefined,
  signal: AbortSignal,
): Promise<OpenResponse | undefined> {
  return new Promise((resolve, reject) => {
    const request = requestAttachment(options);
    let connectTimer: NodeJS.Timeout | undefined;
    let isConnected = false;
    let isSettled = false;

    const settle = (complete: () => void): void => {
      if (isSettled) {
        return;
      }

      isSettled = true;
      clearTimeout(connectTimer);
      signal.removeEventListener("abort", onAbort);
      complete();
    };
    const onFailure = (): void => {
      settle(() => {
        request.destroy();

        if (isConnected) {
          reject(new AttachmentDownloadError("invalid_response"));
        } else {
          resolve(undefined);
        }
      });
    };
    function onAbort(): void {
      settle(() => {
        request.destroy();
        reject(new AttachmentDownloadError("deadline_exceeded"));
      });
    }

    // Stays attached for the lifetime of the request: an `error` event without a
    // listener, for example from a late socket failure, would end the process.
    request.on("error", onFailure);
    request.once("close", onFailure);
    request.once("socket", (socket) => {
      socket.once("secureConnect", () => {
        isConnected = true;
        clearTimeout(connectTimer);
      });
    });
    request.once("response", (response) => {
      response.on("error", () => {
        // Reading the body reports the failure; see `readBody`.
      });
      settle(() => {
        resolve({ request, response });
      });
    });

    signal.addEventListener("abort", onAbort, { once: true });

    if (connectTimeoutMs !== undefined) {
      connectTimer = setTimeout(onFailure, connectTimeoutMs);
    }

    request.end();
  });
}

/* eslint-disable no-await-in-loop -- Addresses, redirects and files are tried one after the other within one shared deadline. */
async function openResponse(url: URL, context: DownloadContext): Promise<OpenResponse> {
  const addresses = await resolvePublicAddresses(url, context);

  for (const [index, address] of addresses.entries()) {
    if (context.signal.aborted) {
      throw new AttachmentDownloadError("deadline_exceeded");
    }

    // An address that drops packets must not use up the time of the next ones.
    const addressesLeft = addresses.length - index;
    const connectTimeoutMs =
      addressesLeft > 1 ? Math.max(0, context.deadlineAt - Date.now()) / addressesLeft : undefined;
    const opened = await requestFromAddress(
      buildRequestOptions(url, address),
      connectTimeoutMs,
      context.signal,
    );

    if (opened !== undefined) {
      return opened;
    }
  }

  throw new AttachmentDownloadError("connection_failed");
}

const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

function getRedirectTarget(response: IncomingMessage, currentUrl: URL): undefined | URL {
  if (!REDIRECT_STATUS_CODES.has(response.statusCode ?? 0)) {
    return undefined;
  }

  const target = URL.parse(response.headers.location ?? "", currentUrl);

  if (response.headers.location === undefined || target === null) {
    throw new AttachmentDownloadError("invalid_response");
  }

  return target;
}

function assertWithinByteLimits(byteLength: number, remainingBytes: number): void {
  if (byteLength > sendMailPayloadLimits.maxAttachmentBytes) {
    throw new AttachmentDownloadError("file_too_large");
  }

  if (byteLength > remainingBytes) {
    throw new AttachmentDownloadError("total_too_large");
  }
}

/**
 * Checks the response headers before the body is read.
 *
 * @param response - The response of the final hop.
 * @returns The declared body length, if any.
 * @throws {AttachmentDownloadError} `invalid_response` for anything but an unencoded HTTP 200 with a chunked or length-delimited body.
 */
function getDeclaredLength(response: IncomingMessage): number | undefined {
  const contentEncoding = response.headers["content-encoding"] ?? "identity";
  const transferEncoding = response.headers["transfer-encoding"];
  const contentLength = response.headers["content-length"];
  const isChunked = transferEncoding?.trim().toLowerCase() === "chunked";

  if (
    response.statusCode !== 200 ||
    contentEncoding.trim().toLowerCase() !== "identity" ||
    (transferEncoding !== undefined && !isChunked) ||
    // A body delimited only by the connection close reads as complete even when
    // the connection was cut short, so its completeness cannot be verified.
    (!isChunked && contentLength === undefined)
  ) {
    throw new AttachmentDownloadError("invalid_response");
  }

  // A malformed value becomes `NaN`, which never matches the received length.
  return contentLength === undefined ? undefined : Number(contentLength);
}

async function collectBody(response: IncomingMessage, remainingBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let receivedBytes = 0;

  try {
    for await (const chunk of response as AsyncIterable<Buffer>) {
      receivedBytes += chunk.byteLength;
      assertWithinByteLimits(receivedBytes, remainingBytes);
      chunks.push(chunk);
    }
  } catch (error) {
    throw error instanceof AttachmentDownloadError
      ? error
      : new AttachmentDownloadError("invalid_response");
  }

  return Buffer.concat(chunks, receivedBytes);
}

async function readBody(response: IncomingMessage, remainingBytes: number): Promise<Buffer> {
  const declaredLength = getDeclaredLength(response);

  // The declared length only allows an early rejection. `collectBody` enforces
  // the limits on the received bytes.
  assertWithinByteLimits(declaredLength ?? 0, remainingBytes);

  const body = await collectBody(response, remainingBytes);

  if (!response.complete || (declaredLength !== undefined && declaredLength !== body.byteLength)) {
    throw new AttachmentDownloadError("invalid_response");
  }

  if (body.byteLength === 0) {
    throw new AttachmentDownloadError("empty_response");
  }

  return body;
}

async function downloadFile(
  initialUrl: URL,
  remainingBytes: number,
  context: DownloadContext,
): Promise<Buffer> {
  let url = initialUrl;

  for (let redirects = 0; redirects <= attachmentDownloadLimits.maxRedirects; redirects += 1) {
    if (!isPermittedTarget(url)) {
      throw new AttachmentDownloadError("target_not_allowed");
    }

    const { request, response } = await openResponse(url, context);

    try {
      const redirectTarget = getRedirectTarget(response, url);

      if (redirectTarget === undefined) {
        return await waitUntilDeadline(readBody(response, remainingBytes), context.signal);
      }

      url = redirectTarget;
    } finally {
      response.destroy();
      request.destroy();
    }
  }

  throw new AttachmentDownloadError("too_many_redirects");
}

/**
 * Attaches the attachment index and replaces unexpected errors, whose message
 * could contain the URL or an upstream detail.
 *
 * @param error - The caught failure.
 * @param attachmentIndex - Index of the attachment being processed.
 * @param signal - Aborted when the shared deadline expired, which then is the actual cause.
 * @returns The error to report to the caller.
 */
function toDownloadError(
  error: unknown,
  attachmentIndex: number,
  signal: AbortSignal,
): AttachmentDownloadError {
  if (signal.aborted) {
    return new AttachmentDownloadError("deadline_exceeded", attachmentIndex);
  }

  return new AttachmentDownloadError(
    error instanceof AttachmentDownloadError ? error.code : "connection_failed",
    attachmentIndex,
  );
}

async function downloadInOrder(
  attachments: MailRequestAttachment[],
  context: DownloadContext,
): Promise<MailAttachment[]> {
  const resolved: MailAttachment[] = [];
  let remainingBytes =
    sendMailPayloadLimits.maxTotalAttachmentBytes - getReservedAttachmentBytes(attachments);

  for (const [index, attachment] of attachments.entries()) {
    if ("url" in attachment) {
      const { url, ...metadata } = attachment;

      try {
        const content = await downloadFile(new URL(url), remainingBytes, context);

        remainingBytes -= content.byteLength;
        resolved.push({ ...metadata, contentBase64: content.toString("base64") });
      } catch (error) {
        throw toDownloadError(error, index, context.signal);
      }
    } else {
      resolved.push(attachment);
    }
  }

  return resolved;
}
/* eslint-enable no-await-in-loop */

/**
 * Downloads all URL attachments of one submission and returns every attachment
 * with its content. Base64 attachments are passed through unchanged.
 *
 * Files are fetched one after the other under one shared deadline. The URL and
 * every redirect target must be public HTTPS on port 443; each connection goes to
 * an address that was checked for that hop.
 *
 * @param attachments - The validated request attachments.
 * @param slot - The capacity reserved for this submission. The caller releases it.
 * @returns The attachments in the stored representation, in the original order.
 * @throws {AttachmentDownloadError} On the first attachment that cannot be resolved.
 */
export async function downloadAttachments(
  attachments: MailRequestAttachment[],
  slot: AttachmentDownloadSlot,
): Promise<MailAttachment[]> {
  // Reject every statically prohibited URL before the first request is sent.
  const prohibitedIndex = attachments.findIndex(
    (attachment) => "url" in attachment && !isPermittedTarget(new URL(attachment.url)),
  );

  if (prohibitedIndex !== -1) {
    throw new AttachmentDownloadError("target_not_allowed", prohibitedIndex);
  }

  const deadline = new AbortController();
  const timer = setTimeout(() => {
    deadline.abort();
  }, attachmentDownloadLimits.deadlineMs);

  try {
    return await downloadInOrder(attachments, {
      deadlineAt: Date.now() + attachmentDownloadLimits.deadlineMs,
      signal: deadline.signal,
      slot,
    });
  } finally {
    clearTimeout(timer);
  }
}
