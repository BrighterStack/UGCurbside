import { NextResponse } from "next/server";
import { bunosConfig, bunosSignIn, normalizeEmail } from "@/lib/bunos";
import { accountKey, ADMIN_COOKIE, ADMIN_COOKIE_MAX_AGE, cookieOptions, db, hashIp, logError, sameOrigin, signAdmin } from "@/lib/server";

const FAILED = "Incorrect email or password, or this account is not an admin here.";

// Sign in with a BunOS account that is on this app's admin list. One answer for every failure.
export async function POST(request: Request) {
  if (!sameOrigin(request) || !request.headers.get("origin")) return NextResponse.json({ error: "Request refused." }, { status: 403 });
  try {
    const body = await request.json().catch(() => null);
    const email = normalizeEmail(body?.email);
    const password = typeof body?.password === "string" ? body.password : "";
    if (!email || !password || password.length > 1024) return NextResponse.json({ error: FAILED }, { status: 401 });

    const config = bunosConfig();
    if (!config) return NextResponse.json({ error: "Sign-in is not set up yet." }, { status: 503 });
    const ipHash = hashIp(request);
    if (!ipHash) throw new Error("client IP header is missing; check CLIENT_IP_HEADER");
    const account = accountKey(email);

    const allowed = await db().query("SELECT web_admin_login_allowed($1, $2) AS ok", [ipHash, account]);
    if (!allowed.rows[0].ok) {
      return NextResponse.json({ error: "Too many sign-in attempts. Please wait 15 minutes and try again." }, { status: 429 });
    }

    // Both checks always run, so the answer does not show which one failed.
    const [confirmed, listed] = await Promise.all([
      bunosSignIn(config, email, password).catch(() => null),
      db().query("SELECT web_is_admin($1) AS ok", [email]).then((r) => r.rows[0].ok === true),
    ]);
    const ok = confirmed !== null && listed;
    await db().query("SELECT web_admin_login_record($1, $2, $3, $4)", [ipHash, account, ok, email]);
    if (!ok) return NextResponse.json({ error: FAILED }, { status: 401 });

    const response = NextResponse.json({ ok: true });
    response.cookies.set(ADMIN_COOKIE, signAdmin(email), cookieOptions(ADMIN_COOKIE_MAX_AGE, "strict"));
    return response;
  } catch (err) {
    logError("admin/login", err);
    return NextResponse.json({ error: "Sign-in isn't working right now." }, { status: 503 });
  }
}
