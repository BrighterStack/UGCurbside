import { createHash, randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import { bunosConfig, bunosGoogleUrl, publicOrigin } from "@/lib/bunos";
import { ADMIN_PKCE_COOKIE, cookieOptions } from "@/lib/server";

export const dynamic = "force-dynamic";

// Starts "Sign in with Google" for the settings page. Nothing is decided here: the admin list
// is checked when BunOS sends the person back.
export async function GET(request: Request) {
  const origin = publicOrigin(request);
  const config = bunosConfig();
  if (!origin || !config) return NextResponse.redirect(new URL("/admin/login?error=google", origin ?? request.url), { status: 303 });

  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const response = NextResponse.redirect(bunosGoogleUrl(config, `${origin}/api/admin/google/callback`, challenge), { status: 303 });
  // Lax, not Strict: the browser must send it when BunOS brings the person back from another site.
  response.cookies.set(ADMIN_PKCE_COOKIE, verifier, cookieOptions(600));
  return response;
}
