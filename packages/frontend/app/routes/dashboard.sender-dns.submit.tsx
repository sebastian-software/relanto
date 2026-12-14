import { buttonVariants } from "./dashboard.css";
import { pendingButton } from "./dashboard.sender-dns.css";

type SubmitHandler = NonNullable<React.ComponentProps<"form">["onSubmit"]>;

// Verhindert eine Anfrage, ohne dem Button per `disabled` den Fokus zu nehmen.
export function guardSubmit(blocked: boolean, onAccepted: () => void): SubmitHandler {
  return (event) => {
    if (blocked) {
      event.preventDefault();
      return;
    }
    onAccepted();
  };
}

/**
 * Absende-Button der DNS-Formulare.
 *
 * `unavailable` sperrt nur per ARIA. Der Button bleibt fokussierbar, und
 * `describedBy` verweist auf den Grund. Das Formular blockiert die Anfrage
 * selbst über `guardSubmit`.
 */
export function SubmitButton({
  describedBy,
  disabled = false,
  label,
  pending,
  pendingLabel,
  unavailable = false,
  variant,
}: {
  describedBy?: string;
  disabled?: boolean;
  label: string;
  pending: boolean;
  pendingLabel: string;
  unavailable?: boolean;
  variant: "primary" | "secondary";
}): React.JSX.Element {
  return (
    <button
      aria-describedby={describedBy}
      aria-disabled={pending || unavailable || undefined}
      className={`${buttonVariants[variant]} ${pendingButton}`}
      disabled={disabled}
      type="submit"
    >
      {pending ? pendingLabel : label}
    </button>
  );
}
