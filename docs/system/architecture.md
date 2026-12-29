# Architekturüberblick

Kurzfassung für die Orientierung. Details stehen in der [Architekturdokumentation](../developer-guide/architecture.md).

## Boundaries

### HTTP-Schicht und Domänenkern

`packages/frontend` besitzt die gesamte HTTP-Schicht: Admin-Oberfläche und API-Routen. `packages/backend` besitzt Domänenlogik, Persistenz und Worker und hat keine eigene HTTP-Schicht. Routen prüfen Methode und Zugang und rufen dann den Domänenkern auf. Jede Route muss in `packages/frontend/app/routes.ts` registriert sein.

### SMTP-Relay

Relanto übergibt Nachrichten an das Relay der SMTP-Konfiguration und kennt nur dessen Antworten. Die Zustellung in das Postfach liegt außerhalb. Vor einer Verbindung löst der Domänenkern den Hostnamen auf, prüft jede Adresse und verbindet sich mit der geprüften Adresse.

### Anhang-Hosts

Anhänge per URL lädt Relanto vor der Annahme eines Jobs von fremden HTTPS-Hosts. Die Zielprüfung dafür ist von der Prüfung der SMTP-Ziele getrennt. Der Worker lädt nie nach, weil der Job den heruntergeladenen Inhalt speichert.

### Pocket ID

Pocket ID meldet System-Admins über OIDC an. Relanto verlangt eine konfigurierbare Gruppe und führt danach eine eigene Session. API-Clients nutzen diesen Weg nicht, sondern Client-Credentials.

### Bounce-Postfach

Das optionale IMAP-Postfach gehört dem Betreiber. Relanto liest es schreibgeschützt und speichert nur Disposition, Statuscode und Zeitpunkt eines Zustellberichts. Der Betreiber sorgt dafür, dass der Ordner nur Berichte des eigenen Relays enthält.

### Eine Instanz

Webserver, Worker und SQLite-Datei gehören zu genau einem laufenden Prozess. Mehrere Instanzen mit derselben Datenbankdatei sind nicht vorgesehen.

## Components

### Web-Anwendung

React-Router-Anwendung mit Admin-Oberfläche und API-Endpunkten. Sie prüft Bearer-Tokens, Scopes und System-Admin-Sessions und bildet Domänenfehler auf HTTP-Status ab. Quelle: `packages/frontend/app`.

### Dienste

Fachlogik für Anwendungen, SMTP-Konfigurationen, Tokens, Jobs, Zustellversuche und Retention. Quelle: `packages/backend/src/service.ts`.

### Worker

Startet mit dem Serverprozess (`packages/frontend/serverStartup.mjs`), versendet fällige Jobs, wendet Aufbewahrungsfristen an und betreibt bei Bedarf den Bounce-Eingang. Quelle: `packages/backend/src/worker.ts`.

### Datenbank

SQLite-Verbindung im WAL-Modus und Schema-Migrationen, die beim ersten Zugriff automatisch laufen. Quelle: `packages/backend/src/db.ts`.

### Empfänger und SMTP-Evidenz

Normalisiert strukturierte Adressierung und leitet aus den SMTP-Antworten ein Ergebnis je Empfänger ab. Quelle: `packages/backend/src/recipients.ts` und `packages/backend/src/smtp-evidence.ts`.

### Bounce-Verarbeitung

Markiert Sendungen freigegebener Profile für Zustellberichte, liest das Bounce-Postfach und ordnet Berichte einer SMTP-Übergabe zu. Quelle: `packages/backend/src/bounce-tracking.ts`, `packages/backend/src/bounce-intake.ts`, `packages/backend/src/delivery-report.ts` und `packages/backend/src/smtp-handoffs.ts`.

### Empfängersperren

Verwaltet die installationsweite Liste gesperrter Empfänger und liefert sie vor jeder SMTP-Übergabe. Quelle: `packages/backend/src/suppressions.ts`.

### OpenAPI-Generator

Erzeugt `packages/backend/openapi.json` aus Routen-Registry und Zod-Schemas. Ein Vertragstest hält Spezifikation und registrierte Routen deckungsgleich. Quelle: `packages/backend/src/openapi`.

## Flows

### Authentifizierung

Ein Client tauscht Client-Credentials über `POST /api/v1/token` gegen ein Zugriffstoken. Jede weitere API-Anfrage prüft Signatur, Ablauf, Scope und den aktuellen Stand des Tokens in der Datenbank. Das Ergebnis ist der Zugriff im Rahmen von Scope und Eigentümerschaft.

### Versand über die Queue

`POST /api/v1/send` prüft die Anfrage, lädt Anhänge per URL und legt einen Job an. Der Worker übernimmt fällige Jobs, entfernt gesperrte Empfänger und übergibt die Nachricht an das Relay. Vorübergehende Fehler führen zu begrenzten Wiederholungen. Das Ergebnis steht im Job-Status und in den Zustellstatus-Endpunkten.

### Direkter Versand

Mit `deliveryMode: "direct"` durchläuft der neue Job denselben Zustellversuch innerhalb der Anfrage. Die Antwort enthält den Job-Status und bei strukturierter Adressierung die Empfängerergebnisse.

### Wiederanlauf nach Unterbrechung

Beim Start und nach einem Zeitlimit ordnet der Worker Jobs ein, die in `processing` hängen. Hatte die SMTP-Übergabe noch nicht begonnen, wird der Job erneut eingeplant. Andernfalls wird er `delivery_uncertain` und wartet auf einen manuellen Retry.

### Asynchroner Bounce

Der Bounce-Eingang liest neue Zustellberichte, ordnet sie über die Envelope-ID und den Empfänger einer SMTP-Übergabe zu und ergänzt `smtpDelivery`. Ein endgültiger Bounce mit einem 5.x-Status legt eine Empfängersperre an. Der Job-Status bleibt unverändert.
