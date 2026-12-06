import { createApi } from "../api.mjs";

export const config = { api: { bodyParser: false } };

export function createNestedApiHandler(options = {}) {
  const handleApi = createApi(options);
  return async function nestedApi(req, res) {
    const host = req.headers.host || "127.0.0.1";
    const forwardedProto = String(req.headers["x-forwarded-proto"] ?? "https").split(",")[0].trim().toLowerCase();
    const protocol = forwardedProto === "http" ? "http" : "https";
    let url;
    try { url = new URL(req.url || "/api/nested", `${protocol}://${host}`); }
    catch {
      res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: { code: "bad_request", message: "Bad Request" } }));
      return;
    }

    const route = url.searchParams.get("__path")?.replace(/\/+$/, "");
    if (!route || !/^[a-z0-9-]+(?:\/[a-z0-9-]+)*$/i.test(route)) {
      res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: { code: "not_found", message: "API route not found." } }));
      return;
    }
    url.searchParams.delete("__path");
    url.pathname = `/api/${route}`;
    const handled = await handleApi(req, res, url);
    if (!handled && !res.headersSent) {
      res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: { code: "not_found", message: "API route not found." } }));
    }
  };
}

export default createNestedApiHandler();
