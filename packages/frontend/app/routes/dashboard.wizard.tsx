import "./dashboard.wizard.css";

import type { DashboardSetupStep } from "@relanto/backend";

import { t } from "@palamedes/core/macro";
import { useEffect, useRef } from "react";
import { Form, Link, type ShouldRevalidateFunction } from "react-router";

import type { Route } from "./+types/dashboard.wizard";

import { buttonVariants } from "./dashboard.css";
import { LabeledInput } from "./dashboard.form-primitives";
import { applicationGroupHref, applicationHref } from "./dashboard.links";
import {
  ExistingToken,
  IssuedSecret,
  SmtpFields,
  Submit,
  TokenFields,
  WizardForm,
} from "./dashboard.wizard.fields";
import { WizardProgress } from "./dashboard.wizard.progress";
import { setupUrl, steps } from "./dashboard.wizard.shared";
import { TestStep } from "./dashboard.wizard.test-step";

export { action, loader } from "./dashboard.wizard.server";

export const headers: Route.HeadersFunction = () => ({ "Cache-Control": "no-store" });

export const shouldRevalidate: ShouldRevalidateFunction = ({
  actionStatus,
  defaultShouldRevalidate,
}) => actionStatus === 400 || actionStatus === 409 || defaultShouldRevalidate;

type WizardProperties = Route.ComponentProps;

function stepHeading(step: DashboardSetupStep): string {
  switch (step) {
    case "application":
      return t`What is the application called?`;
    case "owner":
      return t`Who owns the application?`;
    case "smtp":
      return t`How does the application send mail?`;
    case "test":
      return t`Does sending work?`;
    case "token":
      return t`Create application access`;
  }
}

function WizardSummary({ loaderData }: Pick<WizardProperties, "loaderData">): React.JSX.Element {
  const { owners, setup } = loaderData;
  const owner = owners.find(({ id }) => id === setup.draft.applicationAdminId);
  const items = [
    { label: t`Application`, value: owner?.label },
    {
      label: t`Sending profile`,
      value: setup.application?.label === owner?.label ? undefined : setup.application?.label,
    },
    { label: t`Application ID`, value: setup.application?.id },
    { label: "SMTP", value: setup.smtpConfig?.host },
    { label: t`Token`, value: setup.token?.label },
  ].filter(({ value }) => value !== undefined);

  return (
    <aside className="setup-wizard__card">
      <h2>{t`So far`}</h2>
      {items.length > 0 ? (
        <dl>
          {items.map(({ label, value }) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      ) : (
        <p className="setup-wizard__muted">{t`No details saved yet.`}</p>
      )}
    </aside>
  );
}

function OwnerStep({ loaderData }: Pick<WizardProperties, "loaderData">): React.JSX.Element {
  const { owners, setup } = loaderData;
  if (setup.application) {
    return <p>{owners.find(({ id }) => id === setup.draft.applicationAdminId)?.label}</p>;
  }
  return (
    <>
      {owners.length > 0 ? (
        <WizardForm draft={setup.draft}>
          {owners.map(({ id, label }) => (
            <label className="setup-wizard__option" key={id}>
              <input
                defaultChecked={setup.draft.applicationAdminId === id}
                name="ownerId"
                required
                type="radio"
                value={id}
              />
              {label}
            </label>
          ))}
          <Submit intent="owner">{t`Continue`}</Submit>
        </WizardForm>
      ) : null}
      <details open={owners.length === 0 || undefined}>
        <summary>{t`Create an owner`}</summary>
        <WizardForm draft={setup.draft}>
          <LabeledInput label={t`Name`} name="label" value="" />
          <Submit intent="createOwner">{t`Create and continue`}</Submit>
        </WizardForm>
      </details>
    </>
  );
}

function TokenStep({
  actionData,
  loaderData,
}: Pick<WizardProperties, "actionData" | "loaderData">): React.JSX.Element {
  const { locale, setup } = loaderData;
  if (actionData?.issuedToken) {
    return (
      <IssuedSecret key={actionData.issuedToken.clientId} token={actionData.issuedToken}>
        <Link
          className={buttonVariants.primary}
          to={setupUrl(setup.draft, "test")}
        >{t`Continue to test mail`}</Link>
      </IssuedSecret>
    );
  }
  if (setup.token) {
    return (
      <>
        <ExistingToken locale={locale} token={setup.token} />
        <p>{t`If you no longer have the secret, you can rotate it. Rotation invalidates the previous credentials.`}</p>
        <details>
          <summary>{t`Rotate token`}</summary>
          <WizardForm draft={setup.draft}>
            <Submit intent="rotateToken" secondary>{t`Rotate token`}</Submit>
          </WizardForm>
        </details>
        {setup.step === "test" ? (
          <Link
            className={buttonVariants.primary}
            to={setupUrl(setup.draft, "test")}
          >{t`Continue to test mail`}</Link>
        ) : null}
      </>
    );
  }
  return (
    <WizardForm draft={setup.draft}>
      <TokenFields />
      <Submit intent="token">{t`Create token`}</Submit>
    </WizardForm>
  );
}

function StepFields({
  actionData,
  loaderData,
}: Pick<WizardProperties, "actionData" | "loaderData">): React.JSX.Element {
  const { setup, smtpRateDefault, step } = loaderData;
  switch (step) {
    case "application":
      return setup.application ? (
        <dl>
          <dt>{t`Name`}</dt>
          <dd>{setup.application.label}</dd>
          <dt>{t`External reference`}</dt>
          <dd>{setup.application.externalReference ?? "–"}</dd>
        </dl>
      ) : (
        <WizardForm draft={setup.draft}>
          <LabeledInput label={t`Name`} name="label" value="" />
          <LabeledInput
            label={t`External reference (optional)`}
            name="externalReference"
            value=""
          />
          <Submit intent="application">{t`Create and continue`}</Submit>
        </WizardForm>
      );
    case "owner":
      return <OwnerStep loaderData={loaderData} />;
    case "smtp":
      return setup.smtpConfig?.lockedAt === undefined ? (
        <WizardForm draft={setup.draft}>
          <SmtpFields defaults={smtpRateDefault} setup={setup} />
          <Submit intent="smtp">{t`Verify and continue`}</Submit>
        </WizardForm>
      ) : (
        <p>{t`SMTP settings are locked. Unlock them in the application details to continue.`}</p>
      );
    case "test":
      return <TestStep loaderData={loaderData} />;
    case "token":
      return <TokenStep actionData={actionData} loaderData={loaderData} />;
  }
}

export default function Wizard(properties: WizardProperties): React.JSX.Element {
  const { actionData, loaderData } = properties;
  if (loaderData.setup.draft.id === "") {
    return (
      <section className="setup-wizard__card">
        <h1>{t`Set up an application`}</h1>
        {actionData?.error === undefined ? null : <p role="alert">{actionData.error}</p>}
        <Form method="post">
          <input name="applicationId" type="hidden" value={loaderData.startApplicationId ?? ""} />
          <Submit intent="start">{t`Continue`}</Submit>
        </Form>
      </section>
    );
  }
  return <SetupWizard {...properties} />;
}

function getVisibleSteps(
  step: DashboardSetupStep,
  hasProfile: boolean,
): readonly DashboardSetupStep[] {
  return hasProfile && step !== "owner" && step !== "application" ? steps.slice(2) : steps;
}

function getStepLinks(
  visible: readonly DashboardSetupStep[],
  step: DashboardSetupStep,
  reached: DashboardSetupStep,
) {
  const index = visible.indexOf(step);
  return {
    next: index < visible.indexOf(reached) && step !== "token" ? visible.at(index + 1) : undefined,
    previous: index > 0 ? visible.at(index - 1) : undefined,
  };
}

function getWizardCloseHref({
  applicationAdminId,
  applicationId,
}: WizardProperties["loaderData"]["setup"]["draft"]): string {
  if (applicationAdminId !== null) return applicationGroupHref(applicationAdminId);
  return applicationId === null ? "/applications" : applicationHref(applicationId);
}

function SetupWizard({ actionData, loaderData }: WizardProperties): React.JSX.Element {
  const { setup } = loaderData;
  const step = actionData?.issuedToken ? "token" : loaderData.step;
  const visibleSteps = getVisibleSteps(step, setup.application !== null);
  const { next, previous } = getStepLinks(visibleSteps, step, setup.step);
  const closeHref = getWizardCloseHref(setup.draft);

  const headingRef = useRef<HTMLHeadingElement>(null);

  const errorRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    headingRef.current?.focus();
  }, [step]);
  /* eslint-disable react-you-might-not-need-an-effect/no-event-handler -- Moving DOM focus to the rendered error message is a side effect on the committed DOM, not an event handler. */
  useEffect(() => {
    if (actionData?.error !== undefined) {
      errorRef.current?.focus();
    }
  }, [actionData]);
  /* eslint-enable react-you-might-not-need-an-effect/no-event-handler */

  return (
    <section className="setup-wizard">
      <header className="setup-wizard__header">
        <div>
          <Link to="/applications">{t`Applications`}</Link>
          <h1>{t`Set up an application`}</h1>
        </div>
        <Link to={closeHref}>{t`Close`}</Link>
      </header>
      <WizardProgress current={step} reached={setup.step} visible={visibleSteps} />
      <div className="setup-wizard__columns">
        <section aria-labelledby="setup-step-heading" className="setup-wizard__card">
          <h2 id="setup-step-heading" ref={headingRef} tabIndex={-1}>
            {stepHeading(step)}
          </h2>
          {actionData?.error === undefined ? null : (
            <p className="setup-wizard__notice" ref={errorRef} role="alert" tabIndex={-1}>
              {actionData.error}
            </p>
          )}
          <StepFields
            actionData={actionData}
            key={`${step}-${setup.draft.revision}`}
            loaderData={{ ...loaderData, step }}
          />
          <div className="setup-wizard__actions">
            {previous ? <Link to={setupUrl(setup.draft, previous)}>{t`Back`}</Link> : null}
            {next ? <Link to={setupUrl(setup.draft, next)}>{t`Continue`}</Link> : null}
          </div>
          <details>
            <summary>{t`Discard setup draft`}</summary>
            <WizardForm draft={setup.draft}>
              <p>{t`Saved owners, applications and credentials are kept.`}</p>
              <Submit intent="discard" secondary>{t`Discard setup draft`}</Submit>
            </WizardForm>
          </details>
        </section>
        <WizardSummary loaderData={loaderData} />
      </div>
    </section>
  );
}
