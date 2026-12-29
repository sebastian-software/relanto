/* oxlint-disable no-magic-numbers, regexp/require-unicode-sets-regexp, require-unicode-regexp -- Test literals and ASCII source-scanning regexes are intentional. */
/* eslint-disable @typescript-eslint/no-unsafe-type-assertion, prefer-named-capture-group, regexp/require-unicode-sets-regexp, require-unicode-regexp, security/detect-non-literal-fs-filename, security/detect-unsafe-regex -- This test scans route source files with ASCII regexes and reads them by computed path. */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { attachmentDownloadLimits } from "../attachment-download.js";
import { parseSendMailRequest, sendMailPayloadLimits } from "../types.js";
import { buildOpenApiDocument } from "./generate.js";
import { operations } from "./registry.js";

const HTTP_METHODS = ["get", "post", "put", "delete", "patch"] as const;

const openapiPath = fileURLToPath(new URL("../../openapi.json", import.meta.url));
const routesPath = fileURLToPath(new URL("../../../frontend/app/routes.ts", import.meta.url));
const routesDir = fileURLToPath(new URL("../../../frontend/app/routes/", import.meta.url));

type RouteEntry = { file: string; openApiPath: string };

// Extracts the API-relevant route entries from `routes.ts`, converting the
// React Router `:param` syntax to the OpenAPI `{param}` syntax.
function readRouteEntries(): RouteEntry[] {
  const source = readFileSync(routesPath, "utf8");
  const routeRegex = /route\(\s*"([^"]+)"\s*,\s*"([^"]+)"\s*\)/g;
  const entries: RouteEntry[] = [];

  for (let match = routeRegex.exec(source); match !== null; match = routeRegex.exec(source)) {
    const [, routePath, file] = match;

    if (!routePath.startsWith("api/v1/") && routePath !== "health" && routePath !== "metrics") {
      continue;
    }

    const openApiPath = `/${routePath.replaceAll(/:(\w+)/g, "{$1}")}`;
    entries.push({ file, openApiPath });
  }

  return entries;
}

// Derives the HTTP methods a React Router resource route actually serves from
// its source. A `loader`/`action` wired to `methodNotAllowedHandler` is a
// rejection stub and serves no real method; a real `action` serves the verb it
// enforces via `requireMethod`, and a real `loader` serves `GET`.
function deriveHandlerMethods(source: string): Set<string> {
  const methods = new Set<string>();

  const loaderStub = /export const loader\s*=\s*methodNotAllowedHandler\(/.test(source);
  const loaderFn = /export\s+(?:async\s+)?function\s+loader\b/.test(source);
  const loaderConst = /export const loader\s*=/.test(source);

  if (loaderFn || (loaderConst && !loaderStub)) {
    methods.add("get");
  }

  const actionStub = /export const action\s*=\s*methodNotAllowedHandler\(/.test(source);
  const actionFn = /export\s+(?:async\s+)?function\s+action\b/.test(source);
  const actionConst = /export const action\s*=/.test(source);

  if (actionFn || (actionConst && !actionStub)) {
    const verb = /requireMethod\(\s*request\s*,\s*"([A-Z]+)"/.exec(source);

    if (verb) {
      methods.add(verb[1].toLowerCase());
    }
  }

  return methods;
}

function specMethodsByPath(): Map<string, Set<string>> {
  const document = buildOpenApiDocument();
  const paths = document.paths as Record<string, Record<string, unknown>>;
  const byPath = new Map<string, Set<string>>();

  for (const [path, pathItem] of Object.entries(paths)) {
    const methods = new Set(HTTP_METHODS.filter((method) => method in pathItem));
    byPath.set(path, methods);
  }

  return byPath;
}

function expectedMethodsByPath(): Map<string, Set<string>> {
  const byPath = new Map<string, Set<string>>();

  for (const entry of readRouteEntries()) {
    const source = readFileSync(`${routesDir}${entry.file.replace("routes/", "")}`, "utf8");
    const methods = deriveHandlerMethods(source);
    const existing = byPath.get(entry.openApiPath) ?? new Set<string>();

    for (const method of methods) {
      existing.add(method);
    }

    byPath.set(entry.openApiPath, existing);
  }

  return byPath;
}

// Reduces a path→methods map to a plain, sorted object so two route views can be
// compared with a single deep-equality assertion (no branching in the test).
function toComparableMethodMap(map: Map<string, Set<string>>): Record<string, string[]> {
  const comparable: Record<string, string[]> = {};

  for (const [path, methods] of map) {
    comparable[path] = [...methods].sort();
  }

  return comparable;
}

describe("openapi spec", () => {
  it("matches the committed openapi.json (freshness)", () => {
    // Compare parsed content, not raw bytes: the committed file is formatted by
    // oxfmt (which e.g. collapses short arrays onto one line), so a byte compare
    // against the generator's serialization would fail on formatting alone. The
    // content must still match the code exactly.
    const committed: unknown = JSON.parse(readFileSync(openapiPath, "utf8"));
    const regenerated = buildOpenApiDocument();

    expect(regenerated).toStrictEqual(committed);
  });

  it("declares a valid OpenAPI 3.1 document with all 32 operations", () => {
    const document = buildOpenApiDocument();

    expect(document.openapi).toBe("3.1.1");

    const operationCount = operations.length;
    expect(operationCount).toBe(32);

    const specOperationCount = [...specMethodsByPath().values()].reduce(
      (sum, methods) => sum + methods.size,
      0,
    );
    expect(specOperationCount).toBe(32);
  });

  it("covers exactly the routes declared in routes.ts (both directions)", () => {
    const expected = toComparableMethodMap(expectedMethodsByPath());
    const actual = toComparableMethodMap(specMethodsByPath());

    // A single deep-equality check enforces coverage in both directions: a
    // missing/extra path or method on either side fails the comparison.
    expect(actual).toStrictEqual(expected);
  });

  it("gives every operation an operationId, security, and documented status codes", () => {
    for (const operation of operations) {
      expect(operation.operationId).toMatch(/^[a-z][A-Za-z]+$/);
      expect(["bearer", "none", "session"]).toContain(operation.security);
      expect(Object.keys(operation.responses).length).toBeGreaterThan(0);
    }
  });

  it("documents optional request text with its fallback and limits", () => {
    const document = buildOpenApiDocument();
    const schemas = (document.components as { schemas: Record<string, Record<string, unknown>> })
      .schemas;
    const sendMailInput = schemas.SendMailInput as {
      properties: { text: { description: string; maxLength: number; minLength: number } };
      required: string[];
    };

    expect((document.info as { version: string }).version).toBe("1.1.0");
    expect(sendMailInput.required).toContain("html");
    expect(sendMailInput.required).not.toContain("text");
    expect(sendMailInput.properties.text.description).toContain("generated from `html`");
    expect(sendMailInput.properties.text.minLength).toBe(1);
    expect(sendMailInput.properties.text.maxLength).toBe(100_000);
  });
});

type JsonObject = Record<string, unknown>;

function documentedResponses(method: string, path: string): Record<string, JsonObject> {
  const document = buildOpenApiDocument();
  const paths = document.paths as Record<string, Record<string, JsonObject>>;

  return paths[path][method].responses as Record<string, JsonObject>;
}

describe("openapi authentication fault responses", () => {
  const bearerOperations = operations.filter(
    (operation) => operation.security === "bearer" && operation.path.startsWith("/api/v1/"),
  );

  it("declares 503 on every bearer-authenticated /api/v1 operation", () => {
    const missing = bearerOperations
      .filter(({ method, path }) => !("503" in documentedResponses(method, path)))
      .map(({ method, path }) => `${method} ${path}`);

    expect(bearerOperations).not.toHaveLength(0);
    expect(missing).toStrictEqual([]);
  });

  it("adds no 503 to operations without bearer authentication", () => {
    const unexpected = operations
      .filter(({ security }) => security !== "bearer")
      .filter(({ path }) => path !== "/health")
      .filter(({ method, path }) => "503" in documentedResponses(method, path))
      .map(({ method, path }) => `${method} ${path}`);

    expect(unexpected).toStrictEqual([]);
  });

  it("keeps the own 503 responses of the monitoring operations", () => {
    expect(documentedResponses("get", "/health")["503"].description).toBe("Service unhealthy.");
    expect(documentedResponses("get", "/metrics")["503"].description).toBe(
      "Failed to collect metrics.",
    );
  });
});

function getSendOperation(): JsonObject {
  const document = buildOpenApiDocument();
  const paths = document.paths as Record<string, Record<string, JsonObject>>;

  return paths["/api/v1/send"].post;
}

// Evaluates the documented request schema, not the runtime schema: the component
// schemas of the generated document become a Zod schema again.
function buildDocumentedSendSchema(): z.ZodType {
  const document = buildOpenApiDocument();
  const { schemas } = document.components as { schemas: Record<string, JsonObject> };

  // `fromJSONSchema` resolves references below `$defs`, not below `components`.
  const rooted = JSON.stringify({ ...schemas.SendMailInput, $defs: schemas }).replaceAll(
    "#/components/schemas/",
    "#/$defs/",
  );

  return z.fromJSONSchema(JSON.parse(rooted) as Parameters<typeof z.fromJSONSchema>[0]);
}

function description(): string {
  return String(getSendOperation().description);
}

function responses(): Record<string, { description: string }> {
  return getSendOperation().responses as Record<string, { description: string }>;
}

function createSendRequest(attachments: unknown[]): JsonObject {
  return {
    attachments,
    from: "sender@example.com",
    html: "<p>Hello</p>",
    messageId: "msg-1",
    subject: "Subject",
    text: "Hello",
    to: "recipient@example.com",
  };
}

function createUrlAttachments(count: number): unknown[] {
  return Array.from({ length: count }, () => ({ ...metadata, ...urlSource }));
}

function acceptsAtRuntime(input: JsonObject): boolean {
  try {
    parseSendMailRequest(input as Parameters<typeof parseSendMailRequest>[0]);

    return true;
  } catch {
    return false;
  }
}

const metadata = { contentType: "application/pdf", filename: "report.pdf" };
const base64Source = { contentBase64: Buffer.from("content").toString("base64") };
const urlSource = { url: "https://files.example.com/report.pdf?X-Signature=abc" };

describe("openapi send request schema", () => {
  it.each([
    ["a URL only", [{ ...metadata, ...urlSource }], true],
    ["Base64 only", [{ ...metadata, ...base64Source }], true],
    [
      "a mix of both sources in one request",
      [
        { ...metadata, ...urlSource },
        { ...metadata, ...base64Source },
      ],
      true,
    ],
    ["both sources in one entry", [{ ...metadata, ...base64Source, ...urlSource }], false],
    ["neither source", [{ ...metadata }], false],
    [
      "both sources in a later entry",
      [
        { ...metadata, ...base64Source },
        { ...metadata, ...base64Source, ...urlSource },
      ],
      false,
    ],
    ["a plain HTTP URL", [{ ...metadata, url: "http://files.example.com/report.pdf" }], false],
    ["an empty URL", [{ ...metadata, url: "" }], false],
    ["a URL entry without a filename", [{ contentType: "application/pdf", ...urlSource }], false],
    ["a Base64 entry without a content type", [{ filename: "a.txt", ...base64Source }], false],
    ["an unknown key next to a URL", [{ ...metadata, ...urlSource, unknown: true }], true],
    ["no attachments", [], true],
  ])("documents the same acceptance as the runtime for %s", (_name, attachments, expected) => {
    const input = createSendRequest(attachments);

    expect(buildDocumentedSendSchema().safeParse(input).success).toBe(expected);
    expect(acceptsAtRuntime(input)).toBe(expected);
  });

  it("documents the same attachment count limit as the runtime", () => {
    const documented = buildDocumentedSendSchema();

    for (const [count, expected] of [
      [sendMailPayloadLimits.maxAttachmentCount, true],
      [sendMailPayloadLimits.maxAttachmentCount + 1, false],
    ] as const) {
      const input = createSendRequest(createUrlAttachments(count));

      expect(documented.safeParse(input).success).toBe(expected);
      expect(acceptsAtRuntime(input)).toBe(expected);
    }
  });

  it("expresses the exclusive sources as two structural alternatives", () => {
    const document = buildOpenApiDocument();
    const { schemas } = document.components as { schemas: Record<string, JsonObject> };
    const alternatives = schemas.SendMailAttachment.anyOf as JsonObject[];

    expect(alternatives).toHaveLength(2);

    const [base64Alternative, urlAlternative] = alternatives;
    const base64Properties = base64Alternative.properties as Record<string, JsonObject>;
    const urlProperties = urlAlternative.properties as Record<string, JsonObject>;

    expect(base64Alternative.required).toStrictEqual(["contentBase64", "contentType", "filename"]);
    expect(base64Properties.url).toStrictEqual({ not: {} });
    expect(urlAlternative.required).toStrictEqual(["contentType", "filename", "url"]);
    expect(urlProperties.contentBase64).toStrictEqual({ not: {} });
    expect(urlProperties.url).toMatchObject({ format: "uri", type: "string" });
  });

  it("references the attachment schema from the request body of sendMail", () => {
    const operation = getSendOperation();
    const { schemas } = buildOpenApiDocument().components as {
      schemas: Record<string, JsonObject>;
    };
    const body = operation.requestBody as {
      content: Record<string, { schema: JsonObject }>;
    };
    const properties = schemas.SendMailInput.properties as Record<string, { items: JsonObject }>;

    expect(body.content["application/json"].schema).toStrictEqual({
      $ref: "#/components/schemas/SendMailInput",
    });
    expect(properties.attachments.items).toStrictEqual({
      $ref: "#/components/schemas/SendMailAttachment",
    });
  });
});

describe("openapi send operation contract", () => {
  it("describes both sources, their exclusivity and mixing", () => {
    expect(description()).toContain("exactly one source");
    expect(description()).toContain("`contentBase64`");
    expect(description()).toContain("`url`");
    expect(description()).toContain("mixed");
  });

  it("states the numeric limits of attachments and downloads", () => {
    expect(description()).toContain(
      `at most ${sendMailPayloadLimits.maxAttachmentCount} attachments`,
    );
    expect(description()).toContain(`${sendMailPayloadLimits.maxAttachmentBytes} bytes each`);
    expect(description()).toContain(
      `${sendMailPayloadLimits.maxTotalAttachmentBytes} bytes in total`,
    );
    expect(description()).toContain(`${attachmentDownloadLimits.deadlineMs / 1000} seconds`);
    expect(description()).toContain(`${attachmentDownloadLimits.maxRedirects} redirects`);
    expect(description()).toContain(
      `${attachmentDownloadLimits.maxConcurrentSubmissions} requests with URL attachments`,
    );
    expect(description()).toContain(
      `at most ${attachmentDownloadLimits.maxConcurrentSubmissionsPerApplication} of them per application`,
    );
  });

  it("states the allowed destinations", () => {
    expect(description()).toContain("public HTTPS on port 443 without credentials");
    expect(description()).toContain("public addresses");
  });

  it("states the acceptance timing, the retry rule, the replay rule and the token semantics", () => {
    expect(description()).toContain(
      "In both delivery modes the server downloads every URL before it accepts the mail",
    );
    expect(description()).toContain("no job is created and no mail is sent");
    expect(description()).toContain("same `idempotencyKey` can be used for a retry");
    expect(description()).toContain("returns that job without downloading anything");
    expect(description()).toContain(
      "revoking or deleting the token during a download does not stop that request",
    );
  });

  it("documents the retrieval errors next to the existing statuses", () => {
    expect(Object.keys(responses())).toStrictEqual(
      expect.arrayContaining([
        "200",
        "400",
        "401",
        "403",
        "404",
        "409",
        "413",
        "429",
        "500",
        "502",
        "504",
      ]),
    );
    expect(responses()["400"].description).toContain("no source or both sources");
    expect(responses()["400"].description).toContain("redirect");
    expect(responses()["413"].description).toContain("downloaded files");
    expect(responses()["502"].description).toContain("could not be retrieved");
    expect(responses()["504"].description).toContain(
      `${attachmentDownloadLimits.deadlineMs / 1000} seconds`,
    );
  });

  it("distinguishes the download saturation from the send quota in the 429 response", () => {
    expect(responses()["429"].description).toContain("Rate limit exceeded");
    expect(responses()["429"].description).toContain("Too many concurrent attachment downloads");
    expect(responses()["429"].description).toContain(
      `Retry-After: ${attachmentDownloadLimits.saturationRetryAfterSeconds}`,
    );
  });
});
