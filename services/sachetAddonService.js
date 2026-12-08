/**
 * Sachet add-on on a pH meter order — added by the sales team in admin.
 * Quantities are single sachets (stock is counted in single sachets; a ₹499 pack = 3).
 *   none  – no sachets
 *   free  – complimentary pack(s)
 *   paid  – ₹149 per pack, collected by the sales team (UPI / cash / …)
 *
 * The add-on never changes the order total or the courier COD amount: a paid
 * add-on is collected separately by sales and only recorded here. Each pack
 * comes out of sachet stock; removing the add-on (or cancelling / RTO, via the
 * inventory sync) gives it back.
 */
import { pool } from "../config/db.js";
import { applyAlertFlags, dispatchInventoryAlertEmails, recordHistory } from "./inventoryService.js";
import { SACHET_SKU } from "./productCatalog.js";

export const ADDON_PRICE = 149;
export const ADDON_MODES = ["none", "free", "paid"];
export const ADDON_PAYMENT_METHODS = {
  upi: "UPI",
  cash: "Cash",
  bank_transfer: "Bank transfer",
  payment_link: "Payment link",
  other: "Other",
};
export const ADDON_MAX_QTY = 10;

export const ADDON_MIGRATION_MESSAGE =
  "Sachet add-on is not set up on the server yet. Run npm run migrate:product-sku.";

export class AddonError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

/** Validate what the admin sent. Returns normalized values or throws AddonError. */
export function normalizeAddonInput(body = {}) {
  const mode = String(body.sachet_addon ?? body.mode ?? "none").trim().toLowerCase();
  if (!ADDON_MODES.includes(mode)) throw new AddonError("Choose None, Free or Paid ₹149");
  if (mode === "none") return { mode, qty: 0, amount: 0, paymentMethod: null, paymentRef: null };
  const qty = Number(body.sachet_addon_qty ?? body.qty ?? 1);
  if (!Number.isInteger(qty) || qty < 1 || qty > ADDON_MAX_QTY) {
    throw new AddonError(`Sachet quantity must be between 1 and ${ADDON_MAX_QTY}`);
  }
  if (mode === "free") return { mode, qty, amount: 0, paymentMethod: null, paymentRef: null };
  const paymentMethod = String(body.sachet_addon_payment_method ?? body.payment_method ?? "").trim().toLowerCase();
  if (!ADDON_PAYMENT_METHODS[paymentMethod]) throw new AddonError("Choose how the ₹149 was collected");
  const paymentRef = String(body.sachet_addon_payment_ref ?? body.payment_ref ?? "").trim().slice(0, 100) || null;
  return { mode, qty, amount: ADDON_PRICE * qty, paymentMethod, paymentRef };
}

/** True when the request asked for an add-on at all (used by order creation). */
export function wantsAddon(body = {}) {
  const mode = String(body.sachet_addon ?? "").trim().toLowerCase();
  return mode === "free" || mode === "paid";
}

async function hasActiveShipment(client, order) {
  if (String(order.waybill || "").trim()) return true;
  try {
    const { rows } = await client.query(
      `SELECT 1 FROM shipments
       WHERE order_id = ?
         AND COALESCE(TRIM(waybill_number), '') <> ''
         AND LOWER(TRIM(COALESCE(fulfillment_status, ''))) NOT IN ('cancelled', 'canceled')
       LIMIT 1`,
      [order.id]
    );
    return rows.length > 0;
  } catch (error) {
    if (error?.code === "ER_NO_SUCH_TABLE" || error?.code === "ER_BAD_FIELD_ERROR") return false;
    throw error;
  }
}

function addonReason(input, orderNumber, delta) {
  if (delta < 0 && input.mode === "none") return `Sachet add-on removed from ${orderNumber}`;
  if (delta < 0) return `Sachet add-on reduced on ${orderNumber}`;
  const kind = input.mode === "paid"
    ? `Paid ₹${ADDON_PRICE} sachet add-on (${ADDON_PAYMENT_METHODS[input.paymentMethod]})`
    : "Free sachet add-on";
  return `${kind} with ${orderNumber}`;
}

/**
 * Set (add, change or remove) the sachet add-on on an order.
 * @param {{ orderId:number, input:ReturnType<typeof normalizeAddonInput>, adminId?:number, allowAfterShipment?:boolean }} args
 */
export async function setSachetAddon({ orderId, input, adminId = null, allowAfterShipment = false }, { db = pool } = {}) {
  const id = Number(orderId);
  if (!Number.isInteger(id) || id <= 0) throw new AddonError("Invalid order");
  const client = await db.connect();
  const pendingEmails = [];
  try {
    await client.query("BEGIN");
    let order;
    try {
      ({ rows: [order] } = await client.query(
        `SELECT id, order_number, sku, order_status, waybill, sachet_addon, sachet_addon_qty, sachet_addon_payment_method
         FROM orders WHERE id = ? FOR UPDATE`,
        [id]
      ));
    } catch (error) {
      if (error?.code === "ER_BAD_FIELD_ERROR") throw new AddonError(ADDON_MIGRATION_MESSAGE, 503);
      throw error;
    }
    if (!order) throw new AddonError("Order not found", 404);
    if (String(order.sachet_addon_payment_method || "").startsWith("website_")) {
      throw new AddonError("The customer bought these sachet packs on the website (paid in the order total). They can't be changed here — cancel or edit the order instead.", 409);
    }
    if (String(order.sku || "") === SACHET_SKU) {
      throw new AddonError("This is already a sachet order — the add-on is only for pH meter orders");
    }
    if (["cancelled", "canceled"].includes(String(order.order_status || "").trim().toLowerCase()) && input.mode !== "none") {
      throw new AddonError("This order is cancelled");
    }
    if (!allowAfterShipment && await hasActiveShipment(client, order)) {
      throw new AddonError("The courier is already booked for this order. The sachet add-on can only be changed before the shipment is created.", 409);
    }

    const orderNumber = order.order_number || `#${order.id}`;
    const oldQty = Math.max(0, Number(order.sachet_addon_qty) || 0);
    const delta = input.qty - oldQty;

    if (delta !== 0) {
      const { rows: [inv] } = await client.query(
        `SELECT * FROM inventory WHERE sku = ? FOR UPDATE`,
        [SACHET_SKU]
      );
      if (!inv) throw new AddonError(ADDON_MIGRATION_MESSAGE, 503);
      const previousStock = Number(inv.current_stock) || 0;
      if (delta > 0 && previousStock < delta) {
        throw new AddonError(`Not enough sachet stock (only ${previousStock} sachet${previousStock === 1 ? "" : "s"} left)`, 409);
      }
      const newStock = previousStock - delta;
      await client.query(
        `UPDATE inventory SET current_stock = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [newStock, inv.id]
      );
      // Linked by order_id; order_number stays empty because the order's own
      // pH meter line already uses it. The list shows the order number.
      await recordHistory(client, {
        inventory_id: inv.id,
        sku: SACHET_SKU,
        quantity_change: -delta,
        transaction_type: delta > 0 ? "SALE" : "RETURN",
        order_id: order.id,
        order_number: null,
        reason: addonReason(input, orderNumber, delta),
        previous_stock: previousStock,
        new_stock: newStock,
        admin_id: adminId,
      });
      pendingEmails.push(...(await applyAlertFlags(client, { ...inv, current_stock: newStock }, previousStock) || []));
    }

    await client.query(
      `UPDATE orders
       SET sachet_addon = ?, sachet_addon_qty = ?, sachet_addon_amount = ?,
           sachet_addon_payment_method = ?, sachet_addon_payment_ref = ?,
           sachet_addon_updated_by = ?, sachet_addon_updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [input.mode, input.qty, input.amount, input.paymentMethod, input.paymentRef, adminId, order.id]
    );
    await client.query("COMMIT");
    if (pendingEmails.length) dispatchInventoryAlertEmails(pendingEmails);
    return {
      order_id: order.id,
      order_number: orderNumber,
      sachet_addon: input.mode,
      sachet_addon_qty: input.qty,
      sachet_addon_amount: input.amount,
      sachet_addon_payment_method: input.paymentMethod,
      sachet_addon_payment_ref: input.paymentRef,
      stock_change: -delta,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/** Sachet stock available right now (null when the stock row is not set up). */
export async function getAvailableSachetsForAddon({ db = pool } = {}) {
  try {
    const { rows } = await db.query(`SELECT current_stock FROM inventory WHERE sku = ? LIMIT 1`, [SACHET_SKU]);
    return rows[0] ? Number(rows[0].current_stock) || 0 : null;
  } catch (error) {
    if (error?.code === "ER_NO_SUCH_TABLE") return null;
    throw error;
  }
}
