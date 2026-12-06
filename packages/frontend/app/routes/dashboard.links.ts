function dashboardHref(path: string, values: Record<string, string | undefined>): string {
  const parameters = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined && value.length > 0) parameters.set(key, value);
  }
  const query = parameters.toString();
  return query ? `${path}?${query}` : path;
}

export function applicationHref(id: string): string {
  return `/applications/${encodeURIComponent(id)}`;
}

export function setupHref(values: { applicationId?: string; draftId?: string } = {}): string {
  return dashboardHref("/applications/setup", values);
}

export function jobsHref(
  values: {
    applicationId?: string;
    before?: string;
    status?: string;
  } = {},
): string {
  return dashboardHref("/jobs", values);
}
