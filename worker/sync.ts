import type { Pool } from "pg";
import { mapOrder, type ToastOrder } from "./map";

/**
 * Writes one batch of Toast orders for a location into the curbside database and
 * records the sync time. Orders from other business dates, and delivery and dine-in orders, are dropped.
 */
export async function writeOrders(db: Pool, locationId: number, businessDate: number, orders: ToastOrder[],
                                  leftOut: ReadonlySet<string> = new Set()): Promise<number> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    let written = 0;
    for (const order of orders) {
      let row;
      try {
        row = mapOrder(order, leftOut);
      } catch {
        row = null; // one malformed order must not stop the rest
      }
      if (!row || row.businessDate !== businessDate) continue;
      await client.query("SAVEPOINT one_order");
      try {
      await client.query(
        `INSERT INTO orders (location_id, toast_order_guid, order_number, business_date, phone_last4, car,
                             expected_pickup_at, status, ready_at, paid, has_drinks)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CASE WHEN $8 = 'ready' THEN now() END, $9, $10)
         ON CONFLICT (location_id, toast_order_guid) DO UPDATE SET
           order_number = EXCLUDED.order_number,
           phone_last4 = EXCLUDED.phone_last4,
           car = EXCLUDED.car,
           expected_pickup_at = EXCLUDED.expected_pickup_at,
           paid = EXCLUDED.paid,
           has_drinks = EXCLUDED.has_drinks,
           -- "picked up" is set by the tablet; Toast can only override it by voiding the order.
           status = CASE WHEN orders.status = 'picked_up' AND EXCLUDED.status <> 'voided'
                         THEN orders.status ELSE EXCLUDED.status END,
           ready_at = CASE WHEN EXCLUDED.status = 'ready' THEN COALESCE(orders.ready_at, now())
                           ELSE orders.ready_at END,
           updated_at = now()`,
        [locationId, row.toastOrderGuid, row.orderNumber, row.businessDate, row.phoneLast4, row.car,
         row.expectedPickupAt, row.status, row.paid, row.hasDrinks],
      );
        await client.query("RELEASE SAVEPOINT one_order");
        written++;
      } catch (err) {
        await client.query("ROLLBACK TO SAVEPOINT one_order");
        console.error("skipped one order:", err instanceof Error ? err.message : err);
      }
    }
    await client.query(
      `INSERT INTO worker_status (location_id, last_sync_at) VALUES ($1, now())
       ON CONFLICT (location_id) DO UPDATE SET last_sync_at = now()`,
      [locationId],
    );
    await client.query("COMMIT");
    return written;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
