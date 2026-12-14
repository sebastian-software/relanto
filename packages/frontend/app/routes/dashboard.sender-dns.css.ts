import { globalStyle, style } from "@vanilla-extract/css";

import { themeVariables } from "../styles/theme.css";

const line = `1px solid ${themeVariables.color.line}`;

// Lange Domains und Selektoren brechen um, damit schmale Ansichten nicht überlaufen.
export const senderDnsPanel = style({ minWidth: 0, overflowWrap: "anywhere" });

globalStyle(`${senderDnsPanel} > *`, { minWidth: 0 });
globalStyle(`${senderDnsPanel} p`, { margin: 0 });

// Während einer Anfrage oder ohne nutzbare Domain bleibt der Button fokussierbar und wird nur per ARIA gesperrt.
export const pendingButton = style({
  selectors: {
    '&[aria-disabled="true"]': { cursor: "not-allowed", opacity: 0.5 },
  },
});

// Die Faktenlisten nutzen `applicationFacts`. Lange Werte dürfen ihre Spalte nicht sprengen.
globalStyle(`${senderDnsPanel} dl > div`, { minWidth: 0 });

export const recordList = style({
  display: "grid",
  gap: "0.75rem",
  listStyle: "none",
  margin: 0,
  padding: 0,
});

export const recordItem = style({
  border: line,
  borderInlineStart: "0.25rem solid #82949b",
  borderRadius: "0.375rem",
  display: "grid",
  gap: "0.35rem",
  minWidth: 0,
  padding: "0.75rem",
  selectors: {
    '&[data-tone="error"]': { borderInlineStartColor: "#9f2434" },
    '&[data-tone="success"]': { borderInlineStartColor: "#127a52" },
    '&[data-tone="warning"]': { borderInlineStartColor: "#b88736" },
  },
});

export const recordHeader = style({
  alignItems: "baseline",
  display: "flex",
  flexWrap: "wrap",
  gap: "0.25rem 0.75rem",
});

globalStyle(`${recordHeader} h3`, { fontSize: "1rem", margin: 0 });
