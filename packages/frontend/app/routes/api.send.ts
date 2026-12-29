/* eslint-disable @typescript-eslint/no-unsafe-type-assertion, @typescript-eslint/only-throw-error, @typescript-eslint/prefer-nullish-coalescing, @typescript-eslint/strict-boolean-expressions -- Send route normalizes untyped HTTP payloads before backend validation and asserts the send input shape; Response throws are React Router control flow. */
import {
  type ApiFailureReason,
  AttachmentDownloadError,
  type AttachmentDownloadErrorCode,
  attachmentDownloadLimits,
  type AuthenticatedToken,
  type DeliveryMode,
  deliveryModeSchema,
  type EnqueuedMailJob,
  getJobRecipientOutcomes,
  getSendMaxRequestBodyBytes,
  getSendRateLimitPerMinute,
  getSendRateLimitPerMinuteForConfig,
  isAttachmentInputIssue,
  type MailJob,
  processJob,
  recipientSuppressedCode,
  type SendMailRequest,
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
 * Enforces the send limit of the application. Returns a `429` response when the application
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

const ATTACHMENT_ERROR_OUTCOMES: Record<
  AttachmentDownloadErrorCode,
  { reasonCategory: ApiFailureReason; status: number }
> = {
  connection_failed: { reasonCategory: "other", status: 502 },
  deadline_exceeded: { reasonCategory: "other", status: 504 },
  empty_response: { reasonCategory: "other", status: 502 },
  file_too_large: { reasonCategory: "validation", status: 413 },
  invalid_response: { reasonCategory: "other", status: 502 },
  saturated: { reasonCategory: "rate_limited", status: 429 },
  target_not_allowed: { reasonCategory: "validation", status: 400 },
  too_many_redirects: { reasonCategory: "validation", status: 400 },
  total_too_large: { reasonCategory: "validation", status: 413 },
};

/**
 * Logs a failed attachment download and maps it to the JSON error envelope. The
 * error carries only a fixed reason and an index, so no URL reaches the response,
 * the log, or the failure record.
 */
function buildAttachmentErrorResponse(
  request: Request,
  token: AuthenticatedToken,
  error: AttachmentDownloadError,
): Response {
  const { reasonCategory, status } = ATTACHMENT_ERROR_OUTCOMES[error.code];
  const path =
    error.attachmentIndex === undefined ? undefined : ["attachments", error.attachmentIndex];

  logApiFailure({
    applicationId: token.kind === "application" ? token.applicationId : undefined,
    details: path && { issueCount: 1, issuePaths: [path.join(".")] },
    method: request.method,
    path: getRequestPath(request),
    reasonCategory,
    reasonMessage: error.message,
    status,
    tokenId: token.tokenId,
    tokenKind: token.kind,
  });

  return Response.json(
    {
      error: error.message,
      issues: path && [{ message: error.message, path }],
      ok: false,
    },
    {
      headers:
        error.code === "saturated"
          ? { "Retry-After": String(attachmentDownloadLimits.saturationRetryAfterSeconds) }
          : undefined,
      status,
    },
  );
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
      ...(isDirect && finalJob.errorCode === recipientSuppressedCode
        ? { errorCode: recipientSuppressedCode }
        : {}),
      status: finalJob.status,
    },
    { status: ok ? 200 : 409 },
  );
}

/**
 * Delivers a direct job if necessary and builds the send response.
 *
 * @param job - The job returned by `submitMail`.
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

  if (deliveryMode !== "direct") {
    return Response.json({
      acceptedAt: job.acceptedAt,
      jobId: job.id,
      ok: true,
      status: job.status,
    });
  }

  return buildScalarDirectResponse(await deliverDirectly(job));
}

function buildScalarDirectResponse(job: MailJob): Response {
  const recipientOutcomes = getJobRecipientOutcomes(job.id);
  const ok =
    job.status === "sent" ||
    recipientOutcomes?.some(({ status }) => status === "accepted") === true;
  return Response.json(
    {
      acceptedAt: job.acceptedAt,
      ...(job.errorCode === recipientSuppressedCode ? { errorCode: recipientSuppressedCode } : {}),
      jobId: job.id,
      ok,
      recipientOutcomes,
      status: job.status,
    },
    { status: ok ? 200 : 409 },
  );
}

async function submitAndDeliver(
  token: AuthenticatedToken,
  input: SendMailRequest,
  deliveryMode: DeliveryMode,
): Promise<Response> {
  const job = await mailerApi.submitMail(token, input, deliveryMode);

  return buildSendResponse(job, deliveryMode);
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
 * return HTTP 413. Each attachment carries either `contentBase64` or a public HTTPS
 * `url`, which the server downloads before it creates the job.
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
 * **String `to` with additional `Cc` or `Bcc` header recipients:** once a delivery attempt
 * finds that any of the addresses, including `to`, is suppressed, the job gets
 * `recipientOutcomes` and follows the structured rules from that attempt on. If the relay
 * accepts all remaining recipients, the job ends as `failed` with `recipient_suppressed`,
 * and a direct send still returns HTTP 200 with `ok: true`. A replay with the same
 * `idempotencyKey` starts no delivery and answers from the stored job.
 *
 * **Response body:** `{ jobId, status, acceptedAt, ok, errorCode?, recipientOutcomes? }`.
 * `errorCode` is only set to `recipient_suppressed`.
 *
 * **Status codes:**
 * - `200` — job accepted (queued), or sent to all or some recipients (direct)
 * - `400` — request body validation failed, or an attachment URL is not allowed
 * - `403` — not an application token
 * - `409` — direct request whose job did not end up sent; with `recipientOutcomes`, only
 *   when the relay accepted no recipient
 * - `413` — attachment payload exceeds size limit
 * - `429` — send rate limit of the application exceeded, or too many concurrent downloads
 * - `502` — an attachment could not be retrieved from its URL
 * - `504` — attachment downloads exceeded the shared time limit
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

      try {
        return await submitAndDeliver(auth.token, payload as SendMailRequest, deliveryMode);
      } catch (error) {
        if (error instanceof AttachmentDownloadError) {
          return buildAttachmentErrorResponse(request, auth.token, error);
        }

        throw error;
      }
    },
    {
      // Oversized attachments are surfaced as a `413` rather than the default
      // `400`, preserving the previous send-specific contract. A missing or
      // ambiguous source and an invalid URL attachment are ordinary input errors.
      // An additional `scheduledAt` issue does not change that status.
      validationStatus(issues) {
        const decidingIssue = issues.find((issue) => issue.path?.[0] !== "scheduledAt");

        return decidingIssue?.path?.[0] === "attachments" && !isAttachmentInputIssue(decidingIssue)
          ? 413
          : 400;
      },
    },
  );
}
