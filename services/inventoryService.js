/**
 * Inventory management — stock deduction, restock, alerts, history.
 * Single-product default SKU matches storefront catalog (telaqua-ph-meter).
 */

import { pool, query } from "../config/db.js";
import { isMissingTableError } from "../lib/dbErrors.js";
import { sendInventoryAlertEmail } from "./emailService.js";
import { getProduct, PH_METER_SKU, stockUnitsFor } from "./productCatalog.js";

export const DEFAULT_PRODUCT_SKU = PH_METER_SKU;

function defaultProductName(sku = DEFAULT_PRODUCT_SKU) {
  return getProduct(sku).name;
}

/** Which product's stock an order uses. Orders without a sku column/value are pH meter orders. */
async function skuForOrder(client, orderId) {
  if (!orderId) return DEFAULT_PRODUCT_SKU;
  try {
    const { rows } = await client.query(`SELECT sku FROM orders WHERE id = ? LIMIT 1`, [orderId]);
    return String(rows[0]?.sku || "").trim() || DEFAULT_PRODUCT_SKU;
  } catch (error) {
    if (error?.code === "ER_BAD_FIELD_ERROR" || /Unknown column/i.test(String(error?.message || ""))) {
      return DEFAULT_PRODUCT_SKU;
    }
    throw error;
  }
}

function isMissingInventoryTable(err) {
  const msg = String(err?.message || "");
  return (
    isMissingTableError(err) ||
    msg.includes("inventory") ||
    msg.includes("inventory_history")
  );
}

export function computeStockStatus(remaining, threshold) {
  const stock = Number(remaining);
  const limit = Number(threshold);
  if (!Number.isFinite(stock) || stock <= 0) return "OUT_OF_STOCK";
  if (Number.isFinite(limit) && stock <= limit) return "LOW_STOCK";
  return "IN_STOCK";
}

export function shouldTriggerLowStockAlert({
  previousStock,
  newStock,
  threshold,
  alertActive,
}) {
  if (alertActive) return false;
  const prev = Number(previousStock);
  const next = Number(newStock);
  const limit = Number(threshold);
  if (!Number.isFinite(limit) || limit < 0) return false;
  if (next <= 0) return false;
  return prev > limit && next <= limit;
}

export function shouldTriggerOutOfStockAlert({
  previousStock,
  newStock,
  alertActive,
}) {
  if (alertActive) return false;
  const prev = Number(previousStock);
  const next = Number(newStock);
  return prev > 0 && next === 0;
}

export function shouldResetLowStockAlert(newStock, threshold) {
  return Number(newStock) > Number(threshold);
}

export function shouldResetOutOfStockAlert(newStock) {
  return Number(newStock) > 0;
}

async function ensureInventoryRow(client) {
  const db = client || pool;
  const found = await db.query(
    `SELECT * FROM inventory WHERE sku = ? LIMIT 1`,
    [DEFAULT_PRODUCT_SKU]
  );
  if (found.rows[0]) return found.rows[0];

  await db.query(
    `INSERT INTO inventory (sku, product_name, current_stock, low_stock_threshold)
     VALUES (?, ?, 0, 10)
     ON DUPLICATE KEY UPDATE sku = sku`,
    [DEFAULT_PRODUCT_SKU, defaultProductName()]
  );
  const inserted = await db.query(
    `SELECT * FROM inventory WHERE sku = ? LIMIT 1`,
    [DEFAULT_PRODUCT_SKU]
  );
  return inserted.rows[0];
}

export async function recordHistory(client, row) {
  const values = [
    row.inventory_id,
    row.sku,
    row.quantity_change,
    row.transaction_type,
    row.order_id ?? null,
    row.order_number ?? null,
    row.reason ?? null,
    row.previous_stock,
    row.new_stock,
    row.admin_id ?? null,
  ];
  if (row.created_at) {
    await client.query(
      `INSERT INTO inventory_history (
         inventory_id, sku, quantity_change, transaction_type,
         order_id, order_number, reason, previous_stock, new_stock, admin_id, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [...values, row.created_at]
    );
    return;
  }
  await client.query(
    `INSERT INTO inventory_history (
       inventory_id, sku, quantity_change, transaction_type,
       order_id, order_number, reason, previous_stock, new_stock, admin_id
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    values
  );
}

async function createNotification(client, row, type) {
  const isLow = type === "LOW_STOCK";
  const message = isLow
    ? `Inventory is running low. Please add new stock.`
    : `The product is out of stock. Please add new stock.`;

  await client.query(
    `INSERT INTO admin_notifications (
       notification_type, inventory_id, sku, product_name,
       stock_at_notification, threshold, message
     ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      type,
      row.id,
      row.sku,
      row.product_name,
      row.current_stock,
      isLow ? row.low_stock_threshold : null,
      message,
    ]
  );

  return {
    type,
    productName: row.product_name,
    sku: row.sku,
    remaining: row.current_stock,
    threshold: isLow ? row.low_stock_threshold : null,
  };
}

export async function applyAlertFlags(client, inventoryRow, previousStock) {
  const pendingEmails = [];
  const prev = Number(previousStock);
  const next = Number(inventoryRow.current_stock);
  const threshold = Number(inventoryRow.low_stock_threshold);
  let lowActive = inventoryRow.low_stock_alert_active;
  let outActive = inventoryRow.out_of_stock_alert_active;

  if (shouldResetLowStockAlert(next, threshold)) {
    lowActive = false;
  }
  if (shouldResetOutOfStockAlert(next)) {
    outActive = false;
  }

  if (
    shouldTriggerOutOfStockAlert({
      previousStock: prev,
      newStock: next,
      alertActive: outActive,
    })
  ) {
    outActive = true;
    const emailPayload = await createNotification(
      client,
      inventoryRow,
      "OUT_OF_STOCK"
    );
    pendingEmails.push(emailPayload);
  } else if (
    shouldTriggerLowStockAlert({
      previousStock: prev,
      newStock: next,
      threshold,
      alertActive: lowActive,
    })
  ) {
    lowActive = true;
    const emailPayload = await createNotification(
      client,
      inventoryRow,
      "LOW_STOCK"
    );
    pendingEmails.push(emailPayload);
  }

  if (
    lowActive !== inventoryRow.low_stock_alert_active ||
    outActive !== inventoryRow.out_of_stock_alert_active
  ) {
    await client.query(
      `UPDATE inventory
       SET low_stock_alert_active = ?,
           out_of_stock_alert_active = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [lowActive ? 1 : 0, outActive ? 1 : 0, inventoryRow.id]
    );
  }

  return pendingEmails;
}

export function dispatchInventoryAlertEmails(pendingEmails = []) {
  for (const payload of pendingEmails) {
    sendInventoryAlertEmail({
      type: payload.type,
      productName: payload.productName,
      sku: payload.sku,
      remaining: payload.remaining,
      threshold: payload.threshold,
    }).catch((err) => {
      console.error("Async inventory email failed:", err?.message);
    });
  }
}

export async function getAvailableStock(sku = DEFAULT_PRODUCT_SKU) {
  try {
    const { rows } = await query(
      `SELECT current_stock FROM inventory WHERE sku = ? LIMIT 1`,
      [sku]
    );
    if (!rows[0]) return null;
    return Number(rows[0].current_stock);
  } catch (err) {
    if (isMissingInventoryTable(err)) return null;
    throw err;
  }
}

export async function assertStockAvailable(quantity, sku = DEFAULT_PRODUCT_SKU) {
  const qty = Number(quantity);
  if (!Number.isInteger(qty) || qty <= 0) {
    return { ok: false, message: "Invalid quantity" };
  }

  try {
    const available = await getAvailableStock(sku);
    if (available === null) {
      return { ok: true, available: null, inventoryConfigured: false };
    }
    // Sachet stock is counted in single sachets (3 per pack); answer in items.
    const perItem = stockUnitsFor(sku, 1);
    const availableItems = Math.floor(available / perItem);
    if (qty > availableItems) {
      return {
        ok: false,
        available: availableItems,
        message: `Insufficient stock. Only ${availableItems} unit${
          availableItems === 1 ? "" : "s"
        } available.`,
      };
    }
    return { ok: true, available, inventoryConfigured: true };
  } catch (err) {
    console.error("Stock availability check failed:", err?.message);
    return { ok: true, inventoryConfigured: false };
  }
}

/* With sachet add-ons an order can have stock lines for two products, so the
 * lookup is per product (sku). Without a sku it keeps the old behaviour. */
async function findExistingHistory(client, orderId, transactionType, sku = null) {
  const { rows } = await client.query(
    sku
      ? `SELECT id, sku FROM inventory_history
         WHERE order_id = ? AND transaction_type = ? AND sku = ?
         LIMIT 1`
      : `SELECT id, sku FROM inventory_history
         WHERE order_id = ? AND transaction_type = ?
         LIMIT 1`,
    sku ? [orderId, transactionType, sku] : [orderId, transactionType]
  );
  return rows[0] || null;
}

async function insertInventoryIfMissing(client, sku) {
  const inserted = await client.query(
    `INSERT INTO inventory (sku, product_name, current_stock, low_stock_threshold)
     VALUES (?, ?, 0, 10)`,
    [sku, defaultProductName(sku)]
  );
  const { rows } = await client.query(
    `SELECT * FROM inventory WHERE id = ? LIMIT 1`,
    [inserted.insertId]
  );
  return rows[0];
}

export async function deductStockForSale(client, {
  orderId,
  orderNumber,
  quantity,
  isTestOrder = false,
  reason = null,
  historyAt = null,
  sku = null,
}) {
  if (isTestOrder) {
    return { status: "skipped", reason: "test_order", pendingEmails: [] };
  }

  const qty = Number(quantity);
  if (!Number.isInteger(qty) || qty <= 0) {
    throw new Error("INVALID_ORDER_QUANTITY");
  }

  const stockSku = sku || await skuForOrder(client, orderId);
  const units = stockUnitsFor(stockSku, qty); // sachet packs → single sachets
  const existing = await findExistingHistory(client, orderId, "SALE", stockSku);
  if (existing) {
    return { status: "already_deducted", pendingEmails: [] };
  }

  const locked = await client.query(
    `SELECT * FROM inventory WHERE sku = ? FOR UPDATE`,
    [stockSku]
  );
  let inv = locked.rows[0];
  if (!inv) {
    inv = await insertInventoryIfMissing(client, stockSku);
  }

  if (inv.current_stock < units) {
    return {
      status: "insufficient_stock",
      available: Math.floor(inv.current_stock / stockUnitsFor(stockSku, 1)),
      pendingEmails: [],
    };
  }

  const previousStock = inv.current_stock;
  const newStock = previousStock - units;

  await client.query(
    `UPDATE inventory
     SET current_stock = ?, updated_at = CURRENT_TIMESTAMP
     WHERE id = ?`,
    [newStock, inv.id]
  );

  await recordHistory(client, {
    inventory_id: inv.id,
    sku: inv.sku,
    quantity_change: -units,
    transaction_type: "SALE",
    order_id: orderId,
    order_number: orderNumber,
    reason,
    previous_stock: previousStock,
    new_stock: newStock,
    created_at: historyAt,
  });

  const updatedRow = { ...inv, current_stock: newStock };
  const pendingEmails = await applyAlertFlags(client, updatedRow, previousStock);

  return {
    status: "deducted",
    previousStock,
    newStock,
    pendingEmails,
  };
}

export async function restoreStockForCancellation(client, {
  orderId,
  orderNumber,
  quantity,
  adminId = null,
}) {
  const qty = Number(quantity);
  if (!Number.isInteger(qty) || qty <= 0) {
    return { status: "skipped", reason: "invalid_quantity", pendingEmails: [] };
  }

  // The order's own product. A sachet add-on on the same order is given back by
  // the inventory sync, which knows the add-on quantity.
  const orderSku = await skuForOrder(client, orderId);
  const hadSale = await findExistingHistory(client, orderId, "SALE", orderSku);
  if (!hadSale) {
    return { status: "skipped", reason: "no_prior_sale", pendingEmails: [] };
  }

  const existingRestore = await findExistingHistory(
    client,
    orderId,
    "CANCELLATION",
    orderSku
  ) || await findExistingHistory(client, orderId, "RETURN", orderSku);
  if (existingRestore) {
    return { status: "already_restored", pendingEmails: [] };
  }

  // Give the units back to the product they were taken from.
  const locked = await client.query(
    `SELECT * FROM inventory WHERE sku = ? FOR UPDATE`,
    [hadSale.sku || DEFAULT_PRODUCT_SKU]
  );
  const inv = locked.rows[0];
  if (!inv) {
    return { status: "skipped", reason: "no_inventory", pendingEmails: [] };
  }

  const units = stockUnitsFor(orderSku, qty);
  const previousStock = inv.current_stock;
  const newStock = previousStock + units;

  await client.query(
    `UPDATE inventory
     SET current_stock = ?, updated_at = CURRENT_TIMESTAMP
     WHERE id = ?`,
    [newStock, inv.id]
  );

  await recordHistory(client, {
    inventory_id: inv.id,
    sku: inv.sku,
    quantity_change: units,
    transaction_type: "CANCELLATION",
    order_id: orderId,
    order_number: orderNumber,
    reason: "Order cancelled",
    previous_stock: previousStock,
    new_stock: newStock,
    admin_id: adminId,
  });

  const updatedRow = { ...inv, current_stock: newStock };
  const pendingEmails = await applyAlertFlags(client, updatedRow, previousStock);

  return {
    status: "restored",
    previousStock,
    newStock,
    pendingEmails,
  };
}

/**
 * A deleted order should not keep a SALE row, and that row must not block
 * removing the order. Put the deducted units back, then drop the history
 * rows that point at this order.
 */
export async function undoInventoryForDeletedOrder(client, { orderId, quantity }) {
  let rows = [];
  try {
    const found = await client.query(
      `SELECT transaction_type, quantity_change, sku
       FROM inventory_history
       WHERE order_id = ?
         AND transaction_type IN ('SALE', 'CANCELLATION', 'RETURN')`,
      [orderId]
    );
    rows = found.rows;
  } catch (error) {
    if (isMissingTableError(error)) return { status: "skipped" };
    throw error;
  }

  // Give back, per product, whatever this order still holds (SALE minus any
  // CANCELLATION / RETURN already written). Covers the order's own product and
  // a sachet add-on on the same order.
  const netBySku = new Map();
  for (const row of rows) {
    const key = row.sku || DEFAULT_PRODUCT_SKU;
    netBySku.set(key, (netBySku.get(key) || 0) - Number(row.quantity_change || 0));
  }
  let restored = false;
  for (const [stockSku, held] of netBySku) {
    if (!(held > 0)) continue;
    try {
      const locked = await client.query(
        `SELECT id, current_stock FROM inventory WHERE sku = ? FOR UPDATE`,
        [stockSku]
      );
      const inv = locked.rows[0];
      if (inv) {
        const previousStock = Number(inv.current_stock);
        if (Number.isFinite(previousStock)) {
          await client.query(
            `UPDATE inventory
             SET current_stock = ?, updated_at = CURRENT_TIMESTAMP
             WHERE id = ?`,
            [previousStock + held, inv.id]
          );
          restored = true;
        }
      }
    } catch (error) {
      if (!isMissingTableError(error)) throw error;
    }
  }

  try {
    await client.query(`DELETE FROM inventory_history WHERE order_id = ?`, [orderId]);
  } catch (error) {
    if (isMissingTableError(error)) return { status: "skipped" };
    throw error;
  }

  return { status: restored ? "restored" : "cleared" };
}

/*
 * Keep Inventory History in step with the Inventory top card.
 * The top card counts an order as using stock only when it is confirmed, not
 * cancelled, not RTO / returned, not a test order, and COD or Paid
 * (fetchCommittedDeviceOrders in dashboardController). For every order, the
 * history's net units (−SALE +CANCELLATION +RETURN) are brought to that number:
 *   - stock given back (+N): CANCELLATION for cancelled orders, RETURN for RTO,
 *     test, not-confirmed and deleted orders (with a reason saying which);
 *   - stock taken (−N): SALE when an order becomes confirmed / counted again.
 * New lines are linked by order_id (order_number left empty, because the live
 * database allows one history line per order_number); the list shows the number.
 * Safe to run any number of times: each order is re-checked under a row lock.
 */
const STOCK_TYPES = "('SALE', 'CANCELLATION', 'RETURN')";

function reconcileReason(order, diff) {
  if (diff < 0) {
    return { type: "SALE", reason: "Order confirmed – stock deducted" };
  }
  if (!order) return { type: "RETURN", reason: "Order deleted – stock added back" };
  if (order.is_cancelled) return { type: "CANCELLATION", reason: "Order cancelled – stock added back" };
  if (order.is_rto) return { type: "RETURN", reason: "RTO / returned order – stock added back" };
  if (order.is_test) return { type: "RETURN", reason: "Test order – not counted as sold" };
  return { type: "RETURN", reason: "Order not confirmed – stock held until confirmed" };
}

async function loadOrderFlags(db, ids) {
  if (!ids.length) return new Map();
  const placeholders = ids.map(() => "?").join(",");
  const sql = (withShipments) => `
    SELECT o.id, o.order_number,
      (LOWER(TRIM(COALESCE(o.order_status, ''))) IN ('cancelled', 'canceled')
        OR LOWER(TRIM(COALESCE(o.fulfillment_status, ''))) IN ('cancelled', 'canceled')
        OR LOWER(TRIM(COALESCE(o.shipment_status, ''))) IN ('cancelled', 'canceled')) AS is_cancelled,
      (LOWER(TRIM(COALESCE(o.fulfillment_status, ''))) IN ('rto', 'returned')
        OR LOWER(COALESCE(o.shipment_status, '')) REGEXP '(^|[^a-z])rto([^a-z]|$)|return'
        ${withShipments ? `OR EXISTS (SELECT 1 FROM shipments s WHERE s.order_id = o.id AND s.sequence_no = 1
          AND (LOWER(TRIM(COALESCE(s.fulfillment_status, ''))) IN ('rto', 'returned')
            OR LOWER(COALESCE(s.shipment_status, '')) REGEXP '(^|[^a-z])rto([^a-z]|$)|return'))` : ""}) AS is_rto,
      COALESCE(o.is_test_order, 0) = 1 AS is_test
    FROM orders o WHERE o.id IN (${placeholders})`;
  let rows;
  try {
    rows = (await db.query(sql(true), ids)).rows;
  } catch (error) {
    if (!isMissingTableError(error)) throw error;
    rows = (await db.query(sql(false), ids)).rows;
  }
  return new Map(rows.map((row) => [Number(row.id), {
    order_number: row.order_number,
    is_cancelled: Number(row.is_cancelled) === 1,
    is_rto: Number(row.is_rto) === 1,
    is_test: Number(row.is_test) === 1,
  }]));
}

async function applyStockChange(db, { orderId, orderNumber, units, type, reason, recheck, sku = DEFAULT_PRODUCT_SKU }) {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const locked = await client.query("SELECT * FROM inventory WHERE sku = ? FOR UPDATE", [sku]);
    const inv = locked.rows[0];
    if (!inv) { await client.query("ROLLBACK"); return 0; }
    // Re-check under the lock so two page loads never apply the same change twice.
    const change = await recheck(client);
    if (!change) { await client.query("ROLLBACK"); return 0; }
    const previousStock = Number(inv.current_stock);
    const newStock = previousStock + change;
    if (newStock < 0) { await client.query("ROLLBACK"); return 0; }
    await client.query("UPDATE inventory SET current_stock = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?", [newStock, inv.id]);
    await recordHistory(client, {
      inventory_id: inv.id,
      sku: inv.sku,
      quantity_change: change,
      transaction_type: change < 0 ? "SALE" : type,
      order_id: orderId,
      order_number: null,
      reason: orderNumber && !orderId ? `${reason} (${orderNumber})` : reason,
      previous_stock: previousStock,
      new_stock: newStock,
      admin_id: null,
    });
    await applyAlertFlags(client, { ...inv, current_stock: newStock }, previousStock);
    await client.query("COMMIT");
    return change;
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { /* ignore */ }
    console.error("Inventory reconcile failed:", orderId ?? "unlinked", error?.message);
    return 0;
  } finally {
    client.release();
  }
}

/**
 * @param {{ id: number, quantity: number }[]} committedOrders  from fetchCommittedDeviceOrders()
 */
export async function reconcileStockWithOrders(committedOrders, { db = pool, sku = DEFAULT_PRODUCT_SKU } = {}) {
  const committed = new Map((committedOrders || []).map((o) => [Number(o.id), Math.max(0, Number(o.quantity) || 0)]));
  let rows = [];
  try {
    rows = (await db.query(
      `SELECT order_id, -SUM(quantity_change) AS net_units
       FROM inventory_history
       WHERE sku = ? AND transaction_type IN ${STOCK_TYPES}
       GROUP BY order_id`,
      [sku]
    )).rows;
  } catch (error) {
    if (isMissingTableError(error)) return { changed: 0, unitsIn: 0, unitsOut: 0 };
    throw error;
  }
  const net = new Map();
  let unlinkedNet = 0;
  for (const row of rows) {
    if (row.order_id == null) unlinkedNet = Number(row.net_units) || 0;
    else net.set(Number(row.order_id), Number(row.net_units) || 0);
  }
  const ids = [...new Set([...net.keys(), ...committed.keys()])]
    .filter((id) => (committed.get(id) || 0) !== (net.get(id) || 0));
  const flags = await loadOrderFlags(db, ids);

  let changed = 0, unitsIn = 0, unitsOut = 0;
  for (const id of ids) {
    const desired = committed.get(id) || 0;
    const diff = (net.get(id) || 0) - desired; // >0: give stock back, <0: take stock
    const order = flags.get(id) || null;
    const { type, reason } = reconcileReason(order, diff);
    const applied = await applyStockChange(db, {
      sku,
      orderId: id,
      orderNumber: order?.order_number,
      type,
      reason,
      recheck: async (client) => {
        const current = await client.query(
          `SELECT -COALESCE(SUM(quantity_change), 0) AS net_units FROM inventory_history
           WHERE order_id = ? AND sku = ? AND transaction_type IN ${STOCK_TYPES}`,
          [id, sku]
        );
        return (Number(current.rows[0]?.net_units) || 0) - desired; // +N back to stock, −N out
      },
    });
    if (applied) {
      changed += 1;
      if (applied > 0) unitsIn += applied; else unitsOut += -applied;
    }
  }

  // History lines whose order no longer exists (order_id emptied): give their stock back once.
  if (unlinkedNet > 0) {
    const applied = await applyStockChange(db, {
      sku,
      orderId: null,
      orderNumber: null,
      type: "RETURN",
      reason: "Deleted orders – stock added back",
      recheck: async (client) => {
        const current = await client.query(
          `SELECT -COALESCE(SUM(quantity_change), 0) AS net_units FROM inventory_history
           WHERE order_id IS NULL AND sku = ? AND transaction_type IN ${STOCK_TYPES}`,
          [sku]
        );
        const left = Number(current.rows[0]?.net_units) || 0;
        return left > 0 ? left : 0;
      },
    });
    if (applied) { changed += 1; unitsIn += applied; }
  }

  if (changed) console.log("Inventory reconciled with orders:", { changed, unitsIn, unitsOut });
  return { changed, unitsIn, unitsOut };
}

async function aggregateSold(sku) {
  const { rows } = await query(
    `SELECT COALESCE(SUM(ABS(quantity_change)), 0) AS sold
     FROM inventory_history
     WHERE sku = ? AND transaction_type = 'SALE'`,
    [sku]
  );
  return Number(rows[0]?.sold || 0);
}

async function aggregateReturns(sku) {
  const { rows } = await query(
    `SELECT COALESCE(SUM(quantity_change), 0) AS returned
     FROM inventory_history
     WHERE sku = ? AND transaction_type IN ('CANCELLATION', 'RETURN')`,
    [sku]
  );
  return Number(rows[0]?.returned || 0);
}

/**
 * Confirmed COD orders never went through Razorpay payment confirm, so they
 * have no SALE row. Write one per order, dated with the order, and reduce stock.
 * Safe to run more than once: an order that already has a SALE row is skipped.
 */
export async function backfillCodOrderSales({ db = pool } = {}) {
  let rows = [];
  try {
    const found = await db.query(
      `SELECT o.id, o.order_number, o.quantity, o.created_at
       FROM orders o
       WHERE (
           LOWER(TRIM(COALESCE(o.payment_mode, ''))) = 'cod'
           OR (
             LOWER(TRIM(COALESCE(o.payment_mode, ''))) NOT IN ('cod', 'razorpay')
             AND LOWER(TRIM(COALESCE(o.payment_method, ''))) IN ('cod', 'cash on delivery', 'cash_on_delivery')
           )
         )
         AND LOWER(TRIM(COALESCE(o.order_status, ''))) IN (
           'confirmed', 'processing', 'ready to ship', 'ready_to_ship',
           'ready to pickup', 'ready_to_pickup', 'shipped', 'in transit',
           'in_transit', 'out for delivery', 'out_for_delivery', 'delivered',
           'completed', 'fulfilled'
         )
         AND COALESCE(o.is_test_order, 0) = 0
         AND LOWER(TRIM(COALESCE(o.fulfillment_status, ''))) NOT IN ('rto', 'returned')
         AND NOT EXISTS (
           SELECT 1 FROM inventory_history h
           WHERE h.order_id = o.id AND h.transaction_type = 'SALE'
         )
         AND NOT EXISTS (
           SELECT 1 FROM shipments s
           WHERE s.order_id = o.id
             AND (
               LOWER(TRIM(COALESCE(s.fulfillment_status, ''))) IN ('rto', 'returned')
               OR LOWER(COALESCE(s.shipment_status, '')) REGEXP '(^|[^a-z])rto([^a-z]|$)|return'
             )
         )
       ORDER BY o.created_at ASC, o.id ASC
       LIMIT 2000`
    );
    rows = found.rows;
  } catch (error) {
    if (isMissingTableError(error)) return { recorded: 0, skipped: 0 };
    throw error;
  }

  let recorded = 0;
  let skipped = 0;
  for (const order of rows) {
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      const result = await deductStockForSale(client, {
        orderId: order.id,
        orderNumber: order.order_number,
        quantity: order.quantity,
        isTestOrder: false,
        reason: "COD order",
        historyAt: order.created_at,
      });
      if (result.status === "deducted" || result.status === "already_deducted") {
        await client.query("COMMIT");
        if (result.status === "deducted") recorded += 1;
        else skipped += 1;
      } else {
        await client.query("ROLLBACK");
        skipped += 1;
        if (result.status === "insufficient_stock") {
          console.error("COD inventory backfill stopped: not enough stock", {
            orderId: order.id,
            orderNumber: order.order_number,
            available: result.available,
          });
          break;
        }
      }
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      if (isMissingTableError(error)) return { recorded, skipped };
      console.error("COD inventory backfill failed:", {
        orderId: order.id,
        message: error?.message,
      });
      skipped += 1;
    } finally {
      client.release();
    }
  }
  if (recorded) {
    console.log("COD inventory history updated:", { recorded, skipped });
  }
  return { recorded, skipped };
}

export async function getInventorySummary() {
  await ensureInventoryRow(pool);
  const { rows } = await query(`SELECT * FROM inventory ORDER BY product_name ASC`);
  const items = [];
  for (const row of rows) {
    const sold = await aggregateSold(row.sku);
    const returned = await aggregateReturns(row.sku);
    const remaining = Number(row.current_stock);
    const netSold = Math.max(0, sold - returned);
    items.push({
      id: row.id,
      sku: row.sku,
      product_name: row.product_name,
      remaining,
      sold: netSold,
      total_stock: remaining + netSold,
      low_stock_threshold: row.low_stock_threshold,
      status: computeStockStatus(remaining, row.low_stock_threshold),
      low_stock_alert_active: row.low_stock_alert_active,
      out_of_stock_alert_active: row.out_of_stock_alert_active,
      updated_at: row.updated_at,
    });
  }

  const totals = items.reduce(
    (acc, item) => ({
      total_stock: acc.total_stock + item.total_stock,
      sold: acc.sold + item.sold,
      remaining: acc.remaining + item.remaining,
      low_stock_count:
        acc.low_stock_count + (item.status === "LOW_STOCK" ? 1 : 0),
    }),
    { total_stock: 0, sold: 0, remaining: 0, low_stock_count: 0 }
  );

  return { items, totals };
}

export async function getInventoryHistory({ sku, limit = 50, offset = 0 } = {}) {
  const params = [];
  let where = "";
  if (sku) {
    params.push(sku);
    where = `WHERE h.sku = ?`;
  }
  const lim = Math.floor(Math.min(Math.max(Number(limit) || 50, 1), 200));
  const off = Math.floor(Math.min(Math.max(Number(offset) || 0, 0), 1000000));

  const { rows } = await query(
    `SELECT h.*, COALESCE(h.order_number, o.order_number) AS order_number, a.full_name AS admin_name,
       i.product_name AS product_name
     FROM inventory_history h
     LEFT JOIN admins a ON a.id = h.admin_id
     LEFT JOIN orders o ON o.id = h.order_id
     LEFT JOIN inventory i ON i.id = h.inventory_id
     ${where}
     ORDER BY h.created_at DESC
     LIMIT ${lim} OFFSET ${off}`,
    params
  );
  return rows;
}

export async function addStock({
  sku = DEFAULT_PRODUCT_SKU,
  quantity,
  reason,
  adminId,
}) {
  const qty = Number(quantity);
  if (!Number.isInteger(qty) || qty <= 0) {
    throw new Error("INVALID_QUANTITY");
  }
  const note = String(reason || "").trim();
  if (!note) {
    throw new Error("REASON_REQUIRED");
  }

  const client = await pool.connect();
  let pendingEmails = [];
  try {
    await client.query("BEGIN");
    const locked = await client.query(
      `SELECT * FROM inventory WHERE sku = ? FOR UPDATE`,
      [sku]
    );
    let inv = locked.rows[0];
    if (!inv) {
      inv = await insertInventoryIfMissing(client, sku);
    }

    const previousStock = inv.current_stock;
    const newStock = previousStock + qty;

    await client.query(
      `UPDATE inventory
       SET current_stock = ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [newStock, inv.id]
    );

    await recordHistory(client, {
      inventory_id: inv.id,
      sku: inv.sku,
      quantity_change: qty,
      transaction_type: "STOCK_ADDED",
      reason: note,
      previous_stock: previousStock,
      new_stock: newStock,
      admin_id: adminId,
    });

    const updatedRow = { ...inv, current_stock: newStock };
    pendingEmails = await applyAlertFlags(client, updatedRow, previousStock);
    await client.query("COMMIT");

    dispatchInventoryAlertEmails(pendingEmails);

    return {
      sku: inv.sku,
      previous_stock: previousStock,
      new_stock: newStock,
      quantity_added: qty,
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function adjustStock({
  sku = DEFAULT_PRODUCT_SKU,
  quantityChange,
  transactionType = "ADJUSTMENT",
  reason,
  adminId,
}) {
  const delta = Number(quantityChange);
  if (!Number.isInteger(delta) || delta === 0) {
    throw new Error("INVALID_QUANTITY");
  }
  const type = String(transactionType || "ADJUSTMENT").toUpperCase();
  if (!["ADJUSTMENT", "DAMAGED"].includes(type)) {
    throw new Error("INVALID_TRANSACTION_TYPE");
  }
  const note = String(reason || "").trim();
  if (!note) {
    throw new Error("REASON_REQUIRED");
  }

  const client = await pool.connect();
  let pendingEmails = [];
  try {
    await client.query("BEGIN");
    const locked = await client.query(
      `SELECT * FROM inventory WHERE sku = ? FOR UPDATE`,
      [sku]
    );
    const inv = locked.rows[0];
    if (!inv) {
      throw new Error("INVENTORY_NOT_FOUND");
    }

    const previousStock = inv.current_stock;
    const newStock = previousStock + delta;
    if (newStock < 0) {
      throw new Error("INSUFFICIENT_STOCK");
    }

    await client.query(
      `UPDATE inventory
       SET current_stock = ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [newStock, inv.id]
    );

    await recordHistory(client, {
      inventory_id: inv.id,
      sku: inv.sku,
      quantity_change: delta,
      transaction_type: type,
      reason: note,
      previous_stock: previousStock,
      new_stock: newStock,
      admin_id: adminId,
    });

    const updatedRow = { ...inv, current_stock: newStock };
    pendingEmails = await applyAlertFlags(client, updatedRow, previousStock);
    await client.query("COMMIT");

    dispatchInventoryAlertEmails(pendingEmails);

    return {
      sku: inv.sku,
      previous_stock: previousStock,
      new_stock: newStock,
      quantity_change: delta,
      transaction_type: type,
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function updateLowStockThreshold({
  sku = DEFAULT_PRODUCT_SKU,
  threshold,
}) {
  const value = Number(threshold);
  if (!Number.isInteger(value) || value < 0) {
    throw new Error("INVALID_THRESHOLD");
  }

  await query(
    `UPDATE inventory
     SET low_stock_threshold = ?,
         updated_at = CURRENT_TIMESTAMP
     WHERE sku = ?`,
    [value, sku]
  );
  const { rows } = await query(
    `SELECT * FROM inventory WHERE sku = ? LIMIT 1`,
    [sku]
  );
  if (!rows[0]) {
    throw new Error("INVENTORY_NOT_FOUND");
  }
  return rows[0];
}

export async function listNotifications({ unreadOnly = false, limit = 50 } = {}) {
  const lim = Math.floor(Math.min(Math.max(Number(limit) || 50, 1), 200));
  const where = unreadOnly ? "WHERE is_read = 0" : "";

  const { rows } = await query(
    `SELECT * FROM admin_notifications
     ${where}
     ORDER BY created_at DESC
     LIMIT ${lim}`
  );

  const countResult = await query(
    `SELECT CAST(COUNT(*) AS SIGNED) AS unread_count
     FROM admin_notifications
     WHERE is_read = 0`
  );

  return {
    notifications: rows,
    unread_count: Number(countResult.rows[0]?.unread_count || 0),
  };
}

export async function markNotificationRead(id) {
  await query(
    `UPDATE admin_notifications
     SET is_read = 1
     WHERE id = ?`,
    [id]
  );
  const { rows } = await query(
    `SELECT * FROM admin_notifications WHERE id = ? LIMIT 1`,
    [id]
  );
  return rows[0] || null;
}

export async function markAllNotificationsRead() {
  await query(`UPDATE admin_notifications SET is_read = 1 WHERE is_read = 0`);
}
