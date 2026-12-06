// @vitest-environment node
/* eslint-disable security/detect-non-literal-fs-filename -- The catalog and source paths are fixed project paths. */
import { extractCatalogMessagesFromFiles, parsePo, type ParsedPoItem } from "@palamedes/core-node";
import { readdirSync, readFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const projectRoot = process.cwd();
const sourceDirectory = resolve(projectRoot, "app");
const localesDirectory = resolve(sourceDirectory, "locales");
const sourceExtensions = new Set([".ts", ".tsx"]);

function readCatalog(locale: string): ParsedPoItem[] {
  const catalog = parsePo(readFileSync(join(localesDirectory, `${locale}.po`), "utf8"));
  return catalog.items.filter((item) => !item.obsolete && item.msgid !== "");
}

function listSourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      return listSourceFiles(entryPath);
    }
    return entry.isFile() && sourceExtensions.has(extname(entry.name)) ? [entryPath] : [];
  });
}

function difference(left: readonly string[], right: readonly string[]): string[] {
  const rightSet = new Set(right);
  return left.filter((key) => !rightSet.has(key)).sort();
}

/**
 * Guards against locale drift in the Palamedes catalogs. Palamedes falls back
 * to the English source text only for entries that exist with an empty
 * translation; a message missing from the catalogs fails at runtime, so the
 * catalogs must stay complete and in sync with the source code.
 */
describe("locale catalogs", () => {
  const deKeys = readCatalog("de").map((item) => item.msgid);
  const enKeys = readCatalog("en").map((item) => item.msgid);

  it("keeps both catalogs exactly in sync", () => {
    expect(difference(enKeys, deKeys)).toEqual([]);
    expect(difference(deKeys, enKeys)).toEqual([]);
  });

  it("has no empty translations", () => {
    for (const locale of ["de", "en"]) {
      for (const item of readCatalog(locale)) {
        expect(item.msgstr.join(""), `${locale} translation for "${item.msgid}"`).not.toBe("");
      }
    }
  });

  it("contains every message used in the source code", () => {
    const result = extractCatalogMessagesFromFiles({
      files: listSourceFiles(sourceDirectory),
      rootDir: projectRoot,
    });
    const sourceKeys = [...new Set(result.messages.map((message) => message.message))];

    expect(result.failedFiles).toEqual([]);
    expect(sourceKeys.length).toBeGreaterThan(0);
    expect(difference(sourceKeys, deKeys), "run pnpm i18n:extract").toEqual([]);
    expect(difference(deKeys, sourceKeys), "run pnpm i18n:extract").toEqual([]);
  });
});
