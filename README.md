# 🛒 Tezly — Grocery Delivery Web App

**Fresh picks. Fast delivery.**

Tezly is a responsive, Blinkit-inspired grocery shopping application developed as part of the **NxtWave LevelX Hands-on AI Workshop**.

It recreates a modern online grocery shopping experience with product discovery, cart management, checkout, online payment testing, order history, and delivery tracking.

The project was extended beyond the initial workshop recreation with a Supabase-backed application, Stripe Sandbox integration, and a protected store-operations dashboard.

> Tezly is an independent educational recreation inspired by existing grocery delivery applications. It is not affiliated with Blinkit. Sample catalog and customer data are fictional.

## 🚀 Live Demo

- **Live Application:** https://tezly.vercel.app
- **GitHub Repository:** https://github.com/jeevanhs821/Tezly
- **Deployment Platform:** Vercel
- **Backend and Database:** Supabase
- **Online Payment Testing:** Stripe Test Mode

## ✨ Features

### 🛍️ Grocery Shopping
- Responsive storefront for desktop and mobile devices
- Product browsing with category cards
- Product search and category filtering
- Price sorting and product availability indicators
- Product pricing, discounts, and quantity controls
- Cart management with live quantity updates

### 🧾 Shopping Cart and Checkout
- Itemized shopping bill
- Delivery, handling, and small-cart fees
- Optional tip and donation
- Delivery-area selection
- Saved delivery addresses in backend mode
- Server-backed checkout and database-priced orders

### 💳 Payment Integration
- Cash on Delivery support in Supabase mode
- Optional Stripe Sandbox Checkout
- Test-mode online payment flow
- Payment confirmation through signed webhook events
- Retry support for eligible unpaid orders

**Important:** Stripe is configured for testing only. No live payment processing is enabled, and test transactions do not represent real-money payments.

### 📦 Orders and Delivery Tracking
- Customer order history
- Order details and status timeline
- Order cancellation safeguards
- Reorder functionality
- Payment and fulfillment status handling

### 🔐 Store Operations Dashboard
- Protected admin dashboard
- Catalog and category management views
- Store and inventory information
- Order and support-ticket overview
- Selected inventory and catalog updates

Admin access is enforced by the backend API using an authorized user allowlist.

### 🤖 Shopping and Support Assistants
- Deterministic shopping assistance
- Local support and shopping guidance
- No external LLM service required for the current assistant implementation

## 🧰 Technology Stack

| Technology | Purpose |
|---|---|
| HTML | Application structure |
| CSS | Responsive styling and layout |
| JavaScript | Storefront interactions and client-side logic |
| Node.js | Local server and API |
| Supabase | Authentication, database, catalog, orders, and inventory |
| Stripe Sandbox | Test-mode online checkout |
| Vercel | Live application deployment |
| GitHub | Source code and version control |

## 🖥️ Application Modes

Tezly supports three related modes.

| Mode | Features | Data and Payments |
|---|---|---|
| Browser Demo | Browsing, search, filters, cart, checkout, order tracking, and reorder | Fictional data and browser-local state; payments are simulated |
| Supabase-Backed App | Account-backed cart, addresses, catalog, stock, checkout, COD, order history, and admin access | Database-backed application workflows |
| Stripe Sandbox | Online payment testing and eligible payment retries | Stripe Test Mode with signed webhook confirmation |

The deployed application is configured for **Supabase mode with Stripe Test Mode**.

The browser demo remains available for local demonstrations without database or payment-provider setup.

## 📋 Requirements

- Node.js 20 or newer
- npm
- Git (optional, for cloning the repository)

The application uses Node.js built-in modules and does not require additional npm packages for the basic local demo.

## ⚙️ Run Locally

### 1. Clone the repository

```powershell
git clone https://github.com/jeevanhs821/Tezly.git
```

### 2. Open the project folder

```powershell
cd Tezly
```

### 3. Start the application

```powershell
npm run dev
```

### 4. Open the website

Visit:

http://127.0.0.1:4174

Keep the terminal running while using the application.

To stop the server, press `Ctrl + C` in the terminal.

## 🧪 Browser Demo Walkthrough

1. Open the homepage and explore the Tezly storefront.
2. Select a sample delivery area.
3. Search for a grocery product such as milk.
4. Browse categories and try price sorting.
5. Add products to the cart and adjust quantities.
6. Review item prices, fees, and the final bill.
7. Continue to checkout and use the demo login flow if prompted.
8. Place a simulated demo order.
9. Open Account → View My Orders.
10. Explore the order details and tracking timeline.

The browser demo uses fictional data and browser-local state. Demo login does not send email, and simulated payments do not create real financial transactions.

## 🗄️ Supabase Backend Setup

The Supabase-backed application requires a compatible database schema and server-side configuration.

1. Create or select a Supabase project.
2. Copy `.env.example` to `.env`.
3. Configure the required Supabase URL and publishable/anonymous key.
4. Configure the service-role credential only on the server when required.
5. Review the database schema and migration history before applying SQL.
6. Start the Node.js server.
7. Check the health endpoint:

```text
http://127.0.0.1:4174/api/health
```

The backend is available only when the health response confirms that the database is available.

### Database Notes

The application expects compatible structures for:

- Stores
- Products
- Categories
- Variants
- Inventory
- Addresses
- Orders
- Order lines
- Order events
- Payment sessions

Checkout pricing and inventory reservation are handled by database functions rather than trusting prices supplied by the browser.

**Do not blindly apply legacy migrations or seed files to an existing database.** Review the schema and migration assumptions first.

## 💳 Stripe Sandbox Setup

Stripe Sandbox is optional and requires the Supabase-backed application.

Configure the following environment variables on the server:

```env
STRIPE_SECRET_KEY=sk_test_...
STRIPE_WEBHOOK_SECRET=whsec_...
SUPABASE_SERVICE_ROLE_KEY=your_server_side_key
APP_ORIGIN=https://your-deployed-app.example
```

Configure the Stripe test webhook endpoint:

```text
/api/webhooks/stripe
```

The payment workflow uses Stripe Checkout in test mode and a verified webhook to confirm payment status.

A successful redirect from Stripe alone is not proof of payment. The webhook is responsible for confirming the payment state.

**Never use live Stripe credentials or real card details for workshop testing. Never expose service-role keys, webhook secrets, or other credentials in GitHub, screenshots, or public documentation.**

## 🏗️ Project Structure

| File / Directory | Responsibility |
|---|---|
| `index.html` | Storefront page structure |
| `styles.css` | Responsive styling |
| `app.js` | Storefront, cart, checkout UI, and order views |
| `data.js` | Demo catalog and sample data |
| `services.js` | Demo application services |
| `server.mjs` | Local server and static-file handling |
| `api.mjs` | API routes, backend workflows, and payment integration |
| `supabase-http.mjs` | Server-side Supabase communication |
| `admin.html` | Store operations dashboard |
| `admin.css` | Admin dashboard styling |
| `admin.js` | Admin dashboard interactions |
| `supabase/migrations/` | Database schema and workflow migrations |
| `supabase/seed.sql` | Sample database seed |
| `scripts/` | Supporting maintenance utilities |
| `*.test.js` | Automated tests |

## 🔄 Architecture

Typical backend checkout flow:

```text
Customer
   |
   v
Tezly Storefront
   |
   v
Node.js API
   |
   v
Supabase Database
   |
   v
Order and Payment Records
```

Stripe Sandbox payment flow:

```text
Customer Checkout
       |
       v
Tezly Backend
       |
       v
Stripe Test Checkout
       |
       v
Signed Stripe Webhook
       |
       v
Payment Confirmation
       |
       v
Supabase Order Status
```

## 🧪 Tests

Run the automated regression suite:

```powershell
npm test
```

Useful syntax checks:

```powershell
node --check app.js
node --check admin.js
node --check api.mjs
node --check server.mjs
node --check scripts/release-abandoned-orders.mjs
```

The automated tests primarily use local mocks and application-level checks. They do not independently prove that every hosted Supabase, PostgreSQL, authentication, inventory-locking, or Stripe workflow is production-ready.

## ⚠️ Known Limitations

- Browser demo data and payments are simulated.
- Stripe integration is restricted to test mode.
- Delivery-area selection does not independently guarantee actual delivery coverage.
- Product artwork is emoji-based rather than a full product photography catalog.
- Shopping and support assistants are deterministic, not connected to a live LLM.
- Some admin mutations remain disabled until database schema and safe workflows are fully verified.
- Hosted backend and database behavior may require further integration testing before production use.
- This project is an educational workshop recreation and is not a production-ready commercial delivery platform.

## 📸 Suggested Demo Screenshots

1. Homepage and grocery product grid
2. Product search and category filtering
3. Shopping cart and bill summary
4. Checkout and payment options
5. Order history and tracking timeline
6. Admin dashboard overview

Use fictional customer data and hide private details, credentials, tokens, and payment identifiers before sharing screenshots.

## 🎓 Workshop Project

Built and extended as part of the **NxtWave LevelX Hands-on AI Workshop**.

The project demonstrates hands-on learning in frontend development, backend integration, database-backed checkout, deployment, payment testing, debugging, and application workflow recreation.

---

**Tezly — Your everyday grocery shopping experience, reimagined.**
