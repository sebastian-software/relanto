import { t } from "@palamedes/core/macro";
import { createDashboardIntegration, createDashboardProfile } from "@relanto/backend";
import { data, redirect } from "react-router";

import type { ApplicationCreateResult } from "./dashboard.application-create.form";

import { requireApplicationGroup } from "./dashboard.application-group.server";
import { loadDashboardContext } from "./dashboard.data.server";
import { applicationGroupHref } from "./dashboard.links";
import { setupUrl } from "./dashboard.wizard.shared";
import { requireMethod } from "./require-method";

function createFailure(result: ApplicationCreateResult, status = 400) {
  return data(result, { status });
}

function readLabel(form: FormData): string {
  const label = form.get("label");
  return typeof label === "string" ? label.trim() : "";
}

function readMode(form: FormData): ApplicationCreateResult["mode"] {
  const mode = form.get("mode");
  return mode === "simple" || mode === "managed" ? mode : undefined;
}

function readCreation(form: FormData, groupId: string | undefined) {
  const label = readLabel(form);
  const mode = readMode(form);
  const labelError =
    label.length === 0 || label.length > 70
      ? t`Enter a name between 1 and 70 characters.`
      : undefined;
  const modeError =
    groupId === undefined && mode === undefined ? t`Choose how to use Relanto.` : undefined;
  return { label, labelError, mode, modeError };
}

function saveApplication(
  subject: string,
  label: string,
  mode: NonNullable<ApplicationCreateResult["mode"]>,
) {
  const { group, setup } = createDashboardIntegration(subject, { label, mode });
  return redirect(
    setup ? setupUrl(setup.draft) : applicationGroupHref(group.id, "management-tokens"),
    303,
  );
}

export async function createApplicationOrProfile(request: Request, groupId?: string) {
  requireMethod(request, "POST");
  const { user } = await loadDashboardContext(request);
  if (
    request.headers.get("origin") !==
    new URL(process.env.POCKET_ID_REDIRECT_URI ?? request.url).origin
  ) {
    return createFailure({ error: t`This request must come from the dashboard.` }, 403);
  }

  if (groupId !== undefined) requireApplicationGroup(groupId);
  const creation = readCreation(await request.formData(), groupId);
  if (creation.labelError !== undefined || creation.modeError !== undefined) {
    return createFailure(creation);
  }

  const { label, mode } = creation;
  try {
    if (groupId === undefined) return saveApplication(user.oidcSubject, label, mode ?? "simple");
    const setup = createDashboardProfile(user.oidcSubject, { groupId, label });
    return redirect(setupUrl(setup.draft), 303);
  } catch {
    return createFailure({
      error:
        groupId === undefined
          ? t`Could not create the application.`
          : t`Could not create the sending profile.`,
      label,
      mode,
    });
  }
}
