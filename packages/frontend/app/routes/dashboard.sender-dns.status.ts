import type { SenderDnsCheck, SenderDnsSettings } from "@relanto/backend";

import { t } from "@palamedes/core/macro";

import type {
  SenderDnsCheckActionData,
  SenderDnsSelectorActionData,
} from "./dashboard.sender-dns.shared";

export type CompletedCheck = Extract<SenderDnsCheck, { status: "completed" }>;
type CheckResult = SenderDnsCheckActionData["result"];
type SelectorResult = SenderDnsSelectorActionData["result"];

// Liefert das Prüfergebnis nur, solange es zu den aktuellen Loader-Daten passt.
export function getCurrentCheck(
  result: CheckResult | undefined,
  settings: null | SenderDnsSettings,
): CompletedCheck | undefined {
  return result?.status === "completed" &&
    settings !== null &&
    result.applicationId === settings.applicationId &&
    result.configId === settings.configId &&
    result.domain === settings.domain &&
    result.selector === settings.selector
    ? result
    : undefined;
}

function describeFailedCheck(status: Exclude<CheckResult["status"], "completed">): string {
  switch (status) {
    case "config_missing":
      return t`The SMTP configuration no longer exists. No DNS lookup was started.`;
    case "config_stale":
      return t`The SMTP configuration has been replaced. Review the saved values and run the check again.`;
    case "configuration_error":
      return t`No DNS lookup was started because the saved default from address cannot be used.`;
    case "failed":
      return t`The DNS check could not be completed. Please try again.`;
  }
}

export function getCheckStatus(
  result: CheckResult | undefined,
  settings: null | SenderDnsSettings,
): string {
  if (result === undefined) {
    return "";
  }
  if (result.status !== "completed") {
    return describeFailedCheck(result.status);
  }
  if (getCurrentCheck(result, settings) === undefined) {
    return t`The saved settings have changed since the last check. Run the check again.`;
  }
  return Object.values(result.records).some(({ status }) => status === "dns_error")
    ? t`DNS check completed. At least one lookup failed. Run the check again in a few minutes.`
    : t`DNS check completed.`;
}

function describeRejectedSelector(
  status: Exclude<SelectorResult["status"], "cleared" | "saved">,
): string {
  switch (status) {
    case "config_missing":
      return t`The SMTP configuration no longer exists. The selector was not saved.`;
    case "config_stale":
      return t`The SMTP configuration has been replaced. Review the saved values and save the selector again.`;
    case "failed":
      return t`The selector could not be saved. Please try again.`;
    case "invalid_selector":
      return t`The selector was not saved. Correct the value and try again.`;
    case "locked":
      return t`The SMTP configuration is locked. The selector was not saved.`;
  }
}

export function getSelectorStatus(
  data: SenderDnsSelectorActionData | undefined,
  settings: null | SenderDnsSettings,
): string {
  if (data === undefined) {
    return "";
  }
  const { configId, result } = data;
  if (configId !== settings?.configId) {
    return "";
  }
  if (result.status !== "cleared" && result.status !== "saved") {
    return describeRejectedSelector(result.status);
  }
  const savedSelector = result.status === "saved" ? result.selector : null;
  if (savedSelector !== settings.selector) {
    return "";
  }
  return savedSelector === null
    ? t`DKIM selector removed.`
    : t`DKIM selector saved. It applies from the next check.`;
}
