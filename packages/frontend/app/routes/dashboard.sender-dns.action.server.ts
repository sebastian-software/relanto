import { runDashboardSenderDnsCheck, updateDashboardSenderDnsSelector } from "@relanto/backend";

import { requireSystemAdminUser } from "../lib/server/auth.server";
import { ensureRuntimeStarted } from "../lib/server/bootstrap.server";
import {
  CHECK_SENDER_DNS_INTENT,
  type SenderDnsCheckActionData,
  type SenderDnsSelectorActionData,
  UPDATE_SENDER_DNS_SELECTOR_INTENT,
} from "./dashboard.sender-dns.shared";
import { requireMethod } from "./require-method";

type SenderDnsTarget = { applicationId: string; configId: string };

async function checkSenderDns(target: SenderDnsTarget): Promise<SenderDnsCheckActionData> {
  const intent = CHECK_SENDER_DNS_INTENT;
  try {
    return { intent, result: await runDashboardSenderDnsCheck(target) };
  } catch {
    return { intent, result: { status: "failed" } };
  }
}

function updateSelector(
  actorId: string,
  target: SenderDnsTarget,
  selector: FormDataEntryValue | null,
): SenderDnsSelectorActionData {
  const { configId } = target;
  const intent = UPDATE_SENDER_DNS_SELECTOR_INTENT;
  // Nur ein ausdrücklich leeres Feld löscht den Selektor, ein fehlendes nicht.
  if (typeof selector !== "string") {
    return { configId, intent, result: { status: "failed" } };
  }
  try {
    const result = updateDashboardSenderDnsSelector(actorId, { ...target, selector });
    return { configId, intent, result };
  } catch {
    return { configId, intent, result: { status: "failed" } };
  }
}

/**
 * Verarbeitet die beiden DNS-Intents des Versandprofils.
 *
 * Alle Ergebnisse kommen mit Status 200 zurück. Bei 4xx und 5xx lädt React Router
 * die Loader-Daten nicht neu, und eine ersetzte Konfiguration bliebe sichtbar.
 *
 * @param applicationId - Anwendung aus den Parametern der Route.
 * @param request - POST-Request. Der Body bleibt für die gemeinsame Action lesbar.
 * @returns Die Antwort oder `null` für alle anderen Intents.
 */
export async function handleSenderDnsAction(
  applicationId: string,
  request: Request,
): Promise<null | Response> {
  requireMethod(request, "POST");
  ensureRuntimeStarted();
  const user = await requireSystemAdminUser(request);

  const formData = await request.clone().formData();
  const configId = formData.get("configId");
  const target = { applicationId, configId: typeof configId === "string" ? configId : "" };
  const intent = formData.get("intent");
  if (intent === CHECK_SENDER_DNS_INTENT) {
    return Response.json(await checkSenderDns(target));
  }
  return intent === UPDATE_SENDER_DNS_SELECTOR_INTENT
    ? Response.json(updateSelector(user.oidcSubject, target, formData.get("selector")))
    : null;
}
