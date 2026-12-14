import type { SenderDnsCheck, SenderDnsSelectorUpdate } from "@relanto/backend";

export const CHECK_SENDER_DNS_INTENT = "checkSenderDns";
export const UPDATE_SENDER_DNS_SELECTOR_INTENT = "updateSenderDnsSelector";

type UnexpectedFailure = { status: "failed" };

export type SenderDnsCheckActionData = {
  intent: typeof CHECK_SENDER_DNS_INTENT;
  result: SenderDnsCheck | UnexpectedFailure;
};

export type SenderDnsSelectorActionData = {
  /** Konfiguration, an die das Formular adressiert war. */
  configId: string;
  intent: typeof UPDATE_SENDER_DNS_SELECTOR_INTENT;
  result: SenderDnsSelectorUpdate | UnexpectedFailure;
};

// Prüft Intent und Ergebnisform. Die gemeinsame Dashboard-Action spiegelt unbekannte Intents
// ohne `result` zurück; solche Daten dürfen das Panel nicht erreichen.
function hasResult(
  data: unknown,
  intent: string,
): data is { intent: string; result: { status: string } } {
  if (typeof data !== "object" || data === null || !("intent" in data) || data.intent !== intent) {
    return false;
  }
  const result = "result" in data ? data.result : undefined;
  return (
    typeof result === "object" &&
    result !== null &&
    "status" in result &&
    typeof result.status === "string"
  );
}

// Erkennt die Antwort einer Prüfung in den Action-Daten der Route (Absenden ohne JavaScript).
export function isSenderDnsCheckActionData(data: unknown): data is SenderDnsCheckActionData {
  return hasResult(data, CHECK_SENDER_DNS_INTENT);
}

// Erkennt die Antwort einer Selektor-Änderung in den Action-Daten der Route.
export function isSenderDnsSelectorActionData(data: unknown): data is SenderDnsSelectorActionData {
  return (
    hasResult(data, UPDATE_SENDER_DNS_SELECTOR_INTENT) &&
    "configId" in data &&
    typeof data.configId === "string"
  );
}
