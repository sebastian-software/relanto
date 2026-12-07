import { t } from "@palamedes/core/macro";

import { control, field, fieldLabel, filterForm } from "./dashboard.api-failures.css";
import {
  getReasonLabel,
  type LoaderData,
  parseTimestamp,
  REASON_VALUES,
} from "./dashboard.api-failures.helpers";
import {
  type FailureDrafts,
  knownFailureFilters,
  type OperationsFilters,
} from "./dashboard.api-failures.state";
import { buttonVariants } from "./dashboard.css";
import { disclosure, muted, row } from "./dashboard.layout.css";
import { OperationsPicker } from "./dashboard.operations-filters";

function DateFilter({
  invalid,
  label,
  name,
  update,
  value,
}: {
  invalid: boolean;
  label: string;
  name: "from" | "to";
  update: (name: "from" | "to", value: string) => void;
  value: string;
}): React.JSX.Element {
  return (
    <label className={field}>
      <span className={fieldLabel}>{label}</span>
      <input
        aria-describedby={invalid ? `failure-${name}-invalid` : undefined}
        aria-invalid={invalid || undefined}
        className={control}
        name={name}
        onChange={(event) => {
          if (!event.currentTarget.validity.badInput) update(name, event.currentTarget.value);
        }}
        step={1}
        type="datetime-local"
        value={parseTimestamp(value)?.slice(0, 19) ?? ""}
      />
      {invalid ? (
        <span id={`failure-${name}-invalid`}>{t`Enter a valid date and time.`}</span>
      ) : null}
    </label>
  );
}

function StatusFilter({ drafts }: { drafts: FailureDrafts }): React.JSX.Element {
  let feedback: null | string = null;
  if (drafts.incompleteStatus) feedback = t`Enter all three digits. Showing the previous results.`;
  else if (drafts.invalidStatus) feedback = t`Enter an HTTP status between 100 and 599.`;

  return (
    <label className={field}>
      <span className={fieldLabel}>{t`HTTP status`}</span>
      <input
        aria-describedby="failure-status-feedback"
        aria-invalid={(drafts.invalidStatus && !drafts.incompleteStatus) || undefined}
        className={control}
        inputMode="numeric"
        name="httpStatus"
        onChange={(event) => {
          drafts.updateStatus(event.currentTarget.value);
        }}
        placeholder="401"
        type="text"
        value={drafts.httpStatus}
      />
      <span className={muted} id="failure-status-feedback">
        {feedback}
      </span>
    </label>
  );
}

function ReasonFilter({
  controls,
  invalid,
  value,
}: {
  controls: OperationsFilters;
  invalid: boolean;
  value: string;
}): React.JSX.Element {
  return (
    <label className={field}>
      <span className={fieldLabel}>{t`Reason category`}</span>
      <select
        aria-describedby={invalid ? "failure-reason-invalid" : undefined}
        aria-invalid={invalid || undefined}
        className={control}
        name="reasonCategory"
        onChange={(event) => {
          controls.apply({ reasonCategory: event.currentTarget.value });
        }}
        value={value}
      >
        <option value="">{t`All reasons`}</option>
        {invalid ? <option value={value}>{value}</option> : null}
        {REASON_VALUES.map((entry) => (
          <option key={entry} value={entry}>
            {getReasonLabel(entry)}
          </option>
        ))}
      </select>
      {invalid ? <span id="failure-reason-invalid">{t`Choose a valid reason.`}</span> : null}
    </label>
  );
}

type FailureFilterProps = {
  controls: OperationsFilters;
  drafts: FailureDrafts;
  profiles: LoaderData["profiles"];
};

function MoreFilters({ controls, drafts, profiles }: FailureFilterProps): React.JSX.Element {
  const { apply, filters } = controls;
  const reason = filters.get("reasonCategory") ?? "";
  const selectedReason = REASON_VALUES.find((entry) => entry === reason);
  const profile = filters.get("applicationId") ?? "";
  const summary = [
    selectedReason === undefined ? reason : getReasonLabel(selectedReason),
    profiles.find(({ id }) => id === profile)?.label ?? profile,
    drafts.dates.from,
    drafts.dates.to,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <details className={disclosure}>
      <summary>{summary || t`More filters`}</summary>
      <div className={filterForm}>
        <ReasonFilter
          controls={controls}
          invalid={reason !== "" && selectedReason === undefined}
          value={reason}
        />
        <OperationsPicker
          label={t`Sending profile`}
          name="applicationId"
          onChange={(value) => {
            apply({ applicationId: value });
          }}
          options={profiles}
          selectedId={profile}
        />
        <DateFilter
          invalid={drafts.invalidFrom}
          label={t`From (UTC)`}
          name="from"
          update={drafts.updateDate}
          value={drafts.dates.from}
        />
        <DateFilter
          invalid={drafts.invalidTo}
          label={t`To (UTC)`}
          name="to"
          update={drafts.updateDate}
          value={drafts.dates.to}
        />
        {drafts.invalidRange ? (
          <p role="status">{t`The end time must be on or after the start time.`}</p>
        ) : null}
      </div>
    </details>
  );
}

export function FailureFilters(props: FailureFilterProps): React.JSX.Element {
  const { controls, drafts } = props;
  const canReset =
    knownFailureFilters.some((name) => controls.filters.has(name)) ||
    drafts.httpStatus !== "" ||
    drafts.hasInvalidDraft;
  return (
    <div className={row}>
      <StatusFilter drafts={drafts} />
      <MoreFilters {...props} />
      {canReset ? (
        <button
          className={buttonVariants.secondary}
          onClick={() => {
            drafts.reset();
          }}
          type="button"
        >
          {t`Reset filters`}
        </button>
      ) : null}
    </div>
  );
}
