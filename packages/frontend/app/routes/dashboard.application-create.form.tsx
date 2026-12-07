import { t } from "@palamedes/core/macro";
import { Form, Link, useNavigation, useSearchParams } from "react-router";

import { field } from "../styles/primitives.css";
import { creationForm, modeChoices, modeOption } from "./dashboard.applications.css";
import { buttonVariants, control, fieldError } from "./dashboard.css";
import { card, muted, pageTitle, row, stack, textLink } from "./dashboard.layout.css";
import {
  applicationGroupHref,
  applicationListFilters,
  applicationListHref,
} from "./dashboard.links";

export type ApplicationCreateResult = {
  error?: string;
  label?: string;
  labelError?: string;
  mode?: "managed" | "simple";
  modeError?: string;
};

function ApplicationMode({
  error,
  mode,
}: {
  error: string | undefined;
  mode: ApplicationCreateResult["mode"];
}): React.JSX.Element {
  return (
    <fieldset
      aria-describedby={error === undefined ? undefined : "application-mode-error"}
      className={modeChoices}
    >
      <legend>{t`How will this application use Relanto?`}</legend>
      <label className={modeOption}>
        <input
          defaultChecked={mode !== "managed"}
          name="mode"
          required
          type="radio"
          value="simple"
        />
        <span>
          <strong>{t`Send emails`}</strong>
          <span
            className={muted}
          >{t`Set up SMTP in Relanto and issue an API token for sending.`}</span>
        </span>
      </label>
      <label className={modeOption}>
        <input
          defaultChecked={mode === "managed"}
          name="mode"
          required
          type="radio"
          value="managed"
        />
        <span>
          <strong>{t`Manage sending profiles through the API`}</strong>
          <span
            className={muted}
          >{t`A management token lets the application set up profiles for its customers.`}</span>
        </span>
      </label>
      {error === undefined ? null : (
        <p className={fieldError} id="application-mode-error" role="alert">
          {error}
        </p>
      )}
    </fieldset>
  );
}

function CreationName({
  error,
  label,
  profile,
}: {
  error: string | undefined;
  label: string | undefined;
  profile: boolean;
}): React.JSX.Element {
  return (
    <div className={stack}>
      <label className={field}>
        {profile ? t`Name of the new sending profile` : t`Application name`}
        <input
          aria-describedby={error === undefined ? undefined : "application-label-error"}
          aria-invalid={error !== undefined || undefined}
          className={control}
          defaultValue={label}
          maxLength={70}
          name="label"
          required
        />
      </label>
      {error === undefined ? null : (
        <p className={fieldError} id="application-label-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

function ProfileDescription({
  group,
}: {
  group: { label: string; mode: "managed" | "simple" };
}): React.JSX.Element {
  return (
    <p className={muted}>
      {group.mode === "simple"
        ? t`Your existing SMTP settings and API tokens stay with the first sending profile. Set up separate credentials for the new profile.`
        : t`The new profile belongs to ${group.label} and has its own SMTP settings and API tokens.`}
    </p>
  );
}

export function ApplicationCreateForm({
  actionData = {},
  group,
}: {
  actionData: ApplicationCreateResult | undefined;
  group?: { id: string; label: string; mode: "managed" | "simple" };
}): React.JSX.Element {
  const pending = useNavigation().state !== "idle";
  const [search] = useSearchParams();
  const filters = applicationListFilters(search);
  const title = group ? t`Create sending profile` : t`Create application`;
  const returnTo = group
    ? applicationGroupHref(group.id, group.mode === "managed" ? "profiles" : undefined, filters)
    : applicationListHref(filters);

  return (
    <div className={stack}>
      <Link className={textLink} to={returnTo}>
        {group?.label ?? t`Applications`}
      </Link>
      <h1 className={pageTitle}>{title}</h1>
      <Form className={`${card} ${creationForm}`} method="post">
        <CreationName
          error={actionData.labelError}
          label={actionData.label}
          profile={group !== undefined}
        />
        {group ? (
          <ProfileDescription group={group} />
        ) : (
          <ApplicationMode error={actionData.modeError} mode={actionData.mode} />
        )}
        {actionData.error === undefined ? null : (
          <p className={fieldError} role="alert">
            {actionData.error}
          </p>
        )}
        <div className={row}>
          <button className={buttonVariants.primary} disabled={pending} type="submit">
            {title}
          </button>
          <Link className={buttonVariants.secondary} to={returnTo}>{t`Cancel`}</Link>
        </div>
      </Form>
    </div>
  );
}
