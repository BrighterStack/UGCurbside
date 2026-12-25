import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { HandoffSendWatch, ALERT_AFTER_MS, AlertTracker, REMIND_EVERY_MS, sendAlert } from "../worker/alerts";
import { handoffBody, handoffRemovalBody } from "../worker/handoffs";

test("a handoff sent to BunOS carries the order number and times, and nothing personal", () => {
  const body = handoffBody({
    id: "7", slug: "bun", name: "Bun Burger", order_number: "42", business_date: 20261222,
    arrived_at: new Date("2026-12-22T18:00:00Z"), ready_at: new Date("2026-12-22T18:06:00Z"), taken_out_at: new Date("2026-12-22T18:10:00Z"),
    wait_seconds: 600, handoff_seconds: 240,
  });
  assert.deepEqual(body, {
    source: "curbside", type: "curbside_handoff", id: "curbside-handoff-7", location_id: "bun", location_name: "Bun Burger",
    order_number: "42", business_date: 20261222, arrived_at: "2026-12-22T18:00:00.000Z", ready_at: "2026-12-22T18:06:00.000Z",
    taken_out_at: "2026-12-22T18:10:00.000Z", wait_seconds: 600, handoff_seconds: 240,
  });
});

test("an alert goes out after 2 minutes of failed pulls, reminds every 30 minutes, and says when it is fixed", () => {
  const t = new AlertTracker();
  const t0 = 1_000_000;
  assert.equal(t.observe("bun", "Bun Burger", true, "", t0), null);
  assert.equal(t.observe("bun", "Bun Burger", false, "Toast login failed: HTTP 401", t0 + 30_000), null, "one bad pass is not an alert");
  assert.equal(t.observe("bun", "Bun Burger", false, "x", t0 + 30_000 + ALERT_AFTER_MS - 1), null);
  const first = t.observe("bun", "Bun Burger", false, "Toast login failed: HTTP 401", t0 + 30_000 + ALERT_AFTER_MS);
  assert.equal(first?.type, "toast_sync_failed");
  assert.match(first!.title, /cannot pull orders from Toast for Bun Burger \(2 min\)/);
  assert.equal(first!.detail, "Toast login failed: HTTP 401");
  assert.equal(t.observe("bun", "Bun Burger", false, "x", t0 + 30_000 + ALERT_AFTER_MS + 60_000), null, "no repeat every pass");
  assert.equal(t.observe("bao", "Bao", false, "x", t0 + 30_000 + ALERT_AFTER_MS + 60_000), null, "each restaurant is timed on its own");
  assert.equal(t.observe("bun", "Bun Burger", false, "x", t0 + 30_000 + ALERT_AFTER_MS + REMIND_EVERY_MS)?.type, "toast_sync_failed");
  const fixed = t.observe("bun", "Bun Burger", true, "", t0 + 40 * 60_000);
  assert.equal(fixed?.type, "toast_sync_recovered");
  assert.equal(t.observe("bun", "Bun Burger", true, "", t0 + 41 * 60_000), null);
  // A short blip that never alerted does not announce a recovery.
  t.observe("bao", "Bao", true, "", t0 + 41 * 60_000);
  assert.equal(t.observe("bao", "Bao", true, "", t0 + 42 * 60_000), null);
});

test("alerts are posted to BunOS with the key, and a refusal is reported without the key", async () => {
  const got: { auth?: string; body?: Record<string, unknown> }[] = [];
  let status = 200;
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d)).on("end", () => {
      got.push({ auth: req.headers.authorization, body: JSON.parse(raw) });
      res.writeHead(status).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/alerts`;
  const alert = new AlertTracker();
  alert.observe("bun", "Bun Burger", false, "why", 0);
  const a = alert.observe("bun", "Bun Burger", false, "why", ALERT_AFTER_MS)!;
  try {
    assert.equal((await sendAlert({ url, key: "s3cret-key" }, a)).ok, true);
    assert.equal(got[0].auth, "Bearer s3cret-key");
    assert.deepEqual([got[0].body!.source, got[0].body!.type, got[0].body!.location_name, got[0].body!.test], ["curbside", "toast_sync_failed", "Bun Burger", false]);
    status = 500;
    const refused = await sendAlert({ url, key: "s3cret-key" }, a);
    assert.equal(refused.ok, false);
    assert.ok(refused.detail.includes("HTTP 500") && !refused.detail.includes("s3cret"));
    assert.equal((await sendAlert(null, a)).ok, false);
  } finally {
    server.close();
  }
});

test("a guest-waiting alert has a fixed id per arrival, names the restaurant and order number, and nothing personal", async () => {
  const { guestAlert } = await import("../worker/alerts");
  const a = guestAlert({ arrival_id: 12, kind: "guest_waiting_after_ready", slug: "bun", name: "Bun Burger", order_number: "107", minutes: 5 }, Date.parse("2026-12-23T18:00:00Z"));
  assert.deepEqual([a.id, a.type, a.slug, a.createdAt], ["curbside-guest_waiting_after_ready-12", "guest_waiting_after_ready", "bun", "2026-12-23T18:00:00.000Z"]);
  assert.match(a.title, /Bun Burger.*#107.*5 min/);
  const b = guestAlert({ arrival_id: 12, kind: "guest_waiting_no_tablet", slug: "bao", name: "Bao", order_number: "9", minutes: 1 });
  assert.equal(b.id, "curbside-guest_waiting_no_tablet-12");
  assert.match(b.title, /Bao.*#9.*tablet is not on/);
  const r = guestAlert({ arrival_id: 12, kind: "guest_waiting_no_tablet", slug: "bao", name: "Bao", order_number: "9", minutes: 10, repeat: 2 });
  assert.equal(r.id, "curbside-guest_waiting_no_tablet-12-r2", "each reminder is its own alert");
  assert.match(r.title, /still waiting, 10 min/);
});

test("a removed handoff is sent to BunOS under the id the handoff went out with", () => {
  assert.deepEqual(handoffRemovalBody({
    handoff_id: "7", slug: "bun", name: "Bun Burger", order_number: "42", business_date: 20261222, removed_at: new Date("2026-12-22T19:00:00Z"),
  }), {
    source: "curbside", type: "curbside_handoff_removed", id: "curbside-handoff-7", location_id: "bun", location_name: "Bun Burger",
    order_number: "42", business_date: 20261222, removed_at: "2026-12-22T19:00:00.000Z",
  });
});

test("refused handoff times alert after 10 minutes, remind every 6 hours, and say when they flow again", () => {
  const watch = new HandoffSendWatch();
  const min = 60_000;
  assert.equal(watch.observe(true, "", 0), null);
  assert.equal(watch.observe(false, "BunOS refused a handoff: HTTP 401", 1 * min), null, "not in the first 10 minutes");
  const first = watch.observe(false, "BunOS refused a handoff: HTTP 401", 12 * min);
  assert.equal(first?.type, "bunos_handoffs_refused");
  assert.match(first!.title, /11 min: the key is wrong/);
  assert.match(first!.detail, /both BunOS key boxes/);
  assert.equal(first!.slug, null);
  assert.equal(watch.observe(false, "BunOS refused a handoff: HTTP 401", 60 * min), null, "no repeat inside 6 hours");
  assert.match(watch.observe(false, "BunOS refused a handoff: HTTP 401", 12 * min + 6 * 60 * min)!.title, /6 hours/);
  assert.equal(watch.observe(true, "", 13 * 60 * min)?.type, "bunos_handoffs_recovered");
  assert.equal(watch.observe(true, "", 14 * 60 * min), null);
  const other = new HandoffSendWatch();
  other.observe(false, "BunOS could not be reached", 0);
  assert.match(other.observe(false, "BunOS could not be reached", 10 * min)!.title, /have not reached BunOS for 10 min/);
});
