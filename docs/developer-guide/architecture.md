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

**Migrationen**: Beim ersten Aufruf von `getDatabase()` werden ausstehende Migrationen automatisch bis zur aktuellen Schema-Version (14) angewendet. Kein externes Tool nötig. Version 14 fügt die nullable Spalte `mail_jobs.scheduled_at` hinzu (früheste Zustellzeit als UTC-Text mit Millisekunden); bestehende Jobs behalten `NULL` und bleiben wie bisher sofort zustellbar. `next_retry_at` bleibt das unabhängige Retry-Gate.

**Haupttabellen**: `application_admins`, `applications`, `smtp_configs`, `application_admin_tokens`, `application_tokens`, `mail_jobs`, `job_events`, `audit_logs`, `api_request_failures`.

**Indizes auf `mail_jobs`**:

| Index                                   | Spalten                                                                                        | Zweck                                                            |
| --------------------------------------- | ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `mail_jobs_status_created_at`           | `(status, created_at)` WHERE `deleted_at IS NULL`                                              | Statusfilter nach Anlagezeit (Präfix von `mail_jobs_due_lookup`) |
| `mail_jobs_due_lookup`                  | `(status, created_at, scheduled_at, next_retry_at, id, deleted_at)` WHERE `deleted_at IS NULL` | Claim-Query, Queue-Zähler, älteste wartende Mail (abdeckend)     |
| `mail_jobs_status_updated_at`           | `(status, updated_at)` WHERE `deleted_at IS NULL`                                              | Fehler-Metriken                                                  |
| `mail_jobs_application_created_at`      | `(application_id, created_at)`                                                                 | Job-Listenendpunkte                                              |
| `mail_jobs_message_id`                  | `(message_id)`                                                                                 | Suche per Message-ID                                             |
| `mail_jobs_application_idempotency_key` | `(application_id, idempotency_key)` WHERE `idempotency_key IS NOT NULL`                        | Idempotenz-Deduplizierung                                        |

**Kein Multi-Instanz-Betrieb**: SQLite unterstützt keinen gleichzeitigen Schreibzugriff aus mehreren Prozessen auf dieselbe Datei. Es darf immer nur eine Instanz laufen.

## Domänenkern

| Modul                  | Datei                   | Aufgabe                                                                          |
| ---------------------- | ----------------------- | -------------------------------------------------------------------------------- |
| Dienste                | `src/service.ts`        | Jobs anlegen/verarbeiten, SMTP-Configs verwalten, Token-Logik, Send-/Retry-Logik |
| Sicherheit             | `src/security.ts`       | AES-256-GCM für SMTP-Passwörter, JWT HS256, Token-Hashing (SHA-256)              |
| Typen                  | `src/types.ts`          | Zod-Schemas für alle öffentlichen Datenstrukturen                                |
| Metriken               | `src/metrics.ts`        | Datenbankgesundheit und Queue-Zähler für den `/metrics`-Endpunkt                 |
| Strukturiertes Logging | `src/structured-log.ts` | Ein JSON-Objekt pro Event auf stdout (`job_result`, `api_request_rejected`)      |
| Datenbank              | `src/db.ts`             | SQLite-Verbindung, Migrationen                                                   |
| Umgebung               | `src/env.ts`            | Parsen und Validieren aller Umgebungsvariablen, Fail-fast beim Start             |
| Worker                 | `src/worker.ts`         | Mail-Job- und Retention-Loop                                                     |
| OpenAPI                | `src/openapi/`          | Spec-Generator, Routen-Registry, Antwort-Schemas                                 |

## Send-Flow

1. Client tauscht `client_id` und `client_secret` gegen ein kurzlebiges JWT: `POST /api/v1/token`.
2. Client sendet `POST /api/v1/send` mit `Authorization: Bearer <jwt>`.
3. Der Job wird in `mail_jobs` eingereiht (Modus `queued`) oder direkt zugestellt (Modus `direct`).
4. Der Worker ruft `processDueJobs()` auf und sendet die Mail per SMTP.
5. Status lässt sich über `GET /api/v1/jobs/:jobId` abfragen.

### Geplanter Versand (`scheduledAt`)

`POST /api/v1/send` akzeptiert optional `scheduledAt` (RFC 3339 mit expliziter Zeitzone, höchstens 365 Tage in der Zukunft). Der Wert wird auf UTC mit Millisekunden normalisiert und in `mail_jobs.scheduled_at` gespeichert. Der Zeitpunkt ist eine frühestmögliche Zustellzeit, keine Zeitgarantie.

- **Nur Queue:** `scheduledAt` mit `direct` liefert HTTP 400. Ein Zeitpunkt in der Vergangenheit ist gültig; der Job ist dann sofort zustellbar.
- **Claim-Gate:** `isJobDueConditionSql` prüft `scheduled_at IS NULL OR scheduled_at <= ?` zusätzlich zum Retry-Gate (`next_retry_at`). Beide Claim-Pfade (`claimNextDueJob`, `claimJobById`) nutzen dieselbe Bedingung und denselben Zeitpunkt. Ein `retry_scheduled`-Job muss beide Gates erfüllen.
- **Ändern und Abbrechen:** `PATCH /api/v1/jobs/:jobId/schedule` (`rescheduleJob`) und `POST /api/v1/jobs/:jobId/cancel` (`cancelScheduledJob`) schreiben bedingt in SQLite. Eigentümer, vorhandener Zeitplan, nicht gelöschte Zeile und Status `queued`, `paused` oder `retry_scheduled` sind Teil des `UPDATE`. Gewinnt der Worker den Claim zuerst, ändert sich nichts und es entstehen weder Event noch Audit-Eintrag (HTTP 409). Das Umplanen schreibt das Event mit `{ rescheduled: true, previousScheduledAt, scheduledAt }` und die Audit-Aktion `mail_job.rescheduled`. Das Abbrechen setzt den Job auf `cancelled` mit `deleted_at`, gibt den Idempotenzschlüssel frei, leert `html`, `text_body`, `headers_json` und `attachments_json` und schreibt das Event `cancelled` mit `{ deleted: true, scheduleCancelled: true }` sowie die Audit-Aktion `mail_job.schedule_cancelled`.
- **Admin-DELETE:** `DELETE /api/v1/jobs/:jobId` behält die Inhalte, ist aber ebenfalls ein bedingter Schreibvorgang und löscht keinen bereits geclaimten Job (409).
- **Idempotenz:** Ein Replay mit vorhandenem Schlüssel gibt den bestehenden Job zurück und ändert den Zeitplan nie. Ein `direct`-Replay, der auf einen Job mit `scheduledAt` trifft, sendet nie inline (HTTP 200 wenn bereits `sent`, sonst 409), auch nicht nach Ablauf des Zeitpunkts.
- **Metriken:** Noch nicht fällige `queued`-Jobs zählt `/metrics` unter `queue.scheduled`, nicht unter `queue.queued` und nicht in `oldest_pending_at` (siehe [Health und Metrics](../health-and-metrics-relanto.md)).

#### Rollback unter Schema-Version 14

Ältere Versionen kennen `scheduled_at` nicht, ignorieren die Spalte und senden jeden `queued`-Job sofort. Der Worker startet im Webserver bei der ersten Anfrage und lässt sich nicht getrennt abschalten. Ein Rollback unter Version 14 läuft deshalb in dieser Reihenfolge; ohne sie ist ein Rollback nicht unterstützt:

1. Clients daran hindern, Mails mit `scheduledAt` einzureichen oder umzuplanen, oder den gesamten Sendeverkehr sperren.
2. Alle Jobs mit `scheduled_at` nach dem aktuellen Zeitpunkt im Status `queued` oder `retry_scheduled` pausieren (`POST /api/v1/jobs/:jobId/pause`) und ihre IDs notieren. Der ältere Worker claimt `paused`-Jobs nie.
3. Die ältere Version ausrollen.
4. Clients weiterhin keine Anfragen mit `scheduledAt` senden lassen, bis wieder auf die neue Version aktualisiert wird.
5. Auf die neue Version aktualisieren und genau die notierten IDs wieder fortsetzen (`POST /api/v1/jobs/:jobId/resume`).

## Auth und Scopes

Alle `/api/v1/*`-Endpunkte außer `POST /api/v1/token` erfordern ein JWT Bearer Token.

| Scope                | Bedeutung                                                                                                                                |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `send`               | Mail einreihen oder direkt senden; Zeitplan eigener ausstehender Jobs ändern (`PATCH …/schedule`) oder diese abbrechen (`POST …/cancel`) |
| `readStatus`         | Job-Status-Metadaten lesen                                                                                                               |
| `readConfig`         | SMTP-Konfiguration lesen (ohne Zugangsdaten)                                                                                             |
| `validate`           | SMTP-Konfiguration validieren                                                                                                            |
| `manageTokens`       | Token anlegen, rotieren, widerrufen                                                                                                      |
| `manageApplications` | Anwendungen, SMTP-Configs und Queue-Operationen verwalten                                                                                |

Die System-Admin-Oberfläche verwendet eine Session-basierte Anmeldung über Pocket ID (OIDC).

**Neue Befugnisse für `send`:** Bereits ausgestellte Tokens mit dem Scope `send` erhalten beim Deployment ohne Opt-in das Recht, den Zeitplan der Jobs ihrer eigenen Anwendung zu ändern und diese abzubrechen. Beide Operationen setzen ein Anwendungs-Token mit passender Eigentümer-Anwendung voraus. System-Admin-Sitzungen, Application-Admin-Tokens, fremde Jobs und Dashboard-Testjobs erhalten HTTP 403. Die Antwort des Umplanens enthält nur `jobId` und `scheduledAt`; den Job-Status liefert weiterhin nur `readStatus`.

**Token-Widerruf stoppt keine geplanten Jobs:** Ein widerrufenes Token verhindert neue Anfragen, aber bereits eingereihte Jobs bleiben in der Queue und werden zum geplanten Zeitpunkt gesendet. Das ist beabsichtigt. Nach einem Widerruf die ausstehenden Jobs der Anwendung (`queued`, `paused`, `retry_scheduled` mit `scheduledAt`) prüfen und unerwünschte separat abbrechen, mit einem gültigen `send`-Token derselben Anwendung (`POST …/cancel`, leert auch die Inhalte) oder per `DELETE /api/v1/jobs/:jobId` mit `manageApplications`.

Die vollständige API-Beschreibung mit Request-/Response-Schemata steht in `LLMs.txt` (API-Semantik für Integrierende) und in der generierten OpenAPI-Spezifikation `packages/backend/openapi.json` (OpenAPI 3.1, 29 Operationen).

### Begriffe im Dashboard

Eine **Anwendung** im Dashboard bündelt Versandprofile und entspricht dem API-Objekt `ApplicationAdmin`. Jedes **Versandprofil** entspricht einer `Application` mit eigener SMTP-Konfiguration und eigenen Versand-Tokens. Ein einzelnes Profil für eine einfach eingerichtete Anwendung ist direkt über die Reiter der Anwendung erreichbar. Bei mehreren Profilen oder Einrichtung per API zeigt das Dashboard die Profile und Verwaltungs-Tokens innerhalb der Anwendung.
