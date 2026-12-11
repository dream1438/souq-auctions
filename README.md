# Souq Mania

Online auction and fixed-price marketplace for Egypt and the Middle East. Arabic first, with English.

## What works today

- **Accounts**: sign up, sign in, profile, and ID verification (photos of the ID, checked by the team in the admin). One ID can only verify one account.
- **Selling**: auction or fixed price, up to six photos, optional reserve, optional Buy Now price, delivery cost, and an optional refundable bidder deposit on items of EGP 10,000 and more.
- **Bidding**: automatic bidding up to a secret maximum, bid steps, last-minute extension, anonymous bid history.
- **Bid Guarantee**: the winner confirms within 12 hours. If they do not, the order is cancelled and the item is offered to the next bidder at their own highest bid. Two refused parcels block an account from bidding and buying.
- **Buy Now and checkout** with saved delivery addresses. Payment is cash on delivery.
- **Orders**: confirm, ship with a tracking number, delivered or refused, completed. Delivery posts the sale to the double-entry ledger with commission and VAT.
- **Admin**: ID reviews, orders, listings (take down), deposits, members (unblock), and a button to run the housekeeping job. Staff actions are written to an audit log.

Not built yet: swaps and trade-ins (tables exist), card payments, an automatic WhatsApp sender (messages are queued in `notifications`; the team sends them with one tap from the admin orders page), courier API booking, feedback and messaging screens.

## Stack

- Next.js (App Router) with TypeScript and Tailwind CSS
- Postgres 17, with row level security on every table
- Everything self-hosted on one server with Docker Compose: the site, the database, our own sign-in, photo storage on disk, live bid updates, a scheduler, nightly backups and HTTPS

To put it online, follow [docs/go-live-vps.md](docs/go-live-vps.md).

## Run locally

Needs Node 22+ and Postgres 16+.

```bash
createdb souq_dev
# Sets up the database and the site's own login (souq_app) with the password you choose.
ADMIN_DATABASE_URL=postgres://postgres@127.0.0.1:5432/souq_dev APP_DB_PASSWORD=devpass npm run db:migrate

cat > .env.local <<'ENV'
DATABASE_URL=postgres://souq_app:devpass@127.0.0.1:5432/souq_dev
ID_HMAC_KEY=<openssl rand -hex 32>
CRON_SECRET=<openssl rand -hex 32>
ENV

npm install
npm run dev
```

Open http://localhost:3000. You are redirected to `/ar` or `/en`. Make yourself an admin with:

```bash
DATABASE_URL=postgres://postgres@127.0.0.1:5432/souq_dev node scripts/grant-role.mjs you@example.com admin
```

Run `npm run db:migrate` again (same variables) after pulling new migrations.

To try the full server setup on your own machine: `docker compose -f deploy/compose.yaml` needs the `deploy/.env` that `deploy/install.sh` writes.

## Browser tests

Three scripts drive a real browser through the whole site and check the database after each step: `e2e/accounts.cjs` (sign-up, ID verification, admin review), `e2e/market.cjs` (selling, bidding, backup winner, Buy Now, orders, strikes, deposits, admin tools) and `e2e/platform.cjs` (sessions, password-guessing limits, account tools, live bid updates; run it after `market.cjs`). They create accounts and edit rows directly, so only run them against a throwaway local database.

```bash
npm i -D playwright && npx playwright install chromium   # once
E2E_BASE_URL=http://localhost:3000 node e2e/accounts.cjs
E2E_BASE_URL=http://localhost:3000 node e2e/market.cjs
E2E_BASE_URL=http://localhost:3000 node e2e/platform.cjs
```

`E2E_DATABASE_URL` must be the database owner (default `postgres://postgres@127.0.0.1:5432/souq_dev`).

## Layout

- `src/app/[lang]/` pages, one tree for both languages; `dir="rtl"` is set for Arabic
- `src/app/[lang]/dictionaries/` all visible text, `ar.json` and `en.json`
- `src/app/actions/` form handlers (server actions): `auth`, `identity`, `market`
- `src/lib/market.ts` the buying and selling workflows: bids, closing auctions, backup winners, orders, deposits, staff actions
- `src/lib/listings.ts`, `src/lib/orders.ts` read queries
- `src/lib/db.ts` database access. Every query runs as the visitor's database role, so row level security applies.
- `src/lib/auth/` sign-in: scrypt passwords, sessions in `auth.sessions`, limits on wrong passwords
- `src/lib/storage/` photos and ID documents on disk under `STORAGE_DIR`, served by `src/app/api/files`
- `src/lib/live.ts`, `src/app/api/live/` live bid updates (Postgres LISTEN/NOTIFY to Server-Sent Events)
- `src/styles/brand-theme.css` colours, fonts and shapes. Replace this one file to change the look.
- `src/app/api/cron/tick` the housekeeping job, called every minute by the `cron` container
- `db/platform.sql` roles, accounts and sessions tables (what the migrations expect to exist)
- `db/migrations/` database schema, applied in order by `scripts/migrate.mjs`, which records them in `ops.schema_migrations`
- `db/tests/` SQL checks for the migrations
- `deploy/` the server: `install.sh` (one-time setup), `souq` (everyday commands), `compose.yaml`, web server configs, backups
- `scripts/` database tools: `migrate.mjs`, `grant-role.mjs`, `account.mjs`, and `tick.mjs` (the every-minute scheduler)

## Rules for app code

- Read listings through the `listings_public` view. Never `select *` on `listings`; column access is restricted and the reserve price lives in `listing_private`.
- Live updates send only the listing id (`listing_changed`); browsers re-read the page with their own rights. Never put prices or bidders in a notification.
- New migrations go in a new numbered file in `db/migrations`. Never edit one that is already live.
- Money is a whole number in the currency's minor unit: EGP 1,250.50 is `125050`. Rates are basis points: 8% is `800`.
- Bids go through `place_bid(listing, max_minor)`, which returns a `bid_result` and never reveals the leader.
- New database functions get no default access. Grant `execute` explicitly to the roles that need it.
- Ledger postings go through `post_journal`, service role only.
- Use `asService` only after the code has checked who is asking. Everything else goes through `asUser` or `asAnon`.
- Server actions cannot read the language from the URL. Pass it as a hidden `locale` field.

## Open business decisions

- **VAT on commission**: the 14% is added on top of the 8% commission, so the seller's payout is the item price minus 9.12%. Confirm with the accountant whether it should be inside the 8% instead.
- **Delivery money**: delivery paid by the buyer is posted to a holding account in the ledger until it is decided who keeps it (courier, seller or platform).
- **Deposits**: collected and refunded by hand (for example InstaPay) and marked in the admin.
