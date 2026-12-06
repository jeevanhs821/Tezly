import { createApi } from "../api.mjs";

export const config = { api: { bodyParser: false } };
const handleApi = createApi();

export default async function vercelApi(req, res) {
  const host = req.headers.host || "127.0.0.1";
  const forwardedProto = String(req.headers["x-forwarded-proto"] ?? "https").split(",")[0].trim().toLowerCase();
  const protocol = forwardedProto === "http" ? "http" : "https";
  let url;
  try { url = new URL(req.url || "/api/", `${protocol}://${host}`); }
  catch {
    res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
    res.end("Bad Request");
    return;
  }
  const handled = await handleApi(req, res, url);
  if (!handled && !res.headersSent) {
    res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: { code: "not_found", message: "API route not found." } }));
  }
}
