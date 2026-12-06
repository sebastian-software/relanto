# AGENTS.md

**Effective Flow project setup:** docs/adr/effective-flow-project-setup.md

Use `pnpm agent:check` to check code changes. Do not run agent:check on git commands.

## Routes

React Router 7 does **not** use file-based routing automatically. Every new route file under `packages/frontend/app/routes/` must also be registered in `packages/frontend/app/routes.ts`. A route file that is not listed there will return a 500 error in production.

## Sprache

Dokumentation und Fließtext auf Deutsch. Effective-Flow-Artefakte für Arbeitsabläufe – Pläne, Plan-Reviews, lokale Review-Berichte und Untersuchungsberichte – sind davon ausgenommen und bewusst auf Englisch verfasst. `LLMs.txt` ist bewusst auf Englisch gehalten, weil sie primär von LLMs für die API-Integration konsumiert wird. Code-Bezeichner (Variablennamen, Funktionen, Typen) immer auf Englisch. Commit-Messages auf Englisch.

## Commits & Releases

This repo uses release-please. Only `feat:`, `fix:`, and `deps:` trigger a release; `chore:` does not. For dependency or lockfile changes that should ship, use `fix(deps):` instead of `chore:`. To force a specific version from any commit, add a `Release-As: x.y.z` footer in the commit body.

## Architektur & Einstieg

- Architekturüberblick (Monorepo-Layout, Worker, DB-Layer, Domänenkern, Send-Flow, Auth): [`docs/developer-guide/architecture.md`](docs/developer-guide/architecture.md)
- Teststrategie (Vitest, Coverage-Thresholds, OpenAPI-Deckungstest, Befehle): [`docs/developer-guide/testing.md`](docs/developer-guide/testing.md)

## Infrastruktur und generierte Dateien

- [README.md](README.md) beschreibt das Produkt. [CONTRIBUTING.md](CONTRIBUTING.md) erklärt die Einrichtung und den Weg zum Pull Request.
- CI führt dieselben Projektschritte wie `pnpm agent:check` aus. Die zusätzlichen CI-Prüfungen stehen in der [Teststrategie](docs/developer-guide/testing.md#befehle).
- Ändere bei generierten Dateien die Quellen und führe den jeweiligen Generator aus. Das [README](README.md) entsteht mit `mise run readme:write` aus `README.md.src`. Die [OpenAPI-Spezifikation](packages/backend/openapi.json) entsteht mit `pnpm --filter @relanto/backend openapi:generate` aus dem Code.
- Verwende den Skill `project-infra` für gezielte Änderungen an der Infrastruktur. Projektentscheidungen stehen in den [ADRs](docs/adr/).
