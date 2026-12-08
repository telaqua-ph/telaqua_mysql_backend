import test from "node:test";
import assert from "node:assert/strict";
import {
  addSachetPacksToPricing, parseSachetPacks, splitMixedTotals, websiteSachetsForOrder,
} from "../services/websiteSachetPacks.js";
import { resolveOrderPricing, buildFinancialSnapshot } from "../services/orderPricing.js";
import { buildSwipePayload } from "../services/invoiceService.js";

test("sachet_packs: only whole numbers 0–10, only with the pH meter", () => {
  assert.equal(parseSachetPacks({}).packs, 0);
  assert.equal(parseSachetPacks({ sachet_packs: 2 }, "telaqua-ph-meter").packs, 2);
  assert.match(parseSachetPacks({ sachet_packs: 11 }).error, /0 to 10/);
  assert.match(parseSachetPacks({ sachet_packs: 1.5 }).error, /0 to 10/);
  assert.match(parseSachetPacks({ sachet_packs: 1 }, "ph-buffer-sachet-3").error, /pH meter/);
});

test("meter price + packs × ₹499 (no coupon on sachets)", async () => {
  const p = await resolveOrderPricing({ quantity: 1, promo_code: null, sku: "telaqua-ph-meter", sachet_packs: 2 });
  assert.equal(p.total_amount, 2999 + 998);
  assert.equal(p.original_amount, 2999 + 998);
  assert.equal(p.unit_price, 2999);
  assert.equal(p.sachet_packs, 2);
  const promo = addSachetPacksToPricing({ unit_price: 1799, original_amount: 2999, discount_amount: 1200, total_amount: 1799 }, 1);
  assert.equal(promo.total_amount, 2298);
  assert.equal(promo.discount_amount, 1200);
  assert.equal(buildFinancialSnapshot(promo).finalTotal, 2298);
});

test("no packs: pricing unchanged", async () => {
  const p = await resolveOrderPricing({ quantity: 1, promo_code: null, sku: "telaqua-ph-meter" });
  assert.equal(p.total_amount, 2999);
  assert.equal(p.sachet_packs, undefined);
});

test("website packs read from the order row; sales add-on is not website", () => {
  assert.deepEqual(
    websiteSachetsForOrder({ sachet_addon_qty: 6, sachet_addon_amount: 998, sachet_addon_payment_method: "website_razorpay", sachet_addon_number: "TAS-000010" }),
    { packs: 2, sachets: 6, amount: 998, number: "TAS-000010" }
  );
  assert.equal(websiteSachetsForOrder({ sachet_addon_qty: 1, sachet_addon_payment_method: "upi" }), null);
  const s = splitMixedTotals(2298, { amount: 499 }, 18);
  assert.equal(s.meterTotal, 1799);
  assert.equal(s.sachetTotal, 499);
});

test("Swipe invoice: meter line (TAQ) + sachet line (TAS) add up to the order total", () => {
  const order = {
    id: 1650, order_number: "TAQ-001650", quantity: 1, unit_price: 1799, total_amount: 2298, final_total: 2298,
    taxable_amount: 1947.46, gst_amount: 350.54, gst_rate: 18, shipping_amount: 0,
    payment_mode: "razorpay", payment_status: "Paid", razorpay_payment_id: "pay_X", payment_method: "upi",
    customer_name: "A", phone: "9999999999", address: "x", city: "y", state: "z", pincode: "500001",
    website_sachets: { packs: 1, sachets: 3, amount: 499, number: "TAS-000010" },
  };
  const payload = buildSwipePayload(order);
  assert.equal(payload.items.length, 2);
  assert.match(payload.items[0].name, /TAQ-001650/);
  assert.equal(payload.items[0].total_amount, 1799);
  assert.equal(payload.items[0].quantity, 1);
  assert.match(payload.items[1].name, /TAS-000010/);
  assert.equal(payload.items[1].total_amount, 499);
  assert.equal(payload.items[1].hsn_code, "38220090");
  assert.equal(Math.round((payload.items[0].total_amount + payload.items[1].total_amount) * 100) / 100, 2298);
  assert.match(payload.reference, /TAQ-001650 \+ TAS-000010/);
});
