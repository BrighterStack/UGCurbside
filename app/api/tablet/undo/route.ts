import { NextResponse } from "next/server";
import { db, logError, sameOrigin, tabletToken } from "@/lib/server";

export async function POST(request: Request) {
  if (!sameOrigin(request)) return NextResponse.json({ ok: false }, { status: 403 });
  try {
    const body = await request.json().catch(() => null);
    const tablet = await tabletToken();
    if (!tablet) return NextResponse.json({ ok: false, reason: "unpaired" }, { status: 401 });
    if (!Number.isSafeInteger(body?.id)) return NextResponse.json({ ok: false, reason: "invalid" }, { status: 400 });
    const { rows } = await db().query("SELECT web_tablet_undo_take_out($1, $2) AS ok", [tablet.hash, body.id]);
    return NextResponse.json({ ok: rows[0].ok === true });
  } catch (err) {
    logError("tablet/undo", err);
    return NextResponse.json({ ok: false, reason: "down" }, { status: 503 });
  }
}
