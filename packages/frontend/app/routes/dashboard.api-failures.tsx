/* eslint-disable compat/compat -- URLs werden im Loader auf dem Node-Server verarbeitet. */
import { plural, t } from "@palamedes/core/macro";
import {
  getDashboardIntegrationMode,
  listApiFailures,
  listApplicationAdmins,
  listApplications,
} from "@relanto/backend";
import { useLoaderData } from "react-router";

import type { Route } from "./+types/dashboard.api-failures";

import { resolveLocaleFromRequest } from "../lib/i18n/detectLocale.server";
import { buildPageMeta } from "../lib/i18n/meta";
import { requireSystemAdminUser } from "../lib/server/auth.server";
import { ensureRuntimeStarted } from "../lib/server/bootstrap.server";
import { FailureFilters } from "./dashboard.api-failures.filters";
import { DEFAULT_LIMIT, type LoaderData, parseFilters } from "./dashboard.api-failures.helpers";
import { type FailureDrafts, useFailureDrafts } from "./dashboard.api-failures.state";
import { FailureTable } from "./dashboard.api-failures.view";
import { buttonVariants } from "./dashboard.css";
import { card, heading, muted, pageTitle, stack } from "./dashboard.layout.css";
import { applicationGroupHref, applicationHref } from "./dashboard.links";
import { operationsProfileLabel, useOperationsFilters } from "./dashboard.operations-filters";

export function meta({ matches }: Route.MetaArgs): Route.MetaDescriptors {
  return buildPageMeta(matches, "api-failures");
}

export async function loader({
  request,
}: {
  request: Request;
}): Promise<LoaderData & { invalid: string[] }> {
  ensureRuntimeStarted();
  await requireSystemAdminUser(request);
  const locale = resolveLocaleFromRequest(request);

  const { filter, invalid, raw } = parseFilters(new URL(request.url));
  const failures = invalid.length === 0 ? listApiFailures(filter) : [];
  const groups = listApplicationAdmins();
  const simpleGroups = new Set(
    groups.filter(({ id }) => getDashboardIntegrationMode(id) === "simple").map(({ id }) => id),
  );
  const profiles = listApplications().map((entry) => {
    const group = groups.find(({ id }) => id === entry.applicationAdminId);
    const simple = group !== undefined && simpleGroups.has(group.id);
    return {
      href: simple ? applicationGroupHref(group.id) : applicationHref(entry.id),
      id: entry.id,
      label: simple ? group.label : operationsProfileLabel(entry, groups),
    };
  });

  return { failures, filters: raw, invalid, locale, profiles };
}

function resultMessage({
  busy,
  drafts,
  invalid,
  total,
}: {
  busy: boolean;
  drafts: FailureDrafts;
  invalid: string[];
  total: number;
}): string {
  if (busy) return t`Loading API failures…`;
  if (invalid.length > 0) return t`Correct the filters to view API failures.`;
  if (drafts.hasInvalidDraft || drafts.pendingStatus)
    return t`Showing results for the last applied filters.`;
  if (total === DEFAULT_LIMIT) return t`Showing the latest ${DEFAULT_LIMIT} API failures.`;
  return plural(total, { one: "# API failure", other: "# API failures" });
}

export default function ApiFailuresPanel(): React.JSX.Element {
  const { failures, invalid, locale, profiles } = useLoaderData<typeof loader>();
  const controls = useOperationsFilters();
  const drafts = useFailureDrafts(controls);
  const canRefresh = !controls.busy && !drafts.hasInvalidDraft;
  const result = resultMessage({ busy: controls.busy, drafts, invalid, total: failures.length });

  return (
    <>
      <header className={heading}>
        <h1 className={pageTitle}>{t`API failures`}</h1>
        <button
          className={buttonVariants.secondary}
          disabled={!canRefresh}
          onClick={() => {
            if (!drafts.applyStatus()) void controls.refresh();
          }}
          type="button"
        >{t`Refresh`}</button>
      </header>
      <section className={`${card} ${stack}`}>
        <FailureFilters controls={controls} drafts={drafts} profiles={profiles} />
        <p className={muted} role="status">
          {result}
        </p>
        <div aria-busy={controls.busy}>
          {invalid.length === 0 ? (
            <FailureTable failures={failures} locale={locale} profiles={profiles} />
          ) : null}
        </div>
      </section>
    </>
  );
}
