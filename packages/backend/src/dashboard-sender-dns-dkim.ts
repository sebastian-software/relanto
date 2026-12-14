/* eslint-disable regexp/require-unicode-sets-regexp -- The frontend type-checks this source against ES2022, which rejects the `v` flag; these are ASCII record checks. */
import { createPublicKey, type KeyObject } from "node:crypto";

import {
  parseTagList,
  selectTxtRecord,
  type TxtSelectionError,
  type TxtTag,
} from "./dashboard-sender-dns-txt.js";

export type DkimInvalidReason =
  | "duplicate_tag"
  | "hash_not_allowed"
  | "key_invalid"
  | "key_missing"
  | "key_revoked"
  | "key_too_short"
  | "key_type_unsupported"
  | "malformed_record"
  | "service_not_allowed"
  | TxtSelectionError;

export type DkimRecordResult =
  | { reason: DkimInvalidReason; status: "invalid" }
  | { status: "missing" }
  | { status: "valid" };

const minRsaBits = 1024;
const ed25519KeyBytes = 32;
const base64GroupLength = 4;

const tagName = /^[a-z]\w*$/iu;
const foldingWhitespace = /[\t\n\r ]+/gu;
const base64 = /^[\d+A-Za-z/]+={0,2}$/u;

function isCandidate(record: string): boolean {
  const tags = parseTagList(record);
  const [first] = tags;
  if (first?.name === "v" && first.value === "DKIM1") {
    return true;
  }
  return !tags.some((tag) => tag?.name === "v") && tags.some((tag) => tag?.name === "p");
}

function decodeBase64(value: string): Buffer | null {
  const compact = value.replaceAll(foldingWhitespace, "");
  return compact.length % base64GroupLength === 0 && base64.test(compact)
    ? Buffer.from(compact, "base64")
    : null;
}

// RFC 6376 names RSAPublicKey, while published keys commonly use SubjectPublicKeyInfo.
function parseRsaKey(der: Buffer): KeyObject | null {
  for (const type of ["spki", "pkcs1"] as const) {
    try {
      return createPublicKey({ format: "der", key: der, type });
    } catch {
      // Try the other encoding.
    }
  }
  return null;
}

function validateRsaKey(decoded: Buffer): DkimInvalidReason | null {
  const key = parseRsaKey(decoded);
  if (key?.asymmetricKeyType !== "rsa") {
    return "key_invalid";
  }
  return (key.asymmetricKeyDetails?.modulusLength ?? 0) < minRsaBits ? "key_too_short" : null;
}

function validateKey(keyType: string, encodedKey: string): DkimInvalidReason | null {
  if (keyType !== "ed25519" && keyType !== "rsa") {
    return "key_type_unsupported";
  }
  const decoded = decodeBase64(encodedKey);
  if (decoded === null) {
    return "key_invalid";
  }
  if (keyType === "rsa") {
    return validateRsaKey(decoded);
  }
  return decoded.length === ed25519KeyBytes ? null : "key_invalid";
}

function listIncludes(value: string | undefined, accepted: readonly string[]): boolean {
  return value === undefined || value.split(":").some((entry) => accepted.includes(entry.trim()));
}

function validateTags(tags: ReadonlyMap<string, string>): DkimInvalidReason | null {
  const encodedKey = tags.get("p");
  if (encodedKey === undefined) {
    return "key_missing";
  }
  if (encodedKey === "") {
    return "key_revoked";
  }
  // RFC 8301 rules out SHA-1, so a hash list must leave SHA-256 available.
  if (!listIncludes(tags.get("h"), ["sha256"])) {
    return "hash_not_allowed";
  }
  if (!listIncludes(tags.get("s"), ["*", "email"])) {
    return "service_not_allowed";
  }
  return validateKey(tags.get("k") ?? "rsa", encodedKey);
}

function validateRecord(record: string): DkimInvalidReason | null {
  const entries = parseTagList(record);
  if (!entries.every((tag): tag is TxtTag => tag !== null && tagName.test(tag.name))) {
    return "malformed_record";
  }
  const tags = new Map(entries.map(({ name, value }) => [name, value]));
  if (tags.size !== entries.length) {
    return "duplicate_tag";
  }

  return validateTags(tags);
}

// Checks a published DKIM key record. It does not verify any message signature.
export function classifyDkimRecords(records: readonly string[]): DkimRecordResult {
  const selection = selectTxtRecord(records, isCandidate);
  if (selection.status !== "found") {
    return selection;
  }
  const reason = validateRecord(selection.record);
  return reason === null ? { status: "valid" } : { reason, status: "invalid" };
}
