import { plural, t } from "@palamedes/core/macro";
import {
  dashboardSendCutoff,
  getDashboardIntegrationMode,
  listApplicationAdmins,
  listApplications,
  listDashboardJobs,
  mailJobStatusSchema,
} from "@relanto/backend";
import { Link } from "react-router";

import type { Route } from "./+types/dashboard.jobs";
import type { DashboardActionData } from "./dashboard.shared";

import { buildPageMeta } from "../lib/i18n/meta";
import { field } from "../styles/primitives.css";
import { buttonVariants, selectControl } from "./dashboard.css";
import { loadDashboardContext } from "./dashboard.data.server";
import { card, disclosure, heading, muted, pageTitle, row, textLink } from "./dashboard.layout.css";
import { jobsHref } from "./dashboard.links";
import {
  OperationsPicker,
  operationsProfileLabel,
  useOperationsFilters,
} from "./dashboard.operations-filters";
import { formatTimestamp, JobTable } from "./dashboard.view";

export { action } from "./dashboard.action";

export function meta({ matches }: Route.MetaArgs): Route.MetaDescriptors {
  return buildPageMeta(matches, "jobs");
}

function parseSentThrough(raw: null | string): string | undefined {
  if (raw?.length !== 24 || !Number.isFinite(Date.parse(raw))) return undefined;
  if (raw < "0001-01-08") return undefined;
  const normalized = new Date(raw).toISOString();
  return normalized === raw ? normalized : undefined;
}

function readJobFilters(query: URLSearchParams) {
  return {
    applicationId: query.get("applicationId") ?? "",
    before: query.get("before") ?? undefined,
    groupId: query.get("groupId") ?? "",
    jobId: query.get("jobId") ?? undefined,
    rawSentThrough: query.get("sentThrough"),
    status: query.get("status") ?? "",
  };
}

function isJobStatusValid(status: string): boolean {
  return ["", "queue", "waiting"].includes(status) || mailJobStatusSchema.safeParse(status).success;
}

function formatTimeRange(sentThrough: string | undefined, locale: "de" | "en") {
  if (sentThrough === undefined) return undefined;
  return {
    from: formatTimestamp(dashboardSendCutoff(new Date(sentThrough)), locale),
    through: formatTimestamp(sentThrough, locale),
  };
}

export async function loader({ request }: Route.LoaderArgs) {
  const { locale } = await loadDashboardContext(request);
  const { rawSentThrough, ...filters } = readJobFilters(new URL(request.url).searchParams);
  const { groupId, status } = filters;
  const sentThrough = parseSentThrough(rawSentThrough);
  const invalidWindow =
    rawSentThrough !== null && (sentThrough === undefined || !["", "sent"].includes(status));
  const invalidStatus = !isJobStatusValid(status);
  const applications = listApplications();
  const groups = listApplicationAdmins().map((group) => ({
    ...group,
    showProfiles: getDashboardIntegrationMode(group.id) === "managed",
  }));
  return {
    ...(invalidWindow || invalidStatus
      ? { jobs: [], nextBefore: undefined }
      : listDashboardJobs({
          applicationId: filters.applicationId,
          before: filters.before,
          ...(groupId === "" ? {} : { groupId }),
          jobId: filters.jobId,
          ...(sentThrough === undefined ? {} : { sentThrough }),
          status,
        })),
    ...filters,
    applications,
    groups,
    invalidStatus,
    invalidWindow,
    locale,
    sentThrough,
    timeRange: invalidWindow ? undefined : formatTimeRange(sentThrough, locale),
  };
}

type JobsData = Route.ComponentProps["loaderData"];

type OperationsFilters = ReturnType<typeof useOperationsFilters>;

function JobStatusFilter({
  controls,
  invalidStatus,
}: {
  controls: OperationsFilters;
  invalidStatus: boolean;
}): React.JSX.Element {
  const status = controls.filters.get("status") ?? "";
  const sentWindow = controls.filters.has("sentThrough");
  const statuses = [
    { label: t`All statuses`, value: "" },
    { label: t`Queue (waiting and processing)`, value: "queue" },
    { label: t`Waiting`, value: "waiting" },
    { label: t`Queued`, value: "queued" },
    { label: t`Retry scheduled`, value: "retry_scheduled" },
    { label: t`Failed`, value: "failed" },
    { label: t`Sent`, value: "sent" },
    { label: t`Processing`, value: "processing" },
    { label: t`Paused`, value: "paused" },
    { label: t`Cancelled`, value: "cancelled" },
    { label: t`Delivery uncertain`, value: "delivery_uncertain" },
  ];
  const statusExists = statuses.some(({ value }) => value === status);
  const selectsWindow = sentWindow && ["", "sent"].includes(status);

  return (
    <label className={field}>
      {t`Status`}
      <select
        aria-describedby={invalidStatus ? "job-status-invalid" : undefined}
        aria-invalid={invalidStatus || undefined}
        className={selectControl}
        name="status"
        onChange={(event) => {
          controls.apply({ sentThrough: "", status: event.currentTarget.value });
        }}
        value={selectsWindow ? "window" : status}
      >
        {sentWindow ? <option value="window">{t`Sent · 7 days`}</option> : null}
        {statusExists ? null : <option value={status}>{status}</option>}
        {statuses.map((entry) => (
          <option key={entry.value} value={entry.value}>
            {entry.label}
          </option>
        ))}
      </select>
      {invalidStatus ? <span id="job-status-invalid">{t`Choose a valid job status.`}</span> : null}
    </label>
  );
}

function JobScopePicker({
  applications,
  controls,
  groups,
}: Pick<JobsData, "applications" | "groups"> & { controls: OperationsFilters }): React.JSX.Element {
  const groupId = controls.filters.get("groupId") ?? "";
  const applicationId = controls.filters.get("applicationId") ?? "";
  const profileOptions = applications
    .filter((entry) => groupId === "" || entry.applicationAdminId === groupId)
    .map((entry) => ({ id: entry.id, label: operationsProfileLabel(entry, groups) }));
  const groupLabel = groups.find(({ id }) => id === groupId)?.label ?? groupId;
  const profileLabel =
    profileOptions.find(({ id }) => id === applicationId)?.label ?? applicationId;
  const scope = [groupLabel, profileLabel].filter((value) => value.length > 0).join(" · ");

  return (
    <details className={disclosure}>
      <summary>{scope === "" ? t`Filter by application or sending profile` : scope}</summary>
      <div className={row}>
        <OperationsPicker
          label={t`Application`}
          name="groupId"
          onChange={(value) => {
            controls.apply({ applicationId: "", groupId: value });
          }}
          options={groups}
          selectedId={groupId}
        />
        <OperationsPicker
          label={t`Sending profile`}
          name="applicationId"
          onChange={(value) => {
            controls.apply({ applicationId: value });
          }}
          options={profileOptions}
          selectedId={applicationId}
        />
      </div>
    </details>
  );
}

const resetFilters = { applicationId: "", groupId: "", jobId: "", sentThrough: "", status: "" };

function JobsFilters({
  controls,
  data,
}: {
  controls: OperationsFilters;
  data: JobsData;
}): React.JSX.Element {
  const canReset = Object.keys(resetFilters).some((filter) => controls.filters.has(filter));

  return (
    <div className={row}>
      <JobStatusFilter controls={controls} invalidStatus={data.invalidStatus} />
      <JobScopePicker applications={data.applications} controls={controls} groups={data.groups} />
      {canReset ? (
        <button
          className={buttonVariants.secondary}
          onClick={() => {
            controls.apply(resetFilters);
          }}
          type="button"
        >{t`Reset filters`}</button>
      ) : null}
    </div>
  );
}

function jobsResult(count: number, busy: boolean, invalid: boolean): string {
  if (busy) return t`Loading delivery jobs…`;
  if (invalid) return t`Correct the filters to view delivery jobs.`;
  return plural(count, { one: "# job on this page", other: "# jobs on this page" });
}

export default function Jobs({
  actionData,
  loaderData,
}: Pick<Route.ComponentProps, "loaderData"> & {
  actionData?: DashboardActionData;
}): React.JSX.Element {
  const {
    applicationId,
    applications,
    before,
    groupId,
    groups,
    invalidStatus,
    invalidWindow,
    jobId,
    jobs,
    locale,
    nextBefore,
    sentThrough,
    status,
    timeRange,
  } = loaderData;
  const filters = useOperationsFilters();
  const pagination = { applicationId, groupId, jobId, sentThrough, status };
  const invalid = invalidStatus || invalidWindow;
  return (
    <>
      <header className={heading}>
        <h1 className={pageTitle}>{t`Delivery jobs`}</h1>
        <button
          className={buttonVariants.secondary}
          disabled={filters.busy}
          onClick={() => {
            void filters.refresh();
          }}
          type="button"
        >
          {filters.refreshing ? t`Refreshing…` : t`Refresh`}
        </button>
      </header>
      <JobsFilters controls={filters} data={loaderData} />
      {invalidWindow ? (
        <p role="alert">{t`The delivery period in this link is invalid. Reset the filters to continue.`}</p>
      ) : null}
      {timeRange === undefined ? null : (
        <p
          className={muted}
        >{t`Recorded deliveries after ${timeRange.from} through ${timeRange.through}.`}</p>
      )}
      <p className={muted} role="status">
        {jobsResult(jobs.length, filters.busy, invalid)}
      </p>
      <div aria-busy={filters.busy} className={card}>
        {invalid ? null : (
          <JobTable
            actionData={actionData}
            applications={applications}
            groups={groups}
            jobs={jobs}
            locale={locale}
            sentTimes={sentThrough !== undefined}
          />
        )}
      </div>
      <nav aria-label={t`Job pages`} className={row}>
        {before === undefined ? null : (
          <Link className={textLink} to={jobsHref(pagination)}>{t`Newest jobs`}</Link>
        )}
        {nextBefore === undefined ? null : (
          <Link
            className={textLink}
            to={jobsHref({ ...pagination, before: nextBefore })}
          >{t`Older jobs`}</Link>
        )}
      </nav>
    </>
  );
}
