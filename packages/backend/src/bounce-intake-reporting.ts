import type { BounceMessageOutcome } from "./smtp-handoffs.js";

/**
 * Poll results of the bounce intake and their sanitized log lines.
 *
 * Every line names only categories, counts and UID numbers, never server text, addresses or
 * account names.
 */

/** Sanitized reason why a poll failed. Never contains server text, addresses or names. */
export type IntakeFailure =
  | "authentication_failed"
  | "connection_failed"
  | "fetch_failed"
  | "internal_error"
  | "mailbox_unavailable"
  | "search_failed"
  | "storage_failed"
  | "time_limit_reached";

/** Result of one mailbox message, including a message that disappeared before its fetch. */
export type MessageOutcome = "expunged" | BounceMessageOutcome;

/** Outcome of one complete poll. */
export type PollResult = {
  /** The UID the poll failed on, if it failed while processing a message. */
  blockedUid?: number;
  counts: Map<MessageOutcome, number>;
  failure?: IntakeFailure;
  hasBacklog: boolean;
};

/** In-memory state of the UID that blocks the cursor, used to report a stall once. */
export type StallState = {
  polls: number;
  reported: boolean;
  uid?: number;
};

/** Consecutive failed polls on the same UID after which the intake reports a stall. */
const STALL_THRESHOLD_POLLS = 5;

/**
 * Logs the committed outcome counts of a poll and a failure category whenever it changes.
 *
 * @param result - The result of the poll that just ended.
 * @param previousFailure - The failure category of the poll before, if it failed.
 */
export function logPollResult(
  result: PollResult,
  previousFailure: IntakeFailure | undefined,
): void {
  if (result.counts.size > 0) {
    const summary = Array.from(
      result.counts,
      ([outcome, count]) => `${outcome}=${String(count)}`,
    ).join(", ");
    console.log(`[bounce-intake] processed bounce mailbox messages: ${summary}`);
  }

  if (result.failure === previousFailure) {
    return;
  }
  if (result.failure === undefined) {
    console.log("[bounce-intake] polling the bounce mailbox works again");
  } else {
    console.warn(`[bounce-intake] polling the bounce mailbox failed: ${result.failure}; retrying`);
  }
}

/**
 * Counts consecutive polls that failed on the same UID. Replaying that UID is intended, but it
 * holds back every later UID, so a persistent block is reported once per stall. A poll that
 * gets past the UID, or succeeds, ends the stall.
 *
 * @param previous - The stall state before this poll.
 * @param result - The result of the poll that just ended.
 * @returns The stall state after this poll.
 */
export function logStall(previous: StallState, result: PollResult): StallState {
  if (result.blockedUid === undefined) {
    // A poll that failed before reaching a message proves no progress.
    return result.failure === undefined ? { polls: 0, reported: false } : previous;
  }

  const isSameUid = result.blockedUid === previous.uid;
  const polls = isSameUid ? previous.polls + 1 : 1;
  const wasReported = isSameUid && previous.reported;
  const isStalled = polls >= STALL_THRESHOLD_POLLS;

  if (isStalled && !wasReported) {
    console.warn(
      `[bounce-intake] polling the bounce mailbox stalled: message UID ${String(result.blockedUid)} failed ${String(polls)} polls in a row (${result.failure ?? "unknown"}); later messages wait`,
    );
  }
  return { polls, reported: wasReported || isStalled, uid: result.blockedUid };
}
