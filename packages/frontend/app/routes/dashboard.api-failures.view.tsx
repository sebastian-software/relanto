/* eslint-disable @typescript-eslint/strict-boolean-expressions -- Display layer tolerates optional string fields. */
import type { ApiRequestFailure } from "@relanto/backend";

import { t } from "@palamedes/core/macro";
import { Link } from "react-router";

import type { Locale } from "../lib/i18n";

import {
  emptyState,
  failuresTable,
  meta,
  reasonBadge,
  reasonMessage,
  statusPill,
  tableCell,
  tableHead,
  tableHeaderCell,
  tableRow,
  tableWrap,
} from "./dashboard.api-failures.css";
import {
  formatDetails,
  formatTimestamp,
  getReasonLabel,
  type LoaderData,
} from "./dashboard.api-failures.helpers";
import { applicationHref } from "./dashboard.links";
import { compactOperationsTable } from "./dashboard.operations-table.css";

function FailureClientCell({
  failure,
  profiles,
}: {
  failure: ApiRequestFailure;
  profiles: LoaderData["profiles"];
}): React.JSX.Element {
  const profile = profiles.find(({ id }) => id === failure.applicationId);
  const profileId = failure.applicationId;
  const target = profileId ? (
    <Link className={meta} to={profile?.href ?? applicationHref(profileId)}>
      {profile?.label ?? profileId}
    </Link>
  ) : null;

  if (failure.clientId || target) {
    return (
      <>
        {target}
        {failure.clientId ? <div className={meta}>{failure.clientId}</div> : null}
      </>
    );
  }
  return <div className={meta}>{t`Anonymous`}</div>;
}

function FailureRow({
  failure,
  locale,
  profiles,
}: {
  failure: ApiRequestFailure;
  locale: Locale;
  profiles: LoaderData["profiles"];
}): React.JSX.Element {
  const details = formatDetails(failure);

  return (
    <tr className={tableRow} role="row">
      <td className={tableCell} role="cell">
        <time dateTime={failure.createdAt}>{formatTimestamp(failure.createdAt, locale)}</time>
      </td>
      <td className={tableCell} role="cell">
        {failure.requestMethod}
      </td>
      <td className={tableCell} role="cell">
        {failure.requestPath}
      </td>
      <td className={tableCell} role="cell">
        <span className={statusPill}>{failure.httpStatus}</span>
      </td>
      <td className={tableCell} role="cell">
        <span className={reasonBadge}>{getReasonLabel(failure.reasonCategory)}</span>
      </td>
      <td className={tableCell} role="cell">
        <div className={reasonMessage}>{failure.reasonMessage}</div>
        {details ? <div className={meta}>{details}</div> : null}
      </td>
      <td className={tableCell} role="cell">
        <FailureClientCell failure={failure} profiles={profiles} />
      </td>
    </tr>
  );
}

export function FailureTable({
  failures,
  locale,
  profiles = [],
}: {
  failures: ApiRequestFailure[];
  locale: Locale;
  profiles?: LoaderData["profiles"];
}): React.JSX.Element {
  if (failures.length === 0) {
    return <div className={emptyState}>{t`No API failures match the selected filters.`}</div>;
  }

  return (
    <div className={tableWrap}>
      <table className={`${failuresTable} ${compactOperationsTable}`} role="table">
        <thead className={tableHead} role="rowgroup">
          <tr role="row">
            <th className={tableHeaderCell} role="columnheader" scope="col">{t`Time`}</th>
            <th className={tableHeaderCell} role="columnheader" scope="col">{t`Method`}</th>
            <th className={tableHeaderCell} role="columnheader" scope="col">{t`Path`}</th>
            <th className={tableHeaderCell} role="columnheader" scope="col">{t`Status`}</th>
            <th className={tableHeaderCell} role="columnheader" scope="col">{t`Reason`}</th>
            <th className={tableHeaderCell} role="columnheader" scope="col">{t`Message`}</th>
            <th className={tableHeaderCell} role="columnheader" scope="col">{t`Client`}</th>
          </tr>
        </thead>
        <tbody role="rowgroup">
          {failures.map((failure) => (
            <FailureRow failure={failure} key={failure.id} locale={locale} profiles={profiles} />
          ))}
        </tbody>
      </table>
    </div>
  );
}
