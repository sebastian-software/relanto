/* eslint-disable @typescript-eslint/only-throw-error -- React Router uses thrown responses for HTTP control flow. */
import { t } from "@palamedes/core/macro";
import {
  addSuppression,
  listSuppressions,
  removeSuppression,
  type Suppression,
  suppressionCursorSchema,
  suppressionInputSchema,
} from "@relanto/backend";
import { data, Form, Link } from "react-router";

import type { Route } from "./+types/dashboard.suppressions";

import { buildPageMeta } from "../lib/i18n/meta";
import { requireSuppressionOrigin } from "../lib/server/suppression-access.server";
import { buttonVariants, control, field, fieldLabel, formGrid } from "./dashboard.css";
import { loadDashboardContext } from "./dashboard.data.server";
import { card, pageTitle, row } from "./dashboard.layout.css";
import { formatTimestamp } from "./dashboard.view";

export function meta({ matches }: Route.MetaArgs): Route.MetaDescriptors {
  return buildPageMeta(matches, "suppressions");
}

export async function loader({ request }: Route.LoaderArgs) {
  const { locale } = await loadDashboardContext(request);
  const before = new URL(request.url).searchParams.get("before");
  const parsed = before === null ? undefined : suppressionCursorSchema.safeParse(before);
  if (parsed?.success === false) {
    throw new Response("Invalid suppression cursor", { status: 400 });
  }
  return data(
    { locale, ...listSuppressions(parsed?.data) },
    { headers: { "Cache-Control": "no-store" } },
  );
}

function requiredRemovalId(form: FormData): string {
  const id = form.get("id");
  if (typeof id !== "string" || form.get("confirmed") !== "yes") {
    throw new Response("Invalid removal", { status: 400 });
  }
  return id;
}

function readSuppressionField(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === "string" ? value : "";
}

export async function action({ request }: Route.ActionArgs) {
  await loadDashboardContext(request);
  requireSuppressionOrigin(request);
  const form = await request.formData();

  const intent = form.get("intent");
  if (intent === "remove") {
    removeSuppression(requiredRemovalId(form));
    return { outcome: "removed" } as const;
  }
  if (intent === "add") {
    return addFromForm(form);
  }
  throw new Response("Invalid action", { status: 400 });
}

function addFromForm(form: FormData) {
  const email = readSuppressionField(form, "email");
  const reason = readSuppressionField(form, "reason");
  const parsed = suppressionInputSchema.safeParse({ email, reason });
  if (!parsed.success) {
    return data({ email, outcome: "invalid" as const, reason }, { status: 400 });
  }
  addSuppression(parsed.data);
  return { outcome: "added" } as const;
}

function SuppressionEntry({
  entry,
  locale,
}: {
  entry: Suppression;
  locale: Route.ComponentProps["loaderData"]["locale"];
}): React.JSX.Element {
  return (
    <li>
      <p>{entry.email}</p>
      <p>{entry.reason}</p>
      <p>
        {entry.source === "manual" ? t`Manual` : t`Permanent bounce`}
        {" · "}
        <time dateTime={entry.createdAt}>{formatTimestamp(entry.createdAt, locale)}</time>
      </p>
      <details>
        <summary>{t`Remove suppression`}</summary>
        <Form className={formGrid} method="post">
          <input name="id" type="hidden" value={entry.id} />
          <input name="confirmed" type="hidden" value="yes" />
          <button className={buttonVariants.neutral} name="intent" value="remove">
            {t`Confirm removal`}
          </button>
        </Form>
      </details>
    </li>
  );
}

function SuppressionList({
  loaderData,
}: Pick<Route.ComponentProps, "loaderData">): React.JSX.Element {
  return (
    <section className={card}>
      {loaderData.entries.length === 0 ? (
        <p>{t`No recipients are suppressed on this page.`}</p>
      ) : (
        <ul>
          {loaderData.entries.map((entry) => (
            <SuppressionEntry entry={entry} key={entry.id} locale={loaderData.locale} />
          ))}
        </ul>
      )}
      {loaderData.nextBefore === undefined ? null : (
        <div className={row}>
          <Link to={`?before=${encodeURIComponent(loaderData.nextBefore)}`}>{t`Next page`}</Link>
        </div>
      )}
    </section>
  );
}

export default function Suppressions({
  actionData,
  loaderData,
}: Route.ComponentProps): React.JSX.Element {
  const invalid = actionData?.outcome === "invalid" ? actionData : undefined;
  return (
    <>
      <h1 className={pageTitle}>{t`Recipient suppressions`}</h1>
      <section className={card}>
        <Form method="post">
          <label className={field}>
            <span className={fieldLabel}>{t`Recipient`}</span>
            <input
              className={control}
              defaultValue={invalid?.email}
              name="email"
              required
              type="email"
            />
          </label>
          <label className={field}>
            <span className={fieldLabel}>{t`Reason`}</span>
            <input
              className={control}
              defaultValue={invalid?.reason}
              maxLength={500}
              name="reason"
              required
            />
          </label>
          <div>
            <button
              className={buttonVariants.neutral}
              name="intent"
              value="add"
            >{t`Add suppression`}</button>
          </div>
        </Form>
        {invalid ? <p role="alert">{t`Enter a valid email address and a reason.`}</p> : null}
        {actionData?.outcome === "added" ? <p role="status">{t`Recipient suppressed.`}</p> : null}
        {actionData?.outcome === "removed" ? <p role="status">{t`Suppression removed.`}</p> : null}
      </section>
      <SuppressionList loaderData={loaderData} />
    </>
  );
}
