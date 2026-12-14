# Generate plain text from HTML email

**Plan status:** Implemented
**Source:** $effective-flow plan
**Recommended workflow:** Feature (`$effective-flow build`)
**Issue:** #79

## Approval view

- Accept HTML email without a `text` field. Generate a readable plain-text part with paragraph breaks, list markers and link destinations.
- Keep the existing validation and trimming for supplied text. Store the resulting text once so direct delivery, queue delivery and retries all use it.
- Convert HTML locally in the backend with a parser-based dependency. Keep the resolved text within the existing storage and delivery contract.
- If conversion yields empty or oversized text or exceeds a processing limit, return HTTP 400 with guidance to supply `text`.
- Document the optional request field and its fallback in OpenAPI and `LLMs.txt`. The scope is the send API and its documentation.

## Requirement

[Issue #79](https://github.com/sebastian-software/relanto/issues/79) asks Relanto to generate the plain-text alternative for HTML mail when the caller omits `text`, while honoring supplied text. This is a feature because a previously invalid request shape becomes valid.

Verified against `origin/main` at `82f2c74c9122b1b8c22b45408ed051b8ab5951ea` on 2026-12-14. The API action calls `enqueueMail` for both modes. Direct delivery then calls `processJob` inline. The queue worker processes the stored job later. `sendMailInputSchema` requires both fields and trims the strings. `createMailJob` writes `text_body`, and the SMTP send uses `job.text`. Recheck those anchors if the send flow changes before implementation.

## Outcome checkpoint

**Primary source:** GitHub `sebastian-software/relanto#79`  
**Original outcome:** Readable fallback text on both delivery paths, precedence for supplied text, and an optional OpenAPI request field.  
**Last evaluated attempt:** None.  
**No-progress count:** 0.  
**Cumulative approach:** The shared enqueue, storage and delivery paths have been traced. Implementation and acceptance evidence are pending.  
**Continuation decision:** None.

## Architecture decisions

- Validate the request, including any supplied `text`, before the existing idempotency lookup. On a hit, return the original stored job. Derive text only for a new job, before inserting it.
- Keep the public request type separate from the resolved job input. Persist a concrete string for `text_body` and use the same stored string for each delivery attempt.
- Convert HTML locally with `html-to-text` 10.x behind a small adapter, with `@types/html-to-text` as a development dependency. The adapter detects exhausted limits itself, because the library truncates instead of signalling. Preserve meaningful mail structure and leave the HTML part on the existing path.
- Raise the OpenAPI contract version from `1.0.0` to `1.1.0`. Optional `text` is a backward-compatible extension of the request contract.

## Affected files

| File                                                                                                                                    | Planned change                                                                                                                                     |
| --------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/backend/src/types.ts`                                                                                                         | Make request `text` optional and describe the fallback. Preserve validation for supplied values and share the text bounds with the resolved input. |
| `packages/backend/src/service.ts`                                                                                                       | Resolve text in `enqueueMail` before `createMailJob`. Keep the internal job input concrete, including the dashboard test-mail caller.              |
| `packages/backend/src/html-to-plain-text.ts`                                                                                            | Add a small backend-only adapter for deterministic offline conversion.                                                                             |
| `packages/backend/package.json`, `pnpm-lock.yaml`                                                                                       | Declare and lock the converter dependency, and include the adapter in the backend package's explicit `files` list for production deploys.          |
| `packages/backend/src/send-mail-limits.test.mjs`, `packages/backend/src/service.test.mjs`, `packages/backend/src/worker.test.mjs`       | Cover validation and persistence, then verify the SMTP payload for direct and queued delivery.                                                     |
| `packages/frontend/app/routes/api.send.test.ts`                                                                                         | Verify that the route passes an omitted `text` through and maps the conversion issue shape to HTTP 400.                                            |
| `packages/backend/src/openapi/generate.ts`, `packages/backend/src/openapi/openapi.test.ts`, `packages/backend/openapi.json`, `LLMs.txt` | Raise `API_VERSION` to `1.1.0`. Assert and regenerate the API contract, then update the integration reference.                                     |

## Implementation details

1. Keep `html` required. In `sendMailInputSchema`, make `text` optional around its existing nonempty, trimmed string validation. Add an English field description for the fallback, matching the existing OpenAPI text. Preserve the schema's object shape for callers such as `dashboard.wizard.server.ts`, which reads `shape.to`.
2. Resolve a missing `text` for each newly accepted job. Use a single resolved job input with required `from` and `text` for the API and dashboard test-mail call sites. Validate generated output with the existing text bounds and report failures as a field-level `text` issue via the current HTTP 400 path, with guidance to supply `text`. Keep validation ahead of storage or SMTP side effects.
3. Use [`html-to-text`](https://github.com/html-to-text/node-html-to-text/blob/master/packages/html-to-text/README.md#limits) 10.x in a backend-only adapter. Verify its compatibility with the pinned Node and TypeScript tooling and the existing production dependency audit when choosing the version. Configure paragraph and line breaks, readable list markers and link destinations. Decode entities and omit scripts, styles and head metadata. Reuse `MAX_HTML_LENGTH` as the input bound and `MAX_TEXT_LENGTH` as the output bound, and add one named depth constant. Reaching any of them, including a stack overflow, yields the `text` validation issue and never HTTP 500. A reached processing limit must be detectable and result in a field-level validation error. The library skips content or inserts `limits.ellipsis` at a limit, so detect exhaustion with a unique ellipsis sentinel or a pre-check before any partial result can pass validation. Override the library defaults that contradict the edge cases below: printed image sources, stripped `mailto:`, uppercased headings, and table rows and cells, which the library renders inline without a separator. Do not use the `dataTable` formatter. Set `baseElements.selectors` to `[]` so that content outside `<body>` is kept, and skip `head` and `title` explicitly. The library's depth limit takes effect only after parsing. Time the adapter on about 200,000 characters of unclosed tags followed by unmatched closing tags. If this blocks for more than one second, enforce the depth constant during parsing or in a pre-check instead of relying on the sentinel alone. Convert locally without fetching resources or logging message bodies.
4. Regenerate OpenAPI from the shared input schema. Verify that `SendMailInput.properties.text` documents the fallback, `SendMailInput.required` excludes `text`, and still includes `html`. Update the send request in `LLMs.txt` to match, including the behavior for whitespace-only text and failed conversion. Correct the line that requires bodies in both `html` and `text`, and the two idempotency statements: a repeated key returns the original job and its stored text. Raise `API_VERSION` in `openapi/generate.ts` before regenerating.

### Edge cases

- Supplied `text` takes precedence even if converting the HTML would fail validation. Explicit `null`, an empty string, whitespace-only text and oversized text are still rejected with HTTP 400 at path `text`. The messages for the empty cases say that `text` must be a nonempty string or be omitted.
- Typical HTML fragments and complete email documents use the same conversion rules. Harmless malformed markup gets the formatter's best-effort interpretation. HTML with no readable content yields an actionable validation error. Generated text over 100,000 characters is rejected with the same guidance.
- Layout tables separate cells by whitespace and rows by line breaks. Images contribute only nonempty `alt` text, never `src`. A linked image without `alt` still yields its link target. Elements with the `hidden` attribute are omitted, and inline CSS is not evaluated. HTML with neither text, `alt` nor a link target has no readable content.
- Keep link targets as literal text where present, including relative and `mailto:` targets. Omit fragment-only targets and keep heading case. Preserve idempotency by using stored content for repeated requests, and keep the existing request size, attachment limits, status codes and retry behavior.

## Acceptance criteria

- [ ] An HTML-only request with paragraphs, line breaks, list items, an entity and a labeled link yields readable text with distinct paragraphs and items, decoded text and the link target. The fixture also holds a layout table, a tracking pixel and a linked image with `alt`; the text holds the `alt` value and no image source. Adjacent cells without whitespace in the source (`<td>A</td><td>B</td>`) are separated by whitespace, and rows are on separate lines. A `mailto:` link keeps its scheme, a heading keeps its case, text before `<body>` is kept, and `title` text and a `hidden` element are absent. Script and style text are absent. The SMTP stub receives this text and the original validated HTML in both delivery modes.
- [ ] Supplied `text` reaches SMTP with the current trimming behavior and takes precedence over conversion. Explicit invalid text, empty or oversized derived text, and exhausted conversion limits fail through HTTP 400 before a new job is written or sent. A realistic table-based newsletter near 200,000 characters of HTML, whose text stays within 100,000 characters, converts. Deeply nested HTML within 200,000 characters returns the `text` issue.
- [ ] With an existing idempotency key, a schema-valid retry returns the original job and its stored text even if its replacement HTML would fail conversion. A retry with invalid explicit `text` still fails validation.
- [ ] Generated OpenAPI and `LLMs.txt` describe optional request `text` and the fallback. OpenAPI still requires `html` and reports version `1.1.0`; existing response contracts and text payload limits are preserved.

## Validation plan

- Run `pnpm --filter @relanto/backend test src/send-mail-limits.test.mjs src/service.test.mjs src/worker.test.mjs src/openapi/openapi.test.ts` and `pnpm --filter @relanto/frontend test app/routes/api.send.test.ts`. Use existing SMTP dependency injection and assert the outbound payload. Backend tests assert that `enqueueMail` throws an error whose first issue has the path `text` and that `mail_jobs` gains no row. The route test asserts only the pass-through of an omitted `text` and the mapping of this issue shape to HTTP 400.
- Run `pnpm --filter @relanto/backend openapi:generate` and check the artifact diff and the existing OpenAPI freshness test.
- Run `pnpm agent:check` through the T3 project runner during implementation. Also run the two CI gates it leaves out: `pnpm --filter @relanto/backend test:coverage` and `pnpm audit --prod --audit-level high`.
- Build the frontend and confirm that `packages/frontend/build/server/index.js` contains the converter or imports it from a package that resolves there. Run the production deploy step from `Dockerfile` into a temporary directory. Seed a temporary database from the source checkout with the backend service functions: application admin, application, SMTP config with an unreachable host, and application token with scope `send`. Start the deployed server with the same `MAILER_DB_PATH` and `MAILER_SECRET_KEY` plus the placeholder variables from `scripts/smoke-test-container.sh`. Exchange the credentials at `/api/v1/token`, send one HTML-only request in queued mode, and expect HTTP 200 and a nonempty stored `text_body`.

## Assumptions and open points

- The issue does not prescribe an error for HTML with no usable plain text. The plan applies the existing nonempty and maximum-length text contract to generated output. Callers can supply valid explicit text when generation fails, including when a processing limit is reached.
- The criteria cover the readable structure of typical mail. Exact line wrapping and visual fidelity to CSS are outside the contract.

### Decided by score

<!-- effective-flow-scored-decisions:begin v1 -->

```json
[
  {
    "site": "S-DEC",
    "question": "Which converter should derive plain text from HTML mail?",
    "options": ["html-to-text with a limit guard", "parse5 with an own renderer"],
    "escape": [],
    "scores": [
      {
        "label": "html-to-text with a limit guard",
        "score": 8,
        "reason": "It matches the small-adapter requirement and already handles paragraphs, lists, entities and links, but several defaults need overriding and the limit guard needs careful tests because the library truncates silently."
      },
      {
        "label": "parse5 with an own renderer",
        "score": 5,
        "reason": "It can throw directly on limit exhaustion and parses to the HTML5 standard, but the project would own whitespace, list, link and table rendering plus operation limits."
      }
    ]
  },
  {
    "site": "S-DEC",
    "question": "How should the OpenAPI contract version treat the optional request text?",
    "options": ["Bump to 1.1.0", "Keep 1.0.0"],
    "escape": [],
    "scores": [
      {
        "label": "Bump to 1.1.0",
        "score": 9,
        "reason": "The comment above API_VERSION asks for a manual bump on real contract changes, and this backward-compatible extension is one; its edge is that it follows that rule for a one-line edit."
      },
      {
        "label": "Keep 1.0.0",
        "score": 3,
        "reason": "It avoids one small edit, but no ADR supports an exception and a recorded reason would still contradict the code comment."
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
| Security        |        0 |         0 |    1 |
| Data protection |        0 |         0 |    0 |
| Error cases     |        0 |         0 |    1 |
| Testability     |        0 |         1 |    1 |
| Scope           |        0 |         0 |    0 |
| Maintainability |        0 |         0 |    0 |

### Findings

- **Important · Testability.** The library renders table cells and rows without a separator, and no criterion would have caught it. The plan now overrides this default and asserts the separation, along with `mailto:` links, heading case and `hidden` elements.
- **Note · Error cases.** The library silently drops content outside `<body>`. The plan now converts the whole document and skips `head` and `title`.
- **Note · Security.** The depth limit applies only after parsing, so it does not bound parsing time. The plan now requires a timing check and an earlier limit if parsing blocks for more than one second.
- **Note · Testability.** The check of the deployed server had no way to obtain an application and a token. The plan now seeds a temporary database first.

### Review history (2026-12-14, plan-review)

Result at that time: Approved

#### Summary

| Area            | Critical | Important | Note |
| --------------- | -------: | --------: | ---: |
| Architecture    |        0 |         1 |    0 |
| Security        |        0 |         0 |    0 |
| Data protection |        0 |         0 |    0 |
| Error cases     |        0 |         2 |    1 |
| Testability     |        0 |         1 |    2 |
| Scope           |        0 |         0 |    0 |
| Maintainability |        0 |         1 |    2 |

#### Findings

- **Important · Architecture.** The converter was undecided, although its choice sets the size of the work and the limit handling. The plan now names `html-to-text` 10.x behind a guarded adapter.
- **Important · Error cases.** Processing limits had no values, and legitimate large mail had no lower bound. The plan now reuses the schema bounds, adds one depth constant and covers both directions in the criteria.
- **Important · Error cases.** Layout tables, images, image-only links and hidden elements were unspecified, and library defaults contradicted the link rule. The edge cases and the fixture now cover them.
- **Important · Testability.** The deployment check covered a package that the production server does not load. The validation plan now checks the server bundle and sends a request to the deployed server.
- **Important · Maintainability.** The contract version was not addressed. The plan now raises it to `1.1.0`.
- **Note · Error cases.** The message that `text` is required misleads once the field is optional. The edge cases now name the new wording.
- **Note · Testability.** The route test mocks `enqueueMail` and cannot prove conversion or a missing job. The backend tests now carry that proof.
- **Note · Testability.** Two affected CI gates, coverage and the production audit, were missing. The validation plan now runs them.
- **Note · Maintainability.** `LLMs.txt` contradicts the change in three further statements. The plan now corrects them.
- **Note · Maintainability.** The language of the field description was open. The plan now sets English, as in the existing specification.

### Review history (2026-12-14, plan-review)

Result at that time: Approved

#### Summary

| Area            | Critical | Important | Note |
| --------------- | -------: | --------: | ---: |
| Architecture    |        0 |         0 |    0 |
| Security        |        0 |         0 |    0 |
| Data protection |        0 |         0 |    0 |
| Error cases     |        0 |         1 |    0 |
| Testability     |        0 |         0 |    1 |
| Scope           |        0 |         0 |    0 |
| Maintainability |        0 |         0 |    0 |

#### Findings

- **Important · Error cases.** A formatter can stop at a configured limit and return incomplete text that still passes the length and nonempty checks. The plan now requires detectable limit exhaustion, an HTTP 400 response, and an acceptance case with no job or SMTP side effect.
- **Note · Testability.** The previous criterion did not distinguish request validation from conversion on an idempotent retry. Separate cases now prove that retries reuse saved text while explicit invalid text still fails.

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

### Requirement

`POST /api/v1/send` accepts HTML-only mail. When `text` is omitted, Relanto derives a bounded plain-text alternative from the validated HTML for each new job, stores it in `text_body` and sends that stored text on every delivery attempt. Supplied `text` keeps precedence ([issue #79](https://github.com/sebastian-software/relanto/issues/79)).

### Architecture decisions

- Validation, including a supplied `text`, runs before the idempotency lookup. A repeated key returns the original job without converting the new HTML. Conversion runs only for a new job, before the insert.
- Conversion uses `html-to-text` 10.x behind `packages/backend/src/html-to-plain-text.ts`. A streaming `htmlparser2` pre-check enforces a depth limit of 256 during parsing. `htmlparser2` is now declared directly and must resolve to the same module as the one `html-to-text` uses; a test asserts this.
- The library limits are pinned explicitly. The ellipsis is a private-use sentinel, and output that contains it is rejected, so a partial result can never pass.
- Every conversion failure becomes a `ZodError` at path `text` and thus HTTP 400, never 500. Unexpected converter errors also emit the structured log event `html_conversion_failed` with the error type, the HTML length and at most five stack frames, never message content.
- The OpenAPI contract version is now `1.1.0`.

### Affected files

- `packages/backend/src/html-to-plain-text.ts` (new), `packages/backend/src/service.ts`, `packages/backend/src/types.ts`, `packages/backend/src/structured-log.ts`
- `packages/backend/package.json`, `pnpm-lock.yaml` (`html-to-text`, `htmlparser2`, `@types/html-to-text`)
- `packages/backend/src/openapi/generate.ts`, `packages/backend/openapi.json`
- Tests: `packages/backend/src/html-to-plain-text.test.mjs` (new), `send-mail-limits.test.mjs`, `worker.test.mjs`, `structured-log.test.mjs`, `openapi/openapi.test.ts`, `packages/frontend/app/routes/api.send.test.ts`
- Documentation: `LLMs.txt`, `docs/developer-guide/architecture.md`, `packages/backend/README.md`

### Implementation details

- Error messages: `text must be a nonempty string or be omitted` for invalid explicit text, and `text could not be generated from html: <reason>; supply text explicitly` for failed derivation. Reasons cover oversized HTML, excessive nesting, no readable content, a result over 100,000 characters (with a separate reason for the per-level growth guard on nested lists and quotes), skipped content and unprocessable HTML.
- Layout tables separate cells with whitespace and rows with line breaks. Images contribute only nonempty `alt` text. Links render as `Label [target]`; a link whose label equals its target appears once, a link without a readable label shows its target, and fragment-only targets are omitted. Headings keep their case, and `head`, `title`, `script`, `style` and `[hidden]` are skipped.
- `service.test.mjs` stayed unchanged; the persistence and SMTP payload assertions live in `worker.test.mjs` for both delivery modes.

### Test results

- Phase 5 full gate: `pnpm agent:check` exit 0 (backend 253, frontend 287 tests), `pnpm --filter @relanto/backend test:coverage` passed, `pnpm audit --prod --audit-level high` passed (one pre-existing moderate advisory for `morgan`), `openapi:generate` idempotent. The deployed-server check from the validation plan returned HTTP 200 with a nonempty stored `text_body` for an HTML-only request.
- After the review corrections, a targeted final validation over the changed paths: `pnpm lint`, `pnpm format:check`, `pnpm typecheck` and `pnpm build` exit 0; six affected test files with 75 tests exit 0; `openapi:generate` left `openapi.json` unchanged.

### Review result

One Node.js review with a follow-up check of the corrections found 8 findings (1 Important, 7 Notes). All were fixed in this run; no finding remains open.

## Review findings

**Date:** 2026-12-14
**Reviewer:** effective-flow-nodejs-reviewer

### Summary

| Status                 | Count |
| ---------------------- | ----: |
| Fixed                  |     8 |
| Open / Not implemented |     0 |
