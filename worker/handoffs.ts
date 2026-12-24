// Sends each completed handoff (guest arrived, order ready, taken out) to BunOS, once.
import type { Pool } from "pg";
import type { AlertTarget } from "./alerts";

export type Handoff = {
  id: string; slug: string; name: string; order_number: string; business_date: number;
  arrived_at: Date; ready_at: Date | null; taken_out_at: Date; wait_seconds: number; handoff_seconds: number | null;
};

/** What BunOS receives for one handoff. Times are ISO 8601; seconds are whole numbers. */
export function handoffBody(h: Handoff) {
  return {
    source: "curbside",
    type: "curbside_handoff",
    id: `curbside-handoff-${h.id}`,
    location_id: h.slug,
    location_name: h.name,
    order_number: h.order_number,
    business_date: h.business_date,
    arrived_at: h.arrived_at.toISOString(),
    ready_at: h.ready_at ? h.ready_at.toISOString() : null,
    taken_out_at: h.taken_out_at.toISOString(),
    // guest arrived -> taken out
    wait_seconds: h.wait_seconds,
    // later of (arrived, ready) -> taken out; null when Toast never marked the order ready
    handoff_seconds: h.handoff_seconds,
  };
}

/**
 * Sends what is waiting, oldest first, and stops at the first failure so order is kept and a
 * BunOS outage is retried next pass. The Idempotency-Key lets BunOS ignore a repeat.
 */
export async function sendHandoffs(db: Pool, target: AlertTarget): Promise<{ sent: number; problem: string | null }> {
  const { rows } = await db.query<Handoff>("SELECT * FROM worker_handoffs_pending()");
  let sent = 0;
  for (const h of rows) {
    const body = handoffBody(h);
    try {
      const res = await fetch(target.url, {
        method: "POST",
        headers: { Authorization: `Bearer ${target.key}`, "Content-Type": "application/json", "Idempotency-Key": body.id },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
        redirect: "error",
      });
      if (!res.ok) return { sent, problem: `BunOS refused a handoff: HTTP ${res.status}` };
    } catch {
      return { sent, problem: "BunOS could not be reached" };
    }
    await db.query("SELECT worker_handoff_sent($1)", [h.id]);
    sent++;
  }
  return { sent, problem: null };
}

export type HandoffRemoval = { handoff_id: string; slug: string; name: string; order_number: string; business_date: number; removed_at: Date };

/**
 * What BunOS receives when an admin removed a check-in whose handoff it already has. `id` is the
 * id the handoff was sent under, so BunOS can drop that row from its reports.
 */
export function handoffRemovalBody(r: HandoffRemoval) {
  return {
    source: "curbside",
    type: "curbside_handoff_removed",
    id: `curbside-handoff-${r.handoff_id}`,
    location_id: r.slug,
    location_name: r.name,
    order_number: r.order_number,
    business_date: r.business_date,
    removed_at: r.removed_at.toISOString(),
  };
}

/** Sends the removals that are waiting. One BunOS refuses stays queued and is tried again next pass. */
export async function sendHandoffRemovals(db: Pool, target: AlertTarget): Promise<{ sent: number; problem: string | null }> {
  const { rows } = await db.query<HandoffRemoval>("SELECT * FROM worker_handoff_removals_pending()");
  let sent = 0;
  for (const r of rows) {
    const body = handoffRemovalBody(r);
    try {
      const res = await fetch(target.url, {
        method: "POST",
        headers: { Authorization: `Bearer ${target.key}`, "Content-Type": "application/json", "Idempotency-Key": `${body.id}-removed` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
        redirect: "error",
      });
      if (!res.ok) return { sent, problem: `BunOS refused a handoff removal: HTTP ${res.status}` };
    } catch {
      return { sent, problem: "BunOS could not be reached" };
    }
    await db.query("SELECT worker_handoff_removal_sent($1)", [r.handoff_id]);
    sent++;
  }
  return { sent, problem: null };
}
