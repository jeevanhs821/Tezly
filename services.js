export const rules = Object.freeze({ deliveryFee: 35, freeDeliveryAbove: 149, handlingFee: 13, smallCartFee: 25, smallCartBelow: 99, surgeByStress: [0, 10, 20, 30], surgeWaivedAbove: 499, tips: [20, 30, 50], donation: 1, sessionMinutes: 15, stageSeconds: 120 });

export function priceCart(lines, catalogue, opts = {}) {
  const byId = new Map(catalogue.map((p) => [p.id, p]));
  const outcomes = []; const dropped = []; const pricedLines = [];
  for (const line of lines) {
    if (!Number.isInteger(line.qty) || line.qty <= 0) continue;
    const product = byId.get(Number(line.id));
    if (!product || product.stock <= 0) { dropped.push(Number(line.id)); outcomes.push({ id: Number(line.id), status: "unavailable" }); continue; }
    const qty = Math.min(line.qty, product.stock, 6);
    outcomes.push({ id: product.id, status: qty < line.qty ? "capped" : "ok", qty });
    pricedLines.push({ ...product, qty, lineTotal: product.price * qty });
  }
  const itemsTotal = money(pricedLines.reduce((sum, p) => sum + p.lineTotal, 0));
  const mrpTotal = money(pricedLines.reduce((sum, p) => sum + p.mrp * p.qty, 0));
  const empty = pricedLines.length === 0;
  const deliveryFee = empty || itemsTotal >= rules.freeDeliveryAbove ? 0 : rules.deliveryFee;
  const handlingFee = empty ? 0 : rules.handlingFee;
  const smallCartFee = !empty && itemsTotal < rules.smallCartBelow ? rules.smallCartFee : 0;
  const stress = Math.max(0, Math.min(rules.surgeByStress.length - 1, Number(opts.stressLevel ?? 0)));
  const surgeFee = empty || itemsTotal >= rules.surgeWaivedAbove ? 0 : rules.surgeByStress[stress];
  const tip = empty ? 0 : Math.max(0, Math.min(3000, Math.round(Number(opts.tip ?? 0))));
  const donation = !empty && opts.donate ? rules.donation : 0;
  const grandTotal = money(itemsTotal + deliveryFee + handlingFee + smallCartFee + surgeFee + tip + donation);
  return { lines: pricedLines, outcomes, dropped, bill: { lines: pricedLines, itemsTotal, mrpTotal, savings: money(mrpTotal - itemsTotal), deliveryFee, deliveryFeeWaived: !empty && deliveryFee === 0, handlingFee, smallCartFee, surgeFee, tip, donation, grandTotal } };
}

export function searchProducts(catalogue, query = "", category = "", order = "featured") {
  let result = catalogue.filter((p) => (!category || p.category === category) && (!query || `${p.name} ${p.brand} ${p.category} ${p.badge}`.toLowerCase().includes(query.trim().toLowerCase())));
  if (order === "price-low") result = [...result].sort((a, b) => a.price - b.price);
  if (order === "price-high") result = [...result].sort((a, b) => b.price - a.price);
  return result;
}

export function resolveLocation(label) {
  const known = ["Gachibowli", "Madhapur", "Kondapur", "Jubilee Hills"].includes(label);
  return { label, storeId: known ? `demo-${label.toLowerCase().replaceAll(" ", "-")}` : null, etaMinutes: label === "Kondapur" ? 10 : known ? 12 : null, serviceable: known };
}

export function simulateOrder(placedAt, now = Date.now(), secondsPerStage = rules.stageSeconds) {
  const stages = ["placed", "confirmed", "packing", "out_for_delivery", "arrived", "delivered"];
  const index = Math.min(stages.length - 1, Math.floor(Math.max(0, now - placedAt) / (secondsPerStage * 1000)));
  return { status: stages[index], index, refreshAfterMs: index === stages.length - 1 ? null : Math.min(10_000, secondsPerStage * 1000), minutesLeft: index === stages.length - 1 ? 0 : Math.max(1, Math.ceil(((stages.length - 1) * secondsPerStage * 1000 - Math.max(0, now - placedAt)) / 60_000)) };
}

export function canCancel(status) { return status === "placed" || status === "confirmed"; }

export function refundDecision({ status, deliveredAt, itemsTotal }, amount, now = Date.now()) {
  const recent = deliveredAt != null && now - deliveredAt < 48 * 60 * 60 * 1000;
  return status === "delivered" && recent && amount <= Math.min(100, itemsTotal) ? "auto_approved" : "needs_review";
}

export function createSession({ address, lines, catalogue, now = Date.now(), opts = {} }) {
  if (!address) throw new Error("Choose a delivery address first.");
  const priced = priceCart(lines, catalogue, opts);
  if (!priced.lines.length) throw new Error("Your cart is empty at this store.");
  if (priced.dropped.length || priced.outcomes.some((o) => o.status === "capped")) return { changed: true, priced };
  return { changed: false, session: { id: `demo-${now}`, expiresAt: now + rules.sessionMinutes * 60_000, address, lines: priced.lines.map((l) => ({ id: l.id, qty: l.qty })), bill: priced.bill } };
}

function money(n) { return Math.round((n + Number.EPSILON) * 100) / 100; }
