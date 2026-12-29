# Empfängersperren

Installationsweite Liste von Adressen, an die Relanto nicht versendet.

## SUP-001: Gesperrte Empfänger erhalten keine Nachricht

Relanto entfernt gesperrte Empfänger vor der SMTP-Übergabe aus dem Umschlag. Die Sperre gilt für alle Anwendungen der Installation. Andere Empfänger derselben Nachricht bleiben zustellbar. Eine bereits begonnene SMTP-Übergabe kann noch zu Ende laufen.

### Szenario: Ein Empfänger von mehreren ist gesperrt

- WENN eine Nachricht an zwei Empfänger geht
- UND einer der beiden gesperrt ist
- DANN erhält das Relay nur den anderen Empfänger
- UND das Empfängerergebnis der gesperrten Adresse ist `suppressed`

Tests: `packages/frontend/app/routes/api.send.test.ts`, `packages/backend/src/smtp-recipients.test.mjs`

### Szenario: Der einzige Empfänger ist gesperrt

- WENN der einzige Empfänger einer Nachricht gesperrt ist
- DANN startet Relanto keinen SMTP-Versuch
- UND der Job endet in `failed` mit dem Fehlercode `recipient_suppressed`

Tests: `packages/frontend/app/routes/api.send.test.ts`, `packages/backend/src/smtp-bounces.test.mjs`

## SUP-002: Ein endgültiger Bounce sperrt den Empfänger einmalig

Ordnet Relanto einem nachverfolgten Versand einen endgültigen Bounce mit einem 5.x-Status zu, legt es eine Empfängersperre an. Vorübergehende Fehler legen keine an. Entfernt ein System-Admin die Sperre, stellt derselbe Bericht sie nicht wieder her.

### Szenario: Bericht über eine Verzögerung

- WENN für einen nachverfolgten Versand ein Bericht über eine Verzögerung eintrifft
- DANN entsteht keine Empfängersperre

Tests: `packages/backend/src/smtp-bounces.test.mjs`

### Szenario: Erneut gelesener Bericht nach dem Entfernen

- WENN ein endgültiger Bounce mit dem Status `5.1.1` eine Empfängersperre angelegt hat
- UND ein System-Admin sie entfernt
- UND Relanto denselben Bericht erneut liest
- DANN entsteht keine neue Empfängersperre

Tests: `packages/backend/src/smtp-bounces.test.mjs`
