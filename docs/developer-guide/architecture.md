# Architektur

Dieser Überblick richtet sich an Entwicklerinnen und Entwickler, die am Projekt mitarbeiten. Er beschreibt das Monorepo-Layout, den In-Process-Worker, den Datenbank-Layer, den Domänenkern, den Send-Flow samt strukturierter Adressierung, den Cutover auf die Version mit strukturierten Empfängern sowie das Auth-Modell.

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

Bei strukturierten Jobs (siehe [Strukturierte Adressierung](#strukturierte-adressierung)) schreibt der Worker im selben Schritt eine Versuchsidentität (`delivery_attempt_id`) und den Umschlag des Versuchs (`delivery_attempt_recipients_json`). Beide Werte bleiben nach einer Unterbrechung erhalten, damit sich ein spätes Ergebnis genau diesem Versuch zuordnen lässt. Sie werden bei einem finalen Statuswechsel, beim manuellen Retry und beim Löschen geleert.

**Startup-Reclaim**: Beim Start behandelt `reclaimStuckProcessingJobs` Jobs, die sich noch im Zustand `processing` befinden – ein Schutz gegen Verluste nach einem harten Shutdown zwischen Job-Claim und finalem Statuswechsel:

- Ohne Marker (die Übergabe an SMTP hatte nicht begonnen) wandert der Job zurück nach `queued`.
- Mit Marker (die Übergabe wurde unterbrochen, die Zustellung ist unklar) wird der Job nicht automatisch erneut versendet, sondern auf `delivery_uncertain` mit `errorCode: "handoff_interrupted"`, `errorCategory: "unknown"` und `errorPermanent: false` gesetzt; `retryCount` bleibt unverändert. Der Worker protokolliert die Anzahl der erneut eingereihten und der unsicheren Jobs. Bei einem strukturierten Job markiert die Recovery nur die Empfänger des unterbrochenen Umschlags als `uncertain`; bereits erfasste Annahmen und Ablehnungen bleiben unverändert.

**Per-Tick-Reaper**: `reapTimedOutProcessingJobs` behandelt Jobs, die länger als `MAILER_PROCESSING_TIMEOUT_MS` in `processing` hängen, nach derselben Regel: ohne Marker `retry_scheduled`, mit Marker `delivery_uncertain` mit `handoff_interrupted`.

**Späte Ergebnisse**: Trifft das Ergebnis eines Versands erst ein, nachdem ein Recovery-Pfad den Job bereits eingeordnet hat, ergänzt es nur einen `job_events`-Eintrag (`lateOutcome`). Einzige Ausnahme ist ein später Erfolg: Er setzt einen `delivery_uncertain`-Job auf `sent`.

Bei strukturierten Jobs gilt eine andere Regel, weil ein Versuch mehrere Empfänger mit unterschiedlichen Ergebnissen betreffen kann. Ein spätes Ergebnis wird nur übernommen, solange derselbe Versuch (`delivery_attempt_id`) den nicht gelöschten Job noch besitzt. Dann werden alle Empfängerergebnisse zusammengeführt, ein bereits erfasstes `accepted` bleibt unverändert. Der Job wird nur `sent`, wenn danach jeder Empfänger `accepted` ist. Andernfalls bleibt er `delivery_uncertain` und erhält keinen automatischen Retry; noch `pending` oder `deferred` Empfänger werden `exhausted`. Ein manueller Retry löscht die Versuchsidentität und macht ein später eintreffendes Ergebnis des alten Versuchs damit ungültig: Es hinterlässt nur noch einen `lateOutcome`-Eintrag ohne Adressen und ohne Providertext.

**Manueller Retry**: Ein `delivery_uncertain`-Job mit `handoff_interrupted` lässt sich unverändert über `POST /api/v1/jobs/:jobId/retry` bzw. „Erneut versuchen“ im Dashboard erneut versenden. Das Dashboard weist darauf hin, dass die Nachricht möglicherweise bereits zugestellt wurde. Bei einem strukturierten Job setzt der manuelle Retry alle nicht angenommenen Empfänger (auch `rejected`, `uncertain` und `exhausted`) wieder auf `pending` und setzt `retryCount` auf 0. Empfänger mit `accepted` bleiben ausgeschlossen. Für Empfänger mit `uncertain` kann der Retry ein Duplikat erzeugen. Sind die gespeicherten Empfängerdaten nicht lesbar, lehnt der Retry mit HTTP 409 ab.

**Reichweite der Garantie**: Der Marker deckt Prozessabbrüche, OOM-Kills und Drain-Timeouts beim Graceful Shutdown ab. Mehrdeutige Transportfehler nach der Übergabe (etwa `ETIMEDOUT` während `DATA`) behalten bei Jobs mit skalarem `to` die bisherige Klassifizierung. Bei strukturierten Jobs wird ein mehrdeutiges Ergebnis nach angenommenem `DATA` (fehlende Schlussantwort, Verbindungsabbruch, auch `command: "CONN"`) zu `uncertain` für alle Empfänger des Umschlags, die kein eigenes Ergebnis haben. Der Job wird dann `delivery_uncertain` mit `errorCode: "handoff_interrupted"`, ohne automatischen Retry. Ein zweites aufgelöstes SMTP-Ziel wird nur nach einem Netzwerkfehler versucht, der nachweislich vor der Annahme von `DATA` auftrat, etwa bei abgelehnter Verbindung oder bei Verbindungs- oder Greeting-Timeout. TLS- und Authentifizierungsfehler beenden den Versuch ohne Wechsel des Ziels. Bei einem Absturz des Betriebssystems oder Stromausfall kann das Commit des Markers wegen `journal_mode = WAL` mit `synchronous = NORMAL` zurückgerollt werden; dann ist weiterhin ein einzelnes Duplikat möglich.

## DB-Layer

`packages/backend/src/db.ts` — SQLite über `better-sqlite3`.

**Pfad**: Die Umgebungsvariable `MAILER_DB_PATH` legt den Datenbankpfad fest. In der lokalen Entwicklung ohne Konfiguration wird `tmp/mailer.sqlite` im Arbeitsverzeichnis verwendet. Außerhalb der lokalen Entwicklung ist `MAILER_DB_PATH` Pflicht.

**Verbindungs-Härtung**:

| PRAGMA         | Wert     | Wirkung                                                     |
| -------------- | -------- | ----------------------------------------------------------- |
| `journal_mode` | `WAL`    | Write-Ahead-Log, bessere Nebenläufigkeit und Crash-Recovery |
| `busy_timeout` | `5000`   | Bis zu 5 Sekunden auf Lock warten statt sofort SQLITE_BUSY  |
| `synchronous`  | `NORMAL` | Empfohlene Durability-Stufe bei WAL                         |

**Migrationen**: Beim ersten Aufruf von `getDatabase()` werden ausstehende Migrationen automatisch bis zur aktuellen Schema-Version (15) angewendet. Kein externes Tool nötig. Version 15 fügt die nullable Spalte `mail_jobs.scheduled_at` hinzu (früheste Zustellzeit als UTC-Text mit Millisekunden); bestehende Jobs behalten `NULL` und bleiben wie bisher sofort zustellbar. `next_retry_at` bleibt das unabhängige Retry-Gate.

**Haupttabellen**: `application_admins`, `applications`, `smtp_configs`, `application_admin_tokens`, `application_tokens`, `mail_jobs`, `job_events`, `audit_logs`, `api_request_failures`.

**Schema-Version 14**: Die Migration ergänzt vier nullable Textspalten in `mail_jobs`. Keine der Spalten ist Teil der Job-Views; Empfängerergebnisse erscheinen nur in den Delivery-Status-Antworten.

| Spalte                             | Inhalt                                                                                                                      |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `addressing_json`                  | Sichtbare `to`- und `cc`-Listen sowie `replyTo` für die generierten Header, dazu die Anzahl der Blindempfänger als Prüfwert |
| `recipient_outcomes_json`          | Rolle, Adresse und Ergebnis jedes Umschlagempfängers, bei Ablehnung oder Zurückstellung der SMTP-Code                       |
| `delivery_attempt_id`              | Identität des Versuchs, dem die laufende oder zuletzt unterbrochene SMTP-Übergabe gehört                                    |
| `delivery_attempt_recipients_json` | Umschlag dieses Versuchs                                                                                                    |

Skalare und ältere Jobs behalten in allen vier Spalten `NULL` und lesen ihren einzigen Empfänger weiter aus `to_address`. Bei strukturierten Jobs enthält `to_address` nur die erste `to`-Adresse als Projektion für bestehende Job-Views.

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

| Modul                  | Datei                          | Aufgabe                                                                                                         |
| ---------------------- | ------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| Dienste                | `src/service.ts`               | Jobs anlegen/verarbeiten, SMTP-Configs verwalten, Token-Logik, Send-/Retry-Logik                                |
| Anhang-Download        | `src/attachment-download.ts`   | Lädt Anhänge per HTTPS-URL vor der Annahme herunter: Zielprüfung, gepinnte Adresse, Limits, Parallelitäts-Slots |
| Empfänger              | `src/recipients.ts`            | Strukturierte Adressierung normalisieren, Empfängerergebnisse speichern, lesen und zusammenführen               |
| SMTP-Evidenz           | `src/smtp-evidence.ts`         | SMTP-Transaktionslog auf Phasen und Antwortcodes reduzieren, Ergebnis je Empfänger klassifizieren               |
| Sicherheit             | `src/security.ts`              | AES-256-GCM für SMTP-Passwörter, JWT HS256, Token-Hashing (SHA-256)                                             |
| Typen                  | `src/types.ts`                 | Zod-Schemas für alle öffentlichen Datenstrukturen                                                               |
| Metriken               | `src/metrics.ts`               | Datenbankgesundheit und Queue-Zähler für den `/metrics`-Endpunkt                                                |
| Strukturiertes Logging | `src/structured-log.ts`        | Ein JSON-Objekt pro Event auf stdout (`job_result`, `api_request_rejected`, `html_conversion_failed`)           |
| Absender-DNS-Prüfung   | `src/dashboard-sender-dns*.ts` | Prüft SPF, DMARC und DKIM (TXT-Records) der Absenderdomain eines Versandprofils                                 |
| Datenbank              | `src/db.ts`                    | SQLite-Verbindung, Migrationen                                                                                  |
| Umgebung               | `src/env.ts`                   | Parsen und Validieren aller Umgebungsvariablen, Fail-fast beim Start                                            |
| Worker                 | `src/worker.ts`                | Mail-Job- und Retention-Loop                                                                                    |
| OpenAPI                | `src/openapi/`                 | Spec-Generator, Routen-Registry, Antwort-Schemas                                                                |

## Send-Flow

1. Client tauscht `client_id` und `client_secret` gegen ein kurzlebiges JWT: `POST /api/v1/token`.
2. Client sendet `POST /api/v1/send` mit `Authorization: Bearer <jwt>`. Jeder Anhang trägt genau eine Quelle: `contentBase64` oder `url`.
3. Enthält die Anfrage `url`-Anhänge, lädt `submitMail()` in `service.ts` sie über `attachment-download.ts` herunter, bevor der Job entsteht. Das gilt in beiden Modi. Ein bereits vorhandener Job zum selben `idempotencyKey` wird ohne Download zurückgegeben. Schlägt ein Download fehl, entsteht kein Job; die Route bildet den Fehler auf `400`, `413`, `429`, `502` oder `504` ab.
4. Fehlt `text`, leitet `service.ts` den Klartext beim Anlegen des Jobs lokal aus `html` ab (`src/html-to-plain-text.ts`), bei `url`-Anhängen also erst nach dem Download. Bei einem wiederholten `idempotencyKey` entfällt die Ableitung, und der ursprüngliche Job wird zurückgegeben. Schlägt die Ableitung fehl, endet die Anfrage mit HTTP 400 am Pfad `text`, ohne dass ein Job entsteht.
5. Der Job wird mit den heruntergeladenen Inhalten und dem endgültigen `text` in `mail_jobs` eingereiht (Modus `queued`) oder direkt zugestellt (Modus `direct`). Jeder Zustellversuch sendet denselben gespeicherten Text.
6. Der Worker ruft `processDueJobs()` auf und sendet die Mail per SMTP.
7. Status lässt sich über `GET /api/v1/jobs/:jobId` abfragen. Empfängerergebnisse liefern `GET /api/v1/jobs/:jobId/delivery-status` und `POST /api/v1/jobs/delivery-status`.

### Anhänge per URL

`src/attachment-download.ts` ist für das Auflösen von `url`-Anhängen zuständig: Zielprüfung, Download, Redirects, Größen- und Zeitlimits sowie die Begrenzung paralleler Downloads. Die Anhänge stehen danach als Base64-Inhalt im Job.

- **Der Worker lädt nie nach.** Der Download findet ausschließlich vor der Annahme statt. SMTP-Retries und manuelle Retries verwenden die gespeicherte Kopie, auch wenn die URL inzwischen abgelaufen ist. Ein Worker-Tick enthält dadurch keine ausgehenden Aufrufe an beliebige Hosts.
- **Gepinnte Adresse (SSRF-Grenze).** Die URL und jedes Redirect-Ziel müssen HTTPS auf Port 443 ohne Zugangsdaten sein. Der Hostname wird aufgelöst, alle Antworten müssen öffentlich sein (nur globale Unicast-Adressen; ein verbotener Treffer verwirft den Hop), und die Verbindung geht an genau diese geprüfte Adresse, mit dem Hostnamen als SNI und für die Zertifikatsprüfung. Eine zweite Namensauflösung kann das Ziel nicht mehr ändern. Jeder Redirect durchläuft dieselbe Prüfung, erlaubt sind höchstens 3 je Anhang; Hosts, die nur über NAT64 (`64:ff9b::/96`) erreichbar sind, werden abgelehnt.
- **Getrennt vom SMTP-Guard.** Diese Prüfung ist unabhängig von `assertSafeResolvedAddress()` in `service.ts`, das nur die SMTP-Ziele absichert. Beide Grenzen haben eigene Regeln und eigene Tests.
- **Limits.** Maximal 10 Anhänge, 5 MiB je Datei und 20 MiB gesamt (Base64 und Downloads zusammen), eine gemeinsame Frist von 10 s je Anfrage, höchstens 4 gleichzeitige URL-Anfragen je Serverprozess und 2 je Anwendung. Ist die Kapazität erschöpft, antwortet die Route mit `429` und `Retry-After: 10`.
- **Autorisierung.** Sie wird zu Beginn der Anfrage geprüft. Wird das Token während des Downloads widerrufen oder gelöscht, läuft die begonnene Anfrage zu Ende.
- **Fehler.** `AttachmentDownloadError` trägt nur einen festen Code und den Anhang-Index, nie die URL, da sie vorsignierte Parameter enthalten kann. Antwort, Log und Fehlerprotokoll enthalten die URL deshalb nicht.

### Strukturierte Adressierung

Ein Request ist strukturiert, sobald `to` eine Liste ist oder `cc`, `bcc` oder `replyTo` vorkommen (`usesStructuredAddressing` in `types.ts`, auch bei leeren Listen). Alle anderen Requests behalten den skalaren Pfad unverändert.

**Validierung und Normalisierung**: `to`, `cc` und `bcc` zusammen dürfen höchstens 100 übermittelte Einträge enthalten; die Prüfung läuft vor der Deduplizierung. Ein `bcc`-Eintrag, der auch in `to` oder `cc` steht, wird ohne Beachtung der Groß- und Kleinschreibung abgelehnt. Absender und `replyTo` sind als Blindkopie erlaubt. Zeilenumbrüche in Adressen werden vor dem Trimmen abgelehnt. `createStructuredDelivery` entfernt Duplikate in der ursprünglichen Reihenfolge (lokaler Teil exakt, Domain ohne Beachtung der Groß- und Kleinschreibung); eine Adresse in `to` und `cc` bleibt in `to`. Eigene Header müssen gültige Feldnamen haben und dürfen weder `To`, `Cc`, `Bcc`, `Reply-To` noch `Resent-*` setzen (`isAllowedStructuredHeader`). Der Rate-Limit-Zähler zählt Requests, nicht Empfänger.

**Ein Job je Nachricht**: Der Job speichert die sichtbare Adressierung einmal und je Umschlagempfänger ein Ergebnis. Die sichtbaren Header (`To`, `Cc`, `Reply-To`) bleiben bei jedem Versuch gleich, auch bei einem Retry. Der SMTP-Umschlag enthält nur Empfänger im Zustand `pending` oder `deferred`; angenommene Empfänger kommen in keinem Retry mehr vor. `bcc` steht ausschließlich im Umschlag und nie in einem generierten Header. Beim Zusammenbauen filtert `buildStructuredMessage` die reservierten Header ein zweites Mal.

**Empfängerergebnisse**:

| Status      | Bedeutung                                                                                                                                     |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `pending`   | Noch nicht entschieden, für den nächsten Versuch vorgesehen                                                                                   |
| `accepted`  | Das Relay hat die Nachricht angenommen. Der Empfänger wird nie wieder angeschrieben                                                           |
| `deferred`  | Vorübergehend abgelehnt (4xx, Ablehnung ohne lesbaren Code oder 552, wenn derselbe Versuch andere Empfänger zuließ), automatisch wiederholbar |
| `rejected`  | Dauerhaft abgelehnt (5xx)                                                                                                                     |
| `uncertain` | Das Relay hat die Nachricht womöglich angenommen, die Schlussantwort fehlt                                                                    |
| `exhausted` | Die automatischen Versuche sind beendet, ohne dass das Relay diesen Empfänger dauerhaft abgelehnt hat                                         |

`accepted` beschreibt die Annahme durch das Relay, nicht die Zustellung in das Postfach. Fehlt die Antwort auf `RCPT TO`, weil der Versuch vorher scheitert (Verbindung, TLS, Authentifizierung, `MAIL FROM`), bleibt der Empfänger `pending`. Er wird `exhausted`, sobald der Fehler dauerhaft ist oder die automatischen Versuche enden; einen SMTP-Code erhält er dabei nicht.

**Aggregierter Job-Status** (`writeStructuredTransition`):

- Sind alle Empfänger `accepted`, wird der Job `sent`.
- Ist mindestens ein Empfänger `uncertain`, wird der Job `delivery_uncertain` mit `errorCode: "handoff_interrupted"` und erhält keinen automatischen Retry. Verbliebene `pending` und `deferred` Empfänger werden dabei `exhausted` (ein vorhandener SMTP-Code bleibt erhalten), weil kein automatischer Versuch mehr folgt.
- Bleiben `pending` oder `deferred` Empfänger übrig und ist das Limit von 5 automatischen Versuchen nicht erreicht, wird der Job `retry_scheduled` mit dem bestehenden Backoff.
- Sonst wird der Job `failed`; verbliebene `pending` und `deferred` Empfänger werden `exhausted`. Ein strukturierter Job endet nach ausgeschöpften Versuchen also in `failed`, nicht in `delivery_uncertain`. Hat das Relay mindestens einen Empfänger angenommen, meldet die Delivery-Status-API `permanently_failed`.

`lastError`, `errorCategory` und `errorCode` des Jobs sind feste, bereinigte Texte. `providerResponseCode` ist nur gesetzt, wenn kein Empfänger angenommen wurde und alle denselben SMTP-Code haben.

**SMTP-Evidenz** (`smtp-evidence.ts`): Für jeden Versuch sammelt ein eigener Logger mit `transactionLog` die Befehle und Antworten von Nodemailer und ordnet Antworten in Reihenfolge den Befehlen zu (auch bei PIPELINING). Der Collector behält nur Phase, Empfänger und numerischen Antwortcode. Daraus klassifizieren `classifySmtpSuccess` und `classifySmtpFailure` je Umschlagempfänger ein Ergebnis; fehlende oder widersprüchliche Angaben ergeben `uncertain`.

**Datenschutz**: Roh-Befehle, Antworttexte und Authentifizierungszeilen des SMTP-Dialogs werden nicht gespeichert, weil Antworttexte Blindempfänger nennen können. Providertexte erreichen weder Logs noch `job_events` noch allgemeine Job-Views; Logs und Events tragen nur Klassifikation, Fehlercode und numerischen Antwortcode. Die Empfängerergebnisse stehen ausschließlich in der Antwort eines direkten Versands und in den beiden Delivery-Status-Endpunkten, jeweils hinter den bestehenden Zugriffsprüfungen. Die Retention (`applyJobRetention`) entfernt nach `retain_error_details_days` die SMTP-Codes der Empfänger aus `recipient_outcomes_json`, zusammen mit den übrigen Fehlerdetails von `failed`- und `delivery_uncertain`-Jobs; die Empfängerstatus bleiben erhalten. Beim Löschen eines Jobs leert die Soft-Delete-Logik `addressing_json`, `recipient_outcomes_json` und die beiden Versuchsspalten, weil die Retention gelöschte Zeilen überspringt. Ein spätes Ergebnis legt diese Daten nicht wieder an.

**Beschädigte Daten**: Ein strukturierter Job, dessen gespeicherte Empfängerdaten nicht lesbar oder nicht konsistent sind, scheitert vor der SMTP-Übergabe mit `errorCode: "recipient_data_unreadable"`. Die Status-Views lassen `recipientOutcomes` weg, der manuelle Retry lehnt mit HTTP 409 ab.

### Geplanter Versand (`scheduledAt`)

`POST /api/v1/send` akzeptiert optional `scheduledAt` (RFC 3339 mit expliziter Zeitzone, höchstens 365 Tage in der Zukunft). Der Wert wird auf UTC mit Millisekunden normalisiert und in `mail_jobs.scheduled_at` gespeichert. Der Zeitpunkt ist eine frühestmögliche Zustellzeit, keine Zeitgarantie.

- **Nur Queue:** `scheduledAt` mit `direct` liefert HTTP 400. Ein Zeitpunkt in der Vergangenheit ist gültig; der Job ist dann sofort zustellbar.
- **Claim-Gate:** `isJobDueConditionSql` prüft `scheduled_at IS NULL OR scheduled_at <= ?` zusätzlich zum Retry-Gate (`next_retry_at`). Beide Claim-Pfade (`claimNextDueJob`, `claimJobById`) nutzen dieselbe Bedingung und denselben Zeitpunkt. Ein `retry_scheduled`-Job muss beide Gates erfüllen.
- **Ändern und Abbrechen:** `PATCH /api/v1/jobs/:jobId/schedule` (`rescheduleJob`) und `POST /api/v1/jobs/:jobId/cancel` (`cancelScheduledJob`) schreiben bedingt in SQLite. Eigentümer, vorhandener Zeitplan, nicht gelöschte Zeile und Status `queued`, `paused` oder `retry_scheduled` sind Teil des `UPDATE`. Gewinnt der Worker den Claim zuerst, ändert sich nichts und es entstehen weder Event noch Audit-Eintrag (HTTP 409). Das Umplanen schreibt das Event mit `{ rescheduled: true, previousScheduledAt, scheduledAt }` und die Audit-Aktion `mail_job.rescheduled`. Das Abbrechen setzt den Job auf `cancelled` mit `deleted_at`, gibt den Idempotenzschlüssel frei, leert `html`, `text_body`, `headers_json` und `attachments_json` und schreibt das Event `cancelled` mit `{ deleted: true, scheduleCancelled: true }` sowie die Audit-Aktion `mail_job.schedule_cancelled`.
- **Admin-DELETE:** `DELETE /api/v1/jobs/:jobId` behält die Inhalte, ist aber ebenfalls ein bedingter Schreibvorgang und löscht keinen bereits geclaimten Job (409).
- **Idempotenz:** Ein Replay mit vorhandenem Schlüssel gibt den bestehenden Job zurück und ändert den Zeitplan nie. Ein `direct`-Replay, der auf einen Job mit `scheduledAt` trifft, sendet nie inline (HTTP 200 wenn bereits `sent`, sonst 409), auch nicht nach Ablauf des Zeitpunkts.
- **Metriken:** Noch nicht fällige `queued`-Jobs zählt `/metrics` unter `queue.scheduled`, nicht unter `queue.queued` und nicht in `oldest_pending_at` (siehe [Health und Metrics](../health-and-metrics-relanto.md)).

#### Rollback unter Schema-Version 15

Ältere Versionen kennen `scheduled_at` nicht, ignorieren die Spalte und senden jeden `queued`-Job sofort. Der Worker startet im Webserver bei der ersten Anfrage und lässt sich nicht getrennt abschalten. Ein Rollback unter Version 15 läuft deshalb in dieser Reihenfolge; ohne sie ist ein Rollback nicht unterstützt:

1. Clients daran hindern, Mails mit `scheduledAt` einzureichen oder umzuplanen, oder den gesamten Sendeverkehr sperren.
2. Alle Jobs mit `scheduled_at` nach dem aktuellen Zeitpunkt im Status `queued` oder `retry_scheduled` pausieren (`POST /api/v1/jobs/:jobId/pause`) und ihre IDs notieren. Der ältere Worker claimt `paused`-Jobs nie.
3. Die ältere Version ausrollen.
4. Clients weiterhin keine Anfragen mit `scheduledAt` senden lassen, bis wieder auf die neue Version aktualisiert wird.
5. Auf die neue Version aktualisieren und genau die notierten IDs wieder fortsetzen (`POST /api/v1/jobs/:jobId/resume`).

## Cutover und Rollback

Es gibt keinen Feature-Schalter. Sobald ein Request mit strukturierter Adressierung angenommen wurde, enthält die Datenbank Jobs, die älterer Code nicht korrekt verarbeitet: Er liest nur `to_address` und sendet deshalb ausschließlich an den ersten Empfänger.

- **Cutover**: Alle alten Prozesse, die Jobs übernehmen oder versenden können, müssen vollständig gestoppt sein, bevor die neue Version startet. Das betrifft Worker und Webprozesse, weil direkte Sends inline im Webprozess laufen. Ein Rolling-Deployment mit überlappenden Versionen ist nicht zulässig. Zusammen mit dem Betrieb ohne Multi-Instanz (siehe [DB-Layer](#db-layer)) bleibt immer genau ein Prozess aktiv.
- **Rollback**: Nach dem Anlegen strukturierter Jobs ist die Migration nur vorwärts kompatibel. Ein Fehler wird mit einem Forward-Fix behoben, oder ein Snapshot aus der Zeit vor dem Upgrade wird wiederhergestellt. Im zweiten Fall müssen die seitdem versendeten Nachrichten anhand der Aufzeichnungen der Clients und der Relay-Protokolle abgeglichen werden, denn der Snapshot kennt weder diese Jobs noch ihre Empfängerergebnisse.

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

Im SMTP-Bereich eines Versandprofils prüft das Dashboard die DNS-Records der Absenderdomain (SPF, DMARC, DKIM). Den optionalen DKIM-Selector speichert die Spalte `smtp_configs.dkim_selector`; eine Änderung wird im Audit-Log protokolliert. Die Route des Versandprofils verarbeitet dafür die Intents `checkSenderDns` und `updateSenderDnsSelector`, andere Dashboard-Routen weisen sie ab.
