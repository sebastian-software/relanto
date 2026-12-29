# Architektur

Dieser Überblick richtet sich an Entwicklerinnen und Entwickler, die am Projekt mitarbeiten. Er beschreibt das Monorepo-Layout, den In-Process-Worker, den Datenbank-Layer, den Domänenkern, den Send-Flow samt strukturierter Adressierung, den Cutover auf die Version mit strukturierten Empfängern, die optionale Verarbeitung asynchroner SMTP-Bounces (samt Betrieb) sowie das Auth-Modell.

## Monorepo-Layout

Das Projekt ist ein pnpm-Monorepo mit zwei Paketen:

- **`packages/frontend`** — React-Router-Anwendung. Enthält die Adminoberfläche und die gesamte HTTP-Schicht. API-Endpunkte sind als Resource-Routes unter `app/routes/api.*.ts` implementiert und müssen manuell in `app/routes.ts` registriert werden. Eine Route, die dort fehlt, liefert in der Produktion einen 500-Fehler.
- **`packages/backend`** — Domänenlogik, Persistenz und Worker. Enthält **keine eigene HTTP-Schicht** — alle API-Endpunkte liegen im Frontend-Paket.

## In-Process-Worker

`packages/backend/src/worker.ts` läuft im selben Prozess wie der Webserver.

Der Worker besteht aus zwei unabhängigen Loops und, nur bei konfigurierter Bounce-Verarbeitung, einer dritten Aufgabe (siehe [SMTP-Bounces](#smtp-bounces)):

- **Mail-Job-Loop**: ruft in Intervallen von `MAILER_WORKER_INTERVAL_MS` Millisekunden (Default: 2 500 ms) `processDueJobs()` aus `service.ts` auf und verarbeitet fällige Jobs in der Queue.
- **Retention-Loop**: ruft in Intervallen von `MAILER_RETENTION_INTERVAL_MS` Millisekunden (Default: 3 600 000 ms) `runRetention()` aus `service.ts` auf und bereinigt abgelaufene Datensätze.
- **Bounce-Intake** (optional): liest das Bounce-Postfach in einer eigenen, begrenzten Aufgabe (`bounce-intake.ts`). Sie verzögert weder Versand noch Ticks. Ein Startfehler schaltet nur den Intake ab, nicht den Versand.

**Bootstrap**: Der Worker startet über `startWorkerLoop()`, das `ensureRuntimeStarted()` in `packages/frontend/app/lib/server/bootstrap.server.ts` aufruft. In der Produktion ruft `packages/frontend/serverStartup.mjs` `ensureRuntimeStarted()` beim Prozessstart auf, bevor der Server Anfragen annimmt. Nur im Entwicklungsserver startet der Worker erst beim ersten Request.

**Graceful Shutdown**: Bei SIGTERM oder SIGINT stoppt der Worker neue Ticks und wartet bis zu `MAILER_SHUTDOWN_TIMEOUT_MS` Millisekunden (Default: 10 000 ms) auf den laufenden Tick. Den Bounce-Intake bricht er im selben Zeitbudget ab, statt ihn zu Ende laufen zu lassen: Die IMAP-Verbindung wird geschlossen, danach greift keine Intake-Fortsetzung mehr auf die Datenbank zu. Eine unterbrochene Nachricht wird nach dem Neustart erneut gelesen. Danach wird die Datenbankverbindung geschlossen. Sobald der Shutdown begonnen hat, übernimmt der laufende Tick keine weiteren Jobs mehr: Ein bereits übernommener Job wird noch versendet, alle noch nicht übernommenen fälligen Jobs (auch solche mit geplantem Retry) bleiben in der Queue und werden nach dem nächsten Start verarbeitet.

**Handoff-Marker**: Die interne Spalte `mail_jobs.handoff_started_at` (nicht Teil der API) setzt der Worker unmittelbar vor der Übergabe der Nachricht an `sendMail`, gebunden an den Claim des jeweiligen Versuchs. Sie wird bei jedem Verlassen von `processing`, beim manuellen Retry und bei einem neuen Claim geleert. Finale Schreibzugriffe nach dem Versand sind auf diesen Versuch beschränkt.

Bei strukturierten Jobs (siehe [Strukturierte Adressierung](#strukturierte-adressierung)) schreibt der Worker im selben Schritt eine Versuchsidentität (`delivery_attempt_id`) und den Umschlag des Versuchs (`delivery_attempt_recipients_json`). Beide Werte bleiben nach einer Unterbrechung erhalten, damit sich ein spätes Ergebnis genau diesem Versuch zuordnen lässt. Sie werden bei einem finalen Statuswechsel, beim manuellen Retry und beim Löschen geleert.

**Startup-Reclaim**: Beim Start behandelt `reclaimStuckProcessingJobs` Jobs, die sich noch im Zustand `processing` befinden – ein Schutz gegen Verluste nach einem harten Shutdown zwischen Job-Claim und finalem Statuswechsel:

- Ohne Marker (die Übergabe an SMTP hatte nicht begonnen) wandert der Job zurück nach `queued`.
- Mit Marker (die Übergabe wurde unterbrochen, die Zustellung ist unklar) wird der Job nicht automatisch erneut versendet, sondern auf `delivery_uncertain` mit `errorCode: "handoff_interrupted"`, `errorCategory: "unknown"` und `errorPermanent: false` gesetzt; `retryCount` bleibt unverändert. Der Worker protokolliert die Anzahl der erneut eingereihten und der unsicheren Jobs. Bei einem strukturierten Job markiert die Recovery nur die Empfänger des unterbrochenen Umschlags als `uncertain`; bereits erfasste Annahmen und Ablehnungen bleiben unverändert.

**Per-Tick-Reaper**: `reapTimedOutProcessingJobs` behandelt Jobs, die länger als `MAILER_PROCESSING_TIMEOUT_MS` in `processing` hängen, nach derselben Regel: ohne Marker `retry_scheduled`, mit Marker `delivery_uncertain` mit `handoff_interrupted`.

**Späte Ergebnisse**: Trifft das Ergebnis eines Versands erst ein, nachdem ein Recovery-Pfad den Job bereits eingeordnet hat, ergänzt es nur einen `job_events`-Eintrag (`lateOutcome`). Einzige Ausnahme ist ein später Erfolg: Er setzt einen `delivery_uncertain`-Job auf `sent`.

Bei strukturierten Jobs gilt eine andere Regel, weil ein Versuch mehrere Empfänger mit unterschiedlichen Ergebnissen betreffen kann. Ein spätes Ergebnis wird nur übernommen, solange derselbe Versuch (`delivery_attempt_id`) den nicht gelöschten Job noch besitzt. Dann werden alle Empfängerergebnisse zusammengeführt, ein bereits erfasstes `accepted` bleibt unverändert. Der Job wird nur `sent`, wenn danach jeder Empfänger `accepted` ist. Sind alle Empfänger `accepted` oder `suppressed` und mindestens einer ist `suppressed`, wird er `failed` mit `recipient_suppressed`. Andernfalls bleibt er `delivery_uncertain` und erhält keinen automatischen Retry; noch `pending` oder `deferred` Empfänger werden `exhausted`. Ein manueller Retry löscht die Versuchsidentität und macht ein später eintreffendes Ergebnis des alten Versuchs damit ungültig: Es hinterlässt nur noch einen `lateOutcome`-Eintrag ohne Adressen und ohne Providertext.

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

**Migrationen**: Beim ersten Aufruf von `getDatabase()` werden ausstehende Migrationen aus [`packages/backend/src/db.ts`](../../packages/backend/src/db.ts) automatisch angewendet. Kein externes Tool nötig. Version 15 fügt die nullable Spalte `mail_jobs.scheduled_at` hinzu (früheste Zustellzeit als UTC-Text mit Millisekunden); bestehende Jobs behalten `NULL` und bleiben wie bisher sofort zustellbar. `next_retry_at` bleibt das unabhängige Retry-Gate. Version 16 ergänzt den Speicher für asynchrone SMTP-Bounces (siehe [Speicher und Retention](#speicher-und-retention)). Version 17 ergänzt die Tabelle `recipient_suppressions` für die Sperrliste und die Spalte `smtp_handoffs.suppression_applied`. Die Spalte hält fest, dass ein Bounce bereits auf die Sperrliste angewendet wurde. Version 18 leert Inhalte und strukturierte Empfängerdaten gelöschter Jobs und setzt gelöschte Jobs ohne finalen Status auf `cancelled`, ohne `updated_at` zu ändern. Sie legt außerdem die Indizes `mail_jobs_status` und `job_events_job_id` für den Retention-Lauf an.

**Haupttabellen**: `application_admins`, `applications`, `smtp_configs`, `application_admin_tokens`, `application_tokens`, `mail_jobs`, `job_events`, `audit_logs`, `api_request_failures`, `smtp_handoffs`, `smtp_bounce_cursors`, `recipient_suppressions`.

**Schema-Version 14**: Die Migration ergänzt vier nullable Textspalten in `mail_jobs`. Keine der Spalten ist Teil der Job-Views; Empfängerergebnisse erscheinen nur in den Delivery-Status-Antworten.

| Spalte                             | Inhalt                                                                                                                      |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `addressing_json`                  | Sichtbare `to`- und `cc`-Listen sowie `replyTo` für die generierten Header, dazu die Anzahl der Blindempfänger als Prüfwert |
| `recipient_outcomes_json`          | Rolle, Adresse und Ergebnis jedes Umschlagempfängers, bei Ablehnung oder Zurückstellung der SMTP-Code                       |
| `delivery_attempt_id`              | Identität des Versuchs, dem die laufende oder zuletzt unterbrochene SMTP-Übergabe gehört                                    |
| `delivery_attempt_recipients_json` | Umschlag dieses Versuchs                                                                                                    |

Skalare und ältere Jobs haben in allen vier Spalten `NULL` und lesen ihren einzigen Empfänger weiter aus `to_address`. Eine Ausnahme gilt für Jobs mit `to` als Zeichenkette und zusätzlichen `Cc`- oder `Bcc`-Headerempfängern: Steht beim Zustellversuch eine dieser Adressen oder `to` auf der Sperrliste, legt der Worker Adressierung und Empfängerergebnisse in diesen Spalten an. Ab dann verarbeitet er den Job je Empfänger. Bei strukturierten Jobs enthält `to_address` nur die erste `to`-Adresse als Projektion für bestehende Job-Views.

**Indizes auf `mail_jobs`**:

| Index                                   | Spalten                                                                                        | Zweck                                                            |
| --------------------------------------- | ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `mail_jobs_status_created_at`           | `(status, created_at)` WHERE `deleted_at IS NULL`                                              | Statusfilter nach Anlagezeit (Präfix von `mail_jobs_due_lookup`) |
| `mail_jobs_due_lookup`                  | `(status, created_at, scheduled_at, next_retry_at, id, deleted_at)` WHERE `deleted_at IS NULL` | Claim-Query, Queue-Zähler, älteste wartende Mail (abdeckend)     |
| `mail_jobs_status`                      | `(status)`                                                                                     | Retention-Lauf über aktive und gelöschte Jobs                    |
| `mail_jobs_status_updated_at`           | `(status, updated_at)` WHERE `deleted_at IS NULL`                                              | Fehler-Metriken                                                  |
| `mail_jobs_application_created_at`      | `(application_id, created_at)`                                                                 | Job-Listenendpunkte                                              |
| `mail_jobs_message_id`                  | `(message_id)`                                                                                 | Suche per Message-ID                                             |
| `mail_jobs_application_idempotency_key` | `(application_id, idempotency_key)` WHERE `idempotency_key IS NOT NULL`                        | Idempotenz-Deduplizierung                                        |

**Kein Multi-Instanz-Betrieb**: SQLite unterstützt keinen gleichzeitigen Schreibzugriff aus mehreren Prozessen auf dieselbe Datei. Es darf immer nur eine Instanz laufen.

## Domänenkern

| Modul                  | Datei                                                                         | Aufgabe                                                                                                         |
| ---------------------- | ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Dienste                | `src/service.ts`                                                              | Jobs anlegen/verarbeiten, SMTP-Configs verwalten, Token-Logik, Send-/Retry-Logik                                |
| Anhang-Download        | `src/attachment-download.ts`                                                  | Lädt Anhänge per HTTPS-URL vor der Annahme herunter: Zielprüfung, gepinnte Adresse, Limits, Parallelitäts-Slots |
| Empfänger              | `src/recipients.ts`                                                           | Strukturierte Adressierung normalisieren, Empfängerergebnisse speichern, lesen und zusammenführen               |
| SMTP-Evidenz           | `src/smtp-evidence.ts`                                                        | SMTP-Transaktionslog auf Phasen und Antwortcodes reduzieren, Ergebnis je Empfänger klassifizieren               |
| Sperrliste             | `src/suppressions.ts`                                                         | Gesperrte Adressen anlegen, auflisten, entfernen und für den Versand prüfen; dauerhafte Bounces eintragen       |
| Sicherheit             | `src/security.ts`                                                             | AES-256-GCM für SMTP-Passwörter, JWT HS256, Token-Hashing (SHA-256)                                             |
| Typen                  | `src/types.ts`                                                                | Zod-Schemas für alle öffentlichen Datenstrukturen                                                               |
| Metriken               | `src/metrics.ts`                                                              | Datenbankgesundheit und Queue-Zähler für den `/metrics`-Endpunkt                                                |
| Strukturiertes Logging | `src/structured-log.ts`                                                       | Ein JSON-Objekt pro Event auf stdout (`job_result`, `api_request_rejected`, `html_conversion_failed`)           |
| Absender-DNS-Prüfung   | `src/dashboard-sender-dns*.ts`                                                | Prüft SPF, DMARC und DKIM (TXT-Records) der Absenderdomain eines Versandprofils                                 |
| Bounce-Versandseite    | `src/bounce-tracking.ts`, `src/smtp-handoffs.ts`                              | Welche Sends verfolgt werden, DSN-Optionen, Bereinigung von SMTP-Fehlern, Handoff-Persistenz                    |
| Bounce-Eingang         | `src/bounce-intake.ts`, `src/bounce-imap-client.ts`, `src/delivery-report.ts` | IMAP-Polling, Parser für Zustellberichte und Zuordnung zum Empfänger                                            |
| Retention              | `src/job-retention.ts`                                                        | SQL-Bedingungen für abgelaufene Jobs, gemeinsam für Sweep und Bounce-Schreibschutz                              |
| Datenbank              | `src/db.ts`                                                                   | SQLite-Verbindung, Migrationen                                                                                  |
| Umgebung               | `src/env.ts`                                                                  | Parsen und Validieren aller Umgebungsvariablen, Fail-fast beim Start                                            |
| Worker                 | `src/worker.ts`                                                               | Mail-Job- und Retention-Loop                                                                                    |
| OpenAPI                | `src/openapi/`                                                                | Spec-Generator, Routen-Registry, Antwort-Schemas                                                                |

## Send-Flow

1. Client tauscht `client_id` und `client_secret` gegen ein kurzlebiges JWT: `POST /api/v1/token`.
2. Client sendet `POST /api/v1/send` mit `Authorization: Bearer <jwt>`. Jeder Anhang trägt genau eine Quelle: `contentBase64` oder `url`.
3. Enthält die Anfrage `url`-Anhänge, lädt `submitMail()` in `service.ts` sie über `attachment-download.ts` herunter, bevor der Job entsteht. Das gilt in beiden Modi. Ein bereits vorhandener Job zum selben `idempotencyKey` wird ohne Download zurückgegeben. Schlägt ein Download fehl, entsteht kein Job; die Route bildet den Fehler auf `400`, `413`, `429`, `502` oder `504` ab.
4. Fehlt `text`, leitet `service.ts` den Klartext beim Anlegen des Jobs lokal aus `html` ab (`src/html-to-plain-text.ts`), bei `url`-Anhängen also erst nach dem Download. Bei einem wiederholten `idempotencyKey` entfällt die Ableitung, und der ursprüngliche Job wird zurückgegeben. Schlägt die Ableitung fehl, endet die Anfrage mit HTTP 400 am Pfad `text`, ohne dass ein Job entsteht.
5. Der Job wird mit den heruntergeladenen Inhalten und dem endgültigen `text` in `mail_jobs` eingereiht (Modus `queued`) oder direkt zugestellt (Modus `direct`). Jeder Zustellversuch sendet denselben gespeicherten Text.
6. Der Worker ruft `processDueJobs()` auf und sendet die Mail per SMTP.
7. Status lässt sich über `GET /api/v1/jobs/:jobId` abfragen. Den Zustellstatus samt Empfängerergebnissen liefern `GET /api/v1/jobs/:jobId/delivery-status` und der Batch-Endpunkt `POST /api/v1/jobs/delivery-status`.

### Anhänge per URL

`src/attachment-download.ts` ist für das Auflösen von `url`-Anhängen zuständig: Zielprüfung, Download, Redirects, Größen- und Zeitlimits sowie die Begrenzung paralleler Downloads. Die Anhänge stehen danach als Base64-Inhalt im Job.

- **Der Worker lädt nie nach.** Der Download findet ausschließlich vor der Annahme statt. SMTP-Retries und manuelle Retries verwenden die gespeicherte Kopie, auch wenn die URL inzwischen abgelaufen ist. Ein Worker-Tick enthält dadurch keine ausgehenden Aufrufe an beliebige Hosts.
- **Gepinnte Adresse (SSRF-Grenze).** Die URL und jedes Redirect-Ziel müssen HTTPS auf Port 443 ohne Zugangsdaten sein. Der Hostname wird aufgelöst, alle Antworten müssen öffentlich sein (nur globale Unicast-Adressen; ein verbotener Treffer verwirft den Hop), und die Verbindung geht an genau diese geprüfte Adresse, mit dem Hostnamen als SNI und für die Zertifikatsprüfung. Eine zweite Namensauflösung kann das Ziel nicht mehr ändern. Jeder Redirect durchläuft dieselbe Prüfung, erlaubt sind höchstens 3 je Anhang; Hosts, die nur über NAT64 (`64:ff9b::/96`) erreichbar sind, werden abgelehnt.
- **Getrennt vom SMTP-Guard.** Diese Prüfung ist unabhängig von `assertSafeResolvedAddress()` in `service.ts`, das nur die SMTP-Ziele absichert. Beide Grenzen haben eigene Regeln und eigene Tests.
- **Limits.** Maximal 10 Anhänge, 5 MiB je Datei und 20 MiB gesamt (Base64 und Downloads zusammen), eine gemeinsame Frist von 10 s je Anfrage, höchstens 4 gleichzeitige URL-Anfragen je Serverprozess und 2 je Anwendung. Ist die Kapazität erschöpft, antwortet die Route mit `429` und `Retry-After: 10`.
- **Autorisierung.** Sie wird zu Beginn der Anfrage geprüft. Wird das Token während des Downloads widerrufen oder gelöscht, läuft die begonnene Anfrage zu Ende.
- **Fehler.** `AttachmentDownloadError` trägt nur einen festen Code und den Anhang-Index, nie die URL, da sie vorsignierte Parameter enthalten kann. Antwort, Log und Fehlerprotokoll enthalten die URL deshalb nicht.

### Strukturierte Adressierung

Ein Request ist strukturiert, sobald `to` eine Liste ist oder `cc`, `bcc` oder `replyTo` vorkommen (`usesStructuredAddressing` in `types.ts`, auch bei leeren Listen). Alle anderen Requests nehmen den skalaren Pfad. Hat ein solcher Job zusätzliche `Cc`- oder `Bcc`-Headerempfänger und steht eine seiner Adressen auf der Sperrliste, wechselt er beim Zustellversuch in die Verarbeitung je Empfänger.

**Validierung und Normalisierung**: `to`, `cc` und `bcc` zusammen dürfen höchstens 100 übermittelte Einträge enthalten; die Prüfung läuft vor der Deduplizierung. Ein `bcc`-Eintrag, der auch in `to` oder `cc` steht, wird ohne Beachtung der Groß- und Kleinschreibung abgelehnt. Absender und `replyTo` sind als Blindkopie erlaubt. Zeilenumbrüche in Adressen werden vor dem Trimmen abgelehnt. `createStructuredDelivery` entfernt Duplikate in der ursprünglichen Reihenfolge (lokaler Teil exakt, Domain ohne Beachtung der Groß- und Kleinschreibung); eine Adresse in `to` und `cc` bleibt in `to`. Eigene Header müssen gültige Feldnamen haben und dürfen weder `To`, `Cc`, `Bcc`, `Reply-To` noch `Resent-*` setzen (`isAllowedStructuredHeader`). Der Rate-Limit-Zähler zählt Requests, nicht Empfänger.

**Ein Job je Nachricht**: Der Job speichert die sichtbare Adressierung einmal und je Umschlagempfänger ein Ergebnis. Die sichtbaren Header (`To`, `Cc`, `Reply-To`) bleiben bei jedem Versuch gleich, auch bei einem Retry. Der SMTP-Umschlag enthält nur Empfänger im Zustand `pending` oder `deferred`; angenommene Empfänger kommen in keinem Retry mehr vor. `bcc` steht ausschließlich im Umschlag und nie in einem generierten Header. Beim Zusammenbauen filtert `buildStructuredMessage` die reservierten Header ein zweites Mal.

**Empfängerergebnisse**:

| Status       | Bedeutung                                                                                                                                     |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `pending`    | Noch nicht entschieden, für den nächsten Versuch vorgesehen                                                                                   |
| `accepted`   | Das Relay hat die Nachricht angenommen. Der Empfänger wird nie wieder angeschrieben                                                           |
| `deferred`   | Vorübergehend abgelehnt (4xx, Ablehnung ohne lesbaren Code oder 552, wenn derselbe Versuch andere Empfänger zuließ), automatisch wiederholbar |
| `rejected`   | Dauerhaft abgelehnt (5xx)                                                                                                                     |
| `uncertain`  | Das Relay hat die Nachricht womöglich angenommen, die Schlussantwort fehlt                                                                    |
| `exhausted`  | Die automatischen Versuche sind beendet, ohne dass das Relay diesen Empfänger dauerhaft abgelehnt hat                                         |
| `suppressed` | Wegen der Sperrliste übersprungen. Kein automatischer Retry; nach einem manuellen Retry wird erneut geprüft                                   |

`accepted` beschreibt die Annahme durch das Relay, nicht die Zustellung in das Postfach. Fehlt die Antwort auf `RCPT TO`, weil der Versuch vorher scheitert (Verbindung, TLS, Authentifizierung, `MAIL FROM`), bleibt der Empfänger `pending`. Er wird `exhausted`, sobald der Fehler dauerhaft ist oder die automatischen Versuche enden; einen SMTP-Code erhält er dabei nicht.

**Aggregierter Job-Status** (`writeStructuredTransition`):

- Sind alle Empfänger `accepted`, wird der Job `sent`.
- Ist mindestens ein Empfänger `uncertain`, wird der Job `delivery_uncertain` mit `errorCode: "handoff_interrupted"` und erhält keinen automatischen Retry. Verbliebene `pending` und `deferred` Empfänger werden dabei `exhausted` (ein vorhandener SMTP-Code bleibt erhalten), weil kein automatischer Versuch mehr folgt.
- Bleiben `pending` oder `deferred` Empfänger übrig und ist das Limit von 5 automatischen Versuchen nicht erreicht, wird der Job `retry_scheduled` mit dem bestehenden Backoff.
- Sonst wird der Job `failed`; verbliebene `pending` und `deferred` Empfänger werden `exhausted`. Ein strukturierter Job endet nach ausgeschöpften Versuchen also in `failed`, nicht in `delivery_uncertain`. Hat das Relay mindestens einen Empfänger angenommen, meldet die Delivery-Status-API `permanently_failed`.

`lastError`, `errorCategory` und `errorCode` des Jobs sind feste, bereinigte Texte. `providerResponseCode` ist nur gesetzt, wenn kein Empfänger angenommen wurde und alle denselben SMTP-Code haben.

**SMTP-Evidenz** (`smtp-evidence.ts`): Für jeden Versuch sammelt ein eigener Logger mit `transactionLog` die Befehle und Antworten von Nodemailer und ordnet Antworten in Reihenfolge den Befehlen zu (auch bei PIPELINING). Der Collector behält nur Phase, Empfänger und numerischen Antwortcode. Daraus klassifizieren `classifySmtpSuccess` und `classifySmtpFailure` je Umschlagempfänger ein Ergebnis; fehlende oder widersprüchliche Angaben ergeben `uncertain`.

**Datenschutz**: Roh-Befehle, Antworttexte und Authentifizierungszeilen des SMTP-Dialogs werden nicht gespeichert, weil Antworttexte Blindempfänger nennen können. Providertexte erreichen weder Logs noch `job_events` noch allgemeine Job-Views; Logs und Events tragen nur Klassifikation, Fehlercode und numerischen Antwortcode. Die Empfängerergebnisse stehen ausschließlich in der Antwort eines direkten Versands und in den beiden Delivery-Status-Endpunkten, jeweils hinter den bestehenden Zugriffsprüfungen. Die Retention (`applyJobRetention`) entfernt nach `retain_error_details_days` die SMTP-Codes der Empfänger aus `recipient_outcomes_json`, zusammen mit den übrigen Fehlerdetails von `failed`-, `delivery_uncertain`- und `cancelled`-Jobs; die Empfängerstatus bleiben erhalten. Beim Löschen eines Jobs leert die Soft-Delete-Logik `addressing_json`, `recipient_outcomes_json` und die beiden Versuchsspalten. Ein spätes Ergebnis legt diese Daten nicht wieder an.

**Beschädigte Daten**: Ein strukturierter Job, dessen gespeicherte Empfängerdaten nicht lesbar oder nicht konsistent sind, scheitert vor der SMTP-Übergabe mit `errorCode: "recipient_data_unreadable"`. Die Status-Views lassen `recipientOutcomes` weg, der manuelle Retry lehnt mit HTTP 409 ab.

### Geplanter Versand (`scheduledAt`)

`POST /api/v1/send` akzeptiert optional `scheduledAt` (RFC 3339 mit expliziter Zeitzone, höchstens 365 Tage in der Zukunft). Der Wert wird auf UTC mit Millisekunden normalisiert und in `mail_jobs.scheduled_at` gespeichert. Der Zeitpunkt ist eine frühestmögliche Zustellzeit, keine Zeitgarantie.

- **Nur Queue:** `scheduledAt` mit `direct` liefert HTTP 400. Ein Zeitpunkt in der Vergangenheit ist gültig; der Job ist dann sofort zustellbar.
- **Claim-Gate:** `isJobDueConditionSql` prüft `scheduled_at IS NULL OR scheduled_at <= ?` zusätzlich zum Retry-Gate (`next_retry_at`). Beide Claim-Pfade (`claimNextDueJob`, `claimJobById`) nutzen dieselbe Bedingung und denselben Zeitpunkt. Ein `retry_scheduled`-Job muss beide Gates erfüllen.
- **Ändern und Abbrechen:** `PATCH /api/v1/jobs/:jobId/schedule` (`rescheduleJob`) und `POST /api/v1/jobs/:jobId/cancel` (`cancelScheduledJob`) schreiben bedingt in SQLite. Eigentümer, vorhandener Zeitplan, nicht gelöschte Zeile und Status `queued`, `paused` oder `retry_scheduled` sind Teil des `UPDATE`. Gewinnt der Worker den Claim zuerst, ändert sich nichts und es entstehen weder Event noch Audit-Eintrag (HTTP 409). Das Umplanen schreibt das Event mit `{ rescheduled: true, previousScheduledAt, scheduledAt }` und die Audit-Aktion `mail_job.rescheduled`. Das Abbrechen setzt den Job auf `cancelled` mit `deleted_at`, gibt den Idempotenzschlüssel frei, leert `html`, `text_body`, `headers_json` und `attachments_json` und schreibt das Event `cancelled` mit `{ deleted: true, scheduleCancelled: true }` sowie die Audit-Aktion `mail_job.schedule_cancelled`.
- **Admin-DELETE:** `DELETE /api/v1/jobs/:jobId` leert im selben bedingten Schreibvorgang `html`, `text_body`, `headers_json` und `attachments_json` und löscht keinen bereits geclaimten Job (409). Betreff, Absender und erste Empfängeradresse bleiben, bis die Retention die Zeile entfernt.
- **Idempotenz:** Ein Replay mit vorhandenem Schlüssel gibt den bestehenden Job zurück und ändert den Zeitplan nie. Ein `direct`-Replay, der auf einen Job mit `scheduledAt` trifft, sendet nie inline (HTTP 200 wenn bereits `sent`, sonst 409), auch nicht nach Ablauf des Zeitpunkts.
- **Metriken:** Noch nicht fällige `queued`-Jobs zählt `/metrics` unter `queue.scheduled`, nicht unter `queue.queued` und nicht in `oldest_pending_at` (siehe [Health und Metrics](../health-and-metrics-relanto.md)).

#### Rollback unter Schema-Version 15

Ältere Versionen kennen `scheduled_at` nicht. Ihr Worker startet mit dem Serverprozess, versendet sofort und ignoriert `scheduled_at` bei `queued`-Jobs und bei fälligen `retry_scheduled`-Jobs. Er lässt sich nicht getrennt abschalten. Nach dem Ausrollen gibt es deshalb kein sicheres Zeitfenster. Ein Rollback unter Version 15 läuft deshalb in dieser Reihenfolge; ohne sie ist ein Rollback nicht unterstützt:

1. Clients daran hindern, Mails mit `scheduledAt` einzureichen oder umzuplanen, oder den gesamten Sendeverkehr sperren.
2. Alle Jobs mit `scheduled_at` nach dem aktuellen Zeitpunkt im Status `queued` oder `retry_scheduled` pausieren (`POST /api/v1/jobs/:jobId/pause`) und ihre IDs notieren. Der ältere Worker claimt `paused`-Jobs nie. Danach beide Status erneut abfragen: Der Schritt ist erst abgeschlossen, wenn dort kein Job mit künftigem `scheduledAt` mehr steht.
3. Erst nach Abschluss von Schritt 2 die aktuelle Version stoppen. Sie muss vollständig beendet sein, bevor die ältere Version startet. Dann die ältere Version ausrollen.
4. Clients weiterhin keine Anfragen mit `scheduledAt` senden lassen, bis wieder auf die neue Version aktualisiert wird.
5. Auf die neue Version aktualisieren und genau die notierten IDs wieder fortsetzen (`POST /api/v1/jobs/:jobId/resume`). Die Jobs erst auf der neuen Version fortsetzen, nie auf der älteren.

## Cutover und Rollback

Es gibt keinen Feature-Schalter. Sobald ein Request mit strukturierter Adressierung angenommen wurde, enthält die Datenbank Jobs, die älterer Code nicht korrekt verarbeitet: Er liest nur `to_address` und sendet deshalb ausschließlich an den ersten Empfänger.

- **Cutover**: Alle alten Prozesse, die Jobs übernehmen oder versenden können, müssen vollständig gestoppt sein, bevor die neue Version startet. Das betrifft Worker und Webprozesse, weil direkte Sends inline im Webprozess laufen. Ein Rolling-Deployment mit überlappenden Versionen ist nicht zulässig. Zusammen mit dem Betrieb ohne Multi-Instanz (siehe [DB-Layer](#db-layer)) bleibt immer genau ein Prozess aktiv.
- **Rollback**: Nach dem Anlegen strukturierter Jobs ist die Migration nur vorwärts kompatibel. Ein Fehler wird mit einem Forward-Fix behoben, oder ein Snapshot aus der Zeit vor dem Upgrade wird wiederhergestellt. Im zweiten Fall müssen die seitdem versendeten Nachrichten anhand der Aufzeichnungen der Clients und der Relay-Protokolle abgeglichen werden, denn der Snapshot kennt weder diese Jobs noch ihre Empfängerergebnisse.

## SMTP-Bounces

Relanto kann asynchrone Zustellberichte (DSNs, RFC 3464) des SMTP-Relays einem Job zuordnen und in der Delivery-Status-API (`smtpDelivery`, Semantik in `LLMs.txt`) sowie auf der Jobs-Seite des Dashboards anzeigen. Das Feature ist standardmäßig aus und nur mit vollständiger Konfiguration (siehe [Betrieb](#betrieb-smtp-bounces)) aktiv.

### Versandseite (Handoff-Tracking)

- **Freigabe je Profilrevision**: `bounce-tracking.ts` verfolgt einen Send nur, wenn das SMTP-Profil in `SMTP_BOUNCE_APPROVED_PROFILES` mit genau der aktuellen Revision (`smtp_configs.dashboard_revision`) freigegeben ist. Die Revision stammt aus demselben Konfigurations-Snapshot wie der Versand. Neue oder geänderte Profile senden unverändert weiter und werden nicht verfolgt.
- **Nur ein Empfänger**: Verfolgt wird nur, wenn der effektive SMTP-Umschlag genau einen Empfänger hat und dieser die `to`-Adresse des Jobs ist. Nodemailer lässt `to` des Jobs einen vom Aufrufer gesetzten `To`-Header überschreiben, solche Jobs werden also weiter verfolgt. Zusätzliche `Cc`- oder `Bcc`-Empfänger, auch über `headers`, schließen die Verfolgung aus: Der Umschlag bleibt dann unverändert und die Antwort enthält kein `smtpDelivery`. Interaktive Testmails werden nie verfolgt.
- **Strukturierte Jobs**: Verfolgt wird nur ein Job, dessen einziger Empfänger seine `to`-Adresse ist, also ohne weitere `to`-Adressen, `cc` und `bcc` (etwa `to` als Liste mit einer Adresse oder als Zeichenkette mit `replyTo`). Sein expliziter Umschlag enthält dann genau diesen Empfänger, nur `MAIL FROM` und die DSN-Optionen kommen hinzu. Alle anderen strukturierten Jobs behalten den Umschlag aus `buildStructuredMessage` unverändert, ohne DSN-Optionen und ohne `smtpDelivery`; `smtpDelivery` und `recipientOutcomes` sind getrennte optionale Felder.
- **Umschlag und DSN-Optionen**: `MAIL FROM` ist `SMTP_BOUNCE_ADDRESS`, der sichtbare `From`-Header bleibt unverändert. Dazu kommen `ENVID` (24 Zufallsbytes als Hex, je SMTP-Transaktion neu), `ORCPT=rfc822;<Empfänger>`, `NOTIFY=FAILURE,DELAY` und `RET=HDRS`. Ein Relay ohne DSN-Erweiterung kann die Nachricht trotzdem annehmen, dann kann aber kein Bericht zugeordnet werden.
- **Handoff-Zeile**: Vor jeder physischen SMTP-Transaktion (auch bei Retry und Fallback-Ziel) legt `smtp_handoffs` unter dem Claim-Guard eine Zeile mit `acceptance = 'unresolved'` an. Jede neue Transaktion eines Jobs, auch eine unverfolgte, löscht vorherige Handoffs ohne Annahme samt gespeichertem Bericht. Ein SMTP-Fehler, mit dem das Relay definitiv ablehnt (`EENVELOPE`/`EMESSAGE` mit Code ab 400), löscht den Handoff ebenfalls.
- **Annahme**: Im selben Schreibvorgang wie der Erfolg (`sent`) wird die Zeile `accepted` mit `accepted_at`, wenn das Relay den Empfänger in `accepted` bestätigt und kein neuerer Handoff den alten ersetzt hat. Kommt die SMTP-Antwort nie an, setzt die Bereinigung bei jedem terminalen Übergang des Jobs und bei der Wiederherstellung beim Start jeden `unresolved`-Handoff, dessen Callback in diesem Prozess nicht mehr aussteht, auf `unknown`. Das gilt auch für bereits als `delivery_uncertain` markierte Jobs. Bei strukturierten Jobs zählt der `sent`-Übergang in `recordStructuredResult`, auch durch ein spätes Ergebnis eines unterbrochenen Versuchs.
- **Abgelehnter Umschlagsabsender**: Lehnt das Relay `MAIL FROM` ab, speichert `mail_jobs.error_stage = 'envelope_sender'`. Die Delivery-Status-API meldet dann `failureCategory: "relay_rejection"` statt `unknown_recipient`, auch bei Code `550`. Retry- und Permanenzregeln bleiben unverändert.
- **Fehlerbereinigung**: Ein SMTP-Fehler eines verfolgten Sends durchläuft `sanitizeTrackedSmtpError`, bevor er gespeichert, projiziert oder geloggt wird. Gibt der Antworttext die Envelope-ID (auch geschnitten oder neu kodiert) preis, bleibt nur der Antwortcode. Umschlag-IDs erscheinen weder in Antworten noch in Logs. Bei strukturierten Jobs ordnet `classifySmtpFailure` die Empfängerergebnisse noch mit dem unbereinigten Fehler im Speicher zu; es übernimmt daraus nur Phasen und Antwortcodes. Gespeichert und weitergegeben wird nur der bereinigte Fehler.

### Eingang (Intake-Poller)

- **Takt**: Pro Poll öffnet `bounce-intake.ts` eine eigene IMAP-Sitzung (implizites TLS, Zertifikatsprüfung zwingend, mindestens TLS 1.2, kein STARTTLS), öffnet den Ordner schreibgeschützt und schließt die Sitzung wieder. Der nächste Poll startet 60 s nach dem Ende des vorigen, bei mehr als 100 wartenden Nachrichten schon nach 1 s. Es läuft nie mehr als ein Poll.
- **Grenzen je Poll**: höchstens 100 Nachrichten und 60 s Laufzeit. Nachrichten über 2 MiB werden vor dem Abruf anhand der gemeldeten Größe und beim Abruf anhand der Bytezahl verworfen. Die Zeit- und Verbindungsfristen sind fest (15 s Verbindungsaufbau, 30 s Socket).
- **Cursor**: `smtp_bounce_cursors` hält je Postfach-Generation die höchste verarbeitete UID. Der Schlüssel ist ein SHA-256 über Host, Port, Benutzername und Ordner (ohne Passwort) plus `UIDVALIDITY`. Nachrichten oberhalb des Cursors werden aufsteigend verarbeitet. Ergebnis und Cursor werden je Nachricht in einer SQLite-Transaktion geschrieben. Eine unterbrochene oder unvollständig abgerufene Nachricht bleibt für die Wiederholung zulässig. Eine bestätigt gelöschte oder zu große Nachricht lässt den Cursor weiterlaufen. Wechselt Host, Port, Benutzer, Ordner oder `UIDVALIDITY`, beginnt ein eigener Scan bei UID 0. Doppelte Berichte sind dabei wirkungslos.
- **Parser** (`delivery-report.ts`): Nur ein `multipart/report` mit `report-type=delivery-status` auf oberster Ebene zählt, und nur dessen zweiter direkter Teil vom Typ `message/delivery-status`. Zurückgegebene Header, Message-ID, Betreff und eingebettete Nachrichten fließen nie ein. Der Bericht braucht genau eine `Original-Envelope-Id` und `Reporting-MTA` und je Empfängerblock genau eine `Final-Recipient`, `Action` und `Status` (Klasse 2, 4 oder 5), höchstens eine `Original-Recipient`. Ein fehlerhafter Block macht den ganzen Bericht ungültig.
- **Zuordnung**: Die Envelope-ID muss exakt zu einem bekannten Handoff eines nicht abgelaufenen, nicht gelöschten Jobs gehören. Der Empfängerblock wird über `Original-Recipient` (sonst `Final-Recipient`) mit der `to`-Adresse des Jobs verglichen (Local-Part exakt, Domain ohne Groß-/Kleinschreibung). Andere Blöcke werden ignoriert. Widersprechen sich passende Blöcke, ändert der Bericht nichts. `Action: failed` mit Klasse 4 oder 5 ergibt `bounced`, `Action: delayed` mit Klasse 4 ergibt `delayed`. Alles andere (etwa `delivered` oder `relayed`) ändert nichts.
- **Idempotenz und Monotonie**: Je Handoff gibt es ein aktuelles Ergebnis. Der erste Bericht einer Disposition legt Zeit (`dsn_reported_at`) und Code fest, eine Wiederholung ist wirkungslos, `bounced` ersetzt `delayed`, nie umgekehrt.
- **Vorläufige Berichte**: Ein Bericht für einen Handoff, dessen SMTP-Ergebnis noch offen ist (`unresolved`), wird gespeichert, aber erst sichtbar, wenn derselbe Handoff `accepted` wird (dann mit `relayAcceptedAt`) oder als `unknown` endet (dann ohne `relayAcceptedAt`). Ein späterer Retry oder Fallback verwirft ihn.
- **Keine Wirkung auf die Queue**: Weder Berichte noch Handoffs ändern Status, Retry-Entscheidung oder `terminal` eines Jobs. Relanto versendet nie erneut, um das Tracking zu retten.

### Speicher und Retention

Schema-Version 16 ergänzt `mail_jobs.error_stage` und zwei Tabellen:

| Tabelle               | Inhalt                                                                                                                                                                                                                                                                                                     |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `smtp_handoffs`       | Eine Zeile je verfolgter SMTP-Transaktion: `job_id` (`ON DELETE CASCADE`), `envelope_id` (eindeutig), `acceptance`, `accepted_at`, `dsn_disposition`, `dsn_status_code`, `dsn_reported_at`. Seit Schema-Version 17 außerdem `suppression_applied`: Der Bounce wurde bereits auf die Sperrliste angewendet. |
| `smtp_bounce_cursors` | Höchste verarbeitete UID je `(mailbox_key, uid_validity)`.                                                                                                                                                                                                                                                 |

Gespeichert werden nur diese normalisierten Felder. Rohberichte, Adressen aus dem Bericht, Diagnosetexte und Zugangsdaten landen weder in der Datenbank noch in Logs oder Antworten. Der Statuscode gehört zum Ergebnis und bleibt bis zum Löschen des Jobs.

Handoffs sind an die Lebensdauer des Jobs gebunden. Die Retention löscht den Job (`sent` nach `retain_sent_jobs_days`, `cancelled`, `delivery_uncertain` und `failed` nach `retain_failed_jobs_days`), der Cascade entfernt die Handoffs. Das gilt auch für gelöschte und abgebrochene Jobs; bei ihnen läuft die Frist ab dem Löschen beziehungsweise Abbrechen. Ihre Fehlerdetails entfernt die Retention schon nach `retain_error_details_days`. Das Entfernen von Anhängen oder Fehlerdetails ändert `updated_at` nicht und verlängert die Frist daher nicht. Dieselbe SQL-Bedingung (`job-retention.ts`) schützt das Schreiben von Berichten, sodass ein verspäteter Cleanup-Tick einen abgelaufenen Job nicht wieder zulässig macht. Berichte nach Ablauf oder zu gelöschten Jobs werden als `unmatched` verworfen, der Cursor läuft weiter. Ein weich gelöschter Job (`DELETE /api/v1/jobs/:jobId` oder `POST /api/v1/jobs/:jobId/cancel`) verliert seine offenen Handoffs, und gelöschte Jobs werden weder zugeordnet noch projiziert.

### Grenzen

- Nur Jobs mit genau einem Empfänger (kein zusätzliches `Cc`/`Bcc`, bei strukturierten Jobs weder weitere `to`-Adressen noch `cc` oder `bcc`), keine Testmails, nur Sends nach der Freigabe.
- Nur Berichte, die das kontrollierte Relay selbst erzeugt. Externe DSNs, Weiterleitungen, herstellerspezifische Formate und positive Zustellbestätigungen sind außerhalb des Umfangs. Ein Bericht gibt die Beobachtung des Relays wieder, nicht unbedingt die des Empfängers.
- Keine automatische Wiederholung nach einem Bounce und kein Abgleich per Message-ID oder Betreff.
- Ein Postfach je Installation, eine Relanto-Instanz.

## Betrieb: SMTP-Bounces

### Voraussetzungen

- Ein **eigenes Postfach** (oder einen eigenen Ordner) für Bounces mit IMAP-Zugang über implizites TLS (Port 993). Relanto öffnet es schreibgeschützt und löscht, markiert oder verschiebt nichts.
- Ein **kontrolliertes Relay**, das den SMTP-Umschlagsabsender `SMTP_BOUNCE_ADDRESS` für die freigegebenen Profile zulässt, die `ENVID`-Erweiterung unterstützt und die ID als `Original-Envelope-Id` in seine DSNs übernimmt. Das gilt für jedes Fallback-Ziel des Profils.
- Ein **Ordner, der nur DSNs enthält, die dieses Relay für Relanto-Sends erzeugt hat**. Externe oder weitergeleitete Berichte und andere Post an die Bounce-Adresse müssen draußen bleiben, etwa durch Zustellregeln oder ein dediziertes Gateway. Der Grund: Relanto prüft die Herkunft eines Berichts nicht anhand von Headern oder MIME-Struktur. Envelope-ID und Empfänger stellen nur die Zuordnung her, dass der Ordner nur Berichte des eigenen Relays aufnimmt, ist der Herkunftsnachweis. Jeder Bericht, der den Ordner erreicht und eine bekannte Envelope-ID samt passendem Empfänger trägt, gilt als vom Relay erzeugt.
- Zugriff und Aufbewahrung der Mailbox gehören dem Betreiber (siehe [Datenschutz](#datenschutz)).

### Umgebungsvariablen

Alles oder nichts: Ohne `SMTP_BOUNCE_*`-Variablen ist das Feature aus. Ein unvollständiger oder fehlerhafter Satz beendet den Start (`validateRequiredEnvironment()`, Meldung nennt nur Variablennamen). Leere Werte zählen als nicht gesetzt. Ein vollständiges Postfach ohne `SMTP_BOUNCE_APPROVED_PROFILES` betreibt nur den Intake, ohne dass ein Profil mit der Bounce-Adresse sendet.

| Variable                        | Erforderlich | Default | Zweck                                                                                                                            |
| ------------------------------- | ------------ | ------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `SMTP_BOUNCE_ADDRESS`           | ja           | --      | Umschlagsabsender (`MAIL FROM`) der freigegebenen Profile, eine einzelne Adresse, z. B. `bounces@example.com`.                   |
| `SMTP_BOUNCE_IMAP_HOST`         | ja           | --      | Hostname des IMAP-Servers, ohne Schema, Pfad oder Port.                                                                          |
| `SMTP_BOUNCE_IMAP_USERNAME`     | ja           | --      | IMAP-Benutzername.                                                                                                               |
| `SMTP_BOUNCE_IMAP_PASSWORD`     | ja           | --      | IMAP-Passwort (Secret). Leerzeichen bleiben erhalten, nachgestellte Zeilenumbrüche werden entfernt.                              |
| `SMTP_BOUNCE_IMAP_PORT`         | nein         | `993`   | Port für IMAP über implizites TLS (1–65535).                                                                                     |
| `SMTP_BOUNCE_IMAP_MAILBOX`      | nein         | `INBOX` | Ordner, den ausschließlich das kontrollierte Relay mit seinen DSNs füllt.                                                        |
| `SMTP_BOUNCE_APPROVED_PROFILES` | nein         | leer    | Kommagetrennte Einträge `<Profil-ID>:<Revision>`, je Profil höchstens einer. Nur diese Revisionen senden mit der Bounce-Adresse. |

TLS ist fest: implizites TLS mit Zertifikatsprüfung, kein STARTTLS, kein Klartext und kein Schalter, die Prüfung abzuschalten.

### Profil-ID und Revision ermitteln, Freigabe erneuern oder entfernen

- **Profil-ID**: Das Feld `id` (`cfg_…`) der SMTP-Konfiguration, zum Beispiel aus `GET /api/v1/configs` mit einem Token mit Scope `manageApplications` oder aus `GET /api/v1/config` mit einem Anwendungs-Token.
- **Revision**: Weder API noch Dashboard zeigen `smtp_configs.dashboard_revision`. Lesen lässt sie sich direkt aus der SQLite-Datei, zum Beispiel schreibgeschützt aus einem Backup-Snapshot oder mit einem Hilfs-Container, der das Volume einbindet (das Anwendungs-Image enthält kein `sqlite3`):

  ```sh
  sqlite3 -readonly mailer.sqlite "SELECT id, name, dashboard_revision FROM smtp_configs"
  ```

  Ein Eintrag in `SMTP_BOUNCE_APPROVED_PROFILES` lautet dann `cfg_abc123:4`. Stimmt eine Freigabe nicht mehr mit der Revision überein, nennt die Logzeile `[smtp-bounce] SMTP profile <ID> is approved for another revision; current revision is <N>` die aktuelle Revision.

- **Was die Revision erhöht**: Jede Änderung an Host, Port, Benutzername, Passwort, `secure`, `require_tls`, minimaler TLS-Version, Standardabsender, den drei Timeouts, dem Sende-Limit oder dem Deaktivierungszeitpunkt. Eine reine Namensänderung erhöht sie nicht. Die Freigabe erlischt damit, das Profil sendet wieder mit dem bisherigen Rückpfad und wird nicht mehr verfolgt.
- **Erneuern**: Profil ändern, Versand und Zustellung erneut prüfen (siehe Checkliste), neue Revision in `SMTP_BOUNCE_APPROVED_PROFILES` eintragen, Relanto neu starten.
- **Entfernen**: Eintrag streichen und neu starten. Folgende Sends nutzen wieder den früheren Rückpfad. Bereits verfolgte Sends bleiben für den Intake zulässig, solange das Postfach konfiguriert ist.
- **Neu zu prüfen**: Ändert sich die Bounce-Adresse oder das Relay-Routing, müssen alle betroffenen Freigaben erneut geprüft werden, auch wenn die Revision gleich bleibt.

### Aktivierungs-Checkliste

1. Ordner und Zugriff einrichten (siehe Voraussetzungen), Zugangsdaten als Secret hinterlegen.
2. Für jede effektive `From`-Domain des Profils (Standardabsender und Überschreibungen pro Send) prüfen, dass Versand und Authentifizierung mit dem neuen Umschlagsabsender weiter funktionieren: SPF und DKIM, bei DMARC mindestens eines davon ausgerichtet. Ist die Domainliste unklar oder der Versand nicht prüfbar, bleibt das Profil ungenehmigt.
3. Prüfen, dass das Relay den Umschlagsabsender zulässt und `ENVID` als `Original-Envelope-Id` zurückgibt, auch auf jedem Fallback-Pfad.
4. **Ordner-Zulassung prüfen** (auf dem echten Relay, nicht Teil der Tests): eine Nachricht senden, die der nächste Hop ablehnt, und bestätigen, dass die DSN im Ordner ankommt. Dann eine externe DSN an die Bounce-Adresse schicken und bestätigen, dass sie **nicht** im Ordner landet.
5. Konfiguration setzen, `SMTP_BOUNCE_APPROVED_PROFILES` zunächst leer lassen und neu starten. Im Log erscheint kein `polling ... failed`.
6. Freigabe `<Profil-ID>:<Revision>` eintragen, neu starten, einen Versand zu einer unzustellbaren Adresse auslösen und in `smtpDelivery` prüfen, dass `bounced` mit `relayAcceptedAt` erscheint.

### Datenschutz

Rohe DSNs landen im Postfach des Betreibers und können Original-Header oder Inhalt der Nachricht enthalten (`RET=HDRS` fordert nur die Header an, ein Relay kann mehr mitsenden). Relanto speichert nur Disposition, Statuscode und Zeitpunkt. Zugriff auf das Postfach und dessen Aufbewahrung regelt allein der Betreiber. Relanto löscht nichts darin, Kopien bleiben nach dem Löschen eines Jobs gemäß der Mailbox-Richtlinie bestehen.

### Abschalten

1. Alle Einträge aus `SMTP_BOUNCE_APPROVED_PROFILES` entfernen und neu starten. Neue Sends nutzen wieder den früheren Rückpfad.
2. Das Postfach konfiguriert lassen, bis ausstehende Berichte eingegangen sind, mindestens bis zum Ablauf der längsten Relay-Wiederholungsfrist.
3. Danach die `SMTP_BOUNCE_*`-Variablen entfernen (alle auf einmal, ein Rest führt zum Startfehler).

### Limits

| Grenze              | Wert                    |
| ------------------- | ----------------------- |
| Poll-Intervall      | 60 s (1 s bei Rückstau) |
| Nachrichten je Poll | 100                     |
| Größe je Nachricht  | 2 MiB                   |
| Laufzeit je Poll    | 60 s                    |
| Empfänger je Send   | genau 1                 |

### Fehlersuche

Alle Meldungen enthalten nur Kategorien, nie Server-Antworttexte, Adressen oder IDs.

| Logmeldung                                                                                           | Bedeutung und Maßnahme                                                                                                                                                                                                                                                                                                                  |
| ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `[smtp-bounce] SMTP profile <ID> is approved for another revision; current revision is <N>`          | Das Profil wurde nach der Freigabe geändert. Beim Start und einmal je Revision beim ersten betroffenen Send. Prüfen, Revision aktualisieren oder Freigabe entfernen. Nicht vorhandene Profil-IDs in der Freigabe melden nichts.                                                                                                         |
| `[smtp-bounce] startup failed; check the SMTP_BOUNCE_* configuration and the database`               | Der Intake startete nicht. Der Versand läuft weiter. Konfiguration und Datenbank prüfen.                                                                                                                                                                                                                                                |
| `[smtp-bounce] checking the approved SMTP profile revisions failed; the bounce intake keeps running` | Die Prüfung der Profilfreigaben beim Start scheiterte, meist an der Datenbank. Der Intake läuft weiter.                                                                                                                                                                                                                                 |
| `[bounce-intake] polling the bounce mailbox failed: <Kategorie>; retrying`                           | Wird nur bei Wechsel der Kategorie geloggt, der Poll wiederholt sich im Intervall. Kategorien siehe unten. Bei Erholung folgt `polling the bounce mailbox works again`.                                                                                                                                                                 |
| `[bounce-intake] processed bounce mailbox messages: applied=…, unchanged=…`                          | Zähler der verarbeiteten Nachrichten: `applied` (neuer Status), `unchanged` (Wiederholung oder schwächerer Bericht), `unmatched` (unbekannte ID, abgelaufener Job, kein passender Empfänger, Aktion ohne Fehler/Verzögerung), `conflicting`, `invalid` (kein wohlgeformter Zustellbericht, auch normale Post), `oversized`, `expunged`. |

Kategorien: `authentication_failed` (Benutzername/Passwort), `connection_failed` (Host, Port, Netzwerk, Zertifikat), `mailbox_unavailable` (Ordner fehlt), `search_failed`, `fetch_failed`, `storage_failed` (Datenbank), `time_limit_reached` (Poll länger als 60 s oder Shutdown), `internal_error` (unerwarteter Fehler in Relanto oder in der IMAP-Bibliothek, kein Netzwerkproblem).

Bleibt `fetch_failed` dauerhaft bestehen, listet der Server eine Nachricht, die er nicht ausliefern kann. Der Cursor darf sie nicht überspringen und alle späteren UIDs warten. Nach fünf Polls in Folge an derselben UID meldet Relanto einmal `[bounce-intake] polling the bounce mailbox stalled: message UID <n> failed <n> polls in a row (<Kategorie>); later messages wait`. Die Nachricht muss der Betreiber im Postfach entfernen.

Kommt kein `smtpDelivery` an: Feature oder Profilfreigabe prüfen (Revision), Jobs mit mehreren Empfängern (`cc`, `bcc`, mehrere `to`-Adressen oder `Cc`/`Bcc`-Header) und Testmails sind nicht verfolgt, und das Relay muss die `Original-Envelope-Id` zurückgeben.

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

**Token-Widerruf stoppt keine geplanten Jobs:** Ein widerrufenes Token verhindert neue Anfragen, aber bereits eingereihte Jobs bleiben in der Queue und werden zum geplanten Zeitpunkt gesendet. Das ist beabsichtigt. Nach einem Widerruf die ausstehenden Jobs der Anwendung (`queued`, `paused`, `retry_scheduled` mit `scheduledAt`) prüfen und unerwünschte separat abbrechen, mit einem gültigen `send`-Token derselben Anwendung (`POST …/cancel`) oder per `DELETE /api/v1/jobs/:jobId` mit `manageApplications`; beide Wege leeren auch die Inhalte. Der Widerruf ist endgültig: Ein widerrufenes Token lässt sich nicht rotieren (HTTP 409).

Die vollständige API-Beschreibung mit Request-/Response-Schemata steht in `LLMs.txt` (API-Semantik für Integrierende) und in der generierten OpenAPI-Spezifikation [`packages/backend/openapi.json`](../../packages/backend/openapi.json) (OpenAPI 3.1).

### Begriffe im Dashboard

Eine **Anwendung** im Dashboard bündelt Versandprofile und entspricht dem API-Objekt `ApplicationAdmin`. Jedes **Versandprofil** entspricht einer `Application` mit eigener SMTP-Konfiguration und eigenen Versand-Tokens. Ein einzelnes Profil für eine einfach eingerichtete Anwendung ist direkt über die Reiter der Anwendung erreichbar. Bei mehreren Profilen oder Einrichtung per API zeigt das Dashboard die Profile und Verwaltungs-Tokens innerhalb der Anwendung.

Im SMTP-Bereich eines Versandprofils prüft das Dashboard die DNS-Records der Absenderdomain (SPF, DMARC, DKIM). Den optionalen DKIM-Selector speichert die Spalte `smtp_configs.dkim_selector`; eine Änderung wird im Audit-Log protokolliert. Die Route des Versandprofils verarbeitet dafür die Intents `checkSenderDns` und `updateSenderDnsSelector`, andere Dashboard-Routen weisen sie ab.
