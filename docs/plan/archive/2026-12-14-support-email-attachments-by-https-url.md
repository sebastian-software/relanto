# Support email attachments by HTTPS URL

**Plan status:** Implemented
**Source:** $effective-flow plan
**Recommended workflow:** Feature (`$effective-flow build`)
**Issue:** #78

## Approval view

- **Intent** — Let sending applications attach files from public HTTPS storage. Covers AC1–AC4 from issue #78.
- **Decisions** — Resolve URL attachments before accepting a new job in either delivery mode. Each download sends an HTTPS GET to the storage host and follows only validated redirects, so those hosts can observe the request and its URL. Reuse the current attachment size limits and stored format. Allow public HTTPS on port 443, with a shared 10-second deadline per submission, up to three validated redirects per attachment, and four concurrent URL submissions per server process, of which one application may hold at most two. An idempotent replay of an existing job skips downloads.
- **Scope** — The send API, its backend processing, container packaging, tests, generated API specification, and integration documentation. Dashboard changes, private storage integrations, and worker-side fetching are out of scope.
- **Authorization** — A request authenticated at entry may finish accepting mail if the token is revoked or deleted during the download. Later requests using that token are rejected.
- **Risks** — Outbound requests need destination enforcement at connection time. Downloads add latency to job acceptance and can return new API errors for saturation or retrieval failure. Presigned URLs can contain secrets, so the fetch path must prevent their inclusion in errors, logs, and job data.

## Requirement

Applications should be able to attach files from existing storage by supplying an HTTPS URL in the request. Each attachment accepts one source. The send API must preserve existing Base64 behavior, bound and validate remote retrieval, report a failed fetch with actionable detail, and document the new contract. This is a Feature because it adds a supported API input and new observable behavior. [GitHub issue #78](https://github.com/sebastian-software/relanto/issues/78)

## Outcome checkpoint

**Primary source:** Open GitHub issue sebastian-software/relanto#78.
**Original outcome:** URL and Base64 attachments, bounded public-only retrieval including redirects, all attachments present before delivery, and OpenAPI coverage.
**Last evaluated attempt:** None. Code context verified on `origin/main` at `82f2c74c9122b1b8c22b45408ed051b8ab5951ea` on 2026-12-14.
**No-progress count:** 0.
**Cumulative approach:** The verified path is `api.send.ts` → `enqueueMail` → SQLite → `processJob`. Acceptance evidence will come from focused route, backend, and OpenAPI tests.
**Continuation decision:** Use the existing send and job paths for this feature.

## Architecture decisions

- Keep a request-only attachment schema and normalize URL inputs to the existing `MailAttachment` representation. `storedAttachmentsSchema`, the worker, and the redacted status schema already depend on that representation. They can continue to consume it without a database migration.
- Resolve all URL attachments before inserting a new job. Queued and direct sends therefore use the same validated snapshot, and SMTP retries reuse the stored bytes even after a presigned URL expires.
- Enforce outbound HTTPS policy in one backend resolver. Validate the destination before each connection, connect using a validated address while preserving hostname-based TLS verification, and handle redirects explicitly. The existing `assertSafeResolvedAddress` SMTP guard is not reused, because it misses translation prefixes and cannot parse hexadecimal mapped addresses. It stays unchanged. [OWASP SSRF Prevention Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html)

## Affected files

| File                                                                                                                                                | Planned change                                                                                                                                             |
| --------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/backend/src/types.ts`, `packages/backend/src/index.ts`                                                                                    | Define and export the public request schema and URL-capable submission entry point. Keep the resolved attachment and stored-job schemas intact.            |
| `packages/backend/src/service.ts`                                                                                                                   | Integrate attachment resolution before job creation and reuse application-scoped idempotency lookup and insertion with the synchronous Base64 entry point. |
| `packages/backend/src/attachment-download.ts` (new)                                                                                                 | Implement the server-side destination policy, bounded HTTPS streaming, and sanitized download errors.                                                      |
| `packages/frontend/app/routes/api.send.ts`                                                                                                          | Await submission after authentication, rate limiting, and request-body validation. Map URL-specific failures to the existing JSON error envelope.          |
| `packages/backend/src/openapi/registry.ts`, `packages/backend/openapi.json`                                                                         | Register the request-only source alternatives and document limits and failures. Regenerate the specification from its source.                              |
| `packages/backend/src/send-mail-limits.test.mjs`, `packages/backend/src/service.test.mjs`, `packages/backend/src/attachment-download.test.ts` (new) | Verify size, persistence, idempotency, and outbound policy with controlled resolver and transport fixtures.                                                |
| `packages/frontend/app/routes/api._shared.ts`                                                                                                       | Expose the async submission entry point on `mailerApi`.                                                                                                    |
| `packages/backend/package.json`, `scripts/verify-container-image.sh`                                                                                | Add `src/attachment-download.ts` to the package `files` list and to the expected backend inventory.                                                        |
| `LLMs.txt`, `docs/developer-guide/architecture.md`                                                                                                  | Document the URL source, exclusivity, limits, error semantics, in-flight revocation, idempotent replay behavior, and the download step in the send flow.   |
| `packages/frontend/app/routes/api.send.rate-limit.test.ts`, `packages/frontend/app/routes/api.send.attachments.test.ts` (new)                       | Adapt the existing mock. Cover the real route, backend, temporary SQLite database, and token authentication with only DNS and transport replaced.          |
| `packages/frontend/app/routes/api.send.test.ts`, `packages/backend/src/openapi/openapi.test.ts`                                                     | Verify public API behavior and synchronization of the generated specification.                                                                             |

## Implementation details

### Approach

1. Add `url` as a request-only alternative to `contentBase64`. Each object requires exactly one source and retains the current `filename`, `contentType`, `contentDisposition`, and `cid` rules. Allow a mix of source types in one array. Validate the full submission and count decoded Base64 bytes before starting any download. For mixed requests apply the existing Base64 limits and use a nonnegative byte contribution from each Base64 entry when reserving the combined budget. Keep Base64-only validation unchanged. Preserve the existing request-body limit and the validation and status mapping for entries with a Base64 source. Distinguish invalid source selection and malformed URLs (HTTP 400) from size and count failures (HTTP 413) in the send route. The current attachment-path check alone cannot make that distinction.
   Select the branch by the presence of `contentBase64` and `url` before field validation, and report both or neither as one issue at `attachments.<index>`. A Base64-only entry is parsed by the unchanged `attachmentSchema`, so its issue paths and messages stay identical. Unknown keys stay ignored, so do not use a strict object. The documented request schema expresses exclusivity structurally as two alternatives that each forbid the other source, because `z.toJSONSchema` drops refinements.
   Status follows the first issue as today: 400 for both or neither source, a malformed URL, or any other field error on a URL entry, and 413 for count and byte limits and for every issue on an entry whose only source is `contentBase64`. Source-selection issues take precedence over other issues of the same entry. An entry without a source therefore changes from 413 to 400. The backend marks these issues with a stable discriminator, and the route does not match on message text.
2. Keep `enqueueMail` synchronous for existing callers. Add an async API submission entry point that enforces the application-token restriction and checks configuration and idempotency before calling the resolver. Use the authorization granted at request entry for the lifetime of that request. Capture the token identity and its retention settings before downloading so enqueue does not depend on the token record still existing. A revocation or deletion during the download does not stop that request from creating a job if all other acceptance conditions still hold. Later requests still go through normal live authentication. A valid replay for an existing non-deleted job returns that job without fetching or acquiring a download slot. Recheck idempotency after the asynchronous phase and use the existing unique index to arbitrate a concurrent insert. If the submission fails, whether through a download error or that conflict, recheck idempotency again and return the winning job if one exists. Keep network I/O outside SQLite transactions. Use the existing job creation path once every attachment has resolved. Preserve the route's existing direct-delivery and job-claim behavior on replay. The route calls `processJob` for direct delivery only after successful submission.
3. Use a server-owned HTTPS client with certificate verification and normal hostname/SNI handling. Permit public destinations on HTTPS port 443 and reject URL userinfo. Apply the public-address check to IP literals and to every IPv4 and IPv6 answer, including at redirects. Normalize mapped addresses before checking the underlying address. Use the IANA special-purpose registries as the classification reference. Fail closed for address forms or translation prefixes whose effective destination cannot be classified as public. Classify parsed address bytes in `attachment-download.ts` and allow only global unicast IPv6 outside the special-purpose ranges. Bind each connection to an approved address so a second lookup or proxy cannot bypass the check. Reject the hop if any answer is prohibited. Otherwise try the approved addresses in order until one connects, within the shared deadline. Fall back only on connection failures before the request is sent, never through a new DNS lookup, and return 502 when all approved addresses fail. Apply the same rules to each absolute or relative redirect after resolving it against the current URL. Allow at most three redirects per attachment and send a plain GET with fixed headers and no caller credentials. [IPv4 registry](https://www.iana.org/assignments/iana-ipv4-special-registry) · [IPv6 registry](https://www.iana.org/assignments/iana-ipv6-special-registry)
4. Fetch attachments sequentially with one 10-second deadline across DNS, connection, redirects, headers, and body reads for the entire submission. Count bytes as they arrive, abort excess reads, and close the request and response on failure or cancellation. Return 504 at the deadline. If a DNS lookup cannot be cancelled, its slot is released only when the lookup settles; all other exits release the slot immediately. A late DNS result cannot start a connection. Reuse `sendMailPayloadLimits`: up to 10 attachments, 5 MiB each, and 20 MiB combined across decoded Base64 and downloaded bytes. Use Content-Length only for early rejection. Request identity content encoding, accept only complete HTTP 200 responses with absent or identity content encoding, and reject empty, partial, truncated, or encoded responses. The stored attachment schema requires nonempty Base64 content, so an empty remote body is a retrieval failure. Keep the caller's attachment metadata and persist only the resolved representation. Bound concurrent URL-bearing submissions per server process to four, holding each slot through job creation or failure. At most two of the four slots may be held by one application. Exceeding either limit returns the saturation 429. Cancellation means the shared deadline or a failed attachment. A client disconnect does not cancel the submission, which matches current behavior; callers use `idempotencyKey` for safe retries. Base64-only requests bypass this download limit.
5. Return a sanitized reason and the zero-based attachment index using `issues[].path` in the existing JSON error envelope. Saturation is request-wide and has no attachment index. Use 400 for rejected targets or redirect policy, 413 for byte limits, 502 for remote retrieval failures, and 504 for the shared deadline. Map expected resolver failures in the send route before they reach the generic error handler. Call the existing API failure logger explicitly with the selected status, a fixed reason, and static issue-path segments so the response, server log, and durable API failure record agree even for 502 and 504. Keep process saturation distinguishable from the existing per-application quota 429 through its fixed reason. Preserve the existing quota response and its Retry-After header. The saturation response sends a fixed `Retry-After: 10`. Do not extend `apiFailureReasonSchema`: use `validation` for 400 and 413, `rate_limited` for saturation, and `other` for 502 and 504, and include `applicationId`, `tokenId`, and `tokenKind`. Keep URL values, credentials, response bodies, and upstream error messages out of API failures, logs, and durable records. For new jobs, any attachment failure ends the request before job creation, queue visibility, or SMTP. A retry of a failed submission can reuse the same idempotency key.
6. Document both attachment alternatives, mixed submissions, queue acceptance timing, in-flight token revocation semantics, and the fetch and error limits in OpenAPI. Add 502 and 504 to the `sendMail` responses and state the same contract in `LLMs.txt`, including that a replayed idempotency key returns the existing job. Keep the existing schema for the stored job and the metadata-only status response. Verify that the generated request schema rejects both sources and neither source. Regenerate using `pnpm --filter @relanto/backend openapi:generate`.

### Edge cases

- A URL expires after acceptance. The worker and retries send the stored snapshot.
- A later attachment fails after earlier attachments resolved. The submission creates no job and releases every download resource.
- Two valid requests share an application and idempotency key. Only one job is persisted. An existing job can be replayed after its source URL expires.
- A response omits size headers or its stream exceeds its declared length or remaining budget. The resolver enforces the actual byte limit and rejects an incomplete response.

## Acceptance criteria

- [ ] **AC1 — Input and compatibility.** Route tests accept a valid mix of `url` and `contentBase64` in queued and direct submissions and reject ambiguous or missing sources. Existing Base64-only requests and stored jobs continue to pass their regression tests.
- [ ] **AC2 — Bounded public retrieval.** Resolver tests verify public HTTPS, address checks at connection time on each hop, no connection to prohibited targets, the redirect cap, cancellation during DNS and body reads at the common deadline, along with streaming size enforcement with and without Content-Length. Include IP literals, mapped addresses, and unclassifiable address forms in the policy tests, among them `[::ffff:7f00:1]`, `64:ff9b::7f00:1`, and a `2002::/16` address embedding a private IPv4 address. A host whose first approved address is unreachable succeeds through the second one. Tests verify the mixed 20 MiB limit even when a legacy Base64 size estimate is negative, the 5 MiB per-file limit, and 429 with slot recovery at the global and per-application concurrency limits. A lookup that outlives the deadline keeps its slot occupied until it settles, after which the slot is reusable.
- [ ] **AC3 — Atomic acceptance and useful errors.** Route and service tests show complete resolved attachments before queue or SMTP visibility, no network call for rejected authentication or rate limiting, no new job or SMTP call when any fetch fails, and the documented status and attachment index. A signed-URL fixture checks redaction in the response, API failure log, and persisted failure record for validation failures and the 502 and 504 paths. Saturation tests distinguish the new 429 response from the existing quota response. Idempotency tests prove replays perform no fetch and concurrent same-key submissions produce one job. Tests pause a valid download, revoke or delete the token, and show that the started request accepts the completed job while a subsequent request using that token is denied without a fetch.
- [ ] **AC4 — API documentation.** The regenerated OpenAPI spec describes both sources, exclusivity, allowed destinations, numeric limits, acceptance timing, and retrieval errors. OpenAPI tests check both that the documented request schema accepts each valid alternative and that it rejects both-source and missing-source entries. The generated-file freshness test passes. `LLMs.txt` states the same contract as the OpenAPI specification.

## Validation plan

- Use injected DNS and HTTPS transport fixtures for deterministic public and denied outcomes, redirects, timeout, cancellation, and streamed boundary sizes. Stub the resolver and the low-level transport so tests exercise the production address selection, redirect and abort logic. Assert which destination reaches the transport and that denied or expired resolutions never open a connection. Keep real network calls out of automated tests. `attachment-download.ts` provides set and reset functions for the DNS and transport dependencies, following `setSmtpTestDependencies`. The new route test replaces only these two boundaries; the existing mocked route tests cover status mapping only.
- Extend the existing send route, payload limit, service persistence, and OpenAPI tests named above. Run those focused tests first using the package Vitest suites. Evaluate the generated component schema with `z.fromJSONSchema` and compare runtime and documented acceptance for URL-only, Base64-only, both, and neither.
- Regenerate OpenAPI and run `pnpm agent:check` through the repository's `t3-project` runner. Completion requires the four criteria above and a passing project check. `agent:check` does not cover the CI step that verifies the final image inventory; that step must pass in CI.

## Assumptions and open points

- Issue #78 leaves field naming, time limits, and error mapping to the plan. Proposed defaults are `url`, HTTPS on port 443, 10 seconds per submission, three redirects per attachment, and four in-flight URL submissions per process with at most two per application. Existing byte and count limits come from `sendMailPayloadLimits`.
- Public or presigned file URLs are sufficient. Callers supply file metadata as they do for Base64 attachments. Authenticated storage integrations, proxies, and UI changes are outside the feature scope.

### Decided by score

<!-- effective-flow-scored-decisions:begin v1 -->

```json
[
  {
    "site": "S-DEC",
    "question": "Should one application be able to hold all four concurrent URL-download slots of a server process?",
    "options": ["Per-application cap", "Global limit only"],
    "scores": [
      {
        "label": "Per-application cap",
        "score": 7,
        "reason": "One process serves several applications, so a small in-memory counter stops one application with slow hosts from holding all four slots, at the cost of lower parallelism per application and one more limit."
      },
      {
        "label": "Global limit only",
        "score": 6,
        "reason": "It matches the approved view without extra logic, but at the default quota one faulty application can keep all four slots busy and deny URL attachments to the others."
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
| Security        |        0 |         2 |    0 |
| Data protection |        0 |         0 |    0 |
| Error cases     |        0 |         2 |    3 |
| Testability     |        0 |         1 |    0 |
| Scope           |        0 |         2 |    0 |
| Maintainability |        0 |         0 |    0 |

### Findings

- **Architecture — Important.** No schema construction met unchanged Base64 messages and an exclusive generated schema together. The plan now selects the branch by source presence and documents two structural alternatives.
- **Security — Important.** The existing SMTP address guard accepts translation prefixes that embed private targets and fails on hexadecimal mapped addresses. The plan now requires a separate fail-closed classifier and names the test addresses.
- **Security — Important.** One application could hold all four slots. The scored decision limits one application to two slots.
- **Error cases — Important.** The 400 and 413 rules overlapped for entries with both sources. The plan now defines the status for each case.
- **Error cases — Important.** The plan did not cover hosts with several approved addresses. It now tries them in order within the deadline.
- **Error cases — Note.** The failure category and the saturation `Retry-After` were open. Both are now fixed without extending the category enum.
- **Error cases — Note.** Slot release contradicted the handling of DNS lookups that cannot be cancelled. The slot now stays occupied until the lookup settles.
- **Error cases — Note.** Cancellation had no defined trigger. A client disconnect does not cancel the submission.
- **Testability — Important.** Mocked route tests cannot prove persistence or token denial. The plan now adds a route test with the real backend and injected DNS and transport.
- **Scope — Important.** The new backend file was missing from the package file list and the container inventory check. Both are now listed.
- **Scope — Important.** `LLMs.txt` and the architecture guide would have stated an outdated contract. Both are now in scope.

### Review history (2026-12-14, plan-review)

Result at that time: Approved

Record (gap analysis): judged inline in the authoring context, without a fresh-context reviewer.

Record (plan review): judged inline in the authoring context, without a fresh-context reviewer.

#### Summary

| Area            | Critical | Important | Note |
| --------------- | -------: | --------: | ---: |
| Architecture    |        0 |         0 |    0 |
| Security        |        0 |         2 |    0 |
| Data protection |        0 |         1 |    0 |
| Error cases     |        0 |         1 |    0 |
| Testability     |        0 |         0 |    0 |
| Scope           |        0 |         1 |    0 |
| Maintainability |        0 |         0 |    0 |

#### Findings

- **Security — Important.** The download creates an interval in which the token can be revoked or deleted. The plan now records the decision to honor authorization at request entry, retain the token metadata needed for job creation, and test that later requests are rejected.
- **Security — Important.** The destination rule did not define how to handle IP literals or addresses whose effective destination cannot be classified. The plan now requires the same checks for literals and DNS answers on every hop, with fail-closed classification.
- **Data protection — Important.** The shared handler does not log thrown 502 or 504 responses as API failures, and normal error returns bypass that handler. The plan now assigns sanitized logging to the send route and verifies the persisted failure record.
- **Error cases — Important.** The existing Base64 size estimator can return a negative value for a nonempty malformed entry. The mixed byte budget now prevents such an entry from granting extra download capacity while retaining Base64-only behavior.
- **Scope — Important.** The approval view omitted the observable transfer to storage hosts. It now names the outbound GET and subsequent validated hops. The error contract also distinguishes process saturation from the existing quota response.

### Review history (2026-12-14, review)

Result at that time: Approved

#### Summary

| Area            | Critical | Important | Note |
| --------------- | -------: | --------: | ---: |
| Architecture    |        0 |         0 |    0 |
| Security        |        0 |         1 |    0 |
| Data protection |        0 |         1 |    0 |
| Error cases     |        0 |         1 |    0 |
| Testability     |        0 |         1 |    0 |
| Scope           |        0 |         1 |    0 |
| Maintainability |        0 |         0 |    0 |

#### Findings

- **Security — Important.** The deadline and slot cap did not say what happened to outstanding DNS work. The plan now requires cancellation or bounded completion and forbids a connection after expiry.
- **Data protection — Important.** The shared HTTP handler logs the message of unmapped exceptions. The plan now maps resolver errors to fixed safe messages before that handler and tests the API failure log as well as the response.
- **Error cases — Important.** The route currently derives HTTP 413 from the attachment path, and the stored schema requires nonempty content. The plan now distinguishes source errors from limits, rejects empty downloads, and locates attachment failures through the existing error envelope.
- **Testability — Important.** A mock covering the entire fetch could bypass the destination policy under test. The validation plan now exercises production address selection with fakes at the resolver and transport boundaries.
- **Scope — Important.** The approval view omitted the allowed port, capacity limit, and new error behavior. The updated view exposes these changes to the caller contract.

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

- No findings remaining. The review checked the asynchronous idempotency boundary, request versus stored schemas, redirect enforcement, resource limits, and redaction against the verified send path.

## Open points

- No open points.

## Build completion

- **Requirement:** URL attachments for the send API (issue #78, AC1–AC4), resolved before the job is accepted in both delivery modes.
- **Architecture decisions:** As approved. New module `packages/backend/src/attachment-download.ts` validates every hop (public HTTPS, port 443, at most three redirects) and connects only to an address checked for that hop. DNS goes through a c-ares `Resolver` that is cancelled at the shared 10-second deadline, so lookups never occupy the libuv thread pool. Only responses framed by Content-Length or chunked encoding are accepted. `submitMail` in `service.ts` rechecks idempotency after a download and on any failure.
- **Affected files:** backend `attachment-download.ts`, `service.ts`, `types.ts`, `index.ts`, `openapi/registry.ts`, `openapi.json`, `package.json`; frontend `api.send.ts`, `api._shared.ts`; `scripts/verify-container-image.sh`; `LLMs.txt`; `docs/developer-guide/architecture.md`; tests listed below.
- **Tests:** new `attachment-download.test.ts` and `api.send.attachments.test.ts`; extended `service.test.mjs`, `send-mail-limits.test.mjs`, `openapi.test.ts`, `api.send.test.ts`, `api.send.rate-limit.test.ts`. Final `pnpm agent:check`: exit 0, backend 564 tests, frontend 378 tests, lint without errors.
- **Pending post-merge criteria:** none.

## Review findings

**Date:** 2026-12-14
**Reviewer:** nodejs-reviewer (full review plus two correction re-checks)

### Summary

| Status                 | Count |
| ---------------------- | ----: |
| Fixed                  |     7 |
| Open / Not implemented |     0 |
