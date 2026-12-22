import { headers } from "next/headers";
import { notFound } from "next/navigation";
import Script from "next/script";
import GuestFlow from "@/components/GuestFlow";
import { getLocation, logError, type PublicLocation } from "@/lib/server";

export const dynamic = "force-dynamic";

export default async function GuestPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  if (!/^[a-z0-9-]{1,32}$/.test(slug)) notFound();

  let location: PublicLocation | null;
  try {
    location = await getLocation(slug);
  } catch (err) {
    logError("guest page", err);
    return (
      <main className="guest">
        <h1>Curbside pickup</h1>
        <p className="notice bad">Curbside check-in isn&apos;t working right now. Please call the restaurant to let us know you&apos;re here.</p>
      </main>
    );
  }
  if (!location) notFound();

  const siteKey = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY ?? null;
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  return (
    <>
      {siteKey && (
        <Script src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit" nonce={nonce} strategy="afterInteractive" />
      )}
      <GuestFlow slug={location.slug} name={location.name} phone={location.phone} turnstileSiteKey={siteKey} />
    </>
  );
}
