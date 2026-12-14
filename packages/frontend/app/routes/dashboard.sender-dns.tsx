/* cspell:ignore dmarc */
import type { SenderDnsSettings } from "@relanto/backend";
import type { useFetcher } from "react-router";

import { t } from "@palamedes/core/macro";
import { useId } from "react";

import type { Locale } from "../lib/i18n";

import { applicationFacts } from "./dashboard.applications.css";
import { subPanel, subTitle } from "./dashboard.css";
import { muted, row, stack } from "./dashboard.layout.css";
import { applicationHref } from "./dashboard.links";
import { senderDnsPanel } from "./dashboard.sender-dns.css";
import { describeDomainError } from "./dashboard.sender-dns.messages";
import { useSenderDnsResponses } from "./dashboard.sender-dns.responses";
import { CheckResults } from "./dashboard.sender-dns.results";
import { SelectorForm } from "./dashboard.sender-dns.selector-form";
import {
  CHECK_SENDER_DNS_INTENT,
  type SenderDnsCheckActionData,
} from "./dashboard.sender-dns.shared";
import { getCurrentCheck } from "./dashboard.sender-dns.status";
import { guardSubmit, SubmitButton } from "./dashboard.sender-dns.submit";

function SavedSettings({
  domainErrorId,
  settings,
}: {
  domainErrorId: string;
  settings: SenderDnsSettings;
}): React.JSX.Element {
  return (
    <div className={stack}>
      <p className={muted}>{t`Each check uses these saved values:`}</p>
      <dl className={applicationFacts}>
        <div>
          <dt>{t`Sender domain`}</dt>
          <dd>
            {settings.domain === null ? (
              <span id={domainErrorId}>{describeDomainError(settings.domainError)}</span>
            ) : (
              <code>{settings.domain}</code>
            )}
          </dd>
        </div>
        <div>
          <dt>{t`Saved DKIM selector`}</dt>
          <dd>
            {settings.selector === null ? t`Not configured` : <code>{settings.selector}</code>}
          </dd>
        </div>
      </dl>
    </div>
  );
}

function CheckForm({
  domainErrorId,
  fetcher,
  onSubmitted,
  settings,
}: {
  domainErrorId: string;
  fetcher: ReturnType<typeof useFetcher<SenderDnsCheckActionData>>;
  onSubmitted: () => void;
  settings: SenderDnsSettings;
}): React.JSX.Element {
  const pending = fetcher.state !== "idle";
  const unavailable = settings.domain === null;
  return (
    // Die SMTP-Sektion als Ziel lässt ein Absenden ohne JavaScript dort landen.
    <fetcher.Form
      action={applicationHref(settings.applicationId, "smtp")}
      className={row}
      method="post"
      onSubmit={guardSubmit(pending || unavailable, onSubmitted)}
    >
      <input name="intent" type="hidden" value={CHECK_SENDER_DNS_INTENT} />
      <input name="configId" type="hidden" value={settings.configId} />
      <SubmitButton
        describedBy={unavailable ? domainErrorId : undefined}
        label={t`Check DNS records`}
        pending={pending}
        pendingLabel={t`Checking DNS records…`}
        unavailable={unavailable}
        variant="primary"
      />
    </fetcher.Form>
  );
}

/**
 * DNS-Prüfung für die Domain der gespeicherten Absenderadresse.
 *
 * Der Aufrufer setzt die Anwendungs-ID als `key`. Antworten für ein zuvor
 * angezeigtes Versandprofil erreichen das Panel dadurch nicht mehr. Ohne
 * JavaScript kommt die Antwort als Action-Daten der Route und wird genauso
 * auf ihre Aktualität geprüft wie eine Fetcher-Antwort.
 */
export function SenderDnsPanel({
  locale,
  settings,
}: {
  locale: Locale;
  settings: null | SenderDnsSettings;
}): React.JSX.Element {
  const headingId = useId();
  const domainErrorId = useId();
  const {
    checkFetcher,
    checking,
    checkResult,
    markSubmitted,
    routeSelectorData,
    selectorFetcher,
    status,
  } = useSenderDnsResponses(settings);
  const currentCheck = getCurrentCheck(checkResult, settings);

  return (
    <section aria-labelledby={headingId} className={`${subPanel} ${senderDnsPanel}`}>
      <h2 className={subTitle} id={headingId}>
        {t`Sender domain DNS check`}
      </h2>
      <p className={muted}>
        {t`The check covers only the records published at the SPF, DMARC and DKIM names of the sender domain. A DMARC policy of the parent domain may still apply. The result does not show whether emails are delivered or whether your SMTP provider signs them. The queried names are sent to the DNS resolver configured for this installation.`}
      </p>
      {settings === null ? (
        <p>{t`Save an SMTP configuration first. The check uses its default from address.`}</p>
      ) : (
        <>
          <SelectorForm
            fetcher={selectorFetcher}
            key={`${settings.configId}|${settings.domain ?? ""}`}
            onSubmitted={() => {
              markSubmitted("selector");
            }}
            routeData={routeSelectorData}
            settings={settings}
          />
          <SavedSettings domainErrorId={domainErrorId} settings={settings} />
          <CheckForm
            domainErrorId={domainErrorId}
            fetcher={checkFetcher}
            onSubmitted={() => {
              markSubmitted("check");
            }}
            settings={settings}
          />
        </>
      )}
      <p aria-live="polite" role="status">
        {status}
      </p>
      {currentCheck ? <CheckResults busy={checking} check={currentCheck} locale={locale} /> : null}
    </section>
  );
}
