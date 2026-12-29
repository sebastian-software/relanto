# 0034: Route-Modul-Splitting für `dashboard.tsx`

**Planungsstatus:** Umgesetzt
**Quelle:** Review-Report vom 2026-06-08 zu den React-Router-Future-Flags, Befund R-0000004 (Bericht nicht im Repository)
**Empfohlener Workflow:** Refactoring (`effective-flow refactor`)

## Freigabeansicht

- **Absicht:** Der Plan hält fest, ob und wann sich eine weitere Aufteilung der Dashboard-Route in Server- und Client-Module lohnt.
- **Entscheidung:** Der Status quo bleibt bestehen. Weitere Extraktionen finden nur zusammen mit einem größeren UI-Umbau des Dashboards statt.
- **Stand:** `dashboard.tsx` ist kein Monolith mehr. Action und Ansichten liegen in eigenen Modulen, und die Dashboard-Bereiche haben eigene Routen. Groß sind weiterhin `dashboard.view.tsx` und `dashboard.action.ts`.
- **Betroffene Anforderungs-IDs:** keine.
- **Nicht-Ziele:** kein eigenständiges Refactoring nur für das Splitting, keine Änderung an Verhalten, Routen oder API, keine Änderung an `react-router.config.ts`.
- **Risiken:** Eine Aufteilung kann Formular-, Filter- und Aufklappzustände beschädigen. Ohne konkreten Anlass steht diesem Risiko kein belegter Nutzen gegenüber.
- **Abschluss:** Der ursprüngliche Befund ist überholt. Der Plan ist am 2026-12-29 geschlossen worden, die Details stehen unter „Workflow-Abschluss“.

## Anforderung

Bei der Umstellung auf die React-Router-Future-Flags fiel auf, dass das Splitting der Route-Module für die Dashboard-Route keinen messbaren Effekt hatte. Ziel ist eine bewusste Entscheidung, ob und wann der Aufwand für eine weitere Trennung von Server- und Client-Code investiert wird.

Der Workflow ist ein Refactoring, weil eine Aufteilung nur Struktur und Auslieferung ändert, nicht das Verhalten.

### Ursprünglicher Befund

- `dashboard.tsx` hatte 2.898 Zeilen und enthielt `loader`, `action`, die Default-Komponente und alle Teilkomponenten.
- Das Build-Manifest nannte für die Route nur einen Modulpfad. Die Datei war etwa 31 KB groß, komprimiert etwa 7,65 KB.
- Als Hindernis galt der Übersetzungs-Tag `t` aus `packages/frontend/app/lib/i18n/tag.ts`, den Server- und Client-Code derselben Datei nutzten.

### Heutiger Stand im Code

- `dashboard.tsx` hat 187 Zeilen. Die Datei enthält `meta`, `loader` und die Übersichtsseite und reicht `action` aus `dashboard.action.ts` durch.
- `dashboard.view.tsx` (1.881 Zeilen) enthält gemeinsame Tabellen und Formulare, `dashboard.action.ts` (1.009 Zeilen) die gemeinsame Verarbeitung der Formulare. Beide schalten unter anderem `max-lines`, `max-lines-per-function` und `complexity` für die ganze Datei ab.
- Jobs, Anwendungen, Empfängersperren, API-Fehler und der Einrichtungsassistent haben eigene Routen-Module unter einem gemeinsamen Layout.
- `packages/frontend/app/lib/i18n/tag.ts` gibt es nicht mehr. `t` stammt aus `@palamedes/core/macro`.
- `react-router.config.ts` setzt `splitRouteModules: true`. Die früheren `v8_*`-Flags sind entfallen.
- `client-bundle.test.ts` prüft nach einem Build, dass keine Backend-Abhängigkeiten wie `better-sqlite3` oder `nodemailer` in den Browser gelangen.

## Ergebnis-Checkpoint

**Primäre Quelle:** Befund R-0000004 aus dem Review-Report vom 2026-06-08 zu diesem Repository.
**Ursprüngliches Ergebnis:** Bewusste Entscheidung über den Zeitpunkt der Aufteilung, mit unverändertem Verhalten des Dashboards.
**Zuletzt bewerteter Versuch:** Kein Versuch unter diesem Plan.
**Versuche ohne Fortschritt:** 0
**Bisheriger Ansatz:** Status quo als Standard. Die Aufteilung der Routen und Ansichten entstand außerhalb dieses Plans.
**Fortsetzungsentscheidung:** Geschlossen, keine Fortsetzung.

## Architekturentscheidungen

- **Status quo als Standard:** Das Dashboard ist eine selten genutzte Admin-Oberfläche ohne festgelegtes Performance-Budget. Ein Splitting allein ändert die Verpackung und nicht den Inhalt.
- **Extraktion nur bei konkretem Anlass:** Ein neuer Bereich, ein neues Layout oder ein engeres Performance-Budget rechtfertigt den Aufwand. Dann werden Extraktion und Umbau zusammen umgesetzt.
- **Server-Code bleibt getrennt:** `loader`, `action` und Backend-Aufrufe bleiben in Route- und Server-Modulen. Ansichtsmodule importieren aus `@relanto/backend` nur, was im Browser zulässig ist.

## Betroffene Dateien

| Datei                                              | Beschreibung                                                                        |
| -------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `packages/frontend/app/routes/dashboard.view.tsx`  | Bei Anlass: Tabellen und Formulare nach Bereich in eigene Module auslagern.         |
| `packages/frontend/app/routes/dashboard.action.ts` | Bei Anlass: Verarbeitung der Formulare nach Bereich trennen.                        |
| `packages/frontend/app/routes/dashboard*.tsx`      | Bei Anlass: Importe der betroffenen Routen anpassen.                                |
| `packages/frontend/app/routes/dashboard*.test.ts*` | Bei Anlass: Tests an die neuen Module anpassen, ohne geprüftes Verhalten zu ändern. |

## Implementierungsdetails

### Vorgehen

1. Auf einen größeren UI-Umbau des Dashboards oder ein festgelegtes Performance-Budget warten.
2. Vor Beginn Größe und Aufteilung der Client-Dateien mit einem Build neu messen.
3. Die vom Umbau betroffenen Teile aus `dashboard.view.tsx` und `dashboard.action.ts` nach Bereich auslagern.
4. Die dateiweiten Lint-Ausnahmen entfernen, deren Verletzung durch die Extraktion entfällt.

### Randfälle

- Schlägt ein Formular fehl, bleiben Eingaben und Meldung am selben Formular sichtbar.
- Filter- und Aufklappzustände bleiben nach einer Aktion erhalten.
- Jede neue Routendatei ist in `packages/frontend/app/routes.ts` registriert.

## Akzeptanzkriterien

Die Kriterien gelten nur, wenn eine Extraktion umgesetzt wird:

- [ ] Die ausgelagerten Bereiche liegen in eigenen Modulen, und `dashboard.view.tsx` und `dashboard.action.ts` sind entsprechend kleiner.
- [ ] Der Client-Build enthält keine Backend-Abhängigkeiten. `client-bundle.test.ts` läuft mit vorhandenem Build erfolgreich.
- [ ] Mindestens die Lint-Ausnahmen `max-lines` und `max-lines-per-function` sind in den aufgeteilten Dateien entfernt, soweit die Extraktion ihren Anlass beseitigt.
- [ ] Alle Formular-Aktionen für Anlegen, Umbenennen, Tokens und SMTP-Konfiguration verhalten sich wie vorher.
- [ ] `pnpm agent:check` läuft ohne neue Fehler oder Warnungen durch.

## Validierungsplan

- Vorhandene Dashboard-Tests in `packages/frontend/app/routes` ausführen.
- Einen Build erstellen und Anzahl und Größe der Client-Dateien der Dashboard-Routen vorher und nachher vergleichen.
- Anlegen, Umbenennen, Token- und SMTP-Formulare sowie Filter im Dev-Server manuell prüfen.

## Annahmen und offene Punkte

- Die früheren Dateigrößen stammen aus dem ursprünglichen Befund. Sie wurden für den heutigen Stand nicht neu gemessen.
- Das frühere Kriterium separater Chunks für `loader`, `action` und Komponente entfällt. Annahme: `splitRouteModules` teilt nur clientseitige Exporte wie `clientLoader` und `clientAction` auf, während `loader` und `action` gar nicht in den Client gelangen. Die Dashboard-Routen exportieren keine solchen clientseitigen Funktionen.

## Offene Punkte

- Keine offenen Punkte.

## Workflow-Abschluss

Sebastian hat am 2026-12-29 entschieden, den Plan als überholt zu schließen.

- **Bereits vorhanden:** `action` und Ansichten lagen schon im ersten Commit dieses Repositorys (2026-08-27) in eigenen Modulen neben `dashboard.tsx`. Mit den Umbauten im Dezember 2026 kamen eigene Routen für die Dashboard-Bereiche hinzu. Ein eigener Umsetzungslauf zu diesem Plan ist nicht dokumentiert.
- **Nicht umgesetzt:** Die weitere Aufteilung von `dashboard.view.tsx` und `dashboard.action.ts` wird nicht verfolgt. Die Akzeptanzkriterien galten nur für diese Extraktion und bleiben deshalb offen markiert.
- **Bei neuem Anlass:** Ein größerer UI-Umbau oder ein Performance-Budget für das Dashboard bekommt einen neuen Plan.
