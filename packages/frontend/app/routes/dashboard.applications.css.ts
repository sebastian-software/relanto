import { globalStyle, style } from "@vanilla-extract/css";

import { muted, table } from "./dashboard.layout.css";

const accent = "var(--relanto-color-base)";

export const applicationFilters = style({
  alignItems: "end",
  display: "flex",
  flexWrap: "wrap",
  gap: "0.75rem",
  marginBlockEnd: "1.25rem",
});

globalStyle(`${applicationFilters} > label:first-child`, { flex: "1 1 13rem", maxWidth: "25rem" });

export const applicationCount = style([muted, { marginInlineStart: "auto", textAlign: "end" }]);

export const applicationTable = style([table, { fontVariantNumeric: "tabular-nums" }]);

export const countCell = style({
  selectors: { [`${applicationTable} &`]: { textAlign: "end" } },
});
globalStyle(`${applicationTable} th[scope="row"]`, {
  fontSize: "inherit",
  overflowWrap: "anywhere",
});
globalStyle(`${applicationTable} tbody tr:last-child th`, { borderBottom: 0 });
globalStyle(`${applicationTable} :is(th, td)`, {
  "@media": { "screen and (max-width: 39rem)": { paddingInline: "0.3rem" } },
});

export const applicationStatus = style({
  background: "#eaf0f2",
  borderRadius: "0.35rem",
  color: "#465a65",
  display: "inline-block",
  fontSize: "0.8125rem",
  padding: "0.25rem 0.5rem",
  selectors: {
    '&[data-readiness="incomplete"]': { background: "#fff1d8", color: "#704b0c" },
    '&[data-readiness="ready"]': { background: "#e5f2eb", color: "#1d5941" },
  },
});

export const sectionNavigation = style({
  borderBottom: "1px solid #dde5e9",
  display: "flex",
  flexWrap: "wrap",
  gap: "0 1.15rem",
});

globalStyle(`${sectionNavigation} a`, {
  borderBottom: "2px solid transparent",
  color: "#536771",
  marginBlockEnd: "-1px",
  padding: "0.65rem 0.1rem",
});

globalStyle(`${sectionNavigation} a[aria-current="page"]`, {
  borderBottomColor: accent,
  color: accent,
  fontWeight: 700,
});

export const applicationFacts = style({
  display: "grid",
  gap: "1rem",
  gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 11rem), 1fr))",
  margin: 0,
});

globalStyle(`${applicationFacts} dt`, { color: "#536771", fontSize: "0.875rem" });
globalStyle(`${applicationFacts} dd`, { fontWeight: 650, margin: 0, overflowWrap: "anywhere" });

export const creationForm = style({
  display: "grid",
  gap: "1.25rem",
  maxWidth: "37rem",
});

globalStyle(`${creationForm} p`, { margin: 0 });

export const modeChoices = style({
  border: 0,
  display: "grid",
  gap: "0.75rem",
  margin: 0,
  minWidth: 0,
  padding: 0,
});

globalStyle(`${modeChoices} legend`, { fontWeight: 650, marginBlockEnd: "0.75rem", padding: 0 });

export const modeOption = style({
  alignItems: "start",
  border: "1px solid #dde5e9",
  borderRadius: "0.5rem",
  cursor: "pointer",
  display: "flex",
  gap: "0.75rem",
  padding: "0.75rem",
  selectors: {
    "&:has(:checked)": {
      background: "#edf4f5",
      borderColor: accent,
    },
  },
});

globalStyle(`${modeOption} input`, { accentColor: accent, flexShrink: 0 });
globalStyle(`${modeOption} > span`, { display: "grid", gap: "0.2rem" });
