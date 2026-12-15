import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const checker = fileURLToPath(new URL("./smoke-test-imports.mjs", import.meta.url));

const login = "/login";
const entry = "/assets/entry.js";
const child = "/assets/child.js";
const replacement = "/assets/replacement.js";
const javascript = "text/javascript; charset=utf-8";
const validModule = [200, { "content-type": javascript }, "export const ready = true;"];

test("the login smoke test checks transitive modules while health stays green", async (t) => {
  const requests = [];
  const routes = new Map([
    ["/health", [200, { "content-type": "application/json" }, '{"status":"healthy"}']],
    [
      login,
      [200, { "content-type": "text/html" }, `<script type="module" src="${entry}"></script>`],
    ],
    [entry, [200, { "content-type": javascript }, 'import "./child.js";']],
    [replacement, validModule],
  ]);
  const server = createServer((request, response) => {
    requests.push(request.url);
    const [status, headers, body] = routes.get(request.url) ?? [404, {}, "Not found"];
    response.writeHead(status, headers).end(body);
  });
  server.listen(0, "127.0.0.1");
  t.after(
    () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  );
  await once(server, "listening");

  const base = `http://127.0.0.1:${server.address().port}`;
  const checkLogin = () =>
    run(
      process.execPath,
      ["--experimental-vm-modules", "--disable-warning=ExperimentalWarning", checker, base + login],
      { timeout: 15_000 },
    );

  await t.test("accepts an intact login import chain", async () => {
    routes.set(child, validModule);
    const { stdout } = await checkLogin();
    assert.match(stdout, /2 lokale JavaScript-Module geprüft/);
    assert.deepEqual(requests.splice(0), [login, entry, child]);
  });

  const failures = [
    ["missing transitive module", [404, {}, "Not found"], /HTTP 404/],
    [
      "HTML returned in place of JavaScript",
      [200, { "content-type": "text/html" }, "<p>Not JavaScript</p>"],
      /ungültiger JavaScript-MIME-Typ text\/html/,
    ],
    ["redirect to an otherwise valid module", [302, { location: replacement }, ""], /HTTP 302/],
    [
      "malformed JavaScript",
      [200, { "content-type": javascript }, "export const = ;"],
      /JavaScript konnte nicht geparst werden/,
    ],
  ];

  for (const [title, childResponse, diagnostic] of failures) {
    await t.test(`rejects ${title}`, async () => {
      routes.set(child, childResponse);
      const health = await fetch(base + "/health");
      assert.equal(health.status, 200);
      await health.text();

      await assert.rejects(checkLogin(), (error) => {
        assert.equal(error.code, 1);
        assert.ok(error.stderr.includes(`${base}${child} (importiert von ${base}${entry})`));
        assert.match(error.stderr, diagnostic);
        return true;
      });
      assert.deepEqual(requests.splice(0), ["/health", login, entry, child]);
    });
  }
});
