import { NextRequest, NextResponse } from "next/server";

/**
 * A restaurant's own short domain opens that restaurant's check-in page at its root, and nothing
 * else: the settings and tablet pages live only on the main address. "www." is treated the same.
 */
const RESTAURANT_DOMAINS: Record<string, string> = {
  "buncurbside.com": "bun",
  "baocurbside.com": "bao",
};

function restaurantFor(request: NextRequest): string | null {
  const host = (request.headers.get("x-forwarded-host") ?? request.headers.get("host") ?? "")
    .split(",")[0].trim().toLowerCase().replace(/:\d+$/, "").replace(/^www\./, "");
  return RESTAURANT_DOMAINS[host] ?? null;
}

function domainOf(slug: string): string {
  return Object.keys(RESTAURANT_DOMAINS).find((domain) => RESTAURANT_DOMAINS[domain] === slug)!;
}

// Strict Content-Security-Policy with a per-request nonce. The only outside origin is Cloudflare Turnstile.
export function proxy(request: NextRequest) {
  const nonce = Buffer.from(crypto.randomUUID()).toString("base64");
  const isDev = process.env.NODE_ENV === "development";
  const csp = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic' https://challenges.cloudflare.com${isDev ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    `connect-src 'self'${isDev ? " ws:" : ""}`,
    "frame-src https://challenges.cloudflare.com",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("Content-Security-Policy", csp);

  const slug = restaurantFor(request);
  let response: NextResponse;
  // Files (the icon, the web manifest) are served as they are on every domain.
  if (!slug || request.nextUrl.pathname.includes(".")) response = NextResponse.next({ request: { headers: requestHeaders } });
  else if (request.nextUrl.pathname === "/") {
    const url = request.nextUrl.clone();
    url.pathname = `/${slug}`;
    response = NextResponse.rewrite(url, { request: { headers: requestHeaders } });
  } else if (/^\/(admin|tablet)(\/|$)/.test(request.nextUrl.pathname)) {
    response = new NextResponse("Not found", { status: 404 });
  } else {
    // Any other page on a restaurant's domain (another restaurant's link, a mistyped path) goes to its front page.
    // Built from the restaurant's own name, never from the request: Next refuses a relative address
    // here, and behind the proxy the request's own address is the server's internal one.
    response = NextResponse.redirect(`https://${domainOf(slug)}/`, 307);
  }
  response.headers.set("Content-Security-Policy", csp);
  return response;
}

export const config = {
  matcher: [
    {
      source: "/((?!api|_next/static|_next/image|favicon.ico).*)",
      missing: [
        { type: "header", key: "next-router-prefetch" },
        { type: "header", key: "purpose", value: "prefetch" },
      ],
    },
  ],
};
