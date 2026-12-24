// Runs the real migration against a scratch Postgres and exercises it the way the web app
// and worker do. Needs TEST_DATABASE_URL (a superuser on a throwaway database); skipped without it.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { Pool } from "pg";
import { writeOrders } from "../worker/sync";
import type { ToastOrder } from "../worker/map";

const url = process.env.TEST_DATABASE_URL;
const skip = url ? false : "TEST_DATABASE_URL is not set";

let owner: Pool;
let web: Pool;
let worker: Pool;
let today: number;

const toastOrder = (n: number, extra: Partial<ToastOrder> = {}): ToastOrder => ({
  guid: `guid-${n}`,
  displayNumber: String(n),
  businessDate: today,
  curbsidePickupInfo: { transportColor: "Red", transportDescription: "Jeep" },
  checks: [{ customer: { phone: `555000${1000 + n}` }, selections: [{ fulfillmentStatus: "SENT" }] }],
  ...extra,
});
const match = async (slug: string | null, order: string, last4: string | null, ip = "ip-a") =>
  (await web.query("SELECT * FROM web_match_order($1, $2, $3, $4)", [slug, order, last4, ip])).rows[0];
const board = async (token: string) => (await web.query("SELECT web_tablet_board($1) AS b", [token])).rows[0].b;

before(async () => {
  if (skip) return;
  owner = new Pool({ connectionString: url });
  await owner.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  for (const file of readdirSync("db/migrations").sort()) await owner.query(readFileSync(`db/migrations/${file}`, "utf8"));
  web = new Pool({ connectionString: url, options: "-c role=pickup_web" });
  worker = new Pool({ connectionString: url, options: "-c role=pickup_worker" });
  today = (await owner.query("SELECT current_business_date(1::smallint) AS d")).rows[0].d;
  await owner.query("UPDATE locations SET phone = '(555) 000-0000'");
  // The older tests below were written for the phone check, so they run with it on.
  await owner.query("UPDATE settings SET value = 'true' WHERE name = 'require_phone_last4'");
  await owner.query(`INSERT INTO devices (location_id, name, token_hash) VALUES (1, 'bun tablet', 'tok-bun'), (2, 'bao tablet', 'tok-bao')`);
  await writeOrders(worker, 1, today, [
    toastOrder(1), toastOrder(2), toastOrder(3),
    toastOrder(9, { deliveryInfo: { address1: "1 Main St", deliveryState: "PENDING" } }),
    toastOrder(10, { businessDate: today - 1 }),
  ]);
});

after(async () => {
  await web?.end();
  await worker?.end();
  await owner?.end();
});

test("the web role cannot read tables or list orders", { skip }, async () => {
  for (const sql of ["SELECT * FROM orders", "SELECT * FROM arrivals", "SELECT * FROM devices", "SELECT * FROM attempts",
                     "SELECT toast_restaurant_guid FROM locations", "DELETE FROM locations", "SELECT nightly_cleanup()", "SELECT * FROM device_events", "SELECT * FROM pair_attempts",
                     "SELECT * FROM settings", "SELECT * FROM admins", "SELECT * FROM admin_events", "SELECT * FROM location_logos",
                     "SELECT * FROM worker_settings()", "SELECT * FROM worker_health"]) {
    await assert.rejects(web.query(sql), /permission denied/, sql);
  }
  assert.equal((await web.query("SELECT slug FROM locations ORDER BY id")).rows.length, 2);
});

test("the worker role can sync orders and nothing more", { skip }, async () => {
  for (const sql of ["SELECT * FROM arrivals", "SELECT * FROM devices", "SELECT * FROM attempts", "DELETE FROM orders",
                     "UPDATE locations SET phone = 'x'", "CREATE TABLE t (a int)", "SELECT web_status()"]) {
    await assert.rejects(worker.query(sql), /permission denied/, sql);
  }
  await worker.query("SELECT nightly_cleanup()");
});

test("only today's orders are stored, and never delivery or dine-in", { skip }, async () => {
  const { rows } = await owner.query("SELECT order_number FROM orders ORDER BY id");
  assert.deepEqual(rows.map((r) => r.order_number), ["1", "2", "3"]);
});

test("matching needs the order number and the phone's last 4, at the right restaurant", { skip }, async () => {
  assert.equal((await match("bun", "1", "1001")).result, "ok");
  assert.equal((await match("bun", "1", "9999")).result, "not_found");
  assert.equal((await match("bao", "1", "1001")).result, "not_found");
  assert.equal((await match("nope", "1", "1001")).result, "not_found");
});

test("a device is slowed down after 5 failed tries", { skip }, async () => {
  for (let i = 0; i < 5; i++) assert.equal((await match("bun", "77", "0000", "ip-b")).result, "not_found");
  assert.equal((await match("bun", "1", "1001", "ip-b")).result, "rate_limited");
});

test("after 10 failed tries an order locks for the guessers, but not for the real guest", { skip }, async () => {
  for (let i = 0; i < 10; i++) await match("bun", "3", "0000", `ip-lock-${i}`);
  assert.equal((await match("bun", "3", "1003", "ip-lock-0")).result, "not_found", "a device that already guessed is locked out, even with the right digits");
  assert.equal((await match("bun", "3", "1003", "ip-guest")).result, "ok", "a device that never guessed still gets in");
});

test("after 100 failed tries nobody gets in, and the web role cannot walk order ids", { skip }, async () => {
  await owner.query(`INSERT INTO attempts (ip_hash, location_id, order_number, success) SELECT 'ip-flood-' || g, 1, '1', false FROM generate_series(1, 100) g`);
  assert.equal((await match("bun", "1", "1001", "ip-fresh")).result, "not_found");
  await owner.query("DELETE FROM attempts WHERE ip_hash LIKE 'ip-flood-%'");
  await assert.rejects(web.query("SELECT * FROM web_order_status(1)"), /does not exist/);
  assert.equal((await web.query("SELECT * FROM web_order_status(gen_random_uuid())")).rows.length, 0);
});

test("one bad order does not stop the rest of a sync", { skip }, async () => {
  const written = await writeOrders(worker, 1, today, [
    toastOrder(20, { promisedDate: "2026-12-21T18:30:00.000-0500" }),
    { guid: 5 } as unknown as ToastOrder,
    toastOrder(21, { displayNumber: "x".repeat(40) }),
    toastOrder(22),
  ]);
  assert.equal(written, 2);
  await owner.query("DELETE FROM orders WHERE order_number IN ('20', '22')");
});

test("check-in, tablet and take-out", { skip }, async () => {
  const { order_token } = await match("bun", "2", "1002", "ip-d");
  assert.match(order_token, /^[0-9a-f-]{36}$/);
  assert.equal((await web.query("SELECT web_check_in($1, '4', 'Red Jeep') AS ok", [order_token])).rows[0].ok, true);
  assert.equal((await web.query("SELECT web_check_in($1, '7', 'Red Jeep') AS ok", [order_token])).rows[0].ok, true);

  let b = await board("tok-bun");
  assert.equal(b.arrivals.length, 1, "checking in again updates the same arrival");
  assert.equal(b.arrivals[0].spot, "7");
  assert.equal(b.arrivals[0].ready, false);
  assert.equal(b.arrivals[0].acknowledged, false);
  assert.equal((await board("tok-bao")).arrivals.length, 0, "a tablet sees only its own restaurant");
  assert.equal(await board("wrong"), null);

  // Not before it is ready.
  assert.equal((await web.query("SELECT web_tablet_take_out('tok-bun', $1) AS ok", [b.arrivals[0].id])).rows[0].ok, false, "not ready yet");
  assert.equal((await board("tok-bun")).arrivals.length, 1);

  // Expo bumps the order in Toast.
  await writeOrders(owner, 1, today, [toastOrder(2, { checks: [{ customer: { phone: "5550001002" }, selections: [{ fulfillmentStatus: "READY" }] }] })]);
  b = await board("tok-bun");
  assert.equal(b.arrivals[0].ready, true);

  const id = b.arrivals[0].id;
  assert.equal((await web.query("SELECT web_tablet_take_out('tok-bao', $1) AS ok", [id])).rows[0].ok, false);
  assert.equal((await web.query("SELECT web_tablet_ack('tok-bun', $1) AS ok", [id])).rows[0].ok, true);
  assert.equal((await board("tok-bun")).arrivals[0].acknowledged, true);
  // The guest was here before the order was ready, so the handoff clock starts at "ready".
  await owner.query("UPDATE arrivals SET checked_in_at = now() - interval '10 minutes' WHERE id = $1", [id]);
  await owner.query("UPDATE orders SET ready_at = now() - interval '4 minutes' WHERE order_number = '2' AND location_id = 1");

  // Alerts about a waiting guest: ready for over 4 minutes; and, once the tablet has gone quiet, no tablet on.
  const due = async () => (await worker.query("SELECT * FROM worker_guest_alerts()")).rows;
  let alerts = await due();
  assert.deepEqual(alerts.map((r: { kind: string }) => r.kind), ["guest_waiting_after_ready"], "the tablet was just seen");
  assert.deepEqual([alerts[0].slug, alerts[0].order_number, alerts[0].minutes], ["bun", "2", 4]);
  assert.deepEqual(Object.keys(alerts[0]).sort(), ["arrival_id", "kind", "minutes", "name", "order_number", "repeat", "slug"]);
  assert.equal(alerts[0].repeat, 0);
  await owner.query("UPDATE devices SET last_seen_at = now() - interval '30 seconds'");
  assert.deepEqual((await due()).map((r: { kind: string }) => r.kind).sort(), ["guest_waiting_after_ready", "guest_waiting_no_tablet"]);
  for (const r of await due()) await worker.query("SELECT worker_guest_alert_sent($1, $2)", [r.arrival_id, r.kind]);
  assert.equal((await due()).length, 0, "nothing more for 5 minutes");
  // A reminder every 5 minutes while the guest still waits, each numbered; none once the cap is reached.
  await owner.query("UPDATE arrivals SET alerted_no_tablet_at = now() - interval '6 minutes', alerted_after_ready_at = now() - interval '6 minutes'");
  alerts = await due();
  assert.deepEqual(alerts.map((r: { kind: string; repeat: number }) => [r.kind, r.repeat]).sort(), [["guest_waiting_after_ready", 1], ["guest_waiting_no_tablet", 1]]);
  await owner.query("UPDATE arrivals SET alerts_no_tablet = 4, alerts_after_ready = 4");
  assert.equal((await due()).length, 2, "the fifth is still sent");
  await owner.query("UPDATE arrivals SET alerts_no_tablet = 5, alerts_after_ready = 5");
  assert.equal((await due()).length, 0, "no more than 5 alerts each");
  await assert.rejects(web.query("SELECT * FROM worker_guest_alerts()"), /permission denied/);
  assert.equal((await web.query("SELECT web_tablet_take_out('tok-bun', $1) AS ok", [id])).rows[0].ok, true);
  assert.equal((await board("tok-bun")).arrivals.length, 0);
  assert.equal((await web.query("SELECT web_tablet_take_out('tok-bun', $1) AS ok", [id])).rows[0].ok, true, "a second tap is harmless");

  // Undo: back on the board, ready again, and no handoff kept. Another restaurant's tablet cannot.
  assert.equal((await board("tok-bun")).recent.length, 1, "just taken out is listed for undo");
  assert.equal((await web.query("SELECT web_tablet_undo_take_out('tok-bao', $1) AS ok", [id])).rows[0].ok, false);
  assert.equal((await web.query("SELECT web_tablet_undo_take_out('tok-bun', $1) AS ok", [id])).rows[0].ok, true);
  b = await board("tok-bun");
  assert.deepEqual([b.arrivals.length, b.arrivals[0].ready, b.recent.length], [1, true, 0]);
  assert.equal((await owner.query("SELECT count(*)::int AS n FROM handoffs")).rows[0].n, 0, "an undone tap leaves no handoff");
  assert.equal((await web.query("SELECT web_tablet_take_out('tok-bun', $1) AS ok", [id])).rows[0].ok, true);

  // Held back while it can still be undone.
  assert.equal((await worker.query("SELECT * FROM worker_handoffs_pending()")).rows.length, 0, "not sent inside the undo window");
  await owner.query("UPDATE arrivals SET taken_out_at = taken_out_at - interval '7 minutes' WHERE id = $1", [id]);
  await owner.query("UPDATE handoffs SET taken_out_at = taken_out_at - interval '7 minutes'");
  assert.equal((await web.query("SELECT web_tablet_undo_take_out('tok-bun', $1) AS ok", [id])).rows[0].ok, false, "too late to undo");
  const pending = (await worker.query("SELECT * FROM worker_handoffs_pending()")).rows;
  assert.equal(pending.length, 1, "one handoff, even after a second tap");
  const h = pending[0];
  assert.deepEqual([h.slug, h.order_number], ["bun", "2"]);
  assert.ok(Math.abs(h.wait_seconds - 600) <= 2, `wait ${h.wait_seconds}`);
  assert.ok(Math.abs(h.handoff_seconds - 240) <= 2, `handoff ${h.handoff_seconds}`);
  assert.deepEqual(Object.keys(h).sort(), ["arrived_at", "business_date", "handoff_seconds", "id", "name", "order_number", "ready_at", "slug", "taken_out_at", "wait_seconds"]);
  await assert.rejects(web.query("SELECT * FROM worker_handoffs_pending()"), /permission denied/);
  await assert.rejects(worker.query("SELECT * FROM handoffs"), /permission denied/);
  await worker.query("SELECT worker_handoff_sent($1)", [h.id]);
  assert.equal((await worker.query("SELECT * FROM worker_handoffs_pending()")).rows.length, 0, "sent once");

  const status = (await web.query("SELECT * FROM web_order_status($1)", [order_token])).rows[0];
  assert.equal(status.status, "picked_up");
  assert.ok(status.taken_out_at);

  // The next Toast sync must not undo "picked up", and the order can no longer be matched.
  await writeOrders(owner, 1, today, [toastOrder(2)]);
  assert.equal((await owner.query("SELECT status FROM orders WHERE public_token = $1", [order_token])).rows[0].status, "picked_up");
  assert.equal((await match("bun", "2", "1002", "ip-e")).result, "not_found");
});

test("a pairing code works once and a revoked tablet is cut off", { skip }, async () => {
  await owner.query(`INSERT INTO devices (location_id, name, pairing_code_hash, pairing_expires_at) VALUES (2, 'new', 'code', now() + interval '15 minutes')`);
  const pair = async (code: string, token: string, ip: string) =>
    (await web.query("SELECT * FROM web_pair_device($1, $2, $3)", [code, token, ip])).rows[0];
  assert.deepEqual(await pair("code", "tok-new", "ip-p"), { result: "ok", slug: "bao" });
  assert.equal((await pair("code", "tok-other", "ip-p")).result, "invalid");
  assert.deepEqual((await owner.query("SELECT event FROM device_events")).rows, [{ event: "paired" }]);

  // Guessing codes is cut off, even with a code that would have worked.
  await owner.query(`INSERT INTO devices (location_id, name, pairing_code_hash, pairing_expires_at) VALUES (2, 'spare', 'code2', now() + interval '15 minutes')`);
  for (let i = 0; i < 5; i++) await pair(`guess-${i}`, "tok-x", "ip-guess");
  assert.equal((await pair("code2", "tok-x", "ip-guess")).result, "rate_limited");

  // ...but heavy guessing from elsewhere cannot switch pairing off for the real tablet.
  await owner.query("INSERT INTO pair_attempts (ip_hash, success) SELECT 'ip-flood-' || g, false FROM generate_series(1, 500) g");
  assert.equal((await pair("code2", "tok-spare", "ip-manager")).result, "ok");
  assert.equal((await board("tok-new")).location.slug, "bao");
  await owner.query("UPDATE devices SET revoked_at = now() WHERE token_hash = 'tok-new'");
  assert.equal(await board("tok-new"), null);
});

test("the status page shows last seen and last sync, and nothing about orders", { skip }, async () => {
  const status = (await web.query("SELECT web_status() AS s")).rows[0].s;
  assert.deepEqual(Object.keys(status[0]).sort(), ["name", "slug", "tabletLastSeenAt", "toastLastSyncAt"]);
  assert.ok(status[0].tabletLastSeenAt && status[0].toastLastSyncAt);
  assert.equal(status[1].toastLastSyncAt, null);
});

test("with the phone check off, the order number alone matches, on one link for every restaurant", { skip }, async () => {
  await owner.query("UPDATE settings SET value = 'false' WHERE name = 'require_phone_last4'");
  assert.deepEqual((await web.query("SELECT web_public_config() AS c")).rows[0].c, { requireLast4: false, turnstileSiteKey: null });
  await writeOrders(worker, 1, today, [toastOrder(40), toastOrder(41), toastOrder(42, { voided: true })]);
  await writeOrders(worker, 2, today, [toastOrder(41, { guid: "bao-41" }), toastOrder(43, { guid: "bao-43" })]);

  const found = await match(null, "40", null, "ip-one");
  assert.equal(found.result, "ok");
  assert.equal((await web.query("SELECT slug FROM web_order_status($1)", [found.order_token])).rows[0].slug, "bun");
  assert.equal((await web.query("SELECT slug FROM web_order_status($1)", [(await match(null, "43", null, "ip-one")).order_token])).rows[0].slug, "bao");

  assert.equal((await match(null, "41", null, "ip-one")).result, "choose", "the same number waiting at two restaurants");
  assert.equal((await match("bao", "41", null, "ip-one")).result, "ok");
  assert.equal((await match(null, "42", null, "ip-one")).result, "not_found", "a cancelled order cannot be found");
  assert.equal((await match(null, "2", null, "ip-two")).result, "not_found", "an order already picked up cannot be found");

  // Picked up in the restaurant's own records only (taken out), whatever Toast says.
  await web.query("SELECT web_check_in($1, '3', 'Blue Kia')", [found.order_token]);
  const id = (await board("tok-bun")).arrivals.find((a: { orderNumber: string }) => a.orderNumber === "40").id;
  // Not ready, but orders have stopped updating from Toast: "ready" can't be trusted, so staff are not locked out.
  assert.equal((await web.query("SELECT web_tablet_take_out('tok-bun', $1) AS ok", [id])).rows[0].ok, false, "not ready");
  const synced = (await owner.query("SELECT last_sync_at FROM worker_status WHERE location_id = 1")).rows[0].last_sync_at;
  await owner.query("UPDATE worker_status SET last_sync_at = now() - interval '5 minutes' WHERE location_id = 1");
  assert.equal((await web.query("SELECT web_tablet_take_out('tok-bun', $1) AS ok", [id])).rows[0].ok, true, "allowed while Toast is not updating");
  await owner.query("UPDATE worker_status SET last_sync_at = $1 WHERE location_id = 1", [synced]);
  assert.equal((await match(null, "40", null, "ip-two")).result, "not_found");
});

test("an unpaid order cannot be checked in until Toast shows it paid", { skip }, async () => {
  const unpaid = { checks: [{ paymentStatus: "OPEN", totalAmount: 20, selections: [{ fulfillmentStatus: "SENT" }] }] };
  await writeOrders(worker, 1, today, [toastOrder(60, unpaid)]);
  await owner.query("UPDATE worker_status SET last_sync_at = now() WHERE location_id = 1");
  const { order_token } = await match(null, "60", null, "ip-pay");
  const status = async () => (await web.query("SELECT * FROM web_order_status($1)", [order_token])).rows[0];
  const checkIn = async () => (await web.query("SELECT web_check_in($1, '', 'Red Jeep') AS ok", [order_token])).rows[0].ok;
  assert.equal((await status()).paid, false);
  assert.equal(await checkIn(), false, "not paid: no check-in");
  assert.equal((await owner.query("SELECT count(*)::int n FROM arrivals a JOIN orders o ON o.id = a.order_id WHERE o.order_number = '60'")).rows[0].n, 0);

  // No exception when Toast has not synced for a while.
  await owner.query("UPDATE worker_status SET last_sync_at = now() - interval '5 minutes' WHERE location_id = 1");
  assert.equal(await checkIn(), false);
  await owner.query("UPDATE worker_status SET last_sync_at = now() WHERE location_id = 1");

  // Paid in Toast: the next sync opens check-in.
  await writeOrders(worker, 1, today, [toastOrder(60, { checks: [{ paymentStatus: "PAID", totalAmount: 20, selections: [{ fulfillmentStatus: "SENT" }] }] })]);
  await owner.query("UPDATE worker_status SET last_sync_at = now() WHERE location_id = 1");
  assert.equal((await status()).paid, true);
  assert.equal(await checkIn(), true);
  await owner.query("DELETE FROM arrivals WHERE order_id IN (SELECT id FROM orders WHERE order_number IN ('60'))");
});

test("the admin orders page lists today's orders and arrivals, and nothing personal", { skip }, async () => {
  const page = (await web.query("SELECT web_admin_orders() AS o")).rows[0].o;
  const bun = page.locations.find((l: { slug: string }) => l.slug === "bun");
  const taken = bun.orders.find((o: { number: string }) => o.number === "40");
  assert.equal(taken.status, "picked_up");
  assert.equal(taken.spot, "3");
  assert.ok(taken.checkedInAt && taken.takenOutAt);
  assert.equal(bun.orders.find((o: { number: string }) => o.number === "42").status, "voided");
  assert.equal(page.locations.find((l: { slug: string }) => l.slug === "bao").orders.length, 2);
  assert.deepEqual(Object.keys(taken).sort(), ["arrivalId", "car", "checkedInAt", "expectedAt", "number", "readyAt", "seenAt", "spot", "status", "takenOutAt", "updatedAt"]);
  assert.ok(!JSON.stringify(page).includes("5550"), "no phone digits");
});

test("the LED panel gets counts only, and its token is kept as a hash", { skip }, async () => {
  const panel = (await web.query("SELECT web_panel() AS p")).rows[0].p;
  assert.deepEqual(panel.map((l: { slug: string }) => l.slug), ["bun", "bao"]);
  for (const l of panel) {
    assert.deepEqual(Object.keys(l).sort(), ["longestReadyWaitSeconds", "longestWaitSeconds", "name", "ready", "slug", "stale", "waiting"]);
    assert.ok(l.ready <= l.waiting);
  }
  // Counted straight from the tables: waiting guests whose order is neither cancelled nor handed over.
  const { rows } = await owner.query(`SELECT l.slug, count(a.id)::int AS n, count(a.id) FILTER (WHERE o.status = 'ready')::int AS r
    FROM locations l LEFT JOIN orders o ON o.location_id = l.id AND o.status IN ('preparing', 'ready')
    LEFT JOIN arrivals a ON a.order_id = o.id AND a.taken_out_at IS NULL GROUP BY l.slug`);
  for (const row of rows) {
    const l = panel.find((p: { slug: string }) => p.slug === row.slug);
    assert.deepEqual([l.waiting, l.ready], [row.n, row.r], row.slug);
  }
  await assert.rejects(worker.query("SELECT web_panel()"), /permission denied/);
  assert.equal((await web.query("SELECT web_admin_set_setting('panel_token_hash', 'abc123', 'a@test') AS ok")).rows[0].ok, true);
  assert.equal((await web.query("SELECT web_secret('panel_token_hash') AS v")).rows[0].v, "abc123");
  assert.equal((await web.query("SELECT web_admin_overview() AS o")).rows[0].o.settings.panel_token_hash.value, null, "the settings page never gets it back");
  await web.query("SELECT web_admin_set_setting('panel_token_hash', NULL, 'a@test')");
});

test("nobody can walk through the day's order numbers", { skip }, async () => {
  await owner.query("INSERT INTO attempts (ip_hash, order_number, success) SELECT 'ip-walker', g::text, true FROM generate_series(1, 30) g");
  assert.equal((await match(null, "43", null, "ip-walker")).result, "rate_limited");
});

test("settings: the web role can save the Toast keys but never read them; only the worker can", { skip }, async () => {
  const set = async (name: string, value: string | null) => (await web.query("SELECT web_admin_set_setting($1, $2, 'boss@example.test') AS ok", [name, value])).rows[0].ok;
  assert.equal(await set("toast_client_secret", "v1.sealed-secret"), true);
  assert.equal(await set("turnstile_secret_key", "v1.sealed-turnstile"), true);
  assert.equal(await set("turnstile_site_key", "site-key"), true);
  assert.equal(await set("anything_else", "x"), false);

  assert.equal((await web.query("SELECT web_secret('toast_client_secret') AS v")).rows[0].v, null);
  assert.equal((await web.query("SELECT web_secret('turnstile_secret_key') AS v")).rows[0].v, "v1.sealed-turnstile");
  const overview = (await web.query("SELECT web_admin_overview() AS o")).rows[0].o;
  assert.ok(!JSON.stringify(overview).includes("sealed"), "no secret value is ever sent to the settings page");
  assert.equal(overview.settings.toast_client_secret.value, null);
  assert.equal(overview.settings.turnstile_site_key.value, "site-key");
  assert.equal(overview.settings.toast_client_secret.updatedBy, "boss@example.test");
  assert.ok(overview.events.every((e: { what: string }) => !e.what.includes("sealed")));

  assert.deepEqual((await worker.query("SELECT * FROM worker_settings()")).rows, [{ name: "toast_client_secret", value: "v1.sealed-secret" }]);
  for (const sql of ["SELECT web_admin_overview()", "SELECT web_secret('turnstile_secret_key')", "SELECT * FROM settings"]) {
    await assert.rejects(worker.query(sql), /permission denied/, sql);
  }
  assert.equal(await set("toast_client_secret", null), true);
  assert.equal((await worker.query("SELECT * FROM worker_settings()")).rows.length, 0);

  // The alerts key is the same: saved by the web role, read only by the worker.
  assert.equal(await set("bunos_alert_key", "v1.sealed-alert-key"), true);
  assert.equal(await set("bunos_alert_url", "https://bunos.example.test/alerts"), true);
  assert.equal((await web.query("SELECT web_secret('bunos_alert_key') AS v")).rows[0].v, null);
  assert.equal((await web.query("SELECT web_admin_plain_setting('bunos_alert_key') AS v")).rows[0].v, null);
  assert.equal((await web.query("SELECT web_admin_plain_setting('bunos_alert_url') AS v")).rows[0].v, "https://bunos.example.test/alerts");
  assert.equal((await worker.query("SELECT * FROM worker_settings()")).rows.length, 2);

  assert.equal((await worker.query("SELECT worker_take_alert_test() AS t")).rows[0].t, false);
  assert.equal(await set("alert_test_requested", "yes"), true);
  assert.equal((await worker.query("SELECT worker_take_alert_test() AS t")).rows[0].t, true);
  assert.equal((await worker.query("SELECT worker_take_alert_test() AS t")).rows[0].t, false, "a test is sent once");

  await worker.query("SELECT worker_report('toast:bun', false, 'Toast login failed: HTTP 401')");
  const first = (await web.query("SELECT web_admin_health() AS h")).rows[0].h["toast:bun"];
  await worker.query("SELECT worker_report('toast:bun', false, 'Toast login failed: HTTP 401')");
  await worker.query("SELECT worker_report('toast:bun', true, 'Orders pulled')");
  const later = (await web.query("SELECT web_admin_health() AS h")).rows[0].h["toast:bun"];
  assert.deepEqual([first.ok, later.ok, later.detail], [false, true, "Orders pulled"]);
  await assert.rejects(web.query("SELECT worker_report('x', true, '')"), /permission denied/);
  await assert.rejects(worker.query("SELECT web_admin_orders()"), /permission denied/);
});

test("admins, restaurants, logos and tablets from the settings page", { skip }, async () => {
  const one = async (sql: string, params: unknown[] = []) => (await web.query(`SELECT ${sql} AS r`, params)).rows[0].r;
  assert.equal(await one("web_is_admin('boss@example.test')"), false);
  await owner.query("INSERT INTO admins (email) VALUES ('boss@example.test')");
  assert.equal(await one("web_is_admin('Boss@Example.test')"), true);
  assert.equal(await one("web_admin_set_admin('boss@example.test', false, 'boss@example.test')"), false, "the last admin stays");
  assert.equal(await one("web_admin_set_admin('two@example.test', true, 'boss@example.test')"), true);
  assert.equal(await one("web_admin_set_admin('boss@example.test', false, 'boss@example.test')"), false, "nobody removes themselves");
  assert.equal(await one("web_admin_set_admin('two@example.test', false, 'boss@example.test')"), true);

  for (let i = 0; i < 10; i++) await one("web_admin_login_record('ip-x', 'acct', false, 'x@example.test')");
  assert.equal(await one("web_admin_login_allowed('ip-x', 'other')"), false);
  assert.equal(await one("web_admin_login_allowed('ip-y', 'acct')"), false);
  assert.equal(await one("web_admin_login_allowed('ip-y', 'other')"), true);

  const guid = "1a2b3c4d-0000-0000-0000-123456789abc";
  assert.equal(await one("web_admin_set_location('bao', 'Bao', '(555) 111-2222', $1, 'Mars/Olympus', 4, '#008060', 'boss@example.test')", [guid]), false);
  assert.equal(await one("web_admin_set_location('bao', 'Bao', '(555) 111-2222', $1, 'America/Chicago', 3, '#008060', 'boss@example.test')", [guid]), true);
  assert.deepEqual((await web.query("SELECT accent, has_logo FROM locations WHERE slug = 'bao'")).rows[0], { accent: "#008060", has_logo: false });

  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  assert.equal(await one("web_admin_set_logo('bao', 'image/png', $1, 'boss@example.test')", [png]), true);
  assert.deepEqual((await web.query("SELECT * FROM web_logo('bao')")).rows[0], { mime: "image/png", bytes: png });
  await assert.rejects(web.query("SELECT web_admin_set_logo('bao', 'image/svg+xml', $1, 'x')", [png]), /check constraint/);
  assert.equal(await one("web_admin_set_logo('bao', NULL, NULL, 'boss@example.test')"), true);
  assert.equal((await web.query("SELECT * FROM web_logo('bao')")).rows.length, 0);

  const tablet = await one("web_admin_pair_tablet('bao', 'Back door', 'hash-of-code', 'boss@example.test')");
  assert.equal((await web.query("SELECT * FROM web_pair_device('hash-of-code', 'tok-paired', 'ip-p')")).rows[0].result, "ok");
  assert.ok(await board("tok-paired"));
  assert.equal(await one("web_admin_revoke_tablet($1, 'boss@example.test')", [tablet]), true);
  assert.equal(await board("tok-paired"), null);
});

test("an admin can remove a check-in: gone from the page, the tablet and the handoff times", { skip }, async () => {
  const order = (await owner.query(
    `INSERT INTO orders (location_id, toast_order_guid, order_number, business_date, status)
     VALUES (2, 'remove-me', '77', current_business_date(2::smallint), 'preparing') RETURNING id`)).rows[0].id;
  const arrival = (await owner.query("INSERT INTO arrivals (order_id, location_id, spot, car) VALUES ($1, 2, '', 'Blue Honda') RETURNING id", [order])).rows[0].id;
  await owner.query(
    `INSERT INTO handoffs (arrival_id, location_id, order_number, business_date, arrived_at, taken_out_at, wait_seconds)
     VALUES ($1, 2, '77', current_business_date(2::smallint), now(), now(), 0)`, [arrival]);
  const listed = async () => (await web.query("SELECT web_admin_orders() AS o")).rows[0].o.locations
    .find((l: { slug: string }) => l.slug === "bao").orders.find((o: { number: string }) => o.number === "77");
  assert.equal((await listed()).arrivalId, Number(arrival));

  assert.equal((await web.query("SELECT web_admin_remove_arrival($1, 'boss@example.com') AS r", [arrival])).rows[0].r, true);
  assert.equal((await listed()).checkedInAt, null, "the order stays, the check-in is gone");
  assert.equal((await owner.query("SELECT count(*)::int AS n FROM handoffs WHERE arrival_id = $1", [arrival])).rows[0].n, 0);
  assert.match((await owner.query("SELECT what FROM admin_events ORDER BY id DESC LIMIT 1")).rows[0].what, /removed the check-in for order #77 at bao/);
  assert.equal((await web.query("SELECT web_admin_remove_arrival($1, 'boss@example.com') AS r", [arrival])).rows[0].r, false, "already gone");
  await assert.rejects(worker.query("SELECT web_admin_remove_arrival(1, 'x')"), /permission denied/);

  // One whose handoff BunOS already has: the take-back is queued for the worker, until BunOS accepts it.
  const again = (await owner.query("INSERT INTO arrivals (order_id, location_id, spot, car) VALUES ($1, 2, '', 'Blue Honda') RETURNING id", [order])).rows[0].id;
  const sent = (await owner.query(
    `INSERT INTO handoffs (arrival_id, location_id, order_number, business_date, arrived_at, taken_out_at, wait_seconds, sent_at)
     VALUES ($1, 2, '77', current_business_date(2::smallint), now(), now(), 0, now()) RETURNING id`, [again])).rows[0].id;
  await web.query("SELECT web_admin_remove_arrival($1, 'boss@example.com')", [again]);
  const pending = (await worker.query("SELECT * FROM worker_handoff_removals_pending()")).rows;
  assert.deepEqual(pending.map((r) => [r.handoff_id, r.slug, r.order_number]), [[sent, "bao", "77"]]);
  await worker.query("SELECT worker_handoff_removal_sent($1)", [sent]);
  assert.equal((await worker.query("SELECT * FROM worker_handoff_removals_pending()")).rows.length, 0);
  await assert.rejects(web.query("SELECT * FROM worker_handoff_removals_pending()"), /permission denied/);
  await assert.rejects(worker.query("SELECT * FROM handoff_removals"), /permission denied/);
  await owner.query("DELETE FROM orders WHERE id = $1", [order]);
});

test("overnight: stats are kept, orders and arrivals are deleted", { skip }, async () => {
  await owner.query("UPDATE arrivals SET checked_in_at = taken_out_at - interval '5 minutes'");
  await owner.query("UPDATE orders SET business_date = business_date - 1");
  await owner.query("SELECT nightly_cleanup()");
  assert.equal((await owner.query("SELECT count(*)::int AS n FROM orders")).rows[0].n, 0);
  assert.equal((await owner.query("SELECT count(*)::int AS n FROM arrivals")).rows[0].n, 0);
  const stats = (await owner.query("SELECT arrivals, median_wait_seconds FROM daily_stats")).rows;
  assert.deepEqual(stats, [{ arrivals: 2, median_wait_seconds: 300 }]);
});
