import type { SenderDnsSettings } from "@relanto/backend";

import { t } from "@palamedes/core/macro";
import { useState } from "react";
import { useActionData, useFetcher } from "react-router";

import {
  isSenderDnsCheckActionData,
  isSenderDnsSelectorActionData,
  type SenderDnsCheckActionData,
  type SenderDnsSelectorActionData,
} from "./dashboard.sender-dns.shared";
import { getCheckStatus, getSelectorStatus } from "./dashboard.sender-dns.status";

type FormKind = "check" | "selector";

type Announcement = {
  checkData: SenderDnsCheckActionData | undefined;
  /** Zuletzt abgesendetes oder zuletzt abgeschlossenes Formular. */
  latest: FormKind;
  /** Action-Daten der Route aus einem Absenden ohne JavaScript. */
  routeData: unknown;
  selectorData: SenderDnsSelectorActionData | undefined;
};

// Action-Daten anderer Intents ändern nicht, welches Formular angesagt wird.
function getRouteKind(routeData: unknown, fallback: FormKind): FormKind {
  if (isSenderDnsSelectorActionData(routeData)) return "selector";
  return isSenderDnsCheckActionData(routeData) ? "check" : fallback;
}

// Text der gemeinsamen Statusmeldung für das zuletzt aktive Formular.
function describeStatus({
  checking,
  checkResult,
  latest,
  savingSelector,
  selectorData,
  settings,
}: {
  checking: boolean;
  checkResult: SenderDnsCheckActionData["result"] | undefined;
  latest: FormKind;
  savingSelector: boolean;
  selectorData: SenderDnsSelectorActionData | undefined;
  settings: null | SenderDnsSettings;
}): string {
  if (latest === "check") {
    return checking ? t`Checking DNS records…` : getCheckStatus(checkResult, settings);
  }
  return savingSelector ? t`Saving selector…` : getSelectorStatus(selectorData, settings);
}

/**
 * Bündelt die Antworten beider DNS-Formulare.
 *
 * Mit JavaScript kommen sie über die Fetcher. Ohne JavaScript landet das Formular
 * als Seitenaufruf in der SMTP-Sektion, und die Antwort steht in den Action-Daten
 * der Route. Die Statusmeldung folgt dem zuletzt abgesendeten oder zuletzt
 * abgeschlossenen Formular, damit auch eine später fertige Prüfung angesagt wird.
 */
export function useSenderDnsResponses(settings: null | SenderDnsSettings) {
  const checkFetcher = useFetcher<SenderDnsCheckActionData>();
  const selectorFetcher = useFetcher<SenderDnsSelectorActionData>();
  const routeData: unknown = useActionData();
  const [announcement, setAnnouncement] = useState<Announcement>({
    checkData: checkFetcher.data,
    latest: getRouteKind(routeData, "check"),
    routeData,
    selectorData: selectorFetcher.data,
  });
  // Neue Antwortdaten bedeuten eine abgeschlossene Anfrage.
  if (checkFetcher.data !== announcement.checkData) {
    setAnnouncement({ ...announcement, checkData: checkFetcher.data, latest: "check" });
  } else if (selectorFetcher.data !== announcement.selectorData) {
    setAnnouncement({ ...announcement, latest: "selector", selectorData: selectorFetcher.data });
  } else if (routeData !== announcement.routeData) {
    setAnnouncement({
      ...announcement,
      latest: getRouteKind(routeData, announcement.latest),
      routeData,
    });
  }

  const checking = checkFetcher.state !== "idle";
  const checkData =
    checkFetcher.data ?? (isSenderDnsCheckActionData(routeData) ? routeData : undefined);
  const routeSelectorData = isSenderDnsSelectorActionData(routeData) ? routeData : undefined;
  const markSubmitted = (kind: FormKind): void => {
    setAnnouncement((current) => ({ ...current, latest: kind }));
  };

  return {
    checkFetcher,
    checking,
    checkResult: checkData?.result,
    markSubmitted,
    routeSelectorData,
    selectorFetcher,
    status: describeStatus({
      checking,
      checkResult: checkData?.result,
      latest: announcement.latest,
      savingSelector: selectorFetcher.state !== "idle",
      selectorData: selectorFetcher.data ?? routeSelectorData,
      settings,
    }),
  };
}
