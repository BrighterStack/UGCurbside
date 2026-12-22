import { notFound } from "next/navigation";
import { GuestPage } from "@/lib/guest-page";

export const dynamic = "force-dynamic";

// A link for one restaurant (/bun, /bao), dressed as that restaurant from the start.
export default async function RestaurantPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  if (!/^[a-z0-9-]{1,32}$/.test(slug)) notFound();
  return (await GuestPage({ slug })) ?? notFound();
}
