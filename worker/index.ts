// Private sync worker: copies today's curbside orders from Toast into the curbside
// database every ~30 seconds. It has no HTTP server and only ever reads from Toast.
import { Pool } from "pg";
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

type Location = { id: number; slug: string; toast_restaurant_guid: string; business_date: number };
type SyncState = { businessDate: number; lastFullAt: number; lastSyncAt: number };

async function main() {
  const db = new Pool({ connectionString: env("WORKER_DATABASE_URL"), max: 3 });
  const toast = new ToastClient(
    process.env.TOAST_API_HOST ?? "https://ws-api.toasttab.com",
    env("TOAST_CLIENT_ID"),
    env("TOAST_CLIENT_SECRET"),
  );
  const state = new Map<number, SyncState>();
  let lastCleanupAt = 0;
  let stopping = false;
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => { stopping = true; });

  console.log("sync worker started");
  while (!stopping) {
    const startedAt = Date.now();
    try {
      const { rows: locations } = await db.query<Location>(
        `SELECT id, slug, toast_restaurant_guid, current_business_date(id) AS business_date
         FROM locations WHERE toast_restaurant_guid IS NOT NULL`,
      );
      for (const location of locations) {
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
          const written = await writeOrders(db, location.id, location.business_date, orders);
          state.set(location.id, {
            businessDate: location.business_date,
            lastFullAt: full ? now : prev!.lastFullAt,
            lastSyncAt: now,
          });
          if (full) console.log(`${location.slug}: full sync, ${written} curbside orders`);
        } catch (err) {
          // One restaurant failing must not stop the other. worker_status is left alone, so the
          // tablet's warning and the outage alert fire on their own.
          console.error(`${location.slug}: sync failed:`, err instanceof Error ? err.message : err);
        }
      }
      if (Date.now() - lastCleanupAt > CLEANUP_EVERY_MS) {
        await db.query("SELECT nightly_cleanup()");
        lastCleanupAt = Date.now();
      }
    } catch (err) {
      console.error("sync loop failed:", err instanceof Error ? err.message : err);
    }
    const wait = Math.max(1000, SYNC_EVERY_MS - (Date.now() - startedAt));
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
  await db.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
