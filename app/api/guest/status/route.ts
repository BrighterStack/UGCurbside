import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { GUEST_COOKIE, logError, readGuest, sameOrigin } from "@/lib/server";
import { guestStatus } from "@/lib/guest-status";

export const dynamic = "force-dynamic";

// The guest page asks this every ~10 seconds.
export async function GET() {
  try {
    const orderToken = readGuest((await cookies()).get(GUEST_COOKIE)?.value);
    const status = orderToken ? await guestStatus(orderToken) : null;
    return NextResponse.json({ ok: true, status }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    logError("guest/status", err);
    return NextResponse.json({ ok: false, reason: "down" }, { status: 503 });
  }
}

// "Not your order?": forget the session on this phone.
export async function DELETE(request: Request) {
  if (!sameOrigin(request)) return NextResponse.json({ ok: false }, { status: 403 });
  const response = NextResponse.json({ ok: true });
  response.cookies.delete(GUEST_COOKIE);
  return response;
}
