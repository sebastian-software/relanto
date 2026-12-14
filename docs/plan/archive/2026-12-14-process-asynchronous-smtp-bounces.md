# Process asynchronous SMTP bounces

**Plan status:** Implemented
**Source:** $effective-flow plan
**Recommended workflow:** Feature (`$effective-flow build`)
**Issue:** #80

## Approval view

Process machine-readable delivery status notifications (DSNs) from one optional, operator-configured bounce mailbox populated only by the controlled relay for DSNs it generates. Show relay acceptance, temporary delay and final non-delivery per affected recipient on the existing Delivery Status API and dashboard Jobs page.

Use a per-handoff SMTP envelope ID and the job's single recipient accepted by the relay. Persist results idempotently, including reports received before the send result commits. If the SMTP acknowledgement is lost, show the DSN without an acceptance timestamp and preserve the existing send status and queue behavior. Classify relay rejection of the new envelope sender separately from rejection of a recipient. The first release covers standards-based reports for sends tracked after enablement. Automatic resends, legacy message matching, positive delivery tracking, externally generated DSNs and provider-specific formats are outside scope.

For issue #80, only SMTP profile revisions explicitly approved by the operator use the bounce return path. New and changed profiles keep their current return path until approved. Before approving a revision, the operator verifies that the relay permits the configured envelope sender, authentication and delivery still work for the effective From domains, the relay returns the envelope ID, and only its own DSNs enter the monitored folder. Late reports may arrive after job retention has removed their correlation data.

Raw DSNs reach the operator-managed mailbox and can contain original headers or message content. Relanto stores normalized observations. Mailbox access and retention are managed by the operator, and mailbox copies follow that policy when Relanto purges a job.

## Requirement

[GitHub issue #80](https://github.com/sebastian-software/relanto/issues/80) asks Relanto to associate asynchronous SMTP DSNs with a job and recipient, distinguish relay acceptance from temporary and permanent delivery failures, handle duplicates and unsafe matches, and show results through the Status API and dashboard. This adds an inbound integration and observable behavior, so the Feature workflow fits.

Verified against `origin/main` at `82f2c74c9122b1b8c22b45408ed051b8ab5951ea` on 2026-12-14. `processClaimedJobDetailed` handles both queued and direct SMTP sends, uses a guarded handoff and stores `sent` on relay acceptance. The Delivery Status projection currently translates `sent` to `delivered` and uses `bounced` for some synchronous SMTP rejections. Neither value currently reflects an incoming DSN. The send schema accepts one `to` address per job, but caller-supplied `To`, `Cc` and `Bcc` headers can add SMTP envelope recipients. The dashboard Jobs page loads a paginated job projection. The existing worker lifecycle and SQLite migration and retention paths can host the new behavior.

## Outcome checkpoint

**Primary source:** sebastian-software/relanto [#80](https://github.com/sebastian-software/relanto/issues/80).
**Original outcome:** Receive DSNs, correlate each affected recipient safely and idempotently, and expose the outcome in the Status API and dashboard.
**Last evaluated attempt:** No implementation attempt. The outbound, status and dashboard paths were traced at the planning base.
**No-progress count:** 0
**Cumulative approach:** Extend the existing SMTP handoff, SQLite persistence, API projection and Jobs page. A relay-to-mailbox acceptance fixture and repository checks remain to be run during implementation.
**Continuation decision:** Initial plan under the existing issue scope.

## Architecture decisions

- Use one opt-in IMAP mailbox per installation, with TLS verification and deployment-managed credentials. Poll from a separate, bounded task in the existing worker lifecycle so mail intake neither stalls outgoing sends nor starts another process.
- Keep the feature off by default. Deployment configuration lists the approved SMTP profile IDs and their exact configuration revisions. Reuse the existing `smtp_configs.dashboard_revision` for approval invalidation when a configuration changes. Load the revision with the same configuration snapshot used for the send. SMTP profile changes through the dashboard or API do not grant approval. Changes to the deployment's bounce address or relay routing require the operator to revalidate the affected approvals before activation.
- Submit a high-entropy ID per actual SMTP handoff via `ENVID`, using the bounce address for SMTP `MAIL FROM` and retaining the visible `From` header. Correlate through `Original-Envelope-Id` and an exact, unique match to the eligible address on the same handoff. Use a protected IMAP folder populated only by the operator-controlled relay with DSNs it generates for tracked submissions. External DSNs and other mail to the public bounce address must stay outside the monitored folder, including forwarded or copied reports. Version 1 covers outcomes observed and reported by the controlled relay. The envelope ID and recipient establish correlation. The folder's admission policy establishes provenance. Never infer provenance from message headers or MIME structure. A matched report records the trusted mail system's observation. It can differ from what a recipient observed. [RFC 3461](https://www.rfc-editor.org/rfc/rfc3461.html), [RFC 3464](https://www.rfc-editor.org/rfc/rfc3464.html)
- Track a handoff only when its effective SMTP envelope has exactly one recipient and that recipient is the job's `to` address. Nodemailer collects envelope recipients from `To`, `Cc` and `Bcc` headers and applies one `ORCPT` value to every recipient, so a job with further header recipients keeps its current envelope on every profile, omits the DSN options and gets no `smtpDelivery`. Document this limit.
- Bounce configuration is all-or-nothing. With no bounce variables set, the feature is off. A partial or malformed set, or approvals without complete mailbox and envelope settings, is a startup error reported through `validateRequiredEnvironment()`. An empty approval list with a complete mailbox is valid and runs intake only. Reading the configuration during a send never throws after a job was claimed.
- Separate relay handoff facts and DSN results from the queue state machine. The recorded relay acceptance and a later DSN can coexist for the same recipient. The relay owns any retries it announces.
- Extend the existing single and batch Delivery Status responses with an optional `smtpDelivery` object for tracked handoffs that have recorded acceptance or a visible DSN outcome. A DSN may be visible after acceptance becomes indeterminate, with no `relayAcceptedAt` field. Only a locally recorded acceptance supplies that timestamp. Preserve the legacy `deliveryStatus`, `terminal`, timestamps and existing error fields as the send projection. Document that a terminal send projection can gain a later DSN update.

## Affected files

| File                                                                                                                                              | Description                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/backend/src/service.ts`                                                                                                                 | Bind correlation to `processClaimedJobDetailed`, share the read projection across status callers and integrate job retention.                                                                                                                     |
| `packages/backend/src/db.ts`                                                                                                                      | Add migration, indexes for handoff, recipient outcome and mailbox progress. Cascade handoff and outcome cleanup when the parent job is purged.                                                                                                    |
| `packages/backend/src/env.ts`, `packages/backend/src/worker.ts`                                                                                   | Read optional mailbox, envelope and approved profile revision configuration and attach the poller to the existing start and shutdown path.                                                                                                        |
| New focused backend intake module                                                                                                                 | Read bounded MIME reports, validate recipient blocks and apply normalized outcomes transactionally. Select maintained IMAP and MIME dependencies during implementation and update the backend manifest and lockfile as needed.                    |
| `packages/backend/src/types.ts`, `packages/backend/src/openapi/responses.ts`, `packages/backend/openapi.json`                                     | Define and regenerate the additive response contract for both existing Delivery Status routes.                                                                                                                                                    |
| `packages/backend/src/dashboard-queries.ts`, `packages/frontend/app/routes/dashboard.jobs.tsx`, `packages/frontend/app/routes/dashboard.view.tsx` | Project and display per-recipient outcomes on the existing Jobs page with localized text.                                                                                                                                                         |
| `LLMs.txt`, `docs/developer-guide/architecture.md`                                                                                                | Explain status compatibility, mailbox provisioning, mail-path prerequisites, retention and troubleshooting. Amend the statement that the delivery-status response never returns `to`: `smtpDelivery.recipient` is the exception for tracked jobs. |
| `packages/frontend/app/lib/server/environment-validation.server.ts` and its test                                                                  | Report partial or malformed bounce configuration at startup.                                                                                                                                                                                      |
| `packages/backend/package.json` (`files`, dependencies), `scripts/verify-container-image.sh`                                                      | Add the new backend source files to both explicit inventories.                                                                                                                                                                                    |
| `packages/frontend/app/locales/de.po`, `packages/frontend/app/locales/en.po`                                                                      | Extract and translate the new dashboard messages.                                                                                                                                                                                                 |
| `packages/frontend/README.md`, `deploy/quadlet/relanto.container.example`                                                                         | Document the new environment variables.                                                                                                                                                                                                           |

## Implementation details

### Approach

1. **Capture the handoff.** On an approved SMTP profile revision and for a job with a single-recipient envelope, reserve the opaque ID before each physical SMTP transaction for a claimed job, including each new retry or fallback target. For other profile revisions and for jobs with additional header recipients use the existing SMTP envelope and omit DSN options. Confirm that the relay accepted the job's recipient and persist acceptance time with the guarded success write. Reuse the job's immutable recipient address for matching. For tracked sends, tie each callback to its durable handoff ID. Reserve it atomically under the existing claim guard before calling SMTP. Preserve late success after recovery only for the same unsuperseded handoff. A retry or fallback target supersedes any previous handoff that has not recorded acceptance, and an older callback cannot make the newer attempt accepted. Compare addresses using a stable representation that preserves local-part case and normalizes domain case only. Exclude interactive test sends. Use Nodemailer's envelope and DSN options for `MAIL FROM`, the unchanged `RCPT TO`, `ENVID`, the original recipient, failure and delay notices, and header-only return. A relay that omits the extension may still accept the send, but a report without the ID cannot affect status. If the relay rejects the configured sender, keep existing retry and permanence rules. Preserve a normalized failure stage for a rejection at the new `MAIL FROM` boundary, so an envelope sender rejection projects as a relay rejection and a `550` recipient rejection retains its existing classification. Store that stage next to the existing error columns, and write and clear it wherever they are written and cleared. Expose sanitized error summaries with no envelope ID. At startup and on the first affected send, log one sanitized notice when an approved profile ID has a different current revision, naming only the profile ID and the current revision. The operator can remove that profile revision's approval to restore its previous return path on subsequent sends. Never add a repeat SMTP submission to recover bounce tracking. [Nodemailer DSN options](https://nodemailer.com/message/dsn), [Nodemailer SMTP envelope](https://nodemailer.com/smtp/envelope)
2. **Read and associate reports.** Read `multipart/report` delivery-status messages from the dedicated mailbox using bounded batch, MIME size and network time limits. Check message size before fetching the body and enforce the byte cap while fetching. Treat a confirmed oversized message as definitively invalid so later UIDs can proceed. Require a top-level `multipart/report` with `report-type=delivery-status` and inspect only its second direct part of type `message/delivery-status`. Validate RFC 3464 field cardinality before matching. Require one `Original-Envelope-Id` for the whole report and one `Final-Recipient`, `Action` and `Status` per recipient block, with at most one `Original-Recipient` per block. Consider only blocks that can identify the job's sole recipient. Require one known envelope ID and one unambiguous supported recipient address. Prefer a unique matching `Original-Recipient` when present, otherwise require an exact `Final-Recipient` match when the original field is absent. Ignore unrelated blocks. Skip the report if multiple matching blocks give conflicting dispositions or codes for the same address. Reject an unknown ID or mismatched recipient even if returned headers, Message-ID or subject suggest a job. For a known in-flight handoff, persist at most one provisional normalized outcome on the handoff row and advance the UID in the same transaction. Apply the same precedence rules as for accepted handoffs. Keep the outcome provisional while its SMTP result can still commit, including after an in-process reaper timeout. The same handoff's guarded acceptance makes it visible with an acceptance timestamp. When startup recovery confirms that the callback is gone, finalize acceptance as unknown for the current unresolved handoff, including a job reaped into `delivery_uncertain` by the previous process. Apply the same rule whenever the job enters a terminal status while its latest handoff is unresolved and has no pending callback, regardless of whether the last attempt reached SMTP. A verified DSN already stored for such a handoff becomes visible without an acceptance timestamp, and a later verified DSN can still be applied until the corresponding job's retention expires. Keep the send status and retry decision independent of the DSN. Discard provisional results for definitively rejected or superseded unresolved handoffs.
3. **Record idempotent recipient outcomes.** For valid failure status classes, interpret `Action: delayed` with class 4 as temporary and `Action: failed` with class 4 or 5 as final for that handoff. Retain the enhanced status code separately from the reported disposition. Keep one current result per handoff and recipient. The first accepted result for a disposition establishes its observed time and code. Its replay is a no-op, and a final outcome supersedes a temporary one regardless of read order. Key the high-water UID by IMAP server endpoint, account identity, selected folder and UIDVALIDITY, excluding secrets from the key. Use one poll in flight and process only actual UIDs strictly above the stored cursor, in ascending order for that generation. Commit the cursor and normalized outcome, provisional or visible, in the same SQLite transaction. Changing the server, account or folder starts its own scan. A confirmed expunge leaves a gap the scan can pass. An incomplete fetch or session loss leaves the affected UID eligible for replay. [RFC 9051, section 2.3.1.1](https://www.rfc-editor.org/rfc/rfc9051.html#section-2.3.1.1) A transient failure leaves the message eligible for replay. A definitively irrelevant or invalid message advances the checkpoint without status changes. On a UID validity change, restart from available messages in the new generation and rely on the same result constraints for duplicates. Keep the mailbox read-only and use operator-controlled mailbox retention.
4. **Expose the same facts in both views.** Project a single `smtpDelivery.recipient` and `status` (`relay_accepted`, `delayed` or `bounced`). Include `reportedAt` and `statusCode` for a DSN and `relayAcceptedAt` only when that same handoff has recorded acceptance. In the absence of a DSN, `relay_accepted` requires `relayAcceptedAt`. Project the most recent eligible handoff with acceptance or a visible DSN. Associate reports with their own handoff only and make superseded unresolved handoffs ineligible. Never combine acceptance from one handoff with a DSN from another. Reuse existing job ownership checks, dashboard authentication, batch limits and pagination. Document that consumers seeking DSNs can poll the new observation fields after a terminal send result, within the job's applicable retention window. For a job with indeterminate SMTP acceptance, use its existing failed-job retention policy. Keep excluded or unknown jobs free of recipient data. Display descriptive text and the affected address on the existing Jobs page. Show an unconfirmed SMTP submission and its observed DSN together when acceptance is unknown. Batch-load results for the current page and Status API batch.
5. **Maintain lifecycle and privacy.** Keep only bounded structured receipt fields and the minimum correlation data. Exclude raw reports, embedded messages, free-form diagnostic text, credentials and envelope IDs from public responses and logs. Keep SMTP replies that echo the envelope ID out of persisted diagnostics, failure responses and logs by sanitizing tracked SMTP errors before they enter the shared failure path. The DSN status code is part of the delivery outcome and is kept until the job is purged. Purge correlated records with their jobs and discard the correlation for an explicitly soft-deleted job. Enforce the job's live retention window in the write guard so a delayed cleanup tick cannot make an expired job eligible. Keep DSN observation time separate from the timestamp used to expire jobs. Use sanitized counts or categories for rejected reports and intake failures. On shutdown, stop scheduling reads and abort or drain the active intake alongside existing SMTP work within the same shutdown budget. Close the IMAP connection on cancellation and prevent any late intake continuation from reopening or writing to the database after shutdown.

### Edge cases

- A valid delay followed by retry exhaustion can carry a class-4 status in both reports. The latter is final because its action is `failed`. A stale delay cannot downgrade a final result.
- A report can contain multiple recipient blocks even though a Relanto job has one recipient. A valid match can update only that recipient. Conflicting matches leave its status unchanged.
- Old sends have no correlation record. An in-flight outcome stays provisional until acceptance commits or the callback is conclusively lost. In the latter case the trusted DSN can be shown separately from SMTP acceptance. A superseded unresolved handoff or a report arriving after retention cannot change current delivery status. A mailbox outage leaves outgoing queue processing available.
- A job whose last retry fails before SMTP starts, for example at DNS resolution, still ends its latest unresolved handoff. Its stored DSN becomes visible without a restart.
- The API's new observation time is distinct from relay acceptance time and uses the time Relanto records the first effective report for the disposition.

## Acceptance criteria

- [ ] RFC-format reports for a queued and a direct send through a DSN-capable test relay are read from the configured mailbox and match only the correct job, handoff and accepted recipient.
- [ ] An explicitly approved SMTP profile revision uses the configured bounce sender. A newly created profile and a profile whose revision changed since approval still use their previous envelope behavior and produce no tracked handoff. Removing profile approval preserves intake for messages previously tracked while the mailbox remains enabled.
- [ ] The feature reports relay acceptance before a DSN, a valid delay as temporary, and final non-delivery as a bounce. A class-4 final report and a delayed report received after a final one produce the expected final disposition. Queue and synchronous rejection behavior stay compatible.
- [ ] Replaying the same message after restart or as a new mailbox UID creates no additional recipient outcome or timestamp change. Unmatched, malformed, ambiguous, expired or unverified reports leave job status unchanged. If a valid report arrives before SMTP finalization, it stays provisional while the callback can still record acceptance, and subsequent mailbox UIDs continue to be processed. If acceptance is later confirmed, show its timestamp. If the callback is lost and the SMTP result remains indeterminate, show the verified DSN without an acceptance timestamp or a change to the existing send status.
- [ ] The single and batch Delivery Status API and the authenticated Jobs page show the same per-recipient outcomes, including reports with unrelated recipient blocks. A token outside the permitted scope or job ownership boundary gets no new delivery data.

## Validation plan

- In backend Vitest, extend `worker.test.mjs`, `worker-reclaim-shutdown.test.mjs`, `service.test.mjs`, `migrations.test.mjs` and `dashboard-queries.test.mjs` where they own the affected behavior. Add focused RFC-format fixtures for return-path configuration, invalid and conflicting recipient blocks, missing or duplicate required fields, and a delivery-status part found only in returned message content, in-flight intake, a provisional outcome surviving a recoverable timeout, a later UID progressing while the handoff is unresolved, an accepted relay submission whose final acknowledgement is lost, with a matching DSN on both sides of startup recovery and recovery of both `processing` and already-reaped `delivery_uncertain` jobs, a stale success callback after a newer claim, commit failure and replay, UIDVALIDITY reset, identical UID metadata after an IMAP endpoint change, an expunged or oversized message followed by a valid report, monotonic outcomes, retention and shutdown during fetch. Use an in-process SMTP fixture to observe the emitted envelope sender, original `RCPT TO`, and DSN options before the test relay returns a report with that envelope ID. Exercise a relay with no DSN support. Verify that a `550` rejection at `MAIL FROM` is distinguishable from a `550` at `RCPT TO`, and that a tracked SMTP reply containing the envelope ID leaves no ID in persisted diagnostics, responses or logs. Verify that only the approved configuration revision changes the SMTP envelope and that removing an approval leaves already tracked handoffs eligible for intake. Cover jobs with additional `To`, `Cc` or `Bcc` header recipients on an approved profile: all recipients are still submitted with the previous envelope, and no handoff is tracked. Cover an ambiguous attempt with a stored DSN followed by a final retry that fails at DNS resolution. Cover partial and malformed bounce configuration. Keep every SMTP and IMAP fixture in process, through npm development dependencies or an injected IMAP client boundary analogous to `setSmtpTestDependencies`. No container or system service becomes necessary for `agent:check` or CI.
- Folder admission is an operator check on the real relay before activation: submit a message, let the next hop reject it, confirm that the DSN arrives, and confirm that an external DSN sent to the bounce address does not. Document it as a checklist. It is not part of Vitest.
- Extend `packages/frontend/app/routes/api.jobs.test.ts` and the existing dashboard tests for the shared single/batch payload, token permissions, legacy payload compatibility and localized per-recipient display. Verify the generated spec with `packages/backend/src/openapi/openapi.test.ts`.
- Regenerate OpenAPI with `pnpm --filter @relanto/backend openapi:generate` and run `pnpm agent:check` through the repository's T3 runner. The CI `container` job passes with the updated file inventory, and the new IMAP and MIME dependencies load in the built server. Complete when the acceptance criteria and repository checks pass.

## Assumptions and open points

- The proposed first deployment uses one dedicated mailbox and selected mail paths that accept the configurable envelope sender and propagate `ENVID` into `Original-Envelope-Id`. Verify this for each profile revision and all its fallback paths before approving it. The operator must verify downstream authentication and delivery for the supported effective `From` domains, including per-send overrides. Verify aligned SPF or DKIM where DMARC applies. Leave a profile unapproved if the supported sender domains are unknown or delivery with the override cannot be verified. [RFC 9989, section 4.4](https://www.rfc-editor.org/rfc/rfc9989.html#section-4.4) Document how the operator obtains the profile ID and revision and how to renew or remove approval. Use an operator-controlled relay and verify that only DSNs generated by that relay reach the protected folder. Document who can access the raw reports and the mailbox retention policy before activation. Keep inbound processing enabled for outstanding tracked sends when individual profile approvals are removed.
- Configuration and the opt-in deployment dependency apply only to bounce tracking. Development, CI and deployments with no mailbox continue to use local fixtures or the existing send path.

### Decided by score

<!-- effective-flow-scored-decisions:begin v1 -->

```json
[
  {
    "site": "S-DEC",
    "question": "How should bounce tracking treat a job whose effective SMTP envelope has recipients beyond job.to because the caller supplied To, Cc or Bcc through headers?",
    "options": [
      "Track single-recipient envelopes only",
      "Track all, match Final-Recipient only",
      "Reject address headers"
    ],
    "scores": [
      {
        "label": "Track single-recipient envelopes only",
        "score": 9,
        "reason": "It matches the approved single-recipient correlation and leaves Cc/Bcc delivery and the API unchanged; the cost is a documented tracking gap for header-recipient jobs."
      },
      {
        "label": "Track all, match Final-Recipient only",
        "score": 5,
        "reason": "It keeps delivery unchanged and covers more jobs, but dropping ORCPT removes the preferred Original-Recipient match and adds partial-acceptance cases."
      },
      {
        "label": "Reject address headers",
        "score": 2,
        "reason": "It breaks the documented headers pass-through for all callers, even when bounce tracking is off."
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
| Architecture    |        0 |         0 |    0 |
| Security        |        0 |         0 |    0 |
| Data protection |        0 |         0 |    2 |
| Error cases     |        1 |         2 |    0 |
| Testability     |        0 |         0 |    0 |
| Scope           |        0 |         1 |    0 |
| Maintainability |        0 |         1 |    2 |

### Findings

- Error cases, Critical, decided. Caller-supplied `To`, `Cc` and `Bcc` headers add SMTP envelope recipients, so a bounce could be attributed to the wrong address or recipients could stop receiving mail. Only single-recipient envelopes are tracked. All other jobs keep their current envelope.
- Error cases, Important, incorporated. The plan did not define incomplete or malformed bounce configuration. It is now a startup error, and reading it never fails a claimed job.
- Error cases, Important, incorporated. A stored DSN could stay hidden when the last retry failed before SMTP started. Every terminal transition now ends the latest unresolved handoff.
- Scope, Important, incorporated. The mailbox-ingress test would have made a mail server a new requirement of the existing check. Folder admission is now an operator check, and all automated fixtures stay in process.
- Maintainability, Important, incorporated. New backend source files must also be listed in the package inventory and the container verification script.
- Data protection, Note, incorporated. The API documentation states that the delivery-status response never returns `to`. The exception for tracked jobs is now part of the documentation change.
- Data protection, Note, incorporated. The lifecycle of the failure stage and the DSN status code is now defined.
- Maintainability, Note, incorporated. A changed profile revision silently ends tracking. A sanitized log notice now names the profile and its current revision.
- Maintainability, Note, incorporated. The locale catalogs were missing from the affected files.

### Review history (2026-12-14, plan-review)

Result at that time: Approved

#### Summary

| Area            | Critical | Important | Note |
| --------------- | -------: | --------: | ---: |
| Architecture    |        0 |         1 |    0 |
| Security        |        0 |         2 |    0 |
| Data protection |        0 |         2 |    0 |
| Error cases     |        0 |         4 |    0 |
| Testability     |        0 |         0 |    0 |
| Scope           |        0 |         0 |    0 |
| Maintainability |        0 |         0 |    0 |

#### Findings

- Architecture, Important, decided. Changing the return path can change outbound authentication. Approval applies to exact SMTP profile revisions, and the operator verifies downstream authentication and delivery for the sender domains used by each approved profile.
- Security, Important, decided. A gateway's verification of externally generated reports had no defined trust contract. Version 1 accepts only reports generated by the controlled relay and verifies that the mailbox excludes external reports.
- Security, Important, incorporated. The parser now reads only the canonical machine-readable part and validates required fields and their cardinality before using address correlation.
- Data protection, Important, incorporated. The approval view now identifies the transfer of raw DSNs, and the deployment checks cover who can access the mailbox and how its retention works.
- Data protection, Important, incorporated. Tracked SMTP error text must be sanitized before persistence, projection or logging when the relay echoes the envelope ID.
- Error cases, Important, decided. A lost SMTP acknowledgement no longer hides a verified DSN. It is shown separately with no invented acceptance timestamp, including after restart of a worker that had already reaped the job.
- Error cases, Important, incorporated. The IMAP checkpoint includes the server endpoint. Confirmed expunges and oversized messages allow progress, and interrupted fetches remain eligible for replay.
- Error cases, Important, incorporated. The intake shutdown contract prevents late callbacks from reopening or writing to the database.
- Error cases, Important, incorporated. A rejection of the new envelope sender is distinguished from a recipient rejection even if both use the same SMTP reply code.

### Review history (2026-12-14, plan-review)

Result at that time: Approved

#### Summary

| Area            | Critical | Important | Note |
| --------------- | -------: | --------: | ---: |
| Architecture    |        0 |         1 |    0 |
| Security        |        0 |         1 |    0 |
| Data protection |        0 |         0 |    0 |
| Error cases     |        0 |         1 |    0 |
| Testability     |        0 |         0 |    0 |
| Scope           |        0 |         0 |    0 |
| Maintainability |        0 |         0 |    0 |

#### Findings

- Architecture, Important, incorporated. The late-success path could accept an old SMTP callback after a newer attempt entered recovery. The tracked path now binds SMTP completion to its durable handoff through recovery and supersession.
- Security, Important, incorporated. IMAP account access controls who reads the mailbox. It does not validate inbound reports. The plan now requires protected admission through a trusted relay or gateway and a negative ingress fixture.
- Error cases, Important, incorporated. Holding the UID cursor on an unresolved handoff could block later reports, and discarding at the first timeout could lose an outcome before late acceptance. The plan now stores a bounded provisional outcome with the cursor, exposes it on that handoff's acceptance and defines when to discard it.

### Review history (2026-12-14, plan-review)

Result at that time: Approved

#### Summary

| Area            | Critical | Important | Note |
| --------------- | -------: | --------: | ---: |
| Architecture    |        0 |         1 |    0 |
| Security        |        0 |         0 |    0 |
| Data protection |        0 |         0 |    0 |
| Error cases     |        0 |         2 |    0 |
| Testability     |        0 |         0 |    0 |
| Scope           |        0 |         0 |    0 |
| Maintainability |        0 |         0 |    0 |

#### Findings

- Architecture, Important, incorporated. The plan did not define what clients should poll after a terminal send result. The contract now uses separate observation fields and documents the polling window.
- Error cases, Important, incorporated. Recovery and mailbox replacement could skip a report or keep retrying an ineligible handoff. The plan now defines ordered UID processing, mailbox identity, transactional cursor writes and recovery bounds.
- Error cases, Important, incorporated. The original SMTP fallback wording conflated missing DSN support and rejection of the new sender. The plan now distinguishes them and verifies the actual envelope and DSN parameters with a relay fixture.

### Review history (2026-12-14, plan)

Result at that time: Approved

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

- No findings.

## Open points

- No open points.

## Build completion

**Date:** 2026-12-14
**Workflow:** `$effective-flow autopilot` → `$effective-flow build` (inline Quality execution, run `ap-20261214T135614Z-825416ed`)

### Requirement

Issue #80: correlate asynchronous DSNs from the controlled relay with the job and recipient, distinguish relay acceptance, temporary delay and final non-delivery, and show the outcome on the Delivery Status API and the dashboard Jobs page.

### Architecture decisions

- Implemented as planned: an opt-in IMAP intake task in the existing worker lifecycle, per-handoff `ENVID` with the bounce address as `MAIL FROM` for approved SMTP profile revisions only, and handoff and DSN facts stored apart from the queue state machine (schema v14).
- Autopilot decision S-DEC: only envelopes with exactly one recipient are tracked. Deviation found during implementation: Nodemailer lets the job's `to` override a caller-supplied `To` header, so only `Cc` and `Bcc` headers exclude a job from tracking.

### Affected files

- Backend, new: `bounce-imap-client.ts`, `bounce-intake.ts`, `bounce-intake-reporting.ts`, `bounce-tracking.ts`, `delivery-report.ts`, `job-retention.ts`, `smtp-handoffs.ts`, plus `smtp-bounces.test.mjs` and `delivery-report.test.mjs`.
- Backend, changed: `service.ts`, `worker.ts`, `db.ts`, `env.ts`, `types.ts`, `dashboard-queries.ts`, `index.ts`, `openapi/registry.ts`, `openapi/responses.ts`, `openapi.json`, `package.json` (new dependencies `imapflow` and `@zone-eu/mailsplit`) and the tests `db`, `env` and `migrations`.
- Frontend: `dashboard.view.tsx`, `dashboard.css.ts`, the `de` and `en` catalogs, `environment-validation.server.ts` and the tests `dashboard`, `api.jobs`, `environment-validation.server` and `client-bundle`.
- Tooling and docs: `scripts/verify-container-image.sh` (backend inventory), `deploy/quadlet/relanto.container.example`, `cspell.json`, `LLMs.txt`, `docs/developer-guide/architecture.md`, `packages/frontend/README.md` and `pnpm-lock.yaml`.

### Implementation details

- Configuration: `SMTP_BOUNCE_ADDRESS`, `SMTP_BOUNCE_IMAP_HOST`, `SMTP_BOUNCE_IMAP_USERNAME` and `SMTP_BOUNCE_IMAP_PASSWORD` are required together. `SMTP_BOUNCE_IMAP_PORT` (993), `SMTP_BOUNCE_IMAP_MAILBOX` (`INBOX`) and `SMTP_BOUNCE_APPROVED_PROFILES` (`id:revision,…`) are optional. The mailbox is polled every 60 s.
- `smtpDelivery` reports `{ recipient, status, relayAcceptedAt?, reportedAt?, statusCode? }`. When the SMTP acknowledgement was lost, it carries no `relayAcceptedAt` and the send status stays unchanged.
- A message that blocks the IMAP cursor is logged once per stall after 5 polls. Cursor rows of earlier `UIDVALIDITY` generations are removed when the cursor advances.

### Test results

- Phase 5 full run `pnpm agent:check` through the T3 runner: exit 1, caused only by `oxfmt --check` on this plan file. Lint reported no errors.
- After the formatting fix and the review corrections, a second full run of `pnpm agent:check` exited 0: lint without errors, format, typecheck and build passed, backend 301 of 301 tests, frontend 299 of 299 tests.
- `openapi:generate` produced no diff.
- Pending outside the tests: the operator check of folder admission on the real relay (checklist in `docs/developer-guide/architecture.md`) and the CI `container` job.

## Review findings

**Date:** 2026-12-14
**Reviewer:** effective-flow-nodejs-reviewer, effective-flow-frontend-reviewer

### Summary

| Status                 | Count |
| ---------------------- | ----: |
| Fixed                  |    10 |
| Open / Not implemented |     0 |

All 10 findings had Note severity: 6 backend and 4 frontend.
