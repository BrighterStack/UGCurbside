import { headers } from "next/headers";
import Script from "next/script";
import GuestFlow from "@/components/GuestFlow";
import { brands, logError, publicConfig } from "@/lib/server";

/** The guest check-in page: for one restaurant (slug), or for all of them on the one short link (null). */
export async function GuestPage({ slug }: { slug: string | null }) {
  let data;
  try {
    data = await Promise.all([brands(), publicConfig()]);
  } catch (err) {
    logError("guest page", err);
    return (
      <main className="guest">
        <header className="hero"><div><h1>Curbside pickup</h1></div></header>
        <p className="notice bad">Curbside check-in isn&apos;t working right now. Please call the restaurant to let us know you&apos;re here.</p>
      </main>
    );
  }
  const [all, config] = data;
  if (slug && !all.some((b) => b.slug === slug)) return null;
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  return (
    <>
      {config.turnstileSiteKey && (
        <Script src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit" nonce={nonce} strategy="afterInteractive" />
      )}
      <GuestFlow slug={slug} brands={all} requireLast4={config.requireLast4} turnstileSiteKey={config.turnstileSiteKey} />
    </>
  );
}
