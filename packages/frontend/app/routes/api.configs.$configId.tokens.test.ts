/* eslint-disable @typescript-eslint/no-unsafe-type-assertion, vitest/require-top-level-describe -- HTTP-level tests drive the real route handler against a temporary SQLite database; JSON bodies are asserted untyped, and the database hooks apply to every describe block in this file. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.APP_SESSION_SECRET = "test-session-secret-with-at-least-32-chars";
});

vi.mock("../lib/server/bootstrap.server", () => ({
  ensureRuntimeStarted: () => undefined,
}));

import {
  createApplication,
  createApplicationAdmin,
  createApplicationAdminToken,
  issueClientAccessToken,
  resetDatabase,
  upsertSmtpConfig,
} from "@relanto/backend";

// Fixture-only access to backend internals that the package entry point does not export.
// The relative path resolves to the very module instances `@relanto/backend` uses.
import { getDatabase } from "../../../backend/src/db";
import { commitSession, getSession } from "../lib/server/session.server";
import * as tokensRoute from "./api.configs.$configId.tokens";

const MISMATCH_MESSAGE =
  "principalId must identify the application or application admin that owns the SMTP config";
const retention = {
  retainAttachmentsDays: 30,
  retainErrorDetailsDays: 30,
  retainFailedJobsDays: 30,
  retainSentJobsDays: 30,
};

type Json = Record<string, any>;
type Fixture = ReturnType<typeof createFixture>;
type Credential = "applicationAdmin" | "systemAdmin";

let tempDir = "";

function createOwner(label: string) {
  const admin = createApplicationAdmin("system-admin-1", "systemAdmin", {
    label: `Admin ${label}`,
  });
  const application = createApplication("system-admin-1", "systemAdmin", {
    applicationAdminId: admin.id,
    label: `App ${label}`,
  });
  const config = upsertSmtpConfig(admin.id, "applicationAdmin", {
    applicationId: application.id,
    connectionTimeoutMs: 10_000,
    defaultFromAddress: "sender@example.com",
    greetingTimeoutMs: 10_000,
    host: "smtp.example.com",
    minTlsVersion: "TLSv1.2",
    name: `SMTP ${label}`,
    password: "secret",
    port: 587,
    requireTls: true,
    secure: false,
    sendRateLimitPerMinute: 1000,
    socketTimeoutMs: 20_000,
    username: "mailer@example.com",
  });

  return { admin, application, config };
}

function createFixture() {
  const own = createOwner("own");
  const foreign = createOwner("foreign");
  const manager = createApplicationAdminToken("system-admin-1", "systemAdmin", {
    ...retention,
    applicationAdminId: own.admin.id,
    label: "Manager",
    scopes: ["manageTokens"],
  });

  return { foreign, manager, own };
}

async function authHeaders(
  fixture: Fixture,
  credential: Credential,
): Promise<Record<string, string>> {
  if (credential === "applicationAdmin") {
    const { accessToken } = issueClientAccessToken({
      clientId: fixture.manager.clientId,
      clientSecret: fixture.manager.clientSecret,
    });

    return { authorization: `Bearer ${accessToken}` };
  }

  const session = await getSession();

  session.set("systemAdminUser", { groups: [], label: "Admin", oidcSubject: "sys-1" });

  return { cookie: (await commitSession(session)).split(";")[0] };
}

// `principalId: undefined` is dropped by JSON.stringify, which models a missing field.
async function createConfigToken(
  fixture: Fixture,
  {
    configId,
    credential,
    principalId,
  }: { configId: string; credential: Credential; principalId: unknown },
): Promise<{ body: Json; status: number }> {
  const response = await tokensRoute.action({
    params: { configId },
    request: new Request(`http://localhost/api/v1/configs/${configId}/tokens`, {
      body: JSON.stringify({
        ...retention,
        label: "Created",
        principalId,
        scopes: ["readStatus"],
      }),
      headers: {
        ...(await authHeaders(fixture, credential)),
        "content-type": "application/json",
      },
      method: "POST",
    }),
  });

  return { body: (await response.json()) as Json, status: response.status };
}

function tokenRowCounts(): unknown {
  return getDatabase()
    .prepare(
      `SELECT
        (SELECT COUNT(*) FROM application_tokens) AS application,
        (SELECT COUNT(*) FROM application_admin_tokens) AS applicationAdmin`,
    )
    .get();
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "relanto-config-token-routes-test-"));
  process.env.MAILER_DB_PATH = join(tempDir, "mailer.sqlite");
  process.env.MAILER_SECRET_KEY = "test-mailer-secret-with-at-least-32-chars";
  resetDatabase();
});

afterEach(() => {
  resetDatabase();
  delete process.env.MAILER_DB_PATH;
  delete process.env.MAILER_SECRET_KEY;
  rmSync(tempDir, { force: true, recursive: true });
});

describe.each(["systemAdmin", "applicationAdmin"] as const)(
  "POST /api/v1/configs/:configId/tokens as %s",
  (credential) => {
    it.each([
      ["an unknown principalId", () => "app_unknown"],
      ["an application not owning the config", (f: Fixture) => f.foreign.application.id],
      ["an application admin not owning its application", (f: Fixture) => f.foreign.admin.id],
    ])("rejects %s with 400", async (_name, principalId) => {
      const fixture = createFixture();
      const before = tokenRowCounts();

      const { body, status } = await createConfigToken(fixture, {
        configId: fixture.own.config.id,
        credential,
        principalId: principalId(fixture),
      });

      expect(status).toBe(400);
      expect(body).toStrictEqual({ error: MISMATCH_MESSAGE, ok: false });
      expect(tokenRowCounts()).toStrictEqual(before);
    });

    it.each([
      ["missing", undefined],
      ["empty", ""],
      ["whitespace-only", "   "],
      ["numeric", 42],
      ["boolean", true],
      ["object", { id: "app" }],
      ["null", null],
    ])("rejects a %s principalId as a validation failure", async (_name, principalId) => {
      const fixture = createFixture();
      const before = tokenRowCounts();

      const { body, status } = await createConfigToken(fixture, {
        configId: fixture.own.config.id,
        credential,
        principalId,
      });

      expect(status).toBe(400);
      expect(body).toMatchObject({ error: "Validation failed", ok: false });
      expect(body.issues).toContainEqual(expect.objectContaining({ path: ["principalId"] }));
      expect(tokenRowCounts()).toStrictEqual(before);
    });

    it.each([
      ["application", "", "apptok_"],
      ["application", "  ", "apptok_"],
      ["admin", "", "admtok_"],
      ["admin", "  ", "admtok_"],
    ] as const)(
      "creates a token for the owning %s with padding '%s'",
      async (owner, padding, idPrefix) => {
        const fixture = createFixture();
        const principalId = fixture.own[owner].id;

        const { body, status } = await createConfigToken(fixture, {
          configId: fixture.own.config.id,
          credential,
          principalId: `${padding}${principalId}${padding}`,
        });

        expect(status).toBe(201);
        expect(body).toMatchObject({
          ok: true,
          token: {
            [owner === "application" ? "applicationId" : "applicationAdminId"]: principalId,
          },
        });
        expect(body.token.id).toStrictEqual(expect.stringMatching(`^${idPrefix}`));
      },
    );
  },
);

describe("POST /api/v1/configs/:configId/tokens config access", () => {
  it.each([
    ["a valid", (f: Fixture) => f.own.application.id],
    ["an unknown", () => "app_unknown"],
    ["a missing", () => undefined],
  ])("answers 404 for an unknown config with %s principalId", async (_name, principalId) => {
    const fixture = createFixture();
    const before = tokenRowCounts();

    const { body, status } = await createConfigToken(fixture, {
      configId: "cfg_unknown",
      credential: "systemAdmin",
      principalId: principalId(fixture),
    });

    expect(status).toBe(404);
    expect(body).toMatchObject({ error: "SMTP config not found", ok: false });
    expect(tokenRowCounts()).toStrictEqual(before);
  });

  it("answers 403 for a config of another application admin", async () => {
    const fixture = createFixture();
    const before = tokenRowCounts();

    const { body, status } = await createConfigToken(fixture, {
      configId: fixture.foreign.config.id,
      credential: "applicationAdmin",
      principalId: fixture.foreign.application.id,
    });

    expect(status).toBe(403);
    expect(body).toMatchObject({ ok: false });
    expect(tokenRowCounts()).toStrictEqual(before);
  });
});
