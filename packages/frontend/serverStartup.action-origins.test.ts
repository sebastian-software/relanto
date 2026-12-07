// @vitest-environment node
import { createRequestHandler, type ServerBuild } from "react-router";
import { beforeAll, describe, expect, it } from "vitest";

type AllowPublicActionOrigin = (
  allowedActionOrigins: unknown,
  redirectUri: string | undefined,
) => void;

const publicHost = "relanto.example.test";
let allowPublicActionOrigin: AllowPublicActionOrigin;

// Minimal server build with one action route. The action only redirects, so a
// 302 proves that React Router's CSRF check let the request through.
function createServerBuild(allowedActionOrigins: string[]): ServerBuild {
  const routeModule = {
    action: () => new Response(null, { headers: { Location: "/next" }, status: 302 }),
    default: () => null,
  };

  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- minimal build with only the fields the request handler reads.
  return {
    allowedActionOrigins,
    assets: {
      entry: { imports: [], module: "/entry.client.js" },
      routes: {},
      url: "/manifest.js",
      version: "test",
    },
    assetsBuildDirectory: "build/client",
    basename: "/",
    entry: {
      module: {
        default: () => new Response("rendered", { status: 200 }),
      },
    },
    future: {},
    isSpaMode: false,
    prerender: [],
    publicPath: "/",
    routeDiscovery: { manifestPath: "/__manifest", mode: "lazy" },
    routes: {
      root: { id: "root", module: { default: () => null }, path: "" },
      "routes/login": {
        id: "routes/login",
        module: routeModule,
        parentId: "root",
        path: "login",
      },
    },
    ssr: true,
  } as unknown as ServerBuild;
}

// Behind the TLS-terminating proxy, react-router-serve sees plain http while
// the browser sends the public https origin.
function proxiedLoginPost(origin: string): Request {
  return new Request(`http://${publicHost}/login`, {
    body: new URLSearchParams(),
    headers: { Origin: origin },
    method: "POST",
  });
}

describe("public action origin", () => {
  beforeAll(async () => {
    // A present bootstrap hook keeps the import from loading the production build.
    globalThis.__relantoEnsureRuntimeStarted = () => {
      // No worker loop in this test.
    };
    // @ts-expect-error server startup bootstrap stays a runtime-only .mjs module for NODE_OPTIONS=--import
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- the untyped .mjs bootstrap exports this helper.
    ({ allowPublicActionOrigin } = (await import("./serverStartup.mjs")) as {
      allowPublicActionOrigin: AllowPublicActionOrigin;
    });
  });

  it("rejects the proxied https login without an allowed origin", async () => {
    const handler = createRequestHandler(createServerBuild([]), "production");

    const response = await handler(proxiedLoginPost(`https://${publicHost}`));

    expect(response.status).toBe(400);
  });

  it("accepts the proxied https login once the redirect URI host is allowed", async () => {
    const allowedActionOrigins: string[] = [];
    allowPublicActionOrigin(allowedActionOrigins, `https://${publicHost}/auth/callback`);
    const handler = createRequestHandler(createServerBuild(allowedActionOrigins), "production");

    const response = await handler(proxiedLoginPost(`https://${publicHost}`));

    expect(allowedActionOrigins).toStrictEqual([publicHost]);
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/next");
  });

  it("still rejects foreign origins", async () => {
    const allowedActionOrigins: string[] = [];
    allowPublicActionOrigin(allowedActionOrigins, `https://${publicHost}/auth/callback`);
    const handler = createRequestHandler(createServerBuild(allowedActionOrigins), "production");

    const response = await handler(proxiedLoginPost("https://evil.example.test"));

    expect(response.status).toBe(400);
  });

  it("keeps the list unchanged without a redirect URI", () => {
    const allowedActionOrigins: string[] = [];

    allowPublicActionOrigin(allowedActionOrigins, undefined);
    allowPublicActionOrigin(allowedActionOrigins, "  ");

    expect(allowedActionOrigins).toStrictEqual([]);
  });

  it("does not add the same host twice", () => {
    const allowedActionOrigins = [publicHost];

    allowPublicActionOrigin(allowedActionOrigins, `https://${publicHost}/auth/callback`);

    expect(allowedActionOrigins).toStrictEqual([publicHost]);
  });

  it("never allows wildcard hosts from the redirect URI", () => {
    const allowedActionOrigins: string[] = [];

    allowPublicActionOrigin(allowedActionOrigins, "https://**/auth/callback");
    allowPublicActionOrigin(allowedActionOrigins, "https://*.example.test/auth/callback");

    expect(allowedActionOrigins).toStrictEqual([]);
  });

  it("fails fast when the build exposes no mutable origin list", () => {
    expect(() => {
      allowPublicActionOrigin(false, `https://${publicHost}/auth/callback`);
    }).toThrow(TypeError);
  });
});
