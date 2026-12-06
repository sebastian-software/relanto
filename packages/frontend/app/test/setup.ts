import { vi } from "vitest";

/**
 * Palamedes macros only run after the compiler transform, which unit tests do
 * not apply. Render them as the English source text instead; the catalog
 * tests under app/locales cover the compiled translations.
 */
vi.mock("@palamedes/core/macro", () => ({
  plural: (value: number, options: { one?: string; other: string }): string =>
    (value === 1 && options.one !== undefined ? options.one : options.other).replaceAll(
      "#",
      String(value),
    ),
  t: (strings: TemplateStringsArray, ...values: Array<number | string>): string =>
    strings.reduce((message, part, index) => message + part + String(values.at(index) ?? ""), ""),
}));
