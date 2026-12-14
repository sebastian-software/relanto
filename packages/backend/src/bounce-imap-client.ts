import { ImapFlow } from "imapflow";

import type { SmtpBounceConfig } from "./env.js";

/** Connection settings of the bounce mailbox. */
export type ImapSettings = SmtpBounceConfig["imap"];

/** The part of the IMAP client that the bounce intake uses. */
export type BounceImapClient = Pick<
  ImapFlow,
  "close" | "connect" | "fetchOne" | "mailboxOpen" | "on" | "search"
>;

/** Largest message the intake reads. Delivery reports with returned headers stay far below. */
export const MAX_BOUNCE_MESSAGE_BYTES = 2_097_152;

const MAX_RESPONSE_BYTES = 8_388_608;
const CONNECT_TIMEOUT_MS = 15_000;
const SOCKET_TIMEOUT_MS = 30_000;

function createImapFlowClient(settings: ImapSettings): BounceImapClient {
  return new ImapFlow({
    auth: { pass: settings.password, user: settings.username },
    connectionTimeout: CONNECT_TIMEOUT_MS,
    disableAutoIdle: true,
    greetingTimeout: CONNECT_TIMEOUT_MS,
    host: settings.host,
    logger: false,
    maxLiteralSize: MAX_BOUNCE_MESSAGE_BYTES + 1,
    maxResponseSize: MAX_RESPONSE_BYTES,
    port: settings.port,
    secure: true,
    socketTimeout: SOCKET_TIMEOUT_MS,
    tls: { minVersion: "TLSv1.2", rejectUnauthorized: true },
  });
}

let createClient = createImapFlowClient;

/**
 * Creates the client for one IMAP session. TLS and certificate verification are fixed.
 *
 * @param settings - The bounce mailbox.
 * @returns A client that is not connected yet.
 */
export function createBounceImapClient(settings: ImapSettings): BounceImapClient {
  return createClient(settings);
}

/**
 * Replaces the IMAP client for tests.
 *
 * @param dependencies - Replacements.
 * @param dependencies.createImapClient - Creates the client of one session.
 */
export function setBounceImapTestDependencies(dependencies: {
  createImapClient: (settings: ImapSettings) => BounceImapClient;
}): void {
  createClient = dependencies.createImapClient;
}

/** Restores the real IMAP client after a test. */
export function resetBounceImapTestDependencies(): void {
  createClient = createImapFlowClient;
}
