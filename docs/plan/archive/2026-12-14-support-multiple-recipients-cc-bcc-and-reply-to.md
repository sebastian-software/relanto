# Support multiple recipients, CC, BCC and Reply-To

**Plan status:** Implemented
**Source:** $effective-flow plan
**Recommended workflow:** Feature (`$effective-flow build`)
**Issue:** #76

## Approval view

- **#76.1:** Accept a single address or a non-empty list in `to`, optional address lists in `cc` and `bcc`, and one optional `replyTo` address. Bound the total to 100 submitted recipients per job.
- **#76.2:** Keep one job per message and preserve visible addressing on retry. Structured addressing controls the generated headers and the SMTP envelope keeps BCC private.
- **#76.3:** Persist relay results and retry only eligible recipients. A handoff with an unknown outcome requires operator action, and manual retry can include known rejections. It can duplicate delivery to uncertain recipients. Recorded acceptances are excluded from every retry.
- **#76.3–4:** Return recipient results through the direct send and authorized delivery-status APIs. HTTP 200 in direct mode can indicate partial acceptance. In queued mode it acknowledges admission. Document these cases, redact recipient error details under the retention policy and clear newly stored recipient data when a job is deleted.
- Stop older workers and web processes before admitting structured jobs because older code can send only the first recipient. After cutover, use a forward fix or restore a pre-upgrade snapshot and reconcile later sends.
- SMTP replies feed bounded recipient outcomes. Relanto keeps raw SMTP exchanges out of diagnostics and keeps BCC results within the existing delivery-status access rules.
- Scope ends at relay acceptance. Mailbox delivery tracking, dashboard redesign, and new routes are outside this feature.

## Requirement

[GitHub issue #76](https://github.com/sebastian-software/relanto/issues/76) is open and has no clarification comments. It requires compatible scalar `to`, multi-recipient addressing, correct SMTP and MIME behavior, traceable partial results with safe retries, and OpenAPI documentation. This is a feature because it expands the send and status contracts.

## Outcome checkpoint

**Primary source:** `sebastian-software/relanto#76`.
**Original outcome:** One send request addresses several recipients, preserves BCC privacy, routes replies correctly, and lets the application reconcile relay outcomes and retries per recipient.
**Last evaluated attempt:** None. Repository baseline examined at `origin/main`, `82f2c74c9122b1b8c22b45408ed051b8ab5951ea`, on 2026-12-14. The planning checkout was clean before writing.
**No-progress count:** 0.
**Cumulative approach:** Extend the existing request, job and status paths. Proof remains the SMTP exchange, guarded persistence, worker retry, and compatibility tests below.
**Continuation decision:** No special decision or authorization.

## Architecture decisions

- Currently `sendMailInputSchema` validates scalar `to`, `mail_jobs.to_address` is scalar, and both queued and direct sends use the same claim and SMTP handoff path. Preserve the scalar storage projection for existing job views and dashboard callers. Persist structured addressing and outcomes as optional job-owned data. Existing rows recover their single recipient from `to_address`.
- Use the original `To` and `Cc` lists and typed `Reply-To` for MIME. Pass the current recipient subset in an explicit Nodemailer SMTP envelope with the resolved sender. BCC is envelope-only. Nodemailer documents the [envelope](https://nodemailer.com/smtp/envelope), [send result](https://nodemailer.com/) and [errors](https://nodemailer.com/errors). Verify these behaviors against the lockfile's Nodemailer 10.6.3 in tests.
- Keep existing job lifecycle values. `sent` means every envelope recipient was accepted. Use `retry_scheduled` while a known deferral remains eligible, `failed` when the remaining failures are known and the automatic retry budget or eligibility is exhausted, and `delivery_uncertain` when any attempted recipient may already have been accepted. For mixed results, the aggregate status describes the remaining work or failure. `recipientOutcomes` describes what happened to each mailbox at the relay.

## Affected files

| File                                                                                                                          | Description                                                                                                            |
| ----------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `packages/backend/src/types.ts`                                                                                               | Request validation and recipient outcome types.                                                                        |
| `packages/backend/src/db.ts`                                                                                                  | Additive SQLite migration with nullable job-owned addressing and outcome data.                                         |
| `packages/backend/src/service.ts`                                                                                             | Enqueue and read projections, envelope building, attempt ownership, result persistence, retry, recovery and retention. |
| `packages/frontend/app/routes/api.send.ts`                                                                                    | Add the direct response projection and mixed-result HTTP behavior.                                                     |
| `packages/frontend/app/routes/api.jobs.$jobId.delivery-status.ts`, `packages/frontend/app/routes/api.jobs.delivery-status.ts` | Verify both existing routes expose the shared authorized projection.                                                   |
| `packages/backend/src/openapi/registry.ts`, `packages/backend/src/openapi/responses.ts`, `packages/backend/openapi.json`      | Document request shapes, result fields, response behavior and examples. Regenerate the spec from its sources.          |
| `docs/developer-guide/architecture.md`                                                                                        | Schema version, structured outcomes, late results, and the cutover and rollback limit (German).                        |
| `LLMs.txt`                                                                                                                    | Update the send and delivery-status API reference with a partial-result example and retry rules.                       |

## Implementation details

### Approach

1. **Validate and normalize at enqueue.** Accept a mailbox string or a non-empty mailbox array for `to`. Accept optional arrays for `cc` and `bcc`, including empty arrays, and a single mailbox for `replyTo`. Reuse the current mailbox validation, reject line breaks before normalization, and report mistakes by field and array index. Apply the 100-entry combined limit before deduplication. Collapse duplicates in their original order with exact local-part and case-insensitive domain matching. Prefer `To` over `Cc` for a visible duplicate. Reject BCC overlap with `to` or `cc` in the request schema and report it on `bcc` with its array index. The sender and `replyTo` may also be BCC recipients, so a caller can send a blind copy to its own mailbox and the check does not depend on the configured default sender. The send rate limit keeps counting requests, not recipients. Document that in OpenAPI and `LLMs.txt`. Keep the request-body and attachment limits and the existing application-scoped idempotency key semantics.
2. **Persist one message and its delivery state.** Add nullable structured fields via the existing SQLite migration sequence. Treat a request as structured when it supplies array `to` or any new addressing field. Use the first `to` address as the compatibility projection for existing views. Store role, address and outcome for each normalized envelope recipient on structured jobs. Cover the idempotency lookup, claim reads and both delivery-status projections. Read scalar-only requests, pre-migration jobs and dashboard test mail through the existing scalar path. A malformed structured record fails before SMTP, stops automatic retries, and gets a sanitized diagnostic since the scalar projection omits recipients and retry history. Decode and validate the structured state after acquiring a claim, through a per-job failure path that fences the terminal write and lets the worker continue to the next job. A manual retry must also refuse corrupt state. On status and replay reads, keep the authorized aggregate status available and omit undecodable outcomes. Authorize the status lookup before decoding its structured payload. Treat the migration as forward-compatible for old rows. Once structured jobs exist, an old worker reading only `to_address` cannot safely process that database. There is no feature switch. Stop all old processes that can claim or send jobs against the same SQLite database completely before starting the new version, including old web processes that can send inline, with no rolling overlap. Document the cutover and rollback limit in `docs/developer-guide/architecture.md` and the pull request description. Use a forward fix or a pre-upgrade snapshot with explicit reconciliation of later sends.
3. **Compose and send the eligible subset.** Keep original visible addressing on every attempt and send only to the envelope subset. On the structured path, require valid custom header names and reserve `To`, `Cc`, `Bcc`, `Reply-To` and `Resent-*` case-insensitively. At composition, filter blind-copy headers from persisted structured messages as a second check. Apply a case-insensitive comparison for the overlap check of `bcc` against `to` and `cc` so capitalization cannot expose a blind recipient through one of those headers. Test the header rejection separately from the SMTP wire test: conflicting custom headers fail before sending. Relanto's BCC guarantee covers address fields and generated headers. Caller-provided message text and unrelated custom header values can contain arbitrary content. Preserve existing scalar composition. For structured jobs, base resolved-target fallback on evidence that the first target could not have accepted the message. Treat a lost final reply after DATA as uncertain. Nodemailer 10.6.3 can report a disconnect or socket timeout as `command: CONN` after DATA. Use positive evidence of an early failure, such as a connection or greeting timeout, for safe fallback. A generic network code or `command: CONN` alone supplies no such evidence.
4. **Persist the attempt result before retrying.** Use Nodemailer's resolved `accepted`, `rejected` and `rejectedErrors`, and read per-recipient details from the thrown error when all recipients were rejected. Correlate results to the attempted envelope with the same address rules. Confirm acceptance only after the final positive DATA reply. Every attempted address must receive an explicit outcome, including when provider metadata is incomplete or contradictory. Use `uncertain` when acceptance is possible. Use the known failure stage or reply to distinguish temporary failures from permanent ones. A failed or interrupted DATA exchange can throw an error without its preceding RCPT results. Preserve known per-recipient RCPT replies independently of the final result through an attempt-local evidence collector at the structured Nodemailer transport boundary. Implement it as a per-attempt custom `logger` with `transactionLog: true`, never `debug`, passed through the transport configuration for structured jobs only. Read only the client and server transaction entries, match replies to commands in order, and drop every other entry, including authentication lines. If a transport produces no transcript, classify from the result or error object. Retain the command phase, attempted recipient identity and numeric reply code. Correlate ordered replies for both sequential SMTP and PIPELINING, which sends the DATA command before the RCPT replies arrive. Track the reply that admits DATA separately from the reply that accepts the completed message. Keep the collector separate from application logging and discard raw commands and reply text after extracting the required evidence. Apply a definitive DATA failure to recipients admitted to DATA. When the final reply is lost, keep known RCPT refusals and mark recipients that may have been accepted as uncertain. If phase or recipient evidence is missing, classify using the evidence that remains and suppress fallback whenever acceptance is possible. Persist bounded recipient outcomes (`pending`, `accepted`, `deferred`, `rejected`, `uncertain`, `exhausted`) and optional numeric SMTP reply codes. A failure before any RCPT reply, such as an authentication, TLS, connection or MAIL FROM failure, is not a recipient rejection. After a transient one the recipients keep their eligible state and become `exhausted` when the automatic budget ends. After a permanent one they become `exhausted` immediately, without an SMTP code, and the aggregate error fields carry the cause. `exhausted` therefore means that Relanto stopped automatic attempts without a recipient-level refusal. Set the aggregate `providerResponseCode` only when no recipient was accepted and all unaccepted recipients share one code. Otherwise leave it empty, so a partly accepted failed job reports `permanently_failed`. Store a fixed sanitized summary as `last_error`. An attempt with an ambiguous DATA result uses the existing error code `handoff_interrupted`, so the dashboard keeps its duplicate-delivery warning. For structured jobs, use sanitized aggregate diagnostics throughout the existing error pipeline. Provider reply text can include a BCC address and must not reach broad job views, logs or events.
5. **Keep recovery and retry atomic.** Commit outcomes, job status, retry timing and the job event in one SQLite transaction fenced by the attempt's claim and handoff identity. Preserve earlier acceptances on every transition. Store the attempt's recipient subset with the handoff so restart and timeout recovery can mark only that subset uncertain. Retain the recovered attempt's identity for reconciliation. A manual reset invalidates that identity in its own transaction before it queues the job. Recheck job status and load the latest outcomes inside the guarded retry transaction, since recovery reconciliation may already have committed an acceptance. Fence pause, resume and delete against the current row state as well. If the worker acquires the job before a requested deletion commits, the delete follows the existing processing-job rejection. Apply a late result only while that same attempt is still the authoritative attempt of an undeleted job. Merge all of its recipient outcomes, set the job to `sent` when every recipient is accepted, and otherwise keep `delivery_uncertain` without scheduling an automatic retry. Otherwise retain the current state and record only the existing late-outcome diagnostic when the job still exists. Reuse the existing backoff and automatic retry budget for deferred recipients. Mark known deferrals exhausted when the budget ends. Persist known permanent rejections without automatic retries. If delivery is uncertain, halt automatic retries and require the existing manual retry action. An explicit manual retry resets the budget for unaccepted recipients, including previously uncertain or rejected recipients. It always excludes recorded acceptances. The manual retry transaction sets every unaccepted recipient to `pending` and clears its SMTP code. Every attempt's envelope is exactly the recipients in `pending` or `deferred`, so recipients not reached because of a failure before the handoff stay eligible. A repeated POST with the original idempotency key must not initiate an extra SMTP attempt outside the job's normal retry lifecycle. Resolve the idempotency lookup and insert atomically for structured callers, or handle the exact unique-index conflict by returning the winning row as a replay. Only a successful insert creates the enqueue event and audit entry.
6. **Expose the outcomes and preserve access boundaries.** Add optional `recipientOutcomes` to structured direct send results and both delivery-status projections. Each item reports `address`, `role`, `status` and an optional `smtpCode`. Return HTTP 200 with `ok: true` for direct sends with at least one recorded acceptance, including partial results. Keep HTTP 409 with `ok: false` for direct sends without any acceptance, and the admitted HTTP 200 response for queued sends. Preserve scalar-only responses and existing aggregate enum values. Base replay behavior on the matched stored job, including when a request that reuses its key differs in mode or addressing shape. For a structured job, return its persisted snapshot on direct replay. A stored queued job keeps the admission response on replay, and a stored direct job derives HTTP success from its persisted acceptances. A matched scalar job keeps legacy behavior, including the use of the incoming delivery mode. For structured jobs, only the request that inserts the job may kick off immediate delivery. Verify unchanged scalar-only replay behavior separately. Verify lookup and insert behavior under concurrent requests against the existing unique index. Keep BCC results behind the existing sending application and authorized delivery-status checks. Keep the existing authorization behavior in both status routes. Unknown and expired jobs return the existing masked result, and a known out-of-scope job keeps the existing authorization error, including for a mixed batch. Keep recipient addresses out of both responses. Explicitly exclude the new internal fields from general list, detail, pause, resume, and retry responses and dashboard views. Use the existing error-detail retention window and terminal-state rules to redact recipient error codes, including when a job has no aggregate `last_error`. Evaluate recipient error expiry against the same pre-update timestamp as legacy redaction so a simultaneous attachment update cannot extend the window. Preserve accepted state, retry eligibility and existing scalar redaction behavior. Clear newly stored addressing, outcomes and attempt data in the soft-delete transaction because normal retention skips those rows. Scheduled retention physically deletes expired jobs, which also removes their job-owned recipient fields.

### Edge cases

- Mixed relay reply: an accepted To recipient, deferred CC recipient and rejected BCC recipient remain distinguishable. The next automatic envelope contains only the deferred CC recipient, including after a worker restart.
- All recipients rejected before DATA: use each recipient's reply so a temporary refusal can be retried even when another recipient was permanently refused. If the relay definitively rejects DATA after accepting RCPT commands, classify the affected recipients as failing that attempt.
- Crash or missing final DATA reply: the job retains earlier acceptances and reports uncertainty for recipients whose outcome could not be established. A manual retry may duplicate delivery for that uncertain subset.
- Existing queued rows and the dashboard's single-recipient test mail keep the scalar path. Paused jobs preserve recorded results. Deleting a pending job cancels outstanding work and clears its new recipient data. A late outcome must never recreate that data.

## Acceptance criteria

- [ ] **Issue criterion 1.** HTTP tests accept legacy scalar `to` and a list combined with `cc`, `bcc` and `replyTo`. Invalid fields, empty `to`, CR/LF, over-limit lists and BCC overlap fail before persistence or SMTP. Legacy send, status and dashboard test mail paths retain their existing contract.
- [ ] **Issue criterion 2.** A scripted SMTP exchange verifies the distinct envelope recipients and captures MIME with the requested `To`, `Cc` and `Reply-To`. The BCC address appears as an envelope recipient and never in generated headers, including on retry. Conflicting custom header names fail validation without an SMTP attempt.
- [ ] **Issue criterion 3.** Service, worker and API tests prove per-recipient results for all accepted, mixed, all rejected and uncertain handoffs. Cover automatic retry, manual retry, an automatic retry after a manual retry that failed to connect, concurrent idempotent replay, restart, and stale attempt completion. Once acceptance is persisted, neither retry path places that address back in an envelope. Both status routes enforce existing authorization and unknown-job masking. General job responses omit BCC data, expiry redacts recipient error details on schedule, and soft deletion clears the new recipient fields.
- [ ] **Issue criterion 4.** Generated OpenAPI and the API reference describe both `to` shapes, optional fields, recipient limits, the per-request rate limit, relay-vs-mailbox meaning, and the direct and queued partial-result behavior. The OpenAPI coverage test and `pnpm agent:check` pass.

## Validation plan

- Extend `packages/backend/src/send-mail-limits.test.mjs`, `packages/backend/src/migrations.test.mjs` and `packages/backend/src/service.test.mjs` for validation, opening a pre-change database, SMTP result classification and round-tripping state. Use the existing SMTP injection seam for deterministic errors. For actual envelope and MIME assertions, use the test transport factory to connect real Nodemailer to a local scripted peer while leaving the production DNS and address checks intact. Include mixed RCPT replies followed by definitive DATA rejection and by a lost final DATA reply. Verify the RCPT decisions survive both outcomes with and without PIPELINING, and that SMTP reply text containing a blind recipient never leaves the collector through the job log or event path. For the lost reply, exercise a second resolved target and verify that the transport makes no second send even if Nodemailer labels the error `CONN`. Also exercise a proven pre-handoff connection failure with safe fallback.
- Extend `packages/backend/src/service-transactions.test.mjs` and `packages/backend/src/worker-reclaim-shutdown.test.mjs` for atomic cross-attempt results, retries after restart and late outcomes. Verify both crash boundaries, before recorded handoff and before recorded final acceptance. Verify that a late mixed result is merged without scheduling a retry. Exercise a manual retry racing with late acceptance in both commit orders and deletion racing with a new claim. Put a malformed structured job before a valid job and verify that the worker sends the valid one and safely terminates the malformed one.
- Extend `packages/frontend/app/routes/api.send.test.ts` and `packages/frontend/app/routes/api.jobs.test.ts` for status and HTTP behavior, idempotency and scope masking. Check the aggregate delivery status for a partial acceptance with a 550 and for two different 5xx codes, and that a BCC copy to the sender is accepted. Exercise retention and the scalar smoke paths through the existing suite. Cover recipient error-code expiry with no aggregate error and verify that a scalar direct replay retains its existing behavior. Use separate database connections for the idempotency race and check that only one enqueue event and audit entry are created. Exercise a mixed batch with known authorized, known unauthorized and unknown jobs, and a structured row with corrupt state under both authorized and unauthorized requests.
- Regenerate with `pnpm --filter @relanto/backend openapi:generate`, run the existing `packages/backend/src/openapi/openapi.test.ts` as part of the backend suite, and run `pnpm agent:check` through `t3-project` during implementation.

## Assumptions and open points

- Proposed contract choices where the issue allows latitude are CC/BCC arrays, scalar Reply-To, the 100-address limit, outcome visibility in the existing authorized APIs, and HTTP 200 for a direct partial acceptance. Legacy requests keep their response contract. Recheck these choices against the baselined files if those routes or types change before implementation.
- Relanto can persist confirmed relay acceptance, then avoid resending that recipient. If a relay accepts a message before Relanto can record the reply, delivery remains uncertain and requires an explicit retry decision.

### Decided by score

<!-- effective-flow-scored-decisions:begin v1 -->

```json
[
  {
    "site": "S-DEC",
    "question": "Which per-recipient outcome applies when an attempt fails before any RCPT reply?",
    "options": [
      "Pending, then exhausted",
      "Mark rejected",
      "New status not_attempted",
      "Decide later"
    ],
    "escape": ["Decide later"],
    "scores": [
      {
        "label": "Pending, then exhausted",
        "score": 7,
        "reason": "Separates retryable from terminal recipients without a new status or a false claim of relay refusal; the aggregate error category carries the cause."
      },
      {
        "label": "Mark rejected",
        "score": 3,
        "reason": "Reports a recipient-level refusal the relay never gave."
      },
      {
        "label": "New status not_attempted",
        "score": 6,
        "reason": "States the missing RCPT reply honestly but overlaps with pending and does not show whether a retry is due."
      }
    ]
  },
  {
    "site": "S-DEC",
    "question": "How does a late result of the authoritative attempt change outcomes and job status?",
    "options": [
      "Merge all, no auto-retry",
      "Merge and re-derive status",
      "Merge acceptances only",
      "Decide later"
    ],
    "escape": ["Decide later"],
    "scores": [
      {
        "label": "Merge all, no auto-retry",
        "score": 8,
        "reason": "Records the real per-recipient evidence and honours the halt on automatic retries once delivery is uncertain."
      },
      {
        "label": "Merge and re-derive status",
        "score": 4,
        "reason": "Revives a job already reported as terminal and adds races with operator action."
      },
      {
        "label": "Merge acceptances only",
        "score": 5,
        "reason": "Prevents resending to accepted recipients but withholds known rejections from the operator."
      }
    ]
  },
  {
    "site": "S-DEC",
    "question": "With which addresses may a BCC recipient not overlap?",
    "options": ["Reject only To/Cc overlap", "Keep full rejection", "Decide later"],
    "escape": ["Decide later"],
    "scores": [
      {
        "label": "Reject only To/Cc overlap",
        "score": 9,
        "reason": "Edge over full rejection: a pure function of the request, independent of the configured default sender and of replay order, and it allows the common copy to the own mailbox."
      },
      {
        "label": "Keep full rejection",
        "score": 3,
        "reason": "Blocks a legitimate self-copy the issue never asks to forbid and makes validity depend on configuration."
      }
    ]
  },
  {
    "site": "S-DEC",
    "question": "How does the send rate limit count a request with several recipients?",
    "options": ["Keep per-request", "Charge per recipient", "Lower recipient cap", "Decide later"],
    "escape": ["Decide later"],
    "scores": [
      {
        "label": "Keep per-request",
        "score": 8,
        "reason": "Matches the documented and configurable meaning and still rejects floods before the body is read; the amplification is documented for authenticated callers."
      },
      {
        "label": "Charge per recipient",
        "score": 5,
        "reason": "Bounds relay volume, but at the default limit of 60 a valid 100-recipient job could never be admitted without a special rule."
      },
      {
        "label": "Lower recipient cap",
        "score": 3,
        "reason": "Reduces the amplification only proportionally and reopens the approved 100-recipient contract."
      }
    ]
  }
]
```

<!-- effective-flow-scored-decisions:end -->

## Plan review

**Result:** Approved

### Summary

| Area            | Critical | Important | Note |
| --------------- | -------: | --------: | ---: |
| Architecture    |        0 |         2 |    0 |
| Security        |        0 |         1 |    0 |
| Data protection |        0 |         0 |    0 |
| Error cases     |        0 |         3 |    0 |
| Testability     |        0 |         0 |    0 |
| Scope           |        0 |         1 |    0 |
| Maintainability |        0 |         0 |    1 |

### Findings

- **Error cases · Important.** Nothing persisted that a manual retry makes rejected and uncertain recipients eligible again, so a failure before the handoff lost them. The retry transaction now resets them to `pending`, and the envelope rule and a test are explicit.
- **Error cases · Important.** No recipient outcome covered failures before RCPT. They now keep recipients eligible and end as `exhausted` without an SMTP code.
- **Architecture · Important.** The aggregate error fields were undefined for mixed results. Their rules and the delivery-status tests are now stated.
- **Error cases · Important.** The status change for late results other than acceptance was undefined. All outcomes are merged without an automatic retry.
- **Scope · Important.** The plan rejected a blind copy to the sender or Reply-To, which the issue does not ask for. Only overlap with `to` and `cc` is rejected now.
- **Architecture · Important.** The evidence collector had no named mechanism. It now uses Nodemailer's transaction log through a per-attempt logger.
- **Security · Important.** The plan did not say how the send rate limit treats several recipients. It stays per request and is documented.
- **Maintainability · Note.** The architecture guide and the place for the cutover notes were missing. Both are now listed, and the wording no longer suggests a feature switch.

### Review history (2026-12-14, plan-review)

Result at that time: Approved.

#### Summary

| Area            | Critical | Important | Note |
| --------------- | -------: | --------: | ---: |
| Architecture    |        0 |         1 |    0 |
| Security        |        0 |         0 |    0 |
| Data protection |        0 |         2 |    0 |
| Error cases     |        0 |         3 |    0 |
| Testability     |        0 |         0 |    0 |
| Scope           |        0 |         1 |    0 |
| Maintainability |        0 |         0 |    0 |

#### Findings

- **Architecture · Important.** The plan required RCPT evidence on DATA failure without defining where to collect it. Defined the transport boundary, retention of bounded attempt evidence, and separate wire coverage for sequential and pipelined exchanges.
- **Data protection · Important.** An out-of-scope job in a batch currently rejects the batch. Clarified the distinction between that authorization error and an unknown-job result, including when a stored recipient payload cannot be decoded.
- **Data protection · Important.** Attachment redaction and recipient error expiry can coincide. Specified evaluation against the same pre-update timestamp and clarified physical expiry and explicit soft deletion.
- **Error cases · Important.** Late acceptance can commit between a manual retry's eligibility read and its write. Required guarded transitions using current state, with tests for both commit orders and the delete-versus-claim race.
- **Error cases · Important.** A malformed record can fail during the post-claim read, before the existing send error handling starts. Specified a per-job failure path and worker progress past the bad row.
- **Error cases · Important.** A concurrent insert can lose the idempotency race after an initial lookup misses. Required the losing request to read the winner and return a replay, with one enqueue event and audit entry across both requests.
- **Scope · Important.** The approval view covered older workers but omitted older inline senders and the rollback boundary. Added both and summarized the SMTP diagnostic privacy boundary.

### Review history (2026-12-14, plan-review)

Result at that time: Approved.

#### Summary

| Area            | Critical | Important | Note |
| --------------- | -------: | --------: | ---: |
| Architecture    |        0 |         1 |    0 |
| Security        |        0 |         0 |    0 |
| Data protection |        0 |         1 |    0 |
| Error cases     |        0 |         2 |    0 |
| Testability     |        0 |         0 |    0 |
| Scope           |        0 |         1 |    0 |
| Maintainability |        0 |         0 |    0 |

#### Findings

- **Architecture · Important.** The rollback warning did not cover old senders running during cutover. Stop all old processes that can send against the shared database, including inline sends from the web process, before admitting structured jobs.
- **Data protection · Important.** The legacy error-redaction selector requires a nonempty aggregate error. Apply the same retention window to stored recipient error codes even when the aggregate error is absent.
- **Error cases · Important.** A disconnect or timeout after DATA can report `CONN`, and the thrown DATA error can omit previously collected RCPT results. Require positive evidence for fallback, preserve known RCPT results, and exercise both final DATA rejection and a lost final reply on the SMTP wire.
- **Error cases · Important.** Applying the insert-owner restriction to scalar replays would contradict the compatibility contract. Scope the restriction to structured jobs and verify the legacy replay behavior.
- **Scope · Important.** The approval view omitted the rollout restriction, recipient error-detail retention and the scope of manual retry. Added these decisions to the view.

### Review history (2026-12-14, plan-review)

Result at that time: Approved.

#### Summary

| Area            | Critical | Important | Note |
| --------------- | -------: | --------: | ---: |
| Architecture    |        0 |         1 |    0 |
| Security        |        0 |         1 |    0 |
| Data protection |        0 |         1 |    0 |
| Error cases     |        0 |         1 |    0 |
| Testability     |        0 |         1 |    0 |
| Scope           |        0 |         1 |    0 |
| Maintainability |        0 |         0 |    0 |

#### Findings

- **Architecture · Important.** Older workers interpret the scalar projection as the complete recipient list. Incorporated the database downgrade boundary and reconciliation requirement.
- **Security · Important.** The header test conflated input rejection and MIME safety, and the structured path lacked explicit handling of case variants. Clarified both checks and preserved scalar composition.
- **Data protection · Important.** Soft-deleted rows escape the ordinary purge, and generic job mutations may serialize the domain object. Added deletion-time clearing and explicit output exclusions.
- **Error cases · Important.** A replay could choose behavior from a changed request, an incomplete relay result could leave attempted recipients unclassified, and the recovered attempt needs an identity that survives cleanup of its active handoff marker. Bound replay to the stored job, required complete conservative classification, and made the manual reset invalidate the retained attempt identity.
- **Testability · Important.** The local SMTP proof needed a path past the production address checks and a distinct test for ambiguous DATA fallback. Identified the existing injection boundary and the expected SMTP behavior.
- **Scope · Important.** The approval view omitted the material header, retention and retry-risk decisions. Updated it with the issue criteria and the corresponding behavior.

### Review history (2026-12-14, plan)

Result at that time: Approved.

#### Summary

| Area            | Critical | Important | Note |
| --------------- | -------: | --------: | ---: |
| Architecture    |        0 |         0 |    0 |
| Security        |        0 |         0 |    0 |
| Data protection |        0 |         0 |    0 |
| Error cases     |        0 |         0 |    0 |
| Testability     |        0 |         0 |    0 |
| Scope           |        0 |         0 |    0 |
| Maintainability |        0 |         0 |    0 |

#### Findings

- No unresolved findings. The review clarified the scalar compatibility path, direct replay handling, and the authorized status projections.

## Open points

- No open points.

## Build completion

A send request now accepts a scalar `to` or a list, plus `cc`, `bcc` and one `replyTo`, bounded to 100 recipients per job. Structured requests stay one job per message. The generated headers carry the visible addressing on every attempt, and BCC stays in the SMTP envelope only. Schema version 14 adds nullable addressing, outcome and attempt columns. Scalar requests, pre-migration rows and dashboard test mail keep the existing scalar path.

The new `recipients.ts` normalizes addressing and merges per-recipient outcomes without ever changing a recorded acceptance. The new `smtp-evidence.ts` reduces the SMTP exchange to phases and reply codes and classifies each recipient. A 552 reply counts as `deferred` when the same attempt admitted other recipients. The worker retries only `pending` and `deferred` recipients, stops automatic retries once delivery is uncertain, and fails a damaged structured row through a fenced per-job path. The stored addressing includes the BCC count, so a row that lost a blind recipient reads as malformed. Manual retry resets every unaccepted recipient to `pending` and refuses unreadable state with HTTP 409.

The direct send result and both delivery-status routes return `recipientOutcomes` under the existing authorization and masking rules. General job responses and dashboard views omit the new fields. Retention redacts recipient SMTP codes, and soft deletion clears the new columns. Structured idempotent replays return the stored job and never start another attempt.

### Deviations

- `dashboard.wizard.server.ts` uses the shared `emailAddressSchema`.
- `api._shared.ts` maps a manual retry of unreadable recipient state to HTTP 409.
- `scripts/verify-container-image.sh` and the backend `files` list include the two new modules.
- A scalar request that loses the idempotency insert race now replays the winning job instead of failing with HTTP 500.

### Documentation

`docs/developer-guide/architecture.md`, `LLMs.txt`, `docs/health-and-metrics-relanto.md`, `packages/backend/README.md` and the generated `packages/backend/openapi.json` describe the new contract, the cutover without rolling overlap and the rollback limit.

### Validation

- `pnpm agent:check` passed lint, format, typecheck, production build and all tests: 361 backend and 323 frontend tests.
- `smtp-recipients.test.mjs` drives a local SMTP peer with and without PIPELINING, covering the envelope, BCC privacy, partial and deferred results, 552 limits, DATA failures, fallback targets and a missing STARTTLS.

### Pending post-merge criteria

- None.

## Review findings

**Date:** 2026-12-14
**Reviewer:** effective-flow-nodejs-reviewer

### Summary

| Status                 | Count |
| ---------------------- | ----: |
| Fixed                  |     8 |
| Open / Not implemented |     0 |

The fixes clarify the 409 hint about uncertain recipients, detect a lost BCC entry, keep the retention sweep running past malformed outcome entries, treat a 552 recipient limit as temporary, and align the architecture guide, `LLMs.txt` and the backend README with the code.
