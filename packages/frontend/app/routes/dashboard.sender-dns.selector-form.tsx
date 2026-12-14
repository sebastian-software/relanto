import type { SenderDnsSettings } from "@relanto/backend";
import type { useFetcher } from "react-router";

import { t } from "@palamedes/core/macro";
import { useId, useState } from "react";

import { control, controlInvalid, field, fieldError, fieldHint, fieldLabel } from "./dashboard.css";
import { row, stack } from "./dashboard.layout.css";
import { applicationHref } from "./dashboard.links";
import { describeSelectorError } from "./dashboard.sender-dns.messages";
import {
  type SenderDnsSelectorActionData,
  UPDATE_SENDER_DNS_SELECTOR_INTENT,
} from "./dashboard.sender-dns.shared";
import { guardSubmit, SubmitButton } from "./dashboard.sender-dns.submit";

function SelectorField({
  error,
  locked,
  pending,
  savedSelector,
}: {
  error: string | undefined;
  locked: boolean;
  pending: boolean;
  savedSelector: string;
}): React.JSX.Element {
  const id = useId();
  const [draft, setDraft] = useState({ savedSelector, value: savedSelector });
  // Ein neu gespeicherter Wert ersetzt den Entwurf. Andere Aktualisierungen erhalten ihn.
  if (draft.savedSelector !== savedSelector) {
    setDraft({ savedSelector, value: savedSelector });
  }
  const invalid = error !== undefined;

  return (
    <div className={field}>
      <label className={fieldLabel} htmlFor={id}>
        {t`DKIM selector`}
      </label>
      <input
        aria-describedby={invalid ? `${id}-hint ${id}-error` : `${id}-hint`}
        aria-invalid={invalid || undefined}
        autoCapitalize="none"
        autoComplete="off"
        className={invalid ? `${control} ${controlInvalid}` : control}
        disabled={locked}
        id={id}
        name="selector"
        onChange={(event) => {
          setDraft({ savedSelector, value: event.currentTarget.value });
        }}
        readOnly={pending}
        spellCheck={false}
        type="text"
        value={draft.value}
      />
      <p className={fieldHint} id={`${id}-hint`}>
        {locked
          ? t`Unlock the SMTP configuration to change the selector.`
          : t`Use the selector your SMTP provider specifies. Save an empty field to remove it.`}
      </p>
      {invalid ? (
        <p className={fieldError} id={`${id}-error`}>
          {error}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Formular für den DKIM-Selektor.
 *
 * Der Aufrufer setzt Konfiguration und Domain als `key`. Ein Feldfehler aus einer
 * früheren Antwort verschwindet dadurch, sobald sich eine der beiden ändert.
 */
export function SelectorForm({
  fetcher,
  onSubmitted,
  routeData,
  settings,
}: {
  fetcher: ReturnType<typeof useFetcher<SenderDnsSelectorActionData>>;
  onSubmitted: () => void;
  /** Antwort aus einem Absenden ohne JavaScript, falls vorhanden. */
  routeData: SenderDnsSelectorActionData | undefined;
  settings: SenderDnsSettings;
}): React.JSX.Element {
  const { applicationId, configId, locked, selector } = settings;
  const [submitted, setSubmitted] = useState(false);
  const pending = fetcher.state !== "idle";
  // Fetcher-Daten gelten erst nach einem Absenden in diesem Formular.
  const data = submitted ? fetcher.data : routeData;
  const result = pending || locked || data?.configId !== configId ? undefined : data.result;
  const error =
    result?.status === "invalid_selector" ? describeSelectorError(result.reason) : undefined;

  return (
    <fetcher.Form
      action={applicationHref(applicationId, "smtp")}
      className={stack}
      method="post"
      onSubmit={guardSubmit(pending, () => {
        setSubmitted(true);
        onSubmitted();
      })}
    >
      <input name="intent" type="hidden" value={UPDATE_SENDER_DNS_SELECTOR_INTENT} />
      <input name="configId" type="hidden" value={configId} />
      <SelectorField
        error={error}
        locked={locked}
        pending={pending}
        savedSelector={selector ?? ""}
      />
      <div className={row}>
        <SubmitButton
          disabled={locked}
          label={t`Save selector`}
          pending={pending}
          pendingLabel={t`Saving selector…`}
          variant="secondary"
        />
      </div>
    </fetcher.Form>
  );
}
