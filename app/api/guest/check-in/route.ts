import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { db, guestCookieName, logError, readGuest, sameOrigin, SLUG } from "@/lib/server";
import { guestStatus } from "@/lib/guest-status";
import { cleanCar, cleanSpot } from "@/lib/text";

// Step 4: "I'm here". Checking in again updates the same arrival.
export async function POST(request: Request) {
  if (!sameOrigin(request)) return NextResponse.json({ ok: false, reason: "forbidden" }, { status: 403 });
  try {
    const body = await request.json().catch(() => null);
    const slug = typeof body?.slug === "string" && SLUG.test(body.slug) ? body.slug : "";
    const spot = typeof body?.spot === "string" ? cleanSpot(body.spot) : "";
    const car = typeof body?.car === "string" ? cleanCar(body.car) : "";
    const orderToken = slug ? readGuest((await cookies()).get(guestCookieName(slug))?.value) : null;
    // The session must belong to this restaurant before anything is written.
    if (!orderToken || !(await guestStatus(orderToken, slug))) {
      return NextResponse.json({ ok: false, reason: "session" }, { status: 401 });
    }
    if (!spot || !car) return NextResponse.json({ ok: false, reason: "invalid" }, { status: 400 });

    const { rows } = await db().query("SELECT web_check_in($1, $2, $3) AS ok", [orderToken, spot, car]);
    const status = await guestStatus(orderToken, slug);
    // rows[0].ok is false when the order was cancelled or already taken out; the status says which.
    return NextResponse.json({ ok: rows[0].ok === true, status });
  } catch (err) {
    logError("guest/check-in", err);
    return NextResponse.json({ ok: false, reason: "down" }, { status: 503 });
  }
}
