import { t } from "@palamedes/core/macro";
import { listApplications, listDashboardJobs } from "@relanto/backend";
import { Form, Link, useRevalidator } from "react-router";

import type { Route } from "./+types/dashboard.jobs";
import type { DashboardActionData } from "./dashboard.shared";

import { buildPageMeta } from "../lib/i18n/meta";
import { buttonVariants, selectControl } from "./dashboard.css";
import { loadDashboardContext } from "./dashboard.data.server";
import { card, heading, pageTitle, row, textLink } from "./dashboard.layout.css";
import { jobsHref } from "./dashboard.links";
import { JobTable } from "./dashboard.view";

export { action } from "./dashboard.action";

export function meta({ matches }: Route.MetaArgs): Route.MetaDescriptors {
  return buildPageMeta(matches, "jobs");
}

export async function loader({ request }: Route.LoaderArgs) {
  const { locale } = await loadDashboardContext(request);
  const query = new URL(request.url).searchParams;
  const applicationId = query.get("applicationId") ?? "";
  const status = query.get("status") ?? "";
  const before = query.get("before") ?? undefined;
  const jobId = query.get("jobId") ?? undefined;
  const applications = listApplications();
  return {
    ...listDashboardJobs({ applicationId, before, jobId, status }),
    applicationId,
    applications,
    before,
    locale,
    status,
  };
}

export default function Jobs({
  actionData,
  loaderData,
}: {
  actionData?: DashboardActionData;
} & Pick<Route.ComponentProps, "loaderData">): React.JSX.Element {
  const { applicationId, applications, before, jobs, locale, nextBefore, status } = loaderData;
  const refresh = useRevalidator();
  const refreshing = refresh.state !== "idle";
  const statuses = [
    { label: t`All statuses`, value: "" },
    { label: t`Waiting`, value: "waiting" },
    { label: t`Failed`, value: "failed" },
    { label: t`Sent`, value: "sent" },
    { label: t`Processing`, value: "processing" },
    { label: t`Paused`, value: "paused" },
    { label: t`Cancelled`, value: "cancelled" },
    { label: t`Delivery uncertain`, value: "delivery_uncertain" },
  ];

  return (
    <>
      <header className={heading}>
        <h1 className={pageTitle}>{t`Jobs`}</h1>
        <button
          aria-live="polite"
          className={buttonVariants.secondary}
          disabled={refreshing}
          onClick={() => {
            void refresh.revalidate();
          }}
          type="button"
        >
          {refreshing ? t`Refreshing…` : t`Refresh`}
        </button>
      </header>
      <Form className={row} key={`${status}|${applicationId}`} method="get">
        <label>
          {t`Status`}{" "}
          <select className={selectControl} defaultValue={status} name="status">
            {statuses.map((entry) => (
              <option key={entry.value} value={entry.value}>
                {entry.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t`Application`}{" "}
          <select className={selectControl} defaultValue={applicationId} name="applicationId">
            <option value="">{t`All applications`}</option>
            {applications.map((application) => (
              <option key={application.id} value={application.id}>
                {application.label}
              </option>
            ))}
          </select>
        </label>
        <button className={buttonVariants.secondary} type="submit">{t`Apply filters`}</button>
      </Form>
      <div aria-busy={refreshing} className={card}>
        <JobTable actionData={actionData} applications={applications} jobs={jobs} locale={locale} />
      </div>
      <nav aria-label={t`Job pages`} className={row}>
        {before === undefined ? null : (
          <Link
            className={textLink}
            to={jobsHref({ applicationId, status })}
          >{t`Newest jobs`}</Link>
        )}
        {nextBefore === undefined ? null : (
          <Link
            className={textLink}
            to={jobsHref({ applicationId, before: nextBefore, status })}
          >{t`Older jobs`}</Link>
        )}
      </nav>
    </>
  );
}
