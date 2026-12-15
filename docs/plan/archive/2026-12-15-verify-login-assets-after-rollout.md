# Verify login assets after rollout

**Plan status:** Implemented
**Source:** effective-flow plan
**Recommended workflow:** Feature (`effective-flow build`)
**Issue:** #68

## Approval view

- Add a rollout verification step that runs the existing login module checker against the public HTTPS login URL after readiness. The operator runs it from a machine that reaches the same reverse proxy and asset URLs as users.
- Treat HTTP and MIME errors in any local login module as a failed verification. Print the affected URL and its importing module so the operator can locate the failure.
- Document the command and failure handling in the existing deployment guide. Cover healthy and broken import chains with a local HTTP fixture.
- The scope is JavaScript assets loaded by the configured login page. Quadlet continues to use `/health` for service readiness. The rollout step uses anonymous GET requests and does not start an OIDC session.

## Requirement

[Issue #68](https://github.com/sebastian-software/relanto/issues/68) reports a login outage where `/health` returned HTTP 200 while a required JavaScript module returned HTTP 404. Operators need a repeatable check of the assets delivered through the production ingress.

Verified against `origin/main` at `8e6242e5ce503dbd09c8b893d9001aa14cf09f92`. The image smoke test already passes a full login URL to `scripts/smoke-test-imports.mjs`, but currently runs Node inside the test container against loopback. The checker reads the login HTML, follows same-origin static imports and the currently emitted literal dynamic imports transitively, and checks JavaScript MIME types. The Quadlet example probes `/health`, and GitHub Actions validates and publishes an image. The repository's operator-facing deployment instructions are under Deployment in `packages/frontend/README.md`.

## Outcome checkpoint

**Primary source:** GitHub `sebastian-software/relanto#68`\
**Original outcome:** Detect missing or wrongly served local login modules after rollout, including transitive imports, and name the affected module.\
**Last evaluated attempt:** Reviewed the existing checker and deployment entry points.\
**No-progress count:** 0.\
**Cumulative approach:** Reuse the image smoke test's checker and expose its existing URL-based invocation in the rollout instructions.\
**Continuation decision:** Implement the operator check and verify its exit status and diagnostics with an HTTP fixture.

## Architecture decisions

- Use the same Node script for image validation and rollout verification. The operator supplies the canonical public login URL after the service is ready. Node 26 and the script from a checked-out revision are sufficient for the check.
- Check direct HTTP responses from the configured origin. Require the canonical login URL and reject redirects so a proxy cannot redirect a local module to a different resource and still pass the check.
- Use the existing deployment guide as the runbook. The operator owns the new check after each rollout and after any corrective deployment.

## Affected files

| File                                  | Planned change                                                                                                                                                    |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scripts/smoke-test-imports.mjs`      | Keep the URL-based entry point and import traversal. Require a direct HTTP 200, preserve MIME checks, and consistently identify failing requests or parse errors. |
| `scripts/smoke-test-imports.test.mjs` | Drive the CLI against an ephemeral local HTTP server and assert exit status and diagnostics.                                                                      |
| `package.json`                        | Run the fixture test from the existing root `pnpm test` command, which is used by local and CI checks.                                                            |
| `packages/frontend/README.md`         | Add a general post-rollout login asset check next to the Quadlet instructions, applicable with or without operator assets.                                        |

## Implementation details

1. Keep the existing import-map resolution and transitive traversal in `smoke-test-imports.mjs`. For the login HTML and each local module, use a direct GET with the existing request timeout and require HTTP 200. Disable automatic redirect following and report a redirect with its HTTP status. Keep the same-origin filter and the JavaScript MIME check, including values with parameters such as `text/javascript; charset=utf-8`.
2. Keep the URL and importer in module diagnostics. Add that context to transport, body-read, and JavaScript parsing failures. Preserve the existing failure when the login page contains no local modules. Use a nonzero exit status for a failed check and retain the checked-module count on success.
3. Use a single local fixture with `/health` returning 200 and `/login` loading an entry module that imports a child module. Run the existing CLI with the fixture login URL. Switch the child's response between valid JavaScript, 404, HTML served with HTTP 200, and a redirect. Keep the healthy entry response in each case so the assertions exercise transitive traversal.
4. Document the command in German as a required operator step after rollout readiness for an OIDC-configured deployment. From the repository root on a machine that can reach the production ingress, use Node 26 and run `node --experimental-vm-modules --disable-warning=ExperimentalWarning scripts/smoke-test-imports.mjs 'https://relanto.example/login'`. Explain how to substitute the canonical public URL, read the checked-module count, and treat a nonzero exit as a failed rollout verification even when `/health` is green. Record the module URL and response detail, check the deployed image and proxy or cache, and rerun after remediation.

## Acceptance criteria

- [ ] An intact login page with an entry module and a transitive child served with a JavaScript MIME type exits 0 and reports the number of checked modules.
- [ ] With `/health` and the entry module still returning HTTP 200, a transitive child returning HTTP 404 makes the command exit nonzero and report the child URL, the importer, and HTTP 404.
- [ ] A local module served as `text/html` with HTTP 200, or served via a redirect, makes the command exit nonzero and identify the module and its MIME type or redirect status, respectively.
- [ ] The deployment guide gives the operator a copyable public-URL command, the point in the rollout to run it, and the action to take on failure. The container smoke test still invokes the same checker.

## Validation plan

- Run `node --test scripts/smoke-test-imports.test.mjs` and assert that the fixture observes the transitive GET even though `/health` stays healthy. Include a transport rejection or malformed module case to verify the diagnostic context.
- Run `pnpm agent:check` through the T3 project runner for the implementation.
- Use the existing CI image smoke job to verify the checker against a built Relanto login bundle. During rollout verification, run the documented command against the canonical HTTPS login URL through the deployment ingress and record the result.

## Assumptions and open points

- The operator has the script from the release checkout and a Node 26 runtime on a machine with access to the public endpoint. The repository owns the runbook step. Deployment orchestration belongs to the operator.
- The checker covers the module forms emitted by the current Relanto build. The fixture and existing image smoke test cover the shared behavior.

## Plan review

**Result:** Approved

### Summary

The plan covers the reported false-green health check, the shared CLI, the operator procedure, and fixture evidence for each requested outcome.

### Findings

- No findings.

## Open points

- No open points.

## Build completion

- The existing checker requires direct HTTP 200 responses and reports HTTP, MIME, transport, body-read, and JavaScript parsing failures with the affected URL and its importer when available.
- The root test command runs the new HTTP fixture in local checks and GitHub CI. The deployment guide documents the public URL check after readiness, including proxy and cache troubleshooting for HTTP 404.
- The focused HTTP tests and `pnpm agent:check` passed through the T3 project runner with Node 26.15.0 and pnpm 12.26.0. The independent review's documentation finding was addressed.
- The container smoke job runs in GitHub CI. The public-URL check is part of the production rollout procedure.
