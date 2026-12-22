import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { db, ipBucket, logError } from "@/lib/server";

export const dynamic = "force-dynamic";

function seenAddress(request: Request): string | null {
  const ip = request.headers.get(process.env.CLIENT_IP_HEADER ?? "x-real-ip")?.split(",").pop()?.trim();
  return ip ? ipBucket(ip) : null;
}

// Status page for BunOS's 5-minute job: per restaurant, when its tablet was last seen and
// when Toast last synced. No order data.
export async function GET(request: Request) {
  const expected = process.env.STATUS_TOKEN;
  // In production the status page is closed until a token is set.
  if (!expected && process.env.NODE_ENV === "production") return NextResponse.json({ ok: false }, { status: 503 });
  if (expected) {
    const given = Buffer.from(request.headers.get("authorization") ?? "");
    const wanted = Buffer.from(`Bearer ${expected}`);
    if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) {
      return NextResponse.json({ ok: false }, { status: 401 });
    }
  }
  try {
    const { rows } = await db().query("SELECT now() AS now, web_status() AS locations");
    const now = new Date(rows[0].now).getTime();
    const age = (at: string | null) => (at ? Math.round((now - new Date(at).getTime()) / 1000) : null);
    return NextResponse.json(
      {
        ok: true,
        serverTime: rows[0].now,
        // Shown only with the token: the caller's address as the rate limits see it. Used once after
        // deploying, to confirm a client cannot set this header itself (see README).
        ...(expected ? { clientAddressSeen: seenAddress(request) } : {}),
        locations: rows[0].locations.map((l: { slug: string; name: string; tabletLastSeenAt: string | null; toastLastSyncAt: string | null }) => ({
          ...l,
          tabletQuietSeconds: age(l.tabletLastSeenAt),
          toastQuietSeconds: age(l.toastLastSyncAt),
        })),
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (err) {
    logError("status", err);
    return NextResponse.json({ ok: false }, { status: 503 });
  }
}
