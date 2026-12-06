import { listApiFailures } from "@relanto/backend";
import { useLoaderData, useRevalidator } from "react-router";

import type { Route } from "./+types/dashboard.api-failures";

import { activateServerI18n } from "../lib/i18n";
import { resolveLocaleFromRequest } from "../lib/i18n/detectLocale.server";
import { buildPageMeta } from "../lib/i18n/meta";
import { t } from "../lib/i18n/tag";
import { requireSystemAdminUser } from "../lib/server/auth.server";
import { ensureRuntimeStarted } from "../lib/server/bootstrap.server";
import { type LoaderData, parseFilters } from "./dashboard.api-failures.helpers";
import { FailureFilters, FailureTable } from "./dashboard.api-failures.view";
import { buttonVariants } from "./dashboard.css";
import { card, heading, pageTitle, stack } from "./dashboard.layout.css";

export function meta({ matches }: Route.MetaArgs): Route.MetaDescriptors {
  return buildPageMeta(matches, "api-failures");
}

export async function loader({ request }: { request: Request }): Promise<LoaderData> {
  ensureRuntimeStarted();
  await requireSystemAdminUser(request);
  const locale = resolveLocaleFromRequest(request);
  await activateServerI18n(locale);

  const url = new URL(request.url);
  const { filter, raw } = parseFilters(url);
  const failures = listApiFailures(filter);

  return {
    failures,
    filters: raw,
    locale,
  };
}

export default function ApiFailuresPanel(): React.JSX.Element {
  const { failures, filters, locale } = useLoaderData<typeof loader>();

  const refresh = useRevalidator();
  const refreshing = refresh.state !== "idle";

  return (
    <>
      <header className={heading}>
        <h1 className={pageTitle}>{t`API failures`}</h1>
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
      <section className={`${card} ${stack}`}>
        <FailureFilters filters={filters} />
        <FailureTable failures={failures} locale={locale} />
      </section>
    </>
  );
}
