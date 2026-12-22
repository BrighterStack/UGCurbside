import assert from "node:assert/strict";
import { before, test } from "node:test";
import { cleanCar, cleanSpot } from "../lib/text";

let server: typeof import("../lib/server");
before(async () => {
  process.env.SESSION_SECRET = "test-secret-test-secret-test-secret-1234";
  server = await import("../lib/server");
});

test("guest tokens: valid ones read back, forged or expired ones do not", () => {
  const order = "3f2b8c1e-9a4d-4e6f-8b1a-2c3d4e5f6a7b";
  const token = server.signGuest(order);
  assert.equal(server.readGuest(token), order);
  const [id, expires, signature] = token.split(".");
  assert.equal(server.readGuest(`${id.replace("3f", "4f")}.${expires}.${signature}`), null);
  assert.equal(server.readGuest(`${id}.${Number(expires) + 1}.${signature}`), null);
  assert.equal(server.readGuest(`${id}.1.${signature}`), null);
  assert.equal(server.readGuest("1.9999999999999.x"), null);
  assert.equal(server.readGuest(undefined), null);
});

test("IPv6 clients are counted by /64, IPv4 by address", () => {
  assert.equal(server.ipBucket("203.0.113.9"), "203.0.113.9");
  assert.equal(server.ipBucket("::ffff:203.0.113.9"), "203.0.113.9");
  assert.equal(server.ipBucket("2001:db8:1:2:aaaa:bbbb:cccc:dddd"), server.ipBucket("2001:0db8:0001:0002::1"));
  assert.notEqual(server.ipBucket("2001:db8:1:2::1"), server.ipBucket("2001:db8:1:3::1"));
  assert.equal(server.ipBucket("2001:db8::1"), "2001:db8:0:0::/64");
});

test("only the configured header is trusted for the client address", () => {
  const request = (headers: Record<string, string>) => new Request("http://x/", { headers });
  assert.equal(server.hashIp(request({ "x-real-ip": "203.0.113.9" })), server.hashIp(request({ "x-real-ip": "203.0.113.9", "x-forwarded-for": "1.2.3.4" })));
  assert.notEqual(server.hashIp(request({ "x-real-ip": "203.0.113.9" })), server.hashIp(request({ "x-real-ip": "203.0.113.10" })));
  assert.equal(server.hashIp(request({ "x-forwarded-for": "1.2.3.4" })), server.hashIp(request({})), "x-forwarded-for alone is ignored");
});

test("cross-site and non-JSON posts are refused", () => {
  const post = (headers: Record<string, string>) => new Request("http://pickup.test/api", { method: "POST", headers: { host: "pickup.test", ...headers } });
  assert.equal(server.sameOrigin(post({ "content-type": "application/json", origin: "http://pickup.test" })), true);
  assert.equal(server.sameOrigin(post({ "content-type": "application/json", origin: "https://evil.example" })), false);
  assert.equal(server.sameOrigin(post({ "content-type": "application/x-www-form-urlencoded", origin: "http://pickup.test" })), false);
  assert.equal(server.sameOrigin(post({ origin: "http://pickup.test" })), false);
});

test("spot and car text are cleaned", () => {
  assert.equal(cleanSpot(" 12<b> "), "12b");
  assert.equal(cleanSpot("A-4"), "A-4");
  assert.equal(cleanCar("  Blue\u202E   Honda\u0000 "), "Blue Honda");
  assert.equal(cleanCar("x".repeat(200)).length, 80);
});
