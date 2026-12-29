# Teststrategie

## Test-Runner

Das Projekt verwendet **Vitest** in beiden Paketen.

## Testorte

| Paket                          | Datei-Muster                            |
| ------------------------------ | --------------------------------------- |
| Backend (`@relanto/backend`)   | `packages/backend/src/*.test.mjs`       |
| Frontend (`@relanto/frontend`) | `packages/frontend/app/**/*.test.ts(x)` |

## Coverage

Coverage wird mit dem v8-Provider gemessen (`coverage.provider = "v8"`).

### Backend

```bash
pnpm --filter @relanto/backend test:coverage
```

Thresholds aus `packages/backend/vitest.config.ts`:

| Statements | Branches | Functions | Lines |
| ---------- | -------- | --------- | ----- |
| 80 %       | 70 %     | 88 %      | 80 %  |

### Frontend

```bash
pnpm --filter @relanto/frontend test:coverage
```

Thresholds aus `packages/frontend/vitest.config.ts`:

| Statements | Branches | Functions | Lines |
| ---------- | -------- | --------- | ----- |
| 58 %       | 50 %     | 70 %      | 58 %  |

Coverage für beide Pakete auf einmal:

```bash
pnpm test:coverage
```

## OpenAPI-Frischhalte- und Deckungstest

`packages/backend/src/openapi/openapi.test.ts` erzwingt zwei Invarianten:

1. **Freshness** – `packages/backend/openapi.json` muss mit dem aus dem Code generierten Dokument übereinstimmen. Die Spec aktualisiert sich nicht automatisch. Nach Änderungen an Routen oder Schemas muss sie manuell neu erzeugt werden:

   ```bash
   pnpm --filter @relanto/backend openapi:generate
   ```

2. **Deckung** – Die in `packages/frontend/app/routes.ts` registrierten API-Routen und die in der Spec [`openapi.json`](../../packages/backend/openapi.json) deklarierten Operationen müssen in beide Richtungen übereinstimmen.

Schlägt einer dieser Tests fehl, blockiert das auch den lokalen Gate `pnpm agent:check`.

## Befehle

| Befehl                                 | Zweck                                                    |
| -------------------------------------- | -------------------------------------------------------- |
| `pnpm agent:check`                     | Lokaler Gate: lint, format:check, typecheck, build, test |
| `pnpm test:coverage`                   | Coverage-Bericht für alle Pakete                         |
| `pnpm --filter @relanto/backend test`  | Backend-Tests isoliert ausführen                         |
| `pnpm --filter @relanto/frontend test` | Frontend-Tests isoliert ausführen                        |
| `bash scripts/test-backup-script.sh`   | Backup-/Restore-Skripttest (Podman, manuell)             |

Führe vor einem Commit `pnpm agent:check` aus. Der Befehl prüft Linting, Formatierung, Typen, Build und Tests. CI führt dieselben Schritte mit `pnpm agent:check:ci` aus.

Die Typprüfung läuft mit TypeScript 7, ESLint nutzt dagegen die Compiler-API von TypeScript 6. TypeScript 7 liefert keine solche API mehr. Beide Versionen sind wie in der [Ankündigung von TypeScript 7.0](https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/) beschrieben über npm-Aliase installiert:

- `@typescript/native` zeigt auf `typescript@^7` und stellt das Kommando `tsc` bereit, das die `typecheck`-Skripte aufrufen.
- `typescript` zeigt auf das Kompatibilitätspaket `@typescript/typescript6`. Werkzeuge wie typescript-eslint importieren daraus die API.
- Ein Override in `pnpm-workspace.yaml` lenkt `eslint-plugin-sonarjs` auf dasselbe Kompatibilitätspaket. Das Plugin bindet `typescript` als direkte Abhängigkeit ein und würde sonst TypeScript 7 erhalten.

CI verwendet die Node.js-Version aus [`.nvmrc`](../../.nvmrc), installiert die Abhängigkeiten mit `pnpm install --frozen-lockfile` und führt zusätzliche Prüfungen aus.

- Der Job `check` prüft die Commit-SHAs aller externen GitHub Actions unter `.github/workflows`, den Container-Release-Vertrag (`pnpm test:container-release-contract`), die Asset-Grenze im Quellcode und Build, die Coverage-Schwellen und die Produktionsabhängigkeiten (`pnpm audit --prod --audit-level high`).
- Der Containerjob prüft Build-Kontext und Laufzeitinhalt und testet das Release-Archiv einschließlich Digest-Erhalt, Trivy-Scans und Smoke-Tests. Der Smoke-Test lädt die Loginseite und prüft, ob der Container ihre lokalen JavaScript-Module und deren Abhängigkeiten ausliefert. Außerdem simuliert er einen Reverse Proxy mit TLS-Terminierung: Ein Login-POST mit `https`-Origin für den Host der Redirect-URI muss die CSRF-Prüfung passieren, ein fremder Origin muss HTTP 400 erhalten.
- Der README-Workflow prüft mit `mise run readme:check`, ob das generierte README den Quellen entspricht.

## Backup-Skript-Test

`scripts/test-backup-script.sh` prüft `deploy/backup-relanto-data.sh` und `deploy/restore-relanto-data.sh` gegen echte Podman-Volumes: leeres Volume, falsch geschriebener Datenbankname, gültiger abweichender Name, Nicht-SQLite-Datei, ungültige Eingaben, fehlendes Volume, ein nicht lesbares Restore-Archiv und ein fehlendes Restore-Volume.

```bash
RELANTO_BACKUP_TEST_REQUIRE_PODMAN=1 bash scripts/test-backup-script.sh
```

- Ohne Podman beendet sich der Test mit der Skip-Meldung `SKIP:` und Exit-Code 77. Mit `RELANTO_BACKUP_TEST_REQUIRE_PODMAN=1` wird ein fehlendes Podman stattdessen als Fehler gewertet (Exit-Code 1). Ohne die Variable ruft man den Test einfach mit `bash scripts/test-backup-script.sh` auf.
- Der Test legt Wegwerf-Volumes mit dem Präfix `relanto-backup-test-<pid>-` an und entfernt beim Beenden nur Volumes mit diesem Präfix.
- Netzwerk: einmal Image-Pull (`RELANTO_BACKUP_IMAGE`, Standard `docker.io/library/alpine:3.22`) und je ein `apk add sqlite` im Preflight, in jedem Backup-Lauf, der die Datenbankprüfung passiert, sowie beim Anlegen und Prüfen der Test-Datenbanken. Schlägt der Preflight fehl, endet der Test mit Exit-Code 1.
- Laufzeit: grob 2 bis 5 Minuten, überwiegend Image-Pull und `apk add`. Ein Lauf macht rund 15 Container-Starts, davon sieben mit `apk add`.
- Auf Hosts mit SELinux im Enforcing-Modus kann Szenario 3 (und allgemein der `/backup`-Bind-Mount des Backup-Skripts) fehlschlagen, weil die Bind-Mounts kein SELinux-Label tragen. Das ist die dokumentierte Einschränkung, keine Regression.
- Der Test ist nicht Teil von CI und nicht von `pnpm agent:check`. Der Maintainer führt ihn manuell aus, bevor Änderungen an den Backup-/Restore-Skripten gemergt werden.

## Konventionen

- Backend-Tests haben die Endung `.test.mjs`, damit sie im ESM-Modus laufen.
- Frontend-Komponententests laufen mit JSDOM als Testumgebung (konfiguriert in `packages/frontend/vitest.config.ts`).
