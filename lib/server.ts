// Server-only helpers for the web app. The web app's only way to the data is the
// restricted pickup_web role in WEB_DATABASE_URL; it has no Toast keys.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { cookies } from "next/headers";
import { Pool } from "pg";

const globalForDb = globalThis as unknown as { pickupPool?: Pool };

export function db(): Pool {
  if (!globalForDb.pickupPool) {
    const url = process.env.WEB_DATABASE_URL;
    if (!url) throw new Error("WEB_DATABASE_URL is not set");
    globalForDb.pickupPool = new Pool({ connectionString: url, max: 5, connectionTimeoutMillis: 5000 });
  }
  return globalForDb.pickupPool;
}

function secret(): string {
  const value = process.env.SESSION_SECRET;
  if (!value || value.length < 32) throw new Error("SESSION_SECRET must be set to at least 32 characters");
  return value;
}

export const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
export const randomToken = () => randomBytes(32).toString("base64url");
const hmac = (value: string) => createHmac("sha256", secret()).update(value).digest("base64url");

/** IPv6 clients are counted by their /64, since one device can use any address inside it. */
export function ipBucket(ip: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return mapped[1];
  if (!ip.includes(":")) return ip;
  const [head, tail] = ip.split("::");
  const front = head ? head.split(":") : [];
  const back = tail ? tail.split(":") : [];
  const groups = ip.includes("::") ? [...front, ...Array(Math.max(0, 8 - front.length - back.length)).fill("0"), ...back] : front;
  return groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "").toLowerCase()).join(":") + "::/64";
}

/**
 * Hash of the client's address, for rate limits. Reads exactly one header, the one the hosting
 * platform sets itself (CLIENT_IP_HEADER, default x-real-ip). Returns null if it is missing in
 * production: callers must then refuse, so that every guest never shares one bucket.
 */
export function hashIp(request: Request): string | null {
  const header = process.env.CLIENT_IP_HEADER ?? "x-real-ip";
  let ip = request.headers.get(header)?.split(",").pop()?.trim();
  if (!ip) {
    if (process.env.NODE_ENV === "production") return null;
    ip = "dev";
  }
  return hmac(`ip:${ipBucket(ip)}`);
}

// Guest session: proof that this browser matched an order. Signed, not stored.
const GUEST_TTL_MS = 12 * 60 * 60 * 1000;
export const GUEST_COOKIE_MAX_AGE = GUEST_TTL_MS / 1000;
// In production the cookies carry the __Host- prefix: the browser then refuses them unless they are
// Secure, host-only and set by this exact site.
const COOKIE_PREFIX = process.env.NODE_ENV === "production" ? "__Host-" : "";
export const guestCookieName = (slug: string) => `${COOKIE_PREFIX}guest_${slug}`;
export const TABLET_COOKIE = `${COOKIE_PREFIX}tablet`;

export function signGuest(orderToken: string): string {
  const payload = `${orderToken}.${Date.now() + GUEST_TTL_MS}`;
  return `${payload}.${hmac(`guest:${payload}`)}`;
}

export function readGuest(token: string | undefined): string | null {
  if (!token) return null;
  const [orderId, expires, signature] = token.split(".");
  if (!orderId || !expires || !signature || !/^[0-9a-f-]{36}$/.test(orderId)) return null;
  const expected = Buffer.from(hmac(`guest:${orderId}.${expires}`));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  return Number(expires) > Date.now() ? orderId : null;
}

/** The tablet's token from its cookie, if it has the right shape. Junk never reaches the database. */
export async function tabletToken(): Promise<{ token: string; hash: string } | null> {
  const token = (await cookies()).get(TABLET_COOKIE)?.value;
  return token && /^[A-Za-z0-9_-]{43}$/.test(token) ? { token, hash: sha256(token) } : null;
}

export const SLUG = /^[a-z0-9-]{1,32}$/;
export const TABLET_COOKIE_MAX_AGE = 400 * 24 * 60 * 60; // the longest browsers keep a cookie

/** Rejects cross-site requests: the Origin header, when sent, must be this site. */
export function sameOrigin(request: Request): boolean {
  // Posts must be JSON, which a cross-site form cannot send.
  if (request.method === "POST" && !request.headers.get("content-type")?.startsWith("application/json")) return false;
  const origin = request.headers.get("origin");
  if (!origin) return true;
  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

export async function verifyTurnstile(token: unknown, request: Request): Promise<boolean> {
  const key = process.env.TURNSTILE_SECRET_KEY;
  if (!key) return process.env.NODE_ENV !== "production";
  if (typeof token !== "string" || !token) return false;
  try {
    const body = new URLSearchParams({ secret: key, response: token });
    const ip = request.headers.get("x-real-ip");
    if (ip) body.set("remoteip", ip);
    const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      body,
      signal: AbortSignal.timeout(8000),
    });
    return ((await res.json()) as { success?: boolean }).success === true;
  } catch {
    return false;
  }
}

export type PublicLocation = { id: number; slug: string; name: string; phone: string | null };

export async function getLocation(slug: string): Promise<PublicLocation | null> {
  const { rows } = await db().query<PublicLocation>("SELECT id, slug, name, phone FROM locations WHERE slug = $1", [slug]);
  return rows[0] ?? null;
}

export async function listLocations(): Promise<PublicLocation[]> {
  return (await db().query<PublicLocation>("SELECT id, slug, name, phone FROM locations ORDER BY id")).rows;
}

export const cookieOptions = (maxAge: number) => ({
  httpOnly: true,
  secure: process.env.NODE_ENV === "production",
  sameSite: "lax" as const,
  path: "/",
  maxAge,
});

/** Log an error without request bodies: no phone digits or car details reach the logs. */
export function logError(where: string, err: unknown) {
  console.error(`${where}:`, err instanceof Error ? err.message : "unknown error");
}
