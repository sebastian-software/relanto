import { style } from "@vanilla-extract/css";

export const page = style({
  alignItems: "center",
  background: "#f5f7f8",
  display: "grid",
  minHeight: "100dvh",
  padding: "1.25rem",
  placeItems: "center",
});

export const card = style({
  background: "white",
  border: "1px solid #dde5e9",
  borderRadius: "0.5rem",
  maxWidth: "28rem",
  padding: "clamp(1.25rem, 5vw, 2rem)",
  width: "100%",
});

export const title = style({
  fontSize: "clamp(1.6rem, 5vw, 2rem)",
  fontWeight: 650,
  lineHeight: 1.15,
  margin: "1.75rem 0 0.6rem",
});

export const lead = style({
  color: "#536771",
  lineHeight: 1.5,
  margin: "0 0 1.5rem",
});

export const errorText = style({
  color: "#9f2434",
  fontSize: "0.875rem",
});

export const submit = style({
  background: "var(--relanto-color-base)",
  border: 0,
  borderRadius: "0.375rem",
  color: "white",
  cursor: "pointer",
  fontWeight: 650,
  padding: "0.75rem 1rem",
  selectors: { "&:disabled": { cursor: "not-allowed", opacity: 0.55 } },
  width: "100%",
});

export const footer = style({
  alignItems: "center",
  color: "#536771",
  display: "flex",
  flexWrap: "wrap",
  fontSize: "0.8125rem",
  gap: "0.65rem",
  marginTop: "1.75rem",
});
