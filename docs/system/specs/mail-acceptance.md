# Versandannahme

Zusagen von `POST /api/v1/send` beim Anlegen eines Jobs.

## SEND-001: Ein Idempotenzschlüssel erzeugt höchstens einen Job

Solange ein Job mit einem `idempotencyKey` besteht, legt eine weitere Anfrage desselben Versandprofils mit diesem Schlüssel keinen zweiten Job an. Die Antwort nennt den bestehenden Job. Sobald der Job gelöscht, storniert oder durch die Aufbewahrungsfrist entfernt ist, lässt sich der Schlüssel erneut verwenden.

### Szenario: Wiederholte Anfrage

- WENN zwei gleichzeitige Anfragen desselben Versandprofils denselben `idempotencyKey` tragen
- DANN existiert genau ein Job
- UND beide Antworten nennen dieselbe `jobId`

Tests: `packages/frontend/app/routes/api.send.attachments.test.ts`, `packages/backend/src/service-transactions.test.mjs`

### Szenario: Schlüssel nach dem Löschen

- WENN der Job zu einem `idempotencyKey` gelöscht wurde
- UND das Versandprofil den Schlüssel erneut sendet
- DANN legt Relanto einen neuen Job an

Tests: `packages/backend/src/regression-suite.test.mjs`

## SEND-002: Blindkopien bleiben verborgen

Adressen aus `bcc` stehen nur im SMTP-Umschlag. Kein von Relanto erzeugter Header und keine allgemeine Job-Ansicht enthält sie. Die Zustellstatus-Endpunkte und die Antwort eines direkten Versands nennen sie nur Aufrufern, die auf den Job zugreifen dürfen. Freitext in Betreff, Inhalt und eigenen Headern prüft Relanto nicht.

### Szenario: Nachricht mit Blindkopie

- WENN ein Client eine Nachricht mit Empfängern in `to`, `cc` und `bcc` sendet
- DANN erhält das Relay alle drei Empfänger im SMTP-Umschlag
- UND die Header der Nachricht enthalten die Adresse aus `bcc` nicht

Tests: `packages/backend/src/smtp-recipients.test.mjs`

### Szenario: Allgemeine Job-Ansicht

- WENN ein berechtigter Client diesen Job über `GET /api/v1/jobs` oder `GET /api/v1/jobs/:jobId` liest
- DANN enthält die Antwort die Adresse aus `bcc` nicht

Tests: `packages/frontend/app/routes/api.jobs.test.ts`

## SEND-003: Geplanter Versand beginnt nicht vor dem Zeitpunkt

Relanto versendet einen Job mit `scheduledAt` frühestens zu diesem Zeitpunkt, auch nach einem Neustart. Der Zeitpunkt ist keine Zeitgarantie und gilt nur für eingereihte Jobs.

### Szenario: Zeitpunkt noch nicht erreicht

- WENN ein Job mit `scheduledAt` eingereiht ist
- UND der Zeitpunkt noch nicht erreicht ist
- DANN bleibt der Job im Status `queued`
- UND Relanto startet keinen SMTP-Versuch

Tests: `packages/backend/src/scheduled-delivery.test.mjs`, `packages/backend/src/worker.test.mjs`

### Szenario: Geplanter direkter Versand

- WENN ein Client `scheduledAt` zusammen mit `deliveryMode: "direct"` sendet
- DANN antwortet die API mit HTTP 400
- UND es entsteht kein Job

Tests: `packages/frontend/app/routes/api.scheduled-delivery.test.ts`, `packages/backend/src/scheduled-delivery.test.mjs`
