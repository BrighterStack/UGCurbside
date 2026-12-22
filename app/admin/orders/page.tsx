import { redirect } from "next/navigation";
import AdminOrders from "@/components/AdminOrders";
import { currentAdmin } from "@/lib/server";

export const dynamic = "force-dynamic";
export const metadata = { title: "Curbside orders" };

export default async function OrdersPage() {
  const admin = await currentAdmin();
  if (!admin) redirect("/admin/login");
  return <AdminOrders admin={admin} />;
}
