import { t } from "@palamedes/core/macro";
import {
  getApplicationAdminById,
  getApplicationSetupStatus,
  getDashboardApplication,
  getSendRateLimitPerMinute,
  getSmtpConfigByApplicationId,
  listApplicationTokensByApplication,
  listDashboardJobs,
} from "@relanto/backend";
import { Link } from "react-router";

import type { Route } from "./+types/dashboard.application";
import type { DashboardActionData } from "./dashboard.shared";

import { buildPageMeta } from "../lib/i18n/meta";
import { buttonVariants } from "./dashboard.css";
import { loadDashboardContext } from "./dashboard.data.server";
import { heading, muted, pageTitle, row, stack, textLink } from "./dashboard.layout.css";
import { setupHref } from "./dashboard.links";
import { Readiness } from "./dashboard.readiness";
import { ApplicationSections } from "./dashboard.view";

const RECENT_JOBS_LIMIT = 5;

export { action } from "./dashboard.action";

export function meta({ matches }: Route.MetaArgs): Route.MetaDescriptors {
  return buildPageMeta(matches, "applications");
}

export async function loader({ params, request }: Route.LoaderArgs) {
  const { locale } = await loadDashboardContext(request);
  const { applicationId } = params;
  try {
    const application = getDashboardApplication(applicationId);
    return {
      application: {
        ...application,
        config: getSmtpConfigByApplicationId(applicationId),
        tokens: listApplicationTokensByApplication(applicationId),
      },
      jobs: listDashboardJobs({ applicationId }).jobs.slice(0, RECENT_JOBS_LIMIT),
      locale,
      ownerLabel: getApplicationAdminById(application.applicationAdminId).label,
      smtpConfigDefaults: { sendRateLimitPerMinute: getSendRateLimitPerMinute() },
      status: getApplicationSetupStatus(applicationId),
    };
  } catch (error) {
    if (error instanceof Error && error.message === "Application not found") {
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- React Router uses thrown responses for HTTP route errors.
      throw new Response(null, { status: 404 });
    }
    throw error;
  }
}

export default function Application({
  actionData,
  loaderData,
}: {
  actionData?: DashboardActionData;
} & Pick<Route.ComponentProps, "loaderData">): React.JSX.Element {
  const { application, jobs, locale, ownerLabel, smtpConfigDefaults, status } = loaderData;

  return (
    <>
      <header className={stack}>
        <Link className={textLink} to="/applications">{t`Applications`}</Link>
        <div className={heading}>
          <div className={row}>
            <h1 className={pageTitle}>{application.label}</h1>
            <Readiness status={status} />
          </div>
          <Link
            className={buttonVariants.secondary}
            to={setupHref({ applicationId: application.id })}
          >
            {status === "ready" || status === "test_pending" ? t`Send test email` : t`Resume setup`}
          </Link>
        </div>
        <span className={muted}>
          <code>{application.id}</code> · <Link to="/owners">{ownerLabel}</Link>
        </span>
      </header>
      <ApplicationSections
        actionData={actionData}
        application={application}
        jobs={jobs}
        locale={locale}
        smtpConfigDefaults={smtpConfigDefaults}
      />
    </>
  );
}
