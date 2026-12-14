export type TxtSelectionError = "multiple_records" | "record_too_long";

export type TxtSelection =
  | { reason: TxtSelectionError; status: "invalid" }
  | { record: string; status: "found" }
  | { status: "missing" };

export type TxtTag = { name: string; value: string };

// TXT content is controlled by the domain owner. Real records stay far below this limit.
const maxRecordLength = 8192;
const whitespace = "\t\n\r ";

// Selects the only candidate among the distinct TXT records of one name.
export function selectTxtRecord(
  records: readonly string[],
  isCandidate: (record: string) => boolean,
): TxtSelection {
  const candidates = records.filter((value) => isCandidate(value.slice(0, maxRecordLength)));
  if (candidates.length === 0) {
    return { status: "missing" };
  }
  if (candidates.length > 1) {
    return { reason: "multiple_records", status: "invalid" };
  }
  const [record] = candidates;
  return record.length > maxRecordLength
    ? { reason: "record_too_long", status: "invalid" }
    : { record, status: "found" };
}

// Splits a `tag=value; tag=value` list. Segments without `=` yield null.
// The empty segment after a final semicolon is not part of the list.
export function parseTagList(record: string): Array<null | TxtTag> {
  const segments = record.split(";").map((segment) => trimWhitespace(segment));
  if (segments.length > 1 && segments.at(-1) === "") {
    segments.pop();
  }
  return segments.map((segment) => {
    const separator = segment.indexOf("=");
    return separator === -1
      ? null
      : {
          name: trimWhitespace(segment.slice(0, separator)),
          value: trimWhitespace(segment.slice(separator + 1)),
        };
  });
}

export function isPrintableAscii(value: string): boolean {
  for (const character of value) {
    if (character < " " || character > "~") {
      return false;
    }
  }
  return true;
}

function trimWhitespace(value: string): string {
  // An end-anchored regex would scan again from every inner whitespace run.
  let start = 0;
  let end = value.length;
  while (start < end && whitespace.includes(value.charAt(start))) {
    start += 1;
  }
  while (end > start && whitespace.includes(value.charAt(end - 1))) {
    end -= 1;
  }
  return value.slice(start, end);
}
