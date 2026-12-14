/* eslint-disable compat/compat -- URLs werden auf dem Node-Server ausgewertet. */
import { t } from "@palamedes/core/macro";
import {
  getApplicationAdminById,
  getApplicationSetupStatus,
  getDashboardApplication,
  getDashboardLastSent,
  getDashboardSenderDnsSettings,
  getSendRateLimitPerMinute,
  getSmtpConfigByApplicationId,
  listApplicationTokensByApplication,
  listDashboardJobs,
} from "@relanto/backend";
import { Link } from "react-router";

import type { Route } from "./+types/dashboard.application";
import type { DashboardActionData } from "./dashboard.shared";

import { buildPageMeta } from "../lib/i18n/meta";
import { action as dashboardAction } from "./dashboard.action";
import {
  ApplicationSectionNavigation,
  getSendingProfileSection,
  ProfileFacts,
} from "./dashboard.application-detail";
import { buttonVariants } from "./dashboard.css";
import { loadDashboardContext } from "./dashboard.data.server";
import {
  card,
  disclosure,
  heading,
  muted,
  pageTitle,
  row,
  stack,
  textLink,
} from "./dashboard.layout.css";
import {
  applicationGroupHref,
  applicationHref,
  applicationListFilters,
  applicationListHref,
  setupHref,
} from "./dashboard.links";
import { Readiness } from "./dashboard.readiness";
import { handleSenderDnsAction } from "./dashboard.sender-dns.action.server";
import { ApplicationSections, formatTimestamp } from "./dashboard.view";

const RECENT_JOBS_LIMIT = 5;

// Nur diese Route kennt die DNS-Intents. Alle anderen gehen an die gemeinsame Action.
export async function action(args: Route.ActionArgs): Promise<Response> {
  const response = await handleSenderDnsAction(args.params.applicationId, args.request);
  return response ?? dashboardAction(args);
}

export function meta({ matches }: Route.MetaArgs): Route.MetaDescriptors {
  return buildPageMeta(matches, "applications");
}

export async function loader({ params, request }: Route.LoaderArgs) {
  const { locale } = await loadDashboardContext(request);
  const { applicationId } = params;
  const search = new URL(request.url).searchParams;
  const section = getSendingProfileSection(search.get("section"));
  try {
    const application = getDashboardApplication(applicationId);
    return {
      application: {
        ...application,
        config: getSmtpConfigByApplicationId(applicationId),
        // Nur die SMTP-Sektion zeigt die DNS-Prüfung. Die Action prüft die Konfiguration selbst.
        senderDns: section === "smtp" ? getDashboardSenderDnsSettings(applicationId) : undefined,
        tokens: listApplicationTokensByApplication(applicationId),
      },
      filters: applicationListFilters(search),
      jobs:
        section === "jobs"
          ? listDashboardJobs({ applicationId }).jobs.slice(0, RECENT_JOBS_LIMIT)
          : [],
      lastSent: getDashboardLastSent(applicationId),
      locale,
      ownerLabel:
        application.applicationAdminId === "null"
          ? undefined
          : getApplicationAdminById(application.applicationAdminId).label,
      section,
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
}: Pick<Route.ComponentProps, "loaderData"> & {
  actionData?: DashboardActionData;
}): React.JSX.Element {
  const {
    application,
    filters,
    jobs,
    lastSent,
    locale,
    ownerLabel,
    section,
    smtpConfigDefaults,
    status,
  } = loaderData;
  const sections = (
    <ApplicationSections
      actionData={actionData}
      application={application}
      jobs={jobs}
      locale={locale}
      section={section}
      smtpConfigDefaults={smtpConfigDefaults}
    />
  );

  return (
    <>
      <header className={stack}>
        <nav aria-label={t`Breadcrumb`} className={row}>
          <Link className={textLink} to={applicationListHref(filters)}>
            {t`Applications`}
          </Link>
          {ownerLabel === undefined ? null : (
            <>
              <span aria-hidden="true">/</span>
              <Link
                className={textLink}
                to={applicationGroupHref(application.applicationAdminId, "profiles", filters)}
              >
                {ownerLabel}
              </Link>
            </>
          )}
        </nav>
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
        <ApplicationSectionNavigation
          getHref={(value) => applicationHref(application.id, value, filters)}
          selected={section}
        />
      </header>
      <section className={`${card} ${stack}`}>
        {section === "overview" ? (
          <>
            <ProfileFacts
              activeTokens={
                application.tokens.filter((token) => token.revokedAt === undefined).length
              }
              lastSent={lastSent === undefined ? "—" : formatTimestamp(lastSent, locale)}
              smtpHost={application.config?.host}
              status={status}
            />
            <span className={muted}>
              <code>{application.id}</code>
            </span>
            <details
              className={disclosure}
              open={actionData?.intent === "renameApplication" || undefined}
            >
              <summary>{t`Sending profile settings`}</summary>
              <div>{sections}</div>
            </details>
          </>
        ) : (
          sections
        )}
      </section>
    </>
  );
}
