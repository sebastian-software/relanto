import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const { originalAppSessionSecret } = vi.hoisted(() => {
  const original = process.env.APP_SESSION_SECRET;
  process.env.APP_SESSION_SECRET = "test-session-secret-with-at-least-32-chars";
  return { originalAppSessionSecret: original };
});

const logApiFailureMock = vi.fn();

vi.mock("../lib/server/api-failure-log.server", async () => {
  const actual = await vi.importActual<typeof import("../lib/server/api-failure-log.server")>(
    "../lib/server/api-failure-log.server",
  );

  return {
    ...actual,
    logApiFailure: logApiFailureMock,
  };
});

vi.mock("../lib/server/bootstrap.server", () => ({
  ensureRuntimeStarted: () => undefined,
}));

describe("framework 405 gap closed via logged method_not_allowed", () => {
  beforeEach(() => {
    vi.resetModules();
    logApiFailureMock.mockReset();
  });

  afterAll(() => {
    process.env.APP_SESSION_SECRET = originalAppSessionSecret;
  });

  it("logs a 405 with { ok: false } for POST on a loader-only route", async () => {
    const { action } = await import("./api.config");

    const response = await action({
      request: new Request("http://localhost/api/v1/config", { method: "POST" }),
    });

    expect(response.status).toBe(405);
    await expect(response.json()).resolves.toMatchObject({ ok: false });
    expect(logApiFailureMock).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "POST",
        path: "/api/v1/config",
        reasonCategory: "method_not_allowed",
        status: 405,
      }),
    );
  });

  const scheduleRoutes = [
    ["schedule", "PATCH", ["GET", "POST", "PUT", "DELETE"]],
    ["cancel", "POST", ["GET", "PATCH", "PUT", "DELETE"]],
  ] as const;

  async function callWithMethod(name: "cancel" | "schedule", method: string): Promise<Response> {
    const route =
      name === "schedule"
        ? await import("./api.jobs.$jobId.schedule")
        : await import("./api.jobs.$jobId.cancel");
    // A GET reaches the loader; every other verb reaches the action.
    const handler = method === "GET" ? route.loader : route.action;

    return handler({
      params: { jobId: "job_1" },
      request: new Request(`http://localhost/api/v1/jobs/job_1/${name}`, { method }),
    });
  }

  it.each(scheduleRoutes)(
    "answers the %s route (%s only) with a logged 405 JSON for a loader request and wrong action methods",
    async (name, _allowed, otherMethods) => {
      for (const method of otherMethods) {
        // eslint-disable-next-line no-await-in-loop -- Each method is asserted in turn.
        const response = await callWithMethod(name, method);

        expect(response.status).toBe(405);
        // eslint-disable-next-line no-await-in-loop -- Each method is asserted in turn.
        await expect(response.json()).resolves.toMatchObject({ ok: false });
        expect(logApiFailureMock).toHaveBeenLastCalledWith(
          expect.objectContaining({
            method,
            path: `/api/v1/jobs/job_1/${name}`,
            reasonCategory: "method_not_allowed",
            status: 405,
          }),
        );
      }
    },
  );

  it.each(scheduleRoutes)(
    "names the allowed method of the %s route (%s) in the Allow header",
    async (name, allowed, otherMethods) => {
      for (const method of otherMethods) {
        // eslint-disable-next-line no-await-in-loop -- Each method is asserted in turn.
        const response = await callWithMethod(name, method);

        expect(response.status).toBe(405);
        expect(response.headers.get("Allow")).toBe(allowed);
      }
    },
  );

  it("logs a 405 with { ok: false } for GET on an action-only route", async () => {
    const { loader } = await import("./api.send");

    const response = await loader({
      request: new Request("http://localhost/api/v1/send"),
    });

    expect(response.status).toBe(405);
    await expect(response.json()).resolves.toMatchObject({ ok: false });
    expect(logApiFailureMock).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "GET",
        path: "/api/v1/send",
        reasonCategory: "method_not_allowed",
        status: 405,
      }),
    );
  });
});
