import { randomUUID, timingSafeEqual, createHmac } from "node:crypto";
import { categories as demoCategories, products as demoProducts } from "./data.js";
import { createSupabaseHttp, ServiceError } from "./supabase-http.mjs";

const ACCESS_COOKIE = "tezly_access";
const REFRESH_COOKIE = "tezly_refresh";
const MAX_BODY = 64 * 1024;
const safeUser = (user) => user ? ({ id: user.id, email: user.email, displayName: user.user_metadata?.display_name ?? null }) : null;
const integer = (value, min = 1, max = Number.MAX_SAFE_INTEGER) => value !== null && value !== undefined && !(typeof value === "string" && !value.trim()) && typeof value !== "boolean" && Number.isSafeInteger(Number(value)) && Number(value) >= min && Number(value) <= max ? Number(value) : null;
const isSafeProductEmoji = (value) => typeof value === "string" && Array.from(value).length <= 20 && !/[<>\u0000-\u001f\u007f]/u.test(value);
function isMissingTicketCategory(error) {
  const message=String(error?.message??"").toLowerCase();
  return error?.status===400&&((error.code==="42703"&&message.includes("support_tickets.category"))||(error.code==="PGRST204"&&message.includes("category")&&message.includes("column")));
}
function mapAdminTicket(row) {
  return {
    id:row?.id??null,
    order_id:row?.order_id??null,
    category:row?.category??null,
    message:row?.message??null,
    status:row?.status??null,
    created_at:row?.created_at??null,
  };
}

function cookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function cookie(name, value, maxAge, env) {
  const secure = env.NODE_ENV === "production" || String(env.APP_ORIGIN ?? "").startsWith("https://");
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
}
function setSession(res, session, env) {
  const headers = [cookie(ACCESS_COOKIE, session.access_token, Math.min(Number(session.expires_in) || 3600, 3600), env)];
  if (session.refresh_token) headers.push(cookie(REFRESH_COOKIE, session.refresh_token, 60 * 60 * 24 * 30, env));
  res.setHeader("set-cookie", headers);
}
function clearSession(res) {
  res.setHeader("set-cookie", [
    `${ACCESS_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
    `${REFRESH_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
  ]);
}
function json(res, status, data, extraHeaders = {}) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", ...extraHeaders });
  res.end(JSON.stringify(data));
}
function fail(res, status, code, message, requestId) { json(res, status, { error: { code, message, requestId } }); }
async function readBody(req) {
  const chunks = []; let length = 0;
  for await (const chunk of req) { length += chunk.length; if (length > MAX_BODY) throw new ServiceError("Request body is too large.", 413, "body_too_large"); chunks.push(chunk); }
  if (!length) return {};
  try { const value = JSON.parse(Buffer.concat(chunks).toString("utf8")); if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(); return value; }
  catch { throw new ServiceError("Request body must be a JSON object.", 400, "invalid_json"); }
}
function requestOrigin(req, env) {
  if (env.APP_ORIGIN) return new URL(env.APP_ORIGIN).origin;
  const forwardedProto = String(req.headers["x-forwarded-proto"] ?? "").split(",")[0].trim().toLowerCase();
  const protocol = forwardedProto === "https" || forwardedProto === "http" ? forwardedProto : "http";
  return new URL(`${protocol}://${req.headers.host || "127.0.0.1"}`).origin;
}
function sameOrigin(req, env) {
  const origin = req.headers.origin;
  const fetchSite = req.headers["sec-fetch-site"];
  if (fetchSite && !["same-origin", "same-site", "none"].includes(fetchSite)) return false;
  if (!origin) return true;
  try {
    return new URL(origin).origin === requestOrigin(req, env);
  } catch { return false; }
}
function money(paise) { return Number(paise || 0) / 100; }
function mapCategory(row) {
  const demo = demoCategories.find((item) => item.name.toLowerCase() === String(row.name ?? "").toLowerCase());
  return {
    ...row,
    sort_order: Number(row.sort ?? 0),
    active: true,
    tint: demo?.tint ?? "#eff8e8",
    hint: demo?.hint ?? "Shop everyday essentials",
  };
}
function mapProduct(row, storeId = null) {
  const p = row.products;
  const category = p?.categories;
  const inventory = Array.isArray(row.inventory) ? row.inventory : row.inventory ? [row.inventory] : [];
  const stockRow = storeId == null
    ? inventory[0]
    : inventory.find((item) => Number(item.store_id) === Number(storeId));
  if (!p || !category || !stockRow) return null;
  const tags = Array.isArray(p.tags) ? p.tags : typeof p.tags === "string" ? p.tags.split(",") : [];
  return {
    id: Number(row.id), productId: Number(p.id), handle: String(p.id), name: p.name, brand: p.brand ?? "",
    description: p.description ?? "", unit: row.unit_label, price: Number(stockRow.price), mrp: Number(row.mrp),
    storeId: Number(stockRow.store_id),
    stock: Number(stockRow.stock), maxPerOrder: Number(stockRow.max_per_order), category: category.name,
    emoji: p.emoji ?? "🛒", badge: String(tags[0] ?? "").trim(),
  };
}
function decodeJsonRpc(data) { return Array.isArray(data) && data.length === 1 ? data[0] : data; }
function mapOrder(row) {
  if (!row) return null;
  const sourceBill = row.bill ?? {};
  const amount = (key, fallback = 0) => Number(sourceBill[key] ?? fallback);
  const lines = (row.lines ?? []).map((line) => ({
    id: Number(line.id ?? line.variant_id), name: line.name, brand: line.brand ?? "",
    unit: line.unit ?? line.unit_label, emoji: line.emoji, qty: Number(line.qty),
    price: Number(line.price ?? line.unit_price), lineTotal: Number(line.lineTotal ?? Number(line.price ?? line.unit_price) * Number(line.qty)),
  }));
  const paymentSessionStatus = row.payment_session_status;
  const status = row.status;
  return {
    id: String(row.id), orderNumber: String(row.id), placedAt: Date.parse(row.placed_at),
    status, paymentStatus: paymentSessionStatus === "paid" ? "paid" : paymentSessionStatus ?? "pending",
    paymentProvider: row.payment_mode === "stripe_test" ? "stripe" : "none",
    address: row.address_snapshot, location: row.address_snapshot?.area,
    etaMinutes: row.eta_minutes == null ? null : Number(row.eta_minutes), storeId: Number(row.store_id),
    cancelled: status === "cancelled",
    bill: {
      lines, itemsTotal: amount("items_total"), mrpTotal: amount("mrp_total"),
      savings: amount("savings", amount("mrp_total") - amount("items_total")),
      deliveryFee: amount("delivery_fee"), handlingFee: amount("handling_fee"),
      smallCartFee: amount("small_cart_fee"), surgeFee: amount("surge_fee"),
      tip: amount("tip"), donation: amount("donation"), grandTotal: amount("grand_total", Number(row.payment_amount ?? 0)),
    }, events: row.events ?? [],
  };
}
function isStripeTestConfigured(env) { return String(env.STRIPE_SECRET_KEY ?? "").startsWith("sk_test_") && Boolean(env.STRIPE_WEBHOOK_SECRET) && Boolean(env.SUPABASE_SERVICE_ROLE_KEY); }
async function readRawBody(req) {
  const chunks=[]; let length=0;
  for await (const chunk of req) { length+=chunk.length; if(length>1024*1024) throw new ServiceError("Webhook body is too large.",413,"body_too_large"); chunks.push(chunk); }
  return Buffer.concat(chunks);
}
async function confirmStripeSessionExpired(fetchImpl, secret, sessionId) {
  const endpoint=`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}`;
  const headers={authorization:`Bearer ${secret}`};
  const read=async()=>{
    const response=await fetchImpl(endpoint,{headers,signal:AbortSignal.timeout(12000)});
    const body=await response.json().catch(()=>({}));
    if(!response.ok||body.id!==sessionId||body.livemode!==false) throw new ServiceError("Stripe could not verify the payment session state.",502,"payment_session_unverified");
    return body;
  };
  let body=await read();
  if(body.status==="expired") return true;
  if(body.status!=="open") throw new ServiceError("The payment session is complete or cannot be expired; cancellation was not finalized.",409,"payment_session_not_expirable");
  const expired=await fetchImpl(`${endpoint}/expire`,{method:"POST",headers,signal:AbortSignal.timeout(12000)});
  const expiredBody=await expired.json().catch(()=>({}));
  if(expired.ok&&expiredBody.id===sessionId&&expiredBody.livemode===false&&expiredBody.status==="expired") return true;
  // A timeout or conflict response is not proof. Re-read Stripe and proceed only on confirmed expired state.
  body=await read();
  if(body.status==="expired") return true;
  throw new ServiceError("Stripe expiration was not confirmed; cancellation was not finalized.",409,"payment_expiration_unconfirmed");
}
function verifyStripeSignature(raw, header, secret, now = Date.now()) {
  if (typeof header !== "string" || header.length > 4096) return false;
  const parts = new Map();
  for (const item of header.split(",")) { const i=item.indexOf("="); if(i>0) { const key=item.slice(0,i); const value=item.slice(i+1); const list=parts.get(key)||[]; list.push(value); parts.set(key,list); } }
  const timestamp=Number(parts.get("t")?.[0]);
  if (!Number.isSafeInteger(timestamp) || Math.abs(Math.floor(now/1000)-timestamp)>300) return false;
  const expected=createHmac("sha256",secret).update(`${timestamp}.`).update(raw).digest();
  return (parts.get("v1")||[]).some((hex)=>{
    if(!/^[0-9a-f]{64}$/i.test(hex)) return false;
    const actual=Buffer.from(hex,"hex"); return actual.length===expected.length&&timingSafeEqual(actual,expected);
  });
}

export function createApi({ env = process.env, fetchImpl = fetch, demoMode = true, logger = console } = {}) {
  const db = createSupabaseHttp({ env, fetchImpl });
  const backendEnabled = db.configured;
  const adminUserIds = new Set(String(env.ADMIN_USER_IDS ?? "").split(",").map((id) => id.trim().toLowerCase()).filter(Boolean));

  async function sessionFor(req, res, refresh = true) {
    const jar = cookies(req);
    if (!jar[ACCESS_COOKIE]) return null;
    try {
      const result = await db.auth("user", { token: jar[ACCESS_COOKIE] });
      return { user: result.data, token: jar[ACCESS_COOKIE] };
    } catch (error) {
      if (!refresh || error.status !== 401 || !jar[REFRESH_COOKIE]) return null;
      try {
        const next = await db.auth("token?grant_type=refresh_token", { method: "POST", body: { refresh_token: jar[REFRESH_COOKIE] } });
        if (next.data?.access_token) setSession(res, next.data, env);
        return next.data?.user ? { user: next.data.user, token: next.data.access_token } : null;
      } catch { return null; }
    }
  }
  async function requireUser(req, res) {
    const session = await sessionFor(req, res);
    if (!session) throw new ServiceError("Sign in is required for this action.", 401, "unauthorized");
    return session;
  }
  async function requireAdmin(req, res) {
    const session = await requireUser(req, res);
    if (!adminUserIds.size) throw new ServiceError("Administrator access is not configured.", 503, "admin_not_configured");
    if (!String(env.SUPABASE_SERVICE_ROLE_KEY ?? "").trim()) throw new ServiceError("Administrator data access is not configured.", 503, "admin_not_configured");
    if (typeof session.user?.id !== "string" || !adminUserIds.has(session.user.id.toLowerCase())) throw new ServiceError("Administrator access is required.", 403, "forbidden");
    return session;
  }
  async function readCategories(token) {
    const q = new URLSearchParams({ select: "id,parent_id,name,slug,emoji,sort", order: "sort.asc" });
    const result = await db.rest(`/categories?${q}`, token ? { token } : {});
    return (result.data ?? []).map(mapCategory);
  }
  async function readProducts(storeId, options = {}) {
    const q = new URLSearchParams({
      select: "id,product_id,unit_label,mrp,products!inner(id,name,brand,description,emoji,tags,category_id,categories!inner(id,name,slug,emoji)),inventory!inner(store_id,price,stock,max_per_order)",
      "inventory.order": "store_id.asc", order: "id.asc", limit: "200",
    });
    if (storeId != null) q.set("inventory.store_id", `eq.${storeId}`);
    const variants = (await db.rest(`/variants?${q}`, options)).data ?? [];
    return variants.map((row) => mapProduct(row, storeId)).filter(Boolean);
  }
  async function getCart(session) {
    const result = await db.rpc("get_my_cart", {}, { token: session.token });
    const data = decodeJsonRpc(result.data) || {};
    return { storeId: data.store_id == null ? null : Number(data.store_id), lines: (data.lines || []).map((line) => ({ id: Number(line.id), qty: Number(line.quantity) })) };
  }
  async function route(req, res, url) {
    const method = req.method || "GET";
    const path = url.pathname;
    if (path === "/api/config" && method === "GET") return json(res, 200, {
      backendEnabled, paymentProvider: isStripeTestConfigured(env) ? "stripe_test" : "manual",
      mode: backendEnabled ? "supabase" : "demo",
    });
    if (path === "/api/health" && method === "GET") {
      if (!backendEnabled) return json(res, 200, { ok: true, mode: demoMode ? "demo" : "unconfigured", database: "not_configured" });
      try { await db.rest("/stores?select=id&limit=1"); return json(res, 200, { ok: true, mode: "supabase", database: "available" }); }
      catch { return json(res, 503, { ok: false, mode: "supabase", database: "unavailable" }); }
    }
    if(path==="/api/webhooks/stripe"&&method==="POST") {
      if(!backendEnabled||!isStripeTestConfigured(env)) throw new ServiceError("Stripe test webhook is not configured.",503,"payment_not_configured");
      const raw=await readRawBody(req);
      if(!verifyStripeSignature(raw,req.headers["stripe-signature"],env.STRIPE_WEBHOOK_SECRET)) throw new ServiceError("Stripe signature was not accepted.",400,"invalid_signature");
      let event; try { event=JSON.parse(raw.toString("utf8")); } catch { throw new ServiceError("Webhook payload was invalid.",400,"invalid_webhook"); }
      const session=event?.data?.object; const type=event?.type;
      if(event?.livemode===true||session?.livemode===true) throw new ServiceError("Live payment events are disabled.",400,"live_mode_blocked");
      const paid=["checkout.session.completed","checkout.session.async_payment_succeeded"].includes(type)&&session?.payment_status==="paid";
      const failureOrExpiration=["checkout.session.async_payment_failed","checkout.session.expired"].includes(type);
      const logWebhook=(outcome)=>logger.info?.("[stripe webhook]",JSON.stringify({eventId:typeof event?.id==="string"?event.id:"unknown",eventType:typeof type==="string"?type:"unknown",outcome}));
      if(!paid&&!failureOrExpiration) { logWebhook("ignored"); return json(res,200,{received:true,ignored:true}); }
      const paymentSessionId=typeof session?.metadata?.payment_session_id==="string"&&/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(session.metadata.payment_session_id)?session.metadata.payment_session_id:null;
      if(!paymentSessionId||session?.mode!=="payment") throw new ServiceError("Payment event did not match a payment session.",400,"order_mismatch");
      const sessionQ=new URLSearchParams({select:"id,order_id,amount,status,provider_session_id",id:`eq.${paymentSessionId}`,limit:"1"});
      const payment=(await db.rest(`/payment_sessions?${sessionQ}`,{serviceRole:true})).data?.[0];
      if(!payment||!payment.order_id||payment.provider_session_id!==session.id||session.client_reference_id!==String(payment.order_id)||session.currency!=="inr"||Number(session.amount_total)!==Math.round(Number(payment.amount)*100)) throw new ServiceError("Payment amount or session reference did not match.",400,"order_mismatch");
      const changed=await db.rpc("process_payment_session_event",{p_payment_session_id:paymentSessionId,p_event_type:type,p_provider_session_id:session.id,p_paid:paid},{serviceRole:true});
      const paymentResult=decodeJsonRpc(changed.data);
      const processed=Boolean(paymentResult?.applied);
      const releaseAnomaly=paid&&paymentResult?.status==="payment_succeeded_after_inventory_release";
      logWebhook(releaseAnomaly?"anomaly_payment_succeeded_after_inventory_release":processed?"processed":"ignored");
      return json(res,200,{received:true,processed,...(releaseAnomaly?{anomaly:true}:{})});
    }
    if (path.startsWith("/api/auth/")) {
      if (!backendEnabled) throw new ServiceError("Real sign-in is unavailable until Supabase is configured.", 503, "backend_not_configured");
      if (path === "/api/auth/signup" && method === "POST") {
        const body = await readBody(req);
        const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
        const password = typeof body.password === "string" ? body.password : "";
        const displayName = typeof body.displayName === "string" ? body.displayName.trim().slice(0, 100) : "";
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || password.length < 10 || password.length > 128) throw new ServiceError("Enter a valid email and a password with at least 10 characters.", 400, "validation_error");
        const result = await db.auth("signup", { method: "POST", body: { email, password, data: { display_name: displayName } } });
        if (result.data?.access_token) setSession(res, result.data, env);
        return json(res, result.data?.access_token ? 201 : 202, { user: safeUser(result.data?.user), requiresEmailConfirmation: !result.data?.access_token });
      }
      if (path === "/api/auth/login" && method === "POST") {
        const body = await readBody(req);
        if (typeof body.email !== "string" || typeof body.password !== "string" || body.password.length > 128) throw new ServiceError("Email and password are required.", 400, "validation_error");
        const result = await db.auth("token?grant_type=password", { method: "POST", body: { email: body.email.trim().toLowerCase(), password: body.password } });
        if (!result.data?.access_token || !result.data?.user) throw new ServiceError("Email or password was not accepted.", 401, "invalid_credentials");
        setSession(res, result.data, env);
        return json(res, 200, { user: safeUser(result.data.user) });
      }
      if (path === "/api/auth/session" && method === "GET") {
        const session = await sessionFor(req, res);
        return json(res, 200, { user: safeUser(session?.user) });
      }
      if (path === "/api/auth/logout" && method === "POST") {
        const jar = cookies(req);
        if (jar[ACCESS_COOKIE]) { try { await db.auth("logout", { method: "POST", token: jar[ACCESS_COOKIE] }); } catch { /* local cookies are still cleared */ } }
        clearSession(res);
        return json(res, 200, { ok: true });
      }
      throw new ServiceError("Authentication route not found.", 404, "not_found");
    }

    if (path === "/api/categories" && method === "GET") {
      if (!backendEnabled) return json(res, 200, demoCategories);
      return json(res, 200, await readCategories());
    }
    if (path === "/api/availability" && method === "GET") {
      const location = String(url.searchParams.get("location") ?? "").trim().toLowerCase().replace(/[^a-z0-9 -]/g, "").replace(/\s+/g, "-");
      if (!location) throw new ServiceError("Choose a delivery area.", 400, "validation_error");
      if (!backendEnabled) {
        const demo = ["gachibowli", "madhapur", "kondapur", "jubilee-hills"].includes(location);
        return json(res, 200, { serviceable: demo, storeId: demo ? `demo-${location}` : null, location: location.replaceAll("-", " "), etaMinutes: location === "kondapur" ? 10 : 12 });
      }
      // No delivery-zone table exists. A requested store is accepted only if it exists;
      // otherwise use the first existing store as the documented default. This does not
      // claim that the address area is geographically serviceable by that store.
      const requestedStoreId = integer(url.searchParams.get("store_id"));
      const storeQuery = new URLSearchParams({ select: "id", order: "id.asc", limit: "1" });
      if (requestedStoreId) storeQuery.set("id", `eq.${requestedStoreId}`);
      const store = (await db.rest(`/stores?${storeQuery}`)).data?.[0];
      return json(res, 200, store
        ? { serviceable: true, geographicServiceabilityVerified: false, zoneId: null, storeId: Number(store.id), store: null, location: location.replaceAll("-", " "), etaMinutes: null, eligibilityRule: "existing_store_only_no_geographic_zone_check" }
        : { serviceable: false, geographicServiceabilityVerified: false, zoneId: null, storeId: null, location: location.replaceAll("-", " "), etaMinutes: null, eligibilityRule: "existing_store_only_no_geographic_zone_check" });
    }
    if ((path === "/api/products" || path === "/api/search") && method === "GET") {
      if (!backendEnabled) return json(res, 200, demoProducts);
      const storeId = integer(url.searchParams.get("store_id"));
      let rows = await readProducts(storeId);
      const query = String(url.searchParams.get("q") ?? "").trim().toLowerCase().slice(0, 80);
      const category = String(url.searchParams.get("category") ?? "").trim().toLowerCase();
      const sort = url.searchParams.get("sort");
      if (query) rows = rows.filter((p) => `${p.name} ${p.brand} ${p.category}`.toLowerCase().includes(query));
      if (category) rows = rows.filter((p) => p.category.toLowerCase() === category || p.handle === category);
      if (sort === "price-low") rows.sort((a,b)=>a.price-b.price);
      if (sort === "price-high") rows.sort((a,b)=>b.price-a.price);
      return json(res, 200, rows);
    }
    const detail = path.match(/^\/api\/products\/([a-z0-9-]+)$/);
    if (detail && method === "GET") {
      if (!backendEnabled) { const p=demoProducts.find((x)=>x.handle===detail[1]||String(x.id)===detail[1]); return p ? json(res,200,p) : fail(res,404,"not_found","Product not found.",randomUUID()); }
      const rows=await readProducts(integer(url.searchParams.get("store_id")));
      const p=rows.find((x)=>x.handle===detail[1]);
      return p ? json(res,200,p) : fail(res,404,"not_found","Product not found.",randomUUID());
    }

    if (path === "/api/cart" && method === "GET") {
      const session=await requireUser(req,res); return json(res,200,await getCart(session));
    }
    if (path === "/api/cart/items" && method === "PUT") {
      const session=await requireUser(req,res); const body=await readBody(req);
      const storeId=integer(body.storeId),variantId=integer(body.variantId),quantity=integer(body.quantity,0,20);
      if (!storeId||!variantId||quantity===null) throw new ServiceError("Store, product variant, and a quantity from 0 to 20 are required.",400,"validation_error");
      const result=await db.rpc("set_cart_item",{p_store_id:storeId,p_variant_id:variantId,p_quantity:quantity},{token:session.token});
      return json(res,200,decodeJsonRpc(result.data));
    }
    if (path === "/api/cart/price" && method === "GET") {
      const session=await requireUser(req,res); const tip=integer(url.searchParams.get("tip_paise")||0,0,5000);
      if (tip===null||![0,2000,3000,5000].includes(tip)) throw new ServiceError("Invalid delivery tip.",400,"validation_error");
      const donation=url.searchParams.get("donation")==="true";
      const result=await db.rpc("price_my_cart",{p_tip_paise:tip,p_donation:donation},{token:session.token});
      return json(res,200,decodeJsonRpc(result.data));
    }
    if (path === "/api/addresses" && method === "GET") {
      const session=await requireUser(req,res); const storeId=integer(url.searchParams.get("store_id"),0);
      const result=await db.rpc("get_my_addresses",{p_store_id:storeId},{token:session.token});
      return json(res,200,result.data??[]);
    }
    if (path === "/api/addresses" && method === "POST") {
      const session=await requireUser(req,res); const b=await readBody(req);
      const label=typeof b.label==="string"?b.label.trim().slice(0,40):"Home";
      const line1=typeof b.line1==="string"?b.line1.trim().slice(0,240):"";
      const area=typeof b.area==="string"?b.area.trim().slice(0,120):"";
      const lat=typeof b.lat==="number"?b.lat:null,lng=typeof b.lng==="number"?b.lng:null;
      if(line1.length<3||!area||lat===null||lng===null||!Number.isFinite(lat)||lat < -90||lat > 90||!Number.isFinite(lng)||lng < -180||lng > 180) throw new ServiceError("Enter a street address, delivery area, and valid delivery pin.",400,"validation_error");
      const result=decodeJsonRpc((await db.rpc("save_my_address",{p_label:label||"Home",p_line1:line1,p_area:area,p_lat:lat,p_lng:lng},{token:session.token})).data);
      if(result?.delivery_zones) result.delivery_zones.store_id=integer(b.storeId,1);
      return json(res,201,result);
    }
    if (path === "/api/checkout" && method === "POST") {
      const session=await requireUser(req,res); const b=await readBody(req); const addressId=integer(b.addressId);
      const key=typeof b.checkoutKey==="string"&&/^[0-9a-f-]{36}$/i.test(b.checkoutKey)?b.checkoutKey:null;
      const tip=integer(b.tipPaise??0,0,5000); const donation=Boolean(b.donation);
      const paymentMethod=b.paymentMethod==="stripe_test"?"stripe_test":"cod";
      if(paymentMethod==="stripe_test"&&!isStripeTestConfigured(env)) throw new ServiceError("Stripe test mode is not configured. Choose cash on delivery.",503,"payment_not_configured");
      if(!addressId||!key||tip===null||![0,2000,3000,5000].includes(tip)) throw new ServiceError("A saved address, checkout key, and valid tip are required.",400,"validation_error");
      const result=await db.rpc("checkout_order",{p_address_id:addressId,p_checkout_key:key,p_tip_paise:tip,p_donation:donation,p_payment_method:paymentMethod},{token:session.token});
      return json(res,201,decodeJsonRpc(result.data));
    }
    if(path==="/api/payments/checkout-session"&&method==="POST") {
      if(!isStripeTestConfigured(env)) throw new ServiceError("Stripe test mode is not configured.",503,"payment_not_configured");
      const session=await requireUser(req,res); const b=await readBody(req); const orderId=integer(b.orderId);
      if(!orderId) throw new ServiceError("Order id is required.",400,"validation_error");
      for(let attempt=0;attempt<5;attempt++) {
        const payment=decodeJsonRpc((await db.rpc("prepare_payment_session",{p_order_id:orderId},{token:session.token})).data);
        if(!payment?.id||!Number.isFinite(Number(payment.amount))||Number(payment.amount)<=0) throw new ServiceError("This order cannot accept a payment attempt.",409,"payment_state_conflict");
        let existingBody=null;
        if(payment.provider_session_id) {
          const existing=await fetchImpl(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(payment.provider_session_id)}`,{headers:{authorization:`Bearer ${env.STRIPE_SECRET_KEY}`},signal:AbortSignal.timeout(12000)});
          existingBody=await existing.json().catch(()=>({}));
          if(!existing.ok||existingBody.id!==payment.provider_session_id||existingBody.livemode!==false) throw new ServiceError("Stripe could not verify the payment session.",502,"payment_session_unverified");
          if(existingBody.status==="open"&&!payment.needs_expiration) {
            if(existingBody.url?.startsWith("https://checkout.stripe.com/")) {
              return json(res,200,{checkoutUrl:existingBody.url,sessionId:existingBody.id});
            }
            throw new ServiceError("The payment session is complete or cannot be retried yet.",409,"payment_session_conflict");
          }
          if(existingBody.status!=="open"&&existingBody.status!=="expired") throw new ServiceError("The payment session is complete or cannot be retried yet.",409,"payment_session_conflict");
        }
        if(payment.needs_expiration) {
          if(!payment.provider_session_id) throw new ServiceError("An unlinked payment attempt must be reconciled before retrying.",409,"payment_session_unlinked");
          await confirmStripeSessionExpired(fetchImpl,env.STRIPE_SECRET_KEY,payment.provider_session_id);
        }
        if(payment.provider_session_id&&(payment.needs_expiration||existingBody?.status==="expired")) {
          const failed=decodeJsonRpc((await db.rpc("mark_payment_session_failed_after_expiry",{
            p_payment_session_id:payment.id,p_provider_session_id:payment.provider_session_id,p_user_id:session.user.id,
          },{serviceRole:true})).data);
          if(failed!==true) throw new ServiceError("Payment state changed while retrying; reload the order.",409,"payment_state_conflict");
          continue;
        }
        const origin=requestOrigin(req,env);
        const expiresAt=Math.floor(Date.parse(payment.expires_at)/1000);
        const form=new URLSearchParams({mode:"payment","client_reference_id":String(orderId),customer_email:session.user.email,
          success_url:`${origin}/?payment_return=1&order_id=${orderId}`,cancel_url:`${origin}/?payment_cancelled=1&order_id=${orderId}`,
          expires_at:String(expiresAt),"line_items[0][price_data][currency]":"inr","line_items[0][price_data][unit_amount]":String(Math.round(Number(payment.amount)*100)),
          "line_items[0][price_data][product_data][name]":`Tezly order ${orderId}`,"line_items[0][quantity]":"1",
          "metadata[payment_session_id]":String(payment.id)});
        const stripeResponse=await fetchImpl("https://api.stripe.com/v1/checkout/sessions",{method:"POST",headers:{authorization:`Bearer ${env.STRIPE_SECRET_KEY}`,"content-type":"application/x-www-form-urlencoded","idempotency-key":`tezly-payment-session-${payment.id}`},body:form.toString(),signal:AbortSignal.timeout(12000)});
        const stripeBody=await stripeResponse.json().catch(()=>({}));
        if(!stripeResponse.ok||stripeBody.livemode!==false||!stripeBody.id||!stripeBody.url?.startsWith("https://checkout.stripe.com/")) throw new ServiceError("Stripe could not start a test payment. You can retry this order.",502,"payment_session_failed");
        const attached=decodeJsonRpc((await db.rpc("attach_payment_provider_session",{p_payment_session_id:payment.id,p_provider_session_id:stripeBody.id},{token:session.token})).data);
        if(attached!==true) throw new ServiceError("Payment setup could not be saved. Retry safely from order tracking.",409,"payment_session_attach_failed");
        return json(res,200,{checkoutUrl:stripeBody.url,sessionId:stripeBody.id});
      }
      throw new ServiceError("Too many expired payment attempts need reconciliation. Contact support.",409,"payment_session_reconciliation_required");
    }
    if(path==="/api/payments/cancel-checkout-session"&&method==="POST") {
      if(!isStripeTestConfigured(env)) throw new ServiceError("Stripe test mode is not configured.",503,"payment_not_configured");
      const session=await requireUser(req,res); const b=await readBody(req); const orderId=integer(b.orderId);
      if(!orderId) throw new ServiceError("Order id is required.",400,"validation_error");
      const rows=(await db.rest(`/payment_sessions?select=id,order_id,user_id,amount,status,provider_session_id&order_id=eq.${orderId}&user_id=eq.${encodeURIComponent(session.user.id)}&order=created_at.desc&limit=1`,{serviceRole:true})).data??[];
      const payment=rows[0];
      if(!payment||Number(payment.order_id)!==orderId||payment.user_id!==session.user.id) throw new ServiceError("No payment attempt was found for this order.",404,"payment_session_not_found");
      if(payment.status==="paid") return json(res,200,{cancelled:false,status:"paid"});
      if(payment.status==="expired") return json(res,200,{cancelled:true,status:"expired"});
      if(payment.status!=="open") throw new ServiceError("This payment attempt can no longer be cancelled.",409,"payment_state_conflict");
      if(!payment.provider_session_id) throw new ServiceError("The payment attempt is not linked to Stripe yet.",409,"payment_session_unlinked");

      const endpoint=`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(payment.provider_session_id)}`;
      const headers={authorization:`Bearer ${env.STRIPE_SECRET_KEY}`};
      const readStripeSession=async()=>{
        const response=await fetchImpl(endpoint,{headers,signal:AbortSignal.timeout(12000)});
        const body=await response.json().catch(()=>({}));
        if(!response.ok||body.id!==payment.provider_session_id||body.livemode!==false) throw new ServiceError("Stripe could not verify the payment session.",502,"payment_session_unverified");
        if(body.mode!=="payment"||body.metadata?.payment_session_id!==payment.id||body.client_reference_id!==String(orderId)||body.currency!=="inr"||Number(body.amount_total)!==Math.round(Number(payment.amount)*100)) {
          throw new ServiceError("Stripe payment session did not match this order.",409,"payment_session_mismatch");
        }
        return body;
      };
      let stripeSession=await readStripeSession();
      if(stripeSession.payment_status==="paid") return json(res,200,{cancelled:false,status:"paid"});
      if(stripeSession.status==="open") {
        const response=await fetchImpl(`${endpoint}/expire`,{method:"POST",headers,signal:AbortSignal.timeout(12000)});
        stripeSession=await response.json().catch(()=>({}));
        if(!response.ok||stripeSession.id!==payment.provider_session_id||stripeSession.livemode!==false||stripeSession.status!=="expired") {
          stripeSession=await readStripeSession();
        }
      }
      if(stripeSession.status!=="expired") {
        if(stripeSession.payment_status==="paid") return json(res,200,{cancelled:false,status:"paid"});
        throw new ServiceError("Stripe has not confirmed that this payment session expired.",409,"payment_expiration_unconfirmed");
      }
      const expired=decodeJsonRpc((await db.rpc("mark_payment_session_failed_after_expiry",{
        p_payment_session_id:payment.id,p_provider_session_id:payment.provider_session_id,p_user_id:session.user.id,
      },{serviceRole:true})).data);
      if(expired!==true) {
        const latest=(await db.rest(`/payment_sessions?select=status&id=eq.${encodeURIComponent(payment.id)}&user_id=eq.${encodeURIComponent(session.user.id)}&limit=1`,{serviceRole:true})).data?.[0];
        if(latest?.status==="paid") return json(res,200,{cancelled:false,status:"paid"});
        if(latest?.status==="expired") return json(res,200,{cancelled:true,status:"expired"});
        throw new ServiceError("Payment state changed while cancelling; reload the order.",409,"payment_state_conflict");
      }
      return json(res,200,{cancelled:true,status:"expired"});
    }
    const orderAction=path.match(/^\/api\/orders\/([0-9]+)(?:\/(cancel|reorder))?$/);
    if(orderAction&&method==="GET") {
      const session=await requireUser(req,res); const id=integer(orderAction[1]);
      const result=await db.rpc("get_my_order",{p_order_id:id},{token:session.token});
      const order=mapOrder(decodeJsonRpc(result.data));
      if(!order) throw new ServiceError("Order not found.",404,"not_found");
      return json(res,200,order);
    }
    if(path==="/api/orders"&&method==="GET") {
      const session=await requireUser(req,res);
      const orders=(await db.rpc("get_my_orders",{},{token:session.token})).data??[];
      return json(res,200,orders.map(mapOrder));
    }
    if(orderAction&&method==="POST"&&orderAction[2]) {
      const session=await requireUser(req,res); const id=integer(orderAction[1]);
      if(orderAction[2]==="cancel") {
        const prep=decodeJsonRpc((await db.rpc("prepare_order_cancellation",{p_order_id:id},{token:session.token})).data);
        const pending=prep?.payment_sessions??[];
        if(pending.length&&!isStripeTestConfigured(env)) throw new ServiceError("Stripe is not configured to verify and expire the active payment session.",503,"payment_not_configured");
        for(const payment of pending) {
          if(!payment.provider_session_id) throw new ServiceError("A payment attempt is not linked to Stripe yet; cancellation is paused until it can be verified.",409,"payment_session_unlinked");
          await confirmStripeSessionExpired(fetchImpl,env.STRIPE_SECRET_KEY,payment.provider_session_id);
          const failed=decodeJsonRpc((await db.rpc("mark_payment_session_failed_after_expiry",{
            p_payment_session_id:payment.id,p_provider_session_id:payment.provider_session_id,p_user_id:session.user.id,
          },{serviceRole:true})).data);
          if(failed!==true) throw new ServiceError("Payment state changed while cancelling; reload the order before retrying.",409,"payment_state_conflict");
        }
        return json(res,200,decodeJsonRpc((await db.rpc("cancel_my_order",{p_order_id:id},{token:session.token})).data));
      }
      if(orderAction[2]==="reorder") { await db.rpc("reorder_my_order",{p_order_id:id},{token:session.token}); return json(res,200,await getCart(session)); }
    }
    if(path==="/api/support/tickets"&&method==="POST") {
      const session=await requireUser(req,res); const b=await readBody(req); const orderId=integer(b.orderId);
      const categories=new Set(["missing_item","damaged_item","wrong_item","delivery","other"]);
      const category=categories.has(b.category)?b.category:"other"; const message=typeof b.message==="string"?b.message.trim().slice(0,2000):"";
      if(!orderId||message.length===0) throw new ServiceError("Choose an order and describe the issue.",400,"validation_error");
      const ticket={user_id:session.user.id,order_id:orderId,category,message};
      let result;
      try {
        result=await db.rest("/support_tickets?select=*",{method:"POST",token:session.token,body:ticket,headers:{prefer:"return=representation"}});
      } catch(error) {
        if(!isMissingTicketCategory(error)) throw error;
        const {category:_unsupportedCategory,...compatibleTicket}=ticket;
        result=await db.rest("/support_tickets?select=*",{method:"POST",token:session.token,body:compatibleTicket,headers:{prefer:"return=representation"}});
      }
      const row=Array.isArray(result.data)?result.data[0]:result.data;
      return json(res,201,mapAdminTicket(row));
    }

    if(path.startsWith("/api/admin/")) {
      const session=await requireAdmin(req,res);
      if(path==="/api/admin/session"&&method==="GET") return json(res,200,{authorized:true});
      if(path==="/api/admin/summary"&&method==="GET") {
        const [orders,products,stores,payments]=await Promise.all([
          db.rest("/orders?select=id,status,payment_mode,bill,placed_at&order=placed_at.desc&limit=500",{serviceRole:true}),
          db.rest("/products?select=id&limit=1000",{serviceRole:true}),
          db.rest("/stores?select=id&limit=200",{serviceRole:true}),
          db.rest("/payment_sessions?select=amount,status&limit=1000",{serviceRole:true}),
        ]);
        const all=orders.data??[];
        return json(res,200,{orders:all.length,paidRevenue:(payments.data??[]).filter(p=>p.status==="paid").reduce((n,p)=>n+Number(p.amount||0),0),openOrders:all.filter(o=>!['delivered','cancelled'].includes(o.status)).length,products:(products.data??[]).length,stores:(stores.data??[]).length});
      }
      if(path==="/api/admin/catalog"&&method==="GET") return json(res,200,await readProducts(null,{serviceRole:true}));
      if(path==="/api/admin/categories"&&method==="GET") {
        const rows=await db.rest("/categories?select=id,parent_id,name,slug,emoji,sort&order=sort.asc,id.asc",{serviceRole:true});
        return json(res,200,rows.data??[]);
      }
      if(path==="/api/admin/stores"&&method==="GET") {
        const stores=await db.rest("/stores?select=id&order=id.asc",{serviceRole:true});
        return json(res,200,{stores:stores.data??[],zones:[],deliveryZonesAvailable:false});
      }
      if(path==="/api/admin/stores"&&method==="POST") {
        throw new ServiceError("Store creation is unavailable until the live store write schema is verified.",501,"admin_feature_unavailable");
      }
      const adminStore=path.match(/^\/api\/admin\/stores\/([0-9]+)$/);
      if(adminStore&&method==="PATCH") {
        throw new ServiceError("Store editing is unavailable until the live store write schema is verified.",501,"admin_feature_unavailable");
      }
      if(path==="/api/admin/zones"||path.startsWith("/api/admin/zones/")) {
        throw new ServiceError("Delivery zones are unavailable because this database has no delivery_zones table.",501,"admin_feature_unavailable");
      }
      if(path==="/api/admin/orders"&&method==="GET") {
        const orders=(await db.rest("/orders?select=id,store_id,bill,payment_mode,status,eta_minutes,placed_at,delivered_at&order=placed_at.desc&limit=200",{serviceRole:true})).data??[];
        const ids=orders.map(o=>Number(o.id)).filter(Number.isSafeInteger);
        const items=ids.length?(await db.rest(`/order_lines?${new URLSearchParams({select:"order_id,variant_id,name,unit_label,emoji,qty,unit_price,mrp",order_id:`in.(${ids.join(",")})`,order:"order_id.asc,variant_id.asc"})}`,{serviceRole:true})).data??[]:[];
        return json(res,200,orders.map(o=>({...o,items:items.filter(i=>Number(i.order_id)===Number(o.id))})));
      }
      if(path==="/api/admin/tickets"&&method==="GET") {
        const rows=(await db.rest("/support_tickets?select=*&limit=500",{serviceRole:true})).data??[];
        const tickets=rows.map(mapAdminTicket);
        tickets.sort((a,b)=>(Date.parse(b.created_at??"")||0)-(Date.parse(a.created_at??"")||0));
        return json(res,200,tickets);
      }
      if(/^\/api\/admin\/tickets\/[0-9]+$/.test(path)&&method==="PATCH") throw new ServiceError("Ticket status changes are unavailable until the live support-ticket constraints are verified.",501,"admin_feature_unavailable");
      if(path==="/api/admin/products"&&method==="POST") {
        throw new ServiceError("Product creation is unavailable until an approved atomic catalog-write operation is provided; separate REST inserts could leave partial product data.",501,"admin_feature_unavailable");
      }
      const categoryAction=path.match(/^\/api\/admin\/categories(?:\/([0-9]+))?$/);
      if(categoryAction&&method==="POST"&&!categoryAction[1]) {
        const b=await readBody(req),slug=String(b.slug??"").trim().toLowerCase(),name=String(b.name??"").trim(),sort=integer(b.sort,0,10000);
        if(!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)||!name||name.length>80||sort===null) throw new ServiceError("Enter a category name, valid slug, and nonnegative sort value.",400,"validation_error");
        const body={name,slug,emoji:String(b.emoji??"🛒").slice(0,20),sort};
        if(b.parentId!==undefined&&b.parentId!=="") { body.parent_id=integer(b.parentId); if(body.parent_id===null) throw new ServiceError("Parent category id is invalid.",400,"validation_error"); }
        const result=await db.rest("/categories?select=id,parent_id,name,slug,emoji,sort",{method:"POST",serviceRole:true,body,headers:{prefer:"return=representation"}});
        return json(res,201,result.data?.[0]??result.data);
      }
      if(categoryAction&&method==="PATCH"&&categoryAction[1]) {
        const b=await readBody(req),fields={};
        if("name" in b) fields.name=typeof b.name==="string"?b.name.trim().slice(0,80):null;
        if("slug" in b) fields.slug=typeof b.slug==="string"?b.slug.trim().toLowerCase():null;
        if("emoji" in b) fields.emoji=typeof b.emoji==="string"?b.emoji.slice(0,20):null;
        if("sort" in b) fields.sort=integer(b.sort,0,10000);
        if("parentId" in b) fields.parent_id=b.parentId===""||b.parentId===null?null:integer(b.parentId);
        if(!Object.keys(fields).length||Object.values(fields).some(v=>v===null)||("slug" in fields&&!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(fields.slug))) throw new ServiceError("Category update fields are invalid.",400,"validation_error");
        const result=await db.rest(`/categories?id=eq.${integer(categoryAction[1])}&select=id,parent_id,name,slug,emoji,sort`,{method:"PATCH",serviceRole:true,body:fields,headers:{prefer:"return=representation"}});
        if(!result.data?.[0]) throw new ServiceError("Category not found.",404,"not_found");
        return json(res,200,result.data[0]);
      }
      const adminVariant=path.match(/^\/api\/admin\/variants\/([0-9]+)$/);
      if(adminVariant&&method==="PATCH") {
        const b=await readBody(req),fields={},id=integer(adminVariant[1]);
        if("unitLabel" in b) fields.unit_label=typeof b.unitLabel==="string"?b.unitLabel.trim().slice(0,80):null;
        if("mrp" in b) fields.mrp=typeof b.mrp==="number"&&Number.isFinite(b.mrp)&&b.mrp>=0&&b.mrp<=100000?b.mrp:null;
        if(!Object.keys(fields).length||Object.values(fields).some(v=>v===null)) throw new ServiceError("Variant update fields are invalid; use rupee values for MRP.",400,"validation_error");
        if("mrp" in fields) {
          const inventory=(await db.rest(`/inventory?select=price&variant_id=eq.${id}&limit=1000`,{serviceRole:true})).data??[];
          if(inventory.some(row=>Number(row.price)>fields.mrp)) throw new ServiceError("MRP cannot be lower than an existing store selling price.",409,"pricing_conflict");
        }
        const result=await db.rest(`/variants?id=eq.${id}&select=id,product_id,unit_label,mrp`,{method:"PATCH",serviceRole:true,body:fields,headers:{prefer:"return=representation"}});
        if(!result.data?.[0]) throw new ServiceError("Variant not found.",404,"not_found");
        return json(res,200,result.data[0]);
      }
      const adminProduct=path.match(/^\/api\/admin\/products\/([0-9]+)$/);
      if(adminProduct&&method==="PATCH") {
        const id=integer(adminProduct[1]); const b=await readBody(req); const fields={};
        for(const k of ["name","brand","description","emoji","tags"]) if(k in b) fields[k]=b[k];
        if("categoryId" in b) fields.category_id=integer(b.categoryId);
        if(!Object.keys(fields).length||("name" in fields&&(typeof fields.name!=="string"||!fields.name.trim()))||("brand" in fields&&typeof fields.brand!=="string")||("description" in fields&&typeof fields.description!=="string")||("emoji" in fields&&!isSafeProductEmoji(fields.emoji))||("tags" in fields&&(!Array.isArray(fields.tags)||fields.tags.some(t=>typeof t!=="string")))||("category_id" in fields&&fields.category_id===null)) throw new ServiceError("Product update fields are invalid.",400,"validation_error");
        const result=await db.rest(`/products?id=eq.${id}&select=id,name,brand,category_id,description,attributes,emoji,tags`,{method:"PATCH",serviceRole:true,body:fields,headers:{prefer:"return=representation"}});
        if(!result.data?.[0]) throw new ServiceError("Product not found.",404,"not_found");
        return json(res,200,result.data[0]);
      }
      if(path==="/api/admin/inventory"&&method==="PATCH") {
        const b=await readBody(req),storeId=integer(b.storeId),variantId=integer(b.variantId),fields={};
        if("quantity" in b) fields.stock=integer(b.quantity,0,100000);
        if("price" in b) fields.price=typeof b.price==="number"&&Number.isFinite(b.price)&&b.price>=0&&b.price<=100000?b.price:null;
        if("maxPerOrder" in b) fields.max_per_order=integer(b.maxPerOrder,1,100000);
        if(!storeId||!variantId||!Object.keys(fields).length||Object.values(fields).some(v=>v===null)) throw new ServiceError("Store, variant, and valid rupee price or inventory values are required.",400,"validation_error");
        const current=(await db.rest(`/inventory?select=store_id,variant_id,price,stock,max_per_order&store_id=eq.${storeId}&variant_id=eq.${variantId}&limit=1`,{serviceRole:true})).data?.[0];
        if(!current) throw new ServiceError("Inventory row not found for that store and variant.",404,"not_found");
        if("price" in fields) {
          const variant=(await db.rest(`/variants?select=mrp&id=eq.${variantId}&limit=1`,{serviceRole:true})).data?.[0];
          if(!variant) throw new ServiceError("Variant not found.",404,"not_found");
          if(fields.price>Number(variant.mrp)) throw new ServiceError("Selling price cannot exceed variant MRP.",400,"validation_error");
        }
        const result=await db.rest(`/inventory?store_id=eq.${storeId}&variant_id=eq.${variantId}&select=store_id,variant_id,price,stock,max_per_order`,{method:"PATCH",serviceRole:true,body:fields,headers:{prefer:"return=representation"}});
        if(!result.data?.[0]) throw new ServiceError("Inventory row was not updated.",409,"inventory_update_conflict");
        return json(res,200,result.data[0]);
      }
      const adminOrder=path.match(/^\/api\/admin\/orders\/([0-9]+)\/status$/);
      if(adminOrder&&method==="PATCH") {
        throw new ServiceError("Order status changes are unavailable until a verified transactional order-and-event workflow exists.",501,"admin_feature_unavailable");
      }
      const adminTicket=path.match(/^\/api\/admin\/tickets\/([0-9]+)$/);
      if(adminTicket&&method==="PATCH") {
        throw new ServiceError("Ticket status changes are unavailable until the live support-ticket constraints are verified.",501,"admin_feature_unavailable");
      }
      throw new ServiceError("Administrator route not found.",404,"not_found");
    }
    return false;
  }

  return async function handleApi(req,res,url) {
    const requestId=randomUUID();
    try {
      if(!url.pathname.startsWith("/api/")) return false;
      if(!["GET","HEAD","OPTIONS"].includes(req.method||"GET")&&!sameOrigin(req,env)) throw new ServiceError("Cross-origin request rejected.",403,"csrf_rejected");
      if(req.method==="OPTIONS") { res.writeHead(204,{"cache-control":"no-store","access-control-allow-origin":"null","vary":"Origin"}); res.end(); return true; }
      const result=await route(req,res,url);
      if(result===false) fail(res,404,"not_found","API route not found.",requestId);
      return true;
    } catch(error) {
      const status=Number(error.status)||500; const code=error.code||"internal_error";
      if(status>=500) logger.error?.(`[api ${requestId}]`,error.message);
      const message=status>=500?"The server could not complete this request.":error.message;
      if(!res.headersSent) fail(res,status,code,message,requestId); else res.end();
      return true;
    }
  };
}

