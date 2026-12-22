import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { guestCookieName, logError, readGuest, sameOrigin, SLUG } from "@/lib/server";
import { guestStatus } from "@/lib/guest-status";

export const dynamic = "force-dynamic";

// The guest page asks this every ~10 seconds.
export async function GET(request: Request) {
  try {
    const slug = new URL(request.url).searchParams.get("slug") ?? "";
    if (!SLUG.test(slug)) return NextResponse.json({ ok: true, status: null });
    const orderId = readGuest((await cookies()).get(guestCookieName(slug))?.value);
    const status = orderId ? await guestStatus(orderId, slug) : null;
    return NextResponse.json({ ok: true, status }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    logError("guest/status", err);
    return NextResponse.json({ ok: false, reason: "down" }, { status: 503 });
  }
}

// "Not your order?": forget the session on this phone.
export async function DELETE(request: Request) {
  if (!sameOrigin(request)) return NextResponse.json({ ok: false }, { status: 403 });
  const slug = new URL(request.url).searchParams.get("slug") ?? "";
  const response = NextResponse.json({ ok: true });
  if (SLUG.test(slug)) response.cookies.delete(guestCookieName(slug));
  return response;
}
