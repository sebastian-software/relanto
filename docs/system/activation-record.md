# Effective Flow activation record

| Field | Value |
| --- | --- |
| schema | `1` |
| structureVersion | `2` |
| route | `"pr"` |
| target | `"origin/main"` |
| objectFormat | `"sha1"` |
| view | `"Migration von Relanto auf die Effective-Flow-Struktur 2\n\nRoute: Pull Request nach origin/main, ein Commit.\n\nNeue Dateien\n- docs/system/index.md, glossary.md und architecture.md: Einstieg, Glossar und Architekturüberblick\n- docs/system/specs/: vier Spezifikationen mit zwölf Anforderungen\n\nGeänderte Dateien\n- docs/adr/effective-flow-project-setup.md: neue Zeile structure.version = 2, sonst unverändert\n- docs/plan/2026-08-25-0034-dashboard-route-module-splitting.md: neue Planform und heutiger Codestand, gleiche Absicht\n\nKeine Datei wird gelöscht. ADRs und archivierte Pläne bleiben unverändert.\n\nEinzeln angenommene Anforderungen\n- API-Zugang: API-001, API-002, API-003\n- Versandannahme: SEND-001, SEND-002, SEND-003\n- Zustellstatus: DLV-001, DLV-002, DLV-003, DLV-004\n- Empfängersperren: SUP-001, SUP-002\n\nIssues: Keine Schließung und kein Planimport.\n\nOffen\n- Plan 0034 bleibt offen. Der Plan fragt, ob er als überholt geschlossen wird.\n- 11 Abweichungen zwischen Dokumentation und Code stehen in der Detailliste. Die Migration behebt sie nicht.\n- 6 weitere Abweichungen sind zurückgehalten und nur als Anzahl und Hash erfasst."` |
| withheld | `{"count":6,"saltedDigest":"1b254244d3bc4ce19c2b006e32d73bd877e111e6fa46f758ee2d117f2ffe6296"}` |
| file | `["docs/adr/effective-flow-project-setup.md","716ed4c720be8a18b852b25e31eaa27b4575a51a"]` |
| file | `["docs/plan/2026-08-25-0034-dashboard-route-module-splitting.md","97c043fa5f817cf3ae04b67da783699f65b70ed4"]` |
| file | `["docs/system/architecture.md","899368e0ed1e81d78adb7e53b44e0bee1a8a06ea"]` |
| file | `["docs/system/glossary.md","e053d8b82d66f691d477c4e911aeece5bbe0064f"]` |
| file | `["docs/system/index.md","e97d07a456593493620eca674975d0f4fc04f9bb"]` |
| file | `["docs/system/specs/api-access.md","0b8745c05ca62e5046603eb3a37c3e2f6f0db87e"]` |
| file | `["docs/system/specs/delivery-status.md","c721c6dc6917bfaa3e1912ec8e14937dd8ede5f3"]` |
| file | `["docs/system/specs/mail-acceptance.md","7f7a3bd5a7246cd152d1a5d89a7da67e645fbf4a"]` |
| file | `["docs/system/specs/recipient-suppression.md","86373f59c1514e77d98a8d5c3f6f030886cb9cdf"]` |
| decision | `["API-001","accept","Scopes gelten strikt (docs/system/specs/api-access.md). Beleg: LLMs.txt, „Important scopes“ und „Error handling“."]` |
| decision | `["API-002","accept","Tokens lesen nur eigene Jobs (docs/system/specs/api-access.md). Beleg: LLMs.txt, „List jobs“, „Read job“, „Read delivery status“ und „Batch read delivery statuses“."]` |
| decision | `["API-003","accept","Rotation und Widerruf wirken sofort (docs/system/specs/api-access.md). Beleg: LLMs.txt, „Rotate token“ und „Revoke token“."]` |
| decision | `["DLV-001","accept","Erfolg bedeutet Annahme durch das Relay (docs/system/specs/delivery-status.md). Beleg: LLMs.txt, „Read delivery status“ und „SMTP delivery reports“."]` |
| decision | `["DLV-002","accept","Eine unterbrochene Übergabe wird nicht automatisch wiederholt (docs/system/specs/delivery-status.md). Beleg: LLMs.txt, „Job status values“; Architekturdokumentation, „In-Process-Worker“."]` |
| decision | `["DLV-003","accept","Angenommene Empfänger werden nicht erneut angeschrieben (docs/system/specs/delivery-status.md). Beleg: LLMs.txt, „Multiple recipients, outcomes and retries“."]` |
| decision | `["DLV-004","accept","Versendete Jobs werden nach ihrer Frist gelöscht (docs/system/specs/delivery-status.md). Beleg: LLMs.txt, „Create token for a config“; Architekturdokumentation, „Speicher und Retention“."]` |
| decision | `["SEND-001","accept","Ein Idempotenzschlüssel erzeugt höchstens einen Job (docs/system/specs/mail-acceptance.md). Beleg: LLMs.txt, „Idempotency“."]` |
| decision | `["SEND-002","accept","Blindkopien bleiben verborgen (docs/system/specs/mail-acceptance.md). Beleg: LLMs.txt, „Send mail“ und „Multiple recipients, outcomes and retries“."]` |
| decision | `["SEND-003","accept","Geplanter Versand beginnt nicht vor dem Zeitpunkt (docs/system/specs/mail-acceptance.md). Beleg: LLMs.txt, „Scheduled delivery“; Architekturdokumentation, „Geplanter Versand“."]` |
| decision | `["SUP-001","accept","Gesperrte Empfänger erhalten keine Nachricht (docs/system/specs/recipient-suppression.md). Beleg: LLMs.txt, „Recipient suppressions“; archivierter Plan zur Empfängersperrliste, R1 und R2."]` |
| decision | `["SUP-002","accept","Ein endgültiger Bounce sperrt den Empfänger einmalig (docs/system/specs/recipient-suppression.md). Beleg: LLMs.txt, „Recipient suppressions“; archivierter Plan zur Empfängersperrliste, R3."]` |
| detail | `"Inventory snapshot: 9576b835df1c66a4ef34ca1d67b65808355d97716717dca22868c1e1759c9500"` |
| detail | `"Record prior: absent"` |
| detail | `"tracker-reconciliation/v1 {\"closures\":[],\"comments\":[],\"imports\":[],\"labels\":[],\"repository\":\"github.com/sebastian-software/relanto\"}"` |
| detail | `"Staged target commit: 11a03c85734c93f7c894cd5b87f38ee72df11e22"` |
| detail | `"Uninstalled inventory snapshot: 26d4ca8febf59e98a2ce612112a0311ff69b135fa75bd78a584d5aa789dfa489"` |
| detail | `"Architektur- und Testdokumentation nennen 29 OpenAPI-Operationen. Die Spezifikation enthält 32."` |
| detail | `"Die Architekturdokumentation nennt Schema-Version 16 und führt Empfängersperren in der Modul- und Tabellenliste nicht auf. Der Code ist bei Version 17."` |
| detail | `"Die Architekturdokumentation lässt den Worker bei der ersten Anfrage starten. Im Code startet er mit dem Serverprozess."` |
| detail | `"AGENTS.md, Architektur- und Health-Dokumentation nennen React Router 7. Installiert ist Version 8."` |
| detail | `"Die Beispiele in LLMs.txt zeigen Client-Secrets mit dem Präfix relanto_secret_. Der Code erzeugt mlr_."` |
| detail | `"Laut LLMs.txt wird eine ungültige principalId beim Anlegen eines Tokens abgelehnt. Die Antwort ist ein allgemeiner HTTP-Status 500."` |
| detail | `"Die Beschreibung des Token-Endpunkts nennt den HTTP-Status 429 nicht. Der Status 503 bei Störungen der Authentifizierung ist nicht dokumentiert."` |
| detail | `"Laut Dokumentation bedeutet delivered, dass jeder Empfänger angenommen wurde. Bei einfacher Adressierung mit Cc- oder Bcc-Headern wertet der Code Teilablehnungen nicht aus."` |
| detail | `"recipientOutcomes erscheint auch bei einfacher Adressierung, wenn einer von mehreren Header-Empfängern gesperrt ist. GET /api/v1/config liefert sendRateLimitPerMinute ohne Beschreibung."` |
| detail | `"„List SMTP configs“ beschreibt das Verhalten für Anwendungs-Tokens, die den dafür nötigen Scope nicht erhalten können."` |
| detail | `"Laut JSDoc von updateTokenScopes behalten alte Zugriffstokens ihre Scopes bis zum Ablauf. Im Code macht die Änderung sie ungültig."` |
| candidateDigest | `"bae74ce03cf1b7dcf0db487abd748c878a7543a79995c7ec175f4312d98e3ee0"` |
| confirmation | `"74481b4536329591bb8da0c1806af91c5125f31d6494ec1cf26a09a9eeedd3c6"` |
