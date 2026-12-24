import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { db, GUEST_COOKIE, logError, readGuest, sameOrigin } from "@/lib/server";
import { guestStatus } from "@/lib/guest-status";
import { cleanCar } from "@/lib/text";

// "I'm here". Checking in again updates the same arrival.
export async function POST(request: Request) {
  if (!sameOrigin(request)) return NextResponse.json({ ok: false, reason: "forbidden" }, { status: 403 });
  try {
    const body = await request.json().catch(() => null);
    // Two boxes on the page, one line for staff: color first, as in "Blue Honda Civic".
    const make = typeof body?.car === "string" ? cleanCar(body.car) : "";
    const color = typeof body?.color === "string" ? cleanCar(body.color).slice(0, 30) : "";
    const car = make ? cleanCar(`${color} ${make}`) : "";
    const orderToken = readGuest((await cookies()).get(GUEST_COOKIE)?.value);
    const before = orderToken ? await guestStatus(orderToken) : null;
    if (!orderToken || !before) {
      return NextResponse.json({ ok: false, reason: "session" }, { status: 401 });
    }
    // Not paid yet: pay first. The page says so and gives the phone number.
    if (before.unpaid) return NextResponse.json({ ok: false, reason: "unpaid", status: before });
    // More than 10 minutes before the order is due: not yet. The page says so and gives the phone number.
    if (before.tooEarly) return NextResponse.json({ ok: false, reason: "early", status: before });
    if (!car) return NextResponse.json({ ok: false, reason: "invalid" }, { status: 400 });

    // Spot numbers are no longer asked for; the column stays, empty.
    const { rows } = await db().query("SELECT web_check_in($1, '', $2) AS ok", [orderToken, car]);
    const status = await guestStatus(orderToken);
    // rows[0].ok is false when the order was cancelled or already taken out; the status says which.
    return NextResponse.json({ ok: rows[0].ok === true, status });
  } catch (err) {
    logError("guest/check-in", err);
    return NextResponse.json({ ok: false, reason: "down" }, { status: 503 });
  }
}
