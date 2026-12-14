# Schedule email delivery with scheduledAt

**Plan status:** Implemented
**Source:** $effective-flow plan
**Recommended workflow:** Feature (`$effective-flow build`)
**Base branch:** origin/main
**Issue:** #77

## Approval view

- Applications can submit mail for delivery from a specified instant, check that instant in job status, and change or cancel their own pending scheduled jobs.
- Scheduled sends use the existing queue. Explicit direct sends with a schedule return a validation error. Valid timestamps in the past are eligible immediately; timestamps more than 365 days ahead return a validation error. A direct replay that matches a scheduled job never sends inline.
- SQLite stores the normalized instant separately from retry backoff. Claiming, changing the schedule, and cancelling (including the existing administrator DELETE) use conditional writes so a successful change or cancellation cannot race past a claim.
- Application send credentials can manage schedules for their own application, including tokens already issued with `send`. System-admin sessions are rejected on both schedule operations as on `POST /send`. Rescheduling returns only the job ID and new timestamp. Detailed status still requires read permission, and administrative endpoints retain their permissions. Dashboard controls, new queue infrastructure, and a delivery-time guarantee are outside scope.
- `/metrics` reports not-yet-due jobs in a new `scheduled` count and leaves them out of `queue.queued` and `oldest_pending_at`, so the documented queue alarms stay meaningful. Once due, a job counts as pending from its scheduled time.
- `POST /jobs/{jobId}/cancel` stops future attempts of that job and clears its message content, custom headers, and attachments. The administrator DELETE keeps its content behavior. A subsequent submission using the released idempotency key can create a new job under the existing delete convention.
- The main risks are premature SMTP handoff, changes after a worker claim, and altering existing send or idempotency behavior. Boundary-time, restart, ownership, and replay tests cover these risks. Rolling back below the schema version that adds the schedule requires stopping new scheduled submissions and pausing future scheduled jobs first.

## Requirement

[GitHub issue #77](https://github.com/sebastian-software/relanto/issues/77) is open and supplies four acceptance criteria. The Send API must validate an optional zoned `scheduledAt`. The time must survive restart and constrain worker eligibility. Clients must be able to inspect, change, and cancel a pending schedule. The API must document the interaction with existing delivery modes and preserve their behavior for unscheduled requests. This adds public behavior across the API and worker, so the Feature workflow fits.

## Outcome checkpoint

**Primary source:** sebastian-software/relanto issue #77  
**Original outcome:** Durable earliest-send scheduling with status visibility and pending-job controls, compatible with unscheduled sends.  
**Last evaluated attempt:** None. This plan establishes the baseline.  
**No-progress count:** 0  
**Cumulative approach:** Extend SQLite job persistence, the shared claim predicate, and the existing job API surface. Execution proof is pending.  
**Continuation decision:** None.

## Architecture decisions

- Store `mail_jobs.scheduled_at` as nullable, fixed-width UTC text at millisecond precision, following the existing time representation. A missing value leaves migrated and newly unscheduled jobs immediately eligible under existing rules. `next_retry_at` remains the independent retry gate.
- Share the schedule gate in `isJobDueConditionSql`. Both `claimNextDueJob` and `claimJobById` use it inside the claim update. A queued job becomes eligible at equality. A retry must satisfy both the schedule and retry gates. Keep claim ordering, polling, retention, and SMTP recovery semantics.
- Reuse the job's existing lifecycle. A scheduled job is mutable in `queued`, `paused`, or `retry_scheduled`, including after its old scheduled time passes. When a claim wins, the job is ineligible for mutations during that attempt. Reclaim or a scheduled retry can make the job mutable again under the same status rules. Cancellation prevents future attempts of the job.
- Use application-level ownership and the existing `send` scope for schedule-specific mutations. Keep the existing admin-only powers and ownership checks on general job management. Restrict new operations to live jobs with a schedule and exclude dashboard test jobs, which return the existing 403 ownership error. Like `POST /send`, both schedule operations explicitly reject system-admin sessions with HTTP 403, because `requireApiAccess` returns them before any scope check; only application tokens reach the ownership check.
- Treat a job with `scheduled_at` after the captured current time as not yet due in operational metrics: a `queued` job counts under a new `queue.scheduled` field instead of `queue.queued`, while `paused` and `retry_scheduled` jobs keep their own counts, and none of them sets `activity.oldest_pending_at`. Once due, a job's pending time starts at the later of `created_at` and `scheduled_at`. This keeps the documented "Queue staut sich" and "Worker hängt" alarms free of false positives.
- Limit the scheduling horizon to 365 days after the captured current time, which bounds how long message content waits in SQLite and how many not-yet-due rows the claim scan passes.
- Cancel through `POST /api/v1/jobs/{jobId}/cancel`, a state-transition sub-action like `/pause` and `/resume`. `DELETE` on the schedule resource could be read as dropping the delay and sending now, which would lose the mail.

## Affected files

Verified against fetched `origin/main` at `82f2c74c9122b1b8c22b45408ed051b8ab5951ea` on 2026-12-14. The planning worktree started clean. Recheck the relevant handlers, schema version, and test commands if the implementation base has moved.

| File                                                                                                                                                             | Description                                                                                                                                   |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/backend/src/db.ts`, `migrations.test.mjs` and `db.test.mjs` in the same directory                                                                      | Add a versioned nullable column and prove upgrades preserve old jobs; raise the pinned schema version.                                        |
| `packages/backend/src/types.ts`, `service.ts`, and `index.ts` in the same directory                                                                              | Define the timestamp contract, persist and map it, gate claims, and export guarded scheduling operations.                                     |
| `packages/backend/src/openapi/registry.ts`, `responses.ts`, and `openapi.test.ts` in the same directory                                                          | Describe the request, public status fields, operations, responses, and route coverage.                                                        |
| `packages/frontend/app/routes/api.send.ts` and `api._shared.ts` in the same directory                                                                            | Preserve mode and validation handling and expose new domain operations and errors.                                                            |
| `packages/frontend/app/routes/api.jobs.$jobId.schedule.ts` (new), `api.jobs.$jobId.cancel.ts` (new) in the same directory, and `packages/frontend/app/routes.ts` | Handle and register the reschedule and cancel operations.                                                                                     |
| `packages/frontend/app/routes/api.jobs.$jobId.ts`                                                                                                                | Keep the existing administrative delete contract and verify conflict handling after a claim.                                                  |
| `packages/frontend/app/routes/api.send.test.ts`, `api.jobs.test.ts`, `api.scope-matrix.test.ts`, and `api.method-not-allowed.test.ts` in the same directory      | Verify send and status contracts, mutation outcomes, methods, and permissions.                                                                |
| `packages/backend/src/worker.test.mjs`, `service.test.mjs`, and `worker-reclaim-shutdown.test.mjs` in the same directory                                         | Prove claim timing, cancellation, retry interaction, and persisted restart behavior.                                                          |
| `packages/backend/src/metrics.ts` and `metrics.test.mjs` in the same directory                                                                                   | Count not-yet-due jobs as `scheduled` and exclude them from `queued` and `oldest_pending_at`.                                                 |
| `docs/health-and-metrics-relanto.md`                                                                                                                             | Document the `scheduled` count, the new pending-time query, and the unchanged alarm meaning.                                                  |
| `packages/backend/openapi.json` and `LLMs.txt`                                                                                                                   | Regenerate OpenAPI and update the integration reference, including the extended `send` scope definition.                                      |
| `docs/developer-guide/architecture.md` and `docs/developer-guide/testing.md`                                                                                     | Update the scope table and send flow for the new `send` powers, the rollback procedure, token revocation, and the documented operation count. |

## Implementation details

### Approach

1. Add the SQLite migration and carry the value through `createMailJob`, the application-scoped idempotency lookup in `enqueueMail`, and the explicit projections used by full job, job status, and delivery status reads. Include `scheduledAt` when present in single and list job status responses and single and batch delivery-status responses. Keep it absent for unscheduled and unknown jobs. Read the stored value on every claim. Reopening the database or resuming a paused job must preserve it. Check the existing claim query plan before changing indexes.
2. Share timestamp validation between enqueue and reschedule. Accept the RFC 3339 date-time form with a valid calendar date, seconds from 00 to 59, up to three fractional digits, and either `Z` or a numeric UTC offset. Accept lowercase `t` and `z` as RFC 3339 permits. Reject leap seconds, unknown offset `-00:00`, values outside the supported four-digit UTC year range, values more than 365 days after the captured current time (HTTP 400 on both send and reschedule), inputs lacking an explicit zone, and an explicit `scheduledAt: null` on both send and reschedule (omit the field for an unscheduled send). Normalize to UTC milliseconds before comparing or storing. Reject `direct` with `scheduledAt` before inserting or looking up a job, including for backend callers of `enqueueMail`. Preserve the existing attachment-limit behavior.
3. Extend the shared due predicate and both claim call sites with the same captured instant for all time parameters. Preserve older-row eligibility, FIFO among eligible jobs, retry backoff, pause/resume, and the interrupted SMTP handoff protections. Keep the worker polling interval. In `metrics.ts`, count only `queued` jobs whose `scheduled_at` is after the captured current time as `scheduled` instead of `queued`; `paused` and `retry_scheduled` jobs keep their own counts. Exclude every not-yet-due job from `oldest_pending_at`, compute it as the minimum of `MAX(created_at, COALESCE(scheduled_at, created_at))` over the remaining pending jobs, and extend `metricsResponseSchema` with the new count.
4. Implement reschedule and cancel with a conditional SQLite update that checks owner, schedule presence, live row, and allowed status at write time. Keep event and audit writes in the same transaction and only record successful mutations. Reschedule writes a job event with the job's current status and details `{ rescheduled: true, previousScheduledAt, scheduledAt }` and the audit action `mail_job.rescheduled`. Cancellation writes the event `cancelled` with `{ deleted: true, scheduleCancelled: true }` and the audit action `mail_job.schedule_cancelled`. The actor is the owning application. Rescheduling changes the time and update timestamp while preserving status, payload, retry state, and idempotency key. Cancellation follows the existing soft-delete, cancellation event, audit, and idempotency-key release conventions and, in the same conditional update, sets `html` and `text_body` to `''`, `headers_json` to `'{}'`, and `attachments_json` to `'[]'`, keeping metadata and audit history. Preserve the existing generic administrator DELETE contract, which gains only the conditional write and clears no content, and ensure it also cannot delete a job already claimed. When its conditional write matches no row, it throws the existing `Processing jobs cannot be deleted` or `Job not found` domain error, so the HTTP 409 or 404 mapping in `api._shared.ts` stays unchanged. Avoid logging message content or attachments.
5. Register the `/schedule` and `/cancel` routes in `routes.ts`. Each uses the existing single-method guard (`PATCH` and `POST`) and returns that method in the `Allow` header for unsupported methods. Map validation and state errors through the existing JSON error handling. Extend the OpenAPI Zod schemas and registry, regenerate the spec, and document mode behavior, ownership, response visibility, and cancellation in `LLMs.txt`. Correct its statement that a repeated idempotency key is rejected: the existing job is returned, its schedule never changes through a replay, and changes go through `PATCH`. State that sending now means a `PATCH` with a current or past timestamp, and that pending scheduled jobs outlive a revoked token and must be reviewed and cancelled separately. Update the expected operation count in `openapi.test.ts` from 27 to 29 on the recorded base. Retain the bidirectional route-to-spec coverage assertion.

### API integration

- `POST /api/v1/send` accepts optional `scheduledAt` for `queued` and for the default mode. Use the existing HTTP 200 acceptance response. A timestamp at or before the current time still uses the queue and is immediately eligible. A timestamp more than 365 days ahead returns HTTP 400. HTTP 400 identifies invalid `scheduledAt` or its incompatibility with `direct`. An accepted schedule sets a lower bound. Actual sending depends on worker availability.
- `PATCH /api/v1/jobs/{jobId}/schedule` accepts a required `scheduledAt` and returns HTTP 200 with `ok`, `jobId`, and the normalized `scheduledAt` only. `POST /api/v1/jobs/{jobId}/cancel` takes no body and returns HTTP 200 with the existing success envelope. The normal read endpoints hide the soft-deleted job as they do today.
- Both operations require an application token with `send` and matching application ownership. Use existing authentication and ownership error semantics. A system-admin session returns HTTP 403, and a dashboard test job returns the existing 403 ownership error. A missing or deleted job returns 404, and a live job in an ineligible state or without a schedule returns 409. Unsupported methods return 405 using the existing method handling. Status reads retain the `readStatus` requirement.
- A valid submission replay with an existing application idempotency key returns the existing job and preserves its current schedule, even after rescheduling. If a direct request without a schedule matches a stored scheduled job, return the existing direct response shape with HTTP 200 if already sent and 409 otherwise, with no inline attempt, also after the scheduled time has passed. An explicit check before `processJob` in the send route enforces this for every job with `scheduledAt`. Cancellation releases the key, so another submission can create a new job under the existing delete convention.

## Acceptance criteria

- [ ] **Issue criterion 1.** With a fixed clock, Send API tests accept scheduled queued and default-mode requests with `Z` and numeric offsets. Lowercase `t` and `z` are accepted. A timestamp more than 365 days ahead, invalid date, missing or unknown zone, leap second, excess precision, explicit `null`, and explicit direct with a schedule give a field-specific HTTP 400 and create no job. Existing attachment-size handling still returns 413.
- [ ] **Issue criterion 2.** A persisted job survives closing and reopening the same database. Neither claim path calls SMTP before the normalized instant. The worker claims it at equality or a later tick, and a future job at the queue head leaves earlier-due work eligible. A migrated unscheduled job remains eligible, and a scheduled retry respects both time gates. `/metrics` reports a not-yet-due job under `queue.scheduled`, not under `queue.queued` or `oldest_pending_at`, and counts it as queued once due. A `paused` job with a future schedule keeps its `paused` count and does not set `oldest_pending_at`. A job created more than 30 minutes before its schedule reports its `scheduled_at`, not its `created_at`, as `oldest_pending_at` once due.
- [ ] **Issue criterion 3.** Authorized status reads expose the normalized time and reflect a successful reschedule. Rescheduling changes the effective lower bound. Successful cancellation prevents further SMTP attempts of that job, clears its HTML, text, custom headers, and attachments, and preserves existing soft-delete visibility. Tests exercise both claim-versus-mutation orderings, paused and retrying jobs, ineligible states, cross-application and missing-scope attempts, system-admin sessions and dashboard test jobs with HTTP 403, a lost race on the administrator DELETE with its existing 409, unchanged content after an administrator DELETE, the exact response for a token with only `send`, and HTTP 405 with the allowed method on each new route.
- [ ] **Issue criterion 4.** Existing unscheduled queued and direct response and delivery behavior pass regression tests. Duplicate submission retains the current schedule, also when the original job has none, and a direct replay makes no inline attempt for a scheduled job, both before and after its scheduled time. OpenAPI and `LLMs.txt` agree with the implemented modes, controls, status fields, and error responses.
- [ ] The focused tests, OpenAPI route and schema checks, and `pnpm agent:check` pass.

## Validation plan

- Run the existing package Vitest commands through `t3-project`. Target the backend migration, service, worker, restart, metrics, and OpenAPI tests and the frontend send, jobs, scope, and method tests before running the full check. Use controlled clock and SMTP fixtures. Reopen a file-backed SQLite database and exercise the restarted worker loop against it, without a second send request. Assert on claim or transport calls at one millisecond before, exactly at, and after the instant.
- Exercise both commit orderings for claim versus reschedule and cancellation. Verify a losing mutation writes neither a job change nor a success event or audit entry. Include two differently offset representations of the same instant, the 365-day horizon boundary, a direct replay after the scheduled time, cleared content after cancellation, moving a date earlier and later, retry gating, and repeat submission after rescheduling.
- Run `pnpm --filter @relanto/backend openapi:generate` and `pnpm agent:check` through `t3-project`. Verify the generated operations and method coverage against React Router registration, and check that legacy response fields retain their existing optionality.

## Assumptions and open points

- The issue leaves timing precision, past timestamps, mutation routes and scope, and direct-mode handling unspecified. This plan proposes millisecond precision, immediate queue eligibility for past timestamps, application-owned schedule operations under `send`, and an explicit validation error for direct requests with a schedule.
- The scope is API scheduling. The issue sets no maximum scheduling horizon or due-to-send latency target; this plan caps the horizon at 365 days and sets no latency target.
- Keep the existing single-instance deployment model. The worker starts inside the web server on the first request and cannot be switched off separately, and older code claims every `queued` job. It also ignores an unknown `scheduledAt` and sends at once. Rolling back below the schema version that adds `scheduled_at` therefore follows this order: stop clients from submitting or rescheduling with `scheduledAt`, or block send traffic; pause every live job with `scheduled_at` after the current time in status `queued` or `retry_scheduled` and record their IDs, because the older worker never claims `paused` jobs; deploy the old version; keep clients from sending `scheduledAt` until rolling forward; then roll forward and resume exactly the recorded IDs. `architecture.md` documents this procedure. Without it, rollback is unsupported.
- Tokens already issued with the `send` scope gain the schedule change and cancel powers on deployment without an opt-in. Revoking a token does not stop jobs it already scheduled; this is intended and documented.
- If the implementation base changes the claim predicate, idempotency rules, job ownership, or available HTTP methods, revisit the affected contract and corresponding acceptance tests before implementation.

### Decided by score

<!-- effective-flow-scored-decisions:begin v1 -->

```json
[
  {
    "site": "S-DEC",
    "question": "Which public API operation cancels a pending scheduled mail job for a send-scoped application token?",
    "options": [
      "POST /jobs/{jobId}/cancel",
      "Open DELETE /jobs/{jobId} to send tokens",
      "DELETE /jobs/{jobId}/schedule"
    ],
    "scores": [
      {
        "label": "POST /jobs/{jobId}/cancel",
        "score": 9,
        "reason": "Its edge over DELETE on the schedule sub-resource is an explicit verb that cannot be misread as \"send now\"; it also matches the documented POST sub-action convention and the one-verb-per-route test derivation, at the cost of one extra small route file."
      },
      {
        "label": "Open DELETE /jobs/{jobId} to send tokens",
        "score": 4,
        "reason": "It needs no new route, but the existing handler requires manageApplications and keeps content, so adding send access would put two scopes, two eligibility rules and two content-retention behaviours on one operation."
      },
      {
        "label": "DELETE /jobs/{jobId}/schedule",
        "score": 5,
        "reason": "It is workable and already planned, but by the documented meaning of DELETE it should remove only the schedule, so a client may expect \"send now\" and irreversibly lose the mail, a risk only documentation mitigates."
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
| Architecture    |        0 |         1 |    0 |
| Security        |        0 |         0 |    1 |
| Data protection |        0 |         0 |    1 |
| Error cases     |        0 |         2 |    0 |
| Testability     |        0 |         0 |    1 |
| Scope           |        0 |         0 |    1 |
| Maintainability |        0 |         0 |    1 |

### Findings

- **Important, Architecture.** `DELETE` on the schedule resource cancelled the whole mail and could be read as dropping the delay, against the documented API convention. Decided by score: cancellation moves to `POST /api/v1/jobs/{jobId}/cancel`; `PATCH` stays on `/schedule`.
- **Important, Error cases.** Once due, a long-scheduled job set `oldest_pending_at` to its creation time and would raise the queue alarm. Incorporated: the pending time starts at the later of creation and schedule, with a criterion.
- **Important, Error cases.** The rollback procedure missed requests arriving after the pause, which older code sends at once. Incorporated: an ordered procedure, documented in the architecture guide.
- **Note, Data protection.** Cancellation did not clear custom headers, and the administrator DELETE was ambiguous. Incorporated: exact cleared values for four columns and an unchanged content contract for the administrator DELETE.
- **Note, Testability.** The `queue.scheduled` count was undefined for paused and retrying jobs. Incorporated: only `queued` jobs move, with a criterion.
- **Note, Maintainability.** `LLMs.txt` says a repeated idempotency key is rejected, while the code returns the existing job. Incorporated: step 5 corrects it and documents replay behavior.
- **Note, Scope.** The generic metrics template was listed and `db.test.mjs` with its pinned schema version was missing. Incorporated: both corrected.
- **Note, Security.** Revoking a token leaves its scheduled jobs pending. Incorporated: recorded as intended and documented for integrators and operators.

### Review history (2026-12-14, plan review, second round)

Result at that time: Approved.

#### Summary

| Area            | Critical | Important | Note |
| --------------- | -------: | --------: | ---: |
| Architecture    |        0 |         1 |    0 |
| Security        |        0 |         1 |    0 |
| Data protection |        0 |         1 |    1 |
| Error cases     |        0 |         2 |    2 |
| Testability     |        0 |         0 |    1 |
| Scope           |        0 |         0 |    1 |
| Maintainability |        0 |         0 |    2 |

#### Findings

- **Important, Error cases.** The rollback rule "keep the old worker stopped" cannot be carried out: the worker starts inside the web server on the first request, and older code claims every `queued` job, so future scheduled jobs would be sent immediately. Incorporated: a concrete pause-before-rollback procedure under Assumptions and a matching line in the Approval view.
- **Important, Security.** `requireApiAccess` returns system-admin sessions before any scope check, and the existing job routes check ownership only for tokens, so a copied route pattern would let an admin session reschedule or cancel any application's job. Incorporated: the schedule resource rejects system-admin sessions with HTTP 403 like `POST /send`, with an acceptance test.
- **Important, Error cases.** Future scheduled jobs count as pending by `created_at`, which triggers the documented "Queue staut sich" and "Worker hängt" alarms although nothing is wrong. Decided: not-yet-due jobs count under a new `queue.scheduled` field and are excluded from `queue.queued` and `oldest_pending_at`; the metrics code, schema, tests, and both health documents are planned.
- **Important, Architecture.** A direct replay that matches a scheduled job runs through `processJob` and `claimJobById`; once the schedule has passed, the shared gate lets it send inline, which contradicts "no inline attempt", and Issue criterion 4 only tests the time before the schedule. Decided: a direct replay never attempts inline for a job with `scheduledAt`, enforced by an explicit check before `processJob`, with Issue criterion 4 covering a job past its schedule.
- **Important, Data protection.** Retention purge and redaction require `deleted_at IS NULL`, so soft-deleted cancelled jobs keep recipients, content, and attachments indefinitely; the plan makes cancellation a routine application action. Decided: cancellation clears `html`, `text_body`, and `attachments_json` in the same conditional update, keeping metadata and audit history.
- **Note, Data protection.** No maximum scheduling horizon exists, while content stays in SQLite until sending and future jobs stay at the head of the claim scan; "check the claim query plan" gave no decision rule. Decided: a 365-day horizon returns HTTP 400 beyond it on send and reschedule.
- **Note, Maintainability.** The developer guide defines `send` and the send flow, and existing `send` tokens gain new powers without an opt-in. Incorporated: the architecture and testing guides under Affected files, the scope change in `LLMs.txt`, and an assumption about existing tokens.
- **Note, Error cases.** A zero-row conditional write on the hardened administrator DELETE had no defined error and could surface as HTTP 500. Incorporated: it throws the existing domain errors so 409 and 404 stay unchanged, with a test.
- **Note, Maintainability.** Event and audit records for reschedule and cancel were unnamed, so tests could not assert them. Incorporated: event details, audit action names, and the actor.
- **Note, Error cases.** `scheduledAt: null` and lowercase `t`/`z` were unspecified. Incorporated: explicit `null` is rejected with HTTP 400 on both operations, lowercase separators are accepted, both with test cases.
- **Note, Testability.** The response for dashboard test jobs on the schedule resource was not pinned down. Incorporated: the existing 403 ownership error, with a test.
- **Note, Scope (not incorporated).** The reviewer suggested listing the four proposals under Assumptions as pending open points. They are deliberate defaults that the Approval view names for approval, so they stay assumptions and do not block implementation.

### Review history (2026-12-14, plan review, earlier round)

Result at that time: Approved. Judged inline in the authoring context.

#### Summary

| Area            | Critical | Important | Note |
| --------------- | -------: | --------: | ---: |
| Architecture    |        0 |         0 |    0 |
| Security        |        0 |         1 |    0 |
| Data protection |        0 |         0 |    0 |
| Error cases     |        0 |         0 |    2 |
| Testability     |        0 |         1 |    1 |
| Scope           |        0 |         0 |    0 |
| Maintainability |        0 |         0 |    0 |

#### Findings

- **Important, Security.** The proposed response to a `send`-only caller exposed the full job status view, including subject, addresses, error details, and attachment metadata. The response is limited to the result of the scheduling mutation and its exact shape is covered by a permission test.
- **Important, Testability.** The OpenAPI check extracts a single action verb and expects 27 operations. The plan now covers method extraction for both verbs and validates both against the spec and the runtime behavior.
- **Note, Testability.** Reopening the database alone proves persistence. The restart check now also drives the worker loop against the reopened database without an additional submission.
- **Note, Error cases.** The mutation and cancellation guarantees were underspecified after a claim or retry. The plan now ties mutability to the job's current status and cancellation to future attempts of the identified job.
- **Note, Error cases.** RFC 3339 can represent leap seconds. The plan now makes their rejection explicit and adds a validation case.

### Review history (2026-12-14, plan)

Result at that time: Approved

Gap analysis and plan review were judged inline in the authoring context.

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

- The review checked both claim paths, the scheduled-job replay, tenant ownership, atomic mutation and audit writes, compatibility after migration, and coverage of all four issue criteria. The plan includes the corresponding safeguards and verification. No findings remain.

## Open points

- No open points.

## Build completion

**Date:** 2026-12-14
**Workflow:** `effective-flow build` under `effective-flow autopilot` (scored decision mode)

### Implemented

- Optional `scheduledAt` on `POST /api/v1/send` for queued and default-mode sends, validated per RFC 3339 with an explicit zone, normalized to UTC milliseconds, limited to 365 days ahead and rejected with `direct` or as `null`.
- Schema version 14 adds the nullable `mail_jobs.scheduled_at` column and the covering partial index `mail_jobs_due_lookup`. The shared due predicate gates both claim paths with status first, schedule second and retry third, and keeps FIFO order through `ORDER BY created_at, rowid`.
- `PATCH /api/v1/jobs/{jobId}/schedule` and `POST /api/v1/jobs/{jobId}/cancel` for application tokens with `send` and matching ownership, using conditional writes with event and audit records in the same transaction. Cancellation clears content, custom headers and attachments and releases the idempotency key. System-admin sessions and dashboard test jobs receive HTTP 403. The administrator DELETE now uses a conditional write as well.
- A direct replay of a scheduled job never attempts inline. Status reads expose `scheduledAt`. `/metrics` reports not-yet-due jobs as `queue.scheduled` and excludes them from `queue.queued` and `oldest_pending_at`.
- 405 responses keep their `Allow` header, and a late aborted attempt of a cancelled job ends quietly instead of aborting the worker tick.
- Documentation: `LLMs.txt`, `docs/developer-guide/architecture.md`, `docs/developer-guide/testing.md`, `docs/health-and-metrics-relanto.md`, `README.md.src` and the generated `README.md`. The OpenAPI specification was regenerated.

### Test results

- `pnpm agent:check:ci` passed at the Phase 5 state: 335 backend and 353 frontend tests.
- After the review corrections, `pnpm agent:check:ci` passed again on the final content: 337 backend and 353 frontend tests, plus lint, format, typecheck and build.
- `readme:check` cannot run in the project runner because `mise` and `mdtheme` are not available there; CI covers it.

### Pending post-merge criteria

- None.

## Review findings

**Date:** 2026-12-14
**Reviewer:** effective-flow-nodejs-reviewer

### Summary

| Status                 | Count |
| ---------------------- | ----: |
| Fixed                  |     6 |
| Open / Not implemented |     4 |

The four open items were closed without a durable follow-up: no rate limit on rescheduling and cancelling (a new public contract outside the approved scope), the dashboard queue depth counting not-yet-due jobs (dashboard outside the approved scope), databases from an unreleased intermediate branch state missing the new index (the released schema is version 13), and the now redundant `mail_jobs_status_created_at` index (minor write overhead only).
