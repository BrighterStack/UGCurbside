// Decides when to raise an alert that orders cannot be pulled from Toast, and sends it to BunOS,
// which delivers the message (WhatsApp). No order data is ever in an alert.
import { randomUUID } from "node:crypto";

export const ALERT_AFTER_MS = 2 * 60_000; // the same 2 minutes after which the tablet turns red
export const REMIND_EVERY_MS = 30 * 60_000;

export type Alert = { id: string; type: "toast_sync_failed" | "toast_sync_recovered" | "test"; slug: string; name: string; title: string; detail: string; createdAt: string };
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
