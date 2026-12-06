import { t } from "@palamedes/core/macro";
import {
  getApplicationSetupStatus,
  getDashboardStats,
  listApiFailures,
  listApplications,
  listDashboardJobs,
} from "@relanto/backend";
import { Link } from "react-router";

import type { Route } from "./+types/dashboard";

import { buildPageMeta } from "../lib/i18n/meta";
import { buttonVariants } from "./dashboard.css";
import { loadDashboardContext } from "./dashboard.data.server";
import {
  card,
  heading,
  issue,
  metricNote,
  metrics,
  metricValue,
  muted,
  pageTitle,
  row,
  textLink,
} from "./dashboard.layout.css";
import { jobsHref, setupHref } from "./dashboard.links";
import { getReadinessLabel } from "./dashboard.readiness";

const OVERVIEW_LIMIT = 4;

export function meta({ matches }: Route.MetaArgs): Route.MetaDescriptors {
  return buildPageMeta(matches, "dashboard");
}

export async function loader({ request }: Route.LoaderArgs) {
  const { locale } = await loadDashboardContext(request);
  const applications = listApplications().map((application) => ({
    ...application,
    status: getApplicationSetupStatus(application.id),
  }));
  const incomplete = applications.filter(({ status }) => status !== "ready");
  const failures = listApiFailures({ limit: 1 });
  const failedJobs = listDashboardJobs({ status: "failed" }).jobs.slice(0, OVERVIEW_LIMIT);

  return {
    failedJobs,
    hasApiFailures: failures.length > 0,
    incomplete: incomplete.slice(0, OVERVIEW_LIMIT),
    locale,
    readyCount: applications.length - incomplete.length,
    stats: getDashboardStats(),
    total: applications.length,
  };
}

export { action } from "./dashboard.action";

export default function Overview({ loaderData }: Route.ComponentProps): React.JSX.Element {
  const { failedJobs, hasApiFailures, incomplete, locale, readyCount, stats, total } = loaderData;
  const inSetupCount = total - readyCount;
  const number = new Intl.NumberFormat(locale);

  return (
    <>
      <header className={heading}>
        <h1 className={pageTitle}>{t`Overview`}</h1>
        <Link className={buttonVariants.primary} to={setupHref()}>{t`Set up an application`}</Link>
      </header>
      <section aria-label={t`Needs attention`} className={card}>
        {incomplete.map((application) => (
          <div className={issue} key={application.id}>
            <span className={row}>
              <strong>{application.label}</strong>
              <span className={muted}>{getReadinessLabel(application.status)}</span>
            </span>
            <Link
              className={textLink}
              to={setupHref({ applicationId: application.id })}
            >{t`Resume setup`}</Link>
          </div>
        ))}
        {failedJobs.map((job) => (
          <div className={issue} key={job.id}>
            <span className={row}>
              <strong>{job.subject}</strong>
              <span className={muted}>{t`Failed`}</span>
            </span>
            <Link
              className={textLink}
              to={`${jobsHref({ applicationId: job.applicationId, status: "failed" })}#job-${job.id}`}
            >{t`View job`}</Link>
          </div>
        ))}
        {hasApiFailures ? (
          <div className={issue}>
            <strong>{t`API failures`}</strong>
            <Link className={textLink} to="/api-failures">{t`View API failures`}</Link>
          </div>
        ) : null}
        {incomplete.length === 0 && failedJobs.length === 0 && !hasApiFailures ? (
          <p>{t`Nothing needs attention.`}</p>
        ) : null}
      </section>
      <dl className={metrics}>
        <div className={card}>
          <dt className={muted}>
            <Link to="/applications">{t`Applications`}</Link>
          </dt>
          <dd className={metricValue}>{number.format(total)}</dd>
          <dd className={metricNote}>{t`${readyCount} ready, ${inSetupCount} in setup`}</dd>
        </div>
        <div className={card}>
          <dt className={muted}>
            <Link to={jobsHref({ status: "sent" })}>{t`Sent · 7 days`}</Link>
          </dt>
          <dd className={metricValue}>{number.format(stats.sent)}</dd>
          {stats.partial ? (
            <dd className={metricNote}>{t`Partial coverage for the last 7 days`}</dd>
          ) : null}
          {stats.failed > 0 ? (
            <dd className={metricNote}>
              <Link
                to={jobsHref({ status: "failed" })}
              >{t`${stats.failed} failed jobs on record`}</Link>
            </dd>
          ) : null}
        </div>
        <div className={card}>
          <dt className={muted}>
            <Link to="/jobs">{t`Queue depth`}</Link>
          </dt>
          <dd className={metricValue}>{number.format(stats.queueDepth)}</dd>
        </div>
      </dl>
    </>
  );
}
