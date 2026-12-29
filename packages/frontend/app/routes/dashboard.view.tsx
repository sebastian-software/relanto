/* cspell:ignore behaviour Revalidator revalidator sonarjs */
/* eslint-disable @typescript-eslint/no-unnecessary-condition, @typescript-eslint/no-unsafe-type-assertion, @typescript-eslint/prefer-nullish-coalescing, @typescript-eslint/strict-boolean-expressions, complexity, max-lines, max-lines-per-function, no-nested-ternary, react/ref-name, sonarjs/cognitive-complexity -- Legacy dashboard view state and forms are isolated from the route module for a behavior-preserving refactor. */
import type {
  ApplicationAdminToken,
  ApplicationToken,
  DashboardJob,
  getSmtpConfigByApplicationId,
  listApplicationAdmins,
  listApplications,
  SenderDnsSettings,
  SmtpDelivery,
  SmtpDeliveryStatus,
} from "@relanto/backend";

import { plural, t } from "@palamedes/core/macro";
import { Fragment, useEffect, useRef, useState } from "react";
import { Form, Link, useNavigation } from "react-router";

import type { Locale } from "../lib/i18n";
import type { DashboardDetailLoaderData } from "./dashboard.details.$detailKind.$detailId";

import {
  isCreateAdminSubmitDisabled,
  isCreateTokenSubmitDisabled,
  isRenameSubmitDisabled,
} from "./dashboard-form-state";
import {
  actionRow,
  applicationLinkButton,
  buttonVariants,
  checkboxCard,
  checkboxInput,
  checkboxRow,
  configCard,
  configName,
  emptyState,
  feedbackTitle,
  fieldError,
  fieldHint,
  fieldLabel,
  fieldsetReset,
  formGrid,
  formNotice,
  formNoticeBody,
  formNoticeDiagnosticLabel,
  formNoticeDiagnosticRow,
  formNoticeDiagnostics,
  formNoticeDiagnosticValue,
  formNoticeTitle,
  formNoticeVariants,
  inlineSplit,
  jobsTable,
  jobsWrap,
  modalActions,
  modalBody,
  modalCard,
  modalTitle,
  recordSummary,
  recordSummaryHeader,
  recordSummaryMeta,
  secretCopy,
  secretCopyFeedback,
  sectionStack,
  smtpDelivery,
  smtpDeliveryOutcomeVariants,
  statusPill,
  subPanel,
  subTitle,
  tableCell,
  tableHead,
  tableHeaderCell,
  tableRow,
  tokenInfo,
  tokenItem,
  tokenLabel,
  tokenList,
  tokenMeta,
  tokenSecret,
  tokenSecretValue,
  tokenStatus,
} from "./dashboard.css";
import {
  CheckboxInput,
  LabeledInput,
  LabeledSelect,
  PrimaryButton,
} from "./dashboard.form-primitives";
import { disclosure } from "./dashboard.layout.css";
import { applicationGroupHref, applicationHref, jobsHref } from "./dashboard.links";
import { compactOperationsTable } from "./dashboard.operations-table.css";
import { SenderDnsPanel } from "./dashboard.sender-dns";
import {
  CREATE_ADMIN_FORM_KEY,
  type DashboardActionData,
  DEFAULT_CONNECTION_TIMEOUT_MS,
  DEFAULT_PORT,
  DEFAULT_RETENTION_DAYS,
  DEFAULT_SOCKET_TIMEOUT_MS,
  type FieldErrors,
  type FormValues,
  getFirstValue,
  getManyValues,
  JOBS_FORM_KEY,
  type NoticeTone,
  TOKEN_SCOPES,
} from "./dashboard.shared";

type DashboardApplicationSummary = ReturnType<typeof listApplications>[number] & {
  config?: ReturnType<typeof getSmtpConfigByApplicationId>;
  tokens?: ApplicationToken[];
};

type DashboardAdminSummary = ReturnType<typeof listApplicationAdmins>[number] & {
  applications: DashboardApplicationSummary[];
  tokens: ApplicationAdminToken[];
};

type AdminDetailData = Extract<DashboardDetailLoaderData, { kind: "admin" }>["admin"];
type ApplicationDetailData = Extract<
  DashboardDetailLoaderData,
  { kind: "application" }
>["application"];

type SenderDnsSection = {
  /** `null` steht für eine fehlende SMTP-Konfiguration. Ohne Angabe entfällt die DNS-Prüfung. */
  senderDns?: null | SenderDnsSettings;
};

function getTokenScopeLabel(scope: (typeof TOKEN_SCOPES)[number]): string {
  switch (scope) {
    case "manageApplications":
      return t`Manage applications`;
    case "manageTokens":
      return t`Manage tokens`;
    case "readConfig":
      return t`Read SMTP config`;
    case "readStatus":
      return t`Read status`;
    case "send":
      return t`Send`;
    case "validate":
      return t`Validate`;
  }
}

function getJobStatusLabel(status: string): string {
  switch (status) {
    case "cancelled":
      return t`Cancelled`;
    case "delivery_uncertain":
      return t`Delivery uncertain`;
    case "failed":
      return t`Failed`;
    case "paused":
      return t`Paused`;
    case "processing":
      return t`Processing`;
    case "queued":
      return t`Queued`;
    case "retry_scheduled":
      return t`Retry scheduled`;
    case "sent":
      return t`Sent`;
    default:
      return status;
  }
}

export function formatTimestamp(value: string, locale: Locale): string {
  return new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Europe/Berlin",
  }).format(new Date(value));
}

function getFormKeyForConfig(applicationId: string): string {
  return `config:${applicationId}`;
}

function getFormKeyForAdminTokenForm(applicationAdminId: string): string {
  return `application-admin-token-form:${applicationAdminId}`;
}

function getFormKeyForAdminTokenList(applicationAdminId: string): string {
  return `application-admin-token-list:${applicationAdminId}`;
}

function getFormKeyForApplicationTokenForm(applicationId: string): string {
  return `application-token-form:${applicationId}`;
}

function getFormKeyForApplicationTokenList(applicationId: string): string {
  return `application-token-list:${applicationId}`;
}

function getFormKeyForRenameAdmin(applicationAdminId: string): string {
  return `rename-application-admin:${applicationAdminId}`;
}

function getFormKeyForRenameApplication(applicationId: string): string {
  return `rename-application:${applicationId}`;
}

function getFormState(
  actionData: DashboardActionData | undefined,
  formKey: string,
): {
  fieldErrors: FieldErrors;
  formError?: string;
  notice?: NonNullable<DashboardActionData["notice"]>;
  values?: FormValues;
} {
  if (actionData?.formKey !== formKey) {
    return { fieldErrors: {} };
  }

  return {
    fieldErrors: actionData.fieldErrors ?? {},
    formError: actionData.formError,
    notice: actionData.notice,
    values: actionData.values,
  };
}

function getFormResetKey(actionData: DashboardActionData | undefined, formKey: string): string {
  if (actionData?.formKey !== formKey) {
    return `${formKey}:idle`;
  }

  return JSON.stringify({
    fieldErrors: actionData.fieldErrors,
    formError: actionData.formError,
    notice: actionData.notice,
    values: actionData.values,
  });
}

function getConfigDefaults(
  values: FormValues | undefined,
  config: ReturnType<typeof getSmtpConfigByApplicationId>,
  smtpConfigDefaults: { sendRateLimitPerMinute: number },
): {
  connectionTimeoutMs: number | string;
  defaultFromAddress: string;
  greetingTimeoutMs: number | string;
  host: string;
  minTlsVersion: "TLSv1.2" | "TLSv1.3";
  name: string;
  port: number | string;
  requireTls: boolean;
  secure: boolean;
  sendRateLimitPerMinute: number | string;
  socketTimeoutMs: number | string;
  username: string;
} {
  return {
    connectionTimeoutMs:
      getFirstValue(values, "connectionTimeoutMs") ??
      config?.connectionTimeoutMs ??
      DEFAULT_CONNECTION_TIMEOUT_MS,
    defaultFromAddress:
      getFirstValue(values, "defaultFromAddress") ?? config?.defaultFromAddress ?? "",
    greetingTimeoutMs:
      getFirstValue(values, "greetingTimeoutMs") ??
      config?.greetingTimeoutMs ??
      DEFAULT_CONNECTION_TIMEOUT_MS,
    host: getFirstValue(values, "host") ?? config?.host ?? "",
    minTlsVersion:
      (getFirstValue(values, "minTlsVersion") as "TLSv1.2" | "TLSv1.3" | undefined) ??
      config?.minTlsVersion ??
      "TLSv1.2",
    name: getFirstValue(values, "name") ?? config?.name ?? "",
    port: getFirstValue(values, "port") ?? config?.port ?? DEFAULT_PORT,
    requireTls: values
      ? getFirstValue(values, "requireTls") === "on"
      : (config?.requireTls ?? true),
    secure: values ? getFirstValue(values, "secure") === "on" : Boolean(config?.secure),
    sendRateLimitPerMinute:
      getFirstValue(values, "sendRateLimitPerMinute") ??
      config?.sendRateLimitPerMinute ??
      smtpConfigDefaults.sendRateLimitPerMinute,
    socketTimeoutMs:
      getFirstValue(values, "socketTimeoutMs") ??
      config?.socketTimeoutMs ??
      DEFAULT_SOCKET_TIMEOUT_MS,
    username: getFirstValue(values, "username") ?? config?.username ?? "",
  };
}

function getRetentionDefaults(values: FormValues | undefined): {
  retainAttachmentsDays: number | string;
  retainErrorDetailsDays: number | string;
  retainFailedJobsDays: number | string;
  retainSentJobsDays: number | string;
} {
  return {
    retainAttachmentsDays: getFirstValue(values, "retainAttachmentsDays") ?? DEFAULT_RETENTION_DAYS,
    retainErrorDetailsDays:
      getFirstValue(values, "retainErrorDetailsDays") ?? DEFAULT_RETENTION_DAYS,
    retainFailedJobsDays: getFirstValue(values, "retainFailedJobsDays") ?? DEFAULT_RETENTION_DAYS,
    retainSentJobsDays: getFirstValue(values, "retainSentJobsDays") ?? DEFAULT_RETENTION_DAYS,
  };
}

function getJobActions(status: string): Array<{ intent: string; label: string }> {
  const actions: Array<{ intent: string; label: string }> = [];

  if (["processing", "queued", "retry_scheduled"].includes(status)) {
    actions.push({ intent: "pauseJob", label: t`Pause` });
  }

  if (status === "paused") {
    actions.push({ intent: "resumeJob", label: t`Resume` });
  }

  if (["delivery_uncertain", "failed"].includes(status)) {
    actions.push({ intent: "retryJob", label: t`Retry` });
  }

  if (!["cancelled", "sent"].includes(status)) {
    actions.push({ intent: "deleteJob", label: t`Delete` });
  }

  return actions;
}

/**
 * Reports whether the current React Router navigation is a submission that
 * belongs to a specific form. Every dashboard form carries a unique `formKey`
 * hidden input; shared-key forms (e.g. the SMTP config panel) additionally
 * disambiguate via `intent`, `tokenId` or `jobId`. Returns true from the moment
 * the submission starts until the follow-up revalidation settles, so callers can
 * keep the submit button disabled for the whole cycle and re-enable it once done.
 */
function useFormSubmitting(match: {
  formKey: string;
  intent?: string;
  jobId?: string;
  tokenId?: string;
}): boolean {
  const navigation = useNavigation();

  if (navigation.state === "idle" || !navigation.formData) {
    return false;
  }

  const { formData } = navigation;

  if (formData.get("formKey") !== match.formKey) {
    return false;
  }

  if (match.intent !== undefined && formData.get("intent") !== match.intent) {
    return false;
  }

  if (match.tokenId !== undefined && formData.get("tokenId") !== match.tokenId) {
    return false;
  }

  if (match.jobId !== undefined && formData.get("jobId") !== match.jobId) {
    return false;
  }

  return true;
}

export function CreateOwnerForm({
  actionData,
}: {
  actionData: DashboardActionData | undefined;
}): React.JSX.Element {
  const createAdminState = getFormState(actionData, CREATE_ADMIN_FORM_KEY);
  const [createAdminLabel, setCreateAdminLabel] = useState(
    getFirstValue(createAdminState.values, "label") ?? "",
  );
  const isCreateAdminDisabled = isCreateAdminSubmitDisabled(createAdminLabel);
  const isCreateAdminSubmitting = useFormSubmitting({
    formKey: CREATE_ADMIN_FORM_KEY,
    intent: "createApplicationAdmin",
  });

  return (
    <>
      <Form className={formGrid} method="post">
        <input name="intent" type="hidden" value="createApplicationAdmin" />
        <input name="formKey" type="hidden" value={CREATE_ADMIN_FORM_KEY} />
        <LabeledInput
          error={createAdminState.fieldErrors.label}
          label={t`Label`}
          name="label"
          onChange={setCreateAdminLabel}
          value={createAdminLabel}
        />
        <PrimaryButton
          disabled={isCreateAdminDisabled}
          label={t`Create application admin`}
          pending={isCreateAdminSubmitting}
          pendingLabel={t`Creating application admin…`}
        />
      </Form>
      <FormNotice
        formError={createAdminState.formError}
        notice={createAdminState.notice}
        tone={createAdminState.notice?.tone}
      />
    </>
  );
}

function getSmtpDeliveryLabel(status: SmtpDeliveryStatus): string {
  switch (status) {
    case "bounced": {
      return t`Not delivered. The SMTP server reported a permanent delivery failure.`;
    }
    case "delayed": {
      return t`Delivery delayed. The SMTP server keeps trying to deliver the message.`;
    }
    case "relay_accepted": {
      return t`Accepted by the SMTP server. This does not confirm delivery to the recipient.`;
    }
  }
}

/**
 * Shows what the relay reported for the recipient, separately from the send
 * status of the job. The relay is called "SMTP server" as in the other messages.
 */
function SmtpDeliveryDetails({
  delivery,
  locale,
}: {
  delivery: SmtpDelivery;
  locale: Locale;
}): React.JSX.Element {
  const { recipient, statusCode } = delivery;
  const reportedAt = delivery.reportedAt ? formatTimestamp(delivery.reportedAt, locale) : "";
  const acceptedAt = delivery.relayAcceptedAt
    ? formatTimestamp(delivery.relayAcceptedAt, locale)
    : "";

  return (
    <div className={smtpDelivery} data-smtp-delivery={delivery.status}>
      <p className={smtpDeliveryOutcomeVariants[delivery.status]}>
        {getSmtpDeliveryLabel(delivery.status)}
      </p>
      <p className={fieldHint}>{t`Recipient: ${recipient}`}</p>
      {reportedAt ? <p className={fieldHint}>{t`Reported: ${reportedAt}`}</p> : null}
      {statusCode ? <p className={fieldHint}>{t`Status code: ${statusCode}`}</p> : null}
      <p className={fieldHint}>
        {acceptedAt
          ? t`Accepted at: ${acceptedAt}`
          : t`The SMTP server never confirmed that it accepted the message.`}
      </p>
    </div>
  );
}

export function JobTable({
  actionData,
  applications,
  groups,
  jobs,
  locale,
  sentTimes = false,
}: {
  actionData: DashboardActionData | undefined;
  applications: { applicationAdminId?: string; id: string; label: string }[];
  groups?: { id: string; label: string; showProfiles?: boolean }[];
  jobs: DashboardJob[];
  locale: Locale;
  sentTimes?: boolean;
}): React.JSX.Element {
  const jobsState = getFormState(actionData, JOBS_FORM_KEY);
  const [expandedErrorJobIds, setExpandedErrorJobIds] = useState(new Set<string>());
  return (
    <>
      <FormNotice
        formError={jobsState.formError}
        notice={jobsState.notice}
        tone={jobsState.notice?.tone}
      />
      {jobs.length > 0 ? (
        <div className={jobsWrap}>
          <table className={`${jobsTable} ${compactOperationsTable}`} role="table">
            <thead role="rowgroup">
              <tr className={tableHead} role="row">
                <TableHeader role="columnheader">
                  {groups ? t`Application / sending profile` : t`Sending profile`}
                </TableHeader>
                <TableHeader role="columnheader">{t`Subject`}</TableHeader>
                <TableHeader role="columnheader">{t`Status`}</TableHeader>
                <TableHeader role="columnheader">{sentTimes ? t`Sent at` : t`Created`}</TableHeader>
                <TableHeader role="columnheader">{t`Actions`}</TableHeader>
              </tr>
            </thead>
            <tbody role="rowgroup">
              {jobs.map((job) => {
                const hasError =
                  (job.status === "failed" || job.status === "delivery_uncertain") && job.lastError;
                // The SMTP relay may already have accepted an interrupted handoff, so
                // the operator should check delivery before using "Retry".
                const isHandoffInterrupted =
                  job.status === "delivery_uncertain" && job.errorCode === "handoff_interrupted";
                const isErrorExpanded = expandedErrorJobIds.has(job.id);
                const linkedApplication = applications.find(
                  (application) => application.id === job.applicationId,
                );
                const linkedGroup = groups?.find(
                  ({ id }) => id === linkedApplication?.applicationAdminId,
                );

                return (
                  <Fragment key={job.id}>
                    <tr className={tableRow} id={`job-${job.id}`} role="row">
                      <TableCell role="cell">
                        {linkedGroup ? (
                          <div>
                            <Link
                              className={applicationLinkButton}
                              to={applicationGroupHref(linkedGroup.id)}
                            >
                              {linkedGroup.label}
                            </Link>
                          </div>
                        ) : null}
                        {linkedApplication &&
                        (linkedGroup === undefined || linkedGroup.showProfiles === true) ? (
                          <Link
                            className={applicationLinkButton}
                            to={applicationHref(linkedApplication.id)}
                          >
                            {linkedApplication.label}
                          </Link>
                        ) : null}
                      </TableCell>
                      <TableCell role="cell">
                        {job.detailsUnavailable === true ? (
                          <>
                            {t`Job details no longer retained`}
                            <div className={fieldHint}>{job.id}</div>
                          </>
                        ) : (
                          job.subject
                        )}
                        {job.purpose === "admin_test" ? (
                          <div className={fieldHint}>{t`Test mail`}</div>
                        ) : null}
                      </TableCell>
                      <TableCell role="cell">
                        <span className={statusPill}>{getJobStatusLabel(job.status)}</span>
                        {hasError ? (
                          <button
                            aria-controls={`job-error-${job.id}`}
                            aria-expanded={isErrorExpanded}
                            className={buttonVariants.subtle}
                            onClick={() => {
                              setExpandedErrorJobIds((current) => {
                                const next = new Set(current);
                                if (next.has(job.id)) {
                                  next.delete(job.id);
                                } else {
                                  next.add(job.id);
                                }
                                return next;
                              });
                            }}
                            type="button"
                          >
                            {isErrorExpanded ? t`Hide error` : t`Show error`}
                          </button>
                        ) : null}
                        {isHandoffInterrupted ? (
                          <p className={fieldHint}>
                            {t`The SMTP handoff was interrupted, so this message may already have been delivered. Check delivery before you retry.`}
                          </p>
                        ) : null}
                        {job.errorCode === "recipient_suppressed" || job.hasSuppressedRecipients ? (
                          <p className={fieldHint}>{t`One or more recipients are suppressed.`}</p>
                        ) : null}
                        {job.smtpDelivery ? (
                          <SmtpDeliveryDetails delivery={job.smtpDelivery} locale={locale} />
                        ) : null}
                      </TableCell>
                      <TableCell role="cell">
                        {formatTimestamp(
                          sentTimes ? (job.sentAt ?? job.createdAt) : job.createdAt,
                          locale,
                        )}
                      </TableCell>
                      <TableCell role="cell">
                        {["cancelled", "sent"].includes(job.status) ? null : (
                          <div className={actionRow}>
                            {getJobActions(job.status)
                              .filter(
                                ({ intent }) =>
                                  job.purpose !== "admin_test" || intent === "deleteJob",
                              )
                              .map((jobAction) => (
                                <InlineJobForm
                                  confirmationMessage={
                                    jobAction.intent === "deleteJob"
                                      ? t`Do you really want to delete this job? This action cannot be undone.`
                                      : undefined
                                  }
                                  formKey={JOBS_FORM_KEY}
                                  intent={jobAction.intent}
                                  jobId={job.id}
                                  key={`${job.id}:${jobAction.intent}`}
                                  label={jobAction.label}
                                />
                              ))}
                          </div>
                        )}
                      </TableCell>
                    </tr>
                    {hasError && isErrorExpanded ? (
                      <tr className={tableRow} role="row">
                        <td colSpan={5} id={`job-error-${job.id}`} role="cell">
                          <dl className={formNoticeDiagnostics}>
                            <div className={formNoticeDiagnosticRow}>
                              <dt className={formNoticeDiagnosticLabel}>{t`Error`}</dt>
                              <dd className={formNoticeDiagnosticValue}>{job.lastError}</dd>
                            </div>
                            {job.errorCategory ? (
                              <div className={formNoticeDiagnosticRow}>
                                <dt className={formNoticeDiagnosticLabel}>{t`Category`}</dt>
                                <dd className={formNoticeDiagnosticValue}>{job.errorCategory}</dd>
                              </div>
                            ) : null}
                            {job.errorCode ? (
                              <div className={formNoticeDiagnosticRow}>
                                <dt className={formNoticeDiagnosticLabel}>{t`Code`}</dt>
                                <dd className={formNoticeDiagnosticValue}>{job.errorCode}</dd>
                              </div>
                            ) : null}
                          </dl>
                        </td>
                      </tr>
                    ) : null}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <div className={emptyState}>{t`No jobs match these filters.`}</div>
      )}
    </>
  );
}

export function AdminCard({
  actionData,
  admin,
  isOpen,
  locale,
  onToggle,
}: {
  actionData: DashboardActionData | undefined;
  admin: DashboardAdminSummary;
  isOpen: boolean;
  locale: Locale;
  onToggle: () => void;
}): React.JSX.Element {
  const activeTokenCount = admin.tokens.filter((token) => !token.revokedAt).length;

  return (
    <section className={configCard}>
      <div className={recordSummary}>
        <div className={recordSummaryHeader}>
          <h2 className={configName}>{admin.label}</h2>
          <p className={recordSummaryMeta}>
            {plural(admin.applications.length, {
              one: "# application",
              other: "# applications",
            })}{" "}
            · {t`${activeTokenCount} active admin tokens`}
          </p>
        </div>
        <button
          aria-expanded={isOpen}
          className={buttonVariants.secondary}
          onClick={onToggle}
          type="button"
        >
          {isOpen ? t`Hide details` : t`Manage`}
        </button>
      </div>

      {isOpen ? (
        <>
          <AdminNameForm actionData={actionData} admin={admin} />
          <AdminManagement actionData={actionData} admin={admin} locale={locale} />
        </>
      ) : null}
    </section>
  );
}

export function AdminNameForm({
  actionData,
  admin,
}: {
  actionData: DashboardActionData | undefined;
  admin: Pick<DashboardAdminSummary, "id" | "label">;
}): React.JSX.Element {
  const formKey = getFormKeyForRenameAdmin(admin.id);
  return (
    <div className={sectionStack}>
      <h3 className={subTitle}>{t`Rename`}</h3>
      <RenameForm
        actionData={actionData}
        currentLabel={admin.label}
        formKey={formKey}
        hiddenInputName="applicationAdminId"
        hiddenInputValue={admin.id}
        intent="renameApplicationAdmin"
        key={`${getFormResetKey(actionData, formKey)}|${admin.label}`}
      />
    </div>
  );
}

const managementScopes = ["manageApplications", "manageTokens", "readStatus", "validate"] as const;

export function AdminManagement({
  actionData,
  admin,
  locale,
  managedApplication,
}: {
  actionData: DashboardActionData | undefined;
  admin: Pick<DashboardAdminSummary, "id" | "tokens">;
  locale: Locale;
  managedApplication?: boolean;
}): React.JSX.Element {
  const formKey = getFormKeyForAdminTokenForm(admin.id);
  return (
    <>
      <div className={sectionStack}>
        <div className={subPanel}>
          <h3 className={subTitle}>
            {managedApplication ? t`Issue management token` : t`Issue admin token`}
          </h3>
          <p className={fieldHint}>
            {managedApplication
              ? t`Management tokens apply to this application and its sending profiles. Use a profile’s API token to send emails.`
              : t`Use admin tokens for configuration work across the assigned applications.`}
          </p>
          <TokenForm
            actionData={actionData}
            formKey={formKey}
            intent="createApplicationAdminToken"
            key={getFormResetKey(actionData, formKey)}
            ownerFieldName="applicationAdminId"
            ownerId={admin.id}
            scopes={[...managementScopes]}
          />
        </div>
      </div>
      <div className={sectionStack}>
        <h3 className={subTitle}>{managedApplication ? t`Management tokens` : t`Admin tokens`}</h3>
        <TokenList
          actionData={actionData}
          allowedScopes={[...managementScopes]}
          formKey={getFormKeyForAdminTokenList(admin.id)}
          locale={locale}
          tokens={admin.tokens}
        />
      </div>
    </>
  );
}

function ApplicationDisclosure({
  children,
  expanded,
  isSection,
  summary,
}: {
  children: React.ReactNode;
  expanded: boolean;
  isSection: boolean;
  summary: React.ReactNode;
}): React.JSX.Element {
  if (isSection) return <>{children}</>;
  return (
    <details className={disclosure} open={expanded || undefined}>
      <summary>{summary}</summary>
      {children}
    </details>
  );
}

export function ApplicationSections({
  actionData,
  application,
  jobs,
  locale,
  section,
  smtpConfigDefaults,
}: {
  actionData: DashboardActionData | undefined;
  application: ApplicationDetailData &
    DashboardApplicationSummary &
    SenderDnsSection & { externalReference: null | string };
  jobs: Parameters<typeof JobTable>[0]["jobs"];
  locale: Locale;
  section?: "api-tokens" | "jobs" | "overview" | "smtp";
  smtpConfigDefaults: { sendRateLimitPerMinute: number };
}): React.JSX.Element {
  const profileKey = getFormKeyForRenameApplication(application.id);
  const smtpKey = getFormKeyForConfig(application.id);
  const tokenKeys = [
    getFormKeyForApplicationTokenForm(application.id),
    getFormKeyForApplicationTokenList(application.id),
  ];
  const activeFormKey = actionData?.formKey ?? "";
  const lockedAt = application.config?.lockedAt;
  const lockedSince = lockedAt ? formatTimestamp(lockedAt, locale) : "";

  return (
    <div className={sectionStack}>
      {section === undefined || section === "overview" ? (
        <ApplicationDisclosure
          expanded={activeFormKey === profileKey}
          isSection={section !== undefined}
          summary={t`Profile`}
        >
          <div>
            <RenameForm
              actionData={actionData}
              currentLabel={application.label}
              externalReference={application.externalReference ?? ""}
              formKey={getFormKeyForRenameApplication(application.id)}
              hiddenInputName="applicationId"
              hiddenInputValue={application.id}
              intent="renameApplication"
              key={`${getFormResetKey(actionData, getFormKeyForRenameApplication(application.id))}|${application.label}`}
            />
          </div>
        </ApplicationDisclosure>
      ) : null}
      {section === undefined || section === "smtp" ? (
        <ApplicationDisclosure
          expanded={activeFormKey === smtpKey}
          isSection={section !== undefined}
          summary={
            <>
              {t`SMTP`}
              {application.config ? (
                <span>
                  {application.config.host}:{application.config.port}
                </span>
              ) : null}
            </>
          }
        >
          <div>
            {application.config ? (
              <div className={actionRow}>
                <LockConfigForm
                  configId={application.config.id}
                  formKey={getFormKeyForConfig(application.id)}
                  locked={Boolean(application.config.lockedAt)}
                />
                {application.config.lockedAt ? (
                  <span className={tokenStatus}>{t`Locked since ${lockedSince}`}</span>
                ) : null}
              </div>
            ) : null}

            {application.config?.lockedAt ? null : (
              <ConfigForm
                actionData={actionData}
                applicationId={application.id}
                config={application.config}
                smtpConfigDefaults={smtpConfigDefaults}
              />
            )}
            {application.config?.lockedAt ? (
              <FormNotice {...getFormState(actionData, smtpKey)} tone={actionData?.notice?.tone} />
            ) : null}
          </div>
        </ApplicationDisclosure>
      ) : null}
      {section === "smtp" && application.senderDns !== undefined ? (
        <SenderDnsPanel key={application.id} locale={locale} settings={application.senderDns} />
      ) : null}
      {section === undefined || section === "api-tokens" ? (
        <ApplicationDisclosure
          expanded={tokenKeys.includes(activeFormKey)}
          isSection={section !== undefined}
          summary={t`Tokens`}
        >
          <div className={sectionStack}>
            <TokenForm
              actionData={actionData}
              disabled={!application.config || Boolean(application.config.lockedAt)}
              disabledMessage={
                application.config?.lockedAt
                  ? t`Token creation is blocked while the SMTP configuration is locked.`
                  : t`Create and save the SMTP configuration before issuing an application token.`
              }
              formKey={getFormKeyForApplicationTokenForm(application.id)}
              intent="createApplicationToken"
              key={getFormResetKey(actionData, getFormKeyForApplicationTokenForm(application.id))}
              ownerFieldName="applicationId"
              ownerId={application.id}
              scopes={["send", "readStatus", "readConfig", "validate"]}
            />
            <TokenList
              actionData={actionData}
              allowedScopes={["send", "readStatus", "readConfig", "validate"]}
              formKey={getFormKeyForApplicationTokenList(application.id)}
              locale={locale}
              tokens={application.tokens}
            />
          </div>
        </ApplicationDisclosure>
      ) : null}
      {section === undefined || section === "jobs" ? (
        <ApplicationDisclosure
          expanded={activeFormKey === JOBS_FORM_KEY}
          isSection={section !== undefined}
          summary={t`Recent jobs`}
        >
          <div className={sectionStack}>
            <Link to={jobsHref({ applicationId: application.id })}>{t`Open in Jobs`}</Link>
            <JobTable
              actionData={actionData}
              applications={[application]}
              jobs={jobs}
              locale={locale}
            />
          </div>
        </ApplicationDisclosure>
      ) : null}
    </div>
  );
}

function LockConfigForm({
  configId,
  formKey,
  locked,
}: {
  configId: string;
  formKey: string;
  locked: boolean;
}): React.JSX.Element {
  const intent = locked ? "unlockSmtpConfig" : "lockSmtpConfig";
  const idleLabel = locked ? t`Unlock config` : t`Lock config`;
  const isSubmitting = useFormSubmitting({ formKey, intent });

  return (
    <Form method="post">
      <input name="formKey" type="hidden" value={formKey} />
      <input name="configId" type="hidden" value={configId} />
      <input name="intent" type="hidden" value={intent} />
      <button
        aria-busy={isSubmitting}
        className={buttonVariants.subtle}
        disabled={isSubmitting}
        type="submit"
      >
        {isSubmitting ? t`Working…` : idleLabel}
      </button>
    </Form>
  );
}

function ConfigForm({
  actionData,
  applicationId,
  config,
  smtpConfigDefaults,
}: {
  actionData: DashboardActionData | undefined;
  applicationId: string;
  config: ReturnType<typeof getSmtpConfigByApplicationId>;
  smtpConfigDefaults: { sendRateLimitPerMinute: number };
}): React.JSX.Element {
  const formKey = getFormKeyForConfig(applicationId);
  const state = getFormState(actionData, formKey);
  const defaults = getConfigDefaults(state.values, config, smtpConfigDefaults);
  const saveIntent = config ? "updateConfig" : "createConfig";
  const isValidating = useFormSubmitting({ formKey, intent: "validateConfig" });
  const isSavingConfig = useFormSubmitting({ formKey, intent: saveIntent });

  return (
    <>
      {config ? (
        <div className={actionRow}>
          <Form method="post">
            <input name="configId" type="hidden" value={config.id} />
            <input name="formKey" type="hidden" value={formKey} />
            <input name="intent" type="hidden" value="validateConfig" />
            <button
              aria-busy={isValidating}
              className={buttonVariants.secondary}
              disabled={isValidating}
              type="submit"
            >
              {isValidating ? t`Validating config…` : t`Validate config`}
            </button>
          </Form>
        </div>
      ) : null}
      <Form className={formGrid} method="post">
        <input name="applicationId" type="hidden" value={applicationId} />
        <input name="configId" type="hidden" value={config?.id || ""} />
        <input name="formKey" type="hidden" value={formKey} />
        <input name="intent" type="hidden" value={saveIntent} />
        <LabeledInput
          error={state.fieldErrors.name}
          label={t`Name`}
          name="name"
          value={defaults.name}
        />
        <LabeledInput
          error={state.fieldErrors.host}
          label={t`Host`}
          name="host"
          value={defaults.host}
        />
        <div className={inlineSplit}>
          <LabeledInput
            error={state.fieldErrors.port}
            label={t`Port`}
            name="port"
            type="number"
            value={defaults.port}
          />
          <LabeledInput
            error={state.fieldErrors.username}
            label={t`Username`}
            name="username"
            value={defaults.username}
          />
        </div>
        <LabeledInput
          autoComplete="off"
          error={state.fieldErrors.defaultFromAddress}
          hint={t`Used when the send API request does not provide a from address.`}
          label={t`Default from address`}
          name="defaultFromAddress"
          type="email"
          value={defaults.defaultFromAddress}
        />
        <LabeledInput
          autoComplete="new-password"
          hint={t`Leave this empty to keep the current password.`}
          label={t`Password`}
          name="password"
          type="password"
          value=""
        />
        <div className={inlineSplit}>
          <CheckboxInput checked={defaults.secure} label={t`Secure connection`} name="secure" />
          <CheckboxInput checked={defaults.requireTls} label={t`Require TLS`} name="requireTls" />
        </div>
        <LabeledSelect
          label={t`Min TLS version`}
          name="minTlsVersion"
          options={[
            { label: "TLSv1.2", value: "TLSv1.2" },
            { label: "TLSv1.3", value: "TLSv1.3" },
          ]}
          value={defaults.minTlsVersion}
        />
        <div className={inlineSplit}>
          <LabeledInput
            error={state.fieldErrors.connectionTimeoutMs}
            label={t`Connection timeout ms`}
            name="connectionTimeoutMs"
            type="number"
            value={defaults.connectionTimeoutMs}
          />
          <LabeledInput
            error={state.fieldErrors.greetingTimeoutMs}
            label={t`Greeting timeout ms`}
            name="greetingTimeoutMs"
            type="number"
            value={defaults.greetingTimeoutMs}
          />
        </div>
        <LabeledInput
          error={state.fieldErrors.socketTimeoutMs}
          label={t`Socket timeout ms`}
          name="socketTimeoutMs"
          type="number"
          value={defaults.socketTimeoutMs}
        />
        <LabeledInput
          error={state.fieldErrors.sendRateLimitPerMinute}
          hint={t`Use 0 to disable the send rate limit for this application.`}
          label={t`Send rate limit per minute`}
          name="sendRateLimitPerMinute"
          type="number"
          value={defaults.sendRateLimitPerMinute}
        />
        <PrimaryButton
          label={config ? t`Update config` : t`Create config`}
          pending={isSavingConfig}
          pendingLabel={config ? t`Updating config…` : t`Creating config…`}
        />
      </Form>
      <FormNotice formError={state.formError} notice={state.notice} tone={state.notice?.tone} />
    </>
  );
}

function RenameForm({
  actionData,
  currentLabel,
  externalReference,
  formKey,
  hiddenInputName,
  hiddenInputValue,
  intent,
}: {
  actionData: DashboardActionData | undefined;
  currentLabel: string;
  externalReference?: string;
  formKey: string;
  hiddenInputName: "applicationAdminId" | "applicationId";
  hiddenInputValue: string;
  intent: "renameApplication" | "renameApplicationAdmin";
}): React.JSX.Element {
  const state = getFormState(actionData, formKey);
  const [draftLabel, setDraftLabel] = useState(
    getFirstValue(state.values, "label") ?? currentLabel,
  );
  const isSubmitting = useFormSubmitting({ formKey, intent });

  return (
    <>
      <Form className={formGrid} method="post">
        <input name="intent" type="hidden" value={intent} />
        <input name="formKey" type="hidden" value={formKey} />
        <input name={hiddenInputName} type="hidden" value={hiddenInputValue} />
        <LabeledInput
          error={state.fieldErrors.label}
          label={t`Label`}
          name="label"
          onChange={setDraftLabel}
          value={draftLabel}
        />
        {externalReference === undefined ? null : (
          <LabeledInput
            label={t`External reference`}
            name="externalReference"
            value={getFirstValue(state.values, "externalReference") ?? externalReference}
          />
        )}
        <PrimaryButton
          disabled={
            externalReference === undefined && isRenameSubmitDisabled(currentLabel, draftLabel)
          }
          label={t`Rename`}
          pending={isSubmitting}
          pendingLabel={t`Renaming…`}
        />
      </Form>
      <FormNotice formError={state.formError} notice={state.notice} tone={state.notice?.tone} />
    </>
  );
}

function TokenForm({
  actionData,
  disabled = false,
  disabledMessage,
  formKey,
  intent,
  ownerFieldName,
  ownerId,
  scopes,
}: {
  actionData: DashboardActionData | undefined;
  disabled?: boolean;
  disabledMessage?: string;
  formKey: string;
  intent: "createApplicationAdminToken" | "createApplicationToken";
  ownerFieldName: "applicationAdminId" | "applicationId";
  ownerId: string;
  scopes: (typeof TOKEN_SCOPES)[number][];
}): React.JSX.Element {
  const state = getFormState(actionData, formKey);
  const initialLabel = getFirstValue(state.values, "label") ?? "";
  const selectedScopes = getManyValues(state.values, "scopes");
  const initialScopes = scopes.filter(
    (scope) => scope === "send" || scope === "readStatus" || scope === "manageTokens",
  );
  const persistedScopes = selectedScopes.length > 0 ? selectedScopes : initialScopes;
  const [label, setLabel] = useState(initialLabel);
  const [liveScopes, setLiveScopes] = useState(persistedScopes);
  const retentionDefaults = getRetentionDefaults(state.values);
  const isSubmitDisabled = isCreateTokenSubmitDisabled({
    disabled,
    label,
    scopes: liveScopes,
  });
  const isSubmitting = useFormSubmitting({ formKey, intent });

  return (
    <>
      {disabled ? <div className={emptyState}>{disabledMessage}</div> : null}
      <Form className={formGrid} method="post">
        <input name="intent" type="hidden" value={intent} />
        <input name="formKey" type="hidden" value={formKey} />
        <input name={ownerFieldName} type="hidden" value={ownerId} />
        <LabeledInput
          error={state.fieldErrors.label}
          label={t`Label`}
          name="label"
          onChange={setLabel}
          value={label}
        />
        <fieldset className={fieldsetReset} disabled={disabled}>
          <legend className={fieldLabel}>{t`Scopes`}</legend>
          <div className={checkboxRow}>
            {scopes.map((scope) => {
              const isChecked =
                selectedScopes.length > 0
                  ? selectedScopes.includes(scope)
                  : scope === "send" || scope === "readStatus" || scope === "manageTokens";

              return (
                <label className={checkboxCard} key={scope}>
                  <input
                    className={checkboxInput}
                    defaultChecked={isChecked}
                    name="scopes"
                    onChange={(event) => {
                      const { checked } = event.currentTarget;
                      const nextScopes = checked
                        ? [...liveScopes, scope]
                        : liveScopes.filter((selectedScope) => selectedScope !== scope);

                      setLiveScopes(nextScopes);
                    }}
                    type="checkbox"
                    value={scope}
                  />
                  {getTokenScopeLabel(scope)}
                </label>
              );
            })}
          </div>
          {state.fieldErrors.scopes ? (
            <p className={fieldError}>{state.fieldErrors.scopes}</p>
          ) : null}
        </fieldset>
        <div className={inlineSplit}>
          <LabeledInput
            error={state.fieldErrors.retainSentJobsDays}
            label={t`Retain sent jobs (days)`}
            name="retainSentJobsDays"
            type="number"
            value={retentionDefaults.retainSentJobsDays}
          />
          <LabeledInput
            error={state.fieldErrors.retainFailedJobsDays}
            label={t`Retain failed jobs (days)`}
            name="retainFailedJobsDays"
            type="number"
            value={retentionDefaults.retainFailedJobsDays}
          />
        </div>
        <div className={inlineSplit}>
          <LabeledInput
            error={state.fieldErrors.retainAttachmentsDays}
            label={t`Retain attachments (days)`}
            name="retainAttachmentsDays"
            type="number"
            value={retentionDefaults.retainAttachmentsDays}
          />
          <LabeledInput
            error={state.fieldErrors.retainErrorDetailsDays}
            label={t`Retain error details (days)`}
            name="retainErrorDetailsDays"
            type="number"
            value={retentionDefaults.retainErrorDetailsDays}
          />
        </div>
        <PrimaryButton
          disabled={isSubmitDisabled}
          label={
            intent === "createApplicationAdminToken"
              ? t`Create admin token`
              : t`Create application token`
          }
          pending={isSubmitting}
          pendingLabel={
            intent === "createApplicationAdminToken"
              ? t`Creating admin token…`
              : t`Creating application token…`
          }
        />
      </Form>
      <FormNotice formError={state.formError} notice={state.notice} tone={state.notice?.tone} />
    </>
  );
}

function EditScopesForm({
  allowedScopes,
  currentScopes,
  formKey,
  onCancel,
  tokenId,
}: {
  allowedScopes: (typeof TOKEN_SCOPES)[number][];
  currentScopes: (typeof TOKEN_SCOPES)[number][];
  formKey: string;
  onCancel: () => void;
  tokenId: string;
}): React.JSX.Element {
  const [liveScopes, setLiveScopes] = useState<string[]>(currentScopes);
  const isSubmitting = useFormSubmitting({ formKey, intent: "updateTokenScopes", tokenId });

  return (
    <Form className={formGrid} method="post" onSubmit={onCancel}>
      <input name="intent" type="hidden" value="updateTokenScopes" />
      <input name="formKey" type="hidden" value={formKey} />
      <input name="tokenId" type="hidden" value={tokenId} />
      <fieldset className={fieldsetReset}>
        <legend className={fieldLabel}>{t`Scopes`}</legend>
        <div className={checkboxRow}>
          {allowedScopes.map((scope) => (
            <label className={checkboxCard} key={scope}>
              <input
                className={checkboxInput}
                defaultChecked={currentScopes.includes(scope)}
                name="scopes"
                onChange={(event) => {
                  const { checked } = event.currentTarget;
                  const nextScopes = checked
                    ? [...liveScopes, scope]
                    : liveScopes.filter((s) => s !== scope);
                  setLiveScopes(nextScopes);
                }}
                type="checkbox"
                value={scope}
              />
              {getTokenScopeLabel(scope)}
            </label>
          ))}
        </div>
      </fieldset>
      <PrimaryButton
        disabled={liveScopes.length === 0}
        label={t`Save scopes`}
        pending={isSubmitting}
        pendingLabel={t`Saving scopes…`}
      />
    </Form>
  );
}

function TokenList({
  actionData,
  allowedScopes,
  formKey,
  locale,
  tokens,
}: {
  actionData: DashboardActionData | undefined;
  allowedScopes: (typeof TOKEN_SCOPES)[number][];
  formKey: string;
  locale: Locale;
  tokens: Array<ApplicationAdminToken | ApplicationToken>;
}): React.JSX.Element {
  const state = getFormState(actionData, formKey);
  const [editingScopeTokenId, setEditingScopeTokenId] = useState<null | string>(null);

  if (tokens.length === 0) {
    return <div className={emptyState}>{t`No tokens yet.`}</div>;
  }

  return (
    <>
      <FormNotice formError={state.formError} notice={state.notice} tone={state.notice?.tone} />
      <ul className={tokenList}>
        {tokens.map((token) => (
          <li className={tokenItem} key={token.id}>
            <div className={tokenInfo}>
              <div className={tokenLabel}>{token.label}</div>
              <div className={tokenMeta}>
                {token.clientId} · {token.scopes.join(", ")}
              </div>
              <div className={tokenStatus}>
                {token.revokedAt ? t`Revoked` : t`Active`} · {t`Created`}{" "}
                {formatTimestamp(token.createdAt, locale)}
              </div>
              <div className={tokenStatus}>
                {t`Last used`} ·{" "}
                {token.lastUsedAt ? formatTimestamp(token.lastUsedAt, locale) : t`Never`}
              </div>
            </div>
            {editingScopeTokenId === token.id ? (
              <EditScopesForm
                allowedScopes={allowedScopes}
                currentScopes={token.scopes}
                formKey={formKey}
                onCancel={() => {
                  setEditingScopeTokenId(null);
                }}
                tokenId={token.id}
              />
            ) : null}
            <div className={actionRow}>
              <button
                className={buttonVariants.subtle}
                onClick={() => {
                  setEditingScopeTokenId((current) => (current === token.id ? null : token.id));
                }}
                type="button"
              >
                {editingScopeTokenId === token.id ? t`Cancel edit` : t`Edit scopes`}
              </button>
              {token.revokedAt ? null : (
                <InlineIntentForm
                  confirmationMessage={t`Do you really want to rotate this token? The current client secret will stop working immediately.`}
                  formKey={formKey}
                  intent="rotateToken"
                  label={t`Rotate secret`}
                  tokenId={token.id}
                />
              )}
              {token.revokedAt ? null : (
                <InlineIntentForm
                  confirmationMessage={t`Do you really want to revoke this token? It will no longer work for API access.`}
                  formKey={formKey}
                  intent="revokeToken"
                  label={t`Revoke`}
                  tokenId={token.id}
                />
              )}
              <InlineIntentForm
                confirmationMessage={t`Do you really want to delete this token? This action cannot be undone.`}
                formKey={formKey}
                intent="deleteToken"
                label={t`Delete`}
                tokenId={token.id}
              />
            </div>
          </li>
        ))}
      </ul>
    </>
  );
}

function FormNotice({
  formError,
  notice,
  tone = "success",
}: {
  formError?: string;
  notice?: NonNullable<DashboardActionData["notice"]>;
  tone?: NoticeTone;
}): null | React.JSX.Element {
  const secretBoxReference = useRef<HTMLDivElement>(null);
  const hasSecret = Boolean(notice?.clientSecret);

  // Move focus into the one-time client-secret box so screen readers announce
  // the credentials the user must copy before they disappear on reload.
  /* eslint-disable react-you-might-not-need-an-effect/no-event-handler -- Moving DOM focus after the secret box renders is a side effect on the committed DOM, not an event handler. */
  useEffect(() => {
    if (hasSecret) {
      secretBoxReference.current?.focus();
    }
  }, [hasSecret]);
  /* eslint-enable react-you-might-not-need-an-effect/no-event-handler */

  if (!formError && !notice) {
    return null;
  }

  if (formError) {
    return (
      <div
        aria-live="assertive"
        className={`${formNotice} ${formNoticeVariants.error}`}
        role="alert"
      >
        <p className={formNoticeTitle}>{t`Please review the form`}</p>
        <p className={formNoticeBody}>{formError}</p>
      </div>
    );
  }

  if (!notice) {
    return null;
  }

  const isError = tone === "error";

  return (
    <div
      aria-live={isError ? "assertive" : "polite"}
      className={`${formNotice} ${formNoticeVariants[tone]}`}
      role={isError ? "alert" : "status"}
    >
      <p className={formNoticeTitle}>{notice.title}</p>
      {notice.body ? <p className={formNoticeBody}>{notice.body}</p> : null}
      {notice.diagnostics ? (
        <dl className={formNoticeDiagnostics}>
          {notice.diagnostics.map((entry) => (
            <div className={formNoticeDiagnosticRow} key={`${entry.label}:${entry.value}`}>
              <dt className={formNoticeDiagnosticLabel}>{entry.label}</dt>
              <dd className={formNoticeDiagnosticValue}>{entry.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {notice.clientId || notice.clientSecret ? (
        <div className={tokenSecret} ref={secretBoxReference} tabIndex={hasSecret ? -1 : undefined}>
          <p className={feedbackTitle}>{t`Copy client credentials now`}</p>
          {notice.clientId ? (
            <code className={tokenSecretValue}>{`client_id: ${notice.clientId}`}</code>
          ) : null}
          {notice.clientSecret ? (
            <code className={tokenSecretValue}>{`client_secret: ${notice.clientSecret}`}</code>
          ) : null}
          {notice.clientSecret ? (
            <SecretCopyButton label={t`Copy client secret`} value={notice.clientSecret} />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

// Copies the one-time client secret to the clipboard with a short, accessible
// confirmation. Uses the async Clipboard API and falls back to a hidden textarea
// plus execCommand where the API is unavailable (e.g. non-secure contexts).
function SecretCopyButton({ label, value }: { label: string; value: string }): React.JSX.Element {
  const [status, setStatus] = useState<"copied" | "failed" | "idle">("idle");
  const resetTimerReference = useRef<ReturnType<typeof setTimeout>>(undefined);

  useEffect(
    () => () => {
      if (resetTimerReference.current !== undefined) {
        clearTimeout(resetTimerReference.current);
      }
    },
    [],
  );

  function scheduleReset(): void {
    if (resetTimerReference.current !== undefined) {
      clearTimeout(resetTimerReference.current);
    }

    resetTimerReference.current = setTimeout(() => {
      setStatus("idle");
    }, 2000);
  }

  async function writeToClipboard(): Promise<void> {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return;
    }

    // Legacy fallback for browsers or insecure contexts without the async API.
    const textarea = document.createElement("textarea");
    textarea.value = value;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "absolute";
    textarea.style.left = "-9999px";
    document.body.appendChild(textarea);
    textarea.select();

    try {
      // eslint-disable-next-line @typescript-eslint/no-deprecated -- Deliberate legacy fallback where the async Clipboard API is unavailable (e.g. insecure contexts).
      if (!document.execCommand("copy")) {
        throw new Error("Clipboard copy command was rejected");
      }
    } finally {
      document.body.removeChild(textarea);
    }
  }

  async function copy(): Promise<void> {
    try {
      await writeToClipboard();
      setStatus("copied");
    } catch {
      setStatus("failed");
    }

    scheduleReset();
  }

  return (
    <div className={secretCopy}>
      <button
        className={buttonVariants.subtle}
        onClick={() => {
          void copy();
        }}
        type="button"
      >
        {status === "copied" ? t`Copied` : label}
      </button>
      <span aria-live="polite" className={secretCopyFeedback} role="status">
        {status === "copied"
          ? t`Client secret copied to the clipboard.`
          : status === "failed"
            ? t`Could not copy automatically. Please select and copy the value manually.`
            : ""}
      </span>
    </div>
  );
}

function ConfirmableActionForm({
  actionId,
  confirmationMessage,
  formKey,
  hiddenFields,
  intent,
  isSubmitting,
  label,
}: {
  actionId: string;
  confirmationMessage?: string;
  formKey: string;
  hiddenFields: Record<string, string>;
  intent: string;
  isSubmitting: boolean;
  label: React.ReactNode;
}): React.JSX.Element {
  const [isOpen, setIsOpen] = useState(false);
  const formReference = useRef<HTMLFormElement>(null);
  const dialogReference = useRef<HTMLDialogElement>(null);
  const triggerReference = useRef<HTMLButtonElement>(null);
  const cancelReference = useRef<HTMLButtonElement>(null);
  const requiresConfirmation = Boolean(confirmationMessage);
  const titleId = `confirm-${intent}-${actionId}`;
  const wasSubmittingReference = useRef(false);
  const showTriggerPending = isSubmitting && !requiresConfirmation;

  useEffect(() => {
    const dialog = dialogReference.current;

    if (!dialog) {
      return;
    }

    if (isOpen) {
      // Native showModal() provides the focus trap and Escape-to-close in the
      // browser. jsdom does not implement it, so fall back to the open
      // attribute there while keeping our explicit focus handling below.
      if (typeof dialog.showModal === "function") {
        if (!dialog.open) {
          dialog.showModal();
        }
      } else {
        dialog.setAttribute("open", "");
      }

      // Send the initial focus to the non-destructive cancel action.
      cancelReference.current?.focus();
    } else if (typeof dialog.close === "function") {
      if (dialog.open) {
        dialog.close();
      }
    } else {
      dialog.removeAttribute("open");
    }
  }, [isOpen]);

  function closeDialog(): void {
    setIsOpen(false);
    // Return focus to the trigger button that opened the dialog.
    triggerReference.current?.focus();
  }

  /* eslint-disable react-you-might-not-need-an-effect/no-event-handler, react-you-might-not-need-an-effect/no-chain-state-updates, react-you-might-not-need-an-effect/no-reset-all-state-on-prop-change -- Closing the dialog is a reaction to the router navigation settling (an external async event), not to a user interaction, so it genuinely belongs in an effect. */
  useEffect(() => {
    // Once the confirmed submission settles, dismiss the dialog automatically so
    // the pending state stays visible for the whole in-flight request.
    if (wasSubmittingReference.current && !isSubmitting && isOpen) {
      closeDialog();
    }

    wasSubmittingReference.current = isSubmitting;
  }, [isSubmitting, isOpen]);
  /* eslint-enable react-you-might-not-need-an-effect/no-event-handler, react-you-might-not-need-an-effect/no-chain-state-updates, react-you-might-not-need-an-effect/no-reset-all-state-on-prop-change */

  return (
    <>
      <Form method="post" ref={formReference}>
        <input name="formKey" type="hidden" value={formKey} />
        <input name="intent" type="hidden" value={intent} />
        {Object.entries(hiddenFields).map(([name, value]) => (
          <input key={name} name={name} type="hidden" value={value} />
        ))}
        <button
          aria-busy={isSubmitting}
          className={buttonVariants.subtle}
          disabled={isSubmitting}
          onClick={
            requiresConfirmation
              ? (event) => {
                  event.preventDefault();
                  setIsOpen(true);
                }
              : undefined
          }
          ref={triggerReference}
          type="submit"
        >
          {showTriggerPending ? t`Working…` : label}
        </button>
      </Form>
      {requiresConfirmation && confirmationMessage ? (
        <dialog
          aria-labelledby={titleId}
          className={modalCard}
          onCancel={(event) => {
            // Spec-correct Escape path in browsers: take over the native close
            // so React state and focus return stay in sync.
            event.preventDefault();
            closeDialog();
          }}
          onClick={(event) => {
            // Light dismiss: close when the backdrop (area outside the card) is
            // clicked. On such clicks the event target is the dialog itself.
            const rect = dialogReference.current?.getBoundingClientRect();

            if (!rect) {
              return;
            }

            const clickedOutside =
              event.clientX < rect.left ||
              event.clientX > rect.right ||
              event.clientY < rect.top ||
              event.clientY > rect.bottom;

            if (clickedOutside) {
              closeDialog();
            }
          }}
          onKeyDown={(event) => {
            // Escape handling that also works where native <dialog> behaviour is
            // unavailable (e.g. jsdom in tests).
            if (event.key === "Escape") {
              event.preventDefault();
              closeDialog();
            }
          }}
          ref={dialogReference}
        >
          <p className={modalTitle} id={titleId}>
            {t`Confirm action`}
          </p>
          <p className={modalBody}>{confirmationMessage}</p>
          <div className={modalActions}>
            <button
              className={buttonVariants.neutral}
              disabled={isSubmitting}
              onClick={() => {
                closeDialog();
              }}
              ref={cancelReference}
              type="button"
            >
              {t`Cancel`}
            </button>
            <button
              aria-busy={isSubmitting}
              className={buttonVariants.primary}
              disabled={isSubmitting}
              onClick={() => {
                // Keep the dialog open and submit; the auto-close effect dismisses
                // it once the request settles so the pending state stays visible.
                formReference.current?.requestSubmit();
              }}
              type="button"
            >
              {isSubmitting ? t`Working…` : label}
            </button>
          </div>
        </dialog>
      ) : null}
    </>
  );
}

function InlineIntentForm({
  confirmationMessage,
  formKey,
  intent,
  label,
  tokenId,
}: {
  confirmationMessage?: string;
  formKey: string;
  intent: string;
  label: React.ReactNode;
  tokenId: string;
}): React.JSX.Element {
  const isSubmitting = useFormSubmitting({ formKey, intent, tokenId });

  return (
    <ConfirmableActionForm
      actionId={tokenId}
      confirmationMessage={confirmationMessage}
      formKey={formKey}
      hiddenFields={{ tokenId }}
      intent={intent}
      isSubmitting={isSubmitting}
      label={label}
    />
  );
}

function InlineJobForm({
  confirmationMessage,
  formKey,
  intent,
  jobId,
  label,
}: {
  confirmationMessage?: string;
  formKey: string;
  intent: string;
  jobId: string;
  label: React.ReactNode;
}): React.JSX.Element {
  const isSubmitting = useFormSubmitting({ formKey, intent, jobId });

  return (
    <ConfirmableActionForm
      actionId={jobId}
      confirmationMessage={confirmationMessage}
      formKey={formKey}
      hiddenFields={{ jobId }}
      intent={intent}
      isSubmitting={isSubmitting}
      label={label}
    />
  );
}

function TableHeader({
  children,
  role,
}: {
  children: React.ReactNode;
  role?: "columnheader";
}): React.JSX.Element {
  return (
    <th className={tableHeaderCell} role={role} scope="col">
      {children}
    </th>
  );
}

function TableCell({
  children,
  role,
}: {
  children: React.ReactNode;
  role?: "cell";
}): React.JSX.Element {
  return (
    <td className={tableCell} role={role}>
      {children}
    </td>
  );
}
