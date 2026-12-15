import { t } from "@palamedes/core/macro";
import { listDashboardDrafts } from "@relanto/backend";
import { useRef } from "react";
import {
  Form,
  Link,
  type ShouldRevalidateFunction,
  useLocation,
  useNavigation,
  useSearchParams,
} from "react-router";

import type { Route } from "./+types/dashboard.applications";

import { buildPageMeta } from "../lib/i18n/meta";
import { field } from "../styles/primitives.css";
import { listApplicationGroups } from "./dashboard.application-group.server";
import {
  applicationCount,
  applicationFilters,
  applicationStatus,
  applicationTable,
  countCell,
} from "./dashboard.applications.css";
import { buttonVariants, control, selectControl } from "./dashboard.css";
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
  tableScroll,
  textLink,
} from "./dashboard.layout.css";
import {
  applicationCreateHref,
  applicationGroupHref,
  applicationHref,
  applicationListFilters,
  setupHref,
} from "./dashboard.links";
import { formatTimestamp } from "./dashboard.view";

export function meta({ matches }: Route.MetaArgs): Route.MetaDescriptors {
  return buildPageMeta(matches, "applications");
}

export async function loader({ request }: Route.LoaderArgs) {
  const { locale, user } = await loadDashboardContext(request);
  return { drafts: listDashboardDrafts(user.oidcSubject), groups: listApplicationGroups(), locale };
}

export const shouldRevalidate: ShouldRevalidateFunction = ({
  currentUrl,
  defaultShouldRevalidate,
  formMethod,
  nextUrl,
}) => {
  if (
    formMethod === undefined &&
    currentUrl.pathname === nextUrl.pathname &&
    currentUrl.search !== nextUrl.search
  ) {
    return false;
  }
  return defaultShouldRevalidate;
};

type ApplicationsData = Route.ComponentProps["loaderData"];

function Drafts({
  drafts,
  groups,
  locale,
}: Pick<ApplicationsData, "drafts" | "groups" | "locale">): null | React.JSX.Element {
  if (drafts.length === 0) return null;
  return (
    <section className={card}>
      <h2>{t`Setup drafts`}</h2>
      {drafts.map((draft) => {
        const owner = groups.find(({ id }) => id === draft.applicationAdminId);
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

type Group = ApplicationsData["groups"][number];

function groupStatus(readiness: Group["readiness"]): string {
  switch (readiness) {
    case "empty":
      return t`No profiles`;
    case "incomplete":
      return t`In setup`;
    case "ready":
      return t`Ready`;
  }
}

function matchesGroup(group: Group, search: URLSearchParams, locale: string): boolean {
  const groupId = search.get("ownerId") ?? "";
  const readiness = search.get("readiness") ?? "";
  const query = (search.get("q") ?? "").trim().toLocaleLowerCase(locale);
  if (
    groupId &&
    groupId !== (group.standalone ? group.profiles.at(0)?.applicationAdminId : group.id)
  )
    return false;
  if (readiness && readiness !== group.readiness) return false;
  return [group, ...group.profiles].some(
    ({ id, label }) =>
      id.toLocaleLowerCase(locale).includes(query) ||
      label.toLocaleLowerCase(locale).includes(query),
  );
}

function GroupTable({
  filters,
  groups,
  locale,
}: {
  filters: ReturnType<typeof applicationListFilters>;
  groups: Group[];
  locale: ApplicationsData["locale"];
}) {
  return (
    <div className={tableScroll}>
      <table className={applicationTable}>
        <thead>
          <tr>
            <th scope="col">{t`Application`}</th>
            <th className={countCell} scope="col">{t`Sending profiles`}</th>
            <th scope="col">{t`Last sent`}</th>
            <th scope="col">{t`Status`}</th>
          </tr>
        </thead>
        <tbody>
          {groups.map((group) => (
            <tr key={group.id}>
              <th scope="row">
                <Link
                  className={textLink}
                  to={
                    group.standalone
                      ? applicationHref(group.id, undefined, filters)
                      : applicationGroupHref(group.id, undefined, filters)
                  }
                >
                  {group.label}
                </Link>
              </th>
              <td className={countCell}>{group.profiles.length}</td>
              <td>
                {group.lastSent === undefined ? "—" : formatTimestamp(group.lastSent, locale)}
              </td>
              <td>
                <span className={applicationStatus} data-readiness={group.readiness}>
                  {groupStatus(group.readiness)}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function Applications({ loaderData }: Route.ComponentProps): React.JSX.Element {
  const { drafts, groups, locale } = loaderData;
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [currentSearch, setSearch] = useSearchParams();
  const { pathname } = useLocation();
  const { formMethod, location: pendingLocation } = useNavigation();
  const search =
    formMethod === undefined && pendingLocation?.pathname === pathname
      ? new URLSearchParams(pendingLocation.search)
      : currentSearch;
  const filters = applicationListFilters(search);
  const visible = groups.filter((group) => matchesGroup(group, search, locale));

  function updateFilter(name: "q" | "readiness", value: string): void {
    const next = new URLSearchParams(search);
    if (value) next.set(name, value);
    else next.delete(name);
    setSearch(next, { preventScrollReset: true, replace: name === "q" });
  }

  return (
    <>
      <header className={heading}>
        <h1 className={pageTitle}>{t`Applications`}</h1>
        <Link
          className={buttonVariants.primary}
          to={applicationCreateHref(filters)}
        >{t`Create application`}</Link>
      </header>
      <section aria-label={t`Application list`} className={card}>
        <div className={applicationFilters}>
          <label className={field}>
            {t`Search`}
            <input
              className={control}
              name="q"
              onChange={(event) => {
                updateFilter("q", event.currentTarget.value);
              }}
              placeholder={t`Application or profile name`}
              ref={searchInputRef}
              type="search"
              value={search.get("q") ?? ""}
            />
          </label>
          <label className={field}>
            {t`Status`}
            <select
              className={selectControl}
              name="readiness"
              onChange={(event) => {
                updateFilter("readiness", event.currentTarget.value);
              }}
              value={search.get("readiness") ?? ""}
            >
              <option value="">{t`All statuses`}</option>
              <option value="ready">{t`Ready`}</option>
              <option value="incomplete">{t`In setup`}</option>
              <option value="empty">{t`No profiles`}</option>
            </select>
          </label>
          {search.size > 0 ? (
            <button
              className={buttonVariants.subtle}
              onClick={() => {
                setSearch({}, { preventScrollReset: true });
                searchInputRef.current?.focus();
              }}
              type="button"
            >{t`Reset filters`}</button>
          ) : null}
          <span
            className={applicationCount}
            role="status"
          >{t`${visible.length} of ${groups.length} applications`}</span>
        </div>
        {visible.length > 0 ? (
          <GroupTable filters={filters} groups={visible} locale={locale} />
        ) : (
          <p className={muted}>
            {groups.length === 0
              ? t`No applications yet.`
              : t`No applications match these filters.`}
          </p>
        )}
      </section>
      <Drafts drafts={drafts} groups={groups} locale={locale} />
    </>
  );
}
