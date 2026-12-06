import http from "node:http";
import { readFile, realpath, stat } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createApi } from "./api.mjs";

const MIME = {
  ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".avif": "image/avif", ".ico": "image/x-icon",
  ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".otf": "font/otf",
};
const PUBLIC_ROOT_FILES = new Set([
  "index.html", "admin.html", "app.js", "admin.js", "styles.css", "admin.css",
  "data.js", "services.js", "checkout-flow.mjs", "safe-html.mjs", "favicon.svg",
]);
const PUBLIC_ASSET_EXTENSIONS = new Set([
  ".avif", ".gif", ".ico", ".jpeg", ".jpg", ".otf", ".png", ".svg", ".ttf", ".webp", ".woff", ".woff2",
]);

async function resolvePublicFile(staticRoot, encodedPathname) {
  let pathname;
  try { pathname = decodeURIComponent(encodedPathname); }
  catch { return { status: 400 }; }
  if (!pathname.startsWith("/") || pathname.includes("\0") || pathname.includes("\\") || pathname.includes("%")) return { status: 403 };
  const segments = pathname.slice(1).split("/").filter(Boolean);
  if (segments.some((part) => part === "." || part === "..")) return { status: 403 };
  if (segments.some((part) => part.startsWith("."))) return { status: 404 };
  if (!segments.length) segments.push("index.html");

  const isRootFile = segments.length === 1 && PUBLIC_ROOT_FILES.has(segments[0]);
  const isAsset = segments.length >= 2 && segments[0] === "assets" &&
    segments.slice(1, -1).every((part) => !part.includes(".")) &&
    PUBLIC_ASSET_EXTENSIONS.has(extname(segments.at(-1)).toLowerCase());
  if (!isRootFile && !isAsset) return { status: 404 };

  try {
    const rootPath = await realpath(staticRoot);
    const candidate = await realpath(resolve(staticRoot, ...segments));
    if (!candidate.startsWith(rootPath + sep)) return { status: 404 };
    if (isAsset) {
      const assetsRoot = await realpath(resolve(staticRoot, "assets"));
      if (!assetsRoot.startsWith(rootPath + sep) || !candidate.startsWith(assetsRoot + sep)) return { status: 404 };
    }
    if (!(await stat(candidate)).isFile()) return { status: 404 };
    return { path: candidate };
  } catch (error) {
    return { status: error.code === "ENOENT" ? 404 : 500 };
  }
}

export async function loadDotEnv(env = process.env, path = resolve(process.cwd(), ".env")) {
  let contents;
  try { contents = await readFile(path, "utf8"); } catch (error) { if (error.code === "ENOENT") return env; throw error; }
  for (const line of contents.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!match || Object.hasOwn(env, match[1])) continue;
    let value = match[2];
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/, "");
    env[match[1]] = value;
  }
  return env;
}

export function createTezlyServer({ root = process.cwd(), env = process.env, fetchImpl = fetch, logger = console } = {}) {
  const staticRoot = resolve(root);
  const handleApi = createApi({ env, fetchImpl, logger });
  return http.createServer(async (req, res) => {
    const headers = {
      "x-content-type-options": "nosniff",
      "referrer-policy": "strict-origin-when-cross-origin",
      "permissions-policy": "geolocation=(self)",
      "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
    };
    for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
    let url;
    try { url = new URL(req.url, "http://localhost"); }
    catch { res.writeHead(400).end("Bad Request"); return; }
    if (url.pathname.startsWith("/api/")) {
      const handled = await handleApi(req, res, url);
      if (!handled && !res.headersSent) { res.writeHead(404, { "content-type": "application/json; charset=utf-8" }).end(JSON.stringify({ error: { code: "not_found", message: "API route not found." } })); }
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405, { allow: "GET, HEAD" }).end("Method Not Allowed"); return; }
    const publicFile = await resolvePublicFile(staticRoot, url.pathname);
    if (!publicFile.path) {
      const status = publicFile.status ?? 404;
      res.writeHead(status, { "content-type": "text/plain; charset=utf-8" }).end(status === 403 ? "Forbidden" : status === 400 ? "Bad Request" : "Not found");
      return;
    }
    try {
      const body = await readFile(publicFile.path);
      res.writeHead(200, { "content-type": MIME[extname(publicFile.path).toLowerCase()] ?? "application/octet-stream", "cache-control": "no-store" });
      res.end(req.method === "HEAD" ? undefined : body);
    } catch (error) {
      res.writeHead(error.code === "ENOENT" ? 404 : 500, { "content-type": "text/plain; charset=utf-8" }).end(error.code === "ENOENT" ? "Not found" : "Server error");
    }
  });
}

await loadDotEnv();
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const configuredPort = process.env.PORT;
  const requestedPort = configuredPort === undefined || configuredPort.trim() === "" ? 4174 : Number(configuredPort);
  const port = Number.isInteger(requestedPort) && requestedPort >= 1 && requestedPort <= 65535 ? requestedPort : 4174;
  const server = createTezlyServer();
  server.listen(port, "127.0.0.1", () => console.log(`Tezly: http://127.0.0.1:${port}`));
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => server.close(() => process.exit(0)));
}
