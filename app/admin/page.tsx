import { redirect } from "next/navigation";
import AdminSettings from "@/components/AdminSettings";
import { currentAdmin } from "@/lib/server";

export const dynamic = "force-dynamic";
export const metadata = { title: "Curbside settings" };

export default async function AdminPage() {
  const admin = await currentAdmin();
  if (!admin) redirect("/admin/login");
  return <AdminSettings admin={admin} />;
}
