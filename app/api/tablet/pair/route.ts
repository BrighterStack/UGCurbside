import { NextResponse } from "next/server";
import { cookieOptions, db, hashIp, logError, randomToken, sameOrigin, sha256, TABLET_COOKIE, TABLET_COOKIE_MAX_AGE } from "@/lib/server";

// Trades a one-time pairing code from the setup script for a long random token in a secure cookie.
export async function POST(request: Request) {
  if (!sameOrigin(request)) return NextResponse.json({ ok: false }, { status: 403 });
  try {
    const body = await request.json().catch(() => null);
    const code = typeof body?.code === "string" ? body.code.toUpperCase().replace(/[^A-Z0-9]/g, "") : "";
    if (code.length !== 8) return NextResponse.json({ ok: false, reason: "invalid" }, { status: 400 });
    const ipHash = hashIp(request);
    if (!ipHash) throw new Error("client IP header is missing; check CLIENT_IP_HEADER");

    const token = randomToken();
    const { rows } = await db().query("SELECT * FROM web_pair_device($1, $2, $3)", [sha256(code), sha256(token), ipHash]);
    if (rows[0]?.result === "rate_limited") return NextResponse.json({ ok: false, reason: "rate_limited" }, { status: 429 });
    if (rows[0]?.result !== "ok") return NextResponse.json({ ok: false, reason: "invalid" }, { status: 400 });

    const response = NextResponse.json({ ok: true });
    response.cookies.set(TABLET_COOKIE, token, { ...cookieOptions(TABLET_COOKIE_MAX_AGE), sameSite: "strict" });
    return response;
  } catch (err) {
    logError("tablet/pair", err);
    return NextResponse.json({ ok: false, reason: "down" }, { status: 503 });
  }
}
