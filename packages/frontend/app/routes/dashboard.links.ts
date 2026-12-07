function dashboardHref(path: string, values: Record<string, string | undefined>): string {
  const parameters = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined && value.length > 0) parameters.set(key, value);
  }
  const query = parameters.toString();
  return query ? `${path}?${query}` : path;
}

export type ApplicationSection =
  | "api-tokens"
  | "jobs"
  | "management-tokens"
  | "overview"
  | "profiles"
  | "smtp";

type ApplicationListFilters = {
  ownerId?: string;
  q?: string;
  readiness?: string;
};

export function applicationListFilters(search: URLSearchParams): ApplicationListFilters {
  return {
    ownerId: search.get("ownerId") ?? undefined,
    q: search.get("q") ?? undefined,
    readiness: search.get("readiness") ?? undefined,
  };
}

export function applicationListHref(filters: ApplicationListFilters = {}): string {
  return dashboardHref("/applications", filters);
}

export function applicationHref(
  id: string,
  section?: ApplicationSection,
  filters?: ApplicationListFilters,
): string {
  return dashboardHref(`/applications/${encodeURIComponent(id)}`, { ...filters, section });
}

export function applicationGroupHref(
  id: string,
  section?: ApplicationSection,
  filters?: ApplicationListFilters,
): string {
  return dashboardHref(`/applications/group/${encodeURIComponent(id)}`, { ...filters, section });
}

export function applicationCreateHref(filters: ApplicationListFilters = {}): string {
  return dashboardHref("/applications/new", filters);
}

export function profileCreateHref(groupId: string, filters: ApplicationListFilters = {}): string {
  return dashboardHref(`${applicationGroupHref(groupId)}/profiles/new`, filters);
}

export function setupHref(values: { applicationId?: string; draftId?: string } = {}): string {
  return dashboardHref("/applications/setup", values);
}

export function jobsHref(
  values: {
    applicationId?: string;
    before?: string;
    groupId?: string;
    jobId?: string;
    sentThrough?: string;
    status?: string;
  } = {},
): string {
  return dashboardHref("/jobs", values);
}
