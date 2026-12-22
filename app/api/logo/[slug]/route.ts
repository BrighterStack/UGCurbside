import { db, logError, SLUG } from "@/lib/server";

// A restaurant's uploaded logo. Only PNG, JPEG and WebP are ever stored, and the response
// may not be treated as anything but an image.
export async function GET(_request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  if (!SLUG.test(slug)) return new Response(null, { status: 404 });
  try {
    const { rows } = await db().query("SELECT * FROM web_logo($1)", [slug]);
    if (!rows[0]) return new Response(null, { status: 404 });
    return new Response(new Uint8Array(rows[0].bytes), {
      headers: {
        "Content-Type": rows[0].mime,
        "Cache-Control": "public, max-age=31536000, immutable",
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (err) {
    logError("logo", err);
    return new Response(null, { status: 503 });
  }
}
