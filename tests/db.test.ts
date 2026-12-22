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
const match = async (slug: string, order: string, last4: string, ip = "ip-a") =>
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
  await owner.query(`INSERT INTO devices (location_id, name, token_hash) VALUES (1, 'bun tablet', 'tok-bun'), (2, 'bao tablet', 'tok-bao')`);
  await writeOrders(worker, 1, today, [
    toastOrder(1), toastOrder(2), toastOrder(3),
    toastOrder(9, { curbsidePickupInfo: null }),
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
                     "SELECT toast_restaurant_guid FROM locations", "DELETE FROM locations", "SELECT nightly_cleanup()", "SELECT * FROM device_events", "SELECT * FROM pair_attempts"]) {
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

test("only curbside orders from today are stored", { skip }, async () => {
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

  // Expo bumps the order in Toast.
  await writeOrders(owner, 1, today, [toastOrder(2, { checks: [{ customer: { phone: "5550001002" }, selections: [{ fulfillmentStatus: "READY" }] }] })]);
  b = await board("tok-bun");
  assert.equal(b.arrivals[0].ready, true);

  const id = b.arrivals[0].id;
  assert.equal((await web.query("SELECT web_tablet_take_out('tok-bao', $1) AS ok", [id])).rows[0].ok, false);
  assert.equal((await web.query("SELECT web_tablet_ack('tok-bun', $1) AS ok", [id])).rows[0].ok, true);
  assert.equal((await board("tok-bun")).arrivals[0].acknowledged, true);
  assert.equal((await web.query("SELECT web_tablet_take_out('tok-bun', $1) AS ok", [id])).rows[0].ok, true);
  assert.equal((await board("tok-bun")).arrivals.length, 0);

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

test("overnight: stats are kept, orders and arrivals are deleted", { skip }, async () => {
  await owner.query("UPDATE arrivals SET checked_in_at = taken_out_at - interval '5 minutes'");
  await owner.query("UPDATE orders SET business_date = business_date - 1");
  await owner.query("SELECT nightly_cleanup()");
  assert.equal((await owner.query("SELECT count(*)::int AS n FROM orders")).rows[0].n, 0);
  assert.equal((await owner.query("SELECT count(*)::int AS n FROM arrivals")).rows[0].n, 0);
  const stats = (await owner.query("SELECT arrivals, median_wait_seconds FROM daily_stats")).rows;
  assert.deepEqual(stats, [{ arrivals: 1, median_wait_seconds: 300 }]);
});
