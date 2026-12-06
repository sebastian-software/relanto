import { createReactRouterI18n } from "@palamedes/react-router";

import { resolveLocaleFromRequest } from "./detectLocale.server";

/** Matches the stream timeout of the default React Router server entry. */
export const STREAM_TIMEOUT_MS = 5000;

/**
 * Palamedes integration for React Router Framework Mode. The root middleware
 * scopes every loader, action and document render to the request locale; the
 * server entry delivers the compiled catalog of that locale to the browser.
 */
export const i18n = createReactRouterI18n({
  resolveLocale: resolveLocaleFromRequest,
  streamTimeout: STREAM_TIMEOUT_MS,
});
