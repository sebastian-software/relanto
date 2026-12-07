import { useEffect, useState } from "react";

import { parseHttpStatus, parseTimestamp } from "./dashboard.api-failures.helpers";
import { type useOperationsFilters } from "./dashboard.operations-filters";

export type OperationsFilters = ReturnType<typeof useOperationsFilters>;

export const knownFailureFilters = ["applicationId", "from", "httpStatus", "reasonCategory", "to"];

function isPartialStatus(value: string): boolean {
  if (value.length === 0 || value.length > 2) return false;
  for (const digit of value) {
    if (digit < "0" || digit > "9") return false;
  }
  return true;
}

function useStatusDraft({ apply, filters }: OperationsFilters) {
  const committed = filters.get("httpStatus") ?? "";
  const [draft, setDraft] = useState<{ anchor: string; value: string }>();
  const httpStatus = draft?.anchor === committed ? draft.value : committed;
  const incompleteStatus = isPartialStatus(httpStatus) && draft?.anchor === committed;
  const invalidStatus = httpStatus !== "" && parseHttpStatus(httpStatus) === undefined;
  const pendingStatus = !invalidStatus && httpStatus !== committed;

  useEffect(() => {
    if (!pendingStatus) return;
    const timeout = window.setTimeout(() => {
      apply({ httpStatus });
      setDraft(undefined);
    }, 300);
    return () => {
      window.clearTimeout(timeout);
    };
  }, [apply, httpStatus, pendingStatus]);

  function updateStatus(value: string): void {
    setDraft(value === "" ? undefined : { anchor: committed, value });
    if (value === "") apply({ httpStatus: "" });
  }

  return {
    applyStatus(this: void) {
      setDraft(undefined);
      return apply({ httpStatus }, false);
    },
    clearStatus(this: void) {
      setDraft(undefined);
    },
    httpStatus,
    incompleteStatus,
    invalidStatus,
    pendingStatus,
    updateStatus,
  };
}

function dateRange(dates: { from: string; to: string }) {
  const from = parseTimestamp(dates.from);
  const to = parseTimestamp(dates.to);
  return {
    from,
    invalidFrom: dates.from !== "" && from === undefined,
    invalidRange: from !== undefined && to !== undefined && from > to,
    invalidTo: dates.to !== "" && to === undefined,
    to,
  };
}

function useDateDraft({ apply, filters }: OperationsFilters) {
  const from = filters.get("from") ?? "";
  const to = filters.get("to") ?? "";
  const [draft, setDraft] = useState<{ anchor: string; from: string; to: string }>();
  const anchor = `${from}|${to}`;
  const dates = draft?.anchor === anchor ? draft : { from, to };
  const { invalidFrom, invalidRange, invalidTo } = dateRange(dates);

  function updateDate(name: "from" | "to", value: string): void {
    const next = { ...dates, [name]: value === "" ? "" : `${value}Z` };
    const parsed = dateRange(next);
    if (parsed.invalidRange || parsed.invalidFrom || parsed.invalidTo) {
      setDraft({ ...next, anchor });
      return;
    }
    apply({ from: parsed.from ?? "", to: parsed.to ?? "" });
    setDraft(undefined);
  }

  return {
    clearDates(this: void) {
      setDraft(undefined);
    },
    dates,
    invalidFrom,
    invalidRange,
    invalidTo,
    updateDate,
  };
}

export function useFailureDrafts(controls: OperationsFilters) {
  const { clearStatus, ...status } = useStatusDraft(controls);
  const { clearDates, ...dates } = useDateDraft(controls);
  return {
    ...dates,
    ...status,
    hasInvalidDraft:
      status.invalidStatus || dates.invalidFrom || dates.invalidTo || dates.invalidRange,
    reset() {
      clearStatus();
      clearDates();
      controls.apply(Object.fromEntries(knownFailureFilters.map((name) => [name, ""])));
    },
  };
}

export type FailureDrafts = ReturnType<typeof useFailureDrafts>;
