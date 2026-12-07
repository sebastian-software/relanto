import { t } from "@palamedes/core/macro";
import { Form, useLocation, useRouteLoaderData } from "react-router";

import type { loader } from "../root";

import {
  accountActions,
  accountButton,
  brand,
  brandMark,
  brandSubtitle,
} from "./dashboard.layout.css";

export function RelantoBrand(): React.JSX.Element {
  return (
    <span className={brand}>
      <svg
        aria-hidden="true"
        className={brandMark}
        fill="none"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="2.5"
        viewBox="0 0 40 36"
      >
        <path d="M26 23v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V10a2 2 0 0 1 2-2h19a2 2 0 0 1 2 2v3M4 10l10 8 11-9" />
        <path d="M20 18h17m-6-6 6 6-6 6" />
      </svg>
      <span>
        Relanto
        <span className={brandSubtitle}>{t`Email relay · HTTP → SMTP`}</span>
      </span>
    </span>
  );
}

export function AccountControls({ signedIn = false }: { signedIn?: boolean }): React.JSX.Element {
  const locale = useRouteLoaderData<typeof loader>("root")?.locale ?? "en";
  const { hash, pathname, search } = useLocation();

  return (
    <div className={accountActions}>
      <Form action="/set-locale" className={accountActions} method="post" reloadDocument>
        <input name="returnTo" type="hidden" value={`${pathname}${search}${hash}`} />
        {(["en", "de"] as const).map((entry) => (
          <button
            aria-current={entry === locale ? "true" : undefined}
            aria-label={entry === "en" ? "English" : "Deutsch"}
            className={accountButton}
            key={entry}
            lang={entry}
            name="locale"
            type="submit"
            value={entry}
          >
            {entry.toUpperCase()}
          </button>
        ))}
      </Form>
      {signedIn ? (
        <Form action="/logout" method="post">
          <button className={accountButton} type="submit">{t`Logout`}</button>
        </Form>
      ) : null}
    </div>
  );
}
