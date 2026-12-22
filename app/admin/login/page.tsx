import { redirect } from "next/navigation";
import AdminLogin from "@/components/AdminLogin";
import { bunosConfig } from "@/lib/bunos";
import { currentAdmin } from "@/lib/server";

export const dynamic = "force-dynamic";
export const metadata = { title: "Sign in · Curbside settings" };

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  if (await currentAdmin().catch(() => null)) redirect("/admin");
  return <AdminLogin ready={bunosConfig() !== null} googleFailed={(await searchParams).error === "google"} />;
}
