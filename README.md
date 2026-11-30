# PizzaHub

Full-stack food & pizza ordering platform with role-based workflows (**Customer**, **Vendor**, and **Admin**), menu management, order tracking, and Stripe-powered vendor premium subscriptions with webhook verification.

## Links

* **Client Live URL:** https://pizzahub-web-app.vercel.app
* **Server Live URL:** https://pizzahub-express-api.vercel.app
* **Client Repository:** https://github.com/asad4405/pizzahub
* **Server Repository:** https://github.com/asad4405/pizzahub-server

---

## Tech Stack

### Frontend (`pizzahub`)
* **Framework:** Next.js (App Router) & TypeScript
* **Styling & UI:** Tailwind CSS, Lucide Icons
* **Payments:** Stripe Checkout (`stripe`)
* **Authentication:** Session / JWT integration (`/api/auth/jwks`)

### Backend (`pizzahub-server`)
* **Runtime & Framework:** Node.js, Express.js
* **Database:** MongoDB (`menu`, `user`, `order`, `transactions`)
* **Payments & Webhooks:** Stripe SDK (`stripe.webhooks.constructEvent`, `express.raw`)
* **Security & Auth:** CORS, `jose` (`jwtVerify`, `createRemoteJWKSet`), role-based API middleware

---

## Key Features

* **Public Menu & Search:** Browse approved menu items with filtering by category, location, search query (item name, description, or vendor name), and price sorting.
* **Role-Based Dashboards & Profiles:** Dedicated profiles and workflows for **Customer**, **Vendor**, and **Admin** users.
* **Order Management:** Customers can place and cancel pending orders; vendors and admins can update order statuses (`pending`, `accepted`, `preparing`, `delivered`, `cancelled`); admins can delete orders.
* **Vendor Menu & Plan Limits:** Free vendors can keep up to **3 active** (`pending` / `approved`) menu items; upgrading to **Premium** unlocks unlimited active menu items.
* **Stripe Checkout & Webhook Automation:** Vendors initiate a `$19.99` one-time Stripe Checkout session. Upon `checkout.session.completed` (`payment_status === "paid"`), the backend webhook verifies the signature, records the payment in `transactions`, and upgrades `subscriptionPlan` to `"premium"` in `user`.
* **Admin Transactions & Moderation:** Admins can view all verified transactions and total revenue, moderate menu items (`approved` / `rejected`), and block/unblock or delete non-admin users.

---

## Environment Variables

### Server (`.env.local` / `.env`)
```env
PORT
MONGODB_URL
CLIENT_URL
STRIPE_SECRET_KEY
STRIPE_WEBHOOK_SECRET