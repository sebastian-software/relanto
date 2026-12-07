import type { DashboardSetupStep } from "@relanto/backend";

import { t } from "@palamedes/core/macro";

function stepLabels(): Record<DashboardSetupStep, string> {
  return {
    application: t`Application`,
    owner: t`Owners`,
    smtp: "SMTP",
    test: t`Test mail`,
    token: t`Token`,
  };
}

export function WizardProgress({
  current,
  reached,
  visible,
}: {
  current: DashboardSetupStep;
  reached: DashboardSetupStep;
  visible: readonly DashboardSetupStep[];
}): React.JSX.Element {
  const labels = stepLabels();
  return (
    <ol aria-label={t`Setup steps`} className="setup-wizard__steps">
      {visible.map((step, index) => (
        <li aria-current={step === current ? "step" : undefined} key={step}>
          <span aria-hidden="true">{index < visible.indexOf(reached) ? "✓" : index + 1}</span>
          {labels[step]}
        </li>
      ))}
    </ol>
  );
}
