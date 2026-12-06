export class ServiceError extends Error {
  constructor(message, status = 502, code = "upstream_error") {
    super(message);
    this.name = "ServiceError";
    this.status = status;
    this.code = code;
  }
}

export function readSupabaseConfig(env = process.env) {
  const url = String(env.SUPABASE_URL ?? env.NEXT_PUBLIC_SUPABASE_URL ?? "").trim().replace(/\/$/, "");
  const anonKey = String(env.SUPABASE_ANON_KEY ?? env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? "").trim();
  if (!url || !anonKey) return null;
  let parsed;
  try { parsed = new URL(url); } catch { throw new ServiceError("Supabase URL is invalid.", 500, "server_configuration"); }
  if (!(["https:", "http:"].includes(parsed.protocol) && (parsed.protocol === "https:" || ["localhost", "127.0.0.1"].includes(parsed.hostname)) && !parsed.username && !parsed.password)) {
    throw new ServiceError("Supabase URL must use HTTPS (HTTP is allowed for local Supabase only).", 500, "server_configuration");
  }
  return { url, anonKey };
}

export function createSupabaseHttp({ env = process.env, fetchImpl = fetch } = {}) {
  const config = readSupabaseConfig(env);
  async function request(path, { method = "GET", token, serviceRole = false, body, headers = {} } = {}) {
    if (!config) throw new ServiceError("Supabase is not configured. Copy .env.example to .env and add your project URL and anon key.", 503, "backend_not_configured");
    const serviceKey = String(env.SUPABASE_SERVICE_ROLE_KEY ?? "").trim();
    if (serviceRole && !serviceKey) throw new ServiceError("Webhook verification is not configured.", 503, "webhook_not_configured");
    const key = serviceRole ? serviceKey : config.anonKey;
    const response = await fetchImpl(`${config.url}${path.startsWith("/") ? path : `/${path}`}`, {
      method,
      headers: {
        apikey: key,
        authorization: `Bearer ${serviceRole ? serviceKey : token || config.anonKey}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    let data = null;
    if (text) { try { data = JSON.parse(text); } catch { data = text; } }
    if (!response.ok) {
      const message = typeof data?.message === "string" ? data.message : typeof data?.msg === "string" ? data.msg : "The data service could not complete the request.";
      const code = typeof data?.code === "string" ? data.code : "upstream_error";
      throw new ServiceError(message, response.status, code);
    }
    return { data, headers: response.headers, status: response.status };
  }
  return {
    configured: Boolean(config),
    config,
    request,
    auth: (route, options = {}) => request(`/auth/v1/${route.replace(/^\//, "")}`, options),
    rest: (route, options = {}) => request(`/rest/v1/${route.replace(/^\//, "")}`, options),
    rpc: (name, args, options = {}) => request(`/rest/v1/rpc/${encodeURIComponent(name)}`, { ...options, method: "POST", body: args }),
  };
}
