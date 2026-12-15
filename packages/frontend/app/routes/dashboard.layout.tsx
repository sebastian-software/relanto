import { t } from "@palamedes/core/macro";
import { Link, NavLink, Outlet, useLoaderData, useRouteLoaderData } from "react-router";

import type { loader as rootLoader } from "../root";

import { requireSystemAdminUser } from "../lib/server/auth.server";
import { AccountControls, RelantoBrand } from "./dashboard.account";
import {
  account,
  accountTitle,
  content,
  frame,
  navigation,
  navLink,
  sidebar,
} from "./dashboard.layout.css";

export async function loader({ request }: { request: Request }) {
  const user = await requireSystemAdminUser(request);
  return { label: user.label };
}

export default function DashboardLayout(): React.JSX.Element {
  const { label } = useLoaderData<typeof loader>();
  const root = useRouteLoaderData<typeof rootLoader>("root");

  return (
    <div className={frame}>
      <aside className={sidebar}>
        <Link to="/">
          <RelantoBrand />
        </Link>
        <nav aria-label={t`Administration`} className={navigation}>
          <NavLink className={navLink} end to="/">{t`Overview`}</NavLink>
          <NavLink className={navLink} to="/applications">{t`Applications`}</NavLink>
          <NavLink className={navLink} to="/jobs">{t`Delivery jobs`}</NavLink>
          <NavLink className={navLink} to="/suppressions">{t`Recipient suppressions`}</NavLink>
          <NavLink className={navLink} to="/api-failures">{t`API failures`}</NavLink>
        </nav>
        <section aria-labelledby="dashboard-account-title" className={account}>
          <h2 className={accountTitle} id="dashboard-account-title">{t`Account`}</h2>
          <div>
            <strong>{label}</strong>
            {root ? <span>{root.buildLabel}</span> : null}
          </div>
          <AccountControls signedIn />
        </section>
      </aside>
      <main>
        <div className={content}>
          <Outlet />
        </div>
      </main>
    </div>
  );
}
