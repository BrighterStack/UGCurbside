"use client";

import { useCallback, useEffect, useState } from "react";

type Order = {
  number: string; status: "preparing" | "ready" | "picked_up" | "voided"; expectedAt: string | null; readyAt: string | null;
  updatedAt: string; spot: string | null; car: string | null; checkedInAt: string | null; seenAt: string | null; takenOutAt: string | null;
};
type Location = { slug: string; name: string; accent: string; syncing: boolean; toastLastSyncAt: string | null; tabletLastSeenAt: string | null; orders: Order[] };
type Data = { now: string; locations: Location[]; days: { date: string; slug: string; arrivals: number; medianWaitSeconds: number | null }[] };

const time = (at: string | null) => (at ? new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "");
const mins = (seconds: number) => (seconds < 90 ? `${Math.round(seconds)}s` : `${Math.round(seconds / 60)} min`);
const between = (from: string, to: string) => Math.max(0, (new Date(to).getTime() - new Date(from).getTime()) / 1000);

/** One plain word for where the order stands, as staff would say it. */
function stage(o: Order): { label: string; tone: "" | "on" | "off" | "wait" } {
  if (o.status === "voided") return { label: "Cancelled", tone: "off" };
  if (o.takenOutAt) return { label: "Taken out", tone: "on" };
  if (o.status === "picked_up") return { label: "Picked up", tone: "on" };
  if (o.checkedInAt) return { label: o.status === "ready" ? "Guest here · ready" : "Guest here · preparing", tone: "wait" };
  return { label: o.status === "ready" ? "Ready" : "Preparing", tone: "" };
}

export default function AdminOrders({ admin }: { admin: string }) {
  const [data, setData] = useState<Data | null>(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/admin/action", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "orders" }) });
      if (res.status === 401) {
        window.location.assign("/admin/login");
        return;
      }
      const body = await res.json();
      if (!body.ok) throw new Error("failed");
      setData(body.orders);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    load();
    const timer = setInterval(load, 10_000);
    return () => clearInterval(timer);
  }, [load]);

  return (
    <main className="admin wide">
      <header>
        <div>
          <h1>Curbside orders</h1>
          <p className="who">Signed in as {admin} · today&apos;s orders, updated every 10 seconds</p>
        </div>
        <nav className="row"><a className="btn ghost" href="/admin">Settings</a></nav>
      </header>
      {failed && <p className="notice bad" role="alert">The orders could not be loaded{data ? ", so this may be out of date" : ""}.</p>}
      {!data && !failed && <div className="guest"><div className="skeleton" aria-label="Loading" /></div>}

      {data?.locations.map((l) => {
        const waiting = l.orders.filter((o) => o.checkedInAt && !o.takenOutAt && o.status !== "voided");
        const done = l.orders.filter((o) => o.takenOutAt);
        const waits = done.map((o) => between(o.checkedInAt!, o.takenOutAt!)).sort((a, b) => a - b);
        const syncAge = l.toastLastSyncAt ? between(l.toastLastSyncAt, data.now) : null;
        const tabletAge = l.tabletLastSeenAt ? between(l.tabletLastSeenAt, data.now) : null;
        return (
          <section key={l.slug} style={{ borderTop: `5px solid ${l.accent}` }}>
            <div className="row spread">
              <h2>{l.name}</h2>
              <div className="row">
                <span className={`pill ${!l.syncing ? "" : syncAge !== null && syncAge < 120 ? "on" : "off"}`}>
                  {!l.syncing ? "Toast: no restaurant ID" : syncAge === null ? "Toast: never synced" : `Toast synced ${mins(syncAge)} ago`}
                </span>
                <span className={`pill ${tabletAge !== null && tabletAge < 60 ? "on" : "off"}`}>
                  {tabletAge === null ? "Tablet: never seen" : tabletAge < 60 ? "Tablet on" : `Tablet quiet ${mins(tabletAge)}`}
                </span>
              </div>
            </div>
            <div className="stats">
              <div><strong>{l.orders.filter((o) => o.status !== "voided").length}</strong>curbside orders today</div>
              <div><strong>{waiting.length}</strong>guests waiting now</div>
              <div><strong>{done.length}</strong>taken out</div>
              <div><strong>{waits.length ? mins(waits[Math.floor(waits.length / 2)]) : "–"}</strong>typical wait</div>
            </div>
            {l.orders.length === 0 ? <p className="meta">No curbside orders yet today.</p> : (
              <div className="scroll">
                <table>
                  <thead><tr><th>Order</th><th>Status</th><th>Due</th><th>Arrived</th><th>Spot</th><th>Car</th><th>Wait</th></tr></thead>
                  <tbody>
                    {l.orders.map((o) => {
                      const s = stage(o);
                      const wait = o.checkedInAt ? between(o.checkedInAt, o.takenOutAt ?? data.now) : null;
                      return (
                        <tr key={`${o.number}-${o.updatedAt}`} className={s.tone === "wait" ? "here" : ""}>
                          <td><strong>#{o.number}</strong></td>
                          <td><span className={`pill ${s.tone}`}>{s.label}</span>{s.tone === "wait" && !o.seenAt && <span className="meta"> not yet tapped</span>}</td>
                          <td>{time(o.expectedAt)}</td>
                          <td>{time(o.checkedInAt)}</td>
                          <td>{o.spot ?? ""}</td>
                          <td>{o.car ?? ""}</td>
                          <td>{wait === null ? "" : `${mins(wait)}${o.takenOutAt ? "" : " so far"}`}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        );
      })}

      {data && (
        <section>
          <h2>Last 14 days</h2>
          <p className="hint">Orders are wiped every night; only these counts are kept.</p>
          {data.days.length === 0 ? <p className="meta">Nothing yet.</p> : (
            <table>
              <thead><tr><th>Date</th><th>Restaurant</th><th>Guests checked in</th><th>Typical wait</th></tr></thead>
              <tbody>
                {data.days.map((d) => (
                  <tr key={`${d.date}-${d.slug}`}>
                    <td>{d.date}</td>
                    <td>{data.locations.find((l) => l.slug === d.slug)?.name ?? d.slug}</td>
                    <td>{d.arrivals}</td>
                    <td>{d.medianWaitSeconds === null ? "–" : mins(d.medianWaitSeconds)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      )}
    </main>
  );
}
