# Introduce a recipient suppression list

**Plan status:** Implemented
**Source:** $effective-flow plan
**Recommended workflow:** Feature (`$effective-flow build`)
**Issue:** #82

## Approval view

- R1 gives system administrators one persisted suppression list per installation, shared by every application and managed through the dashboard and the session-authenticated management API.
- R2 excludes only suppressed recipients from direct, queued, scheduled, and dashboard test SMTP attempts. Other recipients remain eligible. The authorized job status identifies each skipped recipient. Existing MIME addressing and Bcc privacy are preserved.
- R3 automatically suppresses a recipient after #91 confirms an attributed permanent 5.x DSN. The plan uses the existing handoff and mailbox cursor and preserves the operator's ability to remove a suppression without replay recreating it.
- A suppression affects the next SMTP handoff. A transfer already handed off may finish. Earlier acceptance and uncertain delivery remain visible.
- The plan keeps #91's single-recipient tracking eligibility. Wider DSN coverage, new mailbox integrations, domain-wide rules, automatic expiry, and automatic replay of blocked jobs are outside scope.

## Requirement

[Issue #82](https://github.com/sebastian-software/relanto/issues/82) is open and had no comments when read. Operators need to see, add, and remove recipient suppressions with a reason, source, and timestamp. Direct and queued sends must consult the list before SMTP, and a blocked recipient needs a distinct reason. [Issue #80](https://github.com/sebastian-software/relanto/issues/80) supplies attributed bounce outcomes through the merged [PR #91](https://github.com/sebastian-software/relanto/pull/91). This is a feature because it adds operator controls and a new send outcome.

Code context was verified at `origin/main` commit `07263618d805119d7c00684bf181976d6d7e3397`. Direct and queued jobs converge on `processClaimedJobDetailed`. Structured jobs then enter `processStructuredJob`, whose handoff records the envelope's pending and deferred recipients. The legacy scalar path can also have multiple envelope recipients through custom addressing headers, as the existing `MailComposer` check in `bounce-tracking.ts` demonstrates. The delivery-status API already projects recipient outcomes for authorized structured jobs.

`smtp-handoffs.ts` applies matched reports by handoff and checkpoints the mailbox UID in the same transaction. An unresolved handoff's report is provisional. The report can become visible when the handoff is accepted or finalized with acceptance unknown, or be discarded if it is rejected or superseded. `delivery-report.ts` labels a failed 4.x report as `bounced` too, so that disposition alone does not qualify for suppression.

## Outcome checkpoint

**Primary source:** sebastian-software/relanto [#82](https://github.com/sebastian-software/relanto/issues/82)

**Original outcome:** Manage recipient suppressions, enforce them before direct and queued SMTP delivery, and add entries for reliably attributed permanent bounces.

**Last evaluated attempt:** Implemented and validated on a base containing #91 and #86. SMTP and DSN fixtures verified envelope filtering, retry recovery, and durable suppression consumption.

**No-progress count:** 0

**Cumulative approach:** Shared SQLite persistence, system-admin management, per-recipient suppression in both send paths, and an atomic integration with #91's handoff lifecycle. The full local check passed. The existing relay deployment checks remain operational prerequisites.

**Continuation decision:** None.

## Architecture decisions

- Store one active row per normalized mailbox in SQLite, independent of job and application retention. Store an opaque entry ID, the mailbox key, a bounded reason, a source (`manual` or `bounce`), and server-generated UTC creation time. Reuse the single-address validator and `recipientKey` from `recipients.ts`. Apply its exact local-part and case-insensitive domain rule to manual input, outbound recipients, and the stored recipient matched by #91.
- Use a unique mailbox key and insert-if-absent behavior. An identical create returns the existing entry. An existing row keeps its original reason, source, and timestamp across manual and automatic duplicates. Remove by entry ID so a delayed delete cannot remove an entry recreated for the same mailbox. Store a short fixed automatic reason and keep raw bounce content and SMTP transcripts out of the list and routine logs.
- Use the existing system-admin session boundary for management in both surfaces. This centralizes controls across applications. A matching entry created manually or by a bounce from one application applies to all senders on the installation. External scripts receive no separate credentials. Application and application-admin bearer tokens get no list access. Their job-status access continues to follow the existing ownership checks and returns only the outcome of an authorized job, with no entry ID, private reason, or source from the list.
- Keep existing job lifecycle values and add a terminal per-recipient `suppressed` outcome with reason `recipient_suppressed`. For suppression-only failures use the same machine-readable job error code and failure category. Mixed outcomes retain any higher-priority uncertainty or actual SMTP failure and expose suppression on the affected recipients. Keep suppression status through error-detail redaction until a manual retry or normal job purge.
- Keep HTTP 200 on queued admission. Direct sends with partial acceptance return HTTP 200 and per-recipient results. Direct sends with no acceptance return HTTP 409. An ordinary scalar-only job blocked before SMTP exposes the optional `errorCode`; legacy scalar requests whose custom headers produced a mixed effective envelope expose additive recipient suppression details via the same authorized projection used for structured results. Keep legacy response fields, including successful unsuppressed scalar responses, compatible.
- Record the first application of suppression per settled handoff and recipient using that handoff's existing row. Update its application marker even when a manual suppression already exists, in the same SQLite transaction as the insert. Job/handoff purge removes eligibility for future report attribution and may remove the marker with it. Suppression entries survive job purge and can be removed independently.

## Affected files

| File                                                                                                                                                                                 | Description                                                                                                                                                                                                                                                |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/backend/src/db.ts`, `packages/backend/src/migrations.test.mjs`                                                                                                             | Add and verify the versioned SQLite migration for installations with existing jobs as well as fresh databases. Choose the next migration number on the implementation base.                                                                                |
| `packages/backend/src/types.ts`, `packages/backend/src/index.ts`, `packages/backend/src/service.ts`, `packages/backend/src/recipients.ts`, `packages/backend/src/bounce-tracking.ts` | Share suppression validation and types, export management operations, and extend job processing and delivery-status mapping. Keep suppression queries in a focused backend module.                                                                         |
| `packages/frontend/app/routes/api._shared.ts`, `packages/frontend/app/routes/api.send.ts`, `packages/frontend/app/routes.ts`                                                         | Reuse the admin guard and API validation/error handling, register the management routes, and expose the direct-send reason.                                                                                                                                |
| `packages/frontend/app/routes/dashboard.layout.tsx`, `packages/frontend/app/routes/dashboard.data.server.ts`, `packages/frontend/app/routes/dashboard.view.tsx`                      | Add the management route and navigation using the existing dashboard patterns. Label the suppression reason in job details through the existing localization path.                                                                                         |
| `packages/backend/src/openapi/registry.ts`, `packages/backend/src/openapi/responses.ts`, `packages/backend/src/openapi/generate.ts`, `packages/backend/openapi.json`, `LLMs.txt`     | Document management input, authorization, responses, and the send/status reason. Add the session security scheme and use it on the management operations. Regenerate the specification and document the authentication exception in the integration guide. |
| `packages/backend/src/smtp-handoffs.ts`, `packages/backend/src/delivery-report.ts`, `packages/backend/src/bounce-intake.ts`                                                          | Integrate at the handoff report and settlement boundary in `smtp-handoffs.ts`. Reuse the report classification and intake transaction.                                                                                                                     |

## Implementation details

### Approach

1. **R1 — Manage suppressions.** Add list/create at `/api/v1/suppressions` and delete at `/api/v1/suppressions/:suppressionId`. Use a bounded list ordered by creation time and ID and follow the existing cursor pattern. Accept email and a bounded nonblank manual reason. The server sets source and timestamp. Make delete idempotent and require authorization for every read and mutation. Use the same backend operations in a registered dashboard route with a list, add form, and confirmed removal. Check access in each loader and action. Reject cross-origin writes to the session-authenticated management endpoints and dashboard action, and test that a cross-origin request cannot mutate an entry. Label fields and controls, preserve form input on validation errors, announce results, and provide keyboard-accessible removal and paging. Localize the page in German and English.
2. **R2 — Filter the actual SMTP envelope.** Read current suppressions after claiming a job and before SMTP target resolution so an entirely suppressed attempt completes even when the relay is unavailable. Recheck eligible addresses immediately before each target's transport call. For structured jobs integrate with `beginStructuredHandoff` and `continueStructuredHandoff`. The claim guard, newly suppressed outcomes, and persisted attempt envelope must agree in the same synchronous transaction. Clear attempt state and skip transport when no recipient remains. When a fallback shrinks the envelope, keep prior SMTP evidence bound to the prior recipient set. Reuse fallback only where the existing evidence permits it. Preserve confirmed acceptances and uncertainty, including after stale callbacks or process restart. A lookup error prevents further SMTP and follows the existing failure/recovery path without claiming a list match.
3. **R2 — Preserve legacy, test, and status paths.** For scalar jobs, include recipients added via legacy custom headers. Reuse the same Nodemailer composer envelope calculation as `bounce-tracking.ts`, and pass an explicit filtered envelope at SMTP while preserving the original visible headers and envelope sender. For mixed legacy envelopes affected by suppression, commit the filtered recipient set, local suppression results, and attempt identity together with the handoff marker before SMTP. Settle the SMTP result against that same attempt identity and recipient set. For recovery after interruption, only those recorded as attempted can become uncertain. Use the persisted outcomes for later retries so previously accepted destinations cannot be reintroduced by recomposing the legacy headers. If an earlier legacy attempt had no recipient-specific evidence, preserve its existing uncertainty and require the existing explicit manual retry path. Apply the existing Bcc handling and avoid writing addresses or list metadata into generic events or diagnostics. Preserve the dashboard test revision guard. A suppressed test reports the reason, makes no transport call, and earns no successful setup result. Integrate with `buildSendResponse`, `buildStructuredSendResponse`, the shared status mapper, dashboard job details, and OpenAPI.
4. **R3 — Apply final DSNs atomically.** In `smtp-handoffs.ts`, evaluate only reports newly applied by `applyDeliveryReport` in the `commitBounceMessage` transaction, and re-evaluate only handoffs newly settled by `acceptSmtpHandoff` or `finalizeLostSmtpHandoffs`. An unchanged or conflicting report advances the cursor as today and cannot trigger suppression on its own. Qualify only a matched terminal `bounced` with a 5.x status on a live, unexpired handoff with acceptance `accepted` or finalized `unknown`. Preserve the existing checks for expired/deleted jobs and discard paths for rejected and superseded handoffs. Insert for the validated job recipient rather than an address copied from the raw DSN. The suppression insert and handoff application marker commit together with the existing cursor or settlement write. Replayed UIDs, duplicate reports at new UIDs, and mailbox generation changes cannot recreate an entry from an already applied handoff. A different qualifying handoff can create a new entry. Use forward processing without retroactive backfill. Replaying a report that was already final before the migration must leave the suppression list untouched. `smtpDelivery` continues to describe the historical SMTP outcome.

### Edge cases

- Previously accepted recipients remain accepted and absent from retries. Automatic retries skip suppressed recipients. An explicit manual retry reevaluates suppressed recipients against the live list while retaining prior acceptances. Removing an entry alone schedules no work and leaves the stored outcome intact.
- A blocked recipient receives no `RCPT TO`. An all-blocked attempt sends nothing. `Reply-To` is never an envelope recipient by virtue of that field alone. A Bcc suppression stays within authorized recipient views. Suppression records expose only the generic machine reason to senders.
- Keep the original tracking eligibility calculation before filtering. A job that originally had multiple recipients does not become eligible for #91 tracking because only one is left after filtering.
- Temporary 4.x reports, unmatched/conflicting reports, provisional reports that are discarded, and immediate SMTP failures do not create an automatic entry. Ready-to-use fixtures can test the existing IMAP-report transaction without changing the configured relay or mailbox boundary.

## Acceptance criteria

- [ ] R1 — An authenticated system administrator can list, add, and remove the same installation-wide entry in the API and dashboard, with email, reason, source, and time visible. Duplicate creates leave one row with its original metadata. Anonymous callers and bearer tokens cannot read or change the list. A cross-origin mutation using a valid admin cookie is rejected.
- [ ] R2 — Scalar, structured To/Cc/Bcc, and legacy custom-header sends exclude each suppressed recipient at SMTP, while unsuppressed recipients remain eligible. Direct partial acceptance returns HTTP 200 and a separate suppression result per blocked recipient. Direct all-blocked sends return HTTP 409 and make no SMTP call. Single and batch polling retain the reason after error-detail redaction. Include a scheduled or queued job suppressed after admission, a suppression added during target resolution, a blocked dashboard test, a fallback, and a retry or recovery that preserves prior acceptance and uncertainty. Prove that retrying a partially accepted legacy send after unsuppression submits only the previously skipped address when all other recipients were already accepted.
- [ ] R3 — A correctly matched permanent 5.x DSN on an accepted or finalized-unknown handoff creates one suppression, which also affects sends by another application. Delayed or failed 4.x, unmatched or conflicting reports, and rejected, superseded or purged handoffs create none. Verify replay after removal at the same UID and new UIDs or generations. A different qualifying handoff may add a new entry.

## Validation plan

- Extend the backend migration and service-transaction suites. Add an SMTP wire assertion in `smtp-recipients.test.mjs` for the exact `RCPT TO` subset, preserved visible headers, no Bcc leakage, and legacy custom-header envelopes. Use injected transport/DNS dependencies to verify zero calls for initial blocks, resolution races, lookup failures, exact persisted attempt recipients, fallback fencing, restart and retry behavior, and preservation of prior outcomes. Interrupt a filtered legacy attempt after the handoff commit and before persisting the SMTP result. Recovery must keep blocked recipients suppressed and mark only the recorded SMTP targets uncertain. A late result must remain bound to that attempt. Use separate error-redaction and job-purge windows to exercise status retention.
- Extend `smtp-bounces.test.mjs` and `smtp-bounces-structured.test.mjs`. Cover DSN before SMTP acknowledgement followed by acceptance, unknown finalization, rejection and supersession. Exercise both live settlement and startup recovery of a previously stored provisional report. Exercise 4.x versus 5.x, insert or cursor failure and rollback, duplicate reprocessing after restart and manual removal, a preexisting manual entry, a report already final before migration, and replay after job purge. Preserve the original multi-recipient tracking eligibility.
- Extend frontend `api.send.test.ts`, `api.jobs.test.ts`, and `api.scope-matrix.test.ts`. Verify direct and queued response compatibility, permission denials, blocked and partial send status, and management round trips. Extend the dashboard route and wizard test coverage for accessible management, German and English labels, and blocked test results.
- Regenerate with `pnpm --filter @relanto/backend openapi:generate` and verify session authentication and the suppression fields in responses. Run the existing OpenAPI coverage test through `pnpm agent:check` in the project T3 environment. The feature is complete once R1–R3 pass their named checks and the repository check passes.

## Assumptions and open points

- The scoped input is the existing controlled DSN source and approved SMTP profile revisions. Deployment on the real relay continues to follow the #91 operator checks. This plan adds suppression within that boundary.
- The list has no automatic expiry. The SMTP evidence and the suppression decision for a send are kept separately. Implementation starts from a base containing #91 and #86. Recheck the two handoff paths and migration order if the base advances.

## Plan review

**Result:** Approved

Record (plan review): judged inline in the authoring context, without a fresh-context reviewer.

### Summary

| Area            | Critical | Important | Note |
| --------------- | -------: | --------: | ---: |
| Architecture    |        0 |         0 |    0 |
| Security        |        0 |         0 |    0 |
| Data protection |        0 |         0 |    0 |
| Error cases     |        0 |         1 |    0 |
| Testability     |        0 |         0 |    0 |
| Scope           |        0 |         0 |    0 |
| Maintainability |        0 |         0 |    0 |

### Findings

- **Error cases — Important, incorporated.** The legacy SMTP envelope and suppression results must be durable before transport. The plan now fixes that ordering and requires proof that recovery and late results use the recorded attempt without marking blocked recipients uncertain.

### Review history (2026-12-14, plan-review)

Result at that time: Approved

Record (plan review): judged inline in the authoring context, without a fresh-context reviewer.

#### Summary

| Area            | Critical | Important | Note |
| --------------- | -------: | --------: | ---: |
| Architecture    |        0 |         0 |    1 |
| Security        |        0 |         0 |    0 |
| Data protection |        0 |         0 |    0 |
| Error cases     |        0 |         1 |    0 |
| Testability     |        0 |         1 |    0 |
| Scope           |        0 |         0 |    0 |
| Maintainability |        0 |         0 |    0 |

#### Findings

- **Error cases — Important, incorporated.** Recomposition of a legacy mixed envelope on manual retry could resend to an already accepted recipient. The plan now requires persisting the attempted recipient set and individual outcomes under the claim fence and verifying the later retry.
- **Testability — Important, incorporated.** Early permanent reports may become usable during startup recovery as well as a live SMTP result. Both paths now have explicit validation cases.
- **Architecture — Note, incorporated.** The current worktree predates the merged recipient and bounce work. The plan names the required implementation baseline and the paths to recheck if that base changes.

### Review history (2026-12-14, plan)

Result at that time: Approved

Record (gap analysis): judged inline in the authoring context, without a fresh-context reviewer.
Record (plan review): judged inline in the authoring context, without a fresh-context reviewer.

#### Summary

| Area            | Critical | Important | Note |
| --------------- | -------: | --------: | ---: |
| Architecture    |        0 |         1 |    0 |
| Security        |        0 |         0 |    0 |
| Data protection |        0 |         0 |    0 |
| Error cases     |        0 |         2 |    0 |
| Testability     |        0 |         0 |    0 |
| Scope           |        0 |         1 |    0 |
| Maintainability |        0 |         0 |    0 |

#### Findings

- **Architecture — Important, incorporated.** #91 now supplies the SQLite transaction and a stable handoff identity. Use the existing lifecycle and persist one application marker at that boundary.
- **Error cases — Important, incorporated.** A provisional DSN can be discarded after SMTP rejection, and `bounced` also covers failed 4.x reports. Require terminal 5.x and a settled, still-eligible handoff before applying suppression.
- **Error cases — Important, incorporated.** The legacy SMTP envelope can include custom-header recipients. The plan checks the actual envelope and verifies the commands on the wire for both addressing paths.
- **Scope — Important, resolved.** The user confirmed that only matching recipients are removed from a mixed envelope. The plan includes per-recipient results and preserves the known acceptance and privacy behavior.

### Review history (2026-12-14, plan-review)

Result at that time: Revision required

Record (plan review): judged inline in the authoring context, without a fresh-context reviewer.

#### Summary

| Area            | Critical | Important | Note |
| --------------- | -------: | --------: | ---: |
| Architecture    |        0 |         1 |    0 |
| Security        |        0 |         1 |    0 |
| Data protection |        0 |         0 |    0 |
| Error cases     |        0 |         2 |    0 |
| Testability     |        0 |         0 |    0 |
| Scope           |        0 |         1 |    0 |
| Maintainability |        0 |         0 |    0 |

#### Findings

- **Architecture — Important, incorporated.** A retryable bounce consumer could acknowledge an event without applying its effect, or replay it after removal. The plan now requires atomic consumption and suppression, including when a manual entry already exists.
- **Security — Important, incorporated.** The current OpenAPI generator models bearer access or no authentication. The plan now requires the management API's specification to declare session authentication and its integration guide to describe that exception.
- **Error cases — Important, incorporated.** SMTP target resolution can fail before the handoff guard runs. The plan now checks suppression before resolution and again at handoff.
- **Error cases — Important, incorporated.** Error-detail redaction currently clears the code used to identify suppression. The plan now preserves the categorical code for retained jobs independently of redacted diagnostics and requires a retention regression case.
- **Scope — Important, resolved.** The user confirmed one list per installation with system-admin sessions as the only management credentials. The approval view, authorization rules, and acceptance criteria now reflect that decision.

### Review history (2026-12-14, plan)

Result at that time: Revision required

Record (gap analysis): judged inline in the authoring context, without a fresh-context reviewer.
Record (plan review): judged inline in the authoring context, without a fresh-context reviewer.

#### Summary

| Area            | Critical | Important | Note |
| --------------- | -------: | --------: | ---: |
| Architecture    |        0 |         0 |    0 |
| Security        |        0 |         0 |    0 |
| Data protection |        0 |         0 |    0 |
| Error cases     |        0 |         1 |    0 |
| Testability     |        0 |         0 |    0 |
| Scope           |        0 |         0 |    0 |
| Maintainability |        0 |         0 |    0 |

#### Findings

- **Error cases — Important, incorporated.** A suppression detected between SMTP targets can coexist with uncertainty about a prior send. The fallback step now preserves that uncertainty and records why no later target was attempted.

## Test results

- `pnpm agent:check` passed in the T3 runner with Node 26.15.0 and pnpm 12.26.0. This covers lint, formatting, type checking, build, 1,049 backend tests, and 616 frontend tests.
- SMTP and DSN checks exercised local fixtures. Deployment checks on the operator's relay are governed by the existing bounce setup.

## Review findings

- Reviewed management access, exact SMTP recipients, recovery after interruption, and idempotent bounce consumption in the implementation context. The configured skill build did not supply the T3 model pins needed for a separate reviewer.

## Open points

- No open points.
