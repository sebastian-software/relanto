import { resolveLocaleFromRequest } from "../lib/i18n/detectLocale.server";
import { requireSystemAdminUser } from "../lib/server/auth.server";
import { ensureRuntimeStarted } from "../lib/server/bootstrap.server";

export async function loadDashboardContext(request: Request) {
  ensureRuntimeStarted();
  const user = await requireSystemAdminUser(request);
  const locale = resolveLocaleFromRequest(request);
  return { locale, user };
}
