import { globalStyle, style } from "@vanilla-extract/css";

import { themeVariables } from "../styles/theme.css";

const compact = "(max-width: 64rem)";

export const compactOperationsTable = style({
  "@media": {
    [compact]: { display: "block", minWidth: "0 !important" },
  },
});

globalStyle(`${compactOperationsTable} thead`, {
  "@media": {
    [compact]: {
      clipPath: "inset(50%)",
      height: 1,
      overflow: "hidden",
      position: "absolute",
      whiteSpace: "nowrap",
      width: 1,
    },
  },
});

globalStyle(`${compactOperationsTable} tbody, ${compactOperationsTable} tr`, {
  "@media": {
    [compact]: { display: "block" },
  },
});

globalStyle(`${compactOperationsTable} tbody tr`, {
  "@media": {
    [compact]: {
      borderBottom: `1px solid ${themeVariables.color.line}`,
      paddingBlock: themeVariables.space[3],
    },
  },
});

globalStyle(`${compactOperationsTable} td`, {
  "@media": {
    [compact]: {
      borderBottom: "0 !important",
      display: "block",
      overflowWrap: "anywhere",
      padding: `${themeVariables.space[3]} 0`,
    },
  },
});

globalStyle(`${compactOperationsTable} td:empty`, {
  "@media": {
    [compact]: { display: "none" },
  },
});
