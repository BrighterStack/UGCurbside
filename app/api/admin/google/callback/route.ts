import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { bunosConfig, bunosRedeemCode, publicOrigin } from "@/lib/bunos";
import { accountKey, ADMIN_COOKIE, ADMIN_COOKIE_MAX_AGE, ADMIN_PKCE_COOKIE, cookieOptions, db, hashIp, logError, signAdmin } from "@/lib/server";

export const dynamic = "force-dynamic";

// Where BunOS sends the person back after Google. Swaps the one-time code for the account's
// email, and lets them in only if that email is on the admin list.
export async function GET(request: Request) {
  const origin = publicOrigin(request) ?? request.url;
  const fail = () => {
    const response = NextResponse.redirect(new URL("/admin/login?error=google", origin), { status: 303 });
    response.cookies.delete(ADMIN_PKCE_COOKIE);
    return response;
  };
  try {
    const code = new URL(request.url).searchParams.get("code");
    const verifier = (await cookies()).get(ADMIN_PKCE_COOKIE)?.value;
    const config = bunosConfig();
    const ipHash = hashIp(request);
    if (!code || code.length > 500 || !verifier || !/^[A-Za-z0-9_-]{64}$/.test(verifier) || !config || !ipHash) return fail();

    const limit = await db().query("SELECT web_admin_login_allowed($1, $1) AS ok", [ipHash]);
    if (!limit.rows[0].ok) return fail();

    const email = await bunosRedeemCode(config, code, verifier).catch(() => null);
    const ok = email !== null && (await db().query("SELECT web_is_admin($1) AS ok", [email])).rows[0].ok === true;
    await db().query("SELECT web_admin_login_record($1, $2, $3, $4)", [ipHash, email ? accountKey(email) : ipHash, ok, email ?? ""]);
    if (!ok || !email) return fail();

    // The session cookie is Strict, so the browser would not send it on a redirect that began at
    // another site. This small page is ours, and going on from it counts as coming from this site.
    const response = new NextResponse(
      `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=/admin"><title>Signing in…</title><p><a href="/admin">Continue to settings</a></p>`,
      { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Content-Security-Policy": "default-src 'none'", "Referrer-Policy": "no-referrer" } },
    );
    response.cookies.delete(ADMIN_PKCE_COOKIE);
    response.cookies.set(ADMIN_COOKIE, signAdmin(email), cookieOptions(ADMIN_COOKIE_MAX_AGE, "strict"));
    return response;
  } catch (err) {
    logError("admin/google", err);
    return fail();
  }
}
