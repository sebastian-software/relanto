import { globalStyle, style } from "@vanilla-extract/css";

const narrow = "screen and (max-width: 800px)";
const line = "1px solid #dde5e9";
const inlineFlex = "inline-flex";

export const frame = style({
  "@media": { [narrow]: { display: "block" } },
  background: "#f5f7f8",
  display: "grid",
  gridTemplateColumns: "13rem minmax(0, 1fr)",
  minHeight: "100dvh",
});

export const sidebar = style({
  "@media": {
    [narrow]: {
      display: "grid",
      gap: "0.5rem 1rem",
      gridTemplateColumns: "minmax(0, 1fr) auto",
      minHeight: "auto",
      padding: "0.75rem 1rem",
      position: "relative",
    },
  },
  alignSelf: "start",
  background: "#0b2a33",
  color: "#d0dfe3",
  display: "flex",
  flexDirection: "column",
  gap: "1.25rem",
  minHeight: "100dvh",
  padding: "1.25rem 1rem",
  position: "sticky",
  top: 0,
});

export const brand = style({
  alignItems: "center",
  display: inlineFlex,
  fontSize: "1.125rem",
  fontWeight: 700,
  gap: "0.55rem",
});

export const operatorLogo = style({
  background: "white",
  borderRadius: "0.25rem",
  maxWidth: "3.5rem",
  padding: "0.25rem",
});

export const brandMark = style({
  color: "var(--relanto-color-base)",
  flex: "0 0 1.875rem",
  width: "1.875rem",
});

globalStyle(`${sidebar} ${brandMark}`, { color: "#79dbc5" });

export const brandSubtitle = style({
  display: "block",
  fontSize: "0.6875rem",
  fontWeight: 500,
  lineHeight: 1.35,
});

export const navigation = style({
  "@media": {
    [narrow]: {
      display: "flex",
      flexWrap: "wrap",
      gap: "0.25rem",
      gridColumn: "1 / -1",
      gridRow: 2,
    },
  },
  display: "grid",
  gap: "0.25rem",
});

export const navLink = style({
  borderRadius: "0.375rem",
  fontSize: "0.875rem",
  padding: "0.55rem 0.6rem",
  selectors: {
    "&:hover": { background: "#183b44" },
    '&[aria-current="page"]': { background: "#234650" },
  },
});

export const account = style({
  "@media": {
    [narrow]: { alignSelf: "center", gridColumn: 2, gridRow: 1, marginTop: 0 },
    "screen and (max-width: 30rem)": { gridColumn: "1 / -1", gridRow: 3 },
  },
  fontSize: "0.8125rem",
  marginTop: "auto",
});

export const accountTitle = style({ fontSize: "inherit", margin: 0 });

globalStyle(`${account} > div`, { marginTop: "0.625rem" });
globalStyle(`${account} strong, ${account} span`, { display: "block", overflowWrap: "anywhere" });

export const accountActions = style({
  alignItems: "center",
  display: "flex",
  flexWrap: "wrap",
  gap: "0.5rem",
});

export const accountButton = style({
  background: "transparent",
  border: "1px solid currentColor",
  borderRadius: "0.375rem",
  color: "inherit",
  cursor: "pointer",
  fontSize: "0.75rem",
  padding: "0.25rem 0.4rem",
  selectors: {
    '&[aria-current="true"]': { fontWeight: 750 },
  },
});

export const content = style({
  display: "grid",
  gap: "1.25rem",
  marginInline: "auto",
  minWidth: 0,
  padding: "clamp(1rem, 3vw, 2rem)",
  width: "min(100%, 83rem)",
});

export const heading = style({
  alignItems: "center",
  display: "flex",
  flexWrap: "wrap",
  gap: "0.8rem",
  justifyContent: "space-between",
});

export const pageTitle = style({
  fontSize: "clamp(1.55rem, 2.8vw, 2rem)",
  lineHeight: 1.2,
  margin: 0,
});

export const stack = style({ display: "grid", gap: "0.75rem", minWidth: 0 });

export const card = style({
  background: "white",
  border: line,
  borderRadius: "0.5rem",
  minWidth: 0,
  padding: "clamp(0.75rem, 2vw, 1.125rem)",
});

export const row = style({
  alignItems: "center",
  display: "flex",
  flexWrap: "wrap",
  gap: "0.75rem",
});

export const jobsFilters = style([row, { alignItems: "start" }]);

globalStyle(`${jobsFilters} > label`, { flex: "1 1 12rem", minWidth: 0 });
globalStyle(`${jobsFilters} > button`, { alignSelf: "center" });

export const split = style([row, { justifyContent: "space-between" }]);

export const issue = style([
  split,
  {
    paddingBlock: "0.65rem",
    selectors: { "& + &": { borderTop: line } },
  },
]);

export const metrics = style({
  display: "grid",
  gap: "0.75rem",
  gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 12rem), 1fr))",
  margin: 0,
});

export const metricNote = style({ color: "#536771", fontSize: "0.875rem", margin: 0 });

export const metricValue = style({ fontSize: "1.65rem", fontWeight: 650, margin: 0 });

export const muted = style({ color: "#536771", fontSize: "0.875rem" });

export const textLink = style({
  color: "var(--relanto-color-base)",
  fontWeight: 650,
  selectors: { "&:hover": { textDecoration: "underline" } },
});

export const table = style({
  borderCollapse: "collapse",
  width: "100%",
});

globalStyle(`${table} :is(th, td)`, {
  borderBottom: line,
  padding: "0.65rem",
  textAlign: "start",
  verticalAlign: "middle",
});
globalStyle(`${table} th`, { color: "#536771", fontSize: "0.8rem" });
globalStyle(`${table} tbody tr:last-child td`, { borderBottom: 0 });

export const tableScroll = style({ overflowX: "auto" });

export const disclosure = style({
  background: "white",
  border: line,
  borderRadius: "0.5rem",
  minWidth: 0,
});

globalStyle(`${disclosure} > summary`, {
  cursor: "pointer",
  fontWeight: 650,
  padding: "0.9rem 1.125rem",
});
globalStyle(`${disclosure} > summary span`, {
  color: "#536771",
  fontSize: "0.875rem",
  fontWeight: 400,
  marginInlineStart: "0.75rem",
  overflowWrap: "anywhere",
});
globalStyle(`${disclosure}[open] > div`, { borderTop: line, padding: "0.9rem 1.125rem" });

export const readiness = style({
  alignItems: "center",
  display: inlineFlex,
  flexWrap: "wrap",
  gap: "0.5rem",
});

export const dots = style({ display: inlineFlex, gap: "0.25rem" });

export const dot = style({
  border: "1.5px solid #82949b",
  borderRadius: "50%",
  height: "0.55rem",
  selectors: { '&[data-done="true"]': { background: "#0b4f5f", borderColor: "#0b4f5f" } },
  width: "0.55rem",
});
