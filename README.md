# Curbside pickup check-in

A public page where a guest says they've arrived, a tablet page that alerts staff, and a private
worker that copies today's curbside orders from Toast. Toast keeps sending the curbside text; its
link opens this app.

## Parts

| Part | Where | Runs as |
|------|-------|---------|
| Guest page (`/bun`, `/bao`; `/` asks which restaurant) | `app/[slug]`, `components/GuestFlow.tsx` | Web service, public |
| Staff tablet page (`/tablet`) | `app/tablet`, `components/Tablet.tsx` | Web service, public |
| Status page for BunOS (`/api/status`) | `app/api/status` | Web service, public |
| Sync worker | `worker/` | Worker service, no public domain |
| Database schema and the web role's functions | `db/migrations/` | Railway Postgres, private network |
| Setup script | `scripts/admin.ts` | By hand |

## Security

- Only the worker holds Toast keys, and it has no HTTP server.
- The web service connects as the `pickup_web` role, which cannot read any table except the public
  columns of `locations`. Everything else goes through the `web_*` functions in the migrations
  (match one order, add or update an arrival, the tablet's own board).
- The worker connects as the `pickup_worker` role, which can write orders and its own sync time and
  nothing else. Only the migrate and admin scripts use the owner connection.
- Orders are addressed by a random token, never by a countable id, so even a broken-into web
  service cannot walk through today's orders.
- Guessing is limited: 5 failed order lookups per device per 10 minutes. After 10 failed tries in an
  hour an order locks for every device that guessed, while the real guest's own device still gets in;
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
- Text from guests and from Toast is cleaned before it is stored: spots are letters, digits and
  dashes; car descriptions lose control and direction characters and long digit runs.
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

Without `TURNSTILE_SECRET_KEY` the bot check is skipped in development. In production, check-in is
refused until it is set.

```bash
npm run typecheck
TEST_DATABASE_URL=postgres://postgres@localhost:5432/scratch npm test   # wipes that database's public schema
```

## Railway

One project with three services:

1. **Postgres**, with no public networking.
2. **worker**: start command `npm run worker`, no public domain.
   Variables: `WORKER_DATABASE_URL` (the `pickup_worker` role), `TOAST_CLIENT_ID`, `TOAST_CLIENT_SECRET`, `TOAST_API_HOST`.
3. **web**: build `npm run build`, start `npm run start`, public domain.
   Variables: `WEB_DATABASE_URL` (the `pickup_web` role with `WEB_DB_PASSWORD`), `SESSION_SECRET`,
   `NEXT_PUBLIC_TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY`, `STATUS_TOKEN`, `CLIENT_IP_HEADER`.

Neither service is given the owner `DATABASE_URL`, and the web service gets no Toast variable.
Migrations are run by hand with the owner connection, before deploying code that needs them:

```bash
DATABASE_URL=<owner url> WEB_DB_PASSWORD=... WORKER_DB_PASSWORD=... npm run migrate
```

## Setup script

Run with the owner `DATABASE_URL`:

```bash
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

## Status page

`GET /api/status` with `Authorization: Bearer $STATUS_TOKEN` (in production the page is closed until the token is set) returns, per restaurant,
`tabletLastSeenAt`, `toastLastSyncAt`, and the same as `tabletQuietSeconds` / `toastQuietSeconds`
(`null` if never). BunOS's 5-minute job reads this and posts to WhatsApp; that job lives in BunOS,
not here.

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
