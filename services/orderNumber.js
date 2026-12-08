/**
 * Customer-facing order numbers.
 *   pH meter → TAQ-<order id>   (unchanged)
 *   Sachets  → TAS-000001, TAS-000002, … from their own counter
 *
 * The sachet counter is an AUTO_INCREMENT table (sql/add_product_sku.sql):
 * inserting a row returns the next number atomically, so two orders placed in
 * the same second never get the same TAS number. Numbers are never reused.
 */
import { query as defaultQuery } from "../config/db.js";
import { isDuplicateKeyError } from "../lib/dbErrors.js";
import { productForOrder, SACHET_SKU } from "./productCatalog.js";

export function formatOrderNumber(prefix, number) {
  return `${prefix}-${String(number).padStart(6, "0")}`;
}

export async function nextOrderNumber({ orderId, sku }, { query = defaultQuery } = {}) {
  const product = productForOrder({ sku });
  if (sku !== SACHET_SKU) {
    return formatOrderNumber(product.orderPrefix, orderId);
  }
  try {
    const inserted = await query(
      `INSERT INTO order_sequence_tas (order_id) VALUES (?)`,
      [orderId]
    );
    return formatOrderNumber(product.orderPrefix, inserted.insertId);
  } catch (error) {
    if (!isDuplicateKeyError(error)) throw error;
    // Same order asked twice (retry): reuse the number it already has.
    const { rows } = await query(
      `SELECT seq FROM order_sequence_tas WHERE order_id = ? LIMIT 1`,
      [orderId]
    );
    if (!rows[0]) throw error;
    return formatOrderNumber(product.orderPrefix, rows[0].seq);
  }
}
