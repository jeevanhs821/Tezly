import { categories as demoCategories, locations, products as demoProducts } from "./data.js";
import { canCancel, createSession, priceCart, refundDecision, resolveLocation, rules, searchProducts, simulateOrder } from "./services.js";
import { createCheckoutSubmission } from "./checkout-flow.mjs";
import { escapeHtml as esc } from "./safe-html.mjs";

const KEY = "tezly-recreated-demo-v1";
const state = loadState();
let categories = [...demoCategories];
let products = [...demoProducts];
let backendActive = false;
let backendUser = null;
let paymentProvider = "manual";
let savedAddresses = [];
let pendingCheckoutKey = null;
let pendingAddressCoordinates = null;
const checkoutSubmission = createCheckoutSubmission();
const $ = (q, root = document) => root.querySelector(q);
const $$ = (q, root = document) => [...root.querySelectorAll(q)];
const root = $("#overlay-root");
let activeCategory = "";
let currentQuery = "";
let sort = "featured";
let toastTimer;
let orderTimer;
let lastAssistantPicks = [];

function loadState() {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || "{}");
    return { cart: raw.cart ?? [], location: raw.location ?? null, email: raw.email ?? null, address: raw.address ?? null, orders: raw.orders ?? [], session: raw.session ?? null };
  } catch { return { cart: [], location: null, email: null, address: null, orders: [], session: null }; }
}
function save() {
  const saved = backendActive && backendUser
    ? { location: state.location, tip: state.tip, donate: state.donate }
    : state;
  localStorage.setItem(KEY, JSON.stringify(saved));
}
async function apiRequest(path, options = {}) {
  const response = await fetch(path, { credentials: "same-origin", ...options, headers: { ...(options.body ? { "content-type": "application/json" } : {}), ...(options.headers || {}) } });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data?.error?.message || "The request could not be completed.");
  return data;
}
function apiJson(method, body) { return { method, body: JSON.stringify(body) }; }
function asLocalPrice(remote) {
  const bill = remote.bill || {};
  const toRupees = (value) => Number(value || 0) / 100;
  const lines = (remote.lines || []).map((line) => ({ ...line, price: toRupees(line.price_paise), mrp: toRupees(line.mrp_paise), qty: Number(line.qty), lineTotal: toRupees(line.line_total_paise) }));
  return { lines, dropped: remote.dropped || [], outcomes: remote.outcomes || [], bill: {
    lines, itemsTotal: toRupees(bill.items_total_paise), mrpTotal: toRupees(bill.mrp_total_paise), savings: toRupees(bill.savings_paise),
    deliveryFee: toRupees(bill.delivery_fee_paise), handlingFee: toRupees(bill.handling_fee_paise), smallCartFee: toRupees(bill.small_cart_fee_paise),
    surgeFee: toRupees(bill.surge_fee_paise), tip: toRupees(bill.tip_paise), donation: toRupees(bill.donation_paise), grandTotal: toRupees(bill.grand_total_paise),
  } };
}
async function loadRemoteCart() {
  const cart = await apiRequest("/api/cart");
  state.cart = cart.lines || [];
  state.remoteStoreId = cart.storeId;
  const tipPaise = Math.round(Number(state.tip || 0) * 100);
  const price = await apiRequest(`/api/cart/price?tip_paise=${tipPaise}&donation=${Boolean(state.donate)}`);
  state.remotePricing = asLocalPrice(price);
  updateCartCount();
  renderProducts();
}
async function loadRemoteAccount() {
  const session = await apiRequest("/api/auth/session");
  backendUser = session.user;
  state.email = backendUser?.email || null;
  if (!backendUser) { state.cart = []; state.orders = []; state.address = null; savedAddresses = []; return; }
  const [cart, addresses, orders] = await Promise.all([
    apiRequest("/api/cart"), apiRequest(`/api/addresses${state.location?.storeId ? `?store_id=${encodeURIComponent(state.location.storeId)}` : ""}`), apiRequest("/api/orders"),
  ]);
  state.cart = cart.lines || [];
  state.remoteStoreId = cart.storeId;
  savedAddresses = addresses.map((a) => ({ id: Number(a.id), label: a.label, line1: a.line1, area: a.area ?? a.delivery_zones?.name, zoneId: Number(a.zone_id), storeId: Number(a.delivery_zones?.store_id || 0), recipientName: a.recipient_name, phone: a.phone, postalCode: a.postal_code }));
  state.orders = orders;
}
async function loadRemoteCatalogue(storeId = null) {
  const [nextCategories, nextProducts] = await Promise.all([
    apiRequest("/api/categories"), apiRequest(`/api/products${storeId ? `?store_id=${encodeURIComponent(storeId)}` : ""}`),
  ]);
  categories = nextCategories.length ? nextCategories : demoCategories;
  products = nextProducts;
  renderAll();
}
async function initializeBackend() {
  try {
    const [config, health] = await Promise.all([apiRequest("/api/config"), apiRequest("/api/health")]);
    paymentProvider = config.paymentProvider || "manual";
    if (!config.backendEnabled || health.database !== "available") return;
    backendActive = true;
    const stored = state.location?.label ? await apiRequest(`/api/availability?location=${encodeURIComponent(state.location.label)}`) : null;
    if (stored?.serviceable) state.location = stored;
    else state.location = null;
    await loadRemoteCatalogue(state.location?.storeId);
    await loadRemoteAccount();
    updateHeader(); renderCategories(); renderProducts();
    if (!backendUser) { state.cart = []; state.orders = []; state.address = null; }
    const returnedOrderId = new URL(location.href).searchParams.get("order_id");
    const paymentReturn = new URL(location.href).searchParams.has("payment_return");
    const paymentCancelled = new URL(location.href).searchParams.has("payment_cancelled");
    if (backendUser && returnedOrderId && (paymentReturn || paymentCancelled)) {
      history.replaceState(null, "", location.pathname);
      if (paymentReturn) {
        const returnedOrder = state.orders.find((order) => String(order.id) === returnedOrderId);
        notify(returnedOrder?.paymentStatus === "paid" ? "Payment confirmed. Your order is being prepared." : "Payment received; confirmation is still pending.");
        if (returnedOrder) showOrders(String(returnedOrder.id));
      } else {
        try {
          const result = await apiRequest("/api/payments/cancel-checkout-session", apiJson("POST", { orderId: Number(returnedOrderId) }));
          state.orders = await apiRequest("/api/orders");
          const returnedOrder = state.orders.find((order) => String(order.id) === returnedOrderId);
          if (returnedOrder) showOrders(String(returnedOrder.id));
          notify(result.status === "paid" ? "Payment was already confirmed. Your order is being prepared." : "Payment was cancelled. Your order is saved and can be paid from order tracking.");
        } catch (error) {
          const returnedOrder = state.orders.find((order) => String(order.id) === returnedOrderId);
          if (returnedOrder) showOrders(String(returnedOrder.id));
          notify(`Could not confirm payment cancellation. Check order tracking before retrying. ${error.message}`);
        }
      }
    }
  } catch (error) {
    backendActive = false;
    notify(`Backend unavailable; using the local demo. ${error.message}`);
  }
}
function money(n) { return `₹${Number(n).toFixed(Number.isInteger(Number(n)) ? 0 : 2)}`; }
function deliveryEtaText(value, unit = "min") {
  if (value == null || value === "") return "Fast delivery";
  const minutes = Number(value);
  return Number.isFinite(minutes) && minutes > 0 ? `Delivery in ${minutes} ${unit}` : "Fast delivery";
}
function notify(message) { const el = $("#toast"); el.textContent = message; el.classList.add("show"); clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.remove("show"), 2300); }
function qty(id) { return state.cart.find((x) => x.id === id)?.qty ?? 0; }
function setQty(id, value) {
  if (backendActive && !backendUser) { showLogin("cart"); notify("Sign in to save your cart to your account."); return; }
  if (backendActive && backendUser && !Number.isSafeInteger(Number(state.location?.storeId))) { notify("Choose a delivery area before adding items."); return; }
  const product = products.find((p) => p.id === id); if (!product) return;
  const existing = state.cart.find((x) => x.id === id);
  const requested = Math.max(0, Math.min(20, Math.floor(value)));
  if (!requested) state.cart = state.cart.filter((x) => x.id !== id);
  else if (existing) existing.qty = requested;
  else state.cart.push({ id, qty: requested });
  state.remotePricing = null;
  save(); updateCartCount(); renderProducts();
  if (backendActive && backendUser) {
    apiRequest("/api/cart/items", apiJson("PUT", { storeId: Number(state.location.storeId), variantId: id, quantity: requested }))
      .then(() => loadRemoteCart()).catch((error) => { notify(error.message); loadRemoteCart().catch(() => {}); });
  }
}
function updateCartCount() { $("#cart-count").textContent = state.cart.reduce((n, x) => n + x.qty, 0); }
function updateHeader() {
  const l = state.location; $("#location-title").textContent = l?.label ?? "Choose your location";
  $("#location-subtitle").textContent = l ? deliveryEtaText(l.etaMinutes, "minutes") : "See what’s available near you";
  $("#eta-label").textContent = l ? deliveryEtaText(l.etaMinutes) : "Quick delivery";
  $("#account-label").textContent = state.email ? "Account" : "Login";
  updateCartCount();
}
function visibleProducts() {
  return searchProducts(products, currentQuery, activeCategory, sort);
}
function renderCategories() {
  $("#categories").innerHTML = categories.map((c) => {
    const name = esc(c.name);
    return `<button type="button" class="category-card ${activeCategory === c.name ? "active" : ""}" data-category="${name}" aria-pressed="${activeCategory === c.name}" aria-label="Shop ${name}"><span class="category-art" style="background:${c.tint || "#f1f7eb"}" aria-hidden="true">${esc(c.emoji || "🛒")}</span><b>${name}</b><small>${esc(c.hint || "Shop everyday essentials")}</small></button>`;
  }).join("");
}
function renderProducts() {
  const list = visibleProducts();
  $("#product-title").textContent = currentQuery ? `Results for “${currentQuery}”` : activeCategory || "Today’s little joys";
  $("#product-kicker").textContent = currentQuery ? `${list.length} GOOD ${list.length === 1 ? "FIND" : "FINDS"} FOR YOU` : activeCategory ? "A FEW GOOD THINGS IN THIS AISLE" : "THE GOOD STUFF, RIGHT THIS WAY";
  $("#active-filters").innerHTML = activeCategory || currentQuery ? `<button class="filter-chip" id="clear-filter">${activeCategory ? esc(activeCategory) : `Search: ${esc(currentQuery)}`} · clear ×</button>` : "";
  $("#product-grid").innerHTML = list.length ? list.map((p) => `<article class="product-card" data-category="${esc(p.category)}"><div class="product-visual"><span class="product-badge">${p.stock ? esc(p.badge) : "SOLD OUT"}</span>${p.mrp > p.price ? `<span class="discount-badge">${Math.round((p.mrp - p.price) / p.mrp * 100)}% OFF</span>` : ""}<span class="product-emoji" role="img" aria-label="${esc(p.name)}">${esc(p.emoji || "🛒")}</span></div><p class="product-brand">${esc(p.brand)}</p><p class="product-name">${esc(p.name)}</p><p class="product-unit">${esc(p.unit)}</p><div class="product-bottom"><span class="product-price">${money(p.price)}<s>${money(p.mrp)}</s></span>${qty(p.id) ? `<span class="qty-control"><button data-qty="${p.id}" data-delta="-1" aria-label="Remove one">−</button><span>${qty(p.id)}</span><button data-qty="${p.id}" data-delta="1" aria-label="Add one">+</button></span>` : `<button class="add-button" data-add="${p.id}" ${p.stock ? "" : "disabled"}>${p.stock ? "ADD +" : "SOLD"}</button>`}</div></article>`).join("") : `<div class="empty-state">No matches just yet. Try another search or browse an aisle.</div>`;
}
function renderAll() { updateHeader(); renderCategories(); renderProducts(); }
function panel(title, body, opts = {}) {
  root.innerHTML = `<div class="scrim" data-close="scrim"><section class="panel ${opts.wide ? "wide" : ""}" role="dialog" aria-modal="true" aria-label="${esc(title)}"><header class="panel-header"><h2>${esc(title)}</h2><button class="close-button" data-close="button" aria-label="Close">×</button></header><div class="panel-content">${body}</div>${opts.footer ? `<footer class="panel-footer">${opts.footer}</footer>` : ""}</section></div>`;
}
function closePanel() { root.innerHTML = ""; }
function showLocation() {
  const body = `<p class="muted">Your store, availability and delivery time depend on where you are.</p><button class="location-option" id="gps-location"><span class="loc-emoji">⌖</span><span><b>Use my current location</b><small>Use your browser’s location permission</small></span></button><div class="step-label">POPULAR AREAS · HYDERABAD</div><div class="location-list">${locations.map((x) => `<button class="location-option" data-location="${esc(x)}"><span class="loc-emoji">📍</span><span><b>${esc(x)}</b><small>Available · about ${x === "Kondapur" ? 10 : 12} min</small></span><span>→</span></button>`).join("")}</div><p class="muted">Area selection is for availability. Your precise location is sent only if you set a delivery pin while saving an account address.</p>`;
  panel("Choose delivery location", body);
}
async function chooseLocation(label) {
  if (backendActive) {
    try {
      const availability = await apiRequest(`/api/availability?location=${encodeURIComponent(label)}`);
      if (!availability.serviceable) { notify("This delivery area is not available yet."); return; }
      state.location = availability;
      if (backendUser) {
        const cart = await apiRequest("/api/cart");
        if (cart.storeId && cart.storeId !== availability.storeId && cart.lines.length) {
          await apiRequest("/api/cart/items", apiJson("PUT", { storeId: availability.storeId, variantId: cart.lines[0].id, quantity: 0 }));
          state.cart = [];
        }
        await loadRemoteCatalogue(availability.storeId);
        await loadRemoteCart();
        const addresses = await apiRequest(`/api/addresses?store_id=${encodeURIComponent(availability.storeId)}`);
        savedAddresses = addresses.map((a) => ({ id: Number(a.id), label: a.label, line1: a.line1, area: a.area ?? a.delivery_zones?.name, zoneId: Number(a.zone_id), storeId: Number(a.delivery_zones?.store_id || 0), recipientName: a.recipient_name, phone: a.phone, postalCode: a.postal_code }));
      } else await loadRemoteCatalogue(availability.storeId);
    } catch (error) { notify(error.message); return; }
  } else {
    state.location = resolveLocation(label);
    if (!state.address) state.address = { label: "Home", line1: "Choose a delivery address at checkout", area: label };
  }
  save(); updateHeader(); closePanel(); notify(`Now showing picks for ${label}`);
}
function showCart() {
  if (backendActive && backendUser) {
    panel("Your cart", `<div class="empty-state">Refreshing your saved cart…</div>`);
    loadRemoteCart().then(() => { if (root.querySelector(".panel[aria-label='Your cart']")) showCartContents(); })
      .catch((error) => { if (root.querySelector(".panel[aria-label='Your cart']")) panel("Your cart", `<div class="cart-note">${esc(error.message)}</div>`); });
    return;
  }
  showCartContents();
}
function showCartContents() {
  let priced = state.remotePricing || priceCart(state.cart, products, { tip: state.tip, donate: state.donate });
  if (priced.outcomes.some((o) => o.status === "capped")) {
    state.cart = state.cart.map((line) => { const result = priced.outcomes.find((o) => o.id === line.id); return result?.status === "capped" ? { ...line, qty: result.qty } : line; });
    save(); priced = backendActive && backendUser ? state.remotePricing || priced : priceCart(state.cart, products, { tip: state.tip, donate: state.donate });
  }
  const lines = priced.lines.map((p) => `<div class="cart-line"><div class="cart-thumb">${esc(p.emoji || "🛒")}</div><div><b>${esc(p.name)}</b><small>${esc(p.unit)} · ${money(p.price)} each</small><span class="stepper"><button data-cart-qty="${p.id}" data-delta="-1">−</button><span>${p.qty}</span><button data-cart-qty="${p.id}" data-delta="1">+</button></span></div><span class="line-price">${money(p.lineTotal)}</span></div>`).join("");
  const dropped = state.cart.filter((l) => priced.dropped.includes(l.id));
  const changes = dropped.length ? `<div class="cart-note">${dropped.map((x) => `${esc(products.find((p) => p.id === x.id)?.name ?? "Item")} is unavailable in this demo store.`).join(" ")} <button data-remove-dropped>Remove unavailable</button></div>` : "";
  const bill = priced.bill;
  const billRows = [["Items total", bill.itemsTotal], ["Delivery", bill.deliveryFee], ["Handling", bill.handlingFee], ...(bill.smallCartFee ? [["Small cart", bill.smallCartFee]] : []), ...(bill.surgeFee ? [["Surge", bill.surgeFee]] : []), ...(bill.tip ? [["Delivery partner tip", bill.tip]] : []), ...(bill.donation ? [["Meal donation", bill.donation]] : [])].map(([k, v]) => `<div class="summary-row"><span>${k}</span><span>${v === 0 && k === "Delivery" ? "FREE" : money(v)}</span></div>`).join("");
  const footer = priced.lines.length ? `<button class="primary-wide" id="checkout-start">Continue to checkout · ${money(bill.grandTotal)} →</button>` : "";
  panel("Your cart", `${state.location ? `<p class="muted">${deliveryEtaText(state.location.etaMinutes)} · ${state.location.label}</p>` : `<button class="location-option" id="cart-location"><span>⌖</span><b>Choose a delivery location to see availability</b></button>`}${lines || `<div class="empty-state">Your cart is waiting for a few good things.</div>`}${changes}${priced.lines.length ? `<div class="summary-card">${billRows}<div class="summary-row total"><span>Total</span><span>${money(bill.grandTotal)}</span></div><div class="muted">Save ${money(bill.savings)} vs. MRP · free delivery over ₹149</div></div><div class="summary-card"><b style="font-size:11px">A little extra care</b><div class="summary-row"><span>Delivery partner tip</span><span>${[0, ...rules.tips].map((n) => `<button class="filter-chip tip-choice ${Number(state.tip ?? 0) === n ? "active" : ""}" data-tip="${n}">${n ? money(n) : "No tip"}</button>`).join(" ")}</span></div><label class="summary-row"><span>Donate ₹1 to a meal</span><input id="donation-toggle" type="checkbox" ${state.donate ? "checked" : ""}></label></div>` : ""}`, { footer });
}
function showLogin(next = "cart") {
  if (backendActive && !state.email) {
    const body = `<p class="muted">Use your Tezly account to sync your cart, addresses, and orders.</p><form id="login-form"><div id="display-name-wrap" hidden><label class="step-label" for="display-name-input">YOUR NAME</label><input class="form-input" id="display-name-input" name="displayName" maxlength="100" autocomplete="name"></div><label class="step-label" for="email-input">EMAIL ADDRESS</label><input class="form-input" id="email-input" name="email" type="email" autocomplete="email" placeholder="you@example.com" required><label class="step-label" for="password-input">PASSWORD</label><input class="form-input" id="password-input" name="password" type="password" minlength="10" maxlength="128" autocomplete="current-password" required><button class="primary-wide" id="auth-submit">Sign in</button></form><button class="text-button" id="auth-mode-toggle" type="button">New to Tezly? Create an account</button>`;
    panel("Welcome to Tezly", body); root.dataset.next = next; root.dataset.authMode = "login"; return;
  }
  const body = state.email ? `<p>You’re signed in as <b>${esc(state.email)}</b>.</p><p class="muted">Demo account data is stored only in this browser.</p><button class="primary-wide account-orders-button" id="orders-open" type="button">View my orders</button><button class="primary-wide" id="logout">Log out</button>` : `<p class="muted">Use any email address to try the local demo sign-in flow. No email is sent.</p><form id="login-form"><label class="step-label" for="email-input">EMAIL ADDRESS</label><input class="form-input" id="email-input" type="email" placeholder="you@example.com" required><button class="primary-wide">Send demo code</button></form><div id="login-code-wrap"></div>`;
  panel(state.email ? "Your account" : "Welcome to Tezly", body);
  root.dataset.next = next;
}
function showCheckout() {
  if (!state.location) { closePanel(); showLocation(); notify("Choose a delivery location first"); return; }
  if (!state.cart.length) { showCart(); notify("Your cart is empty"); return; }
  if (checkoutSubmission.resetForNextOrder()) pendingCheckoutKey = null;
  if (!state.email) { showLogin("checkout"); notify("Log in to continue checkout"); return; }
  if (backendActive && backendUser) { showRemoteCheckout(); return; }
  const address = state.address?.line1 && state.address.line1 !== "Choose a delivery address at checkout" ? state.address : null;
  const priced = priceCart(state.cart, products, { tip: state.tip, donate: state.donate });
  const body = `<div class="step-label">01 · DELIVERY ADDRESS</div>${address ? `<label class="address-option"><input type="radio" name="address" checked><span><b>${esc(address.label)} · ${esc(address.line1)}</b><small>${esc(address.area || state.location.label)}</small></span></label>` : `<div class="cart-note">Add a demo delivery address to continue.</div>`}<form id="address-form"><input class="form-input" name="line1" placeholder="House / flat and street" minlength="3" required><select class="form-input" name="area">${locations.map((l) => `<option ${l === state.location.label ? "selected" : ""}>${esc(l)}</option>`).join("")}</select><button class="text-button">Save this address</button></form><div class="step-label">02 · PAYMENT METHOD</div><div>${["UPI", "Card", "Netbanking", "Cash"].map((m, i) => `<label class="payment-option"><input type="radio" name="payment" value="${m}" ${i === 0 ? "checked" : ""}><span><b style="font-size:11px">${m}</b><small class="muted">${m === "Cash" ? "Pay on delivery · simulated" : "Demo payment · no charge"}</small></span></label>`).join("")}</div><div class="summary-card"><div class="summary-row"><span>Items and fees</span><span>${money(priced.bill.itemsTotal + priced.bill.deliveryFee + priced.bill.handlingFee + priced.bill.smallCartFee + priced.bill.surgeFee)}</span></div><div class="summary-row total"><span>To pay</span><span>${money(priced.bill.grandTotal + (state.tip || 0) + (state.donate ? 1 : 0))}</span></div></div><p class="muted">Payment is simulated in this recreation. No payment details are collected.</p>`;
  const footer = `<button class="primary-wide" id="place-order" ${!address ? "disabled" : ""}>Place demo order · ${money(priced.bill.grandTotal)}</button><button class="text-button" id="payment-decline">Simulate a declined payment</button>`;
  panel("Checkout", body, { footer });
}
async function showRemoteCheckout() {
  panel("Checkout", `<div class="empty-state">Checking your saved cart and delivery details…</div>`);
  try {
    await loadRemoteCart();
    if (!state.cart.length) { showCart(); notify("Your cart is empty"); return; }
    const availableAddresses = savedAddresses.filter((a) => a.storeId === Number(state.location.storeId));
    const currentAddress = availableAddresses.find((a) => a.id === Number(state.selectedAddressId)) || availableAddresses[0] || null;
    state.selectedAddressId = currentAddress?.id || null;
    state.address = currentAddress;
    const priced = state.remotePricing || priceCart(state.cart, products, { tip: state.tip, donate: state.donate });
    const addressChoices = availableAddresses.length ? `<div class="step-label">SAVED DELIVERY ADDRESSES</div><div class="checkout-address-options" id="saved-address-options" role="radiogroup" aria-label="Saved delivery addresses">${availableAddresses.map((a) => `<label class="address-option saved-address-option"><input type="radio" name="savedAddress" value="${a.id}" ${a.id === currentAddress?.id ? "checked" : ""}><span class="checkout-option-copy"><b>${esc(a.label || "Delivery address")}</b><small>${esc(a.line1)}</small><small>${esc(a.area || state.location.label)}</small></span></label>`).join("")}</div>` : `<p class="cart-note">Add a delivery address in ${esc(state.location.label)} to continue.</p>`;
    pendingAddressCoordinates = null;
    const addressForm = `<form id="address-form" class="checkout-address-form"><div class="checkout-field"><label class="step-label" for="recipient-input">RECIPIENT</label><input class="form-input" id="recipient-input" name="recipientName" autocomplete="name" placeholder="Full name" minlength="1" maxlength="120" required></div><div class="checkout-field"><label class="step-label" for="phone-input">PHONE</label><input class="form-input" id="phone-input" name="phone" type="tel" autocomplete="tel" placeholder="Mobile number" required></div><div class="checkout-field"><label class="step-label" for="line1-input">DELIVERY ADDRESS</label><input class="form-input" id="line1-input" name="line1" autocomplete="address-line1" placeholder="House / flat and street" minlength="3" maxlength="180" required></div><input class="form-input" name="line2" autocomplete="address-line2" placeholder="Apartment, landmark (optional)" maxlength="180"><div class="checkout-field-row"><div class="checkout-field"><label class="step-label" for="postal-code-input">POSTAL CODE</label><input class="form-input" id="postal-code-input" name="postalCode" autocomplete="postal-code" placeholder="Postal code" minlength="3" maxlength="16" required></div><fieldset class="checkout-area-field"><legend class="step-label">DELIVERY AREA</legend><div class="checkout-area-options">${locations.map((l) => `<label class="checkout-area-option"><input type="radio" name="area" value="${esc(l)}" ${l === state.location.label ? "checked" : ""}><span>${esc(l)}</span></label>`).join("")}</div></fieldset></div><div class="checkout-pin"><button class="text-button" id="address-use-location" type="button">Use my current location as delivery pin</button><small class="muted" id="address-pin-status">Required to save this address. Your browser will ask for location permission.</small></div><button class="text-button checkout-save-address">Save address</button></form>`;
    const options = paymentProvider === "stripe_test" ? ["stripe_test", "cod"] : ["cod"];
    const paymentOptions = options.map((m, i) => `<label class="payment-option"><input type="radio" name="payment" value="${m}" ${i === 0 ? "checked" : ""}><span class="checkout-option-copy"><b>${m === "cod" ? "Cash on delivery" : "Secure online payment"}</b><small class="muted">${m === "cod" ? "Pay your delivery partner" : "Stripe test mode · no live charges"}</small></span></label>`).join("");
    const addressBody = availableAddresses.length ? `${addressChoices}<button class="text-button" id="add-address" type="button">Add another address</button><div id="address-entry" hidden>${addressForm}</div>` : addressForm;
    const submitLabel = paymentProvider === "stripe_test" ? "Continue to payment" : "Place cash on delivery order";
    const footer = `<button class="primary-wide checkout-submit" id="place-order" aria-label="${submitLabel}. Total ${money(priced.bill.grandTotal)}" ${!currentAddress ? "disabled" : ""}><span>${submitLabel}</span><span class="checkout-submit-separator" aria-hidden="true">·</span><span class="checkout-submit-amount">${money(priced.bill.grandTotal)}</span></button>`;
    panel("Checkout", `<div class="step-label">01 · DELIVERY ADDRESS</div>${addressBody}<div class="step-label">02 · PAYMENT</div><div class="checkout-payment-options" role="radiogroup" aria-label="Payment method">${paymentOptions}</div><div class="summary-card"><div class="summary-row"><span>Items and fees</span><span>${money(priced.bill.itemsTotal + priced.bill.deliveryFee + priced.bill.handlingFee + priced.bill.smallCartFee + priced.bill.surgeFee)}</span></div><div class="summary-row total"><span>To pay</span><span>${money(priced.bill.grandTotal)}</span></div></div><p class="muted">Prices and availability are recalculated by the database before order placement.</p>`, { footer });
  } catch (error) { panel("Checkout", `<div class="cart-note">${esc(error.message)}</div>`); }
}
function getOrderStatus(order) {
  if (order.cancelled) return { status: "cancelled", index: -1, refreshAfterMs: null, minutesLeft: 0 };
  if (backendActive && order.status) return { status: order.status, index: ["placed","confirmed","packing","out_for_delivery","arrived","delivered"].indexOf(order.status), refreshAfterMs: null, minutesLeft: null };
  return simulateOrder(order.placedAt);
}
function canCancelOrder(order, status) { return backendActive ? ["pending_payment","placed","confirmed"].includes(status) && order.paymentStatus !== "paid" : canCancel(status); }
function orderProgressText(status) {
  if (!backendActive) return status.minutesLeft ? `About ${status.minutesLeft} min left · updates automatically` : "Your order has arrived. Enjoy!";
  if (status.status === "pending_payment") return "Payment confirmation is pending. Fulfillment will begin after payment.";
  if (status.status === "delivered") return "Your order has arrived. Enjoy!";
  return `Fulfillment status: ${status.status.replaceAll("_", " ")}.`;
}
function orderTimeline(status) {
  const stages = [["Order placed", "We’ve got your order"], ["Store accepted your order", "Your store is getting started"], ["Packing your items", "Carefully picked and packed"], ["On the way", "Your rider is on the way"], ["Rider has arrived", "Almost there"], ["Delivered", "Enjoy the good things"]];
  const index = ["placed", "confirmed", "packing", "out_for_delivery", "arrived", "delivered"].indexOf(status);
  return `<div class="timeline">${stages.map(([title, text], i) => `<div class="timeline-step ${i <= index ? "done" : ""}"><b>${title}</b><br>${text}</div>`).join("")}</div>`;
}
function showOrders(selected = null) {
  root.dataset.trackingOrder = selected || "";
  const orders = [...state.orders].reverse();
  if (!orders.length) { panel("Your orders", `<div class="empty-state">Your first order is just around the corner.</div><button class="primary-wide" data-close="button">Explore the shop</button>`); return; }
  const cards = orders.map((order) => {
    const now = getOrderStatus(order);
    const chosen = selected === order.id;
    const payButton = backendActive && order.paymentProvider === "stripe" && order.paymentStatus !== "paid" && !order.cancelled
      ? `<button class="primary-wide" data-pay-order="${esc(order.id)}">${order.paymentStatus === "failed" ? "Retry payment" : "Pay securely"}</button>` : "";
    return `<article class="order-card"><div class="order-head"><span>Order #${esc(order.id)}</span><span class="status-pill">${now.status.replaceAll("_", " ")}</span></div><p class="muted">${new Date(order.placedAt).toLocaleString()} · ${money(order.bill.grandTotal)}</p><p style="font-size:10px">${order.bill.lines.map((l) => `${l.qty} × ${esc(l.name)}`).join(" · ")}</p>${chosen && !order.cancelled ? `<div class="muted">${orderProgressText(now)}</div>${orderTimeline(now.status)}${canCancelOrder(order, now.status) ? `<button class="filter-chip" data-cancel-order="${esc(order.id)}">Cancel order</button>` : ""}<button class="filter-chip" data-support-order="${esc(order.id)}">Ask order support</button>` : `<button class="text-button" data-track-order="${esc(order.id)}">${chosen ? "Show tracking" : "Track order →"}</button>`}<button class="text-button" data-reorder="${esc(order.id)}">Add these items again</button>${payButton}</article>`;
  }).join("");
  panel("Your orders", `<p class="muted">Your recent demo orders, all in one place.</p>${cards}`, { wide: true });
}
function showOrderCreated(orderId, payment, { historyUnavailable = false, paymentError = "" } = {}) {
  const notices = [
    historyUnavailable ? "Your order was placed, but order history could not refresh. You can safely leave checkout; it will not place the order again." : "Your order has been saved.",
    paymentError ? `Payment setup needs attention: ${paymentError}` : "",
  ].filter(Boolean).map((message) => `<p class="cart-note">${esc(message)}</p>`).join("");
  const paymentAction = payment === "stripe_test"
    ? `<button class="primary-wide" data-pay-order="${esc(orderId)}">Continue to secure payment</button>`
    : "";
  panel("Order placed", `<div class="empty-state"><b>Order #${esc(orderId)}</b><p>We have received your order.</p></div>${notices}`, { footer: `${paymentAction}<button class="text-button" data-close="button">Continue shopping</button>` });
}
function showAssistant() {
  const chat = `<div class="chat-log" id="shop-chat-log"><div class="bubble bot">Hi! Tell me what sounds good and I’ll help you find it. I can search the demo catalogue, add things to your cart, and help with a meal idea.</div></div><div class="chat-suggestions"><button data-chat-suggest="A snack under ₹100">A snack under ₹100</button><button data-chat-suggest="What’s in my cart?">What’s in my cart?</button><button data-chat-suggest="Ingredients for tomato pasta for 2">A dinner idea</button></div>`;
  const footer = `<form class="chat-form" id="shop-chat-form"><input id="shop-chat-input" placeholder="Tell me what you’re craving…" required autocomplete="off"><button>Send</button></form>`;
  panel("A little help, from Tezly", chat, { wide: true, footer });
}
function showSupport(orderId) {
  const order = state.orders.find((o) => o.id === orderId);
  if (!order) return;
  const chat = `<div class="chat-log" id="support-chat-log"><div class="bubble bot">Hi, I can help with this order. Tell me if something was missing, damaged, or incorrect, or ask about cancellation.</div></div><div class="chat-suggestions"><button data-support-suggest="An item was missing">Missing item</button><button data-support-suggest="An item arrived damaged">Damaged item</button><button data-support-suggest="Where is my order?">Order status</button></div>`;
  panel(`Order #${esc(order.id)} · Support`, chat, { wide: true, footer: `<form class="chat-form" id="support-chat-form"><input id="support-chat-input" placeholder="How can we help?" required autocomplete="off"><button>Send</button></form>` });
}
function showCancelConfirmation(orderId) {
  root.dataset.cancelOrder = orderId;
  panel("Cancel this order?", `<p>Order #${esc(orderId)} can still be cancelled before packing starts.</p><p class="muted">Any cancellation is local to this demo browser.</p><div style="display:flex;gap:8px;margin-top:18px"><button class="filter-chip" id="cancel-keep">Keep order</button><button class="primary-wide" id="cancel-confirm">Yes, cancel order</button></div>`);
}

function assistantReply(text) {
  const q = text.toLowerCase();
  if (/cart|basket/.test(q) && /what|show|in my|total|how/.test(q)) {
    const p = priceCart(state.cart, products, { tip: state.tip, donate: state.donate });
    return p.lines.length ? `Your cart has ${p.lines.reduce((n, x) => n + x.qty, 0)} items: ${p.lines.map((x) => `${x.qty} × ${x.name}`).join(", ")}. The current total is ${money(p.bill.grandTotal)}.` : "Your cart is empty at the moment. Tell me what you’d like and I’ll look for it.";
  }
  if (/cancel|clear/.test(q) && /cart/.test(q)) { state.cart = []; save(); updateCartCount(); return "Your cart is empty now. You can start fresh whenever you like."; }
  if (/checkout|pay|place.*order/.test(q)) return state.cart.length ? "I’ve opened checkout for you. You’ll review the address and complete the demo payment yourself." : "Your cart is empty. Let’s find a few things first.";
  const namedAdd = q.match(/^(?:please\s+)?add\s+(.+)$/);
  if (namedAdd && !/^(these|them|it|that)\b/.test(namedAdd[1])) {
    if (!state.location) return "Choose a delivery location first so I can check what your store has.";
    const target = namedAdd[1].replace(/\b(to|my|cart|please)\b/g, " ").trim();
    const product = products.find((p) => p.stock > 0 && target.includes(p.name.toLowerCase()))
      ?? products.find((p) => p.stock > 0 && `${p.name} ${p.brand}`.toLowerCase().includes(target));
    if (!product) return "I couldn’t match that to a product in this demo catalogue. Try searching for it first.";
    setQty(product.id, qty(product.id) + 1);
    return `Added ${product.name} to your cart. It’s ${money(product.price)}.`;
  }
  if (/recipe|ingredient|dinner|lunch|breakfast|pasta|paneer|meal/.test(q)) {
    const recipe = q.includes("paneer") ? ["Fresh paneer", "Red onions", "Basmati rice"] : ["Whole wheat pasta", "Tomato pasta sauce", "Cherry tomatoes"];
    const picks = recipe.map((name) => products.find((p) => p.name === name && p.stock > 0)).filter(Boolean);
    lastAssistantPicks = picks;
    return `Here’s a simple meal idea for 2: ${picks.map((p) => p.name).join(", ")}. Recipe planning is a lightweight local demo; I can add these picks if you’d like. Try “add these to my cart”.`;
  }
  const budget = q.match(/(?:under|below|less than)\s*₹?\s*(\d+)/);
  const words = q.replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter((w) => w.length > 2 && !["the", "for", "find", "show", "some", "please", "under", "with", "and"].includes(w));
  let matches = products.filter((p) => p.stock > 0 && (!budget || p.price <= Number(budget[1])) && words.some((w) => `${p.name} ${p.brand} ${p.category}`.toLowerCase().includes(w)));
  if (!matches.length && budget) matches = products.filter((p) => p.stock > 0 && p.price <= Number(budget[1]));
  if (/add (these|them|it|that)/.test(q)) {
    if (!state.location) return "Choose a delivery location first so I can check what your store has.";
    const candidates = lastAssistantPicks.length ? lastAssistantPicks : products.filter((p) => p.stock > 0 && words.some((w) => `${p.name} ${p.category}`.toLowerCase().includes(w))).slice(0, 3);
    candidates.forEach((p) => setQty(p.id, qty(p.id) + 1));
    lastAssistantPicks = [];
    return candidates.length ? `Added ${candidates.map((p) => p.name).join(", ")} to your cart. Want to take a look?` : "I couldn’t find the picks we were discussing. Try searching for a product name.";
  }
  lastAssistantPicks = matches.slice(0, 4);
  return matches.length ? `I found ${matches.slice(0, 4).map((p) => `${p.emoji} ${p.name} (${money(p.price)})`).join(" · ")}. Say “add [product name]” to put one in your cart.` : "I didn’t find an exact match in this small demo catalogue. Try a category like fruit, dairy, snacks, or pantry.";
}
function appendMessage(logId, who, text) { const log = $(`#${logId}`); log.insertAdjacentHTML("beforeend", `<div class="bubble ${who}">${esc(text)}</div>`); log.scrollTop = log.scrollHeight; }
function sendShopMessage(text) {
  const clean = text.trim(); if (!clean) return;
  appendMessage("shop-chat-log", "user", clean);
  const reply = assistantReply(clean);
  appendMessage("shop-chat-log", "bot", reply); renderProducts(); updateCartCount();
  if (/checkout|pay|place.*order/i.test(clean) && state.cart.length) { closePanel(); showCheckout(); }
}
function supportReply(order, text) {
  const q = text.toLowerCase();
  const status = getOrderStatus(order);
  if (/where|status|track/.test(q)) return `Your order is “${status.status.replaceAll("_", " ")}"${status.minutesLeft ? `, with about ${status.minutesLeft} min left` : ""}. This demo updates its timeline from elapsed time.`;
  if (/cancel/.test(q)) {
    if (!canCancel(status.status)) return "This order is already being packed or is on its way, so it can’t be cancelled now.";
    if (!/yes|confirm|go ahead/.test(q)) return "I can cancel while the order is placed or confirmed. Reply “yes, cancel” if you’d like me to do that.";
    order.cancelled = true; save(); return "Your demo order is cancelled.";
  }
  if (/missing|damaged|wrong|issue|refund/.test(q)) {
    const amount = Math.min(50, order.bill.itemsTotal);
    const decision = refundDecision({ status: status.status, deliveredAt: status.status === "delivered" ? order.placedAt + 5 * rules.stageSeconds * 1000 : null, itemsTotal: order.bill.itemsTotal }, amount);
    order.ticket = { type: /damaged/.test(q) ? "damaged item" : /wrong/.test(q) ? "wrong item" : "missing item", amount, status: decision };
    save(); return decision === "auto_approved" ? `I’ve recorded a ${money(amount)} refund request. Under the demo policy it’s approved locally; no payment service was contacted or money returned.` : `I’ve recorded your issue in this browser. No support service was contacted; a connected support service would be needed for human review.`;
  }
  return "I can help with delivery status, cancellation before packing, or a missing, damaged, or wrong item.";
}

document.addEventListener("click", (e) => {
  if (e.target.classList?.contains("scrim")) { closePanel(); return; }
  const t = e.target.closest("button"); if (!t) return;
  if (t.id === "location-open" || t.id === "cart-location") return showLocation();
  if (t.id === "address-use-location") {
    const status = $("#address-pin-status");
    t.disabled = true;
    if (status) status.textContent = "Getting your current location…";
    if (!navigator.geolocation) {
      t.disabled = false;
      pendingAddressCoordinates = null;
      if (status) status.textContent = "Location is unavailable in this browser.";
      return;
    }
    navigator.geolocation.getCurrentPosition((position) => {
      const lat = Number(position.coords.latitude), lng = Number(position.coords.longitude);
      if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lng) || lng < -180 || lng > 180) {
        pendingAddressCoordinates = null;
        if (status) status.textContent = "The browser returned an invalid location. Try again.";
      } else {
        pendingAddressCoordinates = { lat, lng };
        if (status) status.textContent = "Delivery pin set from your current location.";
      }
      t.disabled = false;
    }, () => {
      pendingAddressCoordinates = null;
      t.disabled = false;
      if (status) status.textContent = "Location permission was not granted. Allow access and try again.";
    }, { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 });
    return;
  }
  if (t.id === "gps-location") { if (!navigator.geolocation) return notify("GPS isn’t available in this browser."); navigator.geolocation.getCurrentPosition((pos) => { const areas = [{ label: "Gachibowli", lat: 17.4401, lng: 78.3489 }, { label: "Madhapur", lat: 17.4486, lng: 78.3908 }, { label: "Kondapur", lat: 17.4648, lng: 78.3639 }, { label: "Jubilee Hills", lat: 17.4325, lng: 78.4071 }]; const km = (a) => { const rad = (x) => x * Math.PI / 180; const dLat = rad(pos.coords.latitude - a.lat), dLng = rad(pos.coords.longitude - a.lng); const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(pos.coords.latitude)) * Math.sin(dLng / 2) ** 2; return 6371 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h)); }; const nearest = areas.map((a) => ({ ...a, distance: km(a) })).sort((a, b) => a.distance - b.distance)[0]; if (nearest.distance <= 5) chooseLocation(nearest.label); else { closePanel(); notify("Outside demo delivery zones. Choose a listed Hyderabad area."); } }, () => notify("Location permission was not granted.")); return; }
  if (t.dataset.location) return chooseLocation(t.dataset.location);
  if (t.id === "account-open") return showLogin();
  if (t.id === "cart-open" || t.id === "mobile-cart") return showCart();
  if (t.id === "hero-shop") { $("#product-grid").scrollIntoView({ behavior: "smooth" }); return; }
  if (t.id === "assistant-open") return showAssistant();
  if (t.dataset.category) { activeCategory = activeCategory === t.dataset.category ? "" : t.dataset.category; currentQuery = ""; $("#search-input").value = ""; renderCategories(); renderProducts(); $("#product-grid").scrollIntoView({ behavior: "smooth", block: "start" }); return; }
  if (t.dataset.view === "all") { activeCategory = ""; currentQuery = ""; $("#search-input").value = ""; renderAll(); $("#product-grid").scrollIntoView({ behavior: "smooth", block: "start" }); return; }
  if (t.id === "clear-filter") { activeCategory = ""; currentQuery = ""; $("#search-input").value = ""; renderAll(); return; }
  if (t.dataset.add) { const p = products.find((x) => x.id === Number(t.dataset.add)); if (!state.location) { showLocation(); notify("Pick a delivery location to add items"); return; } if (backendActive && !backendUser) { showLogin("cart"); notify("Sign in to save your cart to your account."); return; } if (p) { setQty(p.id, qty(p.id) + 1); notify(`${p.name} added to your cart`); } return; }
  if (t.dataset.qty || t.dataset.cartQty) { const id = Number(t.dataset.qty ?? t.dataset.cartQty); setQty(id, qty(id) + Number(t.dataset.delta)); if (t.dataset.cartQty) showCart(); return; }
  if (t.dataset.removeDropped != null) { state.cart = state.cart.filter((x) => !priceCart([x], products).dropped.includes(x.id)); save(); showCart(); return; }
  if (t.id === "checkout-start") { showCheckout(); return; }
  if (t.id === "add-address") { const entry = $("#address-entry"); if (entry) { entry.hidden = false; t.hidden = true; } return; }
  if (t.dataset.tip != null) { state.tip = Number(t.dataset.tip); save(); showCart(); return; }
  if (t.id === "place-order") return placeOrder();
  if (t.dataset.payOrder && backendActive && backendUser) {
    apiRequest("/api/payments/checkout-session", apiJson("POST", { orderId: Number(t.dataset.payOrder) }))
      .then((payment) => { window.location.assign(payment.checkoutUrl); })
      .catch((error) => notify(error.message)); return;
  }
  if (t.id === "payment-decline") { notify("Demo payment declined. No order was placed; try another demo method."); return; }
  if (t.dataset.reorder) {
    const order = state.orders.find((o) => o.id === t.dataset.reorder);
    if (backendActive && backendUser && order) {
      apiRequest(`/api/orders/${encodeURIComponent(order.id)}/reorder`, apiJson("POST", {})).then(async (cart) => {
        state.cart = cart.lines || []; state.remoteStoreId = cart.storeId;
        if (order.location) state.location = { label: order.location, storeId: order.storeId, etaMinutes: order.etaMinutes || 12, serviceable: true };
        await loadRemoteCatalogue(order.storeId); await loadRemoteCart(); closePanel(); showCart(); notify("Available items added from your previous order");
      }).catch((error) => notify(error.message)); return;
    }
    if (!state.location) { showLocation(); notify("Pick a delivery location before reordering"); return; }
    if (order) { for (const line of order.bill.lines) setQty(line.id, qty(line.id) + line.qty); showCart(); notify("Available items added to your cart"); } return;
  }
  if (t.id === "auth-mode-toggle") {
    const signUp = root.dataset.authMode !== "signup"; root.dataset.authMode = signUp ? "signup" : "login";
    $("#display-name-wrap").hidden = !signUp; $("#password-input").autocomplete = signUp ? "new-password" : "current-password";
    $("#auth-submit").textContent = signUp ? "Create account" : "Sign in";
    t.textContent = signUp ? "Already have an account? Sign in" : "New to Tezly? Create an account"; return;
  }
  if (t.id === "logout") {
    if (backendActive && backendUser) {
      apiRequest("/api/auth/logout", apiJson("POST", {})).catch(() => {}).finally(() => {
        backendUser = null; state.email = null; state.cart = []; state.orders = []; state.address = null; savedAddresses = [];
        save(); closePanel(); updateHeader(); renderProducts(); notify("Signed out");
      }); return;
    }
    state.email = null; save(); closePanel(); updateHeader(); notify("Signed out of the local demo"); return;
  }
  if (t.id === "assistant-open") return showAssistant();
  if (t.dataset.trackOrder) { showOrders(t.dataset.trackOrder); startOrderRefresh(); return; }
  if (t.dataset.cancelOrder) { const order = state.orders.find((o) => o.id === t.dataset.cancelOrder); if (order && canCancel(getOrderStatus(order).status)) showCancelConfirmation(order.id); return; }
  if (t.id === "cancel-keep") { showOrders(); return; }
  if (t.id === "cancel-confirm") {
    const order = state.orders.find((o) => o.id === root.dataset.cancelOrder);
    if (order && canCancelOrder(order, getOrderStatus(order).status)) {
      if (backendActive && backendUser) {
        apiRequest(`/api/orders/${encodeURIComponent(order.id)}/cancel`, apiJson("POST", {})).then(async () => { state.orders = await apiRequest("/api/orders"); closePanel(); showOrders(order.id); notify("Order cancelled"); }).catch((error) => notify(error.message));
      } else { order.cancelled = true; save(); closePanel(); showOrders(order.id); notify("Order cancelled"); }
    }
    return;
  }
  if (t.dataset.supportOrder) { showSupport(t.dataset.supportOrder); return; }
  if (t.dataset.chatSuggest) { sendShopMessage(t.dataset.chatSuggest); return; }
  if (t.dataset.supportSuggest) { sendSupportMessage(t.dataset.supportSuggest); return; }
  if (t.id === "orders-open" || t.dataset.nav === "orders") { showOrders(); startOrderRefresh(); return; }
  if (t.dataset.nav === "search") { $("#search-input").focus(); window.scrollTo({ top: 0, behavior: "smooth" }); return; }
  if (t.dataset.nav === "home") { activeCategory = ""; currentQuery = ""; renderAll(); window.scrollTo({ top: 0, behavior: "smooth" }); return; }
  if (t.dataset.close === "button" || e.target.classList.contains("scrim")) { closePanel(); return; }
});
document.addEventListener("input", (e) => {
  if (e.target.id === "search-input") { currentQuery = e.target.value.trim(); if (currentQuery) activeCategory = ""; renderCategories(); renderProducts(); }
  if (e.target.id === "donation-toggle") { state.donate = e.target.checked; save(); showCart(); }
});
document.addEventListener("change", (e) => {
  if (e.target.matches("#address-form input[name=area]")) {
    pendingAddressCoordinates = null;
    const status = $("#address-pin-status");
    if (status) status.textContent = "Area changed. Set the delivery pin again before saving.";
  }
  if (e.target.name === "savedAddress" && e.target.closest("#saved-address-options")) {
    state.selectedAddressId = Number(e.target.value);
    state.address = savedAddresses.find((a) => a.id === state.selectedAddressId) || null;
    const button = $("#place-order"); if (button) button.disabled = !state.address;
  }
});
$("#sort-select").addEventListener("change", (e) => { sort = e.target.value; renderProducts(); });
document.addEventListener("keydown", (e) => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") { e.preventDefault(); $("#search-input").focus(); } if (e.key === "Escape") closePanel(); });
document.addEventListener("submit", async (e) => {
  if (e.target.id === "address-form" && backendActive) {
    e.preventDefault(); const fd = new FormData(e.target);
    try {
      const area = String(fd.get("area") || "");
      if (!pendingAddressCoordinates) throw new Error("Set the delivery pin from your current location before saving this address.");
      const availability = await apiRequest(`/api/availability?location=${encodeURIComponent(area)}&store_id=${encodeURIComponent(state.location?.storeId ?? "")}`);
      if (!availability.serviceable || availability.storeId !== Number(state.location?.storeId)) throw new Error("This address must use your selected delivery area. Change the location first if needed.");
      const address = await apiRequest("/api/addresses", apiJson("POST", { label: "Home", line1: fd.get("line1"), area: availability.location, storeId: Number(availability.storeId), ...pendingAddressCoordinates }));
      const saved = { id: Number(address.id), label: address.label, line1: address.line1, area: address.area ?? availability.location, zoneId: null, storeId: Number(availability.storeId), recipientName: "", phone: "", postalCode: "" };
      pendingAddressCoordinates = null;
      savedAddresses.unshift(saved); state.address = saved; state.selectedAddressId = saved.id; showRemoteCheckout(); notify("Address saved to your account");
    } catch (error) { notify(error.message); }
    return;
  }
  if (e.target.id === "login-form") {
    e.preventDefault();
    if (backendActive) {
      const email = $("#email-input").value.trim(); const password = $("#password-input").value;
      const mode = root.dataset.authMode === "signup" ? "signup" : "login";
      try {
        const result = await apiRequest(`/api/auth/${mode}`, apiJson("POST", { email, password, displayName: $("#display-name-input")?.value.trim() || "" }));
        if (result.requiresEmailConfirmation) { notify("Check your inbox to confirm your account, then sign in."); return; }
        backendUser = result.user; state.email = result.user?.email || email;
        await loadRemoteAccount();
        if (state.location?.storeId) await loadRemoteCatalogue(state.location.storeId);
        save(); updateHeader(); closePanel(); notify(`Signed in as ${state.email}`);
        if (root.dataset.next === "checkout") showCheckout();
      } catch (error) { notify(error.message); }
      return;
    }
    const email = $("#email-input").value.trim(); root.dataset.pendingEmail = email;
    $("#login-code-wrap").innerHTML = `<div class="step-label">DEMO VERIFICATION</div><p class="muted">Use the demo code <b>123456</b>. No email has been sent.</p><form id="verify-form"><input class="form-input" id="code-input" inputmode="numeric" placeholder="6-digit code" required><button class="primary-wide">Verify and continue</button></form>`; return;
  }
  if (e.target.id === "verify-form") { e.preventDefault(); if ($("#code-input").value.trim() !== "123456") return notify("That demo code doesn’t match. Try 123456."); state.email = root.dataset.pendingEmail; save(); const next = root.dataset.next; closePanel(); updateHeader(); notify(`Signed in as ${state.email}`); if (next === "checkout") showCheckout(); return; }
  if (e.target.id === "address-form") { e.preventDefault(); const fd = new FormData(e.target); state.address = { label: "Home", line1: fd.get("line1"), area: fd.get("area") }; state.location = resolveLocation(state.address.area); save(); showCheckout(); notify("Address saved in this browser"); return; }
  if (e.target.id === "shop-chat-form") { e.preventDefault(); const text = $("#shop-chat-input").value; $("#shop-chat-input").value = ""; sendShopMessage(text); return; }
  if (e.target.id === "support-chat-form") { e.preventDefault(); const text = $("#support-chat-input").value; $("#support-chat-input").value = ""; sendSupportMessage(text); }
});

async function placeOrder() {
  if (backendActive && backendUser) {
    if (!state.selectedAddressId) { notify("Save or select a delivery address first."); return; }
    const payment = $("input[name=payment]:checked")?.value ?? "cod";
    if (payment === "stripe_test" && paymentProvider !== "stripe_test") { notify("Online payment is not configured. Choose cash on delivery."); return; }
    if (!pendingCheckoutKey) pendingCheckoutKey = crypto.randomUUID();
    let submission;
    try {
      submission = await checkoutSubmission.submit({
        createOrder: () => apiRequest("/api/checkout", apiJson("POST", {
          addressId: state.selectedAddressId, checkoutKey: pendingCheckoutKey, tipPaise: Math.round(Number(state.tip || 0) * 100),
          donation: Boolean(state.donate), paymentMethod: payment,
        })),
        onCreated: (order) => {
          state.cart = []; state.remotePricing = null;
          closePanel(); updateCartCount(); renderProducts(); showOrderCreated(order.order_id, payment);
        },
        refreshOrderHistory: () => apiRequest("/api/orders"),
      });
    } catch (error) { notify(error.message); return; }
    if (submission.status === "duplicate_suppressed") return;
    const order = submission.order;
    const historyHasOrder = submission.status === "created"
      && Array.isArray(submission.orders)
      && submission.orders.some((item) => String(item.id) === String(order.order_id));
    if (historyHasOrder) {
      state.orders = submission.orders;
      showOrders(String(order.order_id)); startOrderRefresh();
    } else {
      showOrderCreated(order.order_id, payment, { historyUnavailable: true });
      notify("Order placed, but order history could not refresh.");
    }
    if (payment === "stripe_test") {
      notify("Order saved. Opening secure test payment…");
      try {
        const checkout = await apiRequest("/api/payments/checkout-session", apiJson("POST", { orderId: Number(order.order_id) }));
        window.location.assign(checkout.checkoutUrl);
      } catch (error) {
        showOrderCreated(order.order_id, payment, { historyUnavailable: !historyHasOrder, paymentError: error.message });
        notify(`Order saved. Payment setup failed: ${error.message} Use Pay securely to retry.`);
      }
    } else if (historyHasOrder) notify("Order placed. Pay on delivery.");
    return;
  }
  const payment = $("input[name=payment]:checked")?.value ?? "UPI";
  const priced = priceCart(state.cart, products, { tip: state.tip, donate: state.donate });
  const sessionResult = createSession({ address: state.address, lines: state.cart, catalogue: products, opts: { tip: state.tip, donate: state.donate } });
  if (sessionResult.changed) { state.cart = sessionResult.priced.lines.map((l) => ({ id: l.id, qty: l.qty })); save(); showCart(); notify("Stock changed. Review your cart and try again."); return; }
  state.session = sessionResult.session;
  if (state.session.expiresAt < Date.now()) return notify("Your checkout session expired. Please try again.");
  const order = { id: String(Date.now()).slice(-7), placedAt: Date.now(), location: state.location?.label, address: state.address, payment, bill: priced.bill, cancelled: false };
  state.orders.push(order); state.cart = []; state.session = null; save(); closePanel(); updateCartCount(); renderProducts(); showOrders(order.id); startOrderRefresh(); notify("Your demo order is on its way to the store!");
}
function sendSupportMessage(text) {
  const clean = text.trim(); if (!clean) return;
  const order = state.orders.find((o) => o.id === root.querySelector(".panel")?.getAttribute("aria-label")?.match(/Order #(\S+)/)?.[1]) ?? state.orders.at(-1);
  if (!order) return appendMessage("support-chat-log", "bot", "I can’t find that order in this browser.");
  if (backendActive && backendUser) {
    appendMessage("support-chat-log", "user", clean);
    const q=clean.toLowerCase();
    if (/where|status|track/.test(q)) { appendMessage("support-chat-log", "bot", supportReply(order, clean)); return; }
    if (/cancel/.test(q)) { appendMessage("support-chat-log", "bot", "Use the Cancel order button in order tracking while cancellation is still available."); return; }
    const category=/damaged/.test(q)?"damaged_item":/wrong|incorrect/.test(q)?"wrong_item":/missing/.test(q)?"missing_item":/delivery/.test(q)?"delivery":"other";
    apiRequest("/api/support/tickets",apiJson("POST",{orderId:Number(order.id),category,message:clean}))
      .then((ticket)=>appendMessage("support-chat-log","bot",`Support ticket #${ticket.id} is saved to your account. Status: ${ticket.status}. A support service has not been connected yet.`))
      .catch((error)=>appendMessage("support-chat-log","bot",error.message));
    return;
  }
  appendMessage("support-chat-log", "user", clean); appendMessage("support-chat-log", "bot", supportReply(order, clean));
}
function startOrderRefresh() {
  clearInterval(orderTimer);
  orderTimer = setInterval(async () => {
    const dialog = root.querySelector(".panel[aria-label='Your orders']"); if (!dialog) return;
    const selected = root.dataset.trackingOrder || state.orders.at(-1)?.id;
    if (backendActive && backendUser) {
      try { state.orders = await apiRequest("/api/orders"); showOrders(selected); } catch { /* leave the last persisted snapshot visible while offline */ }
    } else showOrders(selected);
  }, 5000);
}

renderAll();
initializeBackend();
