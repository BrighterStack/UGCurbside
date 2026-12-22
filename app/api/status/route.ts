import { NextResponse } from "next/server";
import { db, ipBucket, logError, sha256, statusTokenHash } from "@/lib/server";

export const dynamic = "force-dynamic";

function seenAddress(request: Request): string | null {
  const ip = request.headers.get(process.env.CLIENT_IP_HEADER ?? "x-real-ip")?.split(",").pop()?.trim();
  return ip ? ipBucket(ip) : null;
}

// Status page for BunOS's 5-minute job: per restaurant, when its tablet was last seen and
// when Toast last synced. No order data.
export async function GET(request: Request) {
  try {
    // The token is set on the settings page (or the STATUS_TOKEN variable). Only its hash is kept,
    // and comparing hashes takes the same time whatever was sent.
    const expected = await statusTokenHash();
    // In production the status page is closed until a token is set.
    if (!expected && process.env.NODE_ENV === "production") return NextResponse.json({ ok: false }, { status: 503 });
    if (expected) {
      const given = /^Bearer (.+)$/.exec(request.headers.get("authorization") ?? "")?.[1] ?? "";
      if (sha256(sha256(given)) !== sha256(expected)) return NextResponse.json({ ok: false }, { status: 401 });
    }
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
