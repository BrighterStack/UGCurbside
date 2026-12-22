import { GuestPage } from "@/lib/guest-page";

export const dynamic = "force-dynamic";

// The one short link in the text message. The guest types only the order number;
// the page finds which restaurant it is at.
export default function Home() {
  return <GuestPage slug={null} />;
}
