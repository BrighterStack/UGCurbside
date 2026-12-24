import assert from "node:assert/strict";
import { test } from "node:test";
import { mapOrder, type ToastOrder } from "../worker/map";

const base: ToastOrder = {
  guid: "g1",
  displayNumber: "42",
  businessDate: 20261221,
  promisedDate: "2026-12-21T18:30:00.000+0000",
  curbsidePickupInfo: { transportColor: "Blue", transportDescription: "Honda Civic" },
  checks: [{ customer: { phone: "(555) 123-4567" }, selections: [{ fulfillmentStatus: "SENT" }, { fulfillmentStatus: "READY" }] }],
};

test("keeps only the curbside fields", () => {
  assert.deepEqual(mapOrder(base), {
    toastOrderGuid: "g1",
    orderNumber: "42",
    businessDate: 20261221,
    phoneLast4: "4567",
    car: "Blue Honda Civic",
    hasDrinks: false,
    expectedPickupAt: "2026-12-21T18:30:00.000Z",
    status: "preparing",
    paid: true,
  });
});

test("an order is unpaid only while Toast has an open check with something owing", () => {
  const check = base.checks![0];
  assert.equal(mapOrder({ ...base, checks: [{ ...check, paymentStatus: "OPEN", totalAmount: 12.5 }] })?.paid, false);
  assert.equal(mapOrder({ ...base, checks: [{ ...check, paymentStatus: "PAID", totalAmount: 12.5 }] })?.paid, true);
  assert.equal(mapOrder({ ...base, checks: [{ ...check, paymentStatus: "CLOSED", totalAmount: 12.5 }] })?.paid, true);
  assert.equal(mapOrder({ ...base, checks: [{ ...check, paymentStatus: "OPEN", totalAmount: 0 }] })?.paid, true, "nothing owing");
  assert.equal(mapOrder({ ...base, checks: [{ ...check, paymentStatus: "OPEN", totalAmount: 9, voided: true }, { ...check, paymentStatus: "PAID" }] })?.paid, true, "a voided check does not count");
  assert.equal(Object.keys(mapOrder({ ...base, checks: [{ ...check, paymentStatus: "OPEN", totalAmount: 12.5 }] })!).some((k) => /amount|total/i.test(k)), false, "no amount is kept");
});

test("every order can be picked up curbside, except delivery and dine-in", () => {
  const takeout = mapOrder({ ...base, curbsidePickupInfo: null, diningOption: { guid: "opt-takeout" } });
  assert.equal(takeout?.orderNumber, "42");
  assert.equal(takeout?.car, null, "no car on the order: the guest types it on arrival");
  const address = { address1: "1 Main St" };
  assert.ok(mapOrder({ ...base, deliveryInfo: { ...address, deliveryState: null } }), "online pickup orders carry an address too");
  assert.equal(mapOrder({ ...base, deliveryInfo: { ...address, deliveryState: "PENDING" } }), null, "a delivery in progress");
  assert.equal(mapOrder({ ...base, deliveryInfo: { ...address, deliveryState: "DELIVERED" } }), null);
  assert.equal(mapOrder({ ...base, curbsidePickupInfo: null, table: { guid: "t1" } }), null, "an order on a table");
  const leftOut = new Set(["opt-delivery", "opt-dine-in"]);
  assert.equal(mapOrder({ ...base, diningOption: { guid: "opt-delivery" } }, leftOut), null, "a delivery dining option");
  assert.equal(mapOrder({ ...base, diningOption: { guid: "opt-dine-in" } }, leftOut), null, "a dine-in dining option");
  assert.ok(mapOrder({ ...base, diningOption: { guid: "opt-takeout" } }, leftOut));
});

test("ready once every item is bumped, ignoring voided items", () => {
  const order = { ...base, checks: [{ selections: [{ fulfillmentStatus: "READY" }, { fulfillmentStatus: "NEW", voided: true }] }] };
  assert.equal(mapOrder(order)?.status, "ready");
  assert.equal(mapOrder(order)?.phoneLast4, null);
});

test("voided orders and orders with every check voided are voided", () => {
  assert.equal(mapOrder({ ...base, voided: true })?.status, "voided");
  assert.equal(mapOrder({ ...base, checks: [{ voided: true }] })?.status, "voided");
});

test("malformed orders are skipped, not thrown", () => {
  for (const bad of [null, {}, { ...base, guid: 7 }, { ...base, displayNumber: { x: 1 } }, { ...base, businessDate: "today" }, { ...base, displayNumber: "<script>" }]) {
    assert.equal(mapOrder(bad as unknown as ToastOrder), null);
  }
  assert.equal(mapOrder({ ...base, promisedDate: "not a date", estimatedFulfillmentDate: null })?.expectedPickupAt, null);
  assert.equal(mapOrder({ ...base, displayNumber: 42 })?.orderNumber, "42");
});

test("car text is cleaned: no phone numbers, control or direction characters", () => {
  const order = { ...base, curbsidePickupInfo: { transportColor: "Red\u202E", transportDescription: "Jeep call 5551234567 e\u0301\u0301\u0301" } };
  assert.equal(mapOrder(order)?.car, "Red Jeep call \u00e9");
});

test("an order has drinks when it has a drink, a combo with one, or a drink among an item's choices", () => {
  const drinks = (selections: NonNullable<NonNullable<ToastOrder["checks"]>[number]["selections"]>) =>
    mapOrder({ ...base, checks: [{ selections }] })?.hasDrinks;
  const drink = { salesCategory: { guid: "af605238-52e2-4527-9f69-55e1b84bf0d8" }, displayName: "Fountain Soda" };
  assert.equal(drinks([{ displayName: "Classic Burger", salesCategory: { guid: "429c893a-8394-4f1c-8b3c-fd2da56fa456" } }]), false);
  assert.equal(drinks([{ displayName: "Classic Burger" }, drink]), true);
  assert.equal(drinks([{ displayName: "Sandwich + Side + Drink" }]), true, "a combo that comes with a drink");
  assert.equal(drinks([{ displayName: "Kids Meal", modifiers: [{ displayName: "Fries" }, drink] }]), true, "a drink chosen inside an item");
  assert.equal(drinks([{ ...drink, voided: true }, { displayName: "Fries" }]), false, "a voided drink does not count");
  assert.equal(drinks([{ displayName: "CHICKEN LUNCH SPECIAL COMBO" }]), false, "a combo with no drink in it");
});
