"use client";

import { useCallback, useEffect, useState } from "react";

type Order = {
  number: string; status: "preparing" | "ready" | "picked_up" | "voided"; expectedAt: string | null; readyAt: string | null;
  updatedAt: string; car: string | null; arrivalId: number | null; checkedInAt: string | null; seenAt: string | null; takenOutAt: string | null;
};
type Location = { slug: string; name: string; accent: string; syncing: boolean; toastLastSyncAt: string | null; tabletLastSeenAt: string | null; orders: Order[] };
type Data = {
  now: string; handoffsUnsent: number; locations: Location[];
  days: { date: string; slug: string; arrivals: number; medianWaitSeconds: number | null; handoffs: number | null; medianHandoffSeconds: number | null }[];
};

/**
 * Handoff time: from when the guest had arrived AND the order was ready, to when staff confirmed
 * taking it out. Null until both have happened; "so far" while the guest is still waiting.
 */
function handoff(o: Order, now: string): number | null {
  if (!o.checkedInAt || !o.readyAt) return null;
  const end = o.takenOutAt ?? now;
  if (new Date(o.readyAt) > new Date(end)) return null;
  return between(new Date(o.checkedInAt) > new Date(o.readyAt) ? o.checkedInAt : o.readyAt, end);
}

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
  const [removing, setRemoving] = useState<number | null>(null);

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

  async function remove(o: Order, restaurant: string) {
    if (!o.arrivalId) return;
    if (!window.confirm(`Remove the check-in for order #${o.number} at ${restaurant}?\n\nIt comes off the tablet and out of the numbers. This cannot be undone.`)) return;
    setRemoving(o.arrivalId);
    try {
      const res = await fetch("/api/admin/action", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "remove_arrival", id: o.arrivalId }) });
      if (!res.ok) throw new Error("failed");
    } catch {
      setFailed(true);
    }
    await load();
    setRemoving(null);
  }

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
          <p className="who">Signed in as {admin} · today&apos;s pickups, updated every 10 seconds</p>
        </div>
        <nav className="row"><a className="btn ghost" href="/admin">Settings</a></nav>
      </header>
      {failed && <p className="notice bad" role="alert">The orders could not be loaded{data ? ", so this may be out of date" : ""}.</p>}
      {!data && !failed && <div className="guest"><div className="skeleton" aria-label="Loading" /></div>}

      {data?.locations.map((l) => {
        // Only guests who asked for a pickup by checking in. Every other order Toast holds today is
        // just something a guest could check in for, and is counted, not listed.
        const arrived = l.orders.filter((o) => o.checkedInAt);
        const waiting = l.orders.filter((o) => o.checkedInAt && !o.takenOutAt && o.status !== "voided");
        const done = l.orders.filter((o) => o.takenOutAt);
        const waits = done.map((o) => between(o.checkedInAt!, o.takenOutAt!)).sort((a, b) => a - b);
        const handoffs = done.map((o) => handoff(o, data.now)).filter((s): s is number => s !== null).sort((a, b) => a - b);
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
              <div><strong>{arrived.length}</strong>guests checked in today</div>
              <div><strong>{waiting.length}</strong>guests waiting now</div>
              <div><strong>{done.length}</strong>taken out</div>
              <div><strong>{waits.length ? mins(waits[Math.floor(waits.length / 2)]) : "–"}</strong>typical wait</div>
              <div><strong>{handoffs.length ? mins(handoffs[Math.floor(handoffs.length / 2)]) : "–"}</strong>typical handoff (ready and here, until taken out)</div>
            </div>
            <p className="meta">{l.orders.filter((o) => !o.checkedInAt && (o.status === "preparing" || o.status === "ready")).length} open orders from Toast that a guest could still check in for (not listed).</p>
            {arrived.length === 0 ? <p className="meta">No guest has checked in yet today.</p> : (
              <div className="scroll">
                <table>
                  <thead><tr><th>Order</th><th>Status</th><th>Due</th><th>Ready</th><th>Arrived</th><th>Car</th><th>Wait</th><th>Handoff</th><th aria-label="Remove" /></tr></thead>
                  <tbody>
                    {arrived.map((o) => {
                      const s = stage(o);
                      const wait = o.checkedInAt ? between(o.checkedInAt, o.takenOutAt ?? data.now) : null;
                      return (
                        <tr key={`${o.number}-${o.updatedAt}`} className={s.tone === "wait" ? "here" : ""}>
                          <td><strong>#{o.number}</strong></td>
                          <td><span className={`pill ${s.tone}`}>{s.label}</span>{s.tone === "wait" && !o.seenAt && <span className="meta"> not yet tapped</span>}</td>
                          <td>{time(o.expectedAt)}</td>
                          <td>{time(o.readyAt)}</td>
                          <td>{time(o.checkedInAt)}</td>
                          <td>{o.car ?? ""}</td>
                          <td>{wait === null ? "" : `${mins(wait)}${o.takenOutAt ? "" : " so far"}`}</td>
                          <td>{(() => { const h = o.status === "voided" ? null : handoff(o, data.now); return h === null ? "" : `${mins(h)}${o.takenOutAt ? "" : " so far"}`; })()}</td>
                          <td><button type="button" className="btn danger" style={{ padding: "4px 10px", fontSize: "0.85rem" }} disabled={removing === o.arrivalId} onClick={() => remove(o, l.name)}>{removing === o.arrivalId ? "Removing…" : "Remove"}</button></td>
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
          <p className="hint">
            Orders are wiped every night; only these counts are kept. Wait is from arriving to taken out. Handoff is from when the guest was here and the order was ready, to taken out.
            {data.handoffsUnsent > 0 && ` ${data.handoffsUnsent} handoff time(s) not yet sent to BunOS.`}
          </p>
          {data.days.length === 0 ? <p className="meta">Nothing yet.</p> : (
            <table>
              <thead><tr><th>Date</th><th>Restaurant</th><th>Guests checked in</th><th>Typical wait</th><th>Typical handoff</th></tr></thead>
              <tbody>
                {data.days.map((d) => (
                  <tr key={`${d.date}-${d.slug}`}>
                    <td>{d.date}</td>
                    <td>{data.locations.find((l) => l.slug === d.slug)?.name ?? d.slug}</td>
                    <td>{d.arrivals}</td>
                    <td>{d.medianWaitSeconds === null ? "–" : mins(d.medianWaitSeconds)}</td>
                    <td>{d.medianHandoffSeconds == null ? "–" : mins(d.medianHandoffSeconds)}</td>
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
