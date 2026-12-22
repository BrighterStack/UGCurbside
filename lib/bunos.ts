// Admin sign-in is checked against BunOS, so admins use the account they already have.
// This app holds only BunOS's PUBLIC key, and the password goes straight through to BunOS:
// it is never stored or logged here.

export type BunosConfig = { url: string; key: string };

/** Refuses a secret key outright: this app must never hold a key that can read BunOS data. */
export function bunosConfig(env: Record<string, string | undefined> = process.env): BunosConfig | null {
  const url = env.BUNOS_SUPABASE_URL?.trim().replace(/\/$/, "");
  const key = env.BUNOS_SUPABASE_PUBLISHABLE_KEY?.trim();
  if (!url || !key || !/^https:\/\/[a-z0-9.-]+$/i.test(url)) return null;
  if (key.startsWith("sb_secret_")) return null;
  const parts = key.split(".");
  if (parts.length === 3) {
    try {
      if (JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")).role !== "anon") return null;
    } catch {
      return null;
    }
  }
  return { url, key };
}

export function normalizeEmail(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const email = raw.trim().toLowerCase();
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}

/**
 * Asks BunOS whether this email and password are right. Returns the account's email only when
 * BunOS has confirmed that address belongs to the person; null for any other outcome.
 */
export async function bunosSignIn(config: BunosConfig, email: string, password: string): Promise<string | null> {
  const res = await fetch(`${config.url}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { "Content-Type": "application/json", apikey: config.key },
    body: JSON.stringify({ email, password }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) return null;
  const body = (await res.json()) as { user?: { email?: string; email_confirmed_at?: string | null } };
  const confirmed = body.user?.email?.trim().toLowerCase();
  return confirmed && confirmed === email && body.user?.email_confirmed_at ? confirmed : null;
}

/**
 * "Sign in with Google" happens at BunOS, so it is the same account as everywhere else and this
 * app never sees a Google password. BunOS sends the browser back with a one-time code that only
 * the browser holding the matching verifier (a short-lived cookie) can redeem.
 */
export function bunosGoogleUrl(config: BunosConfig, redirectTo: string, challenge: string): string {
  const params = new URLSearchParams({ provider: "google", redirect_to: redirectTo, code_challenge: challenge, code_challenge_method: "s256" });
  return `${config.url}/auth/v1/authorize?${params}`;
}

/** Swaps the one-time code for the account's email; null unless BunOS has confirmed that address. */
export async function bunosRedeemCode(config: BunosConfig, code: string, verifier: string): Promise<string | null> {
  const res = await fetch(`${config.url}/auth/v1/token?grant_type=pkce`, {
    method: "POST",
    headers: { "Content-Type": "application/json", apikey: config.key },
    body: JSON.stringify({ auth_code: code, code_verifier: verifier }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) return null;
  const body = (await res.json()) as { user?: { email?: string; email_confirmed_at?: string | null } };
  return normalizeEmail(body.user?.email) && body.user?.email_confirmed_at ? normalizeEmail(body.user.email) : null;
}

/** This app's own public address, worked out from the request; null if the host looks wrong. */
export function publicOrigin(request: Request): string | null {
  const host = (request.headers.get("x-forwarded-host") ?? request.headers.get("host") ?? "").split(",")[0].trim().toLowerCase();
  if (!/^[a-z0-9.-]+(:\d{1,5})?$/.test(host)) return null;
  const local = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host);
  return `${local ? "http" : "https"}://${host}`;
}
