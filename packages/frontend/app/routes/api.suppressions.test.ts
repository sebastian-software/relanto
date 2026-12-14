import { resetDatabase, suppressionSchema } from "@relanto/backend";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { action, loader } from "./api.suppressions";
import { action as remove } from "./api.suppressions.$suppressionId";

vi.mock("../lib/server/auth.server", () => ({
  async requireSystemAdminUser(request: Request) {
    if (request.headers.get("Cookie") !== "test-session") {
      throw new Error("No administrator session");
    }
    return Promise.resolve({ oidcSubject: "system" });
  },
}));

const origin = "https://relanto.example";
const url = `${origin}/api/v1/suppressions`;
let temporaryDirectory: string;

function createRequest(requestOrigin: string): Request {
  return new Request(url, {
    body: JSON.stringify({ email: "Recipient@EXAMPLE.com", reason: "Manual" }),
    headers: { "Content-Type": "application/json", Cookie: "test-session", Origin: requestOrigin },
    method: "POST",
  });
}

describe("recipient suppression management", () => {
  beforeEach(() => {
    temporaryDirectory = mkdtempSync(join(tmpdir(), "relanto-suppression-test-"));
    vi.stubEnv("MAILER_DB_PATH", join(temporaryDirectory, "mailer.sqlite"));
    vi.stubEnv("MAILER_SECRET_KEY", "suppression-test-secret-with-at-least-32-characters");
    vi.stubEnv("POCKET_ID_REDIRECT_URI", `${origin}/auth/callback`);
    resetDatabase();
  });

  afterEach(() => {
    resetDatabase();
    vi.unstubAllEnvs();
    rmSync(temporaryDirectory, { force: true, recursive: true });
  });

  it("uses only the administrator session and rejects cross-origin changes", async () => {
    const bearer = new Request(url, { headers: { Authorization: "Bearer token" } });
    expect((await loader({ request: bearer })).status).toBe(401);
    expect((await action({ request: createRequest("https://elsewhere.example") })).status).toBe(
      403,
    );
    const list = await loader({
      request: new Request(url, { headers: { Cookie: "test-session" } }),
    });
    await expect(list.json()).resolves.toStrictEqual({ entries: [], ok: true });
  });

  it("creates an entry idempotently and removes it by ID", async () => {
    const first = await action({ request: createRequest(origin) });
    const parsed: unknown = await first.json();
    expect(parsed).toMatchObject({
      entry: { email: "Recipient@example.com", reason: "Manual", source: "manual" },
      ok: true,
    });
    const repeated = await action({ request: createRequest(origin) });
    await expect(repeated.json()).resolves.toStrictEqual(parsed);

    const entry = suppressionSchema.parse(
      typeof parsed === "object" && parsed !== null ? Reflect.get(parsed, "entry") : undefined,
    );
    const removal = await remove({
      params: { suppressionId: entry.id },
      request: new Request(`${url}/${entry.id}`, {
        headers: { Cookie: "test-session", Origin: origin },
        method: "DELETE",
      }),
    });
    expect(removal.status).toBe(200);
    const after = await loader({
      request: new Request(url, { headers: { Cookie: "test-session" } }),
    });
    await expect(after.json()).resolves.toStrictEqual({ entries: [], ok: true });
  });
});
