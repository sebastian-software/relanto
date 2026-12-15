import { t } from "@palamedes/core/macro";
import { useId, useState } from "react";
import { useLocation, useNavigation, useRevalidator, useSearchParams } from "react-router";

import { field } from "../styles/primitives.css";
import { control } from "./dashboard.api-failures.css";
import { muted } from "./dashboard.layout.css";

export function useOperationsFilters() {
  const { pathname } = useLocation();
  const navigation = useNavigation();
  const refresh = useRevalidator();
  const [search, setSearch] = useSearchParams();
  const navigating = navigation.location?.pathname === pathname;
  const filters = navigating ? new URLSearchParams(navigation.location?.search) : search;

  function apply(changes: Record<string, string>, resetPage = true): boolean {
    const next = new URLSearchParams(filters);
    for (const [name, value] of Object.entries(changes)) {
      if (value === "") next.delete(name);
      else next.set(name, value);
    }
    if (resetPage) next.delete("before");
    if (next.toString() === filters.toString()) return false;
    setSearch(next, { preventScrollReset: true });
    return true;
  }

  return {
    apply,
    busy: navigating || refresh.state !== "idle",
    filters,
    refresh: refresh.revalidate,
    refreshing: refresh.state !== "idle",
  };
}

export function OperationsPicker({
  inputClassName = control,
  label,
  name,
  onChange,
  options,
  selectedId,
}: {
  inputClassName?: string;
  label: string;
  name: string;
  onChange: (value: string) => void;
  options: { id: string; label: string }[];
  selectedId: string;
}): React.JSX.Element {
  const listId = useId();
  const [draft, setDraft] = useState<{ selectedId: string; value: string }>();
  const selected = options.find((option) => option.id === selectedId);
  const optionText = (option: { id: string; label: string }) => `${option.label} · ${option.id}`;
  const selectedLabel = selected === undefined ? selectedId : optionText(selected);
  const display = draft?.selectedId === selectedId ? draft.value : selectedLabel;

  return (
    <label className={field}>
      {label}
      <input
        aria-describedby={`${listId}-hint`}
        className={inputClassName}
        list={listId}
        name={name}
        onBlur={() => {
          setDraft(undefined);
        }}
        onChange={(event) => {
          const value = event.currentTarget.value;
          const matches = options.filter((entry) =>
            [entry.id, optionText(entry), entry.label].some(
              (candidate) => candidate.toLocaleLowerCase() === value.trim().toLocaleLowerCase(),
            ),
          );
          if (value === "") {
            setDraft(undefined);
            onChange("");
          } else if (matches.length === 1) {
            setDraft(undefined);
            onChange(matches[0].id);
          } else {
            setDraft({ selectedId, value });
          }
        }}
        placeholder={t`Search by name or ID`}
        type="search"
        value={display}
      />
      <datalist id={listId}>
        {options.map((option) => (
          <option key={option.id} value={optionText(option)} />
        ))}
      </datalist>
      <span className={muted} id={`${listId}-hint`}>
        {t`Choose a match to apply the filter.`}
      </span>
    </label>
  );
}

export function operationsProfileLabel(
  profile: { applicationAdminId: string; label: string },
  groups: { id: string; label: string }[],
): string {
  const group = groups.find(({ id }) => id === profile.applicationAdminId);
  return group === undefined || group.label === profile.label
    ? profile.label
    : `${group.label} / ${profile.label}`;
}
