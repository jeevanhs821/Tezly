import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createSupabaseHttp } from "../supabase-http.mjs";

export const ABANDONED_ORDER_GRACE_MS = 24 * 60 * 60 * 1000;
const CANDIDATE_PAGE_SIZE = 100;
const PROVIDER_RECHECK_WINDOW_MS = 5 * 60 * 1000;

function unwrap(value) {
  return Array.isArray(value) && value.length === 1 ? value[0] : value;
}

function terminalKind(session, paymentIntent) {
  if (session.payment_status === "paid" || paymentIntent?.status === "succeeded") return "paid";
  if (session.status === "expired" && session.payment_status === "unpaid" && (!paymentIntent || paymentIntent.status === "canceled")) return "expired";
  if (session.status === "complete" && session.payment_status === "unpaid" && paymentIntent?.status === "canceled") return "failed";
  return "ambiguous";
}

function validateSession(session, payment, orderId) {
  return session && session.id === payment.provider_session_id && session.livemode === false &&
    session.mode === "payment" && session.client_reference_id === String(orderId) &&
    session.metadata?.payment_session_id === String(payment.id) && session.currency === "inr" &&
    Number.isFinite(Number(payment.amount)) && Number(payment.amount) > 0 &&
    Number(session.amount_total) === Math.round(Number(payment.amount) * 100);
}

async function getJson(fetchImpl, url, secret) {
  let response;
  try {
    response = await fetchImpl(url, {
      method: "GET",
      headers: { authorization: `Bearer ${secret}` },
      signal: AbortSignal.timeout(12000),
    });
  } catch {
    return { ok: false, reason: "stripe_unavailable" };
  }
  let body;
  try { body = await response.json(); } catch { return { ok: false, reason: "stripe_response_invalid" }; }
  return response.ok ? { ok: true, body } : { ok: false, reason: "stripe_request_failed" };
}

async function reconcilePayment(fetchImpl, secret, payment, orderId) {
  const sessionResult = await getJson(fetchImpl,
    `https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(payment.provider_session_id)}?expand%5B%5D=payment_intent`, secret);
  if (!sessionResult.ok) return { ok: false, reason: sessionResult.reason };
  const session = sessionResult.body;
  if (!validateSession(session, payment, orderId)) return { ok: false, reason: "provider_identity_mismatch" };

  let paymentIntent = session.payment_intent && typeof session.payment_intent === "object" ? session.payment_intent : null;
  if (typeof session.payment_intent === "string") {
    const intentResult = await getJson(fetchImpl,
      `https://api.stripe.com/v1/payment_intents/${encodeURIComponent(session.payment_intent)}`, secret);
    if (!intentResult.ok || intentResult.body?.id !== session.payment_intent || intentResult.body?.livemode !== false) {
      return { ok: false, reason: intentResult.ok ? "provider_identity_mismatch" : intentResult.reason };
    }
    paymentIntent = intentResult.body;
  }
  if (paymentIntent && paymentIntent.livemode !== false) return { ok: false, reason: "provider_identity_mismatch" };
  return { ok: true, kind: terminalKind(session, paymentIntent) };
}

function getTerminalTimestamp(payment) {
  const value = Date.parse(payment.terminal_confirmed_at ?? "");
  return Number.isFinite(value) ? value : null;
}

function orderModeReason(order) {
  if (!order || Number(order.id) <= 0) return "order_not_found";
  if (order.payment_mode !== "stripe_test") return "not_stripe_test_order";
  if (order.status !== "pending_payment") return order.status === "placed" ? "order_already_placed" : "order_not_pending_payment";
  return null;
}

function withinFreshProviderWindow(payment, nowMs) {
  const verifiedAt = Date.parse(payment.provider_reconciled_at ?? "");
  return Number.isFinite(verifiedAt) && verifiedAt >= nowMs - PROVIDER_RECHECK_WINDOW_MS;
}

export function releaseEligibility(order, payments, nowMs) {
  const reason = orderModeReason(order);
  if (reason) return { eligible: false, reason };
  if (!payments.length) return { eligible: false, reason: "no_payment_attempts" };
  if (payments.some((payment) => payment.status === "paid")) return { eligible: false, reason: "paid_attempt_present" };
  if (payments.some((payment) => !["failed", "expired"].includes(payment.status))) return { eligible: false, reason: "payment_attempt_not_terminal" };
  if (payments.some((payment) => !payment.provider_session_id)) return { eligible: false, reason: "payment_attempt_unlinked" };
  if (payments.some((payment) => !getTerminalTimestamp(payment))) return { eligible: false, reason: "fresh_terminal_confirmation_required" };
  if (payments.some((payment) => !withinFreshProviderWindow(payment, nowMs))) return { eligible: false, reason: "fresh_provider_reconciliation_required" };
  const latestConfirmedTerminalAt = Math.max(...payments.map(getTerminalTimestamp));
  if (latestConfirmedTerminalAt > nowMs - ABANDONED_ORDER_GRACE_MS) {
    return { eligible: false, reason: "24_hour_grace_not_elapsed", latestConfirmedTerminalAt };
  }
  return { eligible: true, reason: "eligible", latestConfirmedTerminalAt };
}

export async function runAbandonedOrderCleanup({ db, fetchImpl = fetch, env = process.env, execute = false, now = () => new Date(), report = () => {} }) {
  const stripeSecret = String(env.STRIPE_SECRET_KEY ?? "");
  if (!db?.rpc || !db?.rest || !String(env.SUPABASE_SERVICE_ROLE_KEY ?? "").trim() || !stripeSecret.startsWith("sk_test_")) {
    throw new Error("cleanup_configuration_missing");
  }

  const results = [];
  let afterOrderId = 0;
  while (true) {
    const page = await db.rpc("list_abandoned_stripe_orders", { p_after_order_id: afterOrderId, p_limit: CANDIDATE_PAGE_SIZE }, { serviceRole: true });
    const rows = Array.isArray(page.data) ? page.data : [];
    const orderIds = rows.map((row) => Number(typeof row === "number" ? row : row.order_id)).filter((id) => Number.isSafeInteger(id) && id > afterOrderId);
    if (!orderIds.length) break;

    for (const orderId of orderIds) {
      afterOrderId = Math.max(afterOrderId, orderId);
      let result;
      try { result = await processOrder({ db, fetchImpl, stripeSecret, orderId, execute, now }); }
      catch { result = { outcome: "error", reason: "database_operation_failed" }; }
      const item = { orderId, ...result };
      results.push(item);
      report(item);
    }
    if (rows.length < CANDIDATE_PAGE_SIZE) break;
  }
  return results;
}

async function processOrder({ db, fetchImpl, stripeSecret, orderId, execute, now }) {
  const orderQuery = new URLSearchParams({ select: "id,status,payment_mode", id: `eq.${orderId}`, limit: "1" });
  const order = (await db.rest(`/orders?${orderQuery}`, { serviceRole: true })).data?.[0];
  const modeReason = orderModeReason(order);
  if (modeReason) return { outcome: "skipped", reason: modeReason };

  const paymentQuery = new URLSearchParams({
    select: "id,order_id,status,amount,provider_session_id,terminal_confirmed_at,provider_reconciled_at",
    order_id: `eq.${orderId}`, order: "created_at.asc",
  });
  const payments = (await db.rest(`/payment_sessions?${paymentQuery}`, { serviceRole: true })).data ?? [];
  if (!payments.length) return { outcome: "skipped", reason: "no_payment_attempts" };
  const locallyPaid = payments.filter((payment) => payment.status === "paid");
  for (const payment of locallyPaid) {
    if (!payment.provider_session_id) return { outcome: "skipped", reason: "payment_attempt_unlinked" };
    const provider = await reconcilePayment(fetchImpl, stripeSecret, payment, orderId);
    if (!provider.ok) return { outcome: "skipped", reason: provider.reason };
    if (provider.kind !== "paid") return { outcome: "skipped", reason: "paid_attempt_present" };
    if (!execute) return { outcome: "skipped", reason: "stripe_reports_paid_dry_run" };
    const paid = unwrap((await db.rpc("process_payment_session_event", {
      p_payment_session_id: payment.id, p_event_type: "checkout.session.completed",
      p_provider_session_id: payment.provider_session_id, p_paid: true,
    }, { serviceRole: true })).data);
    return { outcome: "skipped", reason: paid?.status === "paid" ? "paid_payment_reconciled" : "paid_payment_state_conflict" };
  }
  if (payments.some((payment) => !["open", "failed", "expired", "paid"].includes(payment.status))) return { outcome: "skipped", reason: "unknown_payment_status" };
  if (payments.some((payment) => !payment.provider_session_id)) return { outcome: "skipped", reason: "payment_attempt_unlinked" };

  const reconciled = [];
  for (const payment of payments) {
    const provider = await reconcilePayment(fetchImpl, stripeSecret, payment, orderId);
    if (!provider.ok) return { outcome: "skipped", reason: provider.reason };
    if (provider.kind === "paid") {
      if (!execute) return { outcome: "skipped", reason: "stripe_reports_paid_dry_run" };
      const paid = unwrap((await db.rpc("process_payment_session_event", {
        p_payment_session_id: payment.id, p_event_type: "checkout.session.completed",
        p_provider_session_id: payment.provider_session_id, p_paid: true,
      }, { serviceRole: true })).data);
      return { outcome: "skipped", reason: paid?.status === "paid" ? "paid_payment_reconciled" : "paid_payment_state_conflict" };
    }
    if (payment.status === "paid") return { outcome: "skipped", reason: "paid_attempt_present" };
    if (provider.kind === "ambiguous") return { outcome: "skipped", reason: "stripe_state_ambiguous" };
    reconciled.push({ payment, terminalStatus: provider.kind });
  }

  const nowMs = now().getTime();
  if (!execute) {
    if (reconciled.some(({ payment }) => payment.status === "open" || !getTerminalTimestamp(payment))) {
      return { outcome: "dry_run", reason: "would_start_24_hour_grace_on_execute" };
    }
    const dryRunPayments = payments.map((payment) => {
      const reconciledAttempt = reconciled.find((entry) => entry.payment.id === payment.id);
      return {
        ...payment,
        status: payment.status === "open" ? reconciledAttempt?.terminalStatus : payment.status,
        provider_reconciled_at: now().toISOString(),
      };
    });
    const eligibility = releaseEligibility(order, dryRunPayments, nowMs);
    return { outcome: eligibility.eligible ? "dry_run_eligible" : "skipped", reason: eligibility.reason };
  }

  for (const { payment, terminalStatus } of reconciled) {
    const saved = unwrap((await db.rpc("record_payment_session_reconciliation", {
      p_payment_session_id: payment.id, p_provider_session_id: payment.provider_session_id,
      p_terminal_status: terminalStatus,
    }, { serviceRole: true })).data);
    if (!saved?.recorded) return { outcome: "skipped", reason: saved?.status === "paid" ? "paid_payment_state_conflict" : "payment_state_changed" };
    payment.status = saved.status;
    payment.terminal_confirmed_at = saved.terminal_confirmed_at;
    payment.provider_reconciled_at = saved.provider_reconciled_at;
  }

  const eligibility = releaseEligibility(order, payments, now().getTime());
  if (!eligibility.eligible) return { outcome: "skipped", reason: eligibility.reason };
  const released = unwrap((await db.rpc("release_abandoned_stripe_order", { p_order_id: orderId }, { serviceRole: true })).data);
  if (released?.released === true) return { outcome: "released", reason: "released_after_24_hour_grace" };
  return { outcome: "skipped", reason: released?.reason || "final_database_check_rejected" };
}

async function loadLocalEnv(env = process.env, path = resolve(process.cwd(), ".env")) {
  let contents;
  try { contents = await readFile(path, "utf8"); } catch (error) { if (error.code === "ENOENT") return; throw new Error("environment_file_unavailable"); }
  for (const line of contents.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!match || Object.hasOwn(env, match[1])) continue;
    let value = match[2];
    if ((value.startsWith("\"") && value.endsWith("\"")) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/, "");
    env[match[1]] = value;
  }
}

async function main(argv = process.argv.slice(2)) {
  if (argv.some((arg) => !["--execute", "--dry-run"].includes(arg)) || (argv.includes("--execute") && argv.includes("--dry-run"))) {
    console.error("Usage: node scripts/release-abandoned-orders.mjs [--dry-run | --execute]");
    process.exitCode = 2;
    return;
  }
  const execute = argv.includes("--execute");
  try {
    await loadLocalEnv();
    const db = createSupabaseHttp();
    let count = 0;
    const results = await runAbandonedOrderCleanup({ db, execute, report: (item) => {
      count++;
      console.log(JSON.stringify(item));
    }});
    console.log(JSON.stringify({ mode: execute ? "execute" : "dry_run", ordersChecked: count, releases: results.filter((item) => item.outcome === "released").length }));
  } catch {
    console.error(JSON.stringify({ outcome: "error", reason: "cleanup_failed" }));
    process.exitCode = 1;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) await main();
