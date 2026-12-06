import { t } from "@palamedes/core/macro";
import { Link, NavLink, Outlet, useLoaderData, useRouteLoaderData } from "react-router";

import type { loader as rootLoader } from "../root";

import { requireSystemAdminUser } from "../lib/server/auth.server";
import { AccountControls, RelantoBrand } from "./dashboard.account";
import {
  account,
  content,
  frame,
  navGroup,
  navigation,
  navLabel,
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
          <div className={navGroup}>
            <p className={navLabel}>{t`Setup`}</p>
            <NavLink className={navLink} to="/owners">{t`Owners`}</NavLink>
            <NavLink className={navLink} to="/applications">{t`Applications`}</NavLink>
          </div>
          <div className={navGroup}>
            <p className={navLabel}>{t`Operations`}</p>
            <NavLink className={navLink} to="/jobs">{t`Jobs`}</NavLink>
            <NavLink className={navLink} to="/api-failures">{t`API failures`}</NavLink>
          </div>
        </nav>
        <div className={account}>
          <strong>{label}</strong>
          <AccountControls signedIn />
          {root ? <span>{root.buildLabel}</span> : null}
        </div>
      </aside>
      <main>
        <div className={content}>
          <Outlet />
        </div>
      </main>
    </div>
  );
}
