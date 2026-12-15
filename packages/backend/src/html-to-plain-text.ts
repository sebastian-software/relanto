/* cspell:ignore onclosetag onopentag ontext preheader */
/* eslint-disable regexp/require-unicode-sets-regexp -- The frontend compiles this source for a target without the `v` flag. */
import { compile, type DomNode, type FormatCallback } from "html-to-text";
// The depth pre-check is only sound if it parses exactly like html-to-text, so this direct
// dependency must resolve to the same htmlparser2 version that html-to-text uses. A test
// asserts that both resolve to the same module; keep the two versions in step when updating.
import { Parser } from "htmlparser2";
import { z } from "zod";

import { logHtmlConversionFailed } from "./structured-log.js";
import { mailTextSchema, sendMailPayloadLimits } from "./types.js";

const MAX_HTML_DEPTH = 256;
const SUPPLY_TEXT_HINT = "supply text explicitly";
const SKIPPED_TAGS = new Set([
  "head",
  "iframe",
  "noembed",
  "noframes",
  "script",
  "style",
  "template",
  "title",
]);
// Block elements that the library would otherwise render inline.
const EXTRA_BLOCK_TAGS = [
  "address",
  "caption",
  "center",
  "dd",
  "details",
  "dl",
  "dt",
  "fieldset",
  "figcaption",
  "figure",
  "legend",
  "li",
  "summary",
  "tr",
];
const HEADING_TAGS = ["h1", "h2", "h3", "h4", "h5", "h6"];
// Preheader padding consists of invisible characters that `trim` keeps.
const READABLE_CHARACTER = /[^\p{White_Space}\p{Default_Ignorable_Code_Point}\p{Cc}]/u;
const BLANK_LINES = /\n\s*\n/gu;
const MAX_ROMAN_NUMBER = 3999;
// Private-use characters keep the marker for skipped content apart from ordinary text.
// They are built from code points because the formatter would turn escapes into
// invisible literal characters.
const FIRST_PRIVATE_USE_CODE_POINT = 0xe0_00;
const PRIVATE_USE_CHARACTER = String.fromCodePoint(FIRST_PRIVATE_USE_CODE_POINT);
const TRUNCATION_SENTINEL = `${PRIVATE_USE_CHARACTER}relanto-html-to-text-truncated${PRIVATE_USE_CHARACTER}`;

type Attributes = Record<string, string | undefined>;

function createTextError(reason: string): z.ZodError {
  return new z.ZodError([
    {
      code: "custom",
      input: undefined,
      message: `text could not be generated from html: ${reason}; ${SUPPLY_TEXT_HINT}`,
      path: ["text"],
    },
  ]);
}

function assertTextLength(text: string): string {
  if (text.length > sendMailPayloadLimits.maxTextLength) {
    throw createTextError(`the result exceeds ${sendMailPayloadLimits.maxTextLength} characters`);
  }

  return text;
}

function assertNestedTextLength(text: string): string {
  if (text.length > sendMailPayloadLimits.maxTextLength) {
    throw createTextError(
      `a nested list or quote exceeds ${sendMailPayloadLimits.maxTextLength} characters`,
    );
  }

  return text;
}

// The parameter type narrows the attributes, which the library types as `any`.
function getAttributes(element: { attribs?: Attributes }): Attributes {
  return element.attribs ?? {};
}

function isSkipped(name: string, attributes: Attributes): boolean {
  return SKIPPED_TAGS.has(name) || Object.hasOwn(attributes, "hidden");
}

function getLinkTarget(attributes: Attributes): string {
  const href = attributes.href?.trim() ?? "";

  return href.startsWith("#") ? "" : href;
}

function hasReadableAttribute(name: string, attributes: Attributes): boolean {
  if (name === "img") {
    return READABLE_CHARACTER.test(attributes.alt ?? "");
  }

  return name === "a" && READABLE_CHARACTER.test(getLinkTarget(attributes));
}

// Rejects HTML that nests too deeply or has no readable content. The converter applies
// its own depth limit only after parsing, but the parser's cost grows with the number of
// open elements. Streaming through the same parser stops at the limit. Readability is
// decided here because converted output can consist solely of decoration such as list
// markers and rules.
function assertConvertibleHtml(html: string): void {
  const state = { depth: 0, isReadable: false, skippedFromDepth: 0 };

  const parser = new Parser({
    onclosetag() {
      if (state.depth === state.skippedFromDepth) {
        state.skippedFromDepth = 0;
      }
      state.depth -= 1;
    },
    onopentag(name, attributes) {
      state.depth += 1;
      if (state.depth > MAX_HTML_DEPTH) {
        throw createTextError(`html nests deeper than ${MAX_HTML_DEPTH} elements`);
      }
      if (state.skippedFromDepth > 0) {
        return;
      }
      if (isSkipped(name, attributes)) {
        state.skippedFromDepth = state.depth;
        return;
      }
      state.isReadable ||= hasReadableAttribute(name, attributes);
    },
    ontext(data) {
      state.isReadable ||= state.skippedFromDepth === 0 && READABLE_CHARACTER.test(data);
    },
  });

  parser.end(html);

  if (!state.isReadable) {
    throw createTextError("html has no readable content");
  }
}

// Malformed HTML can nest links. Caching keeps their labels from being collected per level.
const linkLabels = new WeakMap<DomNode, string>();

function collectElementLabel(element: DomNode): string {
  const attributes: Attributes = getAttributes(element);
  if (isSkipped(element.name ?? "", attributes)) {
    return "";
  }

  return element.name === "img"
    ? (attributes.alt ?? "")
    : element.children.map((child) => collectLabel(child)).join("");
}

function collectLabel(node: DomNode): string {
  if (node.type !== "tag") {
    return node.type === "text" ? (node.data ?? "") : "";
  }

  const label = linkLabels.get(node) ?? collectElementLabel(node);
  if (node.name === "a") {
    linkLabels.set(node, label);
  }

  return label;
}

const formatLink: FormatCallback = (element, walk, builder) => {
  const target = getLinkTarget(getAttributes(element));
  const label = collectLabel(element).trim();

  walk(element.children, builder);

  if (target && target !== label) {
    // Spaces keep the targets of adjacent image links apart.
    builder.addInline(READABLE_CHARACTER.test(label) ? ` [${target}]` : ` ${target} `, {
      noWordTransform: true,
    });
  }
};

const formatImageAlt: FormatCallback = (element, _walk, builder) => {
  const attributes: Attributes = getAttributes(element);
  builder.addInline(attributes.alt?.trim() ?? "", { noWordTransform: true });
};

const formatCell: FormatCallback = (element, walk, builder) => {
  builder.addInline(" ");
  walk(element.children, builder);
  builder.addInline(" ");
};

// Quotes and lists prefix every line of their content, so nesting them multiplies
// the text. Checking each level stops that growth early.
function boundGrowth(formatterName: string): FormatCallback {
  return (element, walk, ...context) => {
    const [builder] = context;
    builder.openBlock({ leadingLineBreaks: 1 });
    builder.options.formatters[formatterName](element, walk, ...context);
    builder.closeBlock({ blockTransform: assertNestedTextLength, trailingLineBreaks: 1 });
  };
}

const formatBoundedOrderedList = boundGrowth("orderedList");

// The library fails on numbers without a letter or Roman form.
const formatOrderedList: FormatCallback = (element, ...context) => {
  const attributes: Attributes = getAttributes(element);
  const start = Number.parseInt(attributes.start ?? "1", 10);
  const first = Number.isSafeInteger(start) ? start : 1;
  const hasSpecialForm = first >= 1 && first + element.children.length <= MAX_ROMAN_NUMBER;

  const attribs = {
    ...attributes,
    start: String(first),
    type: hasSpecialForm ? (attributes.type ?? "1") : "1",
  };
  formatBoundedOrderedList({ ...element, attribs }, ...context);
};

const convertHtml = compile({
  // Keep content outside `<body>`.
  baseElements: { selectors: [] },
  formatters: {
    boundedBlockquote: boundGrowth("blockquote"),
    boundedOrderedList: formatOrderedList,
    boundedUnorderedList: boundGrowth("unorderedList"),
    cell: formatCell,
    imageAlt: formatImageAlt,
    link: formatLink,
  },
  // Derived text must never be silently incomplete. The limits are pinned here instead of
  // relying on library defaults: the input limit matches the HTML limit that was already
  // checked, so the library never truncates, and the node limits stay unset. Should content
  // still be skipped, the unique ellipsis marks it and the result is rejected.
  limits: {
    ellipsis: TRUNCATION_SENTINEL,
    maxBaseElements: undefined,
    maxChildNodes: undefined,
    maxDepth: undefined,
    maxInputLength: sendMailPayloadLimits.maxHtmlLength,
  },
  selectors: [
    ...EXTRA_BLOCK_TAGS.map((selector) => ({
      format: "block",
      options: { leadingLineBreaks: 1, trailingLineBreaks: 1 },
      selector,
    })),
    ...HEADING_TAGS.map((selector) => ({ options: { uppercase: false }, selector })),
    { format: "link", selector: "a" },
    { format: "boundedBlockquote", selector: "blockquote" },
    { format: "imageAlt", selector: "img" },
    { format: "boundedOrderedList", selector: "ol" },
    { format: "cell", selector: "td" },
    { format: "cell", selector: "th" },
    { format: "boundedUnorderedList", options: { itemPrefix: "* " }, selector: "ul" },
    ...Array.from(SKIPPED_TAGS, (selector) => ({ format: "skip", selector })),
    { format: "skip", selector: "[hidden]" },
  ],
  wordwrap: false,
});

/**
 * Derives the plain-text alternative of an HTML mail body without fetching resources.
 *
 * @param html - The validated HTML body.
 * @returns Nonempty, trimmed text within the limits for a supplied `text`.
 * @throws {z.ZodError} With an issue at path `text` when no valid text can be derived.
 */
export function htmlToPlainText(html: string): string {
  try {
    if (html.length > sendMailPayloadLimits.maxHtmlLength) {
      throw createTextError(`html exceeds ${sendMailPayloadLimits.maxHtmlLength} characters`);
    }
    assertConvertibleHtml(html);

    const text = convertHtml(html).replaceAll(BLANK_LINES, "\n\n").trim();
    if (text.includes(TRUNCATION_SENTINEL)) {
      throw createTextError("the converter skipped content");
    }

    return mailTextSchema.parse(assertTextLength(text));
  } catch (error) {
    if (error instanceof z.ZodError) {
      throw error;
    }

    // Includes stack exhaustion. The caller can always recover by supplying `text`, so the
    // request still fails with a 400; the log keeps unexpected converter failures visible.
    logHtmlConversionFailed(error, html.length);
    throw createTextError("html could not be processed");
  }
}
