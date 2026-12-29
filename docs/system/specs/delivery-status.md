# Zustellstatus

Bedeutung der Zustellergebnisse und Regeln für Wiederholung und Aufbewahrung.

## DLV-001: Erfolg bedeutet Annahme durch das Relay

Der Job-Status `sent` und der Zustellstatus `delivered` bedeuten, dass das SMTP-Relay die Nachricht angenommen hat. Bei strukturierter Adressierung gilt das erst, wenn das Relay jeden Empfänger angenommen hat. Die Zustellung in das Postfach ist damit nicht nachgewiesen.

### Szenario: Teilweise Annahme

- WENN das Relay bei strukturierter Adressierung einen Empfänger annimmt und einen anderen vorübergehend ablehnt
- UND weitere automatische Versuche möglich sind
- DANN hat der Job den Status `retry_scheduled` und nicht `sent`
- UND die Empfängerergebnisse nennen `accepted` und `deferred`

Tests: `packages/frontend/app/routes/api.send.test.ts`

### Szenario: Bounce nach der Annahme

- WENN das Relay einen nachverfolgten Job angenommen hat
- UND danach ein Zustellbericht die endgültige Nichtzustellung meldet
- DANN zeigt `smtpDelivery` den Status `bounced`
- UND Job-Status und Zustellstatus bleiben unverändert

Tests: `packages/backend/src/smtp-bounces.test.mjs`

## DLV-002: Eine unterbrochene Übergabe wird nicht automatisch wiederholt

Bricht der Prozess ab, nachdem die SMTP-Übergabe begonnen hat, sendet Relanto die Nachricht nicht automatisch erneut. Der Job wird `delivery_uncertain` mit dem Fehlercode `handoff_interrupted`, und ein manueller Retry bleibt möglich. Bei einem Absturz des Betriebssystems oder einem Stromausfall ist ein einzelnes Duplikat weiterhin möglich.

### Szenario: Neustart während der Übergabe

- WENN ein Job beim Start in `processing` steht
- UND seine SMTP-Übergabe bereits begonnen hatte
- DANN setzt Relanto ihn auf `delivery_uncertain` mit `handoff_interrupted`
- UND Relanto plant keinen automatischen Versuch

Tests: `packages/backend/src/worker-reclaim-shutdown.test.mjs`

## DLV-003: Angenommene Empfänger werden nicht erneut angeschrieben

Bei strukturierter Adressierung schließt Relanto jeden Empfänger, den das Relay angenommen hat, von allen weiteren Versuchen desselben Jobs aus. Das gilt für automatische und manuelle Wiederholungen.

### Szenario: Wiederholung nach teilweiser Annahme

- WENN das Relay einen Empfänger angenommen und zwei weitere vorübergehend abgelehnt hat
- UND Relanto den Job automatisch oder nach einem manuellen Retry erneut versendet
- DANN enthält der SMTP-Umschlag nur die beiden nicht angenommenen Empfänger

Tests: `packages/backend/src/service.test.mjs`, `packages/backend/src/smtp-recipients.test.mjs`

## DLV-004: Versendete Jobs werden nach ihrer Frist gelöscht

Relanto löscht einen Job im Status `sent`, sobald seit dem Versand die Frist `retainSentJobsDays` abgelaufen ist und der nächste Aufräumlauf stattfindet. Maßgeblich ist die Frist, die das Token beim Anlegen des Jobs hatte.

### Szenario: Frist abgelaufen

- WENN ein Job mit einer Frist von 10 Tagen vor mehr als 10 Tagen versendet wurde
- UND der Aufräumlauf startet
- DANN löscht Relanto den Job

Tests: `packages/backend/src/regression-suite.test.mjs`

### Szenario: Frist noch nicht abgelaufen

- WENN ein Job mit einer Frist von 10 Tagen vor 5 Tagen versendet wurde
- UND der Aufräumlauf startet
- DANN bleibt der Job erhalten

Tests: `packages/backend/src/regression-suite.test.mjs`

## DLV-005: Gelöschte und stornierte Jobs verlieren ihre Inhalte sofort

Löscht ein Client einen Job oder storniert er einen geplanten Job, entfernt Relanto im selben Schritt HTML, Text, eigene Header und Anhänge. Betreff, Absender und die erste Empfängeradresse bleiben gespeichert, bis der Job nach `retainFailedJobsDays` endgültig gelöscht wird. Ein vorhandener Fehlertext wird nach `retainErrorDetailsDays` entfernt, spätestens mit dem Job.

### Szenario: Job mit Anhang gelöscht

- WENN ein Job mit HTML, Text, eigenen Headern und einem Anhang weder versendet ist noch gerade verarbeitet wird
- UND ein berechtigter Client `DELETE /api/v1/jobs/:jobId` aufruft
- DANN enthält der gespeicherte Job weder HTML noch Text, eigene Header oder Anhänge

Tests: `packages/backend/src/scheduled-delivery.test.mjs`

### Szenario: Fehlertext eines gelöschten Jobs

- WENN ein fehlgeschlagener Job mit Fehlertext gelöscht wurde
- UND seit dem Löschen `retainErrorDetailsDays` abgelaufen ist, `retainFailedJobsDays` aber noch nicht
- UND der Aufräumlauf startet
- DANN enthält der gespeicherte Job keinen Fehlertext mehr

Tests: `packages/backend/src/regression-suite.test.mjs`

## DLV-006: Nicht zugestellte Jobs werden nach ihrer Frist gelöscht

Relanto löscht einen Job im Status `failed`, `delivery_uncertain` oder `cancelled`, sobald seit seinem letzten Zustellergebnis oder seit dem Löschen beziehungsweise Stornieren die Frist `retainFailedJobsDays` abgelaufen ist und der nächste Aufräumlauf stattfindet. Maßgeblich ist die Frist, die das Token beim Anlegen des Jobs hatte. Das Entfernen von Anhängen oder Fehlerdetails verlängert die Frist nicht.

### Szenario: Gelöschter Job nach Ablauf der Frist

- WENN ein Job mit einer Frist von 10 Tagen vor mehr als 10 Tagen gelöscht wurde
- UND der Aufräumlauf startet
- DANN löscht Relanto den Job endgültig

Tests: `packages/backend/src/regression-suite.test.mjs`

### Szenario: Fehlgeschlagener Job mit früher entfernten Anhängen

- WENN ein Job mit einer Frist von 10 Tagen vor mehr als 10 Tagen fehlgeschlagen ist
- UND ein früherer Aufräumlauf seine Anhänge entfernt hat
- UND der Aufräumlauf startet
- DANN löscht Relanto den Job endgültig

Tests: `packages/backend/src/regression-suite.test.mjs`
