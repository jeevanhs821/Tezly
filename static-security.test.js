import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTezlyServer } from "./server.mjs";

test("static server serves only intended storefront files and public assets", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "tezly-static-security-"));
  await mkdir(join(root, "assets"));
  const files = {
    "index.html": "<main>storefront</main>", "admin.html": "<main>admin</main>", "app.js": "export {};",
    "admin.js": "export {};", "styles.css": "body{}", "admin.css": "body{}", "data.js": "export {};",
    "services.js": "export {};", "checkout-flow.mjs": "export {};", "favicon.svg": "<svg></svg>",
    "assets/store.webp": "public image",
    ".env": "PRIVATE_MARKER=synthetic-only", ".env.local": "PRIVATE_MARKER=synthetic-only",
    ".git/config": "PRIVATE_MARKER=synthetic-only", "node_modules/private-package/index.js": "PRIVATE_MARKER=synthetic-only",
    "supabase/config.toml": "PRIVATE_MARKER=synthetic-only", "supabase/migrations/0001.sql": "PRIVATE_MARKER=synthetic-only",
    "package.json": "PRIVATE_MARKER=synthetic-only", "api.mjs": "PRIVATE_MARKER=synthetic-only",
    "server.mjs": "PRIVATE_MARKER=synthetic-only", "backup.sql": "PRIVATE_MARKER=synthetic-only",
    "debug.log": "PRIVATE_MARKER=synthetic-only", "signing-key.pem": "PRIVATE_MARKER=synthetic-only",
  };
  for (const [name, contents] of Object.entries(files)) {
    const path = join(root, name);
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, contents);
  }

  const server = createTezlyServer({ root, env: {}, fetchImpl: async () => new Response("{}") });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  for (const path of ["/", "/index.html", "/admin.html", "/app.js", "/admin.js", "/styles.css", "/admin.css", "/data.js", "/services.js", "/checkout-flow.mjs", "/favicon.svg", "/assets/store.webp"]) {
    const response = await fetch(`${base}${path}`);
    assert.equal(response.status, 200, `${path} should be publicly available`);
  }

  for (const path of ["/.env", "/.env.local", "/.git/config", "/node_modules/private-package/index.js", "/supabase/config.toml", "/supabase/migrations/0001.sql", "/package.json", "/api.mjs", "/server.mjs", "/backup.sql", "/debug.log", "/signing-key.pem", "/assets/private.js", "/assets/.hidden.png"]) {
    const response = await fetch(`${base}${path}`);
    const body = await response.text();
    assert.equal(response.status, 404, `${path} should be denied`);
    assert.equal(body.includes("PRIVATE_MARKER"), false, `${path} must not expose file contents`);
  }

  for (const path of ["/../.env", "/..%2f.env", "/%252e%252e/.env", "/assets/%2e%2e/.env"]) {
    const response = await fetch(`${base}${path}`);
    assert.ok([400, 403, 404].includes(response.status), `${path} should be safely rejected`);
    assert.equal((await response.text()).includes("PRIVATE_MARKER"), false);
  }
});
