// Private sync worker: copies today's orders (all but delivery and dine-in) from Toast into the curbside
// database every ~30 seconds. It has no HTTP server and only ever reads from Toast.
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { open } from "../lib/secret-box";
import { type Alert, type AlertTarget, AlertTracker, HandoffSendWatch, type GuestAlertRow, guestAlert, sendAlert } from "./alerts";
import { sendHandoffRemovals, sendHandoffs } from "./handoffs";
import { ToastClient } from "./toast";
import { writeOrders } from "./sync";

const SYNC_EVERY_MS = 30_000;
const FULL_SYNC_EVERY_MS = 10 * 60_000;
const CLEANUP_EVERY_MS = 5 * 60_000;
const OVERLAP_MS = 2 * 60_000;

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

type Location = { id: number; slug: string; name: string; toast_restaurant_guid: string; business_date: number };
type SyncState = { businessDate: number; lastFullAt: number; lastSyncAt: number };
type Settings = { toast: { host: string; clientId: string; clientSecret: string } | null; alerts: AlertTarget | null; data: AlertTarget | null };

/**
 * What the settings page holds for the worker: the Toast keys and where alerts go. Secrets are
 * encrypted there and opened here with SETTINGS_KEY. The TOAST_* variables still work when
 * nothing is saved.
 */
async function readSettings(db: Pool): Promise<Settings> {
  const { rows } = await db.query<{ name: string; value: string }>("SELECT * FROM worker_settings()");
  const saved = new Map(rows.map((r) => [r.name, r.value]));
  const sealed = (name: string) => (saved.has(name) ? open(saved.get(name)!) : undefined);
  const clientId = sealed("toast_client_id") ?? process.env.TOAST_CLIENT_ID;
  const clientSecret = sealed("toast_client_secret") ?? process.env.TOAST_CLIENT_SECRET;
  const url = saved.get("bunos_alert_url");
  const key = sealed("bunos_alert_key");
  const dataUrl = saved.get("bunos_data_url");
  const dataKey = sealed("bunos_data_key");
  return {
    toast: clientId && clientSecret
      ? { host: saved.get("toast_api_host") ?? process.env.TOAST_API_HOST ?? "https://ws-api.toasttab.com", clientId, clientSecret }
      : null,
    alerts: url && /^https:\/\//i.test(url) && key ? { url, key } : null,
    data: dataUrl && /^https:\/\//i.test(dataUrl) && dataKey ? { url: dataUrl, key: dataKey } : null,
  };
}

/** A short, plain reason. Network failures and timeouts all read as "could not be reached". */
const reason = (err: unknown) => {
  const message = err instanceof Error ? err.message : "unknown error";
  return (/^fetch failed$|timed? ?out|aborted/i.test(message) ? "Toast could not be reached" : message).slice(0, 200);
};

const GUEST_ALERTS_EVERY_MS = 5_000;

async function main() {
  const db = new Pool({ connectionString: env("WORKER_DATABASE_URL"), max: 3 });
  const tracker = new AlertTracker();
  const handoffWatch = new HandoffSendWatch();
  const state = new Map<number, SyncState>();
  let toast: ToastClient | null = null;
  let keysInUse: string | null = null; // null until the first look, so the first pass always says where it stands
  let toastProblem: string | null = null; // why Toast cannot be used at all, if it cannot
  let lastLoginCheckAt = 0;
  let lastCleanupAt = 0;
  let lastHandoffsSent: string | null = null;
  let said = "";
  let stopping = false;
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => { stopping = true; });
  const say = (message: string) => { if (message !== said) console.log((said = message)); };
  const report = (key: string, ok: boolean, detail: string) =>
    db.query("SELECT worker_report($1, $2, $3)", [key, ok, detail]).catch((err) => console.error("could not record health:", reason(err)));
  const deliver = async (target: AlertTarget | null, alert: Alert) => {
    const result = await sendAlert(target, alert);
    console.log(`alert ${result.detail}`);
    await report("alert", result.ok, result.detail);
  };

  // A guest waiting with no tablet on, or waiting over 4 minutes with the order ready. Marked
  // sent only when BunOS took it, so one it refused is tried again while the guest still waits.
  let alertsTarget: AlertTarget | null = null;
  const sendGuestAlerts = async () => {
    if (!alertsTarget) return;
    const { rows: due } = await db.query<GuestAlertRow>("SELECT * FROM worker_guest_alerts()");
    for (const row of due) {
      const result = await sendAlert(alertsTarget, guestAlert(row));
      console.log(`alert ${result.detail}`);
      await report("alert", result.ok, result.detail);
      if (!result.ok) break;
      await db.query("SELECT worker_guest_alert_sent($1, $2)", [row.arrival_id, row.kind]);
    }
  };

  console.log("sync worker started");
  while (!stopping) {
    const startedAt = Date.now();
    try {
      // Keys changed on the settings page are picked up on the next pass, with no restart.
      let settings: Settings = { toast: null, alerts: null, data: null };
      try {
        settings = await readSettings(db);
        const fingerprint = settings.toast ? `${settings.toast.host}|${settings.toast.clientId}|${settings.toast.clientSecret}` : "";
        if (fingerprint !== keysInUse) {
          keysInUse = fingerprint;
          toast = settings.toast ? new ToastClient(settings.toast.host, settings.toast.clientId, settings.toast.clientSecret) : null;
          state.clear();
          lastLoginCheckAt = 0;
        }
        toastProblem = toast ? null : "The Toast keys are not set (settings page, API keys)";
      } catch (err) {
        toast = null;
        keysInUse = null;
        toastProblem = `The saved keys could not be read: ${reason(err)}`;
      }

      // Prove the keys by signing in to Toast: when they change, and every 5 minutes after.
      if (toast && Date.now() - lastLoginCheckAt > 5 * 60_000) {
        lastLoginCheckAt = Date.now();
        try {
          await toast.login();
        } catch (err) {
          toastProblem = reason(err);
          lastLoginCheckAt = Date.now() - 4.5 * 60_000; // while it fails, try again in 30 seconds
        }
      }
      say(toastProblem ? `waiting: ${toastProblem}` : "Toast sign-in works");
      await report("toast", !toastProblem, toastProblem ?? "Signed in to Toast");

      if ((await db.query("SELECT worker_take_alert_test() AS asked")).rows[0].asked) {
        await deliver(settings.alerts, {
          id: randomUUID(), type: "test", slug: null, name: null, title: "Test alert from Curbside. Nothing is wrong.",
          detail: "An admin pressed Send a test alert.", createdAt: new Date().toISOString(),
        });
      }

      const { rows: locations } = await db.query<Location>(
        `SELECT id, slug, name, toast_restaurant_guid, current_business_date(id) AS business_date
         FROM locations WHERE toast_restaurant_guid IS NOT NULL`,
      );
      tracker.keepOnly(locations.map((l) => l.slug));
      for (const location of locations) {
        let problem = toastProblem;
        if (!problem && toast) {
          try {
            const prev = state.get(location.id);
            const now = Date.now();
            const full = !prev || prev.businessDate !== location.business_date
              || now - prev.lastFullAt > FULL_SYNC_EVERY_MS
              || now - prev.lastSyncAt > 30 * 60_000;
            const orders = full
              ? await toast.ordersForBusinessDate(location.toast_restaurant_guid, location.business_date)
              : await toast.ordersModifiedBetween(
                  location.toast_restaurant_guid, new Date(prev.lastSyncAt - OVERLAP_MS), new Date(now + 60_000));
            const written = await writeOrders(db, location.id, location.business_date, orders, await toast.leftOutOptions(location.toast_restaurant_guid));
            await report("toast:options", !toast.optionsProblem, toast.optionsProblem ?? "Delivery and dine-in dining options read from Toast");
            state.set(location.id, {
              businessDate: location.business_date,
              lastFullAt: full ? now : prev!.lastFullAt,
              lastSyncAt: now,
            });
            if (full) console.log(`${location.slug}: full sync, ${written} orders (delivery and dine-in left out)`);
          } catch (err) {
            // One restaurant failing must not stop the other. worker_status is left alone, so the
            // tablet's warning fires on its own.
            problem = reason(err);
            console.error(`${location.slug}: sync failed:`, problem);
          }
        }
        await report(`toast:${location.slug}`, !problem, problem ?? "Orders pulled");
        const alert = tracker.observe(location.slug, location.name, !problem, problem ?? "");
        if (alert) await deliver(settings.alerts, alert);
      }
      // A guest waiting with no tablet on, or waiting over 4 minutes with the order ready. Marked
      // sent only when BunOS took it, so one it refused is tried again while the guest still waits.
      alertsTarget = settings.alerts;
      await sendGuestAlerts();
      // Handoff times go to BunOS as they happen; anything unsent waits (up to 7 days) and is retried.
      if (settings.data) {
        const result = await sendHandoffs(db, settings.data);
        if (result.sent) console.log(`sent ${result.sent} handoff time(s) to BunOS`);
        // Reported every pass, also when there was nothing to send: a report that goes quiet reads
        // as "the worker has stopped" on the settings page.
        if (result.sent) lastHandoffsSent = `Last sent ${result.sent} handoff time(s) at ${new Date().toISOString().slice(11, 16)} UTC`;
        // A check-in an admin removed after its handoff was sent: BunOS drops its copy too.
        const removals = result.problem ? { sent: 0, problem: null } : await sendHandoffRemovals(db, settings.data);
        if (removals.sent) console.log(`told BunOS to drop ${removals.sent} removed handoff(s)`);
        const problem = result.problem ?? removals.problem;
        await report("bunos:data", !problem, problem ?? lastHandoffsSent ?? "Nothing waiting to send");
        // Refused for 10 minutes (a wrong key, most often): say so through the alerts address.
        const refused = handoffWatch.observe(!problem, problem ?? "");
        if (refused) await deliver(settings.alerts, refused);
      }
      if (Date.now() - lastCleanupAt > CLEANUP_EVERY_MS) {
        await db.query("SELECT nightly_cleanup()");
        lastCleanupAt = Date.now();
      }
    } catch (err) {
      console.error("sync loop failed:", reason(err));
    }
    // Between passes, look for a waiting guest every 5 seconds, so that alert is not held up to 30.
    const nextPassAt = Date.now() + Math.max(1000, SYNC_EVERY_MS - (Date.now() - startedAt));
    while (!stopping && Date.now() < nextPassAt) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(GUEST_ALERTS_EVERY_MS, Math.max(0, nextPassAt - Date.now()))));
      if (Date.now() < nextPassAt) await sendGuestAlerts().catch((err) => console.error("guest alerts failed:", reason(err)));
    }
  }
  await db.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
