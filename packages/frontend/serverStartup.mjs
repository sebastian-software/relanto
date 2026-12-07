/**
 * Allow form actions from the public host of the canonical OIDC redirect URI.
 *
 * Behind a TLS-terminating reverse proxy, react-router-serve builds
 * `request.url` with `http://`, because it does not trust forwarded headers.
 * Browsers send the public `https://` origin, and React Router's CSRF check
 * compares the full origin, so every UI-route action would fail with 400.
 * React Router falls back to `allowedActionOrigins`, which matches the host
 * only. The image is not tied to one host, so the host is added at runtime to
 * the list that `react-router.config.ts` puts into the server build.
 * Foreign origins stay rejected.
 *
 * @param {unknown} allowedActionOrigins `allowedActionOrigins` of the server build
 * @param {string | undefined} redirectUri value of `POCKET_ID_REDIRECT_URI`
 */
export function allowPublicActionOrigin(allowedActionOrigins, redirectUri) {
  const configured = redirectUri?.trim();

  if (!configured) {
    return;
  }

  if (!Array.isArray(allowedActionOrigins)) {
    throw new TypeError(
      "React Router server build does not expose an allowedActionOrigins list; set allowedActionOrigins: [] in react-router.config.ts.",
    );
  }

  let host;

  try {
    host = new URL(configured).host;
  } catch {
    process.stderr.write(
      `Relanto could not derive the public action origin: POCKET_ID_REDIRECT_URI is not a valid URL.\n`,
    );
    return;
  }

  // React Router treats "*" and "**" as wildcards; never widen the list that way.
  if (host.includes("*")) {
    process.stderr.write(
      `Relanto ignores the public action origin: POCKET_ID_REDIRECT_URI contains a wildcard host.\n`,
    );
    return;
  }

  if (host && !allowedActionOrigins.includes(host)) {
    allowedActionOrigins.push(host);
  }
}

// react-router-serve imports the same build module after this preload, so the
// list changed here is the one its request handler reads.
let serverBuild;

if (typeof globalThis.__relantoEnsureRuntimeStarted !== "function") {
  serverBuild = await import("./build/server/index.js");
}

if (typeof globalThis.__relantoEnsureRuntimeStarted !== "function") {
  throw new TypeError("Relanto runtime bootstrap hook is not available.");
}

// Fail-fast: validate required environment variables once, before the worker
// starts, so a misconfigured container aborts immediately instead of appearing
// to start and only failing on the first auth/send request.
if (typeof globalThis.__relantoValidateRequiredEnvironment === "function") {
  const errors = globalThis.__relantoValidateRequiredEnvironment();

  if (errors.length > 0) {
    const details = errors.map((message) => `  - ${message}`).join("\n");
    process.stderr.write(
      `Relanto cannot start: required environment configuration is missing or invalid.\n${details}\n`,
    );
    process.exit(1);
  }
}

if (serverBuild) {
  allowPublicActionOrigin(serverBuild.allowedActionOrigins, process.env.POCKET_ID_REDIRECT_URI);
}

globalThis.__relantoEnsureRuntimeStarted();
