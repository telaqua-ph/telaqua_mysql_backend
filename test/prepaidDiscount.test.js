import test from "node:test";
import assert from "node:assert/strict";
import { applyPrepaidDiscount, PREPAID_DISCOUNT_PER_UNIT } from "../services/prepaidDiscount.js";
import { invoiceDiscountNote } from "../services/invoiceService.js";

const pond40 = (qty) => ({ promo_code: "POND40", unit_price: 1799, original_amount: 2999 * qty, discount_amount: 1200 * qty, total_amount: 1799 * qty });

test("prepaid is ₹300 cheaper than COD per unit", () => {
  assert.equal(PREPAID_DISCOUNT_PER_UNIT, 300);
  const one = applyPrepaidDiscount(pond40(1), 1);
  assert.equal(one.total_amount, 1499);
  assert.equal(one.unit_price, 1499);
  assert.equal(one.discount_amount, 1500);
  assert.equal(one.prepaid_discount, 300);
  const two = applyPrepaidDiscount(pond40(2), 2);
  assert.equal(two.total_amount, 2998);
  assert.equal(two.prepaid_discount, 600);
});

test("COD pricing is untouched and errors pass through", () => {
  assert.deepEqual(applyPrepaidDiscount({ error: "x" }, 1), { error: "x" });
});

test("invoice note shows coupon and prepaid discount separately", () => {
  assert.equal(
    invoiceDiscountNote({ promo_code: "POND40", discount_amount: 1500, prepaid_discount: 300 }),
    "Coupon POND40; discount Rs 1200; Prepaid discount Rs 300"
  );
  assert.equal(invoiceDiscountNote({ promo_code: "POND40", discount_amount: 1200 }), "Coupon POND40; discount Rs 1200");
  assert.equal(invoiceDiscountNote({}), undefined);
});
