import { NextResponse } from "next/server";
import { cookieOptions, db, logError, TABLET_COOKIE, TABLET_COOKIE_MAX_AGE, tabletToken } from "@/lib/server";

export const dynamic = "force-dynamic";

// The tablet asks this every 3 seconds. A tablet only ever sees its own restaurant.
export async function GET(request: Request) {
  try {
    const tablet = await tabletToken();
    const board = tablet
      ? (await db().query("SELECT web_tablet_board($1) AS board", [tablet.hash])).rows[0].board
      : null;
    if (!tablet || !board) return NextResponse.json({ ok: false, reason: "unpaired" }, { status: 401 });
    const response = NextResponse.json({ ok: true, ...board });
    // Each time the page opens, push the cookie's expiry out again so the tablet stays signed in.
    if (new URL(request.url).searchParams.has("refresh")) {
      response.cookies.set(TABLET_COOKIE, tablet.token, { ...cookieOptions(TABLET_COOKIE_MAX_AGE), sameSite: "strict" });
    }
    return response;
  } catch (err) {
    logError("tablet/board", err);
    return NextResponse.json({ ok: false, reason: "down" }, { status: 503 });
  }
}
