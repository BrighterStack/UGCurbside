import Link from "next/link";
import { listLocations, logError, type PublicLocation } from "@/lib/server";

export const dynamic = "force-dynamic";

// Shown only if Toast's text can carry a single link: the guest picks the restaurant first.
export default async function Home() {
  let locations: PublicLocation[] | null = null;
  try {
    locations = await listLocations();
  } catch (err) {
    logError("home", err);
  }
  return (
    <main className="guest">
      <h1>Curbside pickup</h1>
      {locations ? (
        <>
          <p>Which restaurant are you picking up from?</p>
          {locations.map((l) => (
            <Link key={l.slug} href={`/${l.slug}`} className="button">{l.name}</Link>
          ))}
        </>
      ) : (
        <p className="notice bad">Curbside check-in isn&apos;t working right now. Please call the restaurant.</p>
      )}
    </main>
  );
}
