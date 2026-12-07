import { t } from "@palamedes/core/macro";
import { getDashboardStats, listApiFailures, listDashboardJobs } from "@relanto/backend";
import { Link } from "react-router";

import type { Route } from "./+types/dashboard";

import { buildPageMeta } from "../lib/i18n/meta";
import { listApplicationGroups } from "./dashboard.application-group.server";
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
import { applicationCreateHref, jobsHref, setupHref } from "./dashboard.links";
import { operationsProfileLabel } from "./dashboard.operations-filters";
import { getReadinessLabel } from "./dashboard.readiness";

const OVERVIEW_LIMIT = 4;

export function meta({ matches }: Route.MetaArgs): Route.MetaDescriptors {
  return buildPageMeta(matches, "dashboard");
}

export async function loader({ request }: Route.LoaderArgs) {
  const { locale } = await loadDashboardContext(request);
  const now = new Date();
  const groups = listApplicationGroups();
  const profiles = groups.flatMap((group) => group.profiles);
  const setupNeeded = profiles.filter(
    ({ status }) => status !== "ready" && status !== "test_pending",
  );
  const testPending = profiles.filter(({ status }) => status === "test_pending");
  const attention = [...setupNeeded, ...testPending];
  const showAll = new URL(request.url).searchParams.get("attention") === "all";
  const failures = listApiFailures({ limit: 1 });
  const failedJobs = listDashboardJobs({ status: "failed" }).jobs.slice(0, OVERVIEW_LIMIT);

  return {
    attention: showAll ? attention : attention.slice(0, OVERVIEW_LIMIT),
    failedJobs,
    groups,
    hasApiFailures: failures.length > 0,
    hasMoreAttention: !showAll && attention.length > OVERVIEW_LIMIT,
    locale,
    now: now.toISOString(),
    profiles,
    showAll,
    stats: getDashboardStats(now),
  };
}

export { action } from "./dashboard.action";

type OverviewData = Route.ComponentProps["loaderData"];

function Attention({
  attention,
  failedJobs,
  groups,
  hasApiFailures,
  hasMoreAttention,
  profiles,
  showAll,
}: Pick<
  OverviewData,
  | "attention"
  | "failedJobs"
  | "groups"
  | "hasApiFailures"
  | "hasMoreAttention"
  | "profiles"
  | "showAll"
>): React.JSX.Element {
  return (
    <section aria-label={t`Needs attention`} className={card}>
      {attention.map((profile) => (
        <div className={issue} key={profile.id}>
          <span className={row}>
            <strong>{operationsProfileLabel(profile, groups)}</strong>
            <span className={muted}>
              {profile.status === "test_pending"
                ? t`Dashboard test pending`
                : getReadinessLabel(profile.status)}
            </span>
          </span>
          <Link className={textLink} to={setupHref({ applicationId: profile.id })}>
            {profile.status === "test_pending" ? t`Send test email` : t`Resume setup`}
          </Link>
        </div>
      ))}
      {hasMoreAttention || showAll ? (
        <div className={issue}>
          <Link className={textLink} preventScrollReset to={showAll ? "/" : "/?attention=all"}>
            {showAll ? t`Show fewer profiles` : t`Show all profiles needing attention`}
          </Link>
        </div>
      ) : null}
      {failedJobs.map((job) => {
        const profile = profiles.find(({ id }) => id === job.applicationId);
        return (
          <div className={issue} key={job.id}>
            <span className={row}>
              <strong>{job.subject}</strong>
              <span className={muted}>
                {t`Failed`}
                {profile === undefined ? null : ` · ${operationsProfileLabel(profile, groups)}`}
              </span>
            </span>
            <Link
              className={textLink}
              to={`${jobsHref({ jobId: job.id })}#job-${job.id}`}
            >{t`View job`}</Link>
          </div>
        );
      })}
      {hasApiFailures ? (
        <div className={issue}>
          <strong>{t`API failures`}</strong>
          <Link className={textLink} to="/api-failures">{t`View API failures`}</Link>
        </div>
      ) : null}
      {attention.length === 0 && failedJobs.length === 0 && !hasApiFailures ? (
        <p>{t`Nothing needs attention.`}</p>
      ) : null}
    </section>
  );
}

export default function Overview({ loaderData }: Route.ComponentProps): React.JSX.Element {
  const { groups, locale, now, stats } = loaderData;
  const number = new Intl.NumberFormat(locale);
  const readyCount = groups.filter(({ readiness }) => readiness === "ready").length;
  const inSetupCount = groups.filter(({ readiness }) => readiness === "incomplete").length;

  return (
    <>
      <header className={heading}>
        <h1 className={pageTitle}>{t`Overview`}</h1>
        <Link
          className={buttonVariants.primary}
          to={applicationCreateHref()}
        >{t`Create application`}</Link>
      </header>
      <Attention {...loaderData} />
      <dl className={metrics}>
        <div className={card}>
          <dt className={muted}>
            <Link to="/applications">{t`Applications`}</Link>
          </dt>
          <dd className={metricValue}>{number.format(groups.length)}</dd>
          <dd className={metricNote}>{t`${readyCount} ready, ${inSetupCount} in setup`}</dd>
        </div>
        <div className={card}>
          <dt className={muted}>
            <Link to={jobsHref({ sentThrough: now, status: "sent" })}>{t`Sent · 7 days`}</Link>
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
            <Link to={jobsHref({ status: "queue" })}>{t`Queue depth`}</Link>
          </dt>
          <dd className={metricValue}>{number.format(stats.queueDepth)}</dd>
        </div>
      </dl>
    </>
  );
}
