import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { escapeHtml } from "./safe-html.mjs";

test("storefront escapes product and category emoji while preserving normal emoji", async () => {
  assert.equal(escapeHtml("🥭"), "🥭");
  assert.equal(escapeHtml("<img src=x onerror=alert(1)>"), "&lt;img src=x onerror=alert(1)&gt;");
  const app = await readFile(new URL("./app.js", import.meta.url), "utf8");
  assert.match(app, /<span class="product-emoji"[^>]*>\$\{esc\(p\.emoji \|\| "🛒"\)\}<\/span>/);
  assert.match(app, /<div class="cart-thumb">\$\{esc\(p\.emoji \|\| "🛒"\)\}<\/div>/);
  assert.match(app, /esc\(c\.emoji \|\| "🛒"\)/);
});
