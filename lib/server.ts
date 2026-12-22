// Server-only helpers for the web app. The web app's only way to the data is the
// restricted pickup_web role in WEB_DATABASE_URL; it has no Toast keys.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { cookies } from "next/headers";
import { Pool } from "pg";
import { open } from "./secret-box";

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
export const GUEST_COOKIE = `${COOKIE_PREFIX}guest`;
export const ADMIN_COOKIE = `${COOKIE_PREFIX}admin`;
export const ADMIN_PKCE_COOKIE = `${COOKIE_PREFIX}admin_signin`;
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

/** A value the web app keeps for 30 seconds, so a setting changed on the settings page is live within that. */
function cached<T>(load: () => Promise<T>): () => Promise<T> {
  let hit: { at: number; value: T } | null = null;
  return async () => {
    if (!hit || Date.now() - hit.at > 30_000) hit = { at: Date.now(), value: await load() };
    return hit.value;
  };
}

export type PublicConfig = { requireLast4: boolean; turnstileSiteKey: string | null };

/** Settings every page may know. The settings page wins over the Railway variable. */
export const publicConfig = cached<PublicConfig>(async () => {
  const { rows } = await db().query("SELECT web_public_config() AS c");
  const c = rows[0].c as PublicConfig;
  return { requireLast4: c.requireLast4, turnstileSiteKey: c.turnstileSiteKey || process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY || null };
});

const turnstileSecret = cached<string | null>(async () => {
  const { rows } = await db().query("SELECT web_secret('turnstile_secret_key') AS v");
  return rows[0].v ? open(rows[0].v) : process.env.TURNSTILE_SECRET_KEY || null;
});

/** sha256 of the status page's token, from the settings page or the STATUS_TOKEN variable. */
export const statusTokenHash = cached<string | null>(async () => {
  const { rows } = await db().query("SELECT web_secret('status_token_hash') AS v");
  return rows[0].v ?? (process.env.STATUS_TOKEN ? sha256(process.env.STATUS_TOKEN) : null);
});

/**
 * The Cloudflare bot check is optional: it runs only when both of its keys are saved on the
 * settings page. Without them check-in relies on the rate limits and order-number locks alone.
 */
/** sha256 of the LED panel's token, made on the settings page; null until one exists. */
export const panelTokenHash = cached<string | null>(async () => {
  const { rows } = await db().query("SELECT web_secret('panel_token_hash') AS v");
  return rows[0].v ?? null;
});

export async function verifyTurnstile(token: unknown, request: Request): Promise<boolean> {
  const key = await turnstileSecret();
  if (!key || !(await publicConfig()).turnstileSiteKey) return true;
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

export type PublicLocation = { id: number; slug: string; name: string; phone: string | null; accent: string; logo_version: number; has_logo: boolean };
const LOCATION_COLUMNS = "id, slug, name, phone, accent, logo_version, has_logo";

export async function getLocation(slug: string): Promise<PublicLocation | null> {
  const { rows } = await db().query<PublicLocation>(`SELECT ${LOCATION_COLUMNS} FROM locations WHERE slug = $1`, [slug]);
  return rows[0] ?? null;
}

export async function listLocations(): Promise<PublicLocation[]> {
  return (await db().query<PublicLocation>(`SELECT ${LOCATION_COLUMNS} FROM locations ORDER BY id`)).rows;
}

export const cookieOptions = (maxAge: number, sameSite: "lax" | "strict" = "lax") => ({
  httpOnly: true,
  secure: process.env.NODE_ENV === "production",
  sameSite,
  path: "/",
  maxAge,
});

/** Log an error without request bodies: no phone digits or car details reach the logs. */
export function logError(where: string, err: unknown) {
  console.error(`${where}:`, err instanceof Error ? err.message : "unknown error");
}

// Admin session: proof that this browser signed in with a BunOS account that is on the admin list.
// Signed, not stored, and good for 8 hours; the admin list is checked again on every request.
const ADMIN_TTL_MS = 8 * 60 * 60 * 1000;
export const ADMIN_COOKIE_MAX_AGE = ADMIN_TTL_MS / 1000;

export function signAdmin(email: string): string {
  const payload = `${Buffer.from(email).toString("base64url")}.${Date.now() + ADMIN_TTL_MS}`;
  return `${payload}.${hmac(`admin:${payload}`)}`;
}

export function readAdmin(token: string | undefined): string | null {
  if (!token) return null;
  const [who, expires, signature] = token.split(".");
  if (!who || !expires || !signature) return null;
  const expected = Buffer.from(hmac(`admin:${who}.${expires}`));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  return Number(expires) > Date.now() ? Buffer.from(who, "base64url").toString("utf8") : null;
}

/** The signed-in admin's email, or null. Someone taken off the admin list is out at once. */
export async function currentAdmin(): Promise<string | null> {
  const email = readAdmin((await cookies()).get(ADMIN_COOKIE)?.value);
  if (!email) return null;
  const { rows } = await db().query("SELECT web_is_admin($1) AS ok", [email]);
  return rows[0].ok === true ? email : null;
}

/** Key for rate limits on one account, without storing the email it was tried with. */
export const accountKey = (email: string) => hmac(`account:${email}`);

/** Black or white, whichever reads better on the restaurant's colour. */
export function inkOn(accent: string): string {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(accent.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.4 ? "#111111" : "#ffffff";
}

export type Brand = { slug: string; name: string; phone: string | null; accent: string; ink: string; logo: string | null };

/** What the guest page needs to dress itself as one restaurant. */
export async function brands(): Promise<Brand[]> {
  return (await listLocations()).map((l) => ({
    slug: l.slug, name: l.name, phone: l.phone, accent: l.accent, ink: inkOn(l.accent),
    logo: l.has_logo ? `/api/logo/${l.slug}?v=${l.logo_version}` : null,
  }));
}
