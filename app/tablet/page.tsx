import type { Metadata } from "next";
import Tablet from "@/components/Tablet";

export const metadata: Metadata = { title: "Curbside arrivals" };
// Rendered per request so its scripts carry the Content-Security-Policy nonce.
export const dynamic = "force-dynamic";

export default function TabletPage() {
  return <Tablet />;
}
