import { NextResponse } from "next/server";
import { cookieOptions, db, GUEST_COOKIE, GUEST_COOKIE_MAX_AGE, hashIp, logError, publicConfig, sameOrigin, signGuest, SLUG, verifyTurnstile } from "@/lib/server";
import { guestStatus } from "@/lib/guest-status";

// Find the guest's order by its number. The restaurant is optional (one link covers them all),
// and the phone's last 4 digits are asked for only when that setting is on.
export async function POST(request: Request) {
  if (!sameOrigin(request)) return NextResponse.json({ ok: false, reason: "forbidden" }, { status: 403 });
  try {
    const body = await request.json().catch(() => null);
    const slug = typeof body?.slug === "string" && body.slug ? body.slug : null;
    const orderNumber = typeof body?.orderNumber === "string" ? body.orderNumber.trim().replace(/^#/, "") : "";
    const last4 = typeof body?.last4 === "string" ? body.last4.trim() : "";
    const { requireLast4 } = await publicConfig();

    // Malformed input gets the same answer as a wrong one, before any outside call is made.
    if ((slug !== null && !SLUG.test(slug)) || !/^[A-Za-z0-9-]{1,12}$/.test(orderNumber) || (requireLast4 && !/^\d{4}$/.test(last4))) {
      return NextResponse.json({ ok: false, reason: "not_found" });
    }
    const ipHash = hashIp(request);
    if (!ipHash) throw new Error("client IP header is missing; check CLIENT_IP_HEADER");
    if (!(await verifyTurnstile(body?.turnstileToken, request))) {
      return NextResponse.json({ ok: false, reason: "bot" }, { status: 400 });
    }

    const { rows } = await db().query("SELECT * FROM web_match_order($1, $2, $3, $4)", [slug, orderNumber, requireLast4 ? last4 : null, ipHash]);
    const match = rows[0];
    if (match?.result === "rate_limited") return NextResponse.json({ ok: false, reason: "rate_limited" }, { status: 429 });
    if (match?.result === "choose") return NextResponse.json({ ok: false, reason: "choose" });
    if (match?.result !== "ok") return NextResponse.json({ ok: false, reason: "not_found" });

    const status = await guestStatus(match.order_token);
    const response = NextResponse.json({ ok: true, status });
    response.cookies.set(GUEST_COOKIE, signGuest(match.order_token), cookieOptions(GUEST_COOKIE_MAX_AGE));
    return response;
  } catch (err) {
    logError("guest/match", err);
    return NextResponse.json({ ok: false, reason: "down" }, { status: 503 });
  }
}
