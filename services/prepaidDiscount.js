/**
 * Prepaid pricing: online (prepaid) orders get ₹300 off per unit compared with
 * the COD price. Example: campaign price ₹1,799 → COD ₹1,799, prepaid ₹1,499.
 * Keep PREPAID_DISCOUNT_PER_UNIT in sync with js/cart.js on the website.
 */
import { pool } from "../config/db.js";

// 5 Dec 2026: same price for prepaid and COD (₹1,799) — no prepaid discount.
export const PREPAID_DISCOUNT_PER_UNIT = 0;

function round2(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

/** Return pricing with the prepaid discount applied (never below ₹1 per unit). */
export function applyPrepaidDiscount(pricing, quantity) {
  if (!pricing || pricing.error) return pricing;
  const qty = Math.max(1, Number(quantity) || 1);
  const perUnit = Math.min(PREPAID_DISCOUNT_PER_UNIT, Math.max(0, Number(pricing.unit_price) - 1));
  if (!(perUnit > 0)) return { ...pricing, prepaid_discount: 0 };
  const extra = round2(perUnit * qty);
  return {
    ...pricing,
    unit_price: round2(Number(pricing.unit_price) - perUnit),
    discount_amount: round2(Number(pricing.discount_amount || 0) + extra),
    total_amount: round2(Number(pricing.total_amount) - extra),
    prepaid_discount: extra,
  };
}

let columnReady = null;
/** orders.prepaid_discount keeps the prepaid part of discount_amount (for invoices and reports). */
export function ensurePrepaidDiscountColumn({ db = pool } = {}) {
  if (!columnReady) {
    columnReady = db
      .query("ALTER TABLE orders ADD COLUMN IF NOT EXISTS prepaid_discount DECIMAL(10,2) NOT NULL DEFAULT 0")
      .catch((error) => { columnReady = null; throw error; });
  }
  return columnReady;
}

/** Save the prepaid discount on an order. Never throws: pricing is already stored in discount_amount. */
export async function recordPrepaidDiscount(orderId, amount, { db = pool } = {}) {
  const value = round2(amount);
  if (!orderId || !(value > 0)) return;
  try {
    await ensurePrepaidDiscountColumn({ db });
    await db.query("UPDATE orders SET prepaid_discount = ? WHERE id = ?", [value, orderId]);
  } catch (error) {
    console.error("Could not record prepaid discount:", error?.message);
  }
}
