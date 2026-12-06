import "./assets/relanto-tokens.css";
import { t } from "@palamedes/core/macro";
import { useCatalogAvailable, useDocumentLocale } from "@palamedes/react-router/document";
import {
  isRouteErrorResponse,
  Links,
  Meta,
  Outlet,
  Scripts,
  ScrollRestoration,
  useRouteLoaderData,
} from "react-router";

import type { Route } from "./+types/root";
import type { Locale } from "./lib/i18n";

import { resolveLocaleFromRequest } from "./lib/i18n/detectLocale.server";
import { i18n } from "./lib/i18n/i18n.server";
import { getOptionalSystemAdminUser } from "./lib/server/auth.server";
import { ensureRuntimeStarted } from "./lib/server/bootstrap.server";
import { getBuildLabel, getCopyrightLabel } from "./lib/server/build-metadata.server";
import { getOperatorAssets, type OperatorAssets } from "./lib/server/operator-assets.server";
import { errorCard, errorDetails, errorLayout, errorTitle, globalThemeClass } from "./root.css";

const NOT_FOUND_STATUS = 404;
const fallbackLoaderData: Awaited<ReturnType<typeof loader>> = {
  buildLabel: "dev",
  copyrightLabel: "Copyright 2026 Sebastian Software GmbH",
  locale: "en",
  operatorAssets: {
    enabled: false,
    faviconHref: "/favicon.svg",
    logoHref: null,
    stylesheetHref: null,
  },
  user: null,
};

export const middleware: Route.MiddlewareFunction[] = [i18n.middleware];

export async function loader({ request }: Route.LoaderArgs): Promise<{
  buildLabel: string;
  copyrightLabel: string;
  locale: Locale;
  operatorAssets: OperatorAssets;
  user: Awaited<ReturnType<typeof getOptionalSystemAdminUser>>;
}> {
  ensureRuntimeStarted();
  const locale = resolveLocaleFromRequest(request);

  return {
    buildLabel: getBuildLabel(),
    copyrightLabel: getCopyrightLabel(),
    locale,
    operatorAssets: getOperatorAssets(),
    user: await getOptionalSystemAdminUser(request),
  };
}

export function Layout({ children }: { children: React.ReactNode }): React.JSX.Element {
  const loaderData = useRouteLoaderData<typeof loader>("root");
  const { locale: loaderLocale, operatorAssets } = loaderData ?? fallbackLoaderData;
  // The adapter resolves the document locale for every request, including
  // documents without a root loader run (404/405); it must match `<html lang>`.
  const locale = useDocumentLocale() ?? loaderLocale;

  return (
    <html className={globalThemeClass} lang={locale}>
      <head>
        <meta charSet="utf-8" />
        <meta content="width=device-width, initial-scale=1" name="viewport" />
        <Meta />
        <Links />
        {operatorAssets.stylesheetHref ? (
          <link href={operatorAssets.stylesheetHref} rel="stylesheet" />
        ) : null}
        <link href={operatorAssets.faviconHref} rel="icon" type="image/svg+xml" />
      </head>
      <body>
        {children}
        <ScrollRestoration />
        <Scripts />
      </body>
    </html>
  );
}

export default function App(): React.JSX.Element {
  return <Outlet />;
}

/**
 * Shown when the request catalog itself failed to load: this document renders
 * without an i18n scope, so it must not use messages.
 */
const catalogFreeError = {
  details: "The page could not be loaded right now. Please try again.",
  message: "Something went wrong",
};

function describeError(error: unknown): { details: string; message: string } {
  let message = t`Something went wrong`;
  let details = t`The page could not be loaded right now. Please go back or try again in a moment.`;

  if (isRouteErrorResponse(error)) {
    message = error.status === NOT_FOUND_STATUS ? "404" : t`Something went wrong`;
    details =
      error.status === NOT_FOUND_STATUS
        ? t`The requested page could not be found.`
        : t`The requested page could not be loaded right now. Please try again.`;
  } else if (error instanceof Error) {
    details = t`The requested page could not be loaded right now. Please try again.`;
  }

  return { details, message };
}

export function ErrorBoundary({ error }: Route.ErrorBoundaryProps): React.JSX.Element {
  const catalogAvailable = useCatalogAvailable();
  const { details, message } = catalogAvailable ? describeError(error) : catalogFreeError;

  return (
    <main className={errorLayout}>
      <section className={errorCard}>
        <h1 className={errorTitle}>{message}</h1>
        <p className={errorDetails}>{details}</p>
      </section>
    </main>
  );
}
