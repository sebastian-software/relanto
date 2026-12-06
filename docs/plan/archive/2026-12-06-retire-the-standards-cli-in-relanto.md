# Retire the standards CLI in Relanto

**Plan status:** Implemented
**Source:** effective-flow plan
**Recommended workflow:** Refactoring (`effective-flow refactor`)

## Requirement

Retire the legacy standards CLI in one reviewable infrastructure change. Use the repository's native tools for checks and the shared project-infra action for workflow pins. The migration changes contributor tooling and CI while preserving product behavior. [Migration guide](https://github.com/sebastian-software/project-infra/blob/main/skills/project-infra/references/migration.md)

[PR #31](https://github.com/sebastian-software/relanto/pull/31) is the existing proposal to retire the CLI. This plan covers its full removal scope and adds the upstream workflow pin check. At review time #31 was open and behind main, with failed `check` and `container` jobs. Treat its diff as an inventory of the removals and verify the implementation against current main with fresh PR checks.

## Outcome checkpoint

**Primary source:** Relanto at `3212c11`, repository infrastructure migration requested with the upstream guide.
**Original outcome:** Remove the retired CLI and its consumers, preserve the native gates and release behavior, and verify the resulting workflows in a pull request.
**Last evaluated attempt:** None.
**No-progress count:** 0.
**Cumulative approach:** Repository inventory and migration planning. Native gate and pull request evidence remain due during implementation.
**Continuation decision:** None.

## Architecture decisions

- Keep the existing primary `check` job and the root `agent:check` and `agent:check:ci` commands. Run the shared pin checker in that CI job after checkout and Node setup. This preserves the job name and scans all workflow files on pull requests, including the release workflow.
- Retain the native tools and their configuration. The README already has its own mdtheme version, theme, source, and drift check. Renovate already extends the shared preset without a local legacy preset or CLI manager.
- Use the repository-owned excerpt for contributor instructions and the installed project-infra skill for deliberate infrastructure alignment.

## Affected files

| File                                           | Description                                                                                                                                       |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.github/workflows/ci.yml`                     | Add the shared pin check. Remove the pending and blocked guards, stamp comparison and retired CLI step. Update the release-contract comment.      |
| `.github/workflows/release-please.yml`         | Convert tag-only action references to immutable commits from the same release lines. Preserve triggers, permissions, inputs and publishing steps. |
| `package.json`, `pnpm-lock.yaml`               | Remove the retired dev dependency and regenerate the lockfile with the pinned pnpm.                                                               |
| `.repometa.json`, `.oxfmtrc.json`              | Remove the obsolete stamp and formatter ignore entry.                                                                                             |
| `AGENTS.md`, `docs/developer-guide/testing.md` | Adapt the upstream instructions excerpt and describe the actual local and CI checks.                                                              |
| `packages/backend/scripts/generate-openapi.ts` | Update the formatter ownership comment while preserving generation and formatting behavior.                                                       |

## Implementation details

### Approach

1. Start from a clean implementation checkout and carry over this plan explicitly. The planning checkout contains 35 staged historical plan renames and related unstaged reference updates. Keep them out of the infrastructure commit and verify its staged diff before committing. Repeat the migration guide's tracked-file search on the implementation base. Check the index for state files and read any tracked blocked marker before removing it. At `3212c11` only the root metadata stamp is tracked. Check current config readers before removing any seeded file. Keep the active formatter and linter configs, including spelling configuration used by the lint setup.
2. Resolve the shared checker from a released tag. The action is present in project-infra `v0.3.0`, currently resolved to `c97d8db475ce5abb7e7ab7b0ac22e249346b9fab`. Reconfirm that tag at implementation time. Resolve the existing tag-only actions in CI and release from their tags, using the peeled commit for annotated tags. Use one exact release tag and SHA per shared checkout, Buildx setup and build action, and reuse each pin across CI and release. Keep version comments and reuse the verified Trivy `v0.36.0` pin already in CI for the corresponding tag-only reference. Run the checker over `.github/workflows` without exemptions. The README workflow already uses SHA pins. [Shared action](https://github.com/sebastian-software/project-infra/tree/v0.3.0/.github/actions/check-action-pins)
3. Add the checker before removing the legacy guards and command. Remove the exact CLI dev dependency and refresh the lockfile through the registered T3 project environment `relanto-node26-lockfix` with pnpm 11.10.0 and `pnpm install --lockfile-only`. The normal environment prepares dependencies with a frozen install, which would reject the manifest change before regeneration. Review the lockfile diff for unrelated dependency changes. Remove the root stamp and the obsolete formatter ignore.
4. Replace the old managed instructions as a whole once the retired CI gate is removed. Preserve Relanto's routing, language and release instructions. Document the complete native local gate and actual extra CI checks. Keep release contract, asset boundary, coverage, production audit, Node 24 compatibility, container and generated README gates. Keep Renovate, contributor templates and code owners.

5. During delivery, link the migration to #31 and record which PR carries the verified removal. Check the current state of the standards-only Renovate updates and record them as superseded once the removal lands. [PR #25](https://github.com/sebastian-software/relanto/pull/25) was already closed, while [PR #27](https://github.com/sebastian-software/relanto/pull/27) was still open at review time. Keep routine dependency updates on the shared preset. Keep the migration release-neutral with a `chore:` commit unless a separate user requirement calls for a release.

### Standard workflow fit

- Legacy reference removal is covered by the migration guide's tracked-file audit and cleanup sequence. [Migration guide](https://github.com/sebastian-software/project-infra/blob/main/skills/project-infra/references/migration.md)
- Workflow pin coverage comes from the shared action's default scan. Adding the action and converting the existing tag-only references closes the current coverage gap. [Shared action](https://github.com/sebastian-software/project-infra/tree/v0.3.0/.github/actions/check-action-pins)
- Frozen installation, local verification and pull request gates use the current manifest and workflows. The migration has no predecessor action reference or local checker to replace. [Relanto testing guide](../../developer-guide/testing.md)
- A wider CI redesign and workflow-hygiene adoption are outside the migration.

## Acceptance criteria

- [ ] The migration guide's search finds no operational references or tracked legacy state in the proposed implementation. The runtime removal accounts for every item in #31's diff, including the dependency and lockfile, stamp, CI guards and CLI step, managed instructions, formatter ignore and remaining ownership wording.
- [ ] The shared pin check scans all tracked workflow files, including its own call. All external action references use release-derived full SHAs with readable version comments.
- [ ] The lockfile passes frozen installation. The existing `pnpm agent:check` and container release contract checks pass. The generated README gate remains active.
- [ ] A pull request run passes the retained CI gates and the new pin check. Release triggers, workflow permissions, production audit, Node support and artifact behavior remain as specified by the current workflows.

## Validation plan

- Run frozen installation, `pnpm agent:check` and `pnpm test:container-release-contract` through the registered T3 project environment `relanto-node26`. Keep the repository environment external to the checkout.
- Verify pin-checker output on all workflows, compare the release workflow diff for pin-only changes, verify identical SHA pins for the actions shared by the CI container and publishing jobs, and repeat the tracked-file inventory. Resolve every remaining operational match.
- Verify an actual pull request run for the shared action, README drift, compatibility, coverage, audit and container gates. Review the release workflow statically and with the container contract check. Apply the existing release trigger only through the usual release workflow.

## Assumptions and open points

- Inventory describes `3212c11`. Recheck for new references and current required check names on the implementation base.
- The shared checker requires full SHA pins with version comments. Adding it accounts for the tag-only references in the CI and release workflows. The migration does not require changing the shared Renovate preset reference.

## Plan review

**Result:** Approved

### Summary

| Area                  | Critical | Important | Note |
| --------------------- | -------: | --------: | ---: |
| Reproducibility       |        0 |         1 |    0 |
| CI and release parity |        0 |         1 |    0 |
| Scope                 |        0 |         0 |    1 |

### Findings

- Important, incorporated. Regenerate the lockfile in the repair environment before validating with the frozen recipe.
- Important, incorporated. Reuse and verify matching SHA pins across container CI and release.
- Note, incorporated. Keep the historical plan renames and reference updates outside the migration commit.

## Open points

- No open points.
