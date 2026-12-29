# Glossar

## Fachmodell

- **Anwendung**: Einheit im Dashboard, die ein oder mehrere Versandprofile und deren Verwaltungs-Tokens bündelt; in der API heißt sie `ApplicationAdmin`. Avoid: `Application` (bezeichnet in der API das Versandprofil), Mandant
- **Versandprofil**: Versandeinheit mit höchstens einer SMTP-Konfiguration und eigenen Anwendungs-Tokens; in der API heißt sie `Application` und gehört genau einem `ApplicationAdmin`. Avoid: Anwendung, Config
- **SMTP-Konfiguration**: Verbindungsdaten, TLS-Einstellungen, Zeitlimits und Standardabsender, mit denen ein Versandprofil sein Relay erreicht; in der API heißt sie `config`. Avoid: Versandprofil, SMTP-Profil
- **System-Admin**: Person, die sich über Pocket ID an der Admin-Oberfläche anmeldet und alle Anwendungen verwaltet. Avoid: Application-Admin, Anwendungsadmin

## Zugang

- **Client-Credentials**: Dauerhaftes Paar aus `clientId` und `clientSecret`, das ein Client gegen ein Zugriffstoken tauscht. Avoid: API-Key, Passwort
- **Anwendungs-Token**: Berechtigung eines Versandprofils zum Versenden und zum Lesen der eigenen Jobs und Konfiguration. Avoid: Verwaltungs-Token, Zugriffstoken
- **Verwaltungs-Token**: Berechtigung einer Anwendung (`ApplicationAdmin`) zum Verwalten ihrer Versandprofile, SMTP-Konfigurationen, Tokens und Jobs; es kann selbst keine E-Mails versenden. Avoid: Anwendungs-Token, System-Admin
- **Zugriffstoken**: Kurzlebiges JWT, das API-Anfragen als Bearer-Token ausweist. Avoid: Refresh-Token, Client-Secret
- **Scope**: Einzelne Berechtigung eines Tokens, zum Beispiel `send` oder `readStatus`. Avoid: Rolle

## Versand

- **Job**: Gespeicherter Versandauftrag für genau eine Nachricht, auch wenn sie mehrere Empfänger hat. Avoid: Mail, Task
- **Zustellmodus**: Vorgabe `queued` oder `direct`, ob der Worker den Job versendet oder die Anfrage auf den SMTP-Versuch wartet. Avoid: Priorität
- **Geplanter Versand**: Versand eines eingereihten Jobs mit einer frühestmöglichen Zustellzeit (`scheduledAt`). Avoid: Terminversand mit Zeitgarantie
- **Idempotenzschlüssel**: Vom Client vergebener Wert, der innerhalb eines Versandprofils verhindert, dass eine wiederholte Anfrage einen zweiten Job anlegt. Avoid: Message-ID, Job-ID
- **Strukturierte Adressierung**: Adressierung mit `to` als Liste oder mit `cc`, `bcc` oder `replyTo`, bei der Relanto ein Ergebnis je Empfänger führt. Avoid: Massenversand, Verteiler
- **Relay**: SMTP-Server der SMTP-Konfiguration, an den Relanto Nachrichten übergibt. Avoid: Postfach, Empfängerserver
- **SMTP-Übergabe**: Abschnitt eines Zustellversuchs, ab dem das Relay die Nachricht angenommen haben kann; im Code heißt er Handoff. Avoid: Zustellung

## Zustellung

- **Job-Status**: Interner Zustand eines Jobs, zum Beispiel `queued`, `retry_scheduled`, `sent` oder `failed`. Avoid: Zustellstatus
- **Zustellstatus**: Aus dem Job-Status abgeleitete Sicht für Clients, zum Beispiel `delivered`, `bounced` oder `unknown`; `delivered` bedeutet Annahme durch das Relay. Avoid: Job-Status, Zustellnachweis
- **Empfängerergebnis**: Ergebnis eines einzelnen Empfängers aus Sicht des Relays oder einer Empfängersperre, zum Beispiel `accepted`, `deferred` oder `suppressed`. Avoid: Job-Status
- **Unsichere Zustellung**: Zustand `delivery_uncertain`, in dem offen ist, ob die Nachricht zugestellt wurde. Avoid: Fehlschlag
- **Manueller Retry**: Vom Betreiber oder über die API ausgelöster erneuter Versand eines fehlgeschlagenen oder unsicheren Jobs. Avoid: automatischer Retry
- **Zustellbericht**: Asynchrone Meldung des Relays (DSN) über eine Verzögerung oder endgültige Nichtzustellung nach der Annahme. Avoid: Lesebestätigung
- **Bounce**: Vom Relay gemeldete endgültige Nichtzustellung. Avoid: Verzögerung, Retry
- **Empfängersperre**: Eintrag, der eine Adresse für alle Anwendungen der Installation vom SMTP-Versand ausschließt; im Code heißt er Suppression. Avoid: SMTP-Konfigurationssperre, Abmeldung

## Betrieb

- **Worker**: Hintergrundverarbeitung im Webserver-Prozess, die fällige Jobs versendet und Aufbewahrungsfristen anwendet. Avoid: Cronjob, eigener Dienst
- **Retention**: Entfernen von Jobs, Anhängen und Fehlerdetails nach den Fristen des Tokens, das den Job angelegt hat. Avoid: Backup, Archivierung
- **Profilfreigabe**: Vom Betreiber eingetragene Revision einer SMTP-Konfiguration, für die Relanto Bounces nachverfolgt. Avoid: Kontosperre, Profilsperre
- **API-Fehler**: Protokollierte abgelehnte API-Anfrage mit Ursache, Pfad und Client-Bezug, ohne Request-Body. Avoid: Job-Fehler, Zustellfehler
