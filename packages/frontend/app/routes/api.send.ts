/* eslint-disable @typescript-eslint/no-unsafe-type-assertion, @typescript-eslint/only-throw-error, @typescript-eslint/prefer-nullish-coalescing, @typescript-eslint/strict-boolean-expressions -- Send route normalizes untyped HTTP payloads before backend validation and asserts the send input shape; Response throws are React Router control flow. */
import {
  type AuthenticatedToken,
  type DeliveryMode,
  deliveryModeSchema,
  type EnqueuedMailJob,
  getJobRecipientOutcomes,
  getSendMaxRequestBodyBytes,
  getSendRateLimitPerMinute,
  getSendRateLimitPerMinuteForConfig,
  type MailJob,
  processJob,
  type SendMailInput,
} from "@relanto/backend";

import { logApiFailure } from "../lib/server/api-failure-log.server";
import { buildRateLimitResponse, createRateLimiter } from "../lib/server/rate-limit.server";
import { getRequestPath } from "../lib/server/request-path.server";
import {
  mailerApi,
  methodNotAllowedHandler,
  readJsonBody,
  requireAdminOrScope,
  withDomainErrorJson,
} from "./api._shared";
import { requireMethod } from "./require-method";

export const loader = methodNotAllowedHandler("POST");

const RATE_LIMIT_WINDOW_MS = 60_000;

const sendRateLimiter = createRateLimiter({
  limit: getSendRateLimitPerMinute(),
  windowMs: RATE_LIMIT_WINDOW_MS,
});

/**
 * Enforces the per-token send limit. Returns a `429` response when the token
 * has exceeded its quota, otherwise `undefined` so the caller proceeds.
 */
function enforceSendRateLimit(
  request: Request,
  token: Extract<AuthenticatedToken, { kind: "application" }>,
): Response | undefined {
  const limit = getSendRateLimitPerMinuteForConfig(token.configId);
  const rateLimit = sendRateLimiter.check(token.applicationId, limit);

  if (rateLimit.allowed) {
    return undefined;
  }

  logApiFailure({
    applicationId: token.applicationId,
    method: request.method,
    path: getRequestPath(request),
    reasonCategory: "rate_limited",
    reasonMessage: "Rate limit exceeded",
    status: 429,
    tokenId: token.tokenId,
    tokenKind: token.kind,
  });

  return buildRateLimitResponse(rateLimit.retryAfterMs);
}

/**
 * Attempts an inline delivery, except for a replay that matched a stored scheduled
 * job. Only the worker may send those, even after their scheduled time.
 */
async function deliverDirectly(job: MailJob): Promise<MailJob> {
  return job.scheduledAt === undefined ? processJob(job.id) : job;
}

/**
 * Builds the response for a job with structured addressing. Only the request that inserted
 * the job starts the immediate delivery. Everything else follows the stored job, so a replay
 * returns its persisted snapshot even when the repeated request differs in mode or shape.
 *
 * @param job - The created or idempotently matched job.
 * @param created - Whether this request inserted the job.
 * @returns The admission response of a queued job, or the recipient results of a direct job.
 */
async function buildStructuredSendResponse(
  job: EnqueuedMailJob,
  created: boolean,
): Promise<Response> {
  const isDirect = job.deliveryMode === "direct";
  const finalJob = isDirect && created ? await processJob(job.id) : job;
  const recipientOutcomes = isDirect ? getJobRecipientOutcomes(finalJob.id) : undefined;
  const ok =
    !isDirect ||
    finalJob.status === "sent" ||
    recipientOutcomes?.some((recipient) => recipient.status === "accepted") === true;

  return Response.json(
    {
      acceptedAt: finalJob.acceptedAt,
      jobId: finalJob.id,
      ok,
      recipientOutcomes,
      status: finalJob.status,
    },
    { status: ok ? 200 : 409 },
  );
}

/**
 * Delivers a direct job if necessary and builds the send response.
 *
 * @param job - The job returned by `enqueueMail`.
 * @param deliveryMode - Mode of this request. It only decides for jobs without structured
 *   addressing, see {@link buildStructuredSendResponse}.
 * @returns HTTP 200, or 409 for a direct send without success.
 */
async function buildSendResponse(
  job: EnqueuedMailJob,
  deliveryMode: DeliveryMode,
): Promise<Response> {
  if (job.structuredAdmission) {
    return buildStructuredSendResponse(job, job.structuredAdmission.created);
  }

  const finalJob = deliveryMode === "direct" ? await deliverDirectly(job) : job;
  const directSendSucceeded = deliveryMode !== "direct" || finalJob.status === "sent";

  return Response.json(
    {
      acceptedAt: finalJob.acceptedAt,
      jobId: finalJob.id,
      ok: directSendSucceeded,
      status: finalJob.status,
    },
    {
      status: deliveryMode === "direct" && !directSendSucceeded ? 409 : 200,
    },
  );
}

/**
 * POST /api/send — Accepts a mail request and enqueues or immediately delivers it.
 *
 * **Required scope:** `send` on an application token. System admin sessions are
 * explicitly rejected with HTTP 403 because they cannot own a mail job.
 *
 * **Request body** (JSON, `SendMailInput`): standard mail fields plus an optional
 * `deliveryMode` (`"queued"` | `"direct"`, default `"queued"`). The total body size
 * must not exceed `SEND_MAX_REQUEST_BODY_BYTES`; payloads with oversized attachments
 * return HTTP 413.
 *
 * **Delivery modes:**
 * - `"queued"` — persists the job and returns HTTP 200 immediately.
 * - `"direct"` — persists and delivers synchronously; returns HTTP 200 on success
 *   or HTTP 409 when the delivery attempt fails.
 *
 * An optional `scheduledAt` sets the earliest delivery time and is only valid for
 * `"queued"`. A `"direct"` replay that matches a scheduled job makes no delivery
 * attempt: HTTP 200 if that job was already sent, otherwise HTTP 409.
 *
 * **Structured addressing** (`to` list, `cc`, `bcc` or `replyTo`): a direct send returns
 * HTTP 200 as soon as the relay accepted at least one recipient and adds
 * `recipientOutcomes` to the body. A replay of a structured job never starts a delivery
 * and answers from the stored job, also when that job is scheduled.
 *
 * **Response body:** `{ jobId, status, acceptedAt, ok, recipientOutcomes? }`.
 *
 * **Status codes:**
 * - `200` — job accepted (queued), or sent to all or some recipients (direct)
 * - `400` — request body validation failed
 * - `403` — not an application token
 * - `409` — direct request whose job did not end up sent; with structured addressing, only
 *   when the relay accepted no recipient
 * - `413` — attachment payload exceeds size limit
 * - `429` — per-token send rate limit exceeded
 *
 * @param root0 - Route arguments provided by React Router.
 * @param root0.request - The incoming HTTP request.
 * @returns A JSON response describing the created mail job.
 */
export async function action({ request }: { request: Request }): Promise<Response> {
  return withDomainErrorJson(
    request,
    async () => {
      requireMethod(request, "POST");
      const auth = await requireAdminOrScope(request, "send");

      if (auth.kind === "token" && auth.token.kind === "application") {
        const rateLimited = enforceSendRateLimit(request, auth.token);

        if (rateLimited) {
          return rateLimited;
        }
      }

      const payload = await readJsonBody(request, { maxBytes: getSendMaxRequestBodyBytes() });
      const deliveryMode = deliveryModeSchema.parse(payload.deliveryMode || "queued");

      if (auth.kind !== "token") {
        throw new Response("System admin session cannot enqueue mail directly via API", {
          status: 403,
        });
      }

      const job = mailerApi.enqueueMail(auth.token, payload as SendMailInput, deliveryMode);

      return buildSendResponse(job, deliveryMode);
    },
    {
      // Oversized attachments are surfaced as a `413` rather than the default
      // `400`, preserving the previous send-specific contract. An additional
      // `scheduledAt` issue does not change that status.
      validationStatus(issues) {
        const decidingIssue = issues.find((issue) => issue.path?.[0] !== "scheduledAt");

        return decidingIssue?.path?.[0] === "attachments" ? 413 : 400;
      },
    },
  );
}
