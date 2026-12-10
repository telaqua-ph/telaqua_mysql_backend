/**
 * Mixed cart on the website: pH meter + pH Buffer Sachet Set packs in one order.
 *
 * The order stays a single TAQ order (one payment, one shipment). The sachet
 * packs ride on it as a "website" sachet add-on:
 *   - price: packs × ₹499 added to the order total (coupons apply to the meter only)
 *   - stock: packs × 3 single sachets from sachet stock
 *   - number: the sachet line gets its own TAS-xxxxxx number for the invoice
 * Dashboard / inventory already count orders.sachet_addon_qty as sachets.
 */
import { pool, query as defaultQuery } from "../config/db.js";
import { getProduct, PH_METER_SKU, SACHET_SKU, stockUnitsFor } from "./productCatalog.js";
import { nextOrderNumber } from "./orderNumber.js";
import { applyAlertFlags, assertStockAvailable, recordHistory } from "./inventoryService.js";

export const MAX_WEBSITE_SACHET_PACKS = 10;

function round2(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

/** Read sachet_packs from a website checkout body. Only allowed with the pH meter. */
export function parseSachetPacks(body, sku = PH_METER_SKU) {
  const raw = body?.sachet_packs ?? body?.sachetPacks;
  if (raw === undefined || raw === null || raw === "") return { packs: 0 };
  const packs = Number(raw);
  if (!Number.isInteger(packs) || packs < 0 || packs > MAX_WEBSITE_SACHET_PACKS) {
    return { error: `sachet_packs must be a whole number from 0 to ${MAX_WEBSITE_SACHET_PACKS}` };
  }
  if (packs > 0 && sku !== PH_METER_SKU) {
    return { error: "sachet_packs can only be added to a pH meter order" };
  }
  return { packs };
}

export function sachetPackPrice() {
  return getProduct(SACHET_SKU).fixedPrice;
}

/** Add the packs to a pH meter pricing result (after coupon / prepaid discount). */
export function addSachetPacksToPricing(pricing, packs) {
  const count = Number(packs) || 0;
  if (!count || !pricing || pricing.error) return pricing;
  const amount = round2(count * sachetPackPrice());
  return {
    ...pricing,
    original_amount: round2(Number(pricing.original_amount) + amount),
    total_amount: round2(Number(pricing.total_amount) + amount),
    sachet_packs: count,
    sachet_packs_amount: amount,
  };
}

/** Stock check for the packs (sachet stock is in single sachets; 1 pack = 3). */
export async function assertSachetPacksAvailable(packs) {
  if (!packs) return { ok: true };
  const check = await assertStockAvailable(packs, SACHET_SKU);
  if (check.ok) return check;
  return { ...check, message: `Only ${check.available ?? 0} pH Buffer Sachet Set pack(s) left in stock.` };
}

let columnReady = null;
export function ensureSachetAddonNumberColumn({ query = defaultQuery } = {}) {
  if (!columnReady) {
    columnReady = query("SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'sachet_addon_number'")
      .then(({ rows }) => rows.length ? undefined : query('ALTER TABLE orders ADD COLUMN sachet_addon_number VARCHAR(20) NULL'))
      .catch((error) => { columnReady = null; throw error; });
  }
  return columnReady;
}

/**
 * Save the packs on the order (sachet add-on columns + TAS number).
 * paymentMethod: 'razorpay' | 'cod' | 'cod_advance'. Does not touch stock.
 */
export async function saveWebsiteSachetPacks(orderId, packs, { paymentMethod = "cod", query = defaultQuery } = {}) {
  const count = Number(packs) || 0;
  if (!count) return null;
  await ensureSachetAddonNumberColumn({ query });
  const tasNumber = await nextOrderNumber({ orderId, sku: SACHET_SKU }, { query });
  const sachets = stockUnitsFor(SACHET_SKU, count);
  const amount = round2(count * sachetPackPrice());
  await query(
    `UPDATE orders
     SET sachet_addon = 'paid', sachet_addon_qty = ?, sachet_addon_amount = ?,
         sachet_addon_payment_method = ?, sachet_addon_number = ?, sachet_addon_updated_at = UTC_TIMESTAMP()
     WHERE id = ?`,
    [sachets, amount, `website_${paymentMethod}`, tasNumber, orderId]
  );
  return { tasNumber, packs: count, sachets, amount };
}

/**
 * Take the order's website sachets out of sachet stock once (SALE line linked by
 * order_id). Safe to call again: an existing sachet SALE line for the order skips it.
 * Pass a client inside a transaction, or nothing to use its own.
 */
export async function deductWebsiteSachets(orderId, { client = null, orderNumber = null } = {}) {
  const own = !client;
  const db = client || (await pool.connect());
  try {
    if (own) await db.query("BEGIN");
    const { rows: orderRows } = await db.query(
      // Only columns from the product-sku migration: this can run inside the payment
      // transaction, where an ALTER TABLE (implicit commit) must never happen.
      `SELECT sachet_addon_qty, sachet_addon_payment_method, order_number FROM orders WHERE id = ?`,
      [orderId]
    );
    const order = orderRows[0];
    const sachets = Number(order?.sachet_addon_qty || 0);
    const isWebsite = String(order?.sachet_addon_payment_method || "").startsWith("website_");
    if (!order || !sachets || !isWebsite) {
      if (own) await db.query("ROLLBACK");
      return { status: "none" };
    }
    const existing = await db.query(
      `SELECT id FROM inventory_history WHERE order_id = ? AND sku = ? AND transaction_type = 'SALE' LIMIT 1`,
      [orderId, SACHET_SKU]
    );
    if (existing.rows[0]) {
      if (own) await db.query("ROLLBACK");
      return { status: "already" };
    }
    const locked = await db.query(`SELECT * FROM inventory WHERE sku = ? FOR UPDATE`, [SACHET_SKU]);
    const inv = locked.rows[0];
    if (!inv) {
      if (own) await db.query("ROLLBACK");
      return { status: "no_inventory" };
    }
    const previousStock = Number(inv.current_stock);
    const newStock = previousStock - sachets;
    if (newStock < 0) {
      if (own) await db.query("ROLLBACK");
      return { status: "insufficient_stock", available: previousStock };
    }
    await db.query(`UPDATE inventory SET current_stock = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [newStock, inv.id]);
    await recordHistory(db, {
      inventory_id: inv.id,
      sku: SACHET_SKU,
      quantity_change: -sachets,
      transaction_type: "SALE",
      order_id: orderId,
      order_number: null,
      reason: `Website sachet packs with ${orderNumber || order.order_number || `order ${orderId}`}`,
      previous_stock: previousStock,
      new_stock: newStock,
      admin_id: null,
    });
    await applyAlertFlags(db, { ...inv, current_stock: newStock }, previousStock);
    if (own) await db.query("COMMIT");
    return { status: "deducted", sachets };
  } catch (error) {
    if (own) { try { await db.query("ROLLBACK"); } catch { /* ignore */ } }
    console.error("Website sachet stock deduction failed:", orderId, error?.message);
    return { status: "error" };
  } finally {
    if (own) db.release();
  }
}

/** Website sachet packs on an order row (null when there are none). */
export function websiteSachetsForOrder(order) {
  const method = String(order?.sachet_addon_payment_method || "");
  const sachets = Number(order?.sachet_addon_qty || 0);
  if (!method.startsWith("website_") || sachets <= 0) return null;
  const perPack = stockUnitsFor(SACHET_SKU, 1);
  const packs = Math.max(1, Math.round(sachets / perPack));
  const amount = round2(Number(order.sachet_addon_amount ?? packs * sachetPackPrice()));
  return { packs, sachets, amount, number: order.sachet_addon_number || null };
}

/** Load the sachet add-on columns for an order (older databases: null). */
export async function loadWebsiteSachets(orderId, { query = defaultQuery } = {}) {
  try {
    const { rows } = await query(
      `SELECT sachet_addon_qty, sachet_addon_amount, sachet_addon_payment_method, sachet_addon_number
       FROM orders WHERE id = ? LIMIT 1`,
      [orderId]
    );
    return websiteSachetsForOrder(rows[0]);
  } catch (error) {
    if (error?.code === "ER_BAD_FIELD_ERROR") return null;
    throw error;
  }
}

/** Split an order's product total into the meter part and the sachet part. */
export function splitMixedTotals(productTotal, sachets, gstRate = 18) {
  const sachetTotal = round2(sachets?.amount || 0);
  const meterTotal = round2(Number(productTotal) - sachetTotal);
  const rate = Number(gstRate) || 18;
  const meterTaxable = round2(meterTotal / (1 + rate / 100));
  const sachetTaxable = round2(sachetTotal / (1 + rate / 100));
  return {
    meterTotal, meterTaxable, meterGst: round2(meterTotal - meterTaxable),
    sachetTotal, sachetTaxable, sachetGst: round2(sachetTotal - sachetTaxable),
  };
}
