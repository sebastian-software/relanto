import type { DashboardDraft, DashboardSetupStep } from "@relanto/backend";

export const steps: readonly DashboardSetupStep[] = [
  "owner",
  "application",
  "smtp",
  "token",
  "test",
];
export const applicationScopes = ["send", "readStatus", "readConfig", "validate"] as const;

export function setupUrl(draft: DashboardDraft, step?: DashboardSetupStep): string {
  const parameters =
    draft.applicationId === null
      ? new URLSearchParams({ draftId: draft.id })
      : new URLSearchParams({ applicationId: draft.applicationId });
  if (step) {
    parameters.set("step", step);
  }
  return `/applications/setup?${parameters}`;
}
