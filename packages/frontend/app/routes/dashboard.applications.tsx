import { plural, t } from "@palamedes/core/macro";
import {
  getApplicationSetupStatus,
  getDashboardLastSent,
  listApplicationAdmins,
  listApplications,
  listApplicationTokensByApplication,
  listDashboardDrafts,
} from "@relanto/backend";
import { Form, Link, useLocation, useNavigation, useSearchParams } from "react-router";

import type { Route } from "./+types/dashboard.applications";

import { buildPageMeta } from "../lib/i18n/meta";
import { field } from "../styles/primitives.css";
import { buttonVariants, selectControl } from "./dashboard.css";
import { loadDashboardContext } from "./dashboard.data.server";
import {
  card,
  disclosure,
  heading,
  issue,
  muted,
  pageTitle,
  row,
  stack,
  table,
  tableScroll,
  textLink,
} from "./dashboard.layout.css";
import { applicationHref, setupHref } from "./dashboard.links";
import { Readiness } from "./dashboard.readiness";
import { formatTimestamp } from "./dashboard.view";

export function meta({ matches }: Route.MetaArgs): Route.MetaDescriptors {
  return buildPageMeta(matches, "applications");
}

export async function loader({ request }: Route.LoaderArgs) {
  const { locale, user } = await loadDashboardContext(request);
  const filters = new URL(request.url).searchParams;
  const ownerId = filters.get("ownerId") ?? "";
  const readiness = filters.get("readiness") ?? "";
  const owners = listApplicationAdmins();
  const applications = listApplications(ownerId.length === 0 ? undefined : ownerId)
    .map((application) => ({ ...application, status: getApplicationSetupStatus(application.id) }))
    .filter(
      ({ status }) =>
        readiness === "" || (readiness === "ready" ? status === "ready" : status !== "ready"),
    )
    .map((application) => ({
      ...application,
      activeTokens: listApplicationTokensByApplication(application.id).filter(
        (token) => token.revokedAt === undefined,
      ).length,
      lastSent: getDashboardLastSent(application.id),
    }));
  const drafts = listDashboardDrafts(user.oidcSubject);
  return { applications, drafts, locale, owners };
}

type ApplicationsData = Route.ComponentProps["loaderData"];

function Drafts({
  drafts,
  locale,
  owners,
}: Pick<ApplicationsData, "drafts" | "locale" | "owners">): null | React.JSX.Element {
  if (drafts.length === 0) return null;
  return (
    <section className={card}>
      <h2>{t`Setup drafts`}</h2>
      {drafts.map((draft) => {
        const owner = owners.find(({ id }) => id === draft.applicationAdminId);
        const resume = setupHref({ draftId: draft.id });
        return (
          <div className={issue} key={draft.id}>
            <div>
              <strong>{owner?.label ?? t`New application`}</strong>
              <div className={muted}>{formatTimestamp(draft.updatedAt, locale)}</div>
            </div>
            <div className={row}>
              <Link className={textLink} to={resume}>{t`Resume setup`}</Link>
              <details className={disclosure}>
                <summary>{t`Discard setup draft`}</summary>
                <div>
                  <Form action={resume} className={stack} method="post">
                    <input name="draftId" type="hidden" value={draft.id} />
                    <input name="revision" type="hidden" value={draft.revision} />
                    <p>{t`Saved owners, applications and credentials are kept.`}</p>
                    <button
                      className={buttonVariants.secondary}
                      name="intent"
                      type="submit"
                      value="discard"
                    >{t`Discard setup draft`}</button>
                  </Form>
                </div>
              </details>
            </div>
          </div>
        );
      })}
    </section>
  );
}

function ApplicationFilters({ owners }: Pick<ApplicationsData, "owners">): React.JSX.Element {
  const { pathname } = useLocation();
  const navigation = useNavigation();
  const [searchParams, setSearchParams] = useSearchParams();
  const filters =
    navigation.location?.pathname === pathname
      ? new URLSearchParams(navigation.location.search)
      : searchParams;
  const ownerId = filters.get("ownerId") ?? "";
  const readiness = filters.get("readiness") ?? "";

  function updateFilter(name: "ownerId" | "readiness", value: string): void {
    const next = new URLSearchParams(filters);
    if (value === "") next.delete(name);
    else next.set(name, value);
    setSearchParams(next, { preventScrollReset: true });
  }

  return (
    <div className={row}>
      <label className={field}>
        {t`Owner`}
        <select
          className={selectControl}
          name="ownerId"
          onChange={(event) => {
            updateFilter("ownerId", event.currentTarget.value);
          }}
          value={ownerId}
        >
          <option value="">{t`All owners`}</option>
          {owners.map((owner) => (
            <option key={owner.id} value={owner.id}>
              {owner.label}
            </option>
          ))}
        </select>
      </label>
      <label className={field}>
        {t`Setup`}
        <select
          className={selectControl}
          name="readiness"
          onChange={(event) => {
            updateFilter("readiness", event.currentTarget.value);
          }}
          value={readiness}
        >
          <option value="">{t`All statuses`}</option>
          <option value="ready">{t`Ready`}</option>
          <option value="incomplete">{t`In setup`}</option>
        </select>
      </label>
    </div>
  );
}

export default function Applications({ loaderData }: Route.ComponentProps): React.JSX.Element {
  const { applications, drafts, locale, owners } = loaderData;
  return (
    <>
      <header className={heading}>
        <h1 className={pageTitle}>{t`Applications`}</h1>
        <Link className={buttonVariants.primary} to={setupHref()}>{t`Set up an application`}</Link>
      </header>
      <Drafts drafts={drafts} locale={locale} owners={owners} />
      <ApplicationFilters owners={owners} />
      <section className={card}>
        <p className={muted} role="status">
          {applications.length === 0
            ? t`No applications match these filters.`
            : plural(applications.length, { one: "# application", other: "# applications" })}
        </p>
        {applications.length > 0 ? (
          <div className={tableScroll}>
            <table className={table}>
              <thead>
                <tr>
                  <th scope="col">{t`Application`}</th>
                  <th scope="col">{t`Setup`}</th>
                  <th scope="col">{t`Active tokens`}</th>
                  <th scope="col">{t`Last sent`}</th>
                  <th scope="col">{t`Actions`}</th>
                </tr>
              </thead>
              <tbody>
                {applications.map((application) => (
                  <tr key={application.id}>
                    <td>
                      <Link className={textLink} to={applicationHref(application.id)}>
                        {application.label}
                      </Link>
                      <div className={muted}>
                        {owners.find(({ id }) => id === application.applicationAdminId)?.label}
                      </div>
                    </td>
                    <td>
                      <Readiness status={application.status} />
                    </td>
                    <td>{application.activeTokens}</td>
                    <td>
                      {application.lastSent === undefined
                        ? "—"
                        : formatTimestamp(application.lastSent, locale)}
                    </td>
                    <td>
                      {application.status === "ready" ? (
                        <Link
                          className={textLink}
                          to={applicationHref(application.id)}
                        >{t`Open`}</Link>
                      ) : (
                        <Link
                          className={textLink}
                          to={setupHref({ applicationId: application.id })}
                        >{t`Resume setup`}</Link>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </section>
    </>
  );
}
