# Curbside pickup check-in

A public page where a guest says they've arrived, a tablet page that alerts staff, and a private
worker that copies today's orders (every order except delivery and dine-in) from Toast. Toast keeps sending the curbside text; its
link opens this app.

## Parts

| Part | Where | Runs as |
|------|-------|---------|
| Guest page (`/` is the one link for every restaurant; `/bun`, `/bao` also work) | `app/page.tsx`, `app/[slug]`, `components/GuestFlow.tsx` | Web service, public |
| Settings page (`/admin`) and orders page (`/admin/orders`), BunOS sign-in (password or Google) | `app/admin`, `app/api/admin`, `components/Admin*.tsx` | Web service, admins only |
| Staff tablet page (`/tablet`) | `app/tablet`, `components/Tablet.tsx` | Web service, public |
| Status page for BunOS (`/api/status`) | `app/api/status` | Web service, public |
| Sync worker | `worker/` | Worker service, no public domain |
| Database schema and the web role's functions | `db/migrations/` | Railway Postgres, private network |
| Setup script | `scripts/admin.ts` | By hand |

## Security

- Only the worker can read the Toast keys, and it has no HTTP server. An admin saves them on the
  settings page: the web service encrypts them (`SETTINGS_KEY`) and writes them, but its database
  role has no way to read them back (`web_secret` returns only the Turnstile secret and the status
  token's hash). This is looser than keeping the keys off the web service altogether: a broken-into
  web service could replace the Toast keys, though not read them.
- The settings page is for admins only. They sign in with their BunOS account (the password goes
  straight to BunOS and is never stored here), and their email must be on this app's admin list.
  The first admin is added with `npm run admin -- admin add <email>`. Sessions last 8 hours, the
  list is checked on every request, failed sign-ins are limited to 10 per device and per account
  per 15 minutes, and every change is recorded (who and what, never the value).
- A guest finds an order by its number alone. Asking for the last 4 digits of the phone is a
  switch on the settings page, **off by default**: with it off, anyone who knows or guesses a
  waiting order's number can check in for it. An order that was picked up or cancelled can never
  be found, and one device can match at most 30 orders an hour.
- The web service connects as the `pickup_web` role, which cannot read any table except the public
  columns of `locations`. Everything else goes through the `web_*` functions in the migrations
  (match one order, add or update an arrival, the tablet's own board).
- The worker connects as the `pickup_worker` role, which can write orders and its own sync time and
  nothing else. Only the migrate and admin scripts use the owner connection.
- Orders are addressed by a random token, never by a countable id, so even a broken-into web
  service cannot walk through today's orders.
- Guessing is limited: 5 failed order lookups per device per 10 minutes. After 10 failed tries in an
  hour an order number locks for every device that guessed, while the real guest's own device still gets in;
  after 100 nobody does. Pairing codes allow 5 failed tries per device per 10 minutes. The checks are
  serialised in the database, so parallel requests cannot overshoot them.
- "Device" means the client address in the one header named by `CLIENT_IP_HEADER` (default
  `x-real-ip`; IPv6 is counted by /64). If it is missing in production, check-in refuses to run.
  Railway's docs say its edge sets `X-Real-IP` to the client's address but do not say that a
  client-sent value is overwritten, so **check once after the first deploy**:
  `curl -H "X-Real-IP: 1.2.3.4" -H "Authorization: Bearer $STATUS_TOKEN" https://<domain>/api/status`
  must show your real address in `clientAddressSeen`, not `1.2.3.4`. If it shows `1.2.3.4`, put
  Cloudflare in front and set `CLIENT_IP_HEADER=cf-connecting-ip`.
  Guests behind one shared address (the restaurant's guest Wi-Fi) share one allowance.
- Text from guests and from Toast is cleaned before it is stored: car descriptions lose control
  and direction characters and long digit runs. Guests are not asked for a parking spot.
- Tablet tokens are stored only as hashes. Pairing and revoking are recorded (`npm run admin -- tablet log`).
- Cookies are HttpOnly, Secure and `__Host-` prefixed in production. Posts must be same-origin JSON.
- Strict Content-Security-Policy with a per-request nonce (`proxy.ts`); the only outside origin is Turnstile.
- CI (`.github/workflows/ci.yml`) runs `npm audit`, typecheck, the database tests and the build.

## Local development

Needs Node 22+ and a Postgres.

```bash
npm ci
cp .env.example .env.local          # set WEB_DATABASE_URL and SESSION_SECRET at least
DATABASE_URL=postgres://... WEB_DB_PASSWORD=... WORKER_DB_PASSWORD=... npm run migrate
npm run dev
```

The Cloudflare Turnstile bot check is optional: it runs only when both Turnstile keys are saved.
Without them, check-in is protected by the rate limits and order-number locks alone.

```bash
npm run typecheck
TEST_DATABASE_URL=postgres://postgres@localhost:5432/scratch npm test   # wipes that database's public schema
```

## Railway

One project with three services:

1. **Postgres**, with no public networking.
2. **worker**: start command `npm run worker`, no public domain.
   Variables: `WORKER_DATABASE_URL` (the `pickup_worker` role), `SETTINGS_KEY`.
3. **web**: build `npm run build`, start `npm run start`, public domain.
   Variables: `WEB_DATABASE_URL` (the `pickup_web` role with `WEB_DB_PASSWORD`), `SESSION_SECRET`,
   `SETTINGS_KEY` (the same value as the worker's), `BUNOS_SUPABASE_URL`,
   `BUNOS_SUPABASE_PUBLISHABLE_KEY`, `CLIENT_IP_HEADER`.

The Toast keys, Turnstile keys and the status page token are set on the settings page (`/admin`),
not as variables; the older `TOAST_*`, `TURNSTILE_*` and `STATUS_TOKEN` variables still work when
nothing is saved there. Neither service is given the owner `DATABASE_URL`.
Migrations are run by hand with the owner connection, before deploying code that needs them:

```bash
DATABASE_URL=<owner url> WEB_DB_PASSWORD=... WORKER_DB_PASSWORD=... npm run migrate
```

## Setup script

Everything here except adding the first admin can also be done on the settings page.
Run with the owner `DATABASE_URL`:

```bash
npm run admin -- admin add you@example.com     # lets that BunOS account open /admin
npm run admin -- location set bun --toast-guid <restaurant guid> --phone "(555) 555-0100"
npm run admin -- tablet pair bun "Front pass"   # prints a one-time code, good for 15 minutes
npm run admin -- tablet list
npm run admin -- tablet revoke <id>             # cuts off a lost tablet
npm run admin -- tablet log                     # who was paired and revoked, and when
npm run admin -- stats
```

The worker skips a restaurant until its Toast restaurant GUID is set. Each restaurant also has a
`--timezone` (default `America/New_York`) and `--closeout-hour` (default 4), which decide what "today" is.

## Tablet checks

Checked in desktop Chrome: after "Tap to start" the chime plays every 4 seconds while an arrival is
untapped and stops once the card is tapped. Still to confirm on the real Android tablet: that the
chime is loud enough at the pass, and that the screen stays on. If the browser refuses to keep the
screen awake, the page shows a yellow notice telling staff to set the screen timeout to never.

## Label printer

A tablet with a Bluetooth label printer prints a label when staff tap "Taking it out": the
restaurant, the order number, the guest's car and the time. The printing code is the kitchen timer
tablet's (BaoTimer `src/lib/print`): TSPL, one bitmap, tested there against a CLABEL printer with
50 x 30 mm labels. The label size is fixed in `lib/print/label.ts`.

- Set up per tablet: tap "Set up label printer" at the top of the board. In Chrome on Android this
  opens the Bluetooth picker; in Fully Kiosk (JavaScript Interface on) it uses the printer paired in
  Android's Bluetooth settings. Tap again for a test label; hold to choose a different printer.
- A tablet with no printer set up prints nothing. A printer that is off shows a short message and
  never holds up "Taking it out". "Label" under "Just taken out" prints it again.
- The server is not involved, and nothing about the label is stored.

## Alerts when Toast cannot be pulled

The worker signs in to Toast when the keys change and every 5 minutes, and records what it finds
(`worker_health`); the settings page shows it as "Toast connection" and per restaurant. When a
restaurant has not been pulled for 2 minutes the worker posts an alert to the BunOS alerts address
saved on the settings page (same JSON shape as our other apps, `source: "curbside"`), reminds every
30 minutes, and posts again when it recovers. "Send a test alert" on the settings page checks the
path end to end. Until BunOS gives an alerts address and key, nobody is messaged: the problem shows
on the settings page, the tablet turns red, and the status page goes stale.
The worker cannot report its own death; that is what the status page below is for.

The orders page lets an admin list today's orders and arrivals (number, status, car, times).
That is a deliberate exception to "the web role cannot list orders": it is reachable only through
`web_admin_orders()`, which the app calls only for a signed-in admin.

Google sign-in needs `https://<domain>/api/admin/google/callback` on the redirect list of BunOS's
Supabase project (Authentication → URL Configuration).

## Status page

`GET /api/status` with `Authorization: Bearer <token>` (the token is made on the settings page and shown once; in production the page is closed until one exists) returns, per restaurant,
`tabletLastSeenAt`, `toastLastSyncAt`, and the same as `tabletQuietSeconds` / `toastQuietSeconds`
(`null` if never). BunOS's 5-minute job reads this and posts to WhatsApp; that job lives in BunOS,
not here.

## Handoff times

A handoff is timed from when the guest had arrived **and** the order was ready (whichever came
later) until staff tap "Taking it out". Each one is written to `handoffs` at that moment, shown on
the orders page, and rolled into `daily_stats` (`median_handoff_seconds`) by the nightly job.
If a BunOS handoff address and key are saved on the settings page, the worker POSTs each one within
30 seconds, with `Authorization: Bearer <key>` and an `Idempotency-Key`:

```json
{ "source": "curbside", "type": "curbside_handoff", "id": "curbside-handoff-7",
  "location_id": "bun", "location_name": "Bun Burger", "order_number": "42", "business_date": 20261222,
  "arrived_at": "2026-12-22T18:00:00.000Z", "ready_at": "2026-12-22T18:06:00.000Z",
  "taken_out_at": "2026-12-22T18:10:00.000Z", "wait_seconds": 600, "handoff_seconds": 240 }
```

`handoff_seconds` and `ready_at` are null when Toast never marked the order ready. Unsent rows are
retried every pass and kept 7 days. BunOS needs an address that accepts this; it is not built here.

An admin can remove a check-in on the orders page. If its handoff had not been sent, it never is.
If it had, the worker POSTs a take-back to the same address, with `Idempotency-Key: <id>-removed`,
and repeats it every pass (for up to 7 days) until BunOS answers 2xx:

```json
{ "source": "curbside", "type": "curbside_handoff_removed", "id": "curbside-handoff-7",
  "location_id": "bun", "location_name": "Bun Burger", "order_number": "42", "business_date": 20261222,
  "removed_at": "2026-12-22T19:00:00.000Z" }
```

BunOS should delete the handoff it stored under that `id`, and answer 2xx also when it has none.

A finished order clears from the guest's phone 10 minutes after it was taken out, so opening the
link again shows the order form.

## LED panel

`GET /api/panel` (or `/api/panel?at=bun` for one restaurant) with `Authorization: Bearer <panel token>`
tells a sign how many guests are waiting. The token is made on the settings page, shown once, and
only its hash is stored; the address answers 503 until one exists and 401 for a wrong one.

```json
{ "ok": true, "waiting": 2, "ready": 1,
  "locations": [{ "slug": "bun", "name": "Bun Burger", "waiting": 2, "ready": 1,
                  "longestWaitSeconds": 410, "longestReadyWaitSeconds": 95, "stale": false,
                  "color": "#d9480f", "rgb": [217, 72, 15] }] }
```

`waiting` is guests checked in and not yet handed their order; `ready` is how many of those have a
ready order; `stale` means Toast has not been pulled for 2 minutes, so `ready` may be behind.
`color` / `rgb` is the restaurant's colour from the settings page, so the sign can match the brand.
Counts only: no order numbers, cars or phone details. Ask every 5 to 10 seconds.

## Not yet checked against live Toast

There were no Toast API keys when this was written. `worker/toast.ts` and `worker/map.ts` follow
Toast's published API docs (login, `ordersBulk`, date format, field names) and are tested against a
local stand-in for Toast, but have not run against a real restaurant. Check on the first run:

- compare the first full sync's count with Toast's own curbside list (Toast's docs do not say
  whether pages start at 0 or 1; the worker asks for both, so either reading gives the full list);

- an order is treated as curbside when it has `curbsidePickupInfo`;
- "ready" means every item's `fulfillmentStatus` is `READY`, which Toast documents as "Preparation
  is complete. The menu item selection is fulfilled and no longer appears in the KDS." Toast also
  says items never reach `READY` at a restaurant that does not use Toast's kitchen display, so
  confirm both restaurants bump orders on a Toast KDS; otherwise the "Ready" badge never shows;
- the order number is `displayNumber`, and must match the number in Toast's text;
- the phone's last 4 come from the customer on the order's check.
