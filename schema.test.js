import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const schema = await readFile(new URL("./supabase/migrations/202612030001_schema.sql", import.meta.url), "utf8");
const security = await readFile(new URL("./supabase/migrations/202612030002_security_and_workflows.sql", import.meta.url), "utf8");
const seed = await readFile(new URL("./supabase/seed.sql", import.meta.url), "utf8");

test("database migrations cover the shopping data model and enable RLS", () => {
  for (const table of ["profiles", "stores", "delivery_zones", "categories", "products", "product_variants", "inventory", "addresses", "carts", "cart_items", "orders", "order_items", "order_events", "support_tickets", "payment_webhook_events"]) {
    assert.match(schema, new RegExp(`create table if not exists public\\.${table}\\b`), `${table} table`);
    assert.match(security, new RegExp(`alter table public\\.${table} enable row level security`), `${table} RLS`);
  }
});

test("checkout and payment workflows are database priced and keep payment status server managed", () => {
  assert.match(security, /create or replace function public\.price_my_cart/);
  assert.match(security, /create or replace function public\.checkout_order/);
  assert.match(security, /create or replace function public\.process_stripe_payment_event/);
  assert.match(security, /grant execute on function public\.process_stripe_payment_event\([^;]+ to service_role/s);
  assert.doesNotMatch(security, /grant select, update on public\.orders to authenticated/);
  assert.match(security, /coalesce\(current_setting\('request\.jwt\.claim\.role',true\),''\)/);
});

test("seed uses conflict-safe inserts and does not reset stock", () => {
  assert.match(seed, /on conflict\s*\([^)]*\)\s*do nothing/);
  assert.doesNotMatch(seed, /delete\s+from|truncate\s+/i);
  assert.doesNotMatch(seed, /on conflict[^;]*do update[^;]*quantity\s*=/is);
});
