// Decides when to raise an alert and sends it to BunOS. Two kinds: orders cannot be pulled from
// Toast (BunOS stores these), and a guest is waiting (BunOS notifies owners and managers). A guest
// alert carries the order number and nothing else about the order or the guest.
import { randomUUID } from "node:crypto";

export const ALERT_AFTER_MS = 2 * 60_000; // the same 2 minutes after which the tablet turns red
export const REMIND_EVERY_MS = 30 * 60_000;

export type Alert = {
  id: string;
  type: "toast_sync_failed" | "toast_sync_recovered" | "guest_waiting_no_tablet" | "guest_waiting_after_ready"
    | "bunos_handoffs_refused" | "bunos_handoffs_recovered" | "test";
  /** The restaurant, or null when the alert is about no one restaurant (a test). */
  slug: string | null;
  name: string | null;
  title: string;
  detail: string;
  createdAt: string;
};

export type GuestAlertRow = { arrival_id: string | number; kind: "guest_waiting_no_tablet" | "guest_waiting_after_ready"; slug: string; name: string; order_number: string; minutes: number; /** 0 for the first alert, then 1, 2, ... for each 5-minute reminder. */ repeat?: number };

/**
 * The id is fixed per arrival, kind and reminder number, so a retry after a failed send is never a
 * second alert in BunOS, while each reminder is a new one there.
 */
export function guestAlert(row: GuestAlertRow, now: number = Date.now()): Alert {
  const noTablet = row.kind === "guest_waiting_no_tablet";
  const repeat = row.repeat ?? 0;
  return {
    id: `curbside-${row.kind}-${row.arrival_id}${repeat ? `-r${repeat}` : ""}`,
    type: row.kind,
    slug: row.slug,
    name: row.name,
    title: repeat
      ? (noTablet
        ? `${row.name} curbside: still waiting, ${row.minutes} min. Order #${row.order_number}, and the tablet is not on`
        : `${row.name} curbside: still waiting, ${row.minutes} min since order #${row.order_number} was ready`)
      : (noTablet
        ? `${row.name} curbside: a guest is waiting for order #${row.order_number} and the tablet is not on`
        : `${row.name} curbside: order #${row.order_number} is ready and the guest has waited ${row.minutes} min`),
    detail: noTablet
      ? "A guest checked in for curbside pickup, but no tablet at the restaurant has the pickup screen open, so nobody there has been told."
      : "The guest is here and the order is ready, but nobody has tapped Taking it out.",
    createdAt: new Date(now).toISOString(),
  };
}
type Watch = { failingSince: number | null; alertedAt: number | null };

/**
 * One per worker. Tell it after every pass whether each restaurant could be pulled; it answers
 * with the alerts to send: one when a restaurant has been failing for 2 minutes, a reminder every
 * 30 minutes while it stays down, and one when it works again.
 */
export class AlertTracker {
  private watches = new Map<string, Watch>();

  observe(slug: string, name: string, ok: boolean, detail: string, now: number = Date.now()): Alert | null {
    const watch = this.watches.get(slug) ?? { failingSince: null, alertedAt: null };
    this.watches.set(slug, watch);
    const make = (type: Alert["type"], title: string): Alert =>
      ({ id: randomUUID(), type, slug, name, title, detail, createdAt: new Date(now).toISOString() });

    if (ok) {
      const wasAlerted = watch.alertedAt !== null;
      const minutes = watch.failingSince ? Math.round((now - watch.failingSince) / 60_000) : 0;
      watch.failingSince = null;
      watch.alertedAt = null;
      return wasAlerted ? make("toast_sync_recovered", `Curbside: ${name} is pulling orders from Toast again (was down about ${minutes} min)`) : null;
    }
    watch.failingSince ??= now;
    const due = now - watch.failingSince >= ALERT_AFTER_MS && (watch.alertedAt === null || now - watch.alertedAt >= REMIND_EVERY_MS);
    if (!due) return null;
    const minutes = Math.round((now - watch.failingSince) / 60_000);
    watch.alertedAt = now;
    return make("toast_sync_failed", `Curbside: cannot pull orders from Toast for ${name} (${minutes} min). Guests cannot check in for new orders.`);
  }

  /** Forget restaurants that no longer sync, so a removed Toast ID does not alert forever. */
  keepOnly(slugs: string[]) {
    for (const slug of this.watches.keys()) if (!slugs.includes(slug)) this.watches.delete(slug);
  }
}

export const HANDOFFS_ALERT_AFTER_MS = 10 * 60_000;
export const HANDOFFS_REMIND_EVERY_MS = 6 * 60 * 60_000;

/**
 * Watches the sending of handoff times to BunOS. BunOS has one key for alerts and handoffs, and a
 * new key made there cancels the old one at once, so a key saved in only one box here leaves the
 * handoffs refused while everything else looks fine. Tell it after every pass; it answers with an
 * alert after 10 minutes of refusals, a reminder every 6 hours, and one when sending works again.
 */
export class HandoffSendWatch {
  private failingSince: number | null = null;
  private alertedAt: number | null = null;

  observe(ok: boolean, problem: string, now: number = Date.now()): Alert | null {
    const make = (type: Alert["type"], title: string, detail: string): Alert =>
      ({ id: randomUUID(), type, slug: null, name: null, title, detail, createdAt: new Date(now).toISOString() });
    if (ok) {
      const wasAlerted = this.alertedAt !== null;
      this.failingSince = null;
      this.alertedAt = null;
      return wasAlerted
        ? make("bunos_handoffs_recovered", "Curbside: BunOS is accepting handoff times again", "The handoff times that were waiting are being sent now, under their own dates.")
        : null;
    }
    this.failingSince ??= now;
    const due = now - this.failingSince >= HANDOFFS_ALERT_AFTER_MS && (this.alertedAt === null || now - this.alertedAt >= HANDOFFS_REMIND_EVERY_MS);
    if (!due) return null;
    this.alertedAt = now;
    const minutes = Math.round((now - this.failingSince) / 60_000);
    const waited = minutes >= 120 ? `${Math.round(minutes / 60)} hours` : `${minutes} min`;
    const wrongKey = /HTTP 40[13]\b/.test(problem);
    return make(
      "bunos_handoffs_refused",
      wrongKey
        ? `Curbside: BunOS has refused handoff times for ${waited}: the key is wrong`
        : `Curbside: handoff times have not reached BunOS for ${waited}`,
      wrongKey
        ? "A new curbside key was probably made in BunOS. Paste the current key into both BunOS key boxes on the Curbside settings page. Handoff times are kept for 7 days and sent once the key is right; until then BunOS reports have none."
        : `${problem}. Handoff times are kept for 7 days and sent once BunOS takes them; until then BunOS reports have none.`,
    );
  }
}

export type AlertTarget = { url: string; key: string };

/** Same shape BunOS already takes from our other apps. Returns a short result, never the key. */
export async function sendAlert(target: AlertTarget | null, alert: Alert): Promise<{ ok: boolean; detail: string }> {
  if (!target) return { ok: false, detail: `not sent: no BunOS alerts address is set (${alert.title})` };
  try {
    const res = await fetch(target.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${target.key}`, "Content-Type": "application/json", "Idempotency-Key": alert.id },
      body: JSON.stringify({
        source: "curbside", test: alert.type === "test", id: alert.id, location_id: alert.slug, location_name: alert.name,
        type: alert.type, title: alert.title, details: { reason: alert.detail }, created_at: alert.createdAt,
      }),
      signal: AbortSignal.timeout(10_000),
      redirect: "error",
    });
    return res.ok ? { ok: true, detail: `sent: ${alert.title}` } : { ok: false, detail: `BunOS refused the alert: HTTP ${res.status} (${alert.title})` };
  } catch {
    return { ok: false, detail: `BunOS could not be reached (${alert.title})` };
  }
}
