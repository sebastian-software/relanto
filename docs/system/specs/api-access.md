# API-Zugang

Regeln für Tokens, Scopes und Eigentümerschaft an der HTTP-API unter `/api/v1`.

## API-001: Scopes gelten strikt

Ein Zugriffstoken berechtigt nur zu Operationen, deren Scope es trägt. Ein fehlendes oder ungültiges Token beantwortet die API mit HTTP 401, ein gültiges Token ohne den nötigen Scope mit HTTP 403.

### Szenario: Gültiges Token ohne passenden Scope

- WENN ein Client mit einem gültigen Zugriffstoken ohne den Scope `readConfig` `GET /api/v1/config` aufruft
- DANN antwortet die API mit HTTP 403

Tests: `packages/frontend/app/routes/api.failure-logging.test.ts`, `packages/backend/src/regression-suite.test.mjs`

### Szenario: Ungültiges Token

- WENN ein Client `GET /api/v1/jobs` mit einem ungültigen Zugriffstoken aufruft
- DANN antwortet die API mit HTTP 401

Tests: `packages/frontend/app/routes/api.failure-logging.test.ts`

## API-002: Tokens lesen nur eigene Jobs

Ein Anwendungs-Token liest nur Jobs seines Versandprofils. Ein Verwaltungs-Token liest nur Jobs der Versandprofile seiner Anwendung. Auf einen vorhandenen fremden Job antwortet die API mit HTTP 403.

### Szenario: Zustellstatus eines fremden Jobs

- WENN ein Anwendungs-Token den Zustellstatus eines vorhandenen Jobs eines anderen Versandprofils abfragt
- DANN antwortet die API mit HTTP 403
- UND die Antwort enthält keine Empfängeradresse

Tests: `packages/frontend/app/routes/api.jobs.test.ts`, `packages/backend/src/service.test.mjs`

### Szenario: Stapelabfrage mit einem fremden Job

- WENN ein Anwendungs-Token `POST /api/v1/jobs/delivery-status` mit einem eigenen und einem fremden Job aufruft
- DANN antwortet die API für die gesamte Anfrage mit HTTP 403

Tests: `packages/frontend/app/routes/api.jobs.test.ts`

## API-003: Rotation und Widerruf wirken sofort

Nach der Rotation oder dem Widerruf eines Tokens lehnt die API alle zuvor daraus ausgestellten Zugriffstokens ab, auch wenn deren Laufzeit noch nicht abgelaufen ist.

### Szenario: Rotation

- WENN ein Zugriffstoken ausgestellt wurde
- UND das zugehörige Token danach rotiert wird
- DANN lehnt die API das alte Zugriffstoken ab
- UND ein mit dem neuen `clientSecret` ausgestelltes Zugriffstoken gilt

Tests: `packages/backend/src/regression-suite.test.mjs`

### Szenario: Widerruf

- WENN ein Zugriffstoken ausgestellt wurde
- UND das zugehörige Token danach widerrufen wird
- DANN lehnt die API das alte Zugriffstoken ab

Tests: `packages/backend/src/regression-suite.test.mjs`

## API-004: Ein widerrufenes Token bleibt widerrufen

Der Widerruf eines Tokens ist endgültig. Relanto rotiert ein widerrufenes Token weder über die API noch über das Dashboard. Die API antwortet mit HTTP 409 und gibt kein neues `clientSecret` aus. Für neue Zugangsdaten ist ein neues Token nötig.

### Szenario: Rotation nach dem Widerruf

- WENN ein Token widerrufen wurde
- UND ein berechtigter Client `POST /api/v1/tokens/:tokenId/rotate` für dieses Token aufruft
- DANN antwortet die API mit HTTP 409
- UND das Token bleibt widerrufen

Tests: `packages/backend/src/regression-suite.test.mjs`, `packages/frontend/app/routes/api.domain-errors.test.ts`
