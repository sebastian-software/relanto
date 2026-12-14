import { t } from "@palamedes/core/macro";
import { Link, useNavigation, useRevalidator } from "react-router";

import type { Route } from "./+types/dashboard.wizard";

import { buttonVariants, control, field, fieldLabel } from "./dashboard.css";
import { Submit, WizardForm } from "./dashboard.wizard.fields";

type TestData = Route.ComponentProps["loaderData"];
type TestAttempt = NonNullable<TestData["attempt"]>;

function attemptMessage(status: TestAttempt["status"]): string {
  switch (status) {
    case "cancelled":
    case "failed":
    case "paused":
    case "retry_scheduled":
      return t`The test mail failed. Check the job for details.`;
    case "delivery_uncertain":
      return t`Delivery is uncertain. Check your inbox before sending again.`;
    case "expired":
      return t`The test job is no longer available.`;
    case "processing":
    case "queued":
      return t`Sending test mail…`;
    case "sent":
      return t`Sent. The SMTP server accepted the test mail.`;
  }
}

function AttemptStatus({ attempt }: { attempt: TestAttempt }): React.JSX.Element {
  return (
    <div className="setup-wizard__notice">
      <p role="status">
        {attempt.recipientSuppressed
          ? t`The test recipient is suppressed.`
          : attemptMessage(attempt.status)}
      </p>
      {attempt.status === "expired" ? null : (
        <Link
          to={`/jobs?jobId=${encodeURIComponent(attempt.jobId)}#job-${encodeURIComponent(attempt.jobId)}`}
        >{t`View job`}</Link>
      )}
    </div>
  );
}

function RefreshTestStatus(): React.JSX.Element {
  const statusRefresh = useRevalidator();
  return (
    <button
      className={buttonVariants.neutral}
      disabled={statusRefresh.state !== "idle"}
      onClick={() => {
        void statusRefresh.revalidate();
      }}
      type="button"
    >
      {t`Refresh status`}
    </button>
  );
}

function SendTestForm({
  attempt,
  draft,
  isPending,
  recipientEmail,
  requestId,
  testConfig,
}: Pick<TestData, "attempt" | "recipientEmail" | "requestId" | "testConfig"> & {
  draft: TestData["setup"]["draft"];
  isPending: boolean;
}): React.JSX.Element {
  return (
    <WizardForm draft={draft}>
      <input name="requestId" type="hidden" value={requestId} />
      <input name="configId" type="hidden" value={testConfig?.id ?? ""} />
      <input name="configRevision" type="hidden" value={testConfig?.revision ?? ""} />
      <label className={field}>
        <span className={fieldLabel}>{t`Recipient`}</span>
        <input className={control} readOnly type="email" value={recipientEmail ?? ""} />
      </label>
      {recipientEmail === null ? (
        <p>{t`Your session has no usable email address. You can skip the test.`}</p>
      ) : null}
      <Submit
        disabled={recipientEmail === null || isPending || testConfig === null}
        intent="sendTest"
        secondary
      >
        {attempt ? t`Send again` : t`Send test mail`}
      </Submit>
    </WizardForm>
  );
}

export function TestStep({
  loaderData,
}: Pick<Route.ComponentProps, "loaderData">): React.JSX.Element {
  const { attempt, recipientEmail, requestId, setup, testAccepted, testConfig } = loaderData;
  const isSending = useNavigation().formData?.get("intent") === "sendTest";
  const isPending = attempt?.status === "processing" || attempt?.status === "queued";
  return (
    <>
      <SendTestForm
        attempt={attempt}
        draft={setup.draft}
        isPending={isPending}
        recipientEmail={recipientEmail}
        requestId={requestId}
        testConfig={testConfig}
      />
      {isSending ? <p role="status">{t`Sending test mail…`}</p> : null}
      {!isSending && attempt ? <AttemptStatus attempt={attempt} /> : null}
      {isPending ? <RefreshTestStatus /> : null}
      <WizardForm draft={setup.draft}>
        <Submit intent="finish">{testAccepted ? t`Finish setup` : t`Skip test mail`}</Submit>
      </WizardForm>
    </>
  );
}
