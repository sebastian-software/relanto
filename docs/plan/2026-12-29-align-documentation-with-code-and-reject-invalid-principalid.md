# Align documentation with code and reject invalid principalId

**Plan status:** Not implemented
**Source:** effective-flow plan
**Recommended workflow:** Bugfix (`effective-flow fix`)

## Approval view

- **Intent:** Resolve the eleven publicly recorded discrepancies between documentation and code. Ten are corrected in documentation, API descriptions and JSDoc. One is corrected in code.
- **Behavior change:** Creating a token with an invalid or missing `principalId` returns HTTP `400` instead of HTTP `500`. A valid `principalId` with surrounding whitespace is now accepted instead of ending in HTTP `500`. Nothing else changes at runtime.
- **Affected requirement IDs:** none changed. DLV-001 is the reference for the corrected meaning of `delivered`.
- **Decisions:**
  - An invalid `principalId` is fixed in code, because the documentation already promises a rejection.
  - The meaning of `delivered` is fixed in documentation only. Simple addressing keeps its behavior.
  - Documentation and code changes ship together in one plan and one pull request.
  - Counts and versions that go stale are removed and replaced by a link to their source. No new documentation test is added.
- **Non-goals:**
  - no change to how simple addressing evaluates partial refusals
  - no change to `docs/system/activation-record.md`
  - no work on discrepancies outside the eleven listed ones
- **Risks:**
  - A client that treats HTTP `500` on token creation as retryable now sees a final `400`. This is intended.
  - The checked state may be outdated by the time of implementation. Update to the current `main` first and check each item again.

## Requirement

The activation record of the structure migration lists eleven discrepancies between documentation and code. Each one was checked against the code at commit `8ee054c`, and all eleven are confirmed. The goal is that the documentation describes the current behavior, and that token creation keeps its documented promise to reject an invalid `principalId`.

| #   | Confirmed discrepancy                                                                                                                                                                            | Resolution                                                          |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------- |
| 1   | `architecture.md` and `testing.md` state 29 OpenAPI operations. The specification has 32.                                                                                                        | Remove the count, link the source                                   |
| 2   | `architecture.md` states schema version 16. The highest migration in `db.ts` is 17. Recipient suppressions are missing from the module and table lists.                                          | Remove the current version, describe version 17, complete the lists |
| 3   | `architecture.md` says the worker starts on the first request. In production it starts with the server process. The rollback section relies on the wrong statement.                              | Correct both places and tighten the rollback steps                  |
| 4   | `AGENTS.md`, `architecture.md` and `health-and-metrics-relanto.md` name React Router 7. Version 8 is installed.                                                                                  | Remove the major version                                            |
| 5   | `LLMs.txt` shows client secrets as `relanto_secret_…`. The code generates `mlr_…`. The token IDs in the same examples are shown as `tok_…`, the code generates `apptok_…` and `admtok_…`.        | Correct the examples                                                |
| 6   | `LLMs.txt` says an invalid `principalId` is rejected. The API answers with a generic HTTP `500`.                                                                                                 | Correct the code, then document `400`                               |
| 7   | `LLMs.txt` does not document `429` for the token endpoint. `503` for authentication faults is documented neither there nor in the OpenAPI specification.                                         | Document both                                                       |
| 8   | `LLMs.txt` says `delivered` means that every recipient was accepted. With a string `to` and `Cc`/`Bcc` headers, partial refusals are not evaluated.                                              | Restrict the statement                                              |
| 9   | `recipientOutcomes` also appears for a string `to` with additional header recipients when one of the addresses is suppressed. `sendRateLimitPerMinute` in `GET /api/v1/config` is not described. | Document both                                                       |
| 10  | "List SMTP configs" describes behavior for application tokens. They cannot hold the required scope.                                                                                              | Remove the sentence                                                 |
| 11  | The JSDoc of `updateTokenScopes` says that existing access tokens keep their scopes until they expire. The code rejects them after the update.                                                   | Correct the JSDoc and document the behavior                         |

The workflow is a bugfix because item 6 changes the HTTP behavior and should ship in a release. The other ten items accompany it and do not change behavior.

## Outcome checkpoint

**Primary source:** The eleven discrepancy entries in `docs/system/activation-record.md` at commit `8ee054c`.
**Original outcome:** Documentation and code agree on all eleven items, without changing the activation record.
**Last evaluated attempt:** none
**No-progress count:** 0
**Cumulative approach:** fresh baseline
**Continuation decision:** none

## Architecture decisions

- **Reject an invalid `principalId` with `400`:** The value is invalid input. The existing error map uses `400` for comparable token input, for example management scopes on an application token. The response keeps the usual body with `ok: false` and `error`.
- **Use one message for every `principalId` that does not match the config:** The message names both valid choices, the owning application and the owning application admin. This keeps the error map small.
- **Keep the OpenAPI document version `1.1.0`:** The operation already declares `400`, and `503` only documents existing behavior. Earlier additions to the API also kept this version.
- **Validate a missing `principalId` through the existing validation path:** A schema error already becomes HTTP `400` with `issues`. No new error type is needed.
- **Keep simple addressing as it is:** `LLMs.txt` promises that a request with a string `to` behaves as before, and DLV-001 limits the per-recipient guarantee to structured addressing. A code change would alter status, responses and retries for existing clients and would need requirement deltas.
- **Link to the source instead of repeating numbers:** `openapi.test.ts` already compares routes and specification in both directions. A test that parses prose would only add work for every new route or migration. Historical statements such as "version 15 adds …" stay, because they do not go stale.
- **Keep the application-token branch in `api.configs.ts`:** It is a harmless second safeguard. Item 10 is a documentation error only.
- **Generate `openapi.json`:** Descriptions change in `registry.ts` and `responses.ts`. The file itself is never edited by hand.

## Affected files

| File                                                                             | Description                                                                                                                                                                                                                                            |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `packages/backend/src/types.ts`                                                  | Small schema for `principalId`, built from the existing `requiredString` helper.                                                                                                                                                                       |
| `packages/backend/src/service.ts`                                                | Validate `principalId` in `createToken`. Correct the JSDoc of `updateTokenScopes`, and name scope updates in the JSDoc of `issueClientAccessToken` and `authenticateAccessToken`.                                                                      |
| `packages/frontend/app/routes/api.send.ts`                                       | JSDoc of `action` only: when `recipientOutcomes` appears.                                                                                                                                                                                              |
| `packages/frontend/app/routes/api._shared.ts`                                    | Map the `principalId` error to `400`.                                                                                                                                                                                                                  |
| `packages/backend/src/openapi/registry.ts`                                       | Descriptions for `createConfigToken`, `issueAccessToken`, `updateTokenScopes` and both delivery-status operations. Add `503` to the authenticated operations. Adjust the comment that says the token request is not covered by a schema in `types.ts`. |
| `packages/backend/src/openapi/responses.ts`                                      | Descriptions for `recipientOutcomes`, the recipient `status` (lacks `suppressed`) and `sendRateLimitPerMinute`.                                                                                                                                        |
| `packages/backend/openapi.json`                                                  | Regenerated.                                                                                                                                                                                                                                           |
| `LLMs.txt`                                                                       | Items 5 to 11.                                                                                                                                                                                                                                         |
| `docs/developer-guide/architecture.md`                                           | Items 1 to 4 and 9.                                                                                                                                                                                                                                    |
| `docs/developer-guide/testing.md`                                                | Item 1.                                                                                                                                                                                                                                                |
| `docs/health-and-metrics-relanto.md`                                             | Item 4.                                                                                                                                                                                                                                                |
| `AGENTS.md`                                                                      | Item 4.                                                                                                                                                                                                                                                |
| `packages/backend/src/regression-suite.test.mjs`                                 | Backend test for item 11.                                                                                                                                                                                                                              |
| New test file for `packages/frontend/app/routes/api.configs.$configId.tokens.ts` | HTTP tests for item 6 against the real backend and a temporary database.                                                                                                                                                                               |
| `packages/backend/src/openapi/openapi.test.ts`                                   | Check that authenticated operations declare `503`.                                                                                                                                                                                                     |

## Implementation details

### Approach

1. Update the branch to the current `main`. Compare each item with the code again and drop or adapt anything that has changed. Locate passages by heading and wording, not by line number.
2. **Item 6, tests first.** Add route tests for all cases under "Edge cases". They run the token route against the real backend with a temporary database, as `api.scheduled-delivery.test.ts` does. The mocked `api.domain-errors.test.ts` is not enough, because the error map depends on the exact message of the backend. Then:
   - In `createToken`, keep the config lookup first, so that an unknown config still returns `404`. Then validate `principalId` with the new schema in `types.ts`. Use the trimmed value for the lookup and the comparison, because `LLMs.txt` promises trimming for all string fields.
   - Throw one shared error in both mismatch branches, for example `principalId must identify the application or application admin that owns the SMTP config`. Replace the two current messages and add the new one to the error map in `api._shared.ts` with status `400`.
   - Extend the `400` description of `createConfigToken` in `registry.ts`, and the error list of "Create token for a config" in `LLMs.txt`.
3. **Item 11.** State in the JSDoc of `updateTokenScopes` that access tokens issued earlier are rejected after the update, even if the scopes are unchanged, because `updated_at` no longer matches `credentialUpdatedAt`. The client secret stays valid. Add the same behavior to "Update token scopes" in `LLMs.txt`, with the advice to request a new access token after a `401`, and to the `updateTokenScopes` description in `registry.ts`. Add a backend test that pins the rejection and the scopes of a newly issued access token. Use fixed times in the test.
4. **Item 7.**
   - Token section of `LLMs.txt`: add `429` with the `Retry-After` header in seconds. The limit applies per client address in a sliding 60-second window. Successful requests count, requests rejected by this limit do not.
   - "Error handling" in `LLMs.txt`: extend `429` by the token limit. Add `503` for a temporary fault while a bearer token is checked, with the body `{ "ok": false, "error": "Service temporarily unavailable" }`. There is no `Retry-After`. Clients should retry with backoff and keep their credentials.
   - `registry.ts`: mention `Retry-After` in the `429` description of `issueAccessToken`. Add a shared `503` entry to all 26 `/api/v1` operations with `security: "bearer"`, both through `AUTH_ERRORS` and in the operations that list their responses individually. `/health`, `/metrics`, the token endpoint and the suppression endpoints stay unchanged.
5. **Items 8 and 9 in `LLMs.txt`, `registry.ts` and `responses.ts`.**
   - Restrict "the relay accepted every recipient" to jobs with `recipientOutcomes`. For a string `to` with recipients in `Cc` or `Bcc` headers, `delivered` only means that the relay accepted the message for at least one recipient. Refused recipients, including `to`, are not reported. Recommend structured addressing when the result per recipient matters.
   - State that `recipientOutcomes` is present for structured jobs. It is also present for a job with a string `to` and at least one additional `Cc` or `Bcc` header recipient, once a delivery attempt finds that any of these addresses, including `to`, is suppressed. A suppressed string `to` without additional recipients has no `recipientOutcomes` and fails with `recipient_suppressed`.
   - Describe the result of such a job. From that attempt on it follows the rules for structured jobs. If the relay accepts all remaining recipients, the job still ends as `failed` with `errorCode: "recipient_suppressed"` and `deliveryStatus: "permanently_failed"`. A direct send returns `200` with `ok: true` in this case, and a repeated request with the same `idempotencyKey` starts no delivery.
   - Correct the statements about late results of an interrupted attempt. If every recipient ends up `accepted` or `suppressed` and at least one is `suppressed`, the job becomes `failed` with `recipient_suppressed` and does not stay `delivery_uncertain`. The statement appears under the delivery-status response, "Multiple recipients, outcomes and retries" and "Job status values".
   - Correct the statement that a direct send with a string `to` only succeeds with `status: "sent"`, and the sentence "behaves exactly as before" under "Multiple recipients, outcomes and retries".
   - Add `suppressed` to the recipient status values: skipped because of the suppression list, not retried automatically, and checked again after a manual retry.
   - Add `sendRateLimitPerMinute` to the example and notes of "Read application SMTP config": authenticated send requests per application in a sliding 60-second window. Requests that later fail validation count, requests rejected by this limit do not. `0` means no limit. Add the same description to the schema field in `responses.ts`.
   - Correct the same statements in the JSDoc of `action` in `api.send.ts` and in `architecture.md`: the sentence that scalar jobs keep `NULL` in all four recipient columns, the sentence that all other requests keep the scalar path unchanged, and the table of recipient results, which lacks `suppressed`.
6. **Item 5.** Replace `relanto_secret_…` with `mlr_…` in all three examples, and `tok_…` with `apptok_…` in all seven examples, since all of them show application tokens.
7. **Item 10.** Remove the sentence about application tokens from "List SMTP configs", and state that application tokens cannot hold `manageApplications`.
8. Regenerate the specification with `pnpm --filter @relanto/backend openapi:generate`.
9. **Items 1, 2 and 4.**
   - Remove "29 Operationen" from `architecture.md`, and the sentence with the current count from `testing.md`.
   - Remove "(16)" from the migration paragraph and point to the migrations in `packages/backend/src/db.ts`. Describe version 17: table `recipient_suppressions` and column `smtp_handoffs.suppression_applied`, which records that a bounce has already been applied to the suppression list.
   - Add `recipient_suppressions` to the main tables, `src/suppressions.ts` to the module table, and `suppression_applied` with its version to the description of `smtp_handoffs`.
   - Write "React Router" without a major version in `AGENTS.md`, `architecture.md` and `health-and-metrics-relanto.md`.
10. **Item 3 in `architecture.md`.**
    - Bootstrap paragraph: in production, `packages/frontend/serverStartup.mjs` calls `ensureRuntimeStarted()` when the process starts, before the server accepts requests. Only the development server starts the worker on the first request.
    - Section "Rollback unter Schema-Version 15": the older version starts its worker with the process, begins sending at once and ignores `scheduled_at` for `queued` jobs and due `retry_scheduled` jobs. There is no safe window after the rollout. Keep the order of the steps. State that step 2 must be complete before the current version is stopped. To confirm this, query both statuses again and check that no job with a future `scheduledAt` is left. State also that the current version must be fully stopped before the older one starts. State in step 5 that jobs are resumed only on the new version.

All German text follows the language rule in `AGENTS.md`. `LLMs.txt`, API descriptions and JSDoc stay in English.

### Edge cases

- Unknown `principalId`, an application that does not own the config, or an application admin that does not own its application: `400` with the shared message.
- Missing, empty, whitespace-only or non-string `principalId`: `400` with `Validation failed` and an issue for `principalId`.
- Unknown `configId`: still `404` for a system admin, regardless of `principalId`.
- `configId` of another owner with an application-admin token: still `403`.
- Valid `principalId` for both token kinds: still `201`.
- Valid `principalId` with surrounding whitespace: `201`, previously `500`.

## Acceptance criteria

- [ ] `POST /api/v1/configs/:configId/tokens` returns the status listed under "Edge cases" for every case, with `ok: false` for each error, and the cases marked "still" keep their status. Route tests against the real backend cover all of them.
- [ ] No token row is created when `principalId` is invalid.
- [ ] A backend test shows that an access token issued before `updateTokenScopes` is rejected afterwards, and that a new one carries the new scopes.
- [ ] Every `/api/v1` operation with `security: "bearer"` declares `503` in the OpenAPI document. A test enforces this.
- [ ] `openapi.json` matches the generator output, and the number of operations is unchanged.
- [ ] `relanto_secret_`, `"tok_`, `React Router 7`, `React-Router-7`, `29 Operationen` and `Schema-Version (16)` no longer occur in `LLMs.txt`, `AGENTS.md`, `docs/developer-guide/` and `docs/health-and-metrics-relanto.md`.
- [ ] `architecture.md` names the process start as the worker start in production, and its rollback section requires that pausing is complete before the current version stops, and that the current version has fully stopped before the older one starts.
- [ ] `architecture.md` lists `src/suppressions.ts`, `recipient_suppressions` and `suppression_applied`.
- [ ] `LLMs.txt` documents `429` for the token endpoint, `503` for authentication faults, `sendRateLimitPerMinute`, `suppressed`, the restricted meaning of `delivered`, both cases in which `recipientOutcomes` appears, and the effect of a scope update on existing access tokens.
- [ ] `LLMs.txt` states the job status, the delivery status and the direct response of a job with a string `to` whose header recipients include a suppressed address.
- [ ] `architecture.md` lists the recipient result `suppressed` and no longer claims that scalar jobs always keep empty recipient columns.
- [ ] "List SMTP configs" no longer describes results for application tokens.
- [ ] The OpenAPI document describes both cases of `recipientOutcomes`, the recipient status `suppressed`, `sendRateLimitPerMinute`, the `Retry-After` header of the token endpoint, the `400` for an invalid `principalId`, and the effect of a scope update.
- [ ] The JSDoc of `updateTokenScopes`, `issueClientAccessToken`, `authenticateAccessToken` and of `action` in `api.send.ts` matches the behavior described above.
- [ ] `docs/system/activation-record.md` and the files under `docs/system/specs/` are unchanged by this work.
- [ ] `pnpm agent:check` passes.

## Validation plan

- Run the new tests for item 6 before the code change and confirm that the `400` cases and the case with surrounding whitespace fail with `500`.
- Run the backend tests, the frontend route tests and the OpenAPI tests, then `pnpm agent:check`.
- Search for the outdated strings from the acceptance criteria.
- Read each changed passage against the code it describes, in particular the rollback section step by step.
- Compare `openapi.json` before and after: only descriptions and `503` responses may differ.

## Assumptions and open points

- The findings come from reading the code at `8ee054c`. Nothing was executed during planning.
- The wrong token ID prefix was found while checking item 5. It is included because it affects the same examples.
- The module and table lists of `architecture.md` also omit some dashboard modules and tables. Only recipient suppressions are added, as listed in item 2.
- Not included, because they are outside the eleven items: `sendRateLimitPerMinute` is missing from the input fields for creating and updating an SMTP config in `LLMs.txt`, and `createConfigToken` does not declare `413` and `423` in the OpenAPI specification. Both can follow separately.
- The commit type is `fix:`, so that release-please ships the changed HTTP status.

## Plan review

**Result:** Approved

### Summary

| Area            | Critical | Important | Note |
| --------------- | -------: | --------: | ---: |
| Architecture    |        0 |         0 |    0 |
| Security        |        0 |         0 |    0 |
| Data protection |        0 |         0 |    0 |
| Error cases     |        0 |         1 |    3 |
| Testability     |        0 |         0 |    2 |
| Scope           |        0 |         0 |    0 |
| Maintainability |        0 |         1 |    1 |

### Findings

All findings are incorporated.

- **Error cases, Important:** The approval view did not name the changed result for a `principalId` with surrounding whitespace. It is now part of the approval view, the edge cases and the tests.
- **Maintainability, Important:** The plan did not say whether the OpenAPI document version changes. It stays at `1.1.0`, with the reason under "Architecture decisions".
- **Error cases, Note:** A refused `to` address was not covered by the restricted meaning of `delivered`. The wording now includes it.
- **Error cases, Note:** The rule for late results did not cover suppressed recipients. Step 5 now corrects it.
- **Error cases, Note:** The token limit was described imprecisely. Step 4 now names the sliding window and which requests count.
- **Testability, Note:** Some planned changes had no acceptance criterion. Criteria for the OpenAPI descriptions, the JSDoc and the rollback order were added.
- **Testability, Note:** The named test template mocks parts of the backend. The plan now names `api.scheduled-delivery.test.ts`.
- **Maintainability, Note:** The location of the new validation was open. It is now `types.ts`.

## Open points

- No open points.
