import { NextResponse } from "next/server";
import { cookieOptions, db, GUEST_COOKIE_MAX_AGE, guestCookieName, hashIp, logError, sameOrigin, signGuest, SLUG, verifyTurnstile } from "@/lib/server";
import { guestStatus } from "@/lib/guest-status";

// Step 2 of the guest page: prove the order with its number and the phone's last 4 digits.
export async function POST(request: Request) {
  if (!sameOrigin(request)) return NextResponse.json({ ok: false, reason: "forbidden" }, { status: 403 });
  try {
    const body = await request.json().catch(() => null);
    const slug = typeof body?.slug === "string" ? body.slug : "";
    const orderNumber = typeof body?.orderNumber === "string" ? body.orderNumber.trim().replace(/^#/, "") : "";
    const last4 = typeof body?.last4 === "string" ? body.last4.trim() : "";

    // Malformed input gets the same answer as a wrong one, before any outside call is made.
    if (!SLUG.test(slug) || !/^[A-Za-z0-9-]{1,12}$/.test(orderNumber) || !/^\d{4}$/.test(last4)) {
      return NextResponse.json({ ok: false, reason: "not_found" });
    }
    const ipHash = hashIp(request);
    if (!ipHash) throw new Error("client IP header is missing; check CLIENT_IP_HEADER");
    if (!(await verifyTurnstile(body?.turnstileToken, request))) {
      return NextResponse.json({ ok: false, reason: "bot" }, { status: 400 });
    }

    const { rows } = await db().query("SELECT * FROM web_match_order($1, $2, $3, $4)", [slug, orderNumber, last4, ipHash]);
    const match = rows[0];
    if (match?.result === "rate_limited") return NextResponse.json({ ok: false, reason: "rate_limited" }, { status: 429 });
    if (match?.result !== "ok") return NextResponse.json({ ok: false, reason: "not_found" });

    const status = await guestStatus(match.order_token, slug);
    const response = NextResponse.json({ ok: true, status });
    response.cookies.set(guestCookieName(slug), signGuest(match.order_token), cookieOptions(GUEST_COOKIE_MAX_AGE));
    return response;
  } catch (err) {
    logError("guest/match", err);
    return NextResponse.json({ ok: false, reason: "down" }, { status: 503 });
  }
}
