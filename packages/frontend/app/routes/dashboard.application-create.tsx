import type { Route } from "./+types/dashboard.application-create";

import { buildPageMeta } from "../lib/i18n/meta";
import { ApplicationCreateForm } from "./dashboard.application-create.form";
import { createApplicationOrProfile } from "./dashboard.application-create.server";
import { loadDashboardContext } from "./dashboard.data.server";

export function meta({ matches }: Route.MetaArgs): Route.MetaDescriptors {
  return buildPageMeta(matches, "applications");
}

export async function loader({ request }: Route.LoaderArgs) {
  await loadDashboardContext(request);
  return null;
}

export async function action({ request }: Route.ActionArgs) {
  return createApplicationOrProfile(request);
}

export default function NewApplication({ actionData }: Route.ComponentProps): React.JSX.Element {
  return <ApplicationCreateForm actionData={actionData} />;
}
