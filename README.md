# Taiz 3D Printing Store

An Arabic storefront and admin platform for a 3D printing business in Yemen. Customers can browse products and place orders, while administrators manage the catalog, orders, payments, and store content. The storefront is responsive and supports right-to-left (RTL) layouts.

**Live store:** [taiz3dprinting.dev](https://taiz3dprinting.dev/)

## Features

- Browse, search, and sort products and categories.
- Add products to a cart and place orders with server-side pricing and delivery calculations.
- Manage products, product images, categories, offers, and storefront content.
- Manage orders, review payment proofs, and track order status.
- Configure delivery areas, currencies, payment accounts, and store information.
- Submit custom 3D printing inquiries through WhatsApp.
- Arabic RTL storefront with customer-facing policy pages.

## Tech stack

- Next.js App Router, React, and TypeScript.
- Supabase Auth, PostgreSQL, and Storage.
- Zod for input validation and Vitest for tests.
- Tailwind CSS for styling.

## Engineering highlights

- Checkout validates current product and delivery data on the server and calculates the order total there; client-submitted prices are not treated as authoritative.
- An idempotency key prevents repeat submissions from creating duplicate orders. Orders retain snapshots of the prices, currency, delivery, payment account, and product details used at checkout.
- Supabase Row Level Security (RLS) protects database access. Admin access requires multi-factor authentication (MFA).
- Upstash rate limits selected flows: admin login, checkout, payment-proof upload, and product search.

## Architecture overview

```mermaid
flowchart LR
    Browser[Customer or admin browser] --> Next[Next.js App Router<br/>Server Components, Server Actions, Route Handlers]
    Next -->|server-side data access| Supabase[Supabase<br/>Auth, PostgreSQL, Storage]
    Next -->|rate-limit checks for selected flows| Upstash[Upstash Redis]
    Browser <-->|MFA authentication| Supabase
```

## Testing and quality

The Vitest suite covers pricing rules (discounts, delivery, and currency conversion), product and image validation, order-balance rules, and selected admin configuration and content validation. Use the commands below to run the automated checks and create a production build.

## Performance and SEO

- Public storefront data uses tagged caching, with cache revalidation after relevant admin updates.
- The app generates a sitemap that includes published product pages and provides `robots.txt`.
- Product pages include canonical metadata and Product structured data.

## Project status

The storefront is deployed and available at [taiz3dprinting.dev](https://taiz3dprinting.dev/). The live link demonstrates the customer storefront; administrative features require authorized access.

## Project structure

```text
app/          Application routes, pages, and API handlers
components/   UI components grouped by area
lib/          Order, pricing, authentication, storage, and query logic
supabase/     Database schema, migrations, and seed data
tests/        Unit tests for business logic and validation
types/        Shared TypeScript types
```

## Requirements

- Node.js and npm.
- A Supabase project.
- Upstash Redis for production rate limiting. It is optional for local development.

## Local setup

1. Install dependencies:

   ```bash
   npm install
   ```

2. Copy `.env.example` to `.env.local` and add your Supabase project credentials:

   ```powershell
   Copy-Item .env.example .env.local
   ```

   The required public variables are `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_ANON_KEY`. Set `SUPABASE_SERVICE_ROLE_KEY` for server-side operations that require elevated database access. Keep this key secret and never expose it through a `NEXT_PUBLIC_` variable.

   `NEXT_PUBLIC_SITE_URL` sets the site URL used for metadata and the sitemap. The Upstash variables are optional during local development. In production, configure them to enable rate limiting. If Upstash is missing or unavailable, admin login requests are rejected, while rate limits for the other protected operations are not enforced. Verify the Redis connection before deployment.

   To receive a Telegram notification after every new order, create a Telegram bot and set `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` in the server environment. Add the bot to the target chat and use the chat's numeric ID. Telegram notifications are optional; checkout continues normally if they are not configured or Telegram is unavailable.

3. Set up the database:

   - **New Supabase project:** run `supabase/schema.sql` once to create the current database structure. Optionally run `supabase/seed.sql` for development data; review its sample store and payment details before using them anywhere else.
   - **Existing Supabase project:** do not run the baseline schema. Check which migrations have already been applied, then run only the pending files from `supabase/migrations/` in chronological filename order. Record each successful migration and do not rerun applied files.
   - **Admin access:** create the user in Supabase Auth, add that user's UUID to `public.admin_profiles`, and complete MFA setup before using the admin console.

   Run SQL in the intended Supabase environment. Review the Row Level Security (RLS) and Storage policies before using real data.

4. Start the development server:

   ```bash
   npm run dev
   ```

5. Open [http://localhost:3000](http://localhost:3000).

## Checks and production build

```bash
npm run lint      # Run ESLint
npm test          # Run Vitest
npx tsc --noEmit  # Check TypeScript types
npm run build     # Create a production build
```

To run the production build locally:

```bash
npm run start
```

## Security notes

- Never commit `.env.local` or other secret credentials.
- Keep the Supabase service role key on the server only.
- Database access is governed by Supabase RLS policies; review them when configuring an environment.
- Use development data during local work. Review `supabase/seed.sql` before running it against any production database.
