import { db } from "./server";

export type GuestState = "matched" | "preparing" | "late" | "ready" | "on_its_way" | "cancelled";

export type GuestStatus = {
  state: GuestState;
  /** The restaurant the order is at. */
  slug: string;
  orderNumber: string;
  /** The car the guest gave; before check-in, the car on the order. */
  car: string | null;
  /** True when Toast has not synced for over 2 minutes, so the status may be behind. */
  stale: boolean;
  /**
   * The kitchen has started: from 15 minutes before the time the order is due. An order with no
   * due time, or one due within 15 minutes of being placed, is started straight away.
   */
  preparing: boolean;
  /** Not checked in, and more than 10 minutes before the order is due: check-in is not open yet. */
  tooEarly: boolean;
  /** When check-in opens, if it is too early. */
  checkInFrom: string | null;
  /** Not checked in, and Toast says the order has not been paid: check-in waits until it is. */
  unpaid: boolean;
};

const LATE_AFTER_MS = 10 * 60_000;
const STALE_AFTER_MS = 2 * 60_000;
const PREPARING_BEFORE_MS = 15 * 60_000;
const CHECK_IN_BEFORE_MS = 10 * 60_000;
/** How long "On its way" stays on the guest's phone before the page goes back to the order form. */
export const DONE_FOR_MS = 10 * 60_000;

/** The guest's view of one order, or null if the session no longer applies. */
export async function guestStatus(orderToken: string): Promise<GuestStatus | null> {
  const { rows } = await db().query("SELECT * FROM web_order_status($1)", [orderToken]);
  const row = rows[0];
  if (!row) return null;

  // A finished order is not kept on the phone: a guest who opens the link again later, usually
  // for their next order, gets the order form, not an old "On its way".
  if (row.status !== "voided") {
    if (row.taken_out_at && Date.now() - new Date(row.taken_out_at).getTime() > DONE_FOR_MS) return null;
    if (!row.taken_out_at && row.status === "picked_up") return null;
  }

  let state: GuestState;
  if (row.status === "voided") state = "cancelled";
  else if (row.taken_out_at) state = "on_its_way";
  else if (!row.checked_in_at) state = row.status === "picked_up" ? "on_its_way" : "matched";
  else if (row.status === "ready") state = "ready";
  else if (row.expected_pickup_at && Date.now() > new Date(row.expected_pickup_at).getTime() + LATE_AFTER_MS) state = "late";
  else state = "preparing";

  const due = row.expected_pickup_at ? new Date(row.expected_pickup_at).getTime() : null;
  const tooEarly = state === "matched" && due !== null && Date.now() < due - CHECK_IN_BEFORE_MS;

  const stale = !row.last_sync_at || Date.now() - new Date(row.last_sync_at).getTime() > STALE_AFTER_MS;

  return {
    state,
    unpaid: state === "matched" && row.paid === false,
    preparing: state !== "cancelled" && (state !== "matched" || due === null || Date.now() >= due - PREPARING_BEFORE_MS),
    tooEarly,
    checkInFrom: tooEarly ? new Date(due! - CHECK_IN_BEFORE_MS).toISOString() : null,
    slug: row.slug,
    orderNumber: row.order_number,
    car: row.car ?? row.order_car,
    stale,
  };
}
