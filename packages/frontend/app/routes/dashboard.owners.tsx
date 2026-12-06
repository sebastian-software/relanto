import { t } from "@palamedes/core/macro";
import {
  listApplicationAdmins,
  listApplicationAdminTokens,
  listApplications,
} from "@relanto/backend";
import { useState } from "react";
import { Link } from "react-router";

import type { Route } from "./+types/dashboard.owners";
import type { DashboardActionData } from "./dashboard.shared";

import { buildPageMeta } from "../lib/i18n/meta";
import { loadDashboardContext } from "./dashboard.data.server";
import { disclosure, heading, pageTitle, row, stack, textLink } from "./dashboard.layout.css";
import { applicationHref } from "./dashboard.links";
import { AdminCard, CreateOwnerForm } from "./dashboard.view";

export { action } from "./dashboard.action";

export function meta({ matches }: Route.MetaArgs): Route.MetaDescriptors {
  return buildPageMeta(matches, "owners");
}

export async function loader({ request }: Route.LoaderArgs) {
  const { locale } = await loadDashboardContext(request);
  const admins = listApplicationAdmins().map((admin) => ({
    ...admin,
    applications: listApplications(admin.id),
    tokens: listApplicationAdminTokens(admin.id),
  }));
  return { admins, locale };
}

export default function Owners({
  actionData,
  loaderData,
}: Pick<Route.ComponentProps, "loaderData"> & {
  actionData?: DashboardActionData;
}): React.JSX.Element {
  const { admins, locale } = loaderData;
  const [openAdminId, setOpenAdminId] = useState<string>();
  const showCreate = actionData?.intent === "createApplicationAdmin" || admins.length === 0;

  return (
    <>
      <header className={heading}>
        <h1 className={pageTitle}>{t`Owners`}</h1>
      </header>
      <details className={disclosure} open={showCreate || undefined}>
        <summary>{t`Add owner`}</summary>
        <div className={stack}>
          <CreateOwnerForm actionData={actionData} />
        </div>
      </details>
      <div className={stack}>
        {admins.map((admin) => (
          <section className={stack} key={admin.id}>
            <AdminCard
              actionData={actionData}
              admin={admin}
              isOpen={openAdminId === admin.id}
              locale={locale}
              onToggle={() => {
                setOpenAdminId((current) => (current === admin.id ? undefined : admin.id));
              }}
            />
            {admin.applications.length > 0 ? (
              <div aria-label={t`Assigned applications`} className={row}>
                {admin.applications.map((application) => (
                  <Link
                    className={textLink}
                    key={application.id}
                    to={applicationHref(application.id)}
                  >
                    {application.label}
                  </Link>
                ))}
              </div>
            ) : null}
          </section>
        ))}
      </div>
    </>
  );
}
