# Relanto dashboard redesign and setup wizard

**Plan status:** Implemented
**Source:** effective-flow plan
**Recommended workflow:** Feature (`effective-flow build`)

## Requirement

Replace Relanto's single-page administration dashboard with the selected B layout. Use C's five-step setup sequence within that layout. Deliver resumable drafts, “Testmail offen”, token “Zuletzt genutzt”, “Versendet · 7 Tage” and job filters. The new routes and persisted setup behavior make this a feature.

## Outcome checkpoint

**Primary source:** Relanto checkout `01d4b27` and the accepted B mockup with C's setup sequence (session-local HTML).
**Original outcome:** Find setup and operations independently, create an application through SMTP configuration and test mail, and resume interrupted work. Preserve system-admin access rules and existing public API behavior.
**Last evaluated attempt:** No implementation attempt. Route, service, job and retention behavior examined during planning.
**No-progress count:** 0
**Cumulative approach:** Shared admin layout, reusable existing actions and services, durable setup progress and retention-independent send totals. Verify with a seeded desktop and mobile walkthrough and focused regressions.
**Continuation decision:** None.

## Architecture decisions

- Use real routes and a shared authenticated admin layout. Keep the root URL as the overview and retain existing login, API failure and dashboard detail resource URLs. Parent layout and each data or mutation entry point apply the existing server-side system-admin guard.
- Keep setup bookkeeping private to the admin UI. Use SQLite for cross-session drafts and a small SMTP test marker tied to the configuration revision. Existing application, SMTP and token records remain authoritative for domain data. Drafts never authorize operations on their own.
- Count seven-day sends independently of job retention. Record only the timestamp and a job identifier in a short-lived internal success ledger, in the same transaction as the first successful send transition. Store no address, subject, token or message content. Seed surviving successful jobs with positive production provenance during migration. Persist the collection start in SQLite and label the total as partial for the first 168 hours.
- Reuse the current system-admin test send and its authenticated email recipient. Show that address read-only in the wizard. “Versendet” means SMTP accepted the message. It confirms the SMTP handoff only. The test runs under the system-admin session without an application token. New admin test jobs are visible and actionable only to signed-in system admins. Historical jobs retain their existing visibility.

## Affected files

| File                                                                                                                                                             | Description                                                                                                             |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `packages/frontend/app/routes.ts`                                                                                                                                | Register the admin layout, list and detail pages, and wizard routes explicitly.                                         |
| `packages/frontend/app/routes/dashboard.tsx`, `dashboard.view.tsx`, `dashboard.action.ts`, `dashboard.css.ts` in the same directory                              | Split loaders and UI by purpose. Reuse scoped form intents, validation, feedback and styles.                            |
| `packages/frontend/app/routes/dashboard.api-failures.tsx`, `dashboard.api-failures.view.tsx`, `dashboard.details.$detailKind.$detailId.ts` in the same directory | Move the audit view into the shell and retain existing filters and detail behavior.                                     |
| `packages/frontend/app/routes/login.tsx`, `login.css.ts` in the same directory                                                                                   | Apply B's compact login design and keep Pocket ID, locale and sign-in feedback.                                         |
| `packages/frontend/app/assets/relanto-tokens.css`, `packages/frontend/app/lib/i18n/`                                                                             | Reuse brand tokens and the existing localization pipeline for German and English.                                       |
| `packages/backend/src/db.ts`, `service.ts`, `types.ts`, `index.ts` in the same directory                                                                         | Add the migration, draft lifecycle, SMTP revision and test outcome tracking, send ledger and bounded dashboard queries. |
| `packages/frontend/app/routes/dashboard.test.tsx`, `packages/backend/src/service-transactions.test.mjs`, `migrations.test.mjs` in the backend directory          | Exercise navigation, regression paths and upgrade behavior alongside focused new wizard and query checks.               |

## Implementation details

### Approach

1. Build B's sidebar and page frame using the Relanto logo, petrol accent, cool neutral background, white cards, sans-serif headings and restrained borders. Group links into overview, setup and operations. Render overview at `/`, owners at `/owners`, applications at `/applications`, application detail at `/applications/:applicationId`, jobs at `/jobs` and API failures at the existing `/api-failures`. Use a compact navigation on small screens. Remove decorative copy and supply meaningful empty and error states.
2. On the overview show actionable incomplete setups, failed jobs and API failures, each linking to the relevant record or filtered list. Show application readiness, seven-day sends and current queue depth. On owners show app associations and admin tokens. On applications show setup state, active token count, latest known successful send, owner and readiness filters, and resume links. Show the current user's unattached drafts on Applications with resume and discard actions, including drafts saved before app creation. Application detail keeps collapsible sections for profile, SMTP, tokens and recent jobs. Preserve existing create, rename, lock, validation, test-send, job and token controls where supported. API failures keep their filtering and full diagnostic details available through the existing detail mechanism.
3. Add a five-step wizard under Applications with a step indicator, back navigation and a “Bisher” summary. Each valid submission saves progress. Reload, leaving and returning resume at the first required incomplete step. Keep step URLs free of form values. Close the wizard to keep progress. Allow explicit discard of wizard bookkeeping while retaining already committed operational records.
   1. **Verantwortliche** selects or creates an existing domain owner. Save the selected ID and make inline creation retry-safe.
   2. **Anwendung** saves the name and owner. Persist the optional external reference as nullable application metadata editable in the app profile. Existing applications start without a reference. Keep the public application request and response schemas unchanged. Create the application once and show its generated ID immediately. Continue with the same application on refresh or retry.
   3. **SMTP** collects host, port, authentication and default sender, with the send rate limit, TLS and timeouts under “Erweitert”. Build and verify the effective candidate in memory with the existing resolved-target and TLS checks. Reuse an existing credential only if the endpoint, TLS mode and authentication identity are unchanged. Require password re-entry when any of those change. Retain the current domain defaults. Keep an existing working configuration on failed verification. Retain safe inputs for retry and re-enter an unsaved password when needed.
   4. **Token** creates a labeled application token with supported scopes and retention settings. Show the secret once and allow copying or acknowledging manual copy. Reload after issuance recognizes the persisted token and offers rotation if the secret was lost. Keep the secret out of draft, URL, storage and logs. Display last successful recorded access-token authentication using existing `lastUsedAt` and an empty state for missing data.
   5. **Testmail** shows the signed-in user's email and runs the existing direct SMTP test path. Show sending, accepted, failed or uncertain outcomes and link to the corresponding job when available. Skip closes the wizard with “Testmail offen”. Later manual testing from application detail can clear that status. Reopen after an effective SMTP configuration change from the wizard, detail view or public API. A config change during an in-flight test invalidates that attempt for readiness purposes. Never resend automatically on resume.
4. Calculate status from domain records and verification for the current config revision. Prioritize missing SMTP, incomplete verification for wizard setups, missing non-revoked application token with `send`, then “Testmail offen” or ready. List pre-existing apps with SMTP and token as “Testmail offen” when a current successful test cannot be established. Make the test marker informational for shipping applications. Find incomplete legacy applications from the list and initialize wizard progress from their records. Prevent parallel tabs from advancing from stale draft versions.
5. Keep the Jobs status and application filters in the URL. Query filters before pagination, order with a stable tie breaker, reset the cursor on filter changes, and keep filters under refresh and back navigation. Map Waiting to `queued` and `retry_scheduled`, Failed to `failed`, and Sent to `sent`. Keep processing, paused, cancelled and delivery-uncertain visibly distinct and reachable under All. Use compact projections without attachment payloads or message bodies. Preserve existing action eligibility, expandable errors, and links between jobs and applications.
6. Aggregate sent transitions over a rolling 168-hour UTC window using the recorded success time. Include successful production sends using an internal job purpose set at creation for both direct and queued delivery. For the historical backfill, require a retained `sent` job with a `sent_at` in the window, application-token provenance (`token_kind` and a populated `token_id`), and no test marker in surviving metadata. Exclude unclassified jobs. A ledger entry survives deletion of its source job and its events. Expire ledger entries once outside the window. Count queued, retry-scheduled and processing jobs as queue depth. Use separate bounded status queries for overview issue links. Show failed terminal jobs from available records with that scope explicit if presented beside the send total.

### State management

- Use one resumable wizard per application and scoped pre-application drafts tied to the authenticated OIDC subject. After an application exists, each authorized system admin can resume work from its application entry. Scope pre-application draft attachment and reads server-side. Expire abandoned unattached drafts after 30 days. Preserve committed resources and test markers according to their respective lifecycles.
- Use DB transactions and expected draft revisions for create-and-link operations. For SMTP verification, validate the candidate outside the write transaction and compare both the draft and SMTP revisions and recheck the lock before persisting. Advance the SMTP revision in the shared write path, including API writes. Use a unique request identifier scoped to the application and configuration revision. Persist the test attempt and link its job in one transaction before SMTP handoff. Require same-origin POSTs for setup mutations and no-store responses when returning secrets. On duplicate submission return the stored attempt and its outcome. Exclude these interactive tests from worker pickup, automatic rescheduling and startup requeue. On restart, mark interrupted attempts before SMTP handoff as interrupted and handoffs without a confirmed result as uncertain. Transit to another target only before handoff. Allow a new attempt only by an explicit system-admin action, with an uncertainty message when a previous attempt may have arrived.
- At claim, read and verify the current config revision and take one in-memory snapshot for sender and transport. Supersede an attempt whose requested revision is already stale. Persist the SMTP acceptance and the test marker together. Write the marker only if the revision actually used is still current. Wizard and application detail use the same path.
- Filter new admin test jobs before query limits in token-facing lists, and enforce the same restriction for token-facing detail, single and batch delivery status, and job mutations. Cover both owner and application bearer tokens. Keep the recipient out of draft data. When the session lacks a usable email, disable sending, explain the missing address and keep Skip available.
- Send totals count confirmed transitions once per job. A rejected or ambiguous attempt does not increase the total. Count a later confirmed successful retry once. Keep the app's test marker independent of job cleanup and mark a purged job link unavailable.

### Accessibility

- Use landmark navigation, links with current-page state, labeled controls and visible focus. Use a semantic step list and expose the current step. Announce test results and move focus to validation errors or the new step heading. Communicate status in text as well as color, and preserve keyboard access to disclosures and tables at narrow widths.
- Display dashboard dates and times in Europe/Berlin through the existing locale formatting path. Keep timestamps in UTC for comparisons and persistence.

## Acceptance criteria

- [ ] A signed-in system admin can reach every B screen through the sidebar or a direct URL. Desktop and mobile walkthroughs confirm layout, labels, focus, active navigation, and access to the existing operations. Unauthenticated direct loaders and actions cannot read or change admin data.
- [ ] Creating a new application through all five steps produces one intended owner, app, SMTP configuration and initial token, even with reload, duplicate submission or concurrent wizard tabs. Drafts survive a fresh session and can be discarded. A failed check, a concurrent API edit or lock during validation, and an endpoint or identity change with an omitted password cannot advance or overwrite a working configuration. A fresh session can discover an unattached draft. An unrelated admin and bearer tokens cannot access that draft. Stale discard and resubmit requests cannot mutate a newer draft. Token plaintext is available only in the first issuance response.
- [ ] Skipping a test, a failed or uncertain test, and SMTP edits show “Testmail offen” where applicable. SMTP acceptance clears it for the same revision. Opening a wizard or returning after an interrupted request sends no extra message. Test fixtures cover a worker claim race, restarts on both sides of handoff, a lost success response, changes before claim and late success after an edit. Owner and application tokens cannot list, read or mutate new test jobs through single or batch endpoints.
- [ ] Token rows show the existing last-use timestamp and handle missing values. Combined job filters are shareable, return matching rows beyond the old 20-job dashboard slice, retain their selection on reload and preserve recovery actions for nonterminal and uncertain jobs.
- [ ] A fixture with successes across the 168-hour boundary, duplicate attempts, test jobs and retention purges yields the expected seven-day total and initial partial-coverage label. Migration fixtures cover direct and queued production jobs, test jobs and unclassified history. The label clears at 168 hours and survives restart until then. Queue depth and overview deep links match the same fixture.
- [ ] An upgraded database with existing apps and jobs loads successfully. DE and EN copy, Pocket ID login, existing public APIs and the repository's `pnpm agent:check` pass.

## Validation plan

- Extend route and action tests for registration, direct access, authorization, URLs, filters, pagination, expired drafts, successful resume and stale submissions. Use backend fixtures for migration and transaction tests covering candidate SMTP validation, test idempotency, revision changes, last-use and send ledger expiry.
- Use mocked SMTP for deterministic success, failure and uncertain handoff. Cover an account without a usable email by showing a skip path and a clear test-send error. Inspect desktop and narrow layouts, including keyboard-only setup and errors.
- Run the full repository gate through `t3-project` according to the project runtime instructions. Use the existing API scope and OpenAPI tests to confirm public compatibility.

## Assumptions and open points

- The final B-with-wizard mockup supplies visual structure and examples. Mock values, counts and labels backed by sample data are replaced with real data or meaningful empty states.
- Verified baseline: the dashboard root slices jobs to 20, the service already supports application and status filtering, token last-use already exists, SMTP verification opens and checks a connection, and dashboard test mail already creates and directly processes a job for the signed-in email. Retention can physically delete jobs, so live rows alone cannot supply an exact seven-day count.
- Chosen defaults are a 30-day lifetime for unattached drafts, a 168-hour rolling window for production sends, the existing authenticated recipient for test mail, system-admin-only access to new test jobs and an optional external reference available in the admin UI.

## Plan review

**Result:** Approved

### Summary

| Area            | Critical | Important | Note |
| --------------- | -------: | --------: | ---: |
| Architecture    |        0 |         0 |    0 |
| Security        |        0 |         0 |    0 |
| Data protection |        0 |         0 |    0 |
| Error cases     |        0 |         0 |    0 |
| Testability     |        0 |         0 |    0 |
| Scope           |        0 |         0 |    0 |
| Maintainability |        0 |         0 |    0 |

### Findings

- Resolved the review's SMTP issues by scoping credential reuse, checking concurrent edits and lock state, and binding test acceptance to the SMTP revision used for the send.
- Specified test attempt recovery, restricted new test jobs to system admins, and added draft discovery and authorization coverage.
- Aligned wizard fields with storage ownership and specified historical KPI provenance and coverage tests. Recorded the accepted mockup path and reviewed revision.
- The summary counts remaining findings after these changes. The independent review covered source and plan content. The accepted mockup remains a session-local reference.

## Open points

- No open points.

## Test results

- `pnpm agent:check` passed through the project runner. The backend ran 228 tests and the frontend ran 251 tests.
- A manual desktop and mobile browser walkthrough remains open for the draft pull request. SMTP regression tests used a mocked transport.
