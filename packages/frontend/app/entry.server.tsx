import type { EntryContext, RouterContextProvider } from "react-router";

import { i18n, STREAM_TIMEOUT_MS } from "./lib/i18n/i18n.server";

export const streamTimeout = STREAM_TIMEOUT_MS;

export const contentSecurityPolicy = [
  "default-src 'self'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "img-src 'self' data:",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "connect-src 'self'",
  "object-src 'none'",
].join("; ");

export function applySecurityHeaders(
  responseHeaders: Headers,
  environment: NodeJS.ProcessEnv = process.env,
): Headers {
  responseHeaders.set("Content-Security-Policy", contentSecurityPolicy);
  responseHeaders.set("X-Frame-Options", "DENY");
  responseHeaders.set("X-Content-Type-Options", "nosniff");
  responseHeaders.set("Referrer-Policy", "strict-origin-when-cross-origin");
  responseHeaders.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");

  if (environment.NODE_ENV === "production") {
    responseHeaders.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }

  return responseHeaders;
}

// React Router calls the server entry with this five-argument signature.
// The Palamedes adapter renders the document inside the request i18n scope and
// injects the locale's catalog import map.
// eslint-disable-next-line max-params
export default async function handleRequest(
  request: Request,
  responseStatusCode: number,
  responseHeaders: Headers,
  routerContext: EntryContext,
  loadContext: RouterContextProvider,
): Promise<Response> {
  applySecurityHeaders(responseHeaders);

  return i18n.handleRequest(
    request,
    responseStatusCode,
    responseHeaders,
    routerContext,
    loadContext,
  );
}
