import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { ABANDONED_ORDER_GRACE_MS, releaseEligibility, runAbandonedOrderCleanup } from "./scripts/release-abandoned-orders.mjs";

const NOW = Date.parse("2026-12-06T12:00:00.000Z");
const env = { SUPABASE_SERVICE_ROLE_KEY: "synthetic-service-key", STRIPE_SECRET_KEY: "sk_test_synthetic" };

function makePayment({ id = "ps-1", status = "expired", ageMs = ABANDONED_ORDER_GRACE_MS + 60_000, terminalAt = undefined, reconciledAt = NOW, providerId = "cs_test_1", amount = 99 } = {}) {
  return {
    id, order_id: 41, status, amount, provider_session_id: providerId,
    terminal_confirmed_at: terminalAt === undefined ? new Date(NOW - ageMs).toISOString() : terminalAt,
    provider_reconciled_at: reconciledAt == null ? null : new Date(reconciledAt).toISOString(),
  };
}

function makeStripeSession(payment, { status = "expired", paymentStatus = "unpaid", paymentIntent = null, mismatch = false } = {}) {
  return {
    id: mismatch ? "cs_test_other" : payment.provider_session_id,
    livemode: false, mode: "payment", client_reference_id: "41",
    metadata: { payment_session_id: payment.id }, currency: "inr", amount_total: 9900,
    status, payment_status: paymentStatus, payment_intent: paymentIntent,
  };
}

function createHarness({ order = {}, payments = [makePayment()], stripe = {}, stripeFailure = false, releaseFailure = false, beforeRelease = null } = {}) {
  const state = {
    order: { id: 41, status: "pending_payment", payment_mode: "stripe_test", ...order },
    payments: payments.map((payment) => ({ ...payment })),
    stockRestored: 0, releaseCalls: 0, providerReads: [], rpcCalls: [], restCalls: [],
    stripeFailure, releaseFailure, beforeRelease,
  };
  const rpc = async (name, args = {}) => {
    state.rpcCalls.push(name);
    if (name === "list_abandoned_stripe_orders") {
      return { data: [{ order_id: state.order.id }].filter((row) => row.order_id > (args.p_after_order_id ?? 0)) };
    }
    if (name === "record_payment_session_reconciliation") {
      if (state.order.status !== "pending_payment") return { data: { recorded: false, status: state.order.status } };
      const payment = state.payments.find((row) => row.id === args.p_payment_session_id);
      if (!payment || payment.provider_session_id !== args.p_provider_session_id || payment.status === "paid") {
        return { data: { recorded: false, status: payment?.status ?? "missing" } };
      }
      if (payment.status === "open") payment.status = args.p_terminal_status;
      payment.terminal_confirmed_at ??= new Date(NOW).toISOString();
      payment.provider_reconciled_at = new Date(NOW).toISOString();
      return { data: { recorded: true, status: payment.status, terminal_confirmed_at: payment.terminal_confirmed_at, provider_reconciled_at: payment.provider_reconciled_at } };
    }
    if (name === "process_payment_session_event") {
      const payment = state.payments.find((row) => row.id === args.p_payment_session_id);
      if (args.p_paid && payment) {
        payment.status = "paid";
        state.order.status = "placed";
        return { data: { applied: true, status: "paid" } };
      }
    }
    if (name === "release_abandoned_stripe_order") {
      state.releaseCalls++;
      if (state.releaseFailure) throw new Error("synthetic database error");
      await state.beforeRelease?.(state);
      if (state.order.status === "cancelled") return { data: { released: false, reason: "already_released_or_cancelled" } };
      const eligibility = releaseEligibility(state.order, state.payments, NOW);
      if (!eligibility.eligible) return { data: { released: false, reason: eligibility.reason } };
      state.stockRestored += 2;
      state.order.status = "cancelled";
      return { data: { released: true, status: "cancelled" } };
    }
    throw new Error("unexpected rpc");
  };
  const rest = async (path) => {
    state.restCalls.push(path);
    if (path.startsWith("/orders?")) return { data: [state.order] };
    if (path.startsWith("/payment_sessions?")) return { data: state.payments };
    throw new Error("unexpected rest request");
  };
  const fetchImpl = async (url, options) => {
    state.providerReads.push({ url: String(url), method: options.method, headers: options.headers });
    if (state.stripeFailure) throw new Error("synthetic network failure");
    const parsed = new URL(String(url));
    if (parsed.pathname.includes("/checkout/sessions/")) {
      const providerId = decodeURIComponent(parsed.pathname.split("/").at(-1));
      const payment = state.payments.find((row) => row.provider_session_id === providerId);
      const result = stripe[payment?.id] ?? makeStripeSession(payment ?? state.payments[0]);
      return Response.json(result);
    }
    if (parsed.pathname.includes("/payment_intents/")) {
      const intentId = decodeURIComponent(parsed.pathname.split("/").at(-1));
      return Response.json(stripe[intentId] ?? { id: intentId, livemode: false, status: "canceled" });
    }
    throw new Error("unexpected provider URL");
  };
  return { state, db: { rpc, rest }, fetchImpl };
}

async function run(harness, options = {}) {
  return runAbandonedOrderCleanup({ db: harness.db, fetchImpl: harness.fetchImpl, env, now: () => new Date(NOW), ...options });
}

test("release threshold is not met before 24 hours and is met at or after the exact boundary", () => {
  const order = { id: 41, payment_mode: "stripe_test", status: "pending_payment" };
  const before = makePayment({ ageMs: ABANDONED_ORDER_GRACE_MS - 1 });
  const at = makePayment({ ageMs: ABANDONED_ORDER_GRACE_MS });
  const after = makePayment({ ageMs: ABANDONED_ORDER_GRACE_MS + 1 });
  assert.equal(releaseEligibility(order, [before], NOW).reason, "24_hour_grace_not_elapsed");
  assert.equal(releaseEligibility(order, [at], NOW).eligible, true);
  assert.equal(releaseEligibility(order, [after], NOW).eligible, true);
});

test("existing terminal attempts require a fresh confirmation and execute starts, but does not skip, the grace period", async () => {
  const payment = makePayment({ terminalAt: null, reconciledAt: null });
  const dry = createHarness({ payments: [payment] });
  const dryResult = await run(dry);
  assert.equal(dryResult[0].reason, "would_start_24_hour_grace_on_execute");
  assert.equal(dry.state.rpcCalls.includes("record_payment_session_reconciliation"), false);
  assert.equal(dry.state.rpcCalls.includes("release_abandoned_stripe_order"), false);

  const liveMock = createHarness({ payments: [payment] });
  const result = await run(liveMock, { execute: true });
  assert.equal(result[0].reason, "24_hour_grace_not_elapsed");
  assert.equal(liveMock.state.payments[0].terminal_confirmed_at, new Date(NOW).toISOString());
  assert.equal(liveMock.state.releaseCalls, 0);
});

test("a retry creates a newer terminal attempt that restarts the 24-hour window", () => {
  const order = { id: 41, payment_mode: "stripe_test", status: "pending_payment" };
  const oldAttempt = makePayment({ id: "ps-old", providerId: "cs-old", ageMs: ABANDONED_ORDER_GRACE_MS * 3 });
  const retriedAttempt = makePayment({ id: "ps-new", providerId: "cs-new", ageMs: 60 * 60 * 1000 });
  const result = releaseEligibility(order, [oldAttempt, retriedAttempt], NOW);
  assert.equal(result.eligible, false);
  assert.equal(result.reason, "24_hour_grace_not_elapsed");
});

test("a Stripe-reported paid attempt is reconciled through the payment RPC and never released", async () => {
  const payment = makePayment();
  const harness = createHarness({ payments: [payment], stripe: { [payment.id]: makeStripeSession(payment, { status: "complete", paymentStatus: "paid" }) } });
  const result = await run(harness, { execute: true });
  assert.equal(result[0].reason, "paid_payment_reconciled");
  assert.ok(harness.state.rpcCalls.includes("process_payment_session_event"));
  assert.equal(harness.state.releaseCalls, 0);
  assert.equal(harness.state.order.status, "placed");
});

test("a previously terminal local attempt that Stripe now reports paid is reconciled, not released", async () => {
  const payment = makePayment({ status: "expired" });
  const harness = createHarness({ payments: [payment], stripe: { [payment.id]: makeStripeSession(payment, { status: "complete", paymentStatus: "paid" }) } });
  const result = await run(harness, { execute: true });
  assert.equal(result[0].reason, "paid_payment_reconciled");
  assert.ok(harness.state.rpcCalls.includes("process_payment_session_event"));
  assert.equal(harness.state.releaseCalls, 0);
});

test("paid, COD, placed, and unknown payment states are excluded", async () => {
  const paid = createHarness({ payments: [makePayment({ status: "paid" })] });
  assert.equal((await run(paid, { execute: true }))[0].reason, "paid_attempt_present");
  assert.equal(paid.state.providerReads.length, 1);

  for (const order of [{ payment_mode: "cod" }, { status: "placed" }, { status: "cancelled" }]) {
    const harness = createHarness({ order });
    assert.equal((await run(harness, { execute: true }))[0].outcome, "skipped");
    assert.equal(harness.state.providerReads.length, 0);
    assert.equal(harness.state.releaseCalls, 0);
  }

  const unknown = createHarness({ payments: [makePayment({ status: "pending" })] });
  assert.equal((await run(unknown, { execute: true }))[0].reason, "unknown_payment_status");
  assert.equal(unknown.state.releaseCalls, 0);

  const paidPayment = makePayment({ status: "paid" });
  const paidWithUnknown = createHarness({
    payments: [paidPayment, makePayment({ id: "ps-unknown", providerId: "cs-unknown", status: "processing" })],
    stripe: { [paidPayment.id]: makeStripeSession(paidPayment, { status: "complete", paymentStatus: "paid" }) },
  });
  assert.equal((await run(paidWithUnknown, { execute: true }))[0].reason, "paid_payment_reconciled");
  assert.ok(paidWithUnknown.state.rpcCalls.includes("process_payment_session_event"));
  assert.equal(paidWithUnknown.state.releaseCalls, 0);
});

test("NULL order and payment states fail closed before the release RPC", async () => {
  for (const order of [{ payment_mode: null }, { status: null }]) {
    const harness = createHarness({ order });
    assert.equal((await run(harness, { execute: true }))[0].outcome, "skipped");
    assert.equal(harness.state.releaseCalls, 0);
  }
  const nullPayment = createHarness({ payments: [makePayment({ status: null })] });
  assert.equal((await run(nullPayment, { execute: true }))[0].reason, "unknown_payment_status");
  assert.equal(nullPayment.state.releaseCalls, 0);
});

test("open, processing, and ambiguous provider sessions are skipped without writes", async () => {
  const openPayment = makePayment({ status: "open" });
  const open = createHarness({ payments: [openPayment], stripe: { [openPayment.id]: makeStripeSession(openPayment, { status: "open" }) } });
  assert.equal((await run(open, { execute: true }))[0].reason, "stripe_state_ambiguous");
  assert.equal(open.state.releaseCalls, 0);

  const processingPayment = makePayment({ id: "ps-processing", providerId: "cs-processing" });
  const processing = createHarness({ payments: [processingPayment], stripe: { [processingPayment.id]: makeStripeSession(processingPayment, { status: "complete", paymentIntent: { id: "pi-1", livemode: false, status: "processing" } }) } });
  assert.equal((await run(processing, { execute: true }))[0].reason, "stripe_state_ambiguous");

  const unclearPayment = makePayment({ id: "ps-unclear", providerId: "cs-unclear" });
  const unclear = createHarness({ payments: [unclearPayment], stripe: { [unclearPayment.id]: makeStripeSession(unclearPayment, { status: "complete", paymentIntent: { id: "pi-2", livemode: false, status: "requires_payment_method" } }) } });
  assert.equal((await run(unclear, { execute: true }))[0].reason, "stripe_state_ambiguous");
  assert.equal(processing.state.releaseCalls + unclear.state.releaseCalls, 0);
});

test("a completed unpaid session is terminal only when Stripe confirms its PaymentIntent is cancelled", async () => {
  const payment = makePayment({ status: "failed", terminalAt: null, reconciledAt: null });
  const harness = createHarness({
    payments: [payment],
    stripe: {
      [payment.id]: makeStripeSession(payment, { status: "complete", paymentIntent: "pi-test-failed" }),
      "pi-test-failed": { id: "pi-test-failed", livemode: false, status: "canceled" },
    },
  });
  const result = await run(harness, { execute: true });
  assert.equal(result[0].reason, "24_hour_grace_not_elapsed");
  assert.equal(harness.state.payments[0].terminal_confirmed_at, new Date(NOW).toISOString());
  assert.ok(harness.state.providerReads.some((entry) => entry.url.includes("/payment_intents/pi-test-failed")));
  assert.equal(harness.state.releaseCalls, 0);
});

test("Stripe errors and provider identity mismatches fail closed with sanitized reasons", async () => {
  const failedRequest = createHarness({ stripeFailure: true });
  assert.equal((await run(failedRequest, { execute: true }))[0].reason, "stripe_unavailable");
  assert.equal(failedRequest.state.releaseCalls, 0);

  const payment = makePayment();
  const mismatch = createHarness({ payments: [payment], stripe: { [payment.id]: makeStripeSession(payment, { mismatch: true }) } });
  assert.equal((await run(mismatch, { execute: true }))[0].reason, "provider_identity_mismatch");
  assert.equal(mismatch.state.releaseCalls, 0);
  assert.equal(JSON.stringify([failedRequest.state, mismatch.state]).includes("synthetic-service-key"), false);
});

test("dry-run is the default, only performs reads, and prints no secrets or payment details", async () => {
  const harness = createHarness();
  const logs = [];
  const result = await run(harness, { report: (item) => logs.push(item) });
  assert.equal(result[0].outcome, "dry_run_eligible");
  assert.deepEqual(harness.state.rpcCalls, ["list_abandoned_stripe_orders"]);
  assert.ok(harness.state.providerReads.every((entry) => entry.method === "GET"));
  assert.equal(harness.state.releaseCalls, 0);
  const output = JSON.stringify(logs);
  assert.equal(output.includes(env.SUPABASE_SERVICE_ROLE_KEY), false);
  assert.equal(output.includes(env.STRIPE_SECRET_KEY), false);
  assert.equal(output.includes("cs_test_1"), false);
  assert.equal(output.includes("99"), false);
});

test("duplicate and concurrent cleanup calls restore stock at most once", async () => {
  const harness = createHarness();
  const results = await Promise.all([run(harness, { execute: true }), run(harness, { execute: true })]);
  assert.equal(harness.state.stockRestored, 2);
  assert.equal(harness.state.order.status, "cancelled");
  assert.equal(results.flat().filter((item) => item.outcome === "released").length, 1);
});

test("final locked database checks reject a concurrent retry, webhook, or customer cancellation", async () => {
  for (const winner of ["retry", "webhook", "cancel"]) {
    const harness = createHarness({ beforeRelease: async (state) => {
      if (winner === "retry") state.payments.push(makePayment({ id: "ps-retry", status: "open", terminalAt: null, reconciledAt: null, providerId: "cs-retry" }));
      if (winner === "webhook") { state.payments[0].status = "paid"; state.order.status = "placed"; }
      if (winner === "cancel") state.order.status = "cancelled";
    } });
    const result = await run(harness, { execute: true });
    assert.notEqual(result[0].outcome, "released", winner);
    assert.equal(harness.state.stockRestored, 0, winner);
  }
});

test("an RPC failure is reported without claiming release or changing mocked stock", async () => {
  const harness = createHarness({ releaseFailure: true });
  const result = await run(harness, { execute: true });
  assert.equal(result[0].outcome, "error");
  assert.equal(result[0].reason, "database_operation_failed");
  assert.equal(harness.state.stockRestored, 0);
  assert.equal(harness.state.order.status, "pending_payment");
});

test("migration adds no trusted timestamp backfill and makes release service-role-only and atomic", async () => {
  const sql = await readFile(new URL("./supabase/migrations/202612070001_safe_abandoned_order_inventory_release.sql", import.meta.url), "utf8");
  assert.match(sql, /add column if not exists terminal_confirmed_at timestamptz/);
  assert.match(sql, /add column if not exists provider_reconciled_at timestamptz/);
  assert.doesNotMatch(sql, /update public\.payment_sessions\s+set\s+terminal_confirmed_at/i);
  assert.match(sql, /v_order\.payment_mode is distinct from 'stripe_test' or v_order\.status is distinct from 'pending_payment'/);
  assert.match(sql, /status is null or status not in \('failed','expired'\)/);
  assert.match(sql, /ol\.variant_id is null or ol\.qty is null or ol\.qty<=0/);
  assert.match(sql, /not exists\(select 1 from public\.variants v where v\.id=ol\.variant_id\)/);
  assert.match(sql, /if not exists\(select 1 from public\.order_lines where order_id=v_order\.id\)/);
  assert.match(sql, /select variant_id,qty from public\.order_lines where order_id=v_order\.id order by variant_id/);
  assert.ok(sql.indexOf("ol.variant_id is null") < sql.indexOf("update public.inventory set stock=stock+v_line.qty"));
  assert.ok(sql.indexOf("ol.qty<=0") < sql.indexOf("update public.inventory set stock=stock+v_line.qty"));
  assert.match(sql, /v_latest_terminal>v_now-interval '24 hours'/);
  assert.match(sql, /provider_reconciled_at<v_now-interval '5 minutes'/);
  assert.match(sql, /terminal_confirmed_at=null,provider_reconciled_at=null/);
  assert.match(sql, /update public\.inventory set stock=stock\+v_line\.qty/);
  assert.match(sql, /update public\.orders set status='cancelled'/);
  assert.ok(sql.indexOf("update public.inventory set stock=stock+v_line.qty") < sql.indexOf("update public.orders set status='cancelled'"));
  assert.match(sql, /revoke all on function public\.release_abandoned_stripe_order\(integer\) from public,anon,authenticated/);
  assert.match(sql, /grant execute on function public\.release_abandoned_stripe_order\(integer\) to service_role/);
});

test("release RPC fails closed on null states and malformed order lines before inventory changes", async () => {
  const sql = await readFile(new URL("./supabase/migrations/202612070001_safe_abandoned_order_inventory_release.sql", import.meta.url), "utf8");
  const release = sql.slice(sql.indexOf("create or replace function public.release_abandoned_stripe_order"));
  const stockUpdate = release.indexOf("update public.inventory set stock=stock+v_line.qty");
  assert.ok(stockUpdate > 0);
  assert.match(release, /v_order\.payment_mode is distinct from 'stripe_test' or v_order\.status is distinct from 'pending_payment'/);
  assert.match(release, /status is null or status not in \('failed','expired'\)/);
  assert.match(release, /ol\.variant_id is null or ol\.qty is null or ol\.qty<=0/);
  assert.match(release, /not exists\(select 1 from public\.variants v where v\.id=ol\.variant_id\)/);
  assert.ok(release.indexOf("ol.variant_id is null") < stockUpdate);
  assert.ok(release.indexOf("ol.qty<=0") < stockUpdate);
});

test("payment webhook RPC identifies success after cleanup release without placing the order", async () => {
  const sql = await readFile(new URL("./supabase/migrations/202612070001_safe_abandoned_order_inventory_release.sql", import.meta.url), "utf8");
  const eventRpc = sql.slice(sql.indexOf("create or replace function public.process_payment_session_event"), sql.indexOf("create or replace function public.release_abandoned_stripe_order"));
  assert.match(eventRpc, /p_paid and v_order\.status='cancelled' and exists/);
  assert.match(eventRpc, /note='Unpaid Stripe order expired; inventory released after reconciliation'/);
  assert.match(eventRpc, /'payment_succeeded_after_inventory_release'/);
  assert.ok(eventRpc.indexOf("payment_succeeded_after_inventory_release") < eventRpc.indexOf("update public.orders set status='placed'"));
});
