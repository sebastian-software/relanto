import {
  type Application,
  getApplicationAdminById,
  getApplicationSetupStatus,
  getDashboardLastSent,
  listApplicationAdmins,
  listApplications,
} from "@relanto/backend";

export function requireApplicationGroup(groupId: string) {
  try {
    return getApplicationAdminById(groupId);
  } catch (error) {
    if (error instanceof Error && error.message === "Application admin not found") {
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- React Router verwendet Responses für HTTP-Fehler.
      throw new Response(null, { status: 404 });
    }
    throw error;
  }
}

export function profileSummary(profile: Application) {
  return {
    ...profile,
    lastSent: getDashboardLastSent(profile.id),
    status: getApplicationSetupStatus(profile.id),
  };
}

export function summarizeProfiles(
  profiles: Array<Pick<ReturnType<typeof profileSummary>, "lastSent" | "status">>,
) {
  let lastSent: string | undefined;
  let readyCount = 0;
  for (const profile of profiles) {
    if (profile.lastSent !== undefined && (lastSent === undefined || lastSent < profile.lastSent)) {
      lastSent = profile.lastSent;
    }
    if (profile.status === "ready" || profile.status === "test_pending") {
      readyCount += 1;
    }
  }
  if (profiles.length === 0) return { lastSent, readiness: "empty" as const };
  return {
    lastSent,
    readiness: readyCount === profiles.length ? ("ready" as const) : ("incomplete" as const),
  };
}

export function listApplicationGroups() {
  const profilesByGroup = new Map<string, ReturnType<typeof profileSummary>[]>();
  for (const profile of listApplications()) {
    const groupProfiles = profilesByGroup.get(profile.applicationAdminId);
    const summary = profileSummary(profile);
    if (groupProfiles) {
      groupProfiles.push(summary);
    } else {
      profilesByGroup.set(profile.applicationAdminId, [summary]);
    }
  }

  const groups = listApplicationAdmins().map((group) => {
    const profiles = profilesByGroup.get(group.id) ?? [];
    profilesByGroup.delete(group.id);
    return { ...group, ...summarizeProfiles(profiles), profiles, standalone: false };
  });
  const standalone = [...profilesByGroup.values()].flatMap((profiles) =>
    profiles.map((profile) => ({
      ...profile,
      ...summarizeProfiles([profile]),
      profiles: [profile],
      standalone: true,
    })),
  );

  return [...groups, ...standalone];
}
