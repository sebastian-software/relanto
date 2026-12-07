import { getDashboardIntegrationMode } from "@relanto/backend";

import type { Route } from "./+types/dashboard.profile-create";

import { buildPageMeta } from "../lib/i18n/meta";
import { ApplicationCreateForm } from "./dashboard.application-create.form";
import { createApplicationOrProfile } from "./dashboard.application-create.server";
import { requireApplicationGroup } from "./dashboard.application-group.server";
import { loadDashboardContext } from "./dashboard.data.server";

export function meta({ matches }: Route.MetaArgs): Route.MetaDescriptors {
  return buildPageMeta(matches, "applications");
}

export async function loader({ params, request }: Route.LoaderArgs) {
  await loadDashboardContext(request);
  const { id, label } = requireApplicationGroup(params.groupId);
  return { id, label, mode: getDashboardIntegrationMode(id) };
}

export async function action({ params, request }: Route.ActionArgs) {
  return createApplicationOrProfile(request, params.groupId);
}

export default function NewProfile({
  actionData,
  loaderData,
}: Route.ComponentProps): React.JSX.Element {
  return <ApplicationCreateForm actionData={actionData} group={loaderData} />;
}
