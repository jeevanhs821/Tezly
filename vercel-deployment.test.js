import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildStaticSite } from "./scripts/build-vercel.mjs";
import { createApi } from "./api.mjs";
import { createNestedApiHandler } from "./api/nested.mjs";

test("Vercel static build includes storefront files and excludes private project files", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "tezly-vercel-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const name of ["index.html", "admin.html", "app.js", "admin.js", "styles.css", "admin.css", "data.js", "services.js", "checkout-flow.mjs", "safe-html.mjs", "favicon.svg"]) {
    await writeFile(join(root, name), `public:${name}`);
  }
  await writeFile(join(root, ".env"), "must never be copied");
  await writeFile(join(root, ".env.example"), "must never be copied");
  await writeFile(join(root, "api.mjs"), "server-only");
  await writeFile(join(root, "server.mjs"), "server-only");
  await writeFile(join(root, "package.json"), "private config");
  await writeFile(join(root, "regression.test.js"), "test-only");
  await mkdir(join(root, "supabase", "migrations"), { recursive: true });
  await writeFile(join(root, "supabase", "migrations", "private.sql"), "private");
  await mkdir(join(root, "assets", "icons"), { recursive: true });
  await writeFile(join(root, "assets", "icons", "mark.svg"), "<svg/>");
  await writeFile(join(root, "assets", "icons", "notes.txt"), "private-ish non-asset");

  const output = await buildStaticSite(root);
  for (const name of ["index.html", "admin.html", "app.js", "admin.js", "styles.css", "admin.css", "data.js", "services.js", "checkout-flow.mjs", "safe-html.mjs", "favicon.svg"]) {
    assert.ok((await readdir(output)).includes(name), `${name} should be public`);
  }
  assert.equal(await readFile(join(output, "assets", "icons", "mark.svg"), "utf8"), "<svg/>");
  await assert.rejects(readFile(join(output, ".env")), { code: "ENOENT" });
  await assert.rejects(readFile(join(output, ".env.example")), { code: "ENOENT" });
  await assert.rejects(readFile(join(output, "api.mjs")), { code: "ENOENT" });
  await assert.rejects(readFile(join(output, "server.mjs")), { code: "ENOENT" });
  await assert.rejects(readFile(join(output, "package.json")), { code: "ENOENT" });
  await assert.rejects(readFile(join(output, "regression.test.js")), { code: "ENOENT" });
  await assert.rejects(readFile(join(output, "supabase", "migrations", "private.sql")), { code: "ENOENT" });
  await assert.rejects(readFile(join(output, "assets", "icons", "notes.txt")), { code: "ENOENT" });
});

test("Vercel config selects static output while API source stays outside it", async () => {
  const config = JSON.parse(await readFile(new URL("./vercel.json", import.meta.url), "utf8"));
  assert.equal(config.framework, null);
  assert.equal(config.buildCommand, "npm run build:vercel");
  assert.equal(config.outputDirectory, "dist");
  assert.ok(config.rewrites.some((rule) => rule.source === "/api/:group/:segment" && rule.destination === "/api/nested?__path=:group/:segment"));
  assert.ok(config.rewrites.some((rule) => rule.source === "/api/:group/:segment/:path*" && rule.destination === "/api/nested?__path=:group/:segment/:path*"));
  const apiFunction = await readFile(new URL("./api/[...path].mjs", import.meta.url), "utf8");
  assert.ok(apiFunction.includes("createApi"));
  assert.match(apiFunction, /bodyParser:\s*false/);
});

test("nested Vercel API adapter dispatches auth routes and rejects malformed route forwarding", async (t) => {
  let upstreamCalls = 0;
  const handler = createNestedApiHandler({
    env: { SUPABASE_URL: "https://demo.supabase.co", SUPABASE_ANON_KEY: "public-anon" },
    fetchImpl: async () => { upstreamCalls++; return Response.json({}); },
  });
  const server = createServer((req, res) => handler(req, res));
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const session = await fetch(`${base}/api/nested?__path=auth%2Fsession`);
  assert.equal(session.status, 200);
  assert.deepEqual(await session.json(), { user: null });
  assert.equal(upstreamCalls, 0);
  const malformed = await fetch(`${base}/api/nested?__path=..%2Fapi.mjs`);
  assert.equal(malformed.status, 404);
  const trailingSlash = await fetch(`${base}/api/nested?__path=auth%2Fsession%2F`);
  assert.equal(trailingSlash.status, 200);
});

test("API same-origin checks respect Vercel HTTPS forwarding and reject foreign origins", async () => {
  const handler = createApi({ env: {} });
  async function request(origin) {
    const response = { status: 0, headers: {}, body: "", headersSent: false,
      writeHead(status, headers = {}) { this.status = status; Object.assign(this.headers, headers); this.headersSent = true; return this; },
      end(body = "") { this.body = String(body); this.headersSent = true; } };
    const req = { method: "POST", url: "/api/not-a-real-route", headers: {
      host: "tezly.vercel.app", "x-forwarded-proto": "https", origin,
    }, async *[Symbol.asyncIterator]() {} };
    await handler(req, response, new URL(req.url, "https://tezly.vercel.app"));
    return response;
  }
  assert.equal((await request("https://tezly.vercel.app")).status, 404);
  const foreign = await request("https://attacker.example");
  assert.equal(foreign.status, 403);
  assert.match(foreign.body, /csrf_rejected/);
});
