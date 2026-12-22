import { NextResponse } from "next/server";
import { db, logError, panelTokenHash, sha256, SLUG } from "@/lib/server";

export const dynamic = "force-dynamic";

// For the LED panel: how many guests are waiting at each restaurant, and how many of those have a
// ready order. Counts only. Closed until a panel token is made on the settings page.
//   GET /api/panel            every restaurant
//   GET /api/panel?at=bun     one restaurant
// with the header  Authorization: Bearer <panel token>
export async function GET(request: Request) {
  try {
    const expected = await panelTokenHash();
    if (!expected) return NextResponse.json({ ok: false }, { status: 503 });
    const given = /^Bearer (.+)$/.exec(request.headers.get("authorization") ?? "")?.[1] ?? "";
    // Comparing hashes takes the same time whatever was sent.
    if (sha256(sha256(given)) !== sha256(expected)) return NextResponse.json({ ok: false }, { status: 401 });

    const at = new URL(request.url).searchParams.get("at");
    if (at !== null && !SLUG.test(at)) return NextResponse.json({ ok: false }, { status: 400 });
    type Row = { slug: string; name: string; waiting: number; ready: number; longestWaitSeconds: number; longestReadyWaitSeconds: number; stale: boolean };
    const { rows } = await db().query<{ panel: Row[] | null }>("SELECT web_panel() AS panel");
    const locations = (rows[0].panel ?? []).filter((l) => at === null || l.slug === at);
    if (at !== null && locations.length === 0) return NextResponse.json({ ok: false }, { status: 404 });
    return NextResponse.json(
      {
        ok: true,
        // The totals, so a small program can read two numbers and stop.
        waiting: locations.reduce((n, l) => n + l.waiting, 0),
        ready: locations.reduce((n, l) => n + l.ready, 0),
        locations,
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (err) {
    logError("panel", err);
    return NextResponse.json({ ok: false }, { status: 503 });
  }
}
