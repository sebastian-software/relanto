# Implement the adaptive Relanto dashboard

**Plan status:** Implemented
**Recommended workflow:** Feature (`effective-flow build`)

## Requirement

Implement the approved Design Review. Keep the desktop sidebar with Overview, Applications, Delivery jobs and API failures. Use Applications as the shared entry point for simple integrations and services that manage multiple delivery profiles. Relay identity and operational filters should reflect what Relanto does and what the results contain.

## Architecture decisions

- Keep the public API and existing identifiers. An application in the dashboard maps to an application admin in the API. A delivery profile maps to an API application.
- Create the first profile in the same transaction as the application for simple integrations. API management remains explicit even when the application has no profiles. Adding a profile keeps existing SMTP settings and tokens.
- Use the delivery ledger and the queue's active states to align overview metrics with the linked views.
- Treat the Terminaro SMTP validation response mismatch as a separate integration issue.

## Affected files

- `packages/frontend/app/routes/dashboard*`, `routes.ts` and `login.tsx` for navigation, setup, operations and relay identity
- `packages/frontend/app/locales/*` and `packages/frontend/public/favicon.*` for bilingual copy and branding
- `packages/backend/src/dashboard-setup.ts`, `dashboard-queries.ts` and `db.ts` for dashboard data and setup
- Project documentation and focused regression tests

## Acceptance criteria

- The sidebar contains exactly four main destinations. Mobile keeps all four accessible above the content.
- A simple application opens SMTP and API tokens without a profile selection. A managed application exposes profiles and management tokens even when its profile list is empty.
- Opening or cancelling an unsubmitted creation form creates no draft. Adding a second profile preserves the original SMTP config, profile ID and tokens.
- Filters apply without a submit button and keep valid state in the URL. Invalid HTTP status and date input display feedback.
- The overview links display the same send period and queue states as the corresponding metrics. Dashboard test status remains separate from the last successful send.

## Validation plan

- Run `pnpm agent:check` and verify README generation with the pinned mdtheme version.
- Exercise the local authenticated dashboard in Brave using disposable data on desktop and a 390 px viewport.
- Review application and profile setup paths, existing URLs, filter behavior and the unchanged API contract.

## Open points

- No open points.

## Build completion

The dashboard uses the approved sidebar and highlights its current item with a background fill. The applications list groups profiles and preserves legacy profiles that have no application admin. The first simple profile opens at SMTP setup. The managed flow opens management tokens and allows an empty profile list. Profile expansion retains the existing SMTP configuration and tokens.

The operations views apply filters immediately, protect invalid input, and keep the result scope in the URL. The seven-day view uses the persisted delivery ledger. Records whose details expired stay visible in the global period. Application and profile filters use retained job details for that association.

The README and architecture guide describe the dashboard terminology and setup paths. The public OpenAPI specification and API routes keep their existing contract.

### Validation

- `pnpm agent:check` passed lint, format, typecheck, production build and all 521 tests.
- `mise run readme:check` passed with mdtheme 0.4.1.
- Brave verified the authenticated dashboard on desktop and at 390 px with a disposable SQLite database. The checks covered application creation, managed and simple views, metric links, API failure filters and active navigation styling.

### Review findings

The review fixes preserve migrated profiles without an owner, retain distinct profile links under managed applications, restore filter values on browser Back, and keep backend-only dependencies outside the browser bundle. The Terminaro SMTP validation response mismatch stays a separate integration issue.
