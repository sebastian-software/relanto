# Check DNS records for sender domains

**Plan status:** Implemented
**Source:** $effective-flow plan
**Recommended workflow:** Feature (`$effective-flow build`)
**Base branch:** origin/main
**Issue:** #81

## Approval view

- Give system administrators an on-demand SPF, DMARC and DKIM DNS check in the SMTP section of a sending profile.
- Inspect the domain of the saved default From address and use the SMTP provider's selector saved for that profile. Let administrators add, replace or clear the optional selector.
- Return the checked domain, completion time and an independent outcome for each record, including retryable DNS failures and a distinct state for an unset selector.
- Send the derived TXT query names to the deployment’s configured recursive DNS resolver. Keep diagnostic results in the current dashboard interaction.
- Limit the verdict to the published records at the named query locations. Live SMTP verification, message authentication, inherited DMARC policy, delivery readiness and public API changes are outside scope.
- A relay hostname does not identify its outbound sending IP, envelope domain or DKIM signing behavior. Keep the scope of the result visible beside the check.

## Requirement

[Relanto issue #81](https://github.com/sebastian-software/relanto/issues/81) is open and had no comments when read. Operators need to inspect DNS records for a sender domain in the dashboard alongside its SMTP configuration. The issue requires a provider-selected DKIM lookup, a result per check that distinguishes missing or invalid records from temporary DNS failures, and the domain and time of the check. This adds a dashboard capability, so the Feature workflow applies.

## Outcome checkpoint

**Primary source:** sebastian-software/relanto#81
**Original outcome:** Show SPF, DMARC and provider-selector DKIM results for a sender domain, with separate record and DNS failure states, domain and check time.
**Last evaluated attempt:** None.
**No-progress count:** 0
**Cumulative approach:** Planning only. Proof remains for selector persistence, resolver behavior and dashboard rendering.
**Continuation decision:** None.

## Architecture decisions

- Verified against fetched `origin/main` at `82f2c74c9122b1b8c22b45408ed051b8ab5951ea` on 2026-12-14. The sending-profile loader in `dashboard.application.tsx` already reads a saved SMTP config. `types.ts` defines `defaultFromAddress` and the submission host, with no DKIM selector. `validateSmtpConfig` in `service.ts` opens an SMTP connection and validates credentials, so DNS diagnostics belong in a separate read-only operation.
- Keep the selector with its SMTP configuration. A nullable dashboard-only column fits the existing database and profile ownership model. Use a separate authenticated update scoped to the current config, including its lock state. Public SMTP schemas, setup readiness and send behavior stay outside the diagnostic contract.
- Run the check on the server with Node's TXT resolver and the deployment's configured recursive DNS. Derive query names from the stored profile and validate them before querying. Use a request-local resolver with a shared five-second deadline and cancel outstanding queries at expiry. Keep completed results when another query fails.
- Keep the result in the current dashboard interaction. Store neither results nor raw DNS answers. The DNS check has no bearing on whether a sending profile is ready.

## Affected files

| File                                                                                                                                                                                                                            | Planned change                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/backend/src/db.ts`, `packages/backend/src/migrations.test.mjs`                                                                                                                                                        | Add an idempotent nullable selector column using the existing dashboard schema migration pattern and cover fresh and upgraded databases.                                                                                     |
| `packages/backend/src/dashboard-sender-dns.ts` (new), `packages/backend/src/service.ts`, `packages/backend/src/index.ts`, `packages/backend/package.json`                                                                       | Read and update the dashboard-only setting, implement record diagnostics and expose the narrow server interface. Export the existing audit helper from `service.ts` and add the new module to the package `files` allowlist. |
| `packages/frontend/app/routes/dashboard.application.tsx`, `packages/frontend/app/routes/dashboard.application-group.tsx`, `packages/frontend/app/routes/dashboard.action.ts`, `packages/frontend/app/routes/dashboard.view.tsx` | Load the selector in the existing SMTP section, handle diagnostic POST intents only on the sending-profile route, retain the shared action for existing intents and mount the panel.                                         |
| `packages/frontend/app/routes/dashboard.sender-dns.tsx` (new component), `packages/frontend/app/locales/{de,en}.po`                                                                                                             | Provide localized selector controls, check action, pending state and results. The component uses the existing route and action.                                                                                              |
| `packages/backend/src/dashboard-sender-dns.test.mjs` (new), `packages/frontend/app/routes/dashboard.routes.test.tsx` and a co-located panel test                                                                                | Cover persisted configuration, lookup classification, route authorization and UI behavior.                                                                                                                                   |

## Implementation details

### Approach

1. Add nullable `dkim_selector` to `smtp_configs` in the dashboard schema migration. Read it by the same application and configuration identity used by the profile loader. Add a dedicated selector update in the backend that changes only this setting and checks the current profile, config ID and lock atomically. Trim and normalize a supplied selector, accept an explicit blank to clear it and reject malformed nonblank values. Existing SMTP and wizard updates preserve it. Missing and replaced configurations cannot accept an update addressed to a stale config ID. Pass the system-admin actor ID and write an `smtp_config.dkim_selector_updated` audit entry in the same transaction as the update. Rejected updates write none.
2. Replace the sending-profile route's direct re-export of the shared dashboard action with a route-specific entry point. Keep existing intents on the shared action and handle the two diagnostic intents only here, after the POST and system-admin checks. Retain the application's same-origin action rules. Read the application ID from the route parameters and compare the submitted config ID with that application's saved config before any DNS or write. Client form fields carry neither the domain nor SMTP credentials. Load an immutable snapshot of the config identity, address and selector before starting DNS. Keep selector editing disabled for locked configs while allowing read-only diagnostics. Return an explicit setup state when the profile has no SMTP config. The SMTP section is also rendered for single-profile applications by `dashboard.application-group.tsx`. Both loaders supply the same server-computed diagnostic settings: config ID, normalized domain or configuration error, selector and lock state. The panel submits through a fetcher whose action is always the sending-profile route `/applications/:applicationId`, so one handler serves both pages and the group route's own action still rejects the diagnostic intents. The route-specific action reads the intent from a cloned request before delegating, because the shared action consumes the request body itself.
3. Derive the sender domain from the persisted `defaultFromAddress`. Normalize to lowercase ASCII DNS labels, using IDNA conversion for internationalized domains, and check DNS name lengths after composing each full name. Reject unusable legacy values, IP literals and invalid selectors without querying the affected name. Use absolute names so that a resolver search suffix cannot change the queried domain. Allow a selector with multiple valid DNS labels. Query the names below independently and join TXT character strings within each single record before classification. Keep distinct TXT records separate.
4. Return the application ID and config ID from the snapshot, checked ASCII domain, checked selector where present, one server-generated UTC ISO completion timestamp and a typed outcome per check. Render a response only while its application, config, domain and selector still match the active loader data. This also discards late responses after navigation or a settings change. Put selector save and check controls outside the existing SMTP form, show the saved values each check uses and disable repeat submission while pending. Rechecking starts a new lookup.
5. Regenerate the locale catalogs with the existing extraction workflow and fill both translations. Reuse the dashboard action and form conventions. Display one visible text status per record and announce completion through an accessible status region. Format the completion timestamp in the dashboard's existing Europe/Berlin timezone and show the offset or timezone label.

### Record checks

| Record | Name                                    | Local validation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------ | --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SPF    | Sender domain                           | Select TXT records with the SPF version marker. No candidate is missing. Multiple candidates, unknown mechanisms or malformed versioned records are invalid. Validate standard mechanisms, macro syntax and the known modifiers. Ignore unrecognized modifiers as RFC 7208 requires. Leave recursive evaluation and IP authorization outside this check. [RFC 7208](https://www.rfc-editor.org/rfc/rfc7208.html#section-6)                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| DMARC  | `_dmarc.<sender-domain>`                | Check the exact-domain TXT record. Validate the leading version and recognized policy tags. Treat multiple candidates as invalid publication at this name. Apply RFC 9989's fallback to an effective `p=none` when the policy is missing or invalid and a syntactically valid reporting URI qualifies, and surface that fallback in the result. Ignore unrelated TXT records and explain that a parent policy can still apply when the exact-domain record is absent. [RFC 9989](https://www.rfc-editor.org/rfc/rfc9989.html#section-4.10.1)                                                                                                                                                                                                                                                                                                                                  |
| DKIM   | `<selector>._domainkey.<sender-domain>` | Check the key record for the saved provider selector, including provider CNAME delegation through normal DNS resolution. A TXT record is a DKIM candidate when it starts with a `v=DKIM1` tag, or has no version tag and contains a `p=` tag. Ignore other TXT records. No candidate is missing, more than one candidate is invalid, and a candidate without `p=` is invalid. Allow the optional version to be omitted and the key type to default to RSA. Validate the decoded key, including the 1024-bit RSA minimum and 32-byte Ed25519 public key length. Treat malformed or revoked keys as invalid. Show “Selector not configured” and skip the lookup when unset. [RFC 6376](https://www.rfc-editor.org/rfc/rfc6376.html#section-3.6.1), [RFC 8301](https://www.rfc-editor.org/rfc/rfc8301.html#section-3.2), [RFC 8463](https://www.rfc-editor.org/rfc/rfc8463.html) |

Treat a successful response with no relevant records, NXDOMAIN or NODATA as missing. Treat timeouts, SERVFAIL, refusal and resolver unavailability as DNS errors with retry guidance. Handle an unusable stored sender address as a configuration error before any query. Keep malformed records distinct from malformed DNS replies. Display bounded reason codes translated by the frontend and omit raw TXT and resolver errors. Use the deployment resolver only. Each check starts at most one logical TXT lookup per applicable record type. Keep a request-local resolver adapter with a fake for classification fixtures. [Node.js DNS API](https://nodejs.org/api/dns.html#resolverresolvetxthostname-callback)

## Acceptance criteria

- [ ] **AC1.** On a saved sending profile, the dashboard checks SPF and exact-domain DMARC for the normalized domain of the default From address. DKIM uses the saved provider selector at the correct DNS name, including a delegated TXT answer. An unset selector skips only DKIM. A saved selector survives reload and unrelated SMTP updates, and clearing it restores the unset state. The panel works from the sending-profile page and from the SMTP section of a single-profile application page. Verify in the resolver, storage and route tests.
- [ ] **AC2.** On mixed resolver outcomes, the dashboard presents an individual result for SPF, DMARC and DKIM. The tests distinguish matching valid records, absent records, malformed records and retryable DNS errors, and prove that one timeout preserves successful results. The panel test verifies each corresponding text state, including the unset selector.
- [ ] **AC3.** Each completed check displays the checked domain and the localized server completion time together with its results. The panel test covers repeat checks and stale results after profile or saved input changes. The route tests prove anonymous requests, non-profile dashboard routes and mismatched configurations cannot trigger lookups or writes. They also verify that locked configs permit the check while rejecting selector edits.
- [ ] **AC4.** A database upgraded from before the selector field still loads existing configs with the selector unset and passes the existing SMTP, send, wizard and OpenAPI tests. `pnpm agent:check` exits successfully.

## Validation plan

- Run `pnpm --filter @relanto/backend test src/dashboard-sender-dns.test.mjs src/migrations.test.mjs` for fresh and existing databases, selector isolation, save and clear, locked or missing configs, IDNA and name rejection, TXT segmentation, duplicate candidates, revocation, provider aliases, DNS absence, timeout and mixed results. Use fixtures and a controlled clock for classification. Cover SPF extension modifiers, DMARC policy fallback and short or malformed DKIM keys. Verify CNAME handling with a loopback DNS fixture that returns a CNAME and terminal TXT through the real Node resolver adapter. Cover the DKIM candidate rule with an unrelated wildcard TXT answer, and the audit entry for accepted and rejected selector updates. Keep CI independent of public DNS.
- Run `pnpm --filter @relanto/frontend test app/routes/dashboard.routes.test.tsx app/routes/dashboard.sender-dns.test.tsx` for authorized POST behavior, configuration identity, results and timestamp, pending and retry handling, and stale-result removal. Include a late response following a config replacement and verify the Europe/Berlin display on a summer and winter date. Render the SMTP section through both routes and submit a check and a selector save from each. Exercise keyboard access and status announcements in the SMTP section at narrow layout widths.
- Run `pnpm agent:check` through the configured `t3-project` environment for final lint, format, type, build and test validation.

## Assumptions and open points

- The saved default From domain is the sender domain in this first diagnostic. Per-message overrides remain outside this check.
- Use the saved selector for DKIM records under that sender domain. A provider signing with another domain needs a separate design based on real provider settings or message headers.
- A positive record result means the published record passes the stated checks. Comparing effective SPF authorization, signing identity or message alignment would require facts about the outbound SMTP provider or a sample message.
- On implementation, recheck the profile action, schema migration and route tests if the base has changed. Revisit the plan if the settings model or dashboard authorization has changed.

## Plan review

**Result:** Approved

### Summary

| Area            | Critical | Important | Note |
| --------------- | -------: | --------: | ---: |
| Architecture    |        0 |         1 |    0 |
| Security        |        0 |         0 |    1 |
| Data protection |        0 |         0 |    0 |
| Error cases     |        0 |         0 |    1 |
| Testability     |        0 |         0 |    0 |
| Scope           |        0 |         0 |    0 |
| Maintainability |        0 |         0 |    1 |

### Findings

- **Important, Architecture.** The application page of a single-profile application renders the same SMTP section, and the plan covered only the sending-profile route. Both loaders now supply the diagnostic settings, and the panel always submits to the sending-profile route.
- **Note, Security.** The selector update was the only SMTP setting change without an audit entry. Added an entry in the update transaction.
- **Note, Error cases.** The DKIM check did not define which TXT records count. Added a candidate rule with the outcomes for none, several and incomplete records.
- **Note, Maintainability.** The backend package lists its source files individually. Added the new module to that allowlist.

### Review history (2026-12-14, plan-review)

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

- No new findings. Rechecked the issue criteria, diagnostic scope, route and data boundaries, error classification, test evidence and the agreement between the approval view and the body.

### Review history (2026-12-14, plan-review)

Result at that time: Approved

#### Summary

| Area            | Critical | Important | Note |
| --------------- | -------: | --------: | ---: |
| Architecture    |        0 |         1 |    0 |
| Security        |        0 |         0 |    0 |
| Data protection |        0 |         0 |    1 |
| Error cases     |        0 |         1 |    0 |
| Testability     |        0 |         1 |    0 |
| Scope           |        0 |         0 |    0 |
| Maintainability |        0 |         0 |    0 |

#### Findings

- **Important, Architecture.** Multiple dashboard routes export the same action. Scoped both diagnostic intents to the sending-profile route and required a route-level rejection test.
- **Important, Error cases.** Generic record validity language missed SPF extension modifiers, the DMARC policy fallback and the DKIM minimum key length. Added explicit classification rules and discriminating fixtures.
- **Important, Testability.** A fake TXT answer could not prove CNAME support, and a response based on an earlier config could still reach the panel. Required real resolver coverage against a local fixture and checked result identity, including config replacement.
- **Note, Data protection.** The approval view omitted the DNS transfer. It now names the query data and the recipient.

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

- No outstanding findings. Checked the system-admin boundary, selector migration and lock handling, independent DNS failure states, result freshness and issue-to-test coverage.

## Open points

- No open points.

## Build completion

**Date:** 2026-12-14
**Workflow:** `$effective-flow build` via `$effective-flow autopilot` (run `ap-20261214T140222Z-3484b4ec`)

### Requirement

Implemented issue #81 as planned. The dashboard checks SPF, exact-domain DMARC and selector-based DKIM records for the sender domain of a sending profile. It shows the checked domain, the server completion time and one result per record, and keeps missing, invalid and retryable DNS failure states separate.

### Architecture decisions

- Followed the plan's decisions unchanged: a nullable dashboard-only `smtp_configs.dkim_selector` column, a separate audited selector update scoped to the current config and lock, server-side TXT lookups with a request-local resolver and a shared five-second deadline, and no stored results.
- The frontend type-checks backend sources at ES2022, so the backend DNS modules use `u`-flag regular expressions and `new Promise` instead of the ES2024 `v` flag and `Promise.withResolvers`. The frontend target stays unchanged.
- Bad `sp`/`np` values never trigger the RFC 9989 `p=none` fallback. They are reported as `subdomainPolicyInvalid`, and the domain's own policy stays as published.
- Both diagnostic forms post to the SMTP section of the sending-profile route, so a submit before hydration still lands on the panel through the route's action data.

### Affected files

- Backend: `packages/backend/src/dashboard-sender-dns.ts` with `-names`, `-txt`, `-spf`, `-dmarc` and `-dkim` modules, `db.ts` (migration), `index.ts` (exports), `service.ts` (exported `logAudit`), `package.json` (`files` allowlist).
- Frontend: `packages/frontend/app/routes/dashboard.sender-dns*.ts(x)` (panel, action, responses, status, messages, styles), `dashboard.action.ts`, `dashboard.application.tsx`, `dashboard.application-group.tsx`, `dashboard.view.tsx`, `locales/{de,en}.po`.
- Tests: `packages/backend/src/dashboard-sender-dns.test.mjs`, `migrations.test.mjs`, `packages/frontend/app/routes/dashboard.sender-dns.test.tsx`, `dashboard.sender-dns.status.test.ts`, `dashboard.routes.test.tsx`.
- Documentation: `docs/developer-guide/architecture.md`, `README.md.src` and the generated `README.md`.

### Implementation details

- Additional checks beyond the plan, from review: a selector containing a `_domainkey` label is rejected (`selector_contains_domainkey`), and an SPF record with more than ten DNS-querying terms is invalid (`too_many_lookups`, RFC 7208 §4.6.4). `redirect` is not counted when the record has an `all` mechanism.
- DNS settings load only for the SMTP section. The selector field error and the status line apply only to the configuration they were raised for.
- The `README.md` delta was copied from `README.md.src` by hand because `mdtheme` is not available in the runner. The two deltas are identical, and CI's `readme:check` verifies them.

### Test results

- Full `pnpm agent:check` (Phase 5) exited 0: 362 backend and 379 frontend tests, plus lint, format, typecheck and build.
- Later review corrections were verified with targeted checks: repository-wide lint, format check, typecheck and build exited 0, as did 142 backend tests (`dashboard-sender-dns.test.mjs`, `migrations.test.mjs`) and 163 frontend tests (`dashboard.routes`, `dashboard.sender-dns`, `dashboard.sender-dns.status`, `dashboard`).
- Evidence gaps: the narrow layout, a real no-JavaScript browser submit, real Enter-key handling and screen-reader announcements were not verified in a browser. jsdom covers only the accessible structure and `requestSubmit()`.

### Review result

Backend and frontend reviews ran, followed by a scoped re-check plus a full pass on the contract paths. All findings were fixed, and no external review report was needed.

## Review findings

**Date:** 2026-12-14
**Reviewer:** effective-flow-nodejs-reviewer, effective-flow-frontend-reviewer

### Summary

| Status                 | Count |
| ---------------------- | ----: |
| Fixed                  |    17 |
| Open / Not implemented |     0 |
