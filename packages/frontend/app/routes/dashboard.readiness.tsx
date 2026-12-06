import type { ApplicationSetupStatus } from "@relanto/backend";

import { t } from "@palamedes/core/macro";

import { dot, dots, readiness } from "./dashboard.layout.css";

export function getReadinessLabel(status: ApplicationSetupStatus): string {
  switch (status) {
    case "ready":
      return t`Ready`;
    case "smtp_missing":
      return t`SMTP missing`;
    case "smtp_unverified":
      return t`SMTP verification pending`;
    case "test_pending":
      return t`Test email pending`;
    case "token_missing":
      return t`Send token missing`;
  }
}

const completedSteps: Record<ApplicationSetupStatus, number> = {
  ready: 4,
  smtp_missing: 1,
  smtp_unverified: 1,
  test_pending: 3,
  token_missing: 2,
};

export function Readiness({ status }: { status: ApplicationSetupStatus }): React.JSX.Element {
  return (
    <span className={readiness}>
      <span aria-hidden="true" className={dots}>
        {[0, 1, 2, 3].map((step) => (
          <span className={dot} data-done={step < completedSteps[status]} key={step} />
        ))}
      </span>
      {getReadinessLabel(status)}
    </span>
  );
}
