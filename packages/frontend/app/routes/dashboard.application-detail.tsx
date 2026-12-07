import type { ApplicationSetupStatus } from "@relanto/backend";

import { t } from "@palamedes/core/macro";
import { Link } from "react-router";

import type { ApplicationSection } from "./dashboard.links";

import { applicationFacts, sectionNavigation } from "./dashboard.applications.css";

type SendingProfileSection = "api-tokens" | "jobs" | "overview" | "smtp";

const profileSections: SendingProfileSection[] = ["overview", "smtp", "api-tokens", "jobs"];
const managedSections: ApplicationSection[] = ["overview", "profiles", "management-tokens", "jobs"];

export function getApplicationSections(managed: boolean): ApplicationSection[] {
  return managed ? managedSections : profileSections;
}

export function getApplicationSection(
  requested: null | string,
  managed: boolean,
): ApplicationSection {
  return (
    getApplicationSections(managed).find((section) => section === requested) ??
    (managed ? "profiles" : "overview")
  );
}

export function getSendingProfileSection(requested: null | string): SendingProfileSection {
  return profileSections.find((section) => section === requested) ?? "overview";
}

function sectionLabel(section: ApplicationSection): string {
  switch (section) {
    case "api-tokens":
      return t`API tokens`;
    case "jobs":
      return t`Delivery jobs`;
    case "management-tokens":
      return t`Management tokens`;
    case "overview":
      return t`Overview`;
    case "profiles":
      return t`Sending profiles`;
    case "smtp":
      return t`SMTP`;
  }
}

export function ApplicationSectionNavigation({
  getHref,
  managed = false,
  selected,
}: {
  getHref: (section: ApplicationSection) => string;
  managed?: boolean;
  selected: ApplicationSection;
}): React.JSX.Element {
  return (
    <nav aria-label={t`Application sections`} className={sectionNavigation}>
      {getApplicationSections(managed).map((section) => (
        <Link
          aria-current={section === selected ? "page" : undefined}
          key={section}
          preventScrollReset
          to={getHref(section)}
        >
          {sectionLabel(section)}
        </Link>
      ))}
    </nav>
  );
}

export function ApplicationFacts({
  facts,
}: {
  facts: Array<{ label: string; value: number | string }>;
}): React.JSX.Element {
  return (
    <dl className={applicationFacts}>
      {facts.map(({ label, value }) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function formatTestStatus(status: ApplicationSetupStatus): string {
  return status === "ready" ? t`Successful` : t`Pending`;
}

export function ProfileFacts({
  activeTokens,
  lastSent,
  smtpHost,
  status,
}: {
  activeTokens: number;
  lastSent: string;
  smtpHost: string | undefined;
  status: ApplicationSetupStatus;
}): React.JSX.Element {
  return (
    <ApplicationFacts
      facts={[
        { label: t`SMTP`, value: smtpHost ?? t`SMTP missing` },
        { label: t`Active API tokens`, value: activeTokens },
        { label: t`Last sent`, value: lastSent },
        { label: t`Dashboard test`, value: formatTestStatus(status) },
      ]}
    />
  );
}
