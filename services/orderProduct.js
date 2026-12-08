/**
 * Database helpers for the product (sku) on an order.
 */
import { query as defaultQuery } from "../config/db.js";
import { isMissingColumnError, isMissingTableError } from "../lib/dbErrors.js";
import { PH_METER_SKU } from "./productCatalog.js";

const MIGRATION_MESSAGE =
  "Sachet orders are not set up on the server yet. Run npm run migrate:product-sku.";

/**
 * Store a non-default sku on a just-created order. If the database has not been
 * migrated, the half-created order is removed so it can never be shipped or
 * counted as a pH meter.
 */
export async function saveOrderSku(orderId, sku, { query = defaultQuery } = {}) {
  try {
    await query(`UPDATE orders SET sku = ? WHERE id = ?`, [sku, orderId]);
    return { ok: true };
  } catch (error) {
    if (!isMissingColumnError(error, "sku")) throw error;
    await query(`DELETE FROM orders WHERE id = ?`, [orderId]).catch(() => {});
    console.error("orders.sku missing — run npm run migrate:product-sku");
    return { ok: false, message: MIGRATION_MESSAGE };
  }
}

/** sku of an order; pH meter when the column does not exist yet. */
export async function loadOrderSku(orderId, { query = defaultQuery } = {}) {
  if (!orderId) return PH_METER_SKU;
  try {
    const { rows } = await query(`SELECT sku FROM orders WHERE id = ? LIMIT 1`, [orderId]);
    return String(rows[0]?.sku || "").trim() || PH_METER_SKU;
  } catch (error) {
    if (isMissingColumnError(error, "sku") || isMissingTableError(error)) return PH_METER_SKU;
    throw error;
  }
}
