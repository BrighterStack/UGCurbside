// Turns one Toast order into the few fields the curbside database keeps.
// Every order can be picked up curbside except delivery and dine-in orders.
// No guest names, items, prices or full phone numbers leave this function.

import { cleanCar } from "../lib/text";

export type ToastOrder = {
  guid: string;
  displayNumber?: string | number | null;
  businessDate?: number | null;
  promisedDate?: string | null;
  estimatedFulfillmentDate?: string | null;
  voided?: boolean | null;
  deleted?: boolean | null;
  /**
   * The customer's address. Toast fills this in on online pickup orders too; only a real delivery
   * has a deliveryState (PENDING, IN_PROGRESS, DELIVERED...).
   */
  deliveryInfo?: { deliveryState?: string | null; [other: string]: unknown } | null;
  /** Set when the order is on a table: dine-in. */
  table?: unknown;
  /** The order's dining option; what kind it is (delivery or not) comes from the restaurant's settings. */
  diningOption?: { guid?: string | null } | null;
  curbsidePickupInfo?: {
    transportColor?: string | null;
    transportDescription?: string | null;
  } | null;
  checks?: Array<{
    voided?: boolean | null;
    deleted?: boolean | null;
    customer?: { phone?: string | null } | null;
    /** OPEN until the check is paid; then PAID or CLOSED. */
    paymentStatus?: string | null;
    totalAmount?: number | null;
    selections?: Array<ToastSelection> | null;
  }> | null;
};

/** An item on a check, or a choice inside one (a combo's side, a sandwich's toppings). */
type ToastSelection = {
  voided?: boolean | null;
  fulfillmentStatus?: string | null;
  displayName?: string | null;
  salesCategory?: { guid?: string | null } | null;
  modifiers?: Array<ToastSelection> | null;
};

/**
 * Toast's sales categories that mean "this is a drink", by their Toast id (the key cannot read
 * their names). Bao: Drinks. Bun Burger: Drinks, and the "... + Side + Drink" combos, whose drink
 * is part of the combo and not a line of its own.
 */
export const DRINK_SALES_CATEGORIES = new Set([
  "e56da60e-e279-4d6b-8f71-5ff13a72367b",
  "af605238-52e2-4527-9f69-55e1b84bf0d8",
  "504eea0a-6e05-4a0c-86ed-0a700fe66756",
]);

/** A drink, a combo that comes with one, or an item with a drink among its choices. */
function isDrink(s: ToastSelection, depth = 0): boolean {
  if (!s || s.voided) return false;
  if (DRINK_SALES_CATEGORIES.has(s.salesCategory?.guid ?? "")) return true;
  if (typeof s.displayName === "string" && /\+\s*drink\b/i.test(s.displayName)) return true;
  return depth < 3 && Array.isArray(s.modifiers) && s.modifiers.some((m) => isDrink(m, depth + 1));
}

export type OrderRow = {
  toastOrderGuid: string;
  orderNumber: string;
  businessDate: number;
  phoneLast4: string | null;
  car: string | null;
  /** Yes or no only; which drink, and everything else ordered, is not kept. */
  hasDrinks: boolean;
  expectedPickupAt: string | null;
  status: "preparing" | "ready" | "voided";
  /** False only when Toast says a check with something owing on it is still open. Never an amount. */
  paid: boolean;
};

/**
 * Returns null for delivery and dine-in orders, and for anything malformed.
 *  - Delivery: the order has a delivery state. (An address alone is not enough: online pickup
 *    orders carry one too.)
 *  - Dine-in: the order is on a table.
 *  - Either: its dining option is one the restaurant has set up as delivery or dine-in
 *    (leftOut: those dining options' ids, from Toast's settings for the restaurant).
 */
export function mapOrder(order: ToastOrder, leftOut: ReadonlySet<string> = new Set()): OrderRow | null {
  if (!order || typeof order.guid !== "string" || !order.guid) return null;
  if (order.deliveryInfo && typeof order.deliveryInfo === "object" && order.deliveryInfo.deliveryState) return null;
  if (order.table) return null;
  if (typeof order.diningOption?.guid === "string" && leftOut.has(order.diningOption.guid)) return null;
  const displayNumber = typeof order.displayNumber === "number" ? String(order.displayNumber) : order.displayNumber;
  if (typeof displayNumber !== "string" || !/^[A-Za-z0-9-]{1,12}$/.test(displayNumber.trim())) return null;
  if (!Number.isInteger(order.businessDate) || !order.businessDate) return null;
  const promised = [order.promisedDate, order.estimatedFulfillmentDate]
    .find((d) => typeof d === "string" && !Number.isNaN(Date.parse(d.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"))));

  const checks = (Array.isArray(order.checks) ? order.checks : []).filter((c) => c && !c.voided && !c.deleted);
  const selections = checks.flatMap((c) => (Array.isArray(c.selections) ? c.selections : [])).filter((s) => s && !s.voided);

  let status: OrderRow["status"] = "preparing";
  if (order.voided || order.deleted || checks.length === 0) status = "voided";
  else if (selections.length > 0 && selections.every((s) => s.fulfillmentStatus === "READY")) status = "ready";

  const digits = checks
    .map((c) => (typeof c.customer?.phone === "string" ? c.customer.phone : "").replace(/\D/g, ""))
    .find((d) => d.length >= 4);
  // The car is known only when the guest chose curbside while ordering; otherwise they type it on arrival.
  const curbside = order.curbsidePickupInfo && typeof order.curbsidePickupInfo === "object" ? order.curbsidePickupInfo : {};
  const car = cleanCar(
    [curbside.transportColor, curbside.transportDescription]
      .filter((part): part is string => typeof part === "string")
      .join(" "),
  );

  return {
    toastOrderGuid: order.guid,
    orderNumber: displayNumber.trim(),
    businessDate: order.businessDate as number,
    phoneLast4: digits ? digits.slice(-4) : null,
    car: car || null,
    hasDrinks: selections.some((s) => isDrink(s)),
    expectedPickupAt: promised ? new Date(Date.parse(promised.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"))).toISOString() : null,
    status,
    // A check with nothing on it (a comp, or one not rung in yet) has nothing to pay.
    paid: !checks.some((c) => c.paymentStatus === "OPEN" && c.totalAmount !== 0),
  };
}
