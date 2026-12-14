/* cspell:ignore dmarc domainkey */
import { t } from "@palamedes/core/macro";

import type { Locale } from "../lib/i18n";
import type { CompletedCheck } from "./dashboard.sender-dns.status";

import { applicationFacts } from "./dashboard.applications.css";
import { muted, stack } from "./dashboard.layout.css";
import { recordHeader, recordItem, recordList } from "./dashboard.sender-dns.css";
import {
  describeDkim,
  describeDmarc,
  describeSpf,
  formatCheckTime,
  type RecordMessage,
} from "./dashboard.sender-dns.messages";

function RecordResult({
  label,
  message,
  queryName,
}: {
  label: string;
  message: RecordMessage;
  queryName: null | string;
}): React.JSX.Element {
  return (
    <li className={recordItem} data-tone={message.tone}>
      <div className={recordHeader}>
        <h3>{label}</h3>
        <strong>{message.status}</strong>
      </div>
      {queryName === null ? null : <code>{queryName}</code>}
      <p className={muted}>{message.detail}</p>
      {message.note === undefined ? null : <p>{message.note}</p>}
    </li>
  );
}

export function CheckResults({
  busy,
  check,
  locale,
}: {
  busy: boolean;
  check: CompletedCheck;
  locale: Locale;
}): React.JSX.Element {
  const { completedAt, domain, records, selector } = check;
  return (
    <div aria-busy={busy} className={stack}>
      <dl className={applicationFacts}>
        <div>
          <dt>{t`Checked domain`}</dt>
          <dd>
            <code>{domain}</code>
          </dd>
        </div>
        <div>
          <dt>{t`Check completed`}</dt>
          <dd>
            <time dateTime={completedAt}>{formatCheckTime(completedAt, locale)}</time>
          </dd>
        </div>
      </dl>
      <ul aria-label={t`DNS check results`} className={recordList}>
        <RecordResult label="SPF" message={describeSpf(records.spf)} queryName={domain} />
        <RecordResult
          label="DMARC"
          message={describeDmarc(records.dmarc)}
          queryName={`_dmarc.${domain}`}
        />
        <RecordResult
          label="DKIM"
          message={describeDkim(records.dkim)}
          queryName={selector === null ? null : `${selector}._domainkey.${domain}`}
        />
      </ul>
    </div>
  );
}
