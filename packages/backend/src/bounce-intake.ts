import { createHash } from "node:crypto";

import type { SmtpBounceConfig } from "./env.js";

import {
  type BounceImapClient,
  createBounceImapClient,
  type ImapSettings,
  MAX_BOUNCE_MESSAGE_BYTES,
} from "./bounce-imap-client.js";
import {
  type IntakeFailure,
  logPollResult,
  logStall,
  type MessageOutcome,
  type PollResult,
  type StallState,
} from "./bounce-intake-reporting.js";
import { parseDeliveryReport } from "./delivery-report.js";
import {
  type BounceMailboxGeneration,
  commitBounceMessage,
  readBounceCursor,
} from "./smtp-handoffs.js";

/**
 * Reads delivery reports from the dedicated bounce mailbox.
 *
 * Every poll opens one read-only IMAP session, processes a bounded batch of UIDs above the
 * stored cursor in ascending order and closes the session. A UID is only passed once its
 * result was committed together with the cursor, so every interruption is repeated safely.
 */

type Session = {
  client: BounceImapClient;
  generation: BounceMailboxGeneration;
  signal: AbortSignal;
};

const POLL_INTERVAL_MS = 60_000;
const BACKLOG_INTERVAL_MS = 1000;
const POLL_TIME_LIMIT_MS = 60_000;
const MAX_MESSAGES_PER_POLL = 100;

class IntakeError extends Error {
  public readonly failure: IntakeFailure;

  public constructor(failure: IntakeFailure) {
    super(failure);
    this.name = "IntakeError";
    this.failure = failure;
  }
}

/**
 * Derives the cursor key from everything that identifies the mailbox. Hashed, so that the
 * database does not store the account name.
 *
 * @param settings - The bounce mailbox.
 * @returns The key for `smtp_bounce_cursors`.
 */
function getMailboxKey(settings: ImapSettings): string {
  const { host, mailbox, port, username } = settings;
  return createHash("sha256")
    .update(JSON.stringify([host.toLowerCase(), port, username, mailbox]))
    .digest("hex");
}

/**
 * Waits for an IMAP operation but returns control as soon as the poll is aborted, also if the
 * client never settles.
 *
 * @param signal - Abort signal of the poll.
 * @param failure - Category reported if the operation fails.
 * @param operation - The running operation.
 * @returns The value of the operation.
 * @throws {IntakeError} If the operation failed.
 */
async function waitFor<T>(
  signal: AbortSignal,
  failure: IntakeFailure,
  operation: Promise<T>,
): Promise<T> {
  let abort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    abort = () => {
      reject(new IntakeError("time_limit_reached"));
    };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) {
      abort();
    }
  });

  try {
    return await Promise.race([operation, aborted]);
  } catch (error) {
    if (error instanceof IntakeError) {
      throw error;
    }
    const isAuthenticationError =
      error instanceof Error && Reflect.get(error, "authenticationFailed") === true;
    throw new IntakeError(isAuthenticationError ? "authentication_failed" : failure);
  } finally {
    if (abort) {
      signal.removeEventListener("abort", abort);
    }
  }
}

/**
 * Runs a database step of the poll. After an abort it throws instead, because the database
 * may already be closed and any access would open it again.
 *
 * @param signal - Abort signal of the poll.
 * @param step - The synchronous database step.
 * @returns The value of the step.
 */
function withDatabase<T>(signal: AbortSignal, step: () => T): T {
  if (signal.aborted) {
    throw new IntakeError("time_limit_reached");
  }
  try {
    return step();
  } catch {
    throw new IntakeError("storage_failed");
  }
}

async function searchUids(session: Session, range: string): Promise<number[]> {
  const { client, signal } = session;
  const uids = await waitFor(
    signal,
    "search_failed",
    client.search({ uid: range }, { strict: true, uid: true }),
  );
  if (!Array.isArray(uids)) {
    throw new IntakeError("search_failed");
  }
  return uids;
}

/**
 * Loads one message with a hard size limit, both as announced and as transferred.
 *
 * @param session - The open mailbox session.
 * @param uid - The message to load.
 * @returns The raw message, or why there is none. Only confirmed states are returned; every
 *   incomplete answer throws and leaves the UID eligible.
 */
async function fetchMessage(
  session: Session,
  uid: number,
): Promise<"expunged" | "oversized" | Buffer> {
  const { client, signal } = session;
  const confirmExpunged = async (): Promise<"expunged"> => {
    const remaining = await searchUids(session, String(uid));
    if (remaining.includes(uid)) {
      throw new IntakeError("fetch_failed");
    }
    return "expunged";
  };

  const metadata = await waitFor(
    signal,
    "fetch_failed",
    client.fetchOne(String(uid), { size: true, uid: true }, { uid: true }),
  );
  if (metadata === false) {
    return confirmExpunged();
  }
  if (metadata.size !== undefined && metadata.size > MAX_BOUNCE_MESSAGE_BYTES) {
    return "oversized";
  }

  // One byte more than allowed tells a message at the limit from a larger one.
  const content = await waitFor(
    signal,
    "fetch_failed",
    client.fetchOne(
      String(uid),
      { source: { maxLength: MAX_BOUNCE_MESSAGE_BYTES + 1, start: 0 }, uid: true },
      { uid: true },
    ),
  );
  if (content === false) {
    return confirmExpunged();
  }
  if (content.source === undefined) {
    throw new IntakeError("fetch_failed");
  }
  return content.source.length > MAX_BOUNCE_MESSAGE_BYTES ? "oversized" : content.source;
}

async function processMessage(session: Session, uid: number): Promise<MessageOutcome> {
  const message = await fetchMessage(session, uid);
  const content =
    typeof message === "string" ? message : ((await parseDeliveryReport(message)) ?? "invalid");

  const { generation, signal } = session;
  return withDatabase(signal, () => {
    if (content === "expunged") {
      commitBounceMessage({ generation, uid }, "invalid");
      return "expunged";
    }
    return commitBounceMessage({ generation, uid }, content);
  });
}

async function openMailbox(
  client: BounceImapClient,
  settings: ImapSettings,
  signal: AbortSignal,
): Promise<Session> {
  await waitFor(signal, "connection_failed", client.connect());
  const mailbox = await waitFor(
    signal,
    "mailbox_unavailable",
    client.mailboxOpen(settings.mailbox, { readOnly: true }),
  );

  return {
    client,
    generation: {
      mailboxKey: getMailboxKey(settings),
      uidValidity: String(mailbox.uidValidity),
    },
    signal,
  };
}

/**
 * Processes the next batch of messages above the cursor.
 *
 * @param session - The open mailbox session.
 * @param onProcessed - Called after the result of each message was committed.
 * @param onStarted - Called with each UID before it is processed.
 * @returns `true` if more messages are waiting than one poll may process.
 */
async function processBatch(
  session: Session,
  onProcessed: (outcome: MessageOutcome) => void,
  onStarted: (uid: number) => void,
): Promise<boolean> {
  const cursor = withDatabase(session.signal, () => readBounceCursor(session.generation));

  // `n:*` always matches the last message, also if its UID is below `n` (RFC 3501, 6.4.8).
  const found = await searchUids(session, `${String(cursor + 1)}:*`);
  const pending = [...new Set(found)]
    .filter((uid) => uid > cursor)
    .sort((left, right) => left - right);

  for (const uid of pending.slice(0, MAX_MESSAGES_PER_POLL)) {
    onStarted(uid);
    // eslint-disable-next-line no-await-in-loop -- The cursor must never pass an unprocessed UID.
    onProcessed(await processMessage(session, uid));
  }

  return pending.length > MAX_MESSAGES_PER_POLL;
}

/**
 * Derives the abort signal of one poll from the shutdown signal and the time limit.
 *
 * @param shutdown - Aborted when the intake is stopped.
 * @returns The signal and the function that releases its timer and listener.
 */
function createPollSignal(shutdown: AbortSignal): { release: () => void; signal: AbortSignal } {
  const controller = new AbortController();
  const abort = (): void => {
    controller.abort();
  };
  shutdown.addEventListener("abort", abort, { once: true });
  // A listener added to an already aborted signal never fires.
  if (shutdown.aborted) {
    abort();
  }
  const timeLimit = setTimeout(abort, POLL_TIME_LIMIT_MS);
  timeLimit.unref();

  return {
    release() {
      clearTimeout(timeLimit);
      shutdown.removeEventListener("abort", abort);
    },
    signal: controller.signal,
  };
}

function ignoreLateClientError(): void {
  // Every failed operation already rejects. Without a listener a late socket error would end
  // the process.
}

function closeClient(client: BounceImapClient | undefined): void {
  try {
    client?.close();
  } catch {
    // The session is over either way. A failing close must not end the polling loop.
  }
}

/**
 * Runs one complete poll in its own IMAP session. Never rejects because of the mailbox.
 *
 * @param settings - The bounce mailbox.
 * @param shutdown - Aborted when the intake is stopped.
 * @returns The outcome counts of all committed messages, also if the poll failed later.
 */
async function pollMailbox(settings: ImapSettings, shutdown: AbortSignal): Promise<PollResult> {
  const counts: PollResult["counts"] = new Map();
  const { release, signal } = createPollSignal(shutdown);
  let client: BounceImapClient | undefined;
  let currentUid: number | undefined;
  try {
    client = createBounceImapClient(settings);
    client.on("error", ignoreLateClientError);
    const session = await openMailbox(client, settings, signal);
    const hasBacklog = await processBatch(
      session,
      (outcome) => {
        counts.set(outcome, (counts.get(outcome) ?? 0) + 1);
        currentUid = undefined;
      },
      (uid) => {
        currentUid = uid;
      },
    );
    return { counts, hasBacklog };
  } catch (error) {
    // An unexpected error is a defect of the intake, not of the mailbox connection.
    const failure = error instanceof IntakeError ? error.failure : "internal_error";
    return { blockedUid: currentUid, counts, failure, hasBacklog: false };
  } finally {
    release();
    closeClient(client);
  }
}

/** Handle of a running intake. */
export type BounceIntake = {
  /**
   * Aborts the current poll, closes its IMAP connection and prevents further polls. No
   * database access happens after the call.
   *
   * @returns Resolves once the current poll has ended.
   */
  stop: () => Promise<void>;
};

/**
 * Starts polling the bounce mailbox. The first poll starts immediately, the next one only
 * after the previous one has ended. Failures are logged as a category when it changes, and
 * the poll is repeated at the normal interval.
 *
 * @param config - The active bounce configuration.
 * @returns The handle to stop the intake.
 */
export function startBounceIntake(config: SmtpBounceConfig): BounceIntake {
  const shutdown = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let lastFailure: IntakeFailure | undefined;
  let stall: StallState = { polls: 0, reported: false };

  const run = async (): Promise<void> => {
    const result = await pollMailbox(config.imap, shutdown.signal);
    if (shutdown.signal.aborted) {
      return;
    }

    logPollResult(result, lastFailure);
    stall = logStall(stall, result);
    lastFailure = result.failure;
    timer = setTimeout(
      () => {
        current = run();
      },
      result.hasBacklog ? BACKLOG_INTERVAL_MS : POLL_INTERVAL_MS,
    );
    timer.unref();
  };

  let current = run();

  return {
    async stop() {
      shutdown.abort();
      clearTimeout(timer);
      await current;
    },
  };
}
