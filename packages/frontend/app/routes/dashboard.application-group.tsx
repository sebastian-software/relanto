/* eslint-disable compat/compat -- URLs werden auf dem Node-Server ausgewertet. */
import { t } from "@palamedes/core/macro";
import {
  getDashboardApplication,
  getDashboardIntegrationMode,
  getDashboardSenderDnsSettings,
  getSendRateLimitPerMinute,
  getSmtpConfigByApplicationId,
  listApplicationAdminTokens,
  listApplications,
  listApplicationTokensByApplication,
  listDashboardJobs,
} from "@relanto/backend";
import { Link } from "react-router";

import type { Route } from "./+types/dashboard.application-group";
import type { DashboardActionData } from "./dashboard.shared";

import { buildPageMeta } from "../lib/i18n/meta";
import {
  ApplicationFacts,
  ApplicationSectionNavigation,
  formatTestStatus,
  getApplicationSection,
  ProfileFacts,
} from "./dashboard.application-detail";
import {
  profileSummary,
  requireApplicationGroup,
  summarizeProfiles,
} from "./dashboard.application-group.server";
import { applicationTable } from "./dashboard.applications.css";
import { buttonVariants } from "./dashboard.css";
import { loadDashboardContext } from "./dashboard.data.server";
import {
  card,
  disclosure,
  heading,
  muted,
  pageTitle,
  stack,
  tableScroll,
  textLink,
} from "./dashboard.layout.css";
import {
  applicationGroupHref,
  applicationHref,
  applicationListFilters,
  applicationListHref,
  jobsHref,
  profileCreateHref,
  setupHref,
} from "./dashboard.links";
import { Readiness } from "./dashboard.readiness";
import {
  AdminManagement,
  AdminNameForm,
  ApplicationSections,
  formatTimestamp,
  JobTable,
} from "./dashboard.view";

export { action } from "./dashboard.action";

export function meta({ matches }: Route.MetaArgs): Route.MetaDescriptors {
  return buildPageMeta(matches, "applications");
}

function loadSimpleProfile(profile: ReturnType<typeof profileSummary>, section: string) {
  return {
    ...profile,
    ...getDashboardApplication(profile.id),
    config: getSmtpConfigByApplicationId(profile.id),
    // Nur die SMTP-Sektion zeigt die DNS-Prüfung.
    senderDns: section === "smtp" ? getDashboardSenderDnsSettings(profile.id) : undefined,
    tokens: listApplicationTokensByApplication(profile.id),
  };
}

export async function loader({ params, request }: Route.LoaderArgs) {
  const { locale } = await loadDashboardContext(request);
  const group = requireApplicationGroup(params.groupId);
  const profiles = listApplications(group.id).map(profileSummary);
  const firstProfile = profiles.at(0);
  const managed = getDashboardIntegrationMode(group.id) === "managed" || firstProfile === undefined;
  const search = new URL(request.url).searchParams;
  const section = getApplicationSection(search.get("section"), managed);
  return {
    filters: applicationListFilters(search),
    group,
    jobs: section === "jobs" ? listDashboardJobs({ groupId: group.id }).jobs.slice(0, 5) : [],
    lastSent: summarizeProfiles(profiles).lastSent,
    locale,
    managed,
    managementTokens:
      managed && (section === "overview" || section === "management-tokens")
        ? listApplicationAdminTokens(group.id)
        : [],
    profile: managed ? null : loadSimpleProfile(firstProfile, section),
    profiles,
    section,
    smtpConfigDefaults: { sendRateLimitPerMinute: getSendRateLimitPerMinute() },
  };
}

type GroupData = Route.ComponentProps["loaderData"];

function GroupProfiles({
  filters,
  group,
  locale,
  profiles,
}: Pick<GroupData, "filters" | "group" | "locale" | "profiles">): React.JSX.Element {
  return (
    <section className={`${card} ${stack}`}>
      <header className={heading}>
        <h2>{t`Sending profiles`}</h2>
        <Link className={buttonVariants.primary} to={profileCreateHref(group.id, filters)}>
          {t`Create sending profile`}
        </Link>
      </header>
      {profiles.length === 0 ? (
        <p>{t`No sending profiles yet. Create a profile here or through the API.`}</p>
      ) : (
        <div className={tableScroll}>
          <table className={applicationTable}>
            <thead>
              <tr>
                <th scope="col">{t`Sending profile`}</th>
                <th scope="col">{t`Setup`}</th>
                <th scope="col">{t`Last sent`}</th>
                <th scope="col">{t`Dashboard test`}</th>
              </tr>
            </thead>
            <tbody>
              {profiles.map(({ id, label, lastSent, status }) => (
                <tr key={id}>
                  <th scope="row">
                    <Link className={textLink} to={applicationHref(id, undefined, filters)}>
                      {label}
                    </Link>
                  </th>
                  <td>
                    <Readiness status={status === "test_pending" ? "ready" : status} />
                  </td>
                  <td>{lastSent === undefined ? "—" : formatTimestamp(lastSent, locale)}</td>
                  <td>{formatTestStatus(status)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function GroupOverview({
  actionData,
  loaderData,
}: {
  actionData: DashboardActionData | undefined;
  loaderData: GroupData;
}): React.JSX.Element {
  const { filters, group, lastSent, locale, managementTokens, profile, profiles } = loaderData;
  const lastSentLabel = lastSent === undefined ? "—" : formatTimestamp(lastSent, locale);
  return (
    <section className={`${card} ${stack}`}>
      {profile ? (
        <ProfileFacts
          activeTokens={profile.tokens.filter((token) => token.revokedAt === undefined).length}
          lastSent={lastSentLabel}
          smtpHost={profile.config?.host}
          status={profile.status}
        />
      ) : (
        <ApplicationFacts
          facts={[
            { label: t`Sending profiles`, value: profiles.length },
            {
              label: t`Active management tokens`,
              value: managementTokens.filter((token) => token.revokedAt === undefined).length,
            },
            { label: t`Last sent`, value: lastSentLabel },
          ]}
        />
      )}
      <span className={muted}>
        <code>{group.id}</code>
      </span>
      <details
        className={disclosure}
        open={actionData?.intent === "renameApplicationAdmin" || undefined}
      >
        <summary>{t`Application settings`}</summary>
        <div>
          <AdminNameForm actionData={actionData} admin={group} />
        </div>
      </details>
      {profile ? (
        <div>
          <Link className={textLink} to={profileCreateHref(group.id, filters)}>
            {t`Add another sending profile`}
          </Link>
        </div>
      ) : null}
    </section>
  );
}

function GroupSection({
  actionData,
  loaderData,
}: {
  actionData: DashboardActionData | undefined;
  loaderData: GroupData;
}): React.JSX.Element {
  const {
    filters,
    group,
    jobs,
    locale,
    managementTokens,
    profile,
    profiles,
    section,
    smtpConfigDefaults,
  } = loaderData;
  switch (section) {
    case "api-tokens":
    case "smtp":
      return (
        <section className={`${card} ${stack}`}>
          {profile ? (
            <ApplicationSections
              actionData={actionData}
              application={profile}
              jobs={[]}
              locale={locale}
              section={section}
              smtpConfigDefaults={smtpConfigDefaults}
            />
          ) : null}
        </section>
      );
    case "jobs":
      return (
        <section className={`${card} ${stack}`}>
          <Link
            className={textLink}
            to={jobsHref({ groupId: group.id })}
          >{t`View all delivery jobs`}</Link>
          <JobTable
            actionData={actionData}
            applications={profile ? [{ ...profile, label: group.label }] : profiles}
            groups={profile ? [group] : undefined}
            jobs={jobs}
            locale={locale}
          />
        </section>
      );
    case "management-tokens":
      return (
        <section className={`${card} ${stack}`}>
          <AdminManagement
            actionData={actionData}
            admin={{ id: group.id, tokens: managementTokens }}
            locale={locale}
            managedApplication
          />
        </section>
      );
    case "overview":
      return <GroupOverview actionData={actionData} loaderData={loaderData} />;
    case "profiles":
      return <GroupProfiles filters={filters} group={group} locale={locale} profiles={profiles} />;
  }
}

export default function ApplicationGroup({
  actionData,
  loaderData,
}: Pick<Route.ComponentProps, "loaderData"> & {
  actionData?: DashboardActionData;
}): React.JSX.Element {
  const { filters, group, managed, profile, section } = loaderData;
  return (
    <>
      <header className={stack}>
        <Link className={textLink} to={applicationListHref(filters)}>{t`Applications`}</Link>
        <div className={heading}>
          <h1 className={pageTitle}>{group.label}</h1>
          {profile ? (
            <Link
              className={buttonVariants.secondary}
              to={setupHref({ applicationId: profile.id })}
            >
              {profile.status === "ready" || profile.status === "test_pending"
                ? t`Send test email`
                : t`Resume setup`}
            </Link>
          ) : null}
        </div>
        <ApplicationSectionNavigation
          getHref={(value) => applicationGroupHref(group.id, value, filters)}
          managed={managed}
          selected={section}
        />
      </header>
      <GroupSection actionData={actionData} loaderData={loaderData} />
    </>
  );
}
