import type { MetaDescriptor } from "react-router";

import { DEFAULT_LOCALE, isLocale, type Locale } from "./config";

/** Seiten-ID für die statische Label-Map. */
export type RouteMetaPage =
  | "api-failures"
  | "applications"
  | "auth-callback"
  | "dashboard"
  | "jobs"
  | "login"
  | "owners"
  | "suppressions";

type PageLabels = {
  description?: string;
  title: string;
};

/**
 * Statische Titel- und Description-Map für alle UI-Routen.
 *
 * Strategie-Begründung: `meta` liest die Locale aus den Loader-Daten der
 * Root-Route und hängt damit nicht vom aktiven Palamedes-i18n-Kontext ab.
 * Eine statische Map ist deterministisch, ohne Seiteneffekte und sowohl
 * server- als auch client-seitig korrekt.
 */
const PAGE_LABELS: Record<Locale, Record<RouteMetaPage, PageLabels>> = {
  de: {
    "api-failures": {
      title: "API-Fehler — Relanto",
    },
    applications: { title: "Anwendungen — Relanto" },
    "auth-callback": {
      title: "Wird angemeldet … — Relanto",
    },
    dashboard: {
      title: "Verwaltung — Relanto",
    },
    jobs: { title: "Jobs — Relanto" },
    login: {
      description: "Melde dich mit Pocket ID an, um die Relanto-Mailer-Verwaltung zu nutzen.",
      title: "Anmeldung — Relanto",
    },
    owners: { title: "Verantwortliche — Relanto" },
    suppressions: { title: "Empfängersperren — Relanto" },
  },
  en: {
    "api-failures": {
      title: "API Failures — Relanto",
    },
    applications: { title: "Applications — Relanto" },
    "auth-callback": {
      title: "Signing in … — Relanto",
    },
    dashboard: {
      title: "Administration — Relanto",
    },
    jobs: { title: "Jobs — Relanto" },
    login: {
      description: "Sign in with Pocket ID to manage Relanto mailer administration.",
      title: "Sign In — Relanto",
    },
    owners: { title: "Owners — Relanto" },
    suppressions: { title: "Recipient suppressions — Relanto" },
  },
};

/**
 * Liest die aktive Locale aus dem Root-Match-Eintrag heraus.
 * @param matches - Die Route-Matches aus MetaArgs.
 * @returns Die aktive Locale oder DEFAULT_LOCALE als Fallback.
 */
export function getLocaleFromMatches(
  matches: ReadonlyArray<undefined | { id: string; loaderData?: unknown }>,
): Locale {
  const rootMatch = matches.find((m) => m?.id === "root");
  const loaderData = rootMatch?.loaderData;

  if (typeof loaderData === "object" && loaderData !== null) {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- loaderData comes from the root loader's return value which is typed as unknown here; the isLocale guard ensures runtime safety.
    const localeValue = (loaderData as Record<string, unknown>).locale;
    if (typeof localeValue === "string" && isLocale(localeValue)) {
      return localeValue;
    }
  }

  return DEFAULT_LOCALE;
}

/**
 * Erzeugt den vollständigen meta-Descriptor-Array für eine UI-Route.
 * Enthält title, og:title, og:site_name, og:type, og:image und –
 * nur für die Login-Route – description.
 * @param matches - Die Route-Matches aus MetaArgs.
 * @param page - Die Seiten-ID für die Label-Map.
 * @returns Array mit meta-Deskriptoren für die Seite.
 */
export function buildPageMeta(
  matches: ReadonlyArray<undefined | { id: string; loaderData?: unknown }>,
  page: RouteMetaPage,
): MetaDescriptor[] {
  const locale = getLocaleFromMatches(matches);
  const labels = PAGE_LABELS[locale][page];

  const descriptors: MetaDescriptor[] = [
    { title: labels.title },
    { content: labels.title, property: "og:title" },
    { content: "Relanto", property: "og:site_name" },
    { content: "website", property: "og:type" },
    { content: "/favicon.svg", property: "og:image" },
  ];

  if (labels.description !== undefined) {
    descriptors.push({ content: labels.description, name: "description" });
  }

  return descriptors;
}
