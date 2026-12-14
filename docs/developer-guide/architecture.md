# Architektur

Dieser Überblick richtet sich an Entwicklerinnen und Entwickler, die am Projekt mitarbeiten. Er beschreibt das Monorepo-Layout, den In-Process-Worker, den Datenbank-Layer, den Domänenkern, den Send-Flow sowie das Auth-Modell.

## Monorepo-Layout

Das Projekt ist ein pnpm-Monorepo mit zwei Paketen:

- **`packages/frontend`** — React-Router-7-Anwendung. Enthält die Adminoberfläche und die gesamte HTTP-Schicht. API-Endpunkte sind als Resource-Routes unter `app/routes/api.*.ts` implementiert und müssen manuell in `app/routes.ts` registriert werden. Eine Route, die dort fehlt, liefert in der Produktion einen 500-Fehler.
- **`packages/backend`** — Domänenlogik, Persistenz und Worker. Enthält **keine eigene HTTP-Schicht** — alle API-Endpunkte liegen im Frontend-Paket.

## In-Process-Worker

`packages/backend/src/worker.ts` läuft im selben Prozess wie der Webserver.

Der Worker besteht aus zwei unabhängigen Loops:

- **Mail-Job-Loop**: ruft in Intervallen von `MAILER_WORKER_INTERVAL_MS` Millisekunden (Default: 2 500 ms) `processDueJobs()` aus `service.ts` auf und verarbeitet fällige Jobs in der Queue.
- **Retention-Loop**: ruft in Intervallen von `MAILER_RETENTION_INTERVAL_MS` Millisekunden (Default: 3 600 000 ms) `runRetention()` aus `service.ts` auf und bereinigt abgelaufene Datensätze.

**Bootstrap**: Der Worker startet über `startWorkerLoop()`, das von `ensureRuntimeStarted()` in `packages/frontend/app/lib/server/bootstrap.server.ts` beim ersten Request aufgerufen wird.

**Graceful Shutdown**: Bei SIGTERM oder SIGINT stoppt der Worker neue Ticks und wartet bis zu `MAILER_SHUTDOWN_TIMEOUT_MS` Millisekunden (Default: 10 000 ms) auf den laufenden Tick. Danach wird die Datenbankverbindung geschlossen. Sobald der Shutdown begonnen hat, übernimmt der laufende Tick keine weiteren Jobs mehr: Ein bereits übernommener Job wird noch versendet, alle noch nicht übernommenen fälligen Jobs (auch solche mit geplantem Retry) bleiben in der Queue und werden nach dem nächsten Start verarbeitet.

**Handoff-Marker**: Die interne Spalte `mail_jobs.handoff_started_at` (nicht Teil der API) setzt der Worker unmittelbar vor der Übergabe der Nachricht an `sendMail`, gebunden an den Claim des jeweiligen Versuchs. Sie wird bei jedem Verlassen von `processing`, beim manuellen Retry und bei einem neuen Claim geleert. Finale Schreibzugriffe nach dem Versand sind auf diesen Versuch beschränkt.

**Startup-Reclaim**: Beim Start behandelt `reclaimStuckProcessingJobs` Jobs, die sich noch im Zustand `processing` befinden – ein Schutz gegen Verluste nach einem harten Shutdown zwischen Job-Claim und finalem Statuswechsel:

- Ohne Marker (die Übergabe an SMTP hatte nicht begonnen) wandert der Job zurück nach `queued`.
- Mit Marker (die Übergabe wurde unterbrochen, die Zustellung ist unklar) wird der Job nicht automatisch erneut versendet, sondern auf `delivery_uncertain` mit `errorCode: "handoff_interrupted"`, `errorCategory: "unknown"` und `errorPermanent: false` gesetzt; `retryCount` bleibt unverändert. Der Worker protokolliert die Anzahl der erneut eingereihten und der unsicheren Jobs.

**Per-Tick-Reaper**: `reapTimedOutProcessingJobs` behandelt Jobs, die länger als `MAILER_PROCESSING_TIMEOUT_MS` in `processing` hängen, nach derselben Regel: ohne Marker `retry_scheduled`, mit Marker `delivery_uncertain` mit `handoff_interrupted`.

**Späte Ergebnisse**: Trifft das Ergebnis eines Versands erst ein, nachdem ein Recovery-Pfad den Job bereits eingeordnet hat, ergänzt es nur einen `job_events`-Eintrag (`lateOutcome`). Einzige Ausnahme ist ein später Erfolg: Er setzt einen `delivery_uncertain`-Job auf `sent`.

**Manueller Retry**: Ein `delivery_uncertain`-Job mit `handoff_interrupted` lässt sich unverändert über `POST /api/v1/jobs/:jobId/retry` bzw. „Erneut versuchen“ im Dashboard erneut versenden. Das Dashboard weist darauf hin, dass die Nachricht möglicherweise bereits zugestellt wurde.

**Reichweite der Garantie**: Der Marker deckt Prozessabbrüche, OOM-Kills und Drain-Timeouts beim Graceful Shutdown ab. Mehrdeutige Transportfehler nach der Übergabe (etwa `ETIMEDOUT` während `DATA`) behalten die bisherige Klassifizierung. Bei einem Absturz des Betriebssystems oder Stromausfall kann das Commit des Markers wegen `journal_mode = WAL` mit `synchronous = NORMAL` zurückgerollt werden; dann ist weiterhin ein einzelnes Duplikat möglich.

## DB-Layer

`packages/backend/src/db.ts` — SQLite über `better-sqlite3`.

**Pfad**: Die Umgebungsvariable `MAILER_DB_PATH` legt den Datenbankpfad fest. In der lokalen Entwicklung ohne Konfiguration wird `tmp/mailer.sqlite` im Arbeitsverzeichnis verwendet. Außerhalb der lokalen Entwicklung ist `MAILER_DB_PATH` Pflicht.

**Verbindungs-Härtung**:

| PRAGMA         | Wert     | Wirkung                                                     |
| -------------- | -------- | ----------------------------------------------------------- |
| `journal_mode` | `WAL`    | Write-Ahead-Log, bessere Nebenläufigkeit und Crash-Recovery |
| `busy_timeout` | `5000`   | Bis zu 5 Sekunden auf Lock warten statt sofort SQLITE_BUSY  |
| `synchronous`  | `NORMAL` | Empfohlene Durability-Stufe bei WAL                         |

**Migrationen**: Beim ersten Aufruf von `getDatabase()` werden ausstehende Migrationen automatisch bis zur aktuellen Schema-Version (13) angewendet. Kein externes Tool nötig.

**Haupttabellen**: `application_admins`, `applications`, `smtp_configs`, `application_admin_tokens`, `application_tokens`, `mail_jobs`, `job_events`, `audit_logs`, `api_request_failures`.

**Indizes auf `mail_jobs`**:

| Index                                   | Spalten                                                                 | Zweck                     |
| --------------------------------------- | ----------------------------------------------------------------------- | ------------------------- |
| `mail_jobs_status_created_at`           | `(status, created_at)` WHERE `deleted_at IS NULL`                       | Claim-Query, Queue-Zähler |
| `mail_jobs_status_updated_at`           | `(status, updated_at)` WHERE `deleted_at IS NULL`                       | Fehler-Metriken           |
| `mail_jobs_application_created_at`      | `(application_id, created_at)`                                          | Job-Listenendpunkte       |
| `mail_jobs_message_id`                  | `(message_id)`                                                          | Suche per Message-ID      |
| `mail_jobs_application_idempotency_key` | `(application_id, idempotency_key)` WHERE `idempotency_key IS NOT NULL` | Idempotenz-Deduplizierung |

**Kein Multi-Instanz-Betrieb**: SQLite unterstützt keinen gleichzeitigen Schreibzugriff aus mehreren Prozessen auf dieselbe Datei. Es darf immer nur eine Instanz laufen.

## Domänenkern

| Modul                  | Datei                        | Aufgabe                                                                                                         |
| ---------------------- | ---------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Dienste                | `src/service.ts`             | Jobs anlegen/verarbeiten, SMTP-Configs verwalten, Token-Logik, Send-/Retry-Logik                                |
| Anhang-Download        | `src/attachment-download.ts` | Lädt Anhänge per HTTPS-URL vor der Annahme herunter: Zielprüfung, gepinnte Adresse, Limits, Parallelitäts-Slots |
| Sicherheit             | `src/security.ts`            | AES-256-GCM für SMTP-Passwörter, JWT HS256, Token-Hashing (SHA-256)                                             |
| Typen                  | `src/types.ts`               | Zod-Schemas für alle öffentlichen Datenstrukturen                                                               |
| Metriken               | `src/metrics.ts`             | Datenbankgesundheit und Queue-Zähler für den `/metrics`-Endpunkt                                                |
| Strukturiertes Logging | `src/structured-log.ts`      | Ein JSON-Objekt pro Event auf stdout (`job_result`, `api_request_rejected`)                                     |
| Datenbank              | `src/db.ts`                  | SQLite-Verbindung, Migrationen                                                                                  |
| Umgebung               | `src/env.ts`                 | Parsen und Validieren aller Umgebungsvariablen, Fail-fast beim Start                                            |
| Worker                 | `src/worker.ts`              | Mail-Job- und Retention-Loop                                                                                    |
| OpenAPI                | `src/openapi/`               | Spec-Generator, Routen-Registry, Antwort-Schemas                                                                |

## Send-Flow

1. Client tauscht `client_id` und `client_secret` gegen ein kurzlebiges JWT: `POST /api/v1/token`.
2. Client sendet `POST /api/v1/send` mit `Authorization: Bearer <jwt>`. Jeder Anhang trägt genau eine Quelle: `contentBase64` oder `url`.
3. Enthält die Anfrage `url`-Anhänge, lädt `submitMail()` in `service.ts` sie über `attachment-download.ts` herunter, bevor der Job entsteht. Das gilt in beiden Modi. Ein bereits vorhandener Job zum selben `idempotencyKey` wird ohne Download zurückgegeben. Schlägt ein Download fehl, entsteht kein Job; die Route bildet den Fehler auf `400`, `413`, `429`, `502` oder `504` ab.
4. Der Job wird mit den heruntergeladenen Inhalten in `mail_jobs` eingereiht (Modus `queued`) oder direkt zugestellt (Modus `direct`).
5. Der Worker ruft `processDueJobs()` auf und sendet die Mail per SMTP.
6. Status lässt sich über `GET /api/v1/jobs/:jobId` abfragen.

### Anhänge per URL

`src/attachment-download.ts` ist für das Auflösen von `url`-Anhängen zuständig: Zielprüfung, Download, Redirects, Größen- und Zeitlimits sowie die Begrenzung paralleler Downloads. Die Anhänge stehen danach als Base64-Inhalt im Job.

- **Der Worker lädt nie nach.** Der Download findet ausschließlich vor der Annahme statt. SMTP-Retries und manuelle Retries verwenden die gespeicherte Kopie, auch wenn die URL inzwischen abgelaufen ist. Ein Worker-Tick enthält dadurch keine ausgehenden Aufrufe an beliebige Hosts.
- **Gepinnte Adresse (SSRF-Grenze).** Die URL und jedes Redirect-Ziel müssen HTTPS auf Port 443 ohne Zugangsdaten sein. Der Hostname wird aufgelöst, alle Antworten müssen öffentlich sein (nur globale Unicast-Adressen; ein verbotener Treffer verwirft den Hop), und die Verbindung geht an genau diese geprüfte Adresse, mit dem Hostnamen als SNI und für die Zertifikatsprüfung. Eine zweite Namensauflösung kann das Ziel nicht mehr ändern. Jeder Redirect durchläuft dieselbe Prüfung, erlaubt sind höchstens 3 je Anhang; Hosts, die nur über NAT64 (`64:ff9b::/96`) erreichbar sind, werden abgelehnt.
- **Getrennt vom SMTP-Guard.** Diese Prüfung ist unabhängig von `assertSafeResolvedAddress()` in `service.ts`, das nur die SMTP-Ziele absichert. Beide Grenzen haben eigene Regeln und eigene Tests.
- **Limits.** Maximal 10 Anhänge, 5 MiB je Datei und 20 MiB gesamt (Base64 und Downloads zusammen), eine gemeinsame Frist von 10 s je Anfrage, höchstens 4 gleichzeitige URL-Anfragen je Serverprozess und 2 je Anwendung. Ist die Kapazität erschöpft, antwortet die Route mit `429` und `Retry-After: 10`.
- **Autorisierung.** Sie wird zu Beginn der Anfrage geprüft. Wird das Token während des Downloads widerrufen oder gelöscht, läuft die begonnene Anfrage zu Ende.
- **Fehler.** `AttachmentDownloadError` trägt nur einen festen Code und den Anhang-Index, nie die URL, da sie vorsignierte Parameter enthalten kann. Antwort, Log und Fehlerprotokoll enthalten die URL deshalb nicht.

## Auth und Scopes

Alle `/api/v1/*`-Endpunkte außer `POST /api/v1/token` erfordern ein JWT Bearer Token.

| Scope                | Bedeutung                                                 |
| -------------------- | --------------------------------------------------------- |
| `send`               | Mail einreihen oder direkt senden                         |
| `readStatus`         | Job-Status-Metadaten lesen                                |
| `readConfig`         | SMTP-Konfiguration lesen (ohne Zugangsdaten)              |
| `validate`           | SMTP-Konfiguration validieren                             |
| `manageTokens`       | Token anlegen, rotieren, widerrufen                       |
| `manageApplications` | Anwendungen, SMTP-Configs und Queue-Operationen verwalten |

Die System-Admin-Oberfläche verwendet eine Session-basierte Anmeldung über Pocket ID (OIDC).

Die vollständige API-Beschreibung mit Request-/Response-Schemata steht in `LLMs.txt` (API-Semantik für Integrierende) und in der generierten OpenAPI-Spezifikation `packages/backend/openapi.json` (OpenAPI 3.1, 25 Operationen).

### Begriffe im Dashboard

Eine **Anwendung** im Dashboard bündelt Versandprofile und entspricht dem API-Objekt `ApplicationAdmin`. Jedes **Versandprofil** entspricht einer `Application` mit eigener SMTP-Konfiguration und eigenen Versand-Tokens. Ein einzelnes Profil für eine einfach eingerichtete Anwendung ist direkt über die Reiter der Anwendung erreichbar. Bei mehreren Profilen oder Einrichtung per API zeigt das Dashboard die Profile und Verwaltungs-Tokens innerhalb der Anwendung.
