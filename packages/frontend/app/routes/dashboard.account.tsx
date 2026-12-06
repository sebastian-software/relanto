import { t } from "@palamedes/core/macro";
import { Form, useLocation, useRouteLoaderData } from "react-router";

import type { loader } from "../root";

import { accountActions, accountButton, brand, brandMark } from "./dashboard.layout.css";

export function RelantoBrand(): React.JSX.Element {
  return (
    <span className={brand}>
      <span aria-hidden="true" className={brandMark} />
      Relanto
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
