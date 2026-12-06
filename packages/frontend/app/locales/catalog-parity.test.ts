// @vitest-environment node
/* eslint-disable security/detect-non-literal-fs-filename -- The generated catalog modules are written to a fixed cache directory. */
import { createI18n, type PalamedesI18n } from "@palamedes/core";
import { compileCatalogModule, transformMacrosNative } from "@palamedes/core-node";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

import legacyOutputs from "./legacy-outputs.fixture.json";

type LegacyOutput = {
  de: string;
  en: string;
  message: string;
  values: Record<string, number | string>;
};

const LOCALES = ["en", "de"] as const;
const projectRoot = process.cwd();
const cacheDirectory = resolve(projectRoot, "node_modules/.cache/relanto-catalog-parity");
const catalogConfig = {
  catalogs: [{ path: "app/locales/{locale}" }],
  locales: [...LOCALES],
  rootDir: projectRoot,
  sourceLocale: "en",
};

/** Compiles one catalog with the same native compiler the Vite plugin uses. */
async function loadCompiledCatalog(locale: string): Promise<unknown> {
  const catalogModule = compileCatalogModule(
    catalogConfig,
    resolve(projectRoot, `app/locales/${locale}.po`),
    { locale },
  );
  mkdirSync(cacheDirectory, { recursive: true });
  // The module imports @palamedes/core/compiled, so it must resolve from the project.
  const modulePath = join(cacheDirectory, `${locale}.mjs`);
  writeFileSync(modulePath, catalogModule.code);
  const loaded = (await import(pathToFileURL(modulePath).href)) as { messages: unknown };
  return loaded.messages;
}

/** Resolves the compiled message ID exactly as the macro transform does. */
function compiledIdFor(message: string): string {
  const source = `import { t } from "@palamedes/core/macro";\nexport function render() {\n  return t({ message: ${JSON.stringify(message)} });\n}\n`;
  const result = transformMacrosNative(source, join(projectRoot, "app/parity.ts"));
  const [compiledId] = result.compiledIds;
  if (compiledId === undefined) {
    throw new Error(`No compiled ID for ${message}`);
  }
  return compiledId;
}

/**
 * The fixture holds the output that the Palamedes 1 runtime rendered for every
 * message that was still in use before the v2 migration, keyed by the v2
 * message and placeholder names. Both locales must render word for word the
 * same text with the compiled v2 catalogs.
 */
describe("catalog parity with the Palamedes 1 output", () => {
  const i18n: PalamedesI18n = createI18n();
  const catalogIds = new Map<string, string[]>();

  beforeAll(async () => {
    for (const locale of LOCALES) {
      const messages = await loadCompiledCatalog(locale);
      catalogIds.set(
        locale,
        Object.keys(messages as Record<string, unknown>).sort((left, right) =>
          left.localeCompare(right),
        ),
      );
      // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- The generated module exports branded compiled catalog messages.
      i18n.load(locale, messages as Parameters<PalamedesI18n["load"]>[1]);
    }
  });

  it.each(LOCALES)("covers every catalog message in %s", (locale) => {
    // Plural messages appear once per sample count, so compare unique IDs.
    const fixtureIds = [
      ...new Set((legacyOutputs as LegacyOutput[]).map((entry) => compiledIdFor(entry.message))),
    ].sort((left, right) => left.localeCompare(right));

    expect(fixtureIds).toEqual(catalogIds.get(locale));
  });

  it.each(LOCALES)("renders every legacy message identically in %s", (locale) => {
    i18n.activate(locale);

    for (const entry of legacyOutputs as LegacyOutput[]) {
      const rendered = i18n._(compiledIdFor(entry.message), entry.values);
      expect(rendered, `${locale}: ${entry.message}`).toBe(entry[locale]);
    }
  });
});
