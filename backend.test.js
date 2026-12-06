import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createTezlyServer } from "./server.mjs";
import { createCheckoutSubmission } from "./checkout-flow.mjs";
import { readSupabaseConfig } from "./supabase-http.mjs";

const quietLogger = { error() {}, info() {} };
async function listen(t, { env = {}, fetchImpl = async () => new Response("{}", { status: 200 }), root = process.cwd(), logger = quietLogger } = {}) {
  const server = createTezlyServer({ env, fetchImpl, root, logger });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}
const configured = { SUPABASE_URL: "https://demo.supabase.co", SUPABASE_ANON_KEY: "public-anon", SUPABASE_SERVICE_ROLE_KEY: "server-only-secret", ADMIN_USER_IDS: "admin-1", APP_ORIGIN: "http://127.0.0.1", NODE_ENV: "test" };

test("checkout success is retained when the following order-history refresh fails", async () => {
  const flow=createCheckoutSubmission(),events=[];
  const result=await flow.submit({
    createOrder:async()=>({order_id:91,status:"placed"}),
    onCreated:order=>events.push(`success:${order.order_id}`),
    refreshOrderHistory:async()=>{events.push("history-refresh");throw new Error("history unavailable");},
  });
  assert.equal(result.status,"created_history_unavailable");
  assert.equal(result.order.order_id,91);
  assert.equal(result.error.message,"history unavailable");
  assert.deepEqual(events,["success:91","history-refresh"]);
});

test("checkout cannot create a duplicate order from the history-refresh failure state", async () => {
  const flow=createCheckoutSubmission();let createCalls=0;
  const first=await flow.submit({createOrder:async()=>{createCalls++;return {order_id:92,status:"placed"};},onCreated(){},refreshOrderHistory:async()=>{throw new Error("offline");}});
  assert.equal(first.status,"created_history_unavailable");
  const retry=await flow.submit({createOrder:async()=>{createCalls++;return {order_id:93,status:"placed"};},refreshOrderHistory:async()=>[]});
  assert.deepEqual(retry,{status:"duplicate_suppressed",orderId:"92"});
  assert.equal(createCalls,1);
  assert.equal(flow.resetForNextOrder(),true);
  const next=await flow.submit({createOrder:async()=>{createCalls++;return {order_id:94,status:"placed"};},refreshOrderHistory:async()=>[]});
  assert.equal(next.status,"created");
  assert.equal(createCalls,2);
});

test("checkout UI does not offer local demo payments or create browser-only orders", async () => {
  const app = await readFile(new URL("./app.js", import.meta.url), "utf8");
  const checkout = app.slice(app.indexOf("function showCheckout()"), app.indexOf("async function showRemoteCheckout()"));
  const remote = app.slice(app.indexOf("async function showRemoteCheckout()"), app.indexOf("function getOrderStatus"));
  const submit = app.slice(app.indexOf("async function placeOrder()"), app.indexOf("function sendSupportMessage"));
  assert.match(checkout, /if \(!backendActive\)[\s\S]*Secure checkout is temporarily unavailable/);
  assert.match(checkout, /if \(!backendUser\)[\s\S]*showLogin\("checkout"\)/);
  assert.match(checkout, /showRemoteCheckout\(\)/);
  assert.doesNotMatch(checkout, /UPI|Netbanking|Place demo order|Payment is simulated|payment-decline/);
  assert.match(remote, /paymentProvider === "stripe_test" \? \["stripe_test", "cod"\] : \["cod"\]/);
  assert.match(remote, /Secure online payment/);
  assert.match(remote, /Cash on delivery/);
  assert.match(remote, /savedAddresses\.filter\(\(a\) => a\.storeId === Number\(state\.location\.storeId\)\)/);
  assert.match(remote, /!currentAddress \? "disabled"/);
  assert.match(submit, /apiRequest\("\/api\/checkout"/);
  assert.match(submit, /apiRequest\("\/api\/payments\/checkout-session"/);
  assert.doesNotMatch(submit, /createSession\(|state\.orders\.push\(|Place demo order/);
  assert.match(submit, /selectedAddress\.storeId\) !== Number\(state\.location\?\.storeId\)/);
});

test("Supabase config rejects remote insecure URLs and never exposes server-only keys", () => {
  assert.equal(readSupabaseConfig({ SUPABASE_URL: "", SUPABASE_ANON_KEY: "" }), null);
  assert.throws(() => readSupabaseConfig({ SUPABASE_URL: "http://example.com", SUPABASE_ANON_KEY: "x" }), /HTTPS/);
  assert.equal(readSupabaseConfig({ SUPABASE_URL: "http://127.0.0.1:54321", SUPABASE_ANON_KEY: "x" }).anonKey, "x");
  const config = readSupabaseConfig({ NEXT_PUBLIC_SUPABASE_URL: "https://demo.supabase.co", NEXT_PUBLIC_SUPABASE_ANON_KEY: "publishable-test", SUPABASE_SERVICE_ROLE_KEY: "server-only-secret" });
  assert.equal(config.url, "https://demo.supabase.co");
  assert.equal(config.anonKey, "publishable-test");
  assert.equal(JSON.stringify(config).includes("server-only-secret"), false);
});

test("unconfigured mode remains runnable and its health response contains no secrets", async (t) => {
  const base = await listen(t);
  const [health, products, config] = await Promise.all([fetch(`${base}/api/health`), fetch(`${base}/api/products`), fetch(`${base}/api/config`)]);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).mode, "demo");
  assert.equal((await products.json()).length, 24);
  const body = await config.json();
  assert.equal(body.backendEnabled, false);
  assert.equal(JSON.stringify(body).includes("server-only-secret"), false);
});

test("login uses Supabase Auth and stores tokens only in HttpOnly cookies", async (t) => {
  const seen = [];
  const base = await listen(t, { env: configured, fetchImpl: async (url, options) => {
    seen.push({ url: String(url), options });
    return Response.json({ access_token: "jwt-access-test", refresh_token: "jwt-refresh-test", expires_in: 600, user: { id: "u-1", email: "shopper@example.test", user_metadata: { display_name: "Shopper" } } });
  } });
  const response = await fetch(`${base}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json", origin: "http://127.0.0.1" }, body: JSON.stringify({ email: "shopper@example.test", password: "long-test-password" }) });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { user: { id: "u-1", email: "shopper@example.test", displayName: "Shopper" } });
  const setCookie = response.headers.get("set-cookie");
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Lax/);
  assert.match(setCookie, /jwt-access-test/);
  assert.equal(seen[0].options.headers.apikey, "public-anon");
  assert.equal(seen[0].url.includes("server-only-secret"), false);
});

test("protected cart API rejects anonymous requests without querying Supabase", async (t) => {
  let calls = 0;
  const base = await listen(t, { env: configured, fetchImpl: async () => { calls++; return Response.json({}); } });
  const response = await fetch(`${base}/api/cart`);
  assert.equal(response.status, 401);
  assert.equal((await response.json()).error.code, "unauthorized");
  assert.equal(calls, 0);
});

test("authenticated cart calls use the user's JWT and the anon key, not the service key", async (t) => {
  const seen = [];
  const base = await listen(t, { env: configured, fetchImpl: async (url, options) => {
    seen.push({ url: String(url), headers: options.headers });
    if (String(url).endsWith("/auth/v1/user")) return Response.json({ id: "u-1", email: "shopper@example.test" });
    if (String(url).includes("/rest/v1/rpc/get_my_cart")) return Response.json({ store_id: 7, lines: [{ id: 4, quantity: 2 }] });
    return Response.json({});
  } });
  const response = await fetch(`${base}/api/cart`, { headers: { cookie: "tezly_access=jwt-access-test" } });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { storeId: 7, lines: [{ id: 4, qty: 2 }] });
  assert.deepEqual(seen.map((x) => x.headers.authorization), ["Bearer jwt-access-test", "Bearer jwt-access-test"]);
  assert.ok(seen.every((x) => x.headers.apikey === "public-anon"));
});

test("cart mutations and recalculation pass the selected store and no client price", async (t) => {
  const seen=[];
  const base=await listen(t,{env:configured,fetchImpl:async(url,options)=>{
    const target=String(url); seen.push({target,options,body:options.body&&JSON.parse(options.body)});
    if(target.endsWith("/auth/v1/user")) return Response.json({id:"u-1",email:"shopper@example.test"});
    if(target.includes("/rpc/set_cart_item")) return Response.json({ok:true,quantity:2,store_id:7});
    if(target.includes("/rpc/price_my_cart")) return Response.json({lines:[],outcomes:[],dropped:[],bill:{grand_total_paise:0}});
    return Response.json({});
  }});
  const updated=await fetch(`${base}/api/cart/items`,{method:"PUT",headers:{cookie:"tezly_access=jwt-access-test","content-type":"application/json",origin:"http://127.0.0.1"},body:JSON.stringify({storeId:7,variantId:3,quantity:2,price:0})});
  assert.equal(updated.status,200);
  const priced=await fetch(`${base}/api/cart/price?tip_paise=2000&donation=false`,{headers:{cookie:"tezly_access=jwt-access-test"}});
  assert.equal(priced.status,200);
  const mutation=seen.find(x=>x.target.includes("/rpc/set_cart_item"));
  assert.deepEqual(mutation.body,{p_store_id:7,p_variant_id:3,p_quantity:2});
  assert.equal(mutation.options.headers.authorization,"Bearer jwt-access-test");
  assert.equal(seen.find(x=>x.target.includes("/rpc/price_my_cart")).body.p_tip_paise,2000);
});

test("product API joins existing variants, products, categories, and store inventory without paise conversion", async (t) => {
  const calls = [];
  const base = await listen(t, { env: configured, fetchImpl: async (url) => {
    const target = new URL(url); calls.push(target);
    if (target.pathname.endsWith("/variants")) return Response.json([{
      id: 3, product_id: 2, unit_label: "500 g", mrp: 179,
      products: { id: 2, name: "Alphonso mangoes", brand: "Sunbasket", description: "Sweet mangoes", emoji: "??", tags: ["IN SEASON"], categories: { id: 1, name: "Fresh produce", slug: "fresh-produce", emoji: "??" } },
      inventory: [{ store_id: 7, price: 149, stock: 8, max_per_order: 6 }, { store_id: 9, price: 159, stock: 4, max_per_order: 4 }],
    }]);
    return Response.json([]);
  } });
  const response = await fetch(base + "/api/products?store_id=7");
  assert.equal(response.status, 200);
  const [product] = await response.json();
  assert.equal(product.price, 149);
  assert.equal(product.mrp, 179);
  assert.equal(product.stock, 8);
  assert.equal(product.maxPerOrder, 6);
  assert.equal(product.unit, "500 g");
  assert.equal(product.storeId, 7);
  assert.equal(product.id, 3);
  assert.equal(product.productId, 2);
  assert.equal(product.handle, "2");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].pathname.endsWith("/variants"), true);
  assert.equal(calls[0].searchParams.get("inventory.store_id"), "eq.7");
  assert.match(calls[0].searchParams.get("select"), /inventory/);
  assert.doesNotMatch(calls[0].searchParams.get("select"), /price_paise|mrp_paise|active|sort_order|product_variants/);
});

test("category API maps the existing sort field without filtering on active", async (t) => {
  let requested;
  const base = await listen(t, { env: configured, fetchImpl: async (url) => {
    requested = new URL(url);
    return Response.json([{ id: 1, parent_id: null, name: "Fresh produce", slug: "fresh-produce", emoji: "??", sort: 2 }]);
  } });
  const response = await fetch(base + "/api/categories");
  assert.equal(response.status, 200);
  const [category] = await response.json();
  assert.equal(category.sort_order, 2);
  assert.equal(category.active, true);
  assert.ok(category.tint);
  assert.ok(category.hint);
  assert.equal(requested.pathname.endsWith("/categories"), true);
  assert.equal(requested.searchParams.get("order"), "sort.asc");
  assert.match(requested.searchParams.get("select"), /parent_id/);
  assert.doesNotMatch(requested.search, /active|sort_order|tint|hint/);
});

test("availability validates an existing selected store without querying missing delivery_zones", async (t) => {
  let requested;
  const base=await listen(t,{env:configured,fetchImpl:async(url)=>{
    requested=new URL(url);
    return Response.json([{id:7}]);
  }});
  const response=await fetch(`${base}/api/availability?location=Kondapur&store_id=7`);
  assert.equal(response.status,200);
  const body=await response.json();
  assert.equal(body.serviceable,true);
  assert.equal(body.storeId,7);
  assert.equal(body.geographicServiceabilityVerified,false);
  assert.equal(requested.pathname,"/rest/v1/stores");
  assert.equal(requested.searchParams.get("id"),"eq.7");
});

test("unscoped catalog preview chooses the first store price for a variant", async (t) => {
  const base = await listen(t, { env: configured, fetchImpl: async () => Response.json([{
    id: 3, product_id: 2, unit_label: "500 g", mrp: 179,
    products: { id: 2, name: "Alphonso mangoes", categories: { name: "Fresh produce" } },
    inventory: [{ store_id: 7, price: 149, stock: 8, max_per_order: 6 }, { store_id: 9, price: 159, stock: 4, max_per_order: 4 }],
  }]) });
  const response = await fetch(base + "/api/products");
  assert.equal(response.status, 200);
  const [product] = await response.json();
  assert.equal(product.price, 149);
  assert.equal(product.stock, 8);
});

test("cross-origin writes are rejected and upstream failures are sanitized", async (t) => {
  const base = await listen(t, { env: configured, fetchImpl: async () => new Response(JSON.stringify({ message: "private SQL details" }), { status: 503 }) });
  const csrf = await fetch(`${base}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json", origin: "https://evil.example" }, body: "{}" });
  assert.equal(csrf.status, 403);
  const failed = await fetch(`${base}/api/categories`);
  assert.equal(failed.status, 503);
  assert.doesNotMatch(await failed.text(), /private SQL details/);
});

test("checkout validates server inputs and sends no client price to the database", async (t) => {
  const seen=[];
  const base=await listen(t,{env:configured,fetchImpl:async(url,options)=>{
    seen.push({url:String(url),headers:options.headers,body:options.body&&JSON.parse(options.body)});
    if(String(url).endsWith("/auth/v1/user")) return Response.json({id:"u-1",email:"shopper@example.test"});
    if(String(url).includes("/rpc/checkout_order")) return Response.json({order_id:99,order_number:"AABBCC",payment_status:"pending"});
    return Response.json({});
  }});
  const response=await fetch(`${base}/api/checkout`,{method:"POST",headers:{cookie:"tezly_access=jwt-access-test","content-type":"application/json",origin:"http://127.0.0.1"},body:JSON.stringify({addressId:2,checkoutKey:"123e4567-e89b-42d3-a456-426614174000",paymentMethod:"cod",tipPaise:2000,price:0})});
  assert.equal(response.status,201);
  const rpc=seen.find(x=>x.url.includes("/rpc/checkout_order"));
  assert.equal(rpc.body.p_address_id,2);
  assert.equal(rpc.body.p_payment_method,"cod");
  assert.equal(rpc.body.p_tip_paise,2000);
  assert.equal("price" in rpc.body,false);
  assert.equal(rpc.headers.authorization,"Bearer jwt-access-test");
});

test("Stripe checkout flow creates pending order, starts test Checkout, then confirms via signed webhook", async (t) => {
  const env={...configured,STRIPE_SECRET_KEY:"sk_test_fake",STRIPE_WEBHOOK_SECRET:"whsec_fake"};
  const paymentSessionId="5bf4d1c0-3982-4e4a-9b38-618ab3c67a01";
  const seen=[];
  const base=await listen(t,{env,fetchImpl:async(url,options)=>{
    const target=String(url); seen.push({target,options});
    if(target.endsWith("/auth/v1/user")) return Response.json({id:"u-1",email:"shopper@example.test"});
    if(target.includes("/rpc/checkout_order")) return Response.json({order_id:88,status:"pending_payment"});
    if(target.includes("/rpc/prepare_payment_session")) return Response.json({id:paymentSessionId,amount:99,expires_at:new Date(Date.now()+25*60_000).toISOString(),provider_session_id:null,needs_expiration:false});
    if(target==="https://api.stripe.com/v1/checkout/sessions") return Response.json({id:"cs_test_restore",url:"https://checkout.stripe.com/c/pay/cs_test_restore",livemode:false});
    if(target.includes("/rpc/attach_payment_provider_session")) return Response.json(true);
    if(target.includes("/rest/v1/payment_sessions?")) return Response.json([{id:paymentSessionId,order_id:88,amount:99,status:"open",provider_session_id:"cs_test_restore"}]);
    if(target.includes("/rpc/process_payment_session_event")) return Response.json({applied:true,status:"paid"});
    return Response.json({});
  }});
  const headers={cookie:"tezly_access=jwt-access-test","content-type":"application/json",origin:"http://127.0.0.1"};
  const created=await fetch(`${base}/api/checkout`,{method:"POST",headers,body:JSON.stringify({addressId:2,checkoutKey:"123e4567-e89b-42d3-a456-426614174001",paymentMethod:"stripe_test"})});
  assert.equal(created.status,201);
  assert.deepEqual(await created.json(),{order_id:88,status:"pending_payment"});
  const checkout=await fetch(`${base}/api/payments/checkout-session`,{method:"POST",headers,body:JSON.stringify({orderId:88})});
  assert.equal(checkout.status,200);
  assert.equal((await checkout.json()).checkoutUrl,"https://checkout.stripe.com/c/pay/cs_test_restore");
  const stripeEvent={id:"evt_restore",type:"checkout.session.completed",livemode:false,data:{object:{id:"cs_test_restore",mode:"payment",livemode:false,payment_status:"paid",client_reference_id:"88",currency:"inr",amount_total:9900,metadata:{payment_session_id:paymentSessionId}}}};
  const raw=Buffer.from(JSON.stringify(stripeEvent)); const timestamp=Math.floor(Date.now()/1000);
  const signature=createHmac("sha256",env.STRIPE_WEBHOOK_SECRET).update(`${timestamp}.`).update(raw).digest("hex");
  const webhook=await fetch(`${base}/api/webhooks/stripe`,{method:"POST",headers:{"stripe-signature":`t=${timestamp},v1=${signature}`},body:raw});
  assert.equal(webhook.status,200);
  assert.deepEqual(await webhook.json(),{received:true,processed:true});
  const checkoutRpc=seen.find(x=>x.target.includes("/rpc/checkout_order"));
  assert.equal(JSON.parse(checkoutRpc.options.body).p_payment_method,"stripe_test");
  assert.ok(seen.some(x=>x.target.includes("/rpc/process_payment_session_event")));
});

test("COD checkout corrective migration treats jsonb_array_elements output as a JSONB value", async () => {
  const sql=await readFile(new URL("./supabase/migrations/202612050001_fix_checkout_jsonb_record_alias.sql",import.meta.url),"utf8");
  assert.match(sql,/create or replace function public\.checkout_order\(p_address_id integer/);
  assert.match(sql,/jsonb_array_elements\(v_bill->'outcomes'\) as outcome\(value\)\s+where outcome\.value->>'status'='capped'/);
  assert.doesNotMatch(sql,/jsonb_array_elements\(v_bill->'outcomes'\)\s+e\s+where e->>/);
  assert.match(sql,/p_payment_method='cod'/);
  assert.match(sql,/update public\.inventory set stock=stock-/);
});

test("checkout line loops dereference JSONB values rather than PL/pgSQL records", async () => {
  const sql=await readFile(new URL("./supabase/migrations/202612050002_fix_checkout_line_record_alias.sql",import.meta.url),"utf8");
  assert.equal((sql.match(/from jsonb_array_elements\(v_bill->'lines'\) as line_item\(value\)/g)||[]).length,2);
  assert.equal((sql.match(/v_line\.value->>'(?:id|qty)'/g)||[]).length,5);
  assert.doesNotMatch(sql,/v_line->>/);
  assert.match(sql,/update public\.inventory set stock=stock-\(\(v_line\.value->>'qty'\)::integer\)/);
  assert.match(sql,/where v\.id=\(v_line\.value->>'id'\)::integer/);
});

test("admin API is protected before it can query catalogue data", async (t) => {
  let calls=0;
  const base=await listen(t,{env:configured,fetchImpl:async()=>{calls++;return Response.json({});}});
  const response=await fetch(`${base}/api/admin/summary`);
  assert.equal(response.status,401);
  assert.equal(calls,0);
});

test("admin authorization rejects authenticated ordinary users before admin data access", async (t) => {
  const seen=[];
  const base=await listen(t,{env:configured,fetchImpl:async(url,options)=>{
    const target=String(url);seen.push({target,options});
    if(target.endsWith("/auth/v1/user")) return Response.json({id:"ordinary-user",email:"shopper@example.test"});
    return Response.json([]);
  }});
  const response=await fetch(`${base}/api/admin/summary`,{headers:{cookie:"tezly_access=jwt-user"}});
  assert.equal(response.status,403);
  assert.equal((await response.json()).error.code,"forbidden");
  assert.equal(seen.length,1);
  assert.ok(!seen.some((entry)=>entry.target.includes("/rest/v1/")));
});

test("admin session uses the server allowlist without querying profiles.role", async (t) => {
  const seen=[];
  const base=await listen(t,{env:configured,fetchImpl:async(url,options)=>{
    const target=String(url);seen.push({target,options});
    if(target.endsWith("/auth/v1/user")) return Response.json({id:"admin-1",email:"admin@example.test"});
    return Response.json([]);
  }});
  const response=await fetch(`${base}/api/admin/session`,{headers:{cookie:"tezly_access=jwt-admin-test"}});
  assert.equal(response.status,200);
  const body=await response.json();
  assert.deepEqual(body,{authorized:true});
  assert.ok(!seen.some((entry)=>entry.target.includes("/profiles")));
  assert.equal(JSON.stringify(body).includes(configured.SUPABASE_SERVICE_ROLE_KEY),false);
});

test("admin inventory update maps the existing quantity input to the stock column", async (t) => {
  const seen=[];
  const base=await listen(t,{env:configured,fetchImpl:async(url,options)=>{
    const target=String(url); seen.push({target,options});
    if(target.endsWith("/auth/v1/user")) return Response.json({id:"admin-1",email:"admin@example.test"});
    if(target.includes("/rest/v1/profiles?")) return Response.json([{role:"admin"}]);
    if(target.includes("/rest/v1/inventory?")) return Response.json([{store_id:7,variant_id:3,stock:5,price:149,max_per_order:6}]);
    return Response.json({});
  }});
  const response=await fetch(`${base}/api/admin/inventory`,{method:"PATCH",headers:{cookie:"tezly_access=jwt-admin-test","content-type":"application/json",origin:"http://127.0.0.1"},body:JSON.stringify({storeId:7,variantId:3,quantity:5})});
  assert.equal(response.status,200);
  const inventory=seen.find(x=>x.target.includes("/rest/v1/inventory?")&&x.options.method==="PATCH");
  assert.equal(inventory.options.body,JSON.stringify({stock:5}));
  assert.match(inventory.target,/store_id=eq\.7/);
  assert.match(inventory.target,/variant_id=eq\.3/);
});

test("admin reads use the confirmed catalog, order, payment, and order-line schema", async (t) => {
  const seen=[];
  const base=await listen(t,{env:configured,fetchImpl:async(url,options)=>{
    const target=String(url);seen.push({target,options});
    if(target.endsWith("/auth/v1/user")) return Response.json({id:"admin-1",email:"admin@example.test"});
    if(target.includes("/rest/v1/profiles?")) return Response.json([{role:"admin"}]);
    if(target.includes("/rest/v1/orders?")) return Response.json([{id:12,store_id:7,bill:{grand_total:162},payment_mode:"cod",status:"placed",eta_minutes:12,placed_at:"2026-12-05T10:00:00Z",delivered_at:null}]);
    if(target.includes("/rest/v1/order_lines?")) return Response.json([{order_id:12,variant_id:3,name:"Mangoes",unit_label:"500 g",emoji:"🥭",qty:1,unit_price:149,mrp:179}]);
    if(target.includes("/rest/v1/payment_sessions?")) return Response.json([{amount:167,status:"paid"}]);
    if(target.includes("/rest/v1/products?")) return Response.json([{id:2}]);
    if(target.includes("/rest/v1/stores?")) return Response.json([{id:7}]);
    if(target.includes("/rest/v1/categories?")) return Response.json([{id:1,parent_id:null,name:"Fruit",slug:"fruit",emoji:"🍎",sort:2}]);
    if(target.includes("/rest/v1/support_tickets?")) return Response.json([{id:5,order_id:12,message:"Missing item",status:"open",created_at:"2026-12-05T10:01:00Z",priority:"private/unexpected"},{id:6}]);
    if(target.includes("/rest/v1/variants?")) return Response.json([{id:3,product_id:2,unit_label:"500 g",mrp:179,products:{id:2,name:"Mangoes",brand:"Farm",description:"",emoji:"🥭",tags:[],category_id:1,categories:{id:1,name:"Fruit",slug:"fruit",emoji:"🍎"}},inventory:[{store_id:7,price:149,stock:8,max_per_order:6}]}]);
    return Response.json([]);
  }});
  const headers={cookie:"tezly_access=jwt-admin-test"};
  const [summary,categories,stores,orders,tickets,catalog]=await Promise.all([
    fetch(`${base}/api/admin/summary`,{headers}),fetch(`${base}/api/admin/categories`,{headers}),fetch(`${base}/api/admin/stores`,{headers}),
    fetch(`${base}/api/admin/orders`,{headers}),fetch(`${base}/api/admin/tickets`,{headers}),fetch(`${base}/api/admin/catalog`,{headers}),
  ]);
  assert.deepEqual(await summary.json(),{orders:1,paidRevenue:167,openOrders:1,products:1,stores:1});
  assert.deepEqual(await categories.json(),[{id:1,parent_id:null,name:"Fruit",slug:"fruit",emoji:"🍎",sort:2}]);
  assert.deepEqual(await stores.json(),{stores:[{id:7}],zones:[],deliveryZonesAvailable:false});
  const [order]=await orders.json();assert.equal(order.items[0].name,"Mangoes");assert.equal(order.bill.grand_total,162);
  const ticketRows=await tickets.json();
  assert.deepEqual(ticketRows,[
    {id:5,order_id:12,category:null,message:"Missing item",status:"open",created_at:"2026-12-05T10:01:00Z"},
    {id:6,order_id:null,category:null,message:null,status:null,created_at:null},
  ]);
  assert.equal((await catalog.json())[0].price,149);
  const ordersQuery=seen.find(x=>x.target.includes("/rest/v1/orders?")).target;
  assert.match(ordersQuery,/status/);assert.match(ordersQuery,/payment_mode/);assert.match(ordersQuery,/bill/);assert.match(ordersQuery,/placed_at/);
  assert.ok(seen.some(x=>x.target.includes("/rest/v1/order_lines?")));
  assert.ok(seen.every(x=>!/(delivery_zones|order_items|postal_code|grand_total_paise|payment_status|fulfillment_status)/.test(x.target)));
  const adminDataCalls=seen.filter(x=>x.target.includes("/rest/v1/"));
  assert.ok(adminDataCalls.length>=10);
  assert.ok(adminDataCalls.every(x=>x.options.headers.apikey===configured.SUPABASE_SERVICE_ROLE_KEY&&x.options.headers.authorization===`Bearer ${configured.SUPABASE_SERVICE_ROLE_KEY}`));
  assert.ok(!seen.some(x=>x.target.includes("/profiles")));
  const ticketsQuery=seen.find(x=>x.target.includes("/rest/v1/support_tickets?")).target;
  assert.match(ticketsQuery,/select=\*/);
  assert.ok(!/(category|priority|message|status|created_at)=/.test(ticketsQuery));
});

test("support ticket creation retries without category only when the database confirms that column is absent", async (t) => {
  const seen=[];
  const base=await listen(t,{env:configured,fetchImpl:async(url,options)=>{
    const target=String(url);seen.push({target,options,body:options.body&&JSON.parse(options.body)});
    if(target.endsWith("/auth/v1/user")) return Response.json({id:"shopper-1",email:"shopper@example.test"});
    if(target.includes("/rest/v1/support_tickets?select=*")&&seen.filter(x=>x.target.includes("/rest/v1/support_tickets?")).length===1) {
      return Response.json({code:"PGRST204",message:"Could not find the 'category' column of 'support_tickets' in the schema cache"},{status:400});
    }
    if(target.includes("/rest/v1/support_tickets?select=*")) return Response.json([{id:21,order_id:8,message:"Missing item",status:"open"}]);
    return Response.json({});
  }});
  const response=await fetch(`${base}/api/support/tickets`,{method:"POST",headers:{cookie:"tezly_access=jwt-shopper","content-type":"application/json",origin:"http://127.0.0.1"},body:JSON.stringify({orderId:8,category:"missing_item",message:"Missing item"})});
  assert.equal(response.status,201);
  assert.deepEqual(await response.json(),{id:21,order_id:8,category:null,message:"Missing item",status:"open",created_at:null});
  const inserts=seen.filter(x=>x.target.includes("/rest/v1/support_tickets?select=*")&&x.options.method==="POST");
  assert.equal(inserts.length,2);
  assert.equal(inserts[0].body.category,"missing_item");
  assert.ok(!Object.hasOwn(inserts[1].body,"category"));
});

test("support ticket creation preserves category when the existing schema accepts it", async (t) => {
  const seen=[];
  const base=await listen(t,{env:configured,fetchImpl:async(url,options)=>{
    const target=String(url);seen.push({target,options,body:options.body&&JSON.parse(options.body)});
    if(target.endsWith("/auth/v1/user")) return Response.json({id:"shopper-1",email:"shopper@example.test"});
    if(target.includes("/rest/v1/support_tickets?select=*")) return Response.json([{id:22,order_id:8,category:"damaged_item",message:"Damaged item",status:"open"}]);
    return Response.json({});
  }});
  const response=await fetch(`${base}/api/support/tickets`,{method:"POST",headers:{cookie:"tezly_access=jwt-shopper","content-type":"application/json",origin:"http://127.0.0.1"},body:JSON.stringify({orderId:8,category:"damaged_item",message:"Damaged item"})});
  assert.equal(response.status,201);
  assert.equal((await response.json()).category,"damaged_item");
  const inserts=seen.filter(x=>x.target.includes("/rest/v1/support_tickets?")&&x.options.method==="POST");
  assert.equal(inserts.length,1);
  assert.equal(inserts[0].body.category,"damaged_item");
});

test("admin catalog and category writes use actual schema fields and validate inventory safely", async (t) => {
  const seen=[];
  const base=await listen(t,{env:configured,fetchImpl:async(url,options)=>{
    const target=String(url);seen.push({target,options,body:options.body&&JSON.parse(options.body)});
    if(target.endsWith("/auth/v1/user")) return Response.json({id:"admin-1",email:"admin@example.test"});
    if(target.includes("/rest/v1/profiles?")) return Response.json([{role:"admin"}]);
    if(target.includes("/rest/v1/inventory?")&&options.method==="PATCH") return Response.json([{store_id:7,variant_id:3,price:140,stock:5,max_per_order:4}]);
    if(target.includes("/rest/v1/inventory?")) return Response.json([{store_id:7,variant_id:3,price:149,stock:8,max_per_order:6}]);
    if(target.includes("/rest/v1/variants?")&&options.method==="PATCH") return Response.json([{id:3,product_id:2,unit_label:"1 kg",mrp:190}]);
    if(target.includes("/rest/v1/variants?")) return Response.json([{mrp:179}]);
    if(target.includes("/rest/v1/categories?")) return Response.json([{id:9,parent_id:null,name:"Fruit",slug:"fruit",emoji:"🍎",sort:3}]);
    if(target.includes("/rest/v1/products?")) return Response.json([{id:2,name:"Apples",brand:"Farm",category_id:1,description:"Fresh",attributes:{},emoji:"🍎",tags:[]}]);
    return Response.json({});
  }});
  const headers={cookie:"tezly_access=jwt-admin-test","content-type":"application/json",origin:"http://127.0.0.1"};
  const call=(path,method,body)=>fetch(`${base}${path}`,{method,headers,body:JSON.stringify(body)});
  assert.equal((await call("/api/admin/categories","POST",{name:"Fruit",slug:"fruit",emoji:"🍎",sort:3})).status,201);
  assert.equal((await call("/api/admin/categories/9","PATCH",{sort:4,emoji:"🍏"})).status,200);
  assert.equal((await call("/api/admin/products/2","PATCH",{name:"Apples",categoryId:1,tags:["fresh"]})).status,200);
  assert.equal((await call("/api/admin/variants/3","PATCH",{unitLabel:"1 kg",mrp:190})).status,200);
  assert.equal((await call("/api/admin/inventory","PATCH",{storeId:7,variantId:3,price:140,quantity:5,maxPerOrder:4})).status,200);
  const categoryInsert=seen.find(x=>x.target.includes("/rest/v1/categories?")&&x.options.method==="POST");
  assert.deepEqual(categoryInsert.body,{name:"Fruit",slug:"fruit",emoji:"🍎",sort:3});
  const categoryUpdate=seen.find(x=>x.target.includes("/rest/v1/categories?id=eq.9"));
  assert.deepEqual(categoryUpdate.body,{emoji:"🍏",sort:4});
  const productUpdate=seen.find(x=>x.target.includes("/rest/v1/products?id=eq.2"));
  assert.deepEqual(productUpdate.body,{name:"Apples",tags:["fresh"],category_id:1});
  const variantUpdate=seen.find(x=>x.target.includes("/rest/v1/variants?id=eq.3"));
  assert.deepEqual(variantUpdate.body,{unit_label:"1 kg",mrp:190});
  const inventoryUpdate=seen.find(x=>x.target.includes("/rest/v1/inventory?")&&x.options.method==="PATCH");
  assert.deepEqual(inventoryUpdate.body,{stock:5,price:140,max_per_order:4});
  assert.ok(seen.every(x=>!/(product_variants|price_paise|mrp_paise|sort_order|tint|hint|active|admin_create_product)/.test(x.target+x.options.body)));
  const writes=seen.filter(x=>x.options.method==="POST"||x.options.method==="PATCH");
  assert.ok(writes.every(x=>x.options.headers.apikey===configured.SUPABASE_SERVICE_ROLE_KEY&&x.options.headers.authorization===`Bearer ${configured.SUPABASE_SERVICE_ROLE_KEY}`));
});

test("admin product emoji rejects markup and accepts ordinary emoji", async (t) => {
  const seen=[];
  const base=await listen(t,{env:configured,fetchImpl:async(url,options)=>{
    const target=String(url); seen.push({target,options,body:options.body&&JSON.parse(options.body)});
    if(target.endsWith("/auth/v1/user")) return Response.json({id:"admin-1",email:"admin@example.test"});
    if(target.includes("/rest/v1/products?")) return Response.json([{id:2,name:"Mangoes",emoji:"🥭"}]);
    return Response.json({});
  }});
  const headers={cookie:"tezly_access=jwt-admin-test","content-type":"application/json",origin:"http://127.0.0.1"};
  const update=(emoji)=>fetch(`${base}/api/admin/products/2`,{method:"PATCH",headers,body:JSON.stringify({emoji})});
  const malicious=await update("<img src=x onerror=alert(1)>");
  assert.equal(malicious.status,400);
  assert.equal(seen.some((entry)=>entry.target.includes("/rest/v1/products?")),false);

  const ordinary=await update("🥭");
  assert.equal(ordinary.status,200);
  const productWrite=seen.find((entry)=>entry.target.includes("/rest/v1/products?"));
  assert.equal(productWrite.body.emoji,"🥭");
});

test("admin rejects unsafe or unsupported writes without touching the database", async (t) => {
  const seen=[];
  const base=await listen(t,{env:configured,fetchImpl:async(url,options)=>{
    const target=String(url);seen.push({target,method:options.method});
    if(target.endsWith("/auth/v1/user")) return Response.json({id:"admin-1",email:"admin@example.test"});
    if(target.includes("/rest/v1/profiles?")) return Response.json([{role:"admin"}]);
    return Response.json([]);
  }});
  const headers={cookie:"tezly_access=jwt-admin-test","content-type":"application/json",origin:"http://127.0.0.1"};
  for(const [method,path,body] of [
    ["POST","/api/admin/products",{name:"Unsafe multi-row create"}],
    ["POST","/api/admin/stores",{name:"Unknown schema"}],
    ["PATCH","/api/admin/stores/7",{name:"Unknown schema"}],
    ["POST","/api/admin/zones",{name:"No zone table"}],
    ["PATCH","/api/admin/zones/1",{name:"No zone table"}],
    ["PATCH","/api/admin/orders/12/status",{status:"delivered"}],
    ["PATCH","/api/admin/tickets/5",{status:"resolved"}],
  ]) {
    const response=await fetch(`${base}${path}`,{method,headers,body:JSON.stringify(body)});
    assert.equal(response.status,501,path);
  }
  const badQuantity=await fetch(`${base}/api/admin/inventory`,{method:"PATCH",headers,body:JSON.stringify({storeId:7,variantId:3,quantity:-1})});
  assert.equal(badQuantity.status,400);
  assert.ok(!seen.some(x=>x.method==="POST"||x.method==="PATCH"));
});

test("admin dashboard refresh isolates section failures", async () => {
  const source=await readFile(new URL("./admin.js",import.meta.url),"utf8");
  assert.match(source,/Promise\.allSettled\(jobs\.map/);
  assert.match(source,/data\.errors\[name\]=result\.reason/);
  assert.match(source,/Some sections could not be loaded/);
  assert.match(source,/api\("\/api\/admin\/session"\)/);
  assert.match(source,/t\.category\|\|"Support request"/);
  assert.match(source,/t\.message\|\|"No description provided"/);
  assert.match(source,/t\.status\|\|"Status unavailable"/);
});

test("compatibility migration uses existing catalog and order-line names with additive cart/payment support", async () => {
  const sql=await readFile(new URL("./supabase/migrations/202612040001_cart_checkout_compat.sql",import.meta.url),"utf8");
  assert.match(sql,/create table if not exists public\.carts/);
  assert.match(sql,/references public\.variants\(id\)/);
  assert.match(sql,/update public\.inventory set stock=stock-/);
  assert.match(sql,/public\.order_lines\(order_id,variant_id,name,unit_label,emoji,qty,unit_price,mrp\)/);
  assert.match(sql,/checkout_key uuid/);
  assert.match(sql,/provider_session_id text/);
  assert.match(sql,/create table if not exists public\.carts\s*\(\s*id integer/);
  assert.match(sql,/payment_sessions add column if not exists order_id integer references public\.orders\(id\)/);
  assert.match(sql,/p_payment_session_id uuid/);
  assert.match(sql,/eta_minutes,placed_at,checkout_key\)[\s\S]*?end,v_eta,now\(\),p_checkout_key/);
  assert.match(sql,/status='open'/);
  assert.match(sql,/if p_lat is null or p_lng is null or not \(p_lat between -90 and 90\) or not \(p_lng between -180 and 180\)/);
  assert.match(sql,/update public\.payment_sessions set status='expired' where id=v_session\.id/);
  assert.doesNotMatch(sql,/payment_sessions[^;]*status='pending'/s);
  assert.doesNotMatch(sql,/public\.(?:carts|cart_items|orders|variants|stores)\([^)]*bigint|p_(?:store|variant|address|order)_id bigint|p_payment_session_id bigint/);
  assert.match(sql,/alter table public\.carts enable row level security/);
  assert.match(sql,/revoke all privileges on table public\.carts, public\.cart_items from public, anon, authenticated/);
  assert.match(sql,/grant select on public\.carts, public\.cart_items to authenticated/);
  assert.match(sql,/if exists\(select 1 from public\.payment_sessions where order_id=v_order\.id and status='paid'\)/);
  assert.match(sql,/v_order\.status<>'pending_payment'/);
  assert.match(sql,/Inventory row missing; cancellation was not completed/);
  assert.match(sql,/for v_line in select variant_id,qty from public\.order_lines where order_id=v_order\.id and variant_id is not null order by variant_id loop\s+update public\.inventory set stock=stock\+v_line\.qty/);
  assert.match(sql,/order by i\.variant_id for update of i/);
  assert.match(sql,/if not found then raise exception 'Inventory changed; review your cart'/);
  assert.match(sql,/prepare_order_cancellation/);
  assert.match(sql,/revoke all on function public\.process_payment_session_event\(uuid,text,text,boolean\) from public, anon, authenticated/);
  assert.match(sql,/set status=case when p_event_type='checkout\.session\.expired' then 'expired' else 'failed' end/);
  assert.match(sql,/Unsupported payment event state/);
  assert.match(sql,/from pg_policies where schemaname='public'/);
  assert.doesNotMatch(sql,/public\.product_variants|public\.order_items|i\.quantity\s*-\s*i\.reserved/);
});

test("Stripe Checkout uses the authenticated payment session amount and attaches one provider session", async (t) => {
  const env={...configured,STRIPE_SECRET_KEY:"sk_test_fake",STRIPE_WEBHOOK_SECRET:"whsec_fake"};
  const seen=[];
  const base=await listen(t,{env,fetchImpl:async(url,options)=>{
    const target=String(url); seen.push({target,options});
    if(target.endsWith("/auth/v1/user")) return Response.json({id:"u-1",email:"shopper@example.test"});
    if(target.includes("/rpc/prepare_payment_session")) return Response.json({id:"5bf4d1c0-3982-4e4a-9b38-618ab3c67a01",amount:167,expires_at:new Date(Date.now()+25*60_000).toISOString(),provider_session_id:null,needs_expiration:false});
    if(target==="https://api.stripe.com/v1/checkout/sessions") return Response.json({id:"cs_test_1",url:"https://checkout.stripe.com/c/pay/cs_test_1",livemode:false});
    if(target.includes("/rpc/attach_payment_provider_session")) return Response.json(true);
    return Response.json({});
  }});
  const response=await fetch(`${base}/api/payments/checkout-session`,{method:"POST",headers:{cookie:"tezly_access=jwt-access-test","content-type":"application/json",origin:"http://127.0.0.1"},body:JSON.stringify({orderId:7,amount:1})});
  assert.equal(response.status,200);
  assert.deepEqual(await response.json(),{checkoutUrl:"https://checkout.stripe.com/c/pay/cs_test_1",sessionId:"cs_test_1"});
  const stripe=seen.find(x=>x.target==="https://api.stripe.com/v1/checkout/sessions");
  const form=new URLSearchParams(stripe.options.body);
  assert.equal(form.get("line_items[0][price_data][unit_amount]"),"16700");
  assert.equal(form.get("metadata[payment_session_id]"),"5bf4d1c0-3982-4e4a-9b38-618ab3c67a01");
  assert.equal(form.get("client_reference_id"),"7");
  assert.match(stripe.options.headers.authorization,/^Bearer sk_test_/);
  assert.ok(stripe.options.headers["idempotency-key"]);
  const attach=seen.find(x=>x.target.includes("/rpc/attach_payment_provider_session"));
  assert.equal(JSON.parse(attach.options.body).p_payment_session_id,"5bf4d1c0-3982-4e4a-9b38-618ab3c67a01");
});

test("Stripe retry expires a stale open session before creating one replacement session", async (t) => {
  const env={...configured,STRIPE_SECRET_KEY:"sk_test_fake",STRIPE_WEBHOOK_SECRET:"whsec_fake"};
  const oldId="5bf4d1c0-3982-4e4a-9b38-618ab3c67a01",newId="a11e47e6-bd2c-44ac-843c-e46bd4a16afe";
  const seen=[]; let prepareCount=0;
  const base=await listen(t,{env,fetchImpl:async(url,options)=>{
    const target=String(url); seen.push({target,options});
    if(target.endsWith("/auth/v1/user")) return Response.json({id:"u-1",email:"shopper@example.test"});
    if(target.includes("/rpc/prepare_payment_session")) {
      prepareCount++;
      if(prepareCount===1) return Response.json({id:oldId,amount:167,expires_at:new Date(Date.now()-60_000).toISOString(),provider_session_id:"cs_test_old",needs_expiration:true});
      return Response.json({id:newId,amount:167,expires_at:new Date(Date.now()+25*60_000).toISOString(),provider_session_id:null,needs_expiration:false});
    }
    if(target==="https://api.stripe.com/v1/checkout/sessions/cs_test_old") return Response.json({id:"cs_test_old",livemode:false,status:"open",url:"https://checkout.stripe.com/c/pay/cs_test_old"});
    if(target==="https://api.stripe.com/v1/checkout/sessions/cs_test_old/expire") return Response.json({id:"cs_test_old",livemode:false,status:"expired"});
    if(target.includes("/rpc/mark_payment_session_failed_after_expiry")) return Response.json(true);
    if(target==="https://api.stripe.com/v1/checkout/sessions") return Response.json({id:"cs_test_new",url:"https://checkout.stripe.com/c/pay/cs_test_new",livemode:false});
    if(target.includes("/rpc/attach_payment_provider_session")) return Response.json(true);
    return Response.json({});
  }});
  const response=await fetch(`${base}/api/payments/checkout-session`,{method:"POST",headers:{cookie:"tezly_access=jwt-access-test","content-type":"application/json",origin:"http://127.0.0.1"},body:JSON.stringify({orderId:7})});
  assert.equal(response.status,200);
  assert.deepEqual(await response.json(),{checkoutUrl:"https://checkout.stripe.com/c/pay/cs_test_new",sessionId:"cs_test_new"});
  assert.equal(prepareCount,2);
  const targets=seen.map(x=>x.target);
  const expireIndex=targets.indexOf("https://api.stripe.com/v1/checkout/sessions/cs_test_old/expire");
  const markIndex=targets.findIndex(x=>x.includes("/rpc/mark_payment_session_failed_after_expiry"));
  const secondPrepareIndex=targets.map((x,i)=>x.includes("/rpc/prepare_payment_session")?i:-1).filter(i=>i>=0)[1];
  const createIndex=targets.indexOf("https://api.stripe.com/v1/checkout/sessions");
  assert.ok(expireIndex>=0&&expireIndex<markIndex&&markIndex<secondPrepareIndex&&secondPrepareIndex<createIndex);
  assert.equal(targets.filter(x=>x==="https://api.stripe.com/v1/checkout/sessions").length,1);
  const mark=seen[markIndex];
  assert.equal(JSON.parse(mark.options.body).p_payment_session_id,oldId);
  const attach=seen.find(x=>x.target.includes("/rpc/attach_payment_provider_session"));
  assert.equal(JSON.parse(attach.options.body).p_payment_session_id,newId);
});

test("already-paid order is rejected before Stripe can create another charge session", async (t) => {
  const env={...configured,STRIPE_SECRET_KEY:"sk_test_fake",STRIPE_WEBHOOK_SECRET:"whsec_fake"};
  const seen=[];
  const base=await listen(t,{env,fetchImpl:async(url,options)=>{
    const target=String(url); seen.push(target);
    if(target.endsWith("/auth/v1/user")) return Response.json({id:"u-1",email:"shopper@example.test"});
    if(target.includes("/rpc/prepare_payment_session")) return Response.json({code:"P0001",message:"Order already has a confirmed payment"},{status:400});
    return Response.json({});
  }});
  const response=await fetch(`${base}/api/payments/checkout-session`,{method:"POST",headers:{cookie:"tezly_access=jwt-access-test","content-type":"application/json",origin:"http://127.0.0.1"},body:JSON.stringify({orderId:7})});
  assert.equal(response.status,400);
  assert.match((await response.json()).error.message,/confirmed payment/);
  assert.ok(!seen.some(x=>x==="https://api.stripe.com/v1/checkout/sessions"));
  assert.ok(!seen.some(x=>x.endsWith("/expire")));
  assert.ok(!seen.some(x=>x.includes("/rpc/attach_payment_provider_session")));
});

test("Stripe webhook verifies the payment-session snapshot and delegates idempotent status transition", async (t) => {
  const env={...configured,STRIPE_SECRET_KEY:"sk_test_fake",STRIPE_WEBHOOK_SECRET:"whsec_fake"};
  const event={id:"evt_test_1",type:"checkout.session.completed",livemode:false,data:{object:{id:"cs_test_1",mode:"payment",livemode:false,payment_status:"paid",client_reference_id:"8",currency:"inr",amount_total:16700,metadata:{payment_session_id:"5bf4d1c0-3982-4e4a-9b38-618ab3c67a01"}}}};
  const raw=Buffer.from(JSON.stringify(event)); const timestamp=Math.floor(Date.now()/1000);
  const signature=createHmac("sha256",env.STRIPE_WEBHOOK_SECRET).update(`${timestamp}.`).update(raw).digest("hex");
  const seen=[];
  const base=await listen(t,{env,fetchImpl:async(url,options)=>{
    seen.push({url:String(url),headers:options.headers,body:options.body&&JSON.parse(options.body)});
    if(String(url).includes("/rest/v1/payment_sessions?")) return Response.json([{id:"5bf4d1c0-3982-4e4a-9b38-618ab3c67a01",order_id:8,amount:167,status:"open",provider_session_id:"cs_test_1"}]);
    if(String(url).includes("/rpc/process_payment_session_event")) return Response.json({applied:true,status:"paid"});
    return Response.json({});
  }});
  const response=await fetch(`${base}/api/webhooks/stripe`,{method:"POST",headers:{"stripe-signature":`t=${timestamp},v1=${signature}`},body:raw});
  assert.equal(response.status,200);
  assert.deepEqual(await response.json(),{received:true,processed:true});
  assert.equal(seen[0].headers.apikey,env.SUPABASE_SERVICE_ROLE_KEY);
  assert.equal(seen[0].headers.authorization,`Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`);
  assert.equal(seen[1].body.p_payment_session_id,"5bf4d1c0-3982-4e4a-9b38-618ab3c67a01");
  assert.equal(seen[1].body.p_provider_session_id,"cs_test_1");
  assert.equal(seen[1].body.p_paid,true);
});

test("Stripe success after inventory release is surfaced as a safe anomaly without placing the order", async (t) => {
  const env={...configured,STRIPE_SECRET_KEY:"sk_test_fake",STRIPE_WEBHOOK_SECRET:"whsec_fake"};
  const paymentId="5bf4d1c0-3982-4e4a-9b38-618ab3c67a01";
  const event={id:"evt_success_after_release",type:"checkout.session.completed",livemode:false,data:{object:{id:"cs_test_late_success",mode:"payment",livemode:false,payment_status:"paid",client_reference_id:"8",currency:"inr",amount_total:16700,metadata:{payment_session_id:paymentId},payment_method_details:{card:{last4:"4242"}}}}};
  const raw=Buffer.from(JSON.stringify(event)); const timestamp=Math.floor(Date.now()/1000);
  const signature=createHmac("sha256",env.STRIPE_WEBHOOK_SECRET).update(`${timestamp}.`).update(raw).digest("hex");
  const logs=[];
  const base=await listen(t,{env,fetchImpl:async(url)=>{
    if(String(url).includes("/rest/v1/payment_sessions?")) return Response.json([{id:paymentId,order_id:8,amount:167,status:"expired",provider_session_id:"cs_test_late_success"}]);
    if(String(url).includes("/rpc/process_payment_session_event")) return Response.json({applied:false,status:"payment_succeeded_after_inventory_release"});
    return Response.json({});
  },logger:{error(){},info:(...args)=>logs.push(args)}});
  const response=await fetch(`${base}/api/webhooks/stripe`,{method:"POST",headers:{"stripe-signature":`t=${timestamp},v1=${signature}`},body:raw});
  assert.equal(response.status,200);
  assert.deepEqual(await response.json(),{received:true,processed:false,anomaly:true});
  assert.equal(logs.length,1);
  assert.equal(logs[0][0],"[stripe webhook]");
  assert.deepEqual(JSON.parse(logs[0][1]),{
    eventId:"evt_success_after_release",eventType:"checkout.session.completed",
    outcome:"anomaly_payment_succeeded_after_inventory_release",
  });
  assert.equal(JSON.stringify(logs).includes("cs_test_late_success"),false);
  assert.equal(JSON.stringify(logs).includes("4242"),false);
  assert.equal(JSON.stringify(logs).includes(env.STRIPE_SECRET_KEY),false);
});

test("Stripe expiration webhook records expired status through the service-role RPC", async (t) => {
  const env={...configured,STRIPE_SECRET_KEY:"sk_test_fake",STRIPE_WEBHOOK_SECRET:"whsec_fake"};
  const event={id:"evt_test_expired",type:"checkout.session.expired",livemode:false,data:{object:{id:"cs_test_expired",mode:"payment",livemode:false,payment_status:"unpaid",client_reference_id:"8",currency:"inr",amount_total:16700,metadata:{payment_session_id:"5bf4d1c0-3982-4e4a-9b38-618ab3c67a01"}}}};
  const raw=Buffer.from(JSON.stringify(event)); const timestamp=Math.floor(Date.now()/1000);
  const signature=createHmac("sha256",env.STRIPE_WEBHOOK_SECRET).update(`${timestamp}.`).update(raw).digest("hex");
  const seen=[];
  const logs=[];
  const base=await listen(t,{env,fetchImpl:async(url,options)=>{
    seen.push({url:String(url),headers:options.headers,body:options.body&&JSON.parse(options.body)});
    if(String(url).includes("/rest/v1/payment_sessions?")) return Response.json([{id:"5bf4d1c0-3982-4e4a-9b38-618ab3c67a01",order_id:8,amount:167,status:"open",provider_session_id:"cs_test_expired"}]);
    if(String(url).includes("/rpc/process_payment_session_event")) return Response.json({applied:true,status:"expired"});
    return Response.json({});
  },logger:{error(){},info:(...args)=>logs.push(args)}});
  const response=await fetch(`${base}/api/webhooks/stripe`,{method:"POST",headers:{"stripe-signature":`t=${timestamp},v1=${signature}`},body:raw});
  assert.equal(response.status,200);
  assert.deepEqual(await response.json(),{received:true,processed:true});
  const rpc=seen.find(x=>x.url.includes("/rpc/process_payment_session_event"));
  assert.equal(rpc.body.p_event_type,"checkout.session.expired");
  assert.equal(rpc.body.p_paid,false);
  assert.equal(rpc.headers.apikey,env.SUPABASE_SERVICE_ROLE_KEY);
  assert.match(logs[0][1],/"eventId":"evt_test_expired"/);
  assert.match(logs[0][1],/"eventType":"checkout\.session\.expired"/);
  assert.match(logs[0][1],/"outcome":"processed"/);
});

test("checkout.session.expired is processed idempotently after cancellation already expired its row", async (t) => {
  const env={...configured,STRIPE_SECRET_KEY:"sk_test_fake",STRIPE_WEBHOOK_SECRET:"whsec_fake"};
  const paymentId="5bf4d1c0-3982-4e4a-9b38-618ab3c67a01";
  const event={id:"evt_expired_after_cancel",type:"checkout.session.expired",livemode:false,data:{object:{id:"cs_test_expired",mode:"payment",livemode:false,payment_status:"unpaid",client_reference_id:"8",currency:"inr",amount_total:16700,metadata:{payment_session_id:paymentId}}}};
  const raw=Buffer.from(JSON.stringify(event)); const timestamp=Math.floor(Date.now()/1000);
  const signature=createHmac("sha256",env.STRIPE_WEBHOOK_SECRET).update(`${timestamp}.`).update(raw).digest("hex");
  const seen=[]; const logs=[];
  const base=await listen(t,{env,fetchImpl:async(url,options)=>{
    const target=String(url); seen.push({target,body:options.body&&JSON.parse(options.body)});
    if(target.includes("/rest/v1/payment_sessions?")) return Response.json([{id:paymentId,order_id:8,amount:167,status:"expired",provider_session_id:"cs_test_expired"}]);
    if(target.includes("/rpc/process_payment_session_event")) return Response.json({applied:true,status:"expired"});
    return Response.json({});
  },logger:{error(){},info:(...args)=>logs.push(args)}});
  const response=await fetch(`${base}/api/webhooks/stripe`,{method:"POST",headers:{"stripe-signature":`t=${timestamp},v1=${signature}`},body:raw});
  assert.equal(response.status,200);
  assert.deepEqual(await response.json(),{received:true,processed:true});
  const rpc=seen.find((entry)=>entry.target.includes("/rpc/process_payment_session_event"));
  assert.deepEqual(rpc.body,{p_payment_session_id:paymentId,p_event_type:"checkout.session.expired",p_provider_session_id:"cs_test_expired",p_paid:false});
  assert.deepEqual(JSON.parse(logs[0][1]),{eventId:"evt_expired_after_cancel",eventType:"checkout.session.expired",outcome:"processed"});
  const migration=await readFile("supabase/migrations/202612060001_idempotent_checkout_expiry_webhook.sql","utf8");
  assert.match(migration,/if v_session\.status='expired' and p_event_type='checkout\.session\.expired' and not p_paid then\s+return jsonb_build_object\('applied',true,'status','expired'\)/);
  assert.ok(migration.indexOf("if v_session.status='paid'")<migration.indexOf("if v_session.status='expired' and p_event_type='checkout.session.expired'"));
});

test("checkout.session.expired never changes a paid payment session", async (t) => {
  const env={...configured,STRIPE_SECRET_KEY:"sk_test_fake",STRIPE_WEBHOOK_SECRET:"whsec_fake"};
  const paymentId="5bf4d1c0-3982-4e4a-9b38-618ab3c67a01";
  const event={id:"evt_expired_paid",type:"checkout.session.expired",livemode:false,data:{object:{id:"cs_test_paid",mode:"payment",livemode:false,payment_status:"unpaid",client_reference_id:"8",currency:"inr",amount_total:16700,metadata:{payment_session_id:paymentId}}}};
  const raw=Buffer.from(JSON.stringify(event)); const timestamp=Math.floor(Date.now()/1000);
  const signature=createHmac("sha256",env.STRIPE_WEBHOOK_SECRET).update(`${timestamp}.`).update(raw).digest("hex");
  const seen=[]; const logs=[];
  const base=await listen(t,{env,fetchImpl:async(url,options)=>{
    const target=String(url); seen.push({target,body:options.body&&JSON.parse(options.body)});
    if(target.includes("/rest/v1/payment_sessions?")) return Response.json([{id:paymentId,order_id:8,amount:167,status:"paid",provider_session_id:"cs_test_paid"}]);
    if(target.includes("/rpc/process_payment_session_event")) return Response.json({applied:false,status:"paid"});
    return Response.json({});
  },logger:{error(){},info:(...args)=>logs.push(args)}});
  const response=await fetch(`${base}/api/webhooks/stripe`,{method:"POST",headers:{"stripe-signature":`t=${timestamp},v1=${signature}`},body:raw});
  assert.equal(response.status,200);
  assert.deepEqual(await response.json(),{received:true,processed:false});
  const rpc=seen.find((entry)=>entry.target.includes("/rpc/process_payment_session_event"));
  assert.equal(rpc.body.p_paid,false);
  assert.deepEqual(JSON.parse(logs[0][1]),{eventId:"evt_expired_paid",eventType:"checkout.session.expired",outcome:"ignored"});
});

test("Stripe Checkout cancellation expires only a verified open session and marks it expired", async (t) => {
  const env={...configured,STRIPE_SECRET_KEY:"sk_test_fake",STRIPE_WEBHOOK_SECRET:"whsec_fake"};
  const paymentId="5bf4d1c0-3982-4e4a-9b38-618ab3c67a01";
  const seen=[];
  const base=await listen(t,{env,fetchImpl:async(url,options)=>{
    const target=String(url); seen.push({target,options});
    if(target.endsWith("/auth/v1/user")) return Response.json({id:"u-1",email:"shopper@example.test"});
    if(target.includes("/rest/v1/payment_sessions?")) return Response.json([{id:paymentId,user_id:"u-1",order_id:8,amount:167,status:"open",provider_session_id:"cs_test_cancel"}]);
    if(target==="https://api.stripe.com/v1/checkout/sessions/cs_test_cancel") return Response.json({id:"cs_test_cancel",livemode:false,status:"open",payment_status:"unpaid",mode:"payment",client_reference_id:"8",currency:"inr",amount_total:16700,metadata:{payment_session_id:paymentId}});
    if(target==="https://api.stripe.com/v1/checkout/sessions/cs_test_cancel/expire") return Response.json({id:"cs_test_cancel",livemode:false,status:"expired",payment_status:"unpaid",mode:"payment",client_reference_id:"8",currency:"inr",amount_total:16700,metadata:{payment_session_id:paymentId}});
    if(target.includes("/rpc/mark_payment_session_failed_after_expiry")) return Response.json(true);
    return Response.json({});
  }});
  const response=await fetch(`${base}/api/payments/cancel-checkout-session`,{method:"POST",headers:{cookie:"tezly_access=jwt-access-test","content-type":"application/json",origin:"http://127.0.0.1"},body:JSON.stringify({orderId:8})});
  assert.equal(response.status,200);
  assert.deepEqual(await response.json(),{cancelled:true,status:"expired"});
  const targets=seen.map((entry)=>entry.target);
  assert.ok(targets.indexOf("https://api.stripe.com/v1/checkout/sessions/cs_test_cancel")<targets.indexOf("https://api.stripe.com/v1/checkout/sessions/cs_test_cancel/expire"));
  const update=seen.find((entry)=>entry.target.includes("/rpc/mark_payment_session_failed_after_expiry"));
  assert.deepEqual(JSON.parse(update.options.body),{p_payment_session_id:paymentId,p_provider_session_id:"cs_test_cancel",p_user_id:"u-1"});
  assert.equal(update.options.headers.apikey,env.SUPABASE_SERVICE_ROLE_KEY);
});

test("Stripe Checkout cancellation does not touch an already-paid payment session", async (t) => {
  const env={...configured,STRIPE_SECRET_KEY:"sk_test_fake",STRIPE_WEBHOOK_SECRET:"whsec_fake"};
  const seen=[];
  const base=await listen(t,{env,fetchImpl:async(url,options)=>{
    const target=String(url); seen.push(target);
    if(target.endsWith("/auth/v1/user")) return Response.json({id:"u-1",email:"shopper@example.test"});
    if(target.includes("/rest/v1/payment_sessions?")) return Response.json([{id:"5bf4d1c0-3982-4e4a-9b38-618ab3c67a01",user_id:"u-1",order_id:8,amount:167,status:"paid",provider_session_id:"cs_test_paid"}]);
    return Response.json({});
  }});
  const response=await fetch(`${base}/api/payments/cancel-checkout-session`,{method:"POST",headers:{cookie:"tezly_access=jwt-access-test","content-type":"application/json",origin:"http://127.0.0.1"},body:JSON.stringify({orderId:8})});
  assert.equal(response.status,200);
  assert.deepEqual(await response.json(),{cancelled:false,status:"paid"});
  assert.ok(!seen.some((target)=>target.includes("api.stripe.com")||target.includes("mark_payment_session_failed_after_expiry")));
});

test("Stripe Checkout cancellation leaves a session untouched if Stripe reports payment already completed", async (t) => {
  const env={...configured,STRIPE_SECRET_KEY:"sk_test_fake",STRIPE_WEBHOOK_SECRET:"whsec_fake"};
  const paymentId="5bf4d1c0-3982-4e4a-9b38-618ab3c67a01";
  const seen=[];
  const base=await listen(t,{env,fetchImpl:async(url,options)=>{
    const target=String(url); seen.push(target);
    if(target.endsWith("/auth/v1/user")) return Response.json({id:"u-1",email:"shopper@example.test"});
    if(target.includes("/rest/v1/payment_sessions?")) return Response.json([{id:paymentId,user_id:"u-1",order_id:8,amount:167,status:"open",provider_session_id:"cs_test_paid"}]);
    if(target==="https://api.stripe.com/v1/checkout/sessions/cs_test_paid") return Response.json({id:"cs_test_paid",livemode:false,status:"complete",payment_status:"paid",mode:"payment",client_reference_id:"8",currency:"inr",amount_total:16700,metadata:{payment_session_id:paymentId}});
    return Response.json({});
  }});
  const response=await fetch(`${base}/api/payments/cancel-checkout-session`,{method:"POST",headers:{cookie:"tezly_access=jwt-access-test","content-type":"application/json",origin:"http://127.0.0.1"},body:JSON.stringify({orderId:8})});
  assert.equal(response.status,200);
  assert.deepEqual(await response.json(),{cancelled:false,status:"paid"});
  assert.ok(!seen.some((target)=>target.endsWith("/expire")||target.includes("mark_payment_session_failed_after_expiry")));
});

test("Stripe Checkout cancellation respects a concurrent successful-payment transition", async (t) => {
  const env={...configured,STRIPE_SECRET_KEY:"sk_test_fake",STRIPE_WEBHOOK_SECRET:"whsec_fake"};
  const paymentId="5bf4d1c0-3982-4e4a-9b38-618ab3c67a01";
  let paymentReadCount=0;
  const seen=[];
  const base=await listen(t,{env,fetchImpl:async(url,options)=>{
    const target=String(url); seen.push({target,options});
    if(target.endsWith("/auth/v1/user")) return Response.json({id:"u-1",email:"shopper@example.test"});
    if(target.includes("/rest/v1/payment_sessions?")) {
      paymentReadCount++;
      return Response.json([{id:paymentId,user_id:"u-1",order_id:8,amount:167,status:paymentReadCount===1?"open":"paid",provider_session_id:"cs_test_race"}]);
    }
    if(target==="https://api.stripe.com/v1/checkout/sessions/cs_test_race") return Response.json({id:"cs_test_race",livemode:false,status:"open",payment_status:"unpaid",mode:"payment",client_reference_id:"8",currency:"inr",amount_total:16700,metadata:{payment_session_id:paymentId}});
    if(target==="https://api.stripe.com/v1/checkout/sessions/cs_test_race/expire") return Response.json({id:"cs_test_race",livemode:false,status:"expired",payment_status:"unpaid",mode:"payment",client_reference_id:"8",currency:"inr",amount_total:16700,metadata:{payment_session_id:paymentId}});
    if(target.includes("/rpc/mark_payment_session_failed_after_expiry")) return Response.json(false);
    return Response.json({});
  }});
  const response=await fetch(`${base}/api/payments/cancel-checkout-session`,{method:"POST",headers:{cookie:"tezly_access=jwt-access-test","content-type":"application/json",origin:"http://127.0.0.1"},body:JSON.stringify({orderId:8})});
  assert.equal(response.status,200);
  assert.deepEqual(await response.json(),{cancelled:false,status:"paid"});
  assert.ok(seen.some(({target})=>target.includes("/rpc/mark_payment_session_failed_after_expiry")));
  assert.ok(seen.some(({target})=>target.includes("/payment_sessions?select=status&id=")));
});

test("Stripe webhook acknowledges and safely logs ignored events", async (t) => {
  const env={...configured,STRIPE_SECRET_KEY:"sk_test_fake",STRIPE_WEBHOOK_SECRET:"whsec_fake"};
  const event={id:"evt_ignored_test",type:"customer.created",livemode:false,data:{object:{id:"cus_test"}}};
  const raw=Buffer.from(JSON.stringify(event)); const timestamp=Math.floor(Date.now()/1000);
  const signature=createHmac("sha256",env.STRIPE_WEBHOOK_SECRET).update(`${timestamp}.`).update(raw).digest("hex");
  const logs=[];
  const base=await listen(t,{env,fetchImpl:async()=>{throw new Error("ignored events must not access Supabase or Stripe");},logger:{error(){},info:(...args)=>logs.push(args)}});
  const response=await fetch(`${base}/api/webhooks/stripe`,{method:"POST",headers:{"stripe-signature":`t=${timestamp},v1=${signature}`},body:raw});
  assert.equal(response.status,200);
  assert.deepEqual(await response.json(),{received:true,ignored:true});
  assert.equal(logs.length,1);
  assert.equal(logs[0][0],"[stripe webhook]");
  assert.deepEqual(JSON.parse(logs[0][1]),{eventId:"evt_ignored_test",eventType:"customer.created",outcome:"ignored"});
  assert.equal(logs[0].join(" ").includes(env.STRIPE_WEBHOOK_SECRET),false);
  assert.equal(logs[0].join(" ").includes("cus_test"),false);
});

test("Stripe async payment failure is distinguished from expiration", async (t) => {
  const env={...configured,STRIPE_SECRET_KEY:"sk_test_fake",STRIPE_WEBHOOK_SECRET:"whsec_fake"};
  const event={id:"evt_test_failed",type:"checkout.session.async_payment_failed",livemode:false,data:{object:{id:"cs_test_failed",mode:"payment",livemode:false,payment_status:"unpaid",client_reference_id:"8",currency:"inr",amount_total:16700,metadata:{payment_session_id:"5bf4d1c0-3982-4e4a-9b38-618ab3c67a01"}}}};
  const raw=Buffer.from(JSON.stringify(event)); const timestamp=Math.floor(Date.now()/1000);
  const signature=createHmac("sha256",env.STRIPE_WEBHOOK_SECRET).update(`${timestamp}.`).update(raw).digest("hex");
  const seen=[];
  const base=await listen(t,{env,fetchImpl:async(url,options)=>{
    seen.push({url:String(url),headers:options.headers,body:options.body&&JSON.parse(options.body)});
    if(String(url).includes("/rest/v1/payment_sessions?")) return Response.json([{id:"5bf4d1c0-3982-4e4a-9b38-618ab3c67a01",order_id:8,amount:167,status:"open",provider_session_id:"cs_test_failed"}]);
    if(String(url).includes("/rpc/process_payment_session_event")) return Response.json({applied:true,status:"failed"});
    return Response.json({});
  }});
  const response=await fetch(`${base}/api/webhooks/stripe`,{method:"POST",headers:{"stripe-signature":`t=${timestamp},v1=${signature}`},body:raw});
  assert.equal(response.status,200);
  const rpc=seen.find(x=>x.url.includes("/rpc/process_payment_session_event"));
  assert.equal(rpc.body.p_event_type,"checkout.session.async_payment_failed");
  assert.equal(rpc.body.p_paid,false);
  assert.equal(rpc.headers.apikey,env.SUPABASE_SERVICE_ROLE_KEY);
});

test("authenticated order history maps existing rupee bill and order_lines fields to the UI contract", async (t) => {
  const seen=[];
  const base=await listen(t,{env:configured,fetchImpl:async(url,options)=>{
    seen.push({url:String(url),headers:options.headers,body:options.body&&JSON.parse(options.body)});
    if(String(url).endsWith("/auth/v1/user")) return Response.json({id:"u-1",email:"shopper@example.test"});
    if(String(url).includes("/rpc/get_my_orders")) return Response.json([{id:5,store_id:7,address_snapshot:{area:"Kondapur"},bill:{items_total:149,mrp_total:179,delivery_fee:0,handling_fee:13,grand_total:162},payment_mode:"cod",status:"placed",placed_at:"2026-12-04T10:00:00Z",eta_minutes:null,payment_session_status:null,lines:[{variant_id:3,name:"Mangoes",unit_label:"500 g",emoji:"🥭",qty:1,unit_price:149,mrp:179}]}]);
    return Response.json({});
  }});
  const response=await fetch(`${base}/api/orders`,{headers:{cookie:"tezly_access=jwt-access-test"}});
  const responseText=await response.text();
  assert.equal(response.status,200,responseText);
  const [order]=JSON.parse(responseText);
  assert.equal(order.id,"5");
  assert.equal(order.status,"placed");
  assert.equal(order.bill.grandTotal,162);
  assert.deepEqual(order.bill.lines[0],{id:3,name:"Mangoes",brand:"",unit:"500 g",emoji:"🥭",qty:1,price:149,lineTotal:149});
  assert.ok(seen.some(x=>x.url.includes("/rpc/get_my_orders")));
  assert.ok(seen.every(x=>x.headers.authorization==="Bearer jwt-access-test"));
});

test("address reads and writes use owner-scoped compatibility RPCs, not delivery_zones columns", async (t) => {
  const seen=[];
  const base=await listen(t,{env:configured,fetchImpl:async(url,options)=>{
    seen.push({url:String(url),body:options.body&&JSON.parse(options.body)});
    if(String(url).endsWith("/auth/v1/user")) return Response.json({id:"u-1",email:"shopper@example.test"});
    if(String(url).includes("/rpc/get_my_addresses")) return Response.json([{id:2,label:"Home",line1:"12 Market Road",area:"Kondapur",delivery_zones:{store_id:7,name:"Kondapur"}}]);
    if(String(url).includes("/rpc/save_my_address")) return Response.json({id:2,label:"Home",line1:"12 Market Road",area:"Kondapur",delivery_zones:{store_id:null,name:"Kondapur"}});
    if(String(url).includes("/rpc/checkout_order")) return Response.json({order_id:17,status:"placed"});
    return Response.json({});
  }});
  const list=await fetch(`${base}/api/addresses?store_id=7`,{headers:{cookie:"tezly_access=jwt-access-test"}});
  assert.equal(list.status,200);
  const listed=await list.json();
  assert.equal(listed[0].delivery_zones.store_id,7);
  const saved=await fetch(`${base}/api/addresses`,{method:"POST",headers:{cookie:"tezly_access=jwt-access-test","content-type":"application/json",origin:"http://127.0.0.1"},body:JSON.stringify({label:"Home",line1:"12 Market Road",area:"Kondapur",storeId:7,lat:17.4621,lng:78.3564})});
  assert.equal(saved.status,201);
  assert.equal((await saved.json()).delivery_zones.store_id,7);
  assert.ok(seen.some(x=>x.url.includes("/rpc/get_my_addresses")));
  const save=seen.find(x=>x.url.includes("/rpc/save_my_address"));
  assert.deepEqual(save.body,{p_label:"Home",p_line1:"12 Market Road",p_area:"Kondapur",p_lat:17.4621,p_lng:78.3564});
  const missingCoordinates=await fetch(`${base}/api/addresses`,{method:"POST",headers:{cookie:"tezly_access=jwt-access-test","content-type":"application/json",origin:"http://127.0.0.1"},body:JSON.stringify({label:"Home",line1:"12 Market Road",area:"Kondapur",storeId:7})});
  assert.equal(missingCoordinates.status,400);
  const invalidCoordinates=await fetch(`${base}/api/addresses`,{method:"POST",headers:{cookie:"tezly_access=jwt-access-test","content-type":"application/json",origin:"http://127.0.0.1"},body:JSON.stringify({label:"Home",line1:"12 Market Road",area:"Kondapur",storeId:7,lat:91,lng:78})});
  assert.equal(invalidCoordinates.status,400);
  assert.equal(seen.filter(x=>x.url.includes("/rpc/save_my_address")).length,1);
  const checkout=await fetch(`${base}/api/checkout`,{method:"POST",headers:{cookie:"tezly_access=jwt-access-test","content-type":"application/json",origin:"http://127.0.0.1"},body:JSON.stringify({addressId:2,checkoutKey:"123e4567-e89b-42d3-a456-426614174000",paymentMethod:"cod"})});
  assert.equal(checkout.status,201);
  const checkoutRpc=seen.find(x=>x.url.includes("/rpc/checkout_order"));
  assert.equal(checkoutRpc.body.p_address_id,2);
  assert.equal(checkoutRpc.body.p_payment_method,"cod");
  assert.equal((await checkout.json()).status,"placed");
});

test("database checkout preserves placed status for COD and pending_payment for Stripe", async () => {
  const sql=await readFile(new URL("./supabase/migrations/202612050002_fix_checkout_line_record_alias.sql",import.meta.url),"utf8");
  assert.match(sql,/case when p_payment_method='cod' then 'placed' else 'pending_payment' end/);
  assert.match(sql,/if p_payment_method='stripe_test' then\s+insert into public\.payment_sessions/);
});

test("order cancellation and reorder remain authenticated and use compatibility functions", async (t) => {
  const seen=[];
  const base=await listen(t,{env:configured,fetchImpl:async(url,options)=>{
    const target=String(url); seen.push({target,options,body:options.body&&JSON.parse(options.body)});
    if(target.endsWith("/auth/v1/user")) return Response.json({id:"u-1",email:"shopper@example.test"});
    if(target.includes("/rpc/prepare_order_cancellation")) return Response.json({order_id:8,status:"placed",payment_sessions:[]});
    if(target.includes("/rpc/cancel_my_order")) return Response.json({ok:true,status:"cancelled"});
    if(target.includes("/rpc/reorder_my_order")) return Response.json({store_id:7,lines:[{id:3,quantity:1}]});
    if(target.includes("/rpc/get_my_cart")) return Response.json({store_id:7,lines:[{id:3,quantity:1}]});
    return Response.json({});
  }});
  const cancelled=await fetch(`${base}/api/orders/8/cancel`,{method:"POST",headers:{cookie:"tezly_access=jwt-access-test","content-type":"application/json",origin:"http://127.0.0.1"},body:"{}"});
  assert.equal(cancelled.status,200);
  const reordered=await fetch(`${base}/api/orders/8/reorder`,{method:"POST",headers:{cookie:"tezly_access=jwt-access-test","content-type":"application/json",origin:"http://127.0.0.1"},body:"{}"});
  assert.equal(reordered.status,200);
  assert.deepEqual(await reordered.json(),{storeId:7,lines:[{id:3,qty:1}]});
  assert.ok(seen.some(x=>x.target.includes("/rpc/cancel_my_order")&&x.options.headers.authorization==="Bearer jwt-access-test"));
  assert.ok(seen.some(x=>x.target.includes("/rpc/reorder_my_order")&&x.options.headers.authorization==="Bearer jwt-access-test"));
});

test("online cancellation expires and verifies Stripe before marking the session expired or restoring stock", async (t) => {
  const env={...configured,STRIPE_SECRET_KEY:"sk_test_fake",STRIPE_WEBHOOK_SECRET:"whsec_fake"};
  const seen=[];
  const base=await listen(t,{env,fetchImpl:async(url,options)=>{
    const target=String(url); seen.push({target,options,body:options.body&&JSON.parse(options.body)});
    if(target.endsWith("/auth/v1/user")) return Response.json({id:"u-1",email:"shopper@example.test"});
    if(target.includes("/rpc/prepare_order_cancellation")) return Response.json({order_id:8,status:"pending_payment",payment_sessions:[{id:"5bf4d1c0-3982-4e4a-9b38-618ab3c67a01",status:"open",provider_session_id:"cs_test_41"}]});
    if(target==="https://api.stripe.com/v1/checkout/sessions/cs_test_41") return Response.json({id:"cs_test_41",livemode:false,status:"open"});
    if(target==="https://api.stripe.com/v1/checkout/sessions/cs_test_41/expire") return Response.json({id:"cs_test_41",livemode:false,status:"expired"});
    if(target.includes("/rpc/mark_payment_session_failed_after_expiry")) return Response.json(true);
    if(target.includes("/rpc/cancel_my_order")) return Response.json({ok:true,status:"cancelled"});
    return Response.json({});
  }});
  const response=await fetch(`${base}/api/orders/8/cancel`,{method:"POST",headers:{cookie:"tezly_access=jwt-access-test","content-type":"application/json",origin:"http://127.0.0.1"},body:"{}"});
  assert.equal(response.status,200);
  const targets=seen.map(x=>x.target);
  assert.ok(targets.indexOf("https://api.stripe.com/v1/checkout/sessions/cs_test_41/expire") < targets.findIndex(x=>x.includes("/rpc/mark_payment_session_failed_after_expiry")));
  assert.ok(targets.findIndex(x=>x.includes("/rpc/mark_payment_session_failed_after_expiry")) < targets.findIndex(x=>x.includes("/rpc/cancel_my_order")));
  const mark=seen.find(x=>x.target.includes("/rpc/mark_payment_session_failed_after_expiry"));
  assert.equal(mark.options.headers.apikey,env.SUPABASE_SERVICE_ROLE_KEY);
  assert.equal(mark.body.p_provider_session_id,"cs_test_41");
  assert.equal(mark.body.p_payment_session_id,"5bf4d1c0-3982-4e4a-9b38-618ab3c67a01");
});

test("online cancellation does not proceed when Stripe expiration is not confirmed", async (t) => {
  const env={...configured,STRIPE_SECRET_KEY:"sk_test_fake",STRIPE_WEBHOOK_SECRET:"whsec_fake"};
  const seen=[];
  const base=await listen(t,{env,fetchImpl:async(url,options)=>{
    const target=String(url); seen.push(target);
    if(target.endsWith("/auth/v1/user")) return Response.json({id:"u-1",email:"shopper@example.test"});
    if(target.includes("/rpc/prepare_order_cancellation")) return Response.json({order_id:8,status:"pending_payment",payment_sessions:[{id:"5bf4d1c0-3982-4e4a-9b38-618ab3c67a01",status:"open",provider_session_id:"cs_test_41"}]});
    if(target==="https://api.stripe.com/v1/checkout/sessions/cs_test_41") return Response.json({id:"cs_test_41",livemode:false,status:"open"});
    if(target.endsWith("/expire")) return Response.json({id:"cs_test_41",livemode:false,status:"open"});
    return Response.json({});
  }});
  const response=await fetch(`${base}/api/orders/8/cancel`,{method:"POST",headers:{cookie:"tezly_access=jwt-access-test","content-type":"application/json",origin:"http://127.0.0.1"},body:"{}"});
  assert.equal(response.status,409);
  assert.ok(!seen.some(x=>x.includes("/rpc/mark_payment_session_failed_after_expiry")));
  assert.ok(!seen.some(x=>x.includes("/rpc/cancel_my_order")));
});
