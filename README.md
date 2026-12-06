# Tezly — Grocery delivery demo

Tezly is a Blinkit-inspired grocery shopping application built for a workshop demonstration. It has a responsive storefront, product browsing, cart and checkout flows, order tracking, and a protected store-operations dashboard. The project is a separate recreation; the original reference project is not modified. Sample catalog and customer data are fictional.

## Choose how to run it

Tezly has three related modes. Start with the browser demo; it needs no account, database, or payment-provider setup.

| Mode | What works | Data and payment behavior |
| --- | --- | --- |
| **Browser demo** | Storefront, search, category filtering, sorting, cart, location selection, checkout, order tracking, reorder, and deterministic assistants | Uses fictional data and browser-local state. Login uses a demo code; email is not sent. Payments are simulated and no charge is made. |
| **Supabase-backed app** | Account-backed cart, saved addresses, catalog and stock, database-priced checkout, COD, order history, cancellation, and admin access | Requires a Supabase project and a database schema verified against the compatibility migrations. COD creates a real database order but does not process an online payment. |
| **Stripe Sandbox** | Optional online payment and retry for an existing unpaid order | Runs on top of the Supabase-backed app. Uses Stripe test mode and a signed test webhook. It must not be treated as live payment processing. |

The server uses the Supabase-backed app only when its configuration is present and `/api/health` reports the database as available. Otherwise, the storefront falls back to browser demo mode.

## Features

- Responsive grocery storefront with category cards, product search, category filters, and price sorting.
- Product price, discount, and stock indicators, plus empty-result and unavailable-item messages.
- Cart quantity controls and a bill with delivery, handling, small-cart, tip, and donation items where applicable.
- Delivery-area selection, saved account addresses in backend mode, and current-location pin controls.
- Demo checkout and simulated payment in browser demo mode; COD checkout in Supabase mode.
- Optional Stripe Sandbox Checkout, payment confirmation by verified webhook, and retry from an existing unpaid order.
- Customer order history, status timeline, cancellation safeguards, and reorder.
- Protected admin dashboard for summary, catalog, categories, stores, orders, inventory, and support tickets.
- Local deterministic shopping/support assistants. They do not call an LLM service.

## Requirements and local browser demo

- **Node.js 20 or newer**. Check with `node -v` and `npm -v` in PowerShell.
- No npm packages are required by the application; it uses Node's built-in modules.

Open PowerShell in this project folder and start the server:

```powershell
npm run dev
```

Open <http://127.0.0.1:4174>. Leave the terminal running while you use the site. Press **Ctrl+C** in that terminal to stop it. The server binds to `127.0.0.1` for local development. An optional `PORT` environment variable changes the local port.

No Supabase or Stripe configuration is needed for the browser demo. Open Account, enter an email, and use demo code **123456**. This is a local demonstration flow; no email is sent. The demo's catalog, cart, login, orders, and simulated payment are not records in Supabase or Stripe.

## Beginner-friendly demo walkthrough

1. **Open the homepage.** Point out the Tezly branding, delivery-area selector, category cards, featured products, and responsive layout.
2. **Choose an area.** Select a sample Hyderabad area. In browser demo mode this is a demonstration choice; it does not prove real delivery coverage.
3. **Search and browse.** Search for a product such as “milk”, choose a category card, and try a price sort. Use **See everything** to clear filters and return to the full catalog.
4. **Build a cart.** Add products, increase or decrease quantities, and open the cart to review item prices, discounts, fees, tip, donation, and total.
5. **Continue to checkout.** In browser demo mode, sign in with the demo code if prompted and enter a sample delivery address. Review the simulated payment choices. In Supabase mode, use a saved address and choose COD for a non-Stripe walkthrough.
6. **Place a demo order or test payment.** In browser demo mode, place a simulated order; no money moves. If Stripe Sandbox has already been configured and verified, choose its online option and use Stripe's test flow. Do not enter real card details or use live Stripe keys.
7. **Show order history and tracking.** Open Account → **View my orders**, or use the Orders item in the mobile navigation. Open an order to show its status and tracking timeline. In backend mode, test retry only on an existing unpaid order and only in Stripe test mode.
8. **Show admin if prepared.** Open <http://127.0.0.1:4174/admin.html>. This page requires Supabase backend mode and a signed-in user ID included in `ADMIN_USER_IDS`. Browser demo mode does not grant admin access. Some operations are intentionally read-only or disabled; see [Admin dashboard scope](#admin-dashboard-scope).

## Supabase-backed setup (optional)

The browser demo does not need these steps. Use a separate development Supabase project for backend testing.

1. Create or select a Supabase project. Copy `.env.example` to `.env` in the project root, then fill the needed values there. Never paste secret values into source files, workshop slides, screenshots, or chat.
2. Set `SUPABASE_URL` and `SUPABASE_ANON_KEY`. The server also accepts `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_ANON_KEY` as server-side aliases. These are read by Node; do not add service credentials to browser code.
3. Keep `SUPABASE_SERVICE_ROLE_KEY` server-side. It is required for protected admin data and server-side payment/webhook operations. Add the trusted Supabase Auth user UUIDs to `ADMIN_USER_IDS` as a comma-separated allowlist. The app checks this allowlist; it does not rely on a `profiles.role` column.
4. **Before applying SQL**, compare the existing database schema and migration history with the assumptions in `supabase/migrations/202612040001_cart_checkout_compat.sql` and its follow-up migrations. Have the database owner review the exact plan. Do not blindly apply migrations to an existing database.
5. Do **not** apply the legacy `202612030001_schema.sql`, `202612030002_security_and_workflows.sql`, or `supabase/seed.sql` to an existing Tezly database. They target a different schema and can create or change unrelated structures/data.
6. Start or restart the server with `npm run dev`, then open <http://127.0.0.1:4174/api/health>. The backend is ready only when the response reports `database: available`. If configuration or the database is unavailable, the storefront uses the browser demo instead.
7. Supabase Auth email-confirmation behavior is controlled in the project's Auth settings. Account-backed features require a user who can sign in.

The application expects compatible `stores`, `products`, `categories`, `variants`, `inventory`, `addresses`, `orders`, `order_lines`, `order_events`, and `payment_sessions` structures. Checkout pricing and stock reservation are handled by database functions, not by trusting prices from the browser. The migration files are not applied automatically, and the app's mock-based tests do not validate a hosted schema.

## Stripe Sandbox setup (optional)

Stripe Sandbox is available only with the Supabase-backed app and server configuration. In `.env`, configure:

- `STRIPE_SECRET_KEY` with a **test-mode** secret key (`sk_test_...`).
- `STRIPE_WEBHOOK_SECRET` with the signing secret for the **test** webhook endpoint.
- `SUPABASE_SERVICE_ROLE_KEY` on the server so the verified webhook can update payment state.
- `APP_ORIGIN` if the app's public origin differs from the local default.

Configure the test webhook route as `/api/webhooks/stripe`; for local Stripe CLI forwarding, the destination is `http://127.0.0.1:4174/api/webhooks/stripe`. Restart the Node server after changing environment configuration. The app rejects live Stripe keys/events. A return from Stripe is not itself proof of payment; the verified webhook confirms payment. No Stripe Sandbox setup is needed for a browser-demo presentation.

## Admin dashboard scope

The dashboard is at <http://127.0.0.1:4174/admin.html>. The HTML page can load, but every `/api/admin/*` data route checks authentication and the server-side `ADMIN_USER_IDS` allowlist before using the service-role key.

Current operations include reading summary/catalog/category/store/order/ticket data and selected product, variant, category, and inventory updates. The following are intentionally unavailable until the live schema and safe transactional workflows are confirmed:

- Product creation.
- Store creation/editing and delivery-zone management.
- Order status updates.
- Support-ticket status updates.
- Category visibility controls (the existing schema has no confirmed `active` field).

The dashboard's order and ticket lists and summary queries have fixed row limits; large operational datasets would need pagination or database-side aggregates.

## Architecture

| Area | Files | Responsibility |
| --- | --- | --- |
| Storefront | `index.html`, `styles.css`, `app.js` | Page structure, responsive styling, browsing, panels, cart, checkout UI, and order views. |
| Demo domain | `data.js`, `services.js`, `checkout-flow.mjs`, `safe-html.mjs` | Fictional catalog and rules, checkout duplicate suppression, and HTML escaping. |
| Local server/API | `server.mjs`, `api.mjs`, `supabase-http.mjs` | Local static-file allowlist, security headers, authentication, validation, server-side database calls, and test-mode payment/webhook routes. |
| Admin | `admin.html`, `admin.css`, `admin.js` | Protected operations dashboard; authorization is enforced by the API, not just the page. |
| Database | `supabase/migrations/`, `supabase/seed.sql` | Schema, row-level security, checkout/order/payment functions, and demo catalog seed. Review migration assumptions before using an existing database. |
| Cleanup utility | `scripts/release-abandoned-orders.mjs` and migration `202612070001_safe_abandoned_order_inventory_release.sql` | Optional one-shot abandoned Stripe-order inventory cleanup. It is separate from normal demo startup and requires migration review first. |
| Tests | `*.test.js` | Node test-runner checks for deterministic business logic, mocked API behavior, and static/security contracts. They are not live Supabase, Stripe, or PostgreSQL integration tests. |

Typical backend order flow: browser → Node API → owner-scoped Supabase function → order/payment rows. Stripe Sandbox redirects to Checkout and sends a signed event to the Node webhook route; the database function performs the guarded payment-state transition.

## Tests and syntax checks

Run the regression suite from the project folder:

```powershell
npm test
```

Useful JavaScript syntax checks include:

```powershell
node --check app.js
node --check admin.js
node --check api.mjs
node --check server.mjs
node --check scripts/release-abandoned-orders.mjs
```

The tests use local mocks and do not establish that remote Supabase schema, Auth, RLS, Stripe webhooks, or PostgreSQL locking work. Use a disposable, isolated database for SQL integration testing before any backend deployment.

## Abandoned unpaid Stripe orders

The one-shot cleanup utility is **not part of the workshop walkthrough**. Its default mode is dry-run, but it still reads Supabase rows and retrieves Stripe test sessions. Do not run it against services unless that operation is explicitly planned and approved.

The cleanup migration `202612070001_safe_abandoned_order_inventory_release.sql` is not applied automatically. Do not apply it or schedule the worker until the current database schema and migration history have been verified, the SQL has been tested against an isolated PostgreSQL database, and the database owner has reviewed the rollout. A released order is cancelled and cannot be retried; a later purchase uses a new order.

## Known limitations and demo-only behavior

- Browser demo login, catalog, cart, orders, assistants, and payments are local simulations; they do not create Supabase records or move money.
- Storefront product artwork is emoji-based rather than a catalog photo library.
- Local assistant behavior is deterministic; Gemini/LLM integration is deferred.
- Delivery-area selection is not backed by geographic coverage validation. Do not present an area choice as a guaranteed delivery promise.
- Stripe is test mode only. There is no live payment processing.
- Admin and backend operations depend on a verified schema and environment configuration. Some admin mutations are disabled as described above.
- Abandoned unpaid online orders may hold reserved inventory until safely cancelled or the separately reviewed cleanup process is available.
- There is no verified production deployment, live migration, or isolated PostgreSQL integration report included with this workshop project.

## Workshop submission checklist

- [ ] Start the app from this project folder and confirm the local URL loads.
- [ ] Demonstrate the browser demo separately from any configured Supabase or Stripe Sandbox session.
- [ ] Walk through search, category filtering, cart totals, checkout, order history, and tracking.
- [ ] If showing admin, use a prepared allowlisted test account and explain the disabled operations.
- [ ] Label simulated payments and Stripe Sandbox clearly; never use or display live payment credentials.
- [ ] Use fictional customer data in the walkthrough and screenshots.
- [ ] Include a short README/architecture explanation and list the known database and delivery-zone limitations.
- [ ] Keep `.env`, keys, tokens, customer email/address details, and Stripe session identifiers out of submitted screenshots and recordings.

### Recommended screenshots

1. Desktop homepage showing Tezly branding, delivery selector, category cards, and product grid.
2. Mobile homepage showing responsive navigation and product cards.
3. Search results or a selected category with sorting visible.
4. Cart with item quantities and the fee/total summary.
5. Checkout showing the selected address and clearly labeled demo, COD, or Stripe Sandbox option.
6. Order history with an order's tracking timeline.
7. Admin dashboard overview from an authorized test account, with fictional data and no personal details.

Capture the browser viewport cleanly, avoid developer tools that show tokens or network headers, and redact any private information before sharing.
