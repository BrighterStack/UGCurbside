// Runs the Toast client against a local stand-in for Toast that follows Toast's documented
// request and response shapes (login, ordersBulk paging, restaurant header, date format).
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { mapOrder } from "../worker/map";
import { ToastClient, toastTime } from "../worker/toast";

let server: Server;
let host: string;
let logins = 0;
let expireNextCall = false;
let paging: "one-based" | "zero-based" | "one-based-rejects-zero" = "one-based";
const seen: Array<{ restaurant: string | undefined; auth: string | undefined; query: URLSearchParams; raw: string }> = [];

const orders = Array.from({ length: 230 }, (_, i) => ({
  guid: `g-${i}`,
  displayNumber: String(i + 1),
  businessDate: 20261221,
  promisedDate: "2026-12-21T18:30:00.000-0500",
  voided: false,
  deleted: false,
  curbsidePickupInfo: i % 2 === 0 ? { transportColor: "Blue", transportDescription: "Honda", notes: "" } : null,
  checks: [{ voided: false, deleted: false, customer: { phone: "5550001234" }, selections: [{ voided: false, fulfillmentStatus: "NEW" }] }],
}));

before(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url!, "http://x");
    if (req.method === "POST" && url.pathname === "/authentication/v1/authentication/login") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const parsed = JSON.parse(body);
        if (parsed.clientId !== "id" || parsed.clientSecret !== "secret" || parsed.userAccessType !== "TOAST_MACHINE_CLIENT") {
          res.writeHead(401).end();
          return;
        }
        logins++;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ "@class": ".SuccessfulResponse", token: { tokenType: "Bearer", expiresIn: 19168, accessToken: `token-${logins}` }, status: "SUCCESS" }));
      });
      return;
    }
    if (req.method === "GET" && url.pathname === "/orders/v2/ordersBulk") {
      if (expireNextCall) {
        expireNextCall = false;
        res.writeHead(401).end();
        return;
      }
      seen.push({ restaurant: req.headers["toast-restaurant-external-id"] as string, auth: req.headers.authorization, query: url.searchParams, raw: req.url! });
      const page = Number(url.searchParams.get("page"));
      const size = Number(url.searchParams.get("pageSize"));
      if (page === 0 && paging === "one-based-rejects-zero") {
        res.writeHead(400).end();
        return;
      }
      const index = paging === "zero-based" ? page : Math.max(0, page - 1); // a 1-based server treats 0 like 1
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(orders.slice(index * size, (index + 1) * size)));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  host = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => server.close());

test("logs in once, pages through a business date, and sends the restaurant header", async () => {
  const toast = new ToastClient(host, "id", "secret");
  const result = await toast.ordersForBusinessDate("rest-guid", 20261221);
  assert.equal(result.length, 230);
  assert.equal(new Set(result.map((o) => o.guid)).size, 230);
  assert.equal(logins, 1);
  assert.deepEqual(seen.map((s) => s.query.get("page")), ["1", "2", "3", "0"]);
  assert.ok(seen.every((s) => s.restaurant === "rest-guid" && s.auth === "Bearer token-1" && s.query.get("pageSize") === "100"));
  assert.equal(seen[0].query.get("businessDate"), "20261221");
  assert.equal(result.map(mapOrder).filter(Boolean).length, 115, "only curbside orders survive mapping");
});

test("gets every order whether Toast numbers pages from 0 or from 1", async () => {
  for (const mode of ["one-based", "zero-based", "one-based-rejects-zero"] as const) {
    paging = mode;
    const result = await new ToastClient(host, "id", "secret").ordersForBusinessDate("rest-guid", 20261221);
    assert.equal(result.length, 230, mode);
    assert.equal(new Set(result.map((o) => o.guid)).size, 230, mode);
  }
  paging = "one-based";
});

test("sends modified-time windows in Toast's date format, URL-encoded", async () => {
  seen.length = 0;
  const toast = new ToastClient(host, "id", "secret");
  await toast.ordersModifiedBetween("rest-guid", new Date("2026-12-21T21:35:47.057Z"), new Date("2026-12-21T21:40:00.000Z"));
  assert.equal(seen[0].query.get("startDate"), "2026-12-21T21:35:47.057+0000");
  assert.ok(seen[0].raw.includes("startDate=2026-12-21T21%3A35%3A47.057%2B0000"));
  assert.equal(toastTime(new Date(0)), "1970-01-01T00:00:00.000+0000");
});

test("an expired token fails that call and the next call logs in again", async () => {
  const toast = new ToastClient(host, "id", "secret");
  await toast.ordersForBusinessDate("rest-guid", 20261221);
  const before = logins;
  expireNextCall = true;
  await assert.rejects(toast.ordersForBusinessDate("rest-guid", 20261221), /HTTP 401/);
  await toast.ordersForBusinessDate("rest-guid", 20261221);
  assert.equal(logins, before + 1);
});

test("a wrong secret fails loudly", async () => {
  await assert.rejects(new ToastClient(host, "id", "nope").ordersForBusinessDate("r", 20261221), /Toast login failed/);
});
