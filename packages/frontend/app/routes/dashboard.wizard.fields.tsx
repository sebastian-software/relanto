import type { ApplicationToken, CreatedApplicationToken, DashboardSetup } from "@relanto/backend";
import type { ReactNode } from "react";

import { t } from "@palamedes/core/macro";
import { useState } from "react";
import { Form, useNavigation } from "react-router";

import { buttonVariants } from "./dashboard.css";
import { CheckboxInput, LabeledInput, LabeledSelect } from "./dashboard.form-primitives";
import {
  DEFAULT_CONNECTION_TIMEOUT_MS,
  DEFAULT_PORT,
  DEFAULT_RETENTION_DAYS,
  DEFAULT_SOCKET_TIMEOUT_MS,
} from "./dashboard.shared";
import { applicationScopes } from "./dashboard.wizard.shared";

export function SmtpFields({
  defaults,
  setup,
}: {
  defaults: number;
  setup: DashboardSetup;
}): React.JSX.Element {
  const values = setup.draft.smtpInput ??
    setup.smtpConfig ?? {
      connectionTimeoutMs: DEFAULT_CONNECTION_TIMEOUT_MS,
      defaultFromAddress: "",
      greetingTimeoutMs: DEFAULT_CONNECTION_TIMEOUT_MS,
      host: "",
      minTlsVersion: "TLSv1.2",
      port: DEFAULT_PORT,
      requireTls: true,
      secure: false,
      sendRateLimitPerMinute: defaults,
      socketTimeoutMs: DEFAULT_SOCKET_TIMEOUT_MS,
      username: "",
    };
  return (
    <>
      <div className="setup-wizard__fields">
        <LabeledInput label={t`Host`} name="host" value={values.host} />
        <LabeledInput label={t`Port`} name="port" type="number" value={values.port} />
        <LabeledInput label={t`Username`} name="username" value={values.username} />
        <LabeledInput
          autoComplete="new-password"
          hint={
            setup.smtpConfig?.hasPassword
              ? t`Re-enter the password if the SMTP endpoint, TLS settings or username changed.`
              : undefined
          }
          label={t`Password`}
          name="password"
          type="password"
          value=""
        />
        <LabeledInput
          label={t`Default from address`}
          name="defaultFromAddress"
          type="email"
          value={values.defaultFromAddress}
        />
      </div>
      <details>
        <summary>{t`Advanced settings`}</summary>
        <div className="setup-wizard__fields">
          <LabeledInput
            hint={t`Use 0 to disable the limit.`}
            label={t`Send rate limit per minute`}
            name="sendRateLimitPerMinute"
            type="number"
            value={values.sendRateLimitPerMinute}
          />
          <LabeledSelect
            label={t`Minimum TLS version`}
            name="minTlsVersion"
            options={[
              { label: "TLS 1.2", value: "TLSv1.2" },
              { label: "TLS 1.3", value: "TLSv1.3" },
            ]}
            value={values.minTlsVersion}
          />
          <CheckboxInput checked={values.secure} label={t`Implicit TLS`} name="secure" />
          <CheckboxInput checked={values.requireTls} label={t`Require TLS`} name="requireTls" />
          <LabeledInput
            label={t`Connection timeout ms`}
            name="connectionTimeoutMs"
            type="number"
            value={values.connectionTimeoutMs}
          />
          <LabeledInput
            label={t`Greeting timeout ms`}
            name="greetingTimeoutMs"
            type="number"
            value={values.greetingTimeoutMs}
          />
          <LabeledInput
            label={t`Socket timeout ms`}
            name="socketTimeoutMs"
            type="number"
            value={values.socketTimeoutMs}
          />
        </div>
      </details>
    </>
  );
}

function scopeLabel(scope: (typeof applicationScopes)[number]): string {
  switch (scope) {
    case "readConfig":
      return t`Read config`;
    case "readStatus":
      return t`Read status`;
    case "send":
      return t`Send`;
    case "validate":
      return t`Validate SMTP`;
  }
}

export function TokenFields(): React.JSX.Element {
  const retention = [
    { label: t`Retain sent jobs (days)`, name: "retainSentJobsDays" },
    { label: t`Retain failed jobs (days)`, name: "retainFailedJobsDays" },
    { label: t`Retain attachments (days)`, name: "retainAttachmentsDays" },
    { label: t`Retain error details (days)`, name: "retainErrorDetailsDays" },
  ];
  return (
    <>
      <LabeledInput label={t`Label`} name="label" value="" />
      <fieldset>
        <legend>{t`Permissions`}</legend>
        {applicationScopes.map((scope) => (
          <CheckboxInput
            checked={scope === "send" || scope === "readStatus"}
            key={scope}
            label={scopeLabel(scope)}
            name={scope}
          />
        ))}
      </fieldset>
      <details>
        <summary>{t`Retention`}</summary>
        <div className="setup-wizard__fields">
          {retention.map(({ label, name }) => (
            <LabeledInput
              key={name}
              label={label}
              name={name}
              type="number"
              value={DEFAULT_RETENTION_DAYS}
            />
          ))}
        </div>
      </details>
    </>
  );
}

export function IssuedSecret({
  children,
  token,
}: {
  children: ReactNode;
  token: CreatedApplicationToken;
}): React.JSX.Element {
  const [copyState, setCopyState] = useState<"copied" | "failed" | "idle">("idle");
  const [acknowledged, setAcknowledged] = useState(false);
  async function copySecret(): Promise<void> {
    try {
      await navigator.clipboard.writeText(token.clientSecret);
      setCopyState("copied");
      setAcknowledged(true);
    } catch {
      setCopyState("failed");
    }
  }

  return (
    <>
      <div className="setup-wizard__notice setup-wizard__secret setup-wizard__stack">
        <p>
          <strong>{t`Token created`}</strong>
        </p>
        <p>
          {t`Client ID`} <code>{token.clientId}</code>
        </p>
        <p>
          {t`Client secret`} <code>{token.clientSecret}</code>
        </p>
        <p>{t`Copy the secret now. You can only see it once.`}</p>
        <div className="setup-wizard__actions">
          <button
            className={buttonVariants.secondary}
            onClick={() => {
              void copySecret();
            }}
            type="button"
          >
            {t`Copy secret`}
          </button>
          <label>
            <input
              checked={acknowledged}
              onChange={(event) => {
                setAcknowledged(event.currentTarget.checked);
              }}
              type="checkbox"
            />{" "}
            {t`I saved the secret`}
          </label>
        </div>
        <p role="status">
          {copyState === "copied" ? t`Secret copied` : null}
          {copyState === "failed" ? t`Select and copy the secret manually.` : null}
        </p>
      </div>
      {acknowledged ? children : null}
    </>
  );
}

export function ExistingToken({
  locale,
  token,
}: {
  locale: string;
  token: ApplicationToken;
}): React.JSX.Element {
  const lastUsed =
    token.lastUsedAt === undefined
      ? t`Never used`
      : new Intl.DateTimeFormat(locale, {
          dateStyle: "medium",
          timeStyle: "short",
          timeZone: "Europe/Berlin",
        }).format(new Date(token.lastUsedAt));
  return (
    <dl>
      <dt>{t`Label`}</dt>
      <dd>{token.label}</dd>
      <dt>{t`Client ID`}</dt>
      <dd>
        <code>{token.clientId}</code>
      </dd>
      <dt>{t`Last used`}</dt>
      <dd>{lastUsed}</dd>
    </dl>
  );
}

type WizardFormProperties = {
  children: ReactNode;
  draft: DashboardSetup["draft"];
};

export function WizardForm({ children, draft }: WizardFormProperties): React.JSX.Element {
  return (
    <Form className="setup-wizard__stack" method="post">
      <input name="draftId" type="hidden" value={draft.id} />
      <input name="revision" type="hidden" value={draft.revision} />
      {children}
    </Form>
  );
}

export function Submit({
  children,
  disabled = false,
  intent,
  secondary = false,
}: {
  children: ReactNode;
  disabled?: boolean;
  intent: string;
  secondary?: boolean;
}): React.JSX.Element {
  const navigation = useNavigation();
  return (
    <button
      className={secondary ? buttonVariants.neutral : buttonVariants.primary}
      disabled={disabled || navigation.state !== "idle"}
      name="intent"
      type="submit"
      value={intent}
    >
      {children}
    </button>
  );
}
