import { realpathSync } from "node:fs";
import { createRequire } from "node:module";

import { describe, expect, it } from "vitest";

describe("html-to-plain-text dependencies", () => {
  // The depth pre-check parses with the direct htmlparser2 dependency, the converter with
  // its own. Both must be the same module so that they agree on the document structure.
  it("resolves the same htmlparser2 module as html-to-text", () => {
    const backendRequire = createRequire(import.meta.url);
    const converterRequire = createRequire(backendRequire.resolve("html-to-text"));

    expect(realpathSync(backendRequire.resolve("htmlparser2"))).toBe(
      realpathSync(converterRequire.resolve("htmlparser2")),
    );
  });
});
