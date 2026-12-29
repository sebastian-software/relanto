# Relanto: selbst gehosteter E-Mail-Versanddienst mit HTTP-API, Job-Queue und Admin-Oberfläche

## Glossary

- [Fachmodell](glossary.md#fachmodell)
- [Zugang](glossary.md#zugang)
- [Versand](glossary.md#versand)
- [Zustellung](glossary.md#zustellung)
- [Betrieb](glossary.md#betrieb)

## Architecture

- [Grenze: HTTP-Schicht und Domänenkern](architecture.md#http-schicht-und-domänenkern)
- [Grenze: SMTP-Relay](architecture.md#smtp-relay)
- [Grenze: Anhang-Hosts](architecture.md#anhang-hosts)
- [Grenze: Pocket ID](architecture.md#pocket-id)
- [Grenze: Bounce-Postfach](architecture.md#bounce-postfach)
- [Grenze: Eine Instanz](architecture.md#eine-instanz)
- [Komponente: Web-Anwendung](architecture.md#web-anwendung)
- [Komponente: Dienste](architecture.md#dienste)
- [Komponente: Worker](architecture.md#worker)
- [Komponente: Datenbank](architecture.md#datenbank)
- [Komponente: Empfänger und SMTP-Evidenz](architecture.md#empfänger-und-smtp-evidenz)
- [Komponente: Bounce-Verarbeitung](architecture.md#bounce-verarbeitung)
- [Komponente: Empfängersperren](architecture.md#empfängersperren)
- [Komponente: OpenAPI-Generator](architecture.md#openapi-generator)
- [Ablauf: Authentifizierung](architecture.md#authentifizierung)
- [Ablauf: Versand über die Queue](architecture.md#versand-über-die-queue)
- [Ablauf: Direkter Versand](architecture.md#direkter-versand)
- [Ablauf: Wiederanlauf nach Unterbrechung](architecture.md#wiederanlauf-nach-unterbrechung)
- [Ablauf: Asynchroner Bounce](architecture.md#asynchroner-bounce)

## Decisions

- [README mit mdtheme erzeugen](../adr/0001-compose-readme-with-mdtheme.md) — Die eingecheckte `README.md` entsteht mit der nativen mdtheme-CLI aus `README.md.src`; CI prüft die Ausgabe nur lesend.
- [Effective-Flow-Projektsetup](../adr/effective-flow-project-setup.md) — Die ADR enthält die versionierte Effective-Flow-Konfiguration des Projekts.

## Capabilities

- [API-Zugang](specs/api-access.md)
- [Versandannahme](specs/mail-acceptance.md)
- [Zustellstatus](specs/delivery-status.md)
- [Empfängersperren](specs/recipient-suppression.md)

## Weiterführende Dokumente

- [Architektur im Detail](../developer-guide/architecture.md)
- [Teststrategie](../developer-guide/testing.md)
- [Health- und Metrics-Endpunkte](../health-and-metrics-relanto.md)

Die API-Semantik für Integrierende steht in `LLMs.txt` im Wurzelverzeichnis, die OpenAPI-Spezifikation in `packages/backend/openapi.json`.
