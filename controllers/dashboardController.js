/**
 * Dashboard operations + sales metrics.
 * Admin-only aggregated operational and sales stats.
 */

import { query } from "../config/db.js";
import { PH_METER_SKU, SACHET_SKU } from "../services/productCatalog.js";
import { countDeletedOrders } from "../services/deletedOrdersService.js";
import { onlineLeadPredicate } from "../services/leads.js";
import { codPartialRevenueAdjustmentSql } from "../lib/codPartialPayment.js";

function emptyAnalysis(from = null, to = null) {
  return {
    from,
    to,
    devicesSold: 0,
    revenueReceived: 0,
    pendingRevenue: 0,
  };
}

function normalizeDateInput(raw) {
  const value = String(raw || "").trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
}

function parseRange(req) {
  const from = normalizeDateInput(req.query.from);
  const to = normalizeDateInput(req.query.to);
  if (from && to && from > to) {
    return { error: "The from date must be earlier than or equal to the to date." };
  }
  return { from, to };
}

function mapStatsRow(row, from, to, deviceCounts = row) {
  return {
    totalOrders: Number(row.total_orders || 0),
    razorpayFailedPendingOrders: Number(row.razorpay_failed_pending_orders || 0),
    newOrders: Number(row.new_orders || 0),
    paidOrders: Number(row.paid_orders || 0),
    pendingPayments: Number(row.pending_payments || 0),
    codOrders: Number(row.cod_orders || 0),
    codPaidOrders: Number(row.cod_paid_orders || 0),
    rtoReturnOrders: Number(row.rto_return_orders || 0),
    rtoDeliveredOrders: Number(row.rto_delivered_orders || 0),
    rtoInTransitOrders: Number(row.rto_in_transit_orders || 0),
    cancelledOrders: Number(row.cancelled_orders || 0),
    // Cancelled excludes RTO (RTO / Returned is its own card).
    cancelledExcludesRto: true,
    staleCodOrders: Number(row.stale_cod_orders || 0),
    shipmentsCreated: Number(row.shipments_created || 0),
    unseenOrders: Number(row.unseen_orders || 0),
    // Device totals come from the CTE-free aggregate. MariaDB 11.8 can
    // incorrectly omit newer rows from the device_orders CTE when prepared
    // through mysql2's execute() path.
    devicesSold: Number(deviceCounts.devices_sold || 0),
    codPendingDevices: Number(deviceCounts.cod_pending_devices || 0),
    revenueReceived: Number(row.revenue_received || 0),
    todayDevicesSold: Number(deviceCounts.today_devices_sold || 0),
    todayCodPendingDevices: Number(deviceCounts.today_cod_pending_devices || 0),
    todayRevenue: Number(row.today_revenue || 0),
    monthDevicesSold: Number(deviceCounts.month_devices_sold || 0),
    monthCodPendingDevices: Number(deviceCounts.month_cod_pending_devices || 0),
    monthRevenue: Number(row.month_revenue || 0),
    analysis: {
      from,
      to,
      devicesSold: Number(deviceCounts.analysis_devices_sold || 0),
      revenueReceived: Number(row.analysis_revenue_received || 0),
      pendingRevenue: Number(row.analysis_pending_revenue || 0),
    },
  };
}

/**
 * Limit device/stock counts to one product. Orders without a sku (column not
 * migrated yet, or older rows) are pH meter orders. Only catalog SKUs are used,
 * never request input, so the literal is safe to inline.
 */
export function productSkuFilter(columns, alias = "", sku = PH_METER_SKU) {
  const safeSku = sku === SACHET_SKU ? SACHET_SKU : PH_METER_SKU;
  if (!columns.has("sku")) return safeSku === PH_METER_SKU ? "" : "AND FALSE";
  const prefix = alias ? `${alias}.` : "";
  return `AND COALESCE(NULLIF(TRIM(${prefix}sku), ''), '${PH_METER_SKU}') = '${safeSku}'`;
}

/**
 * Units of one product that an order uses, plus the matching filter.
 *  - pH meter: the order quantity of pH meter orders (unchanged behaviour).
 *  - Sachets: the quantity of sachet orders + sachet add-on packs given with
 *    pH meter orders (free or paid by the sales team).
 */
export function productUnits(columns, alias = "o", sku = PH_METER_SKU) {
  const prefix = alias ? `${alias}.` : "";
  const quantity = columns.has("quantity") ? `COALESCE(${prefix}quantity, 0)` : "0";
  if (sku !== SACHET_SKU || !columns.has("sku")) {
    return { quantityExpr: quantity, filter: productSkuFilter(columns, alias, sku) };
  }
  if (!columns.has("sachet_addon_qty")) {
    return { quantityExpr: `${quantity} * 3`, filter: productSkuFilter(columns, alias, sku) };
  }
  const isSachetOrder = `COALESCE(NULLIF(TRIM(${prefix}sku), ''), '${PH_METER_SKU}') = '${SACHET_SKU}'`;
  const addon = `COALESCE(${prefix}sachet_addon_qty, 0)`;
  return {
    // Counted in single sachets: 3 per pack ordered + 1 per add-on sachet.
    quantityExpr: `(CASE WHEN ${isSachetOrder} THEN ${quantity} * 3 ELSE 0 END + ${addon})`,
    filter: `AND (${isSachetOrder} OR ${addon} > 0)`,
  };
}

export async function readOrdersColumns() {
  const { rows } = await query(
    `SELECT COLUMN_NAME AS column_name
     FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = 'orders'`
  );
  return new Set(rows.map((row) => row.column_name));
}

async function hasAdminOrderViewsTable() {
  const { rows } = await query(
    `SELECT COUNT(*) AS cnt
     FROM information_schema.TABLES
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = 'admin_order_views'`
  );
  return Number(rows[0]?.cnt || 0) > 0;
}

/**
 * Newer orders are fulfilled through the `shipments` table (see
 * sql/add_delhivery_logistics.sql), not the legacy orders.waybill /
 * orders.shipment_status columns. Without this, "Shipments Created"
 * never counts shipments created via the current Fulfillment flow.
 */
export async function hasShipmentsTable() {
  const { rows } = await query(
    `SELECT COUNT(*) AS cnt
     FROM information_schema.TABLES
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = 'shipments'`
  );
  return Number(rows[0]?.cnt || 0) > 0;
}

export async function hasInventoryHistoryTable() {
  const { rows } = await query(
    `SELECT COUNT(*) AS cnt
     FROM information_schema.TABLES
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = 'inventory_history'`
  );
  return Number(rows[0]?.cnt || 0) > 0;
}

function revenueExpression(columns, alias = "") {
  const prefix = alias ? `${alias}.` : "";
  const hasFinalTotal = columns.has("final_total");
  const hasTotalAmount = columns.has("total_amount");

  if (hasFinalTotal && hasTotalAmount) {
    return `COALESCE(${prefix}final_total, ${prefix}total_amount)`;
  }
  if (hasFinalTotal) return `${prefix}final_total`;
  if (hasTotalAmount) return `${prefix}total_amount`;
  return "0";
}

function shipmentPredicate(columns, alias = "", includeShipmentsTable = false) {
  const prefix = alias ? `${alias}.` : "";
  const hasWaybill = columns.has("waybill");
  const hasShipmentStatus = columns.has("shipment_status");

  const parts = [];
  if (hasWaybill) {
    parts.push(`COALESCE(NULLIF(TRIM(${prefix}waybill), ''), NULL) IS NOT NULL`);
  }
  if (hasShipmentStatus) {
    parts.push(`LOWER(COALESCE(${prefix}shipment_status, '')) NOT IN ('', 'not created')`);
  }
  // Orders fulfilled via the current shipments-table flow never touch the
  // legacy orders.waybill / orders.shipment_status columns above, so they
  // need to be counted from the shipments table directly.
  if (includeShipmentsTable) {
    parts.push(`shipment_waybill_number IS NOT NULL`);
    parts.push(`LOWER(COALESCE(shipment_fulfillment_status, '')) NOT IN ('', 'unfulfilled')`);
  }

  return parts.length ? parts.join("\n            OR ") : "FALSE";
}

/**
 * Same rule as services/paymentMode.js isCodOrder:
 * payment_mode = cod, or legacy payment_method when mode is not razorpay.
 */
export function codOrderPredicate(columns, alias = "") {
  const prefix = alias ? `${alias}.` : "";
  const hasMode = columns.has("payment_mode");
  const hasMethod = columns.has("payment_method");

  if (hasMode && hasMethod) {
    return `(
            LOWER(TRIM(COALESCE(${prefix}payment_mode, ''))) = 'cod'
            OR (
              LOWER(TRIM(COALESCE(${prefix}payment_mode, ''))) NOT IN ('cod', 'razorpay')
              AND LOWER(TRIM(COALESCE(${prefix}payment_method, ''))) IN ('cod', 'cash on delivery', 'cash_on_delivery')
            )
          )`;
  }
  if (hasMode) {
    return `LOWER(TRIM(COALESCE(${prefix}payment_mode, ''))) = 'cod'`;
  }
  if (hasMethod) {
    return `LOWER(TRIM(COALESCE(${prefix}payment_method, ''))) IN ('cod', 'cash on delivery', 'cash_on_delivery')`;
  }
  return "FALSE";
}

/** Mirrors services/orderDisplayStatus.js for SQL-side dashboard aggregates. */
function confirmedOrderPredicate(columns, alias = "") {
  if (!columns.has("order_status")) return "FALSE";
  const prefix = alias ? `${alias}.` : "";
  return `LOWER(TRIM(COALESCE(${prefix}order_status, ''))) IN (
    'confirmed', 'processing', 'ready to ship', 'ready_to_ship',
    'ready to pickup', 'ready_to_pickup', 'shipped', 'in transit',
    'in_transit', 'out for delivery', 'out_for_delivery', 'delivered',
    'completed', 'fulfilled'
  )`;
}

/**
 * Mirrors deriveOrderConfirmationStatus === "Confirmed".
 * Blank, New, and Pending stay New even when payment_status is Paid.
 * Waybill and shipment columns are not read, so a shipment cannot confirm an order.
 */
export function deviceConfirmationPredicate(columns, alias = "") {
  const prefix = alias ? `${alias}.` : "";
  const statusExpr = columns.has("order_status")
    ? `LOWER(TRIM(COALESCE(${prefix}order_status, '')))`
    : "''";
  const paidExpr = columns.has("payment_status")
    ? `LOWER(TRIM(COALESCE(${prefix}payment_status, ''))) = 'paid'`
    : "FALSE";
  const cancelFlags = ["FALSE"];
  if (columns.has("is_cancelled")) cancelFlags.push(`COALESCE(${prefix}is_cancelled, 0) = 1`);
  if (columns.has("cancelled_at")) cancelFlags.push(`${prefix}cancelled_at IS NOT NULL`);
  if (columns.has("canceled_at")) cancelFlags.push(`${prefix}canceled_at IS NOT NULL`);

  return `(
    NOT (${cancelFlags.join(" OR ")})
    AND ${statusExpr} NOT IN ('cancelled', 'canceled')
    AND (
      ${statusExpr} IN (
        'confirmed', 'processing', 'ready to ship', 'ready_to_ship',
        'ready to pickup', 'ready_to_pickup', 'shipped', 'in transit',
        'in_transit', 'out for delivery', 'out_for_delivery', 'delivered',
        'completed', 'fulfilled'
      )
      OR (
        ${statusExpr} NOT IN ('', 'new', 'pending')
        AND ${paidExpr}
      )
    )
  )`;
}

/**
 * Offline Sold orders with a Purchased On date ('YYYY-MM-DD', IST) are dated by
 * that day for both their sale and payment. NULL for every other order.
 */
function purchasedOnExpression(columns, alias = "") {
  if (!columns.has("purchased_on")) return null;
  const column = `${alias ? `${alias}.` : ""}purchased_on`;
  return `CASE WHEN ${column} REGEXP '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
    THEN ${istDateParameterStartExpression(column)} END`;
}

function paidDateExpression(columns, alias = "") {
  const prefix = alias ? `${alias}.` : "";
  const dates = [];
  const purchasedOn = purchasedOnExpression(columns, alias);
  if (purchasedOn) dates.push(purchasedOn);
  if (columns.has("payment_date")) dates.push(`${prefix}payment_date`);
  if (columns.has("created_at")) dates.push(`${prefix}created_at`);
  if (!dates.length) return "NULL";
  return dates.length === 1 ? dates[0] : `COALESCE(${dates.join(", ")})`;
}

function createdDateExpression(columns, alias = "") {
  const createdAt = columns.has("created_at") ? `${alias ? `${alias}.` : ""}created_at` : "NULL";
  const purchasedOn = purchasedOnExpression(columns, alias);
  return purchasedOn ? `COALESCE(${purchasedOn}, ${createdAt})` : createdAt;
}

/**
 * A cancellation is not trusted to one legacy display field. Older rows can
 * retain New/Confirmed after the cancellation transaction was recorded, so
 * device reporting also checks the inventory cancellation audit and shipment
 * cancellation records whenever those tables are installed.
 */
export function cancellationPredicate(columns, alias = "", includeInventoryHistory = false, includeShipmentsTable = false) {
  const prefix = alias ? `${alias}.` : "";
  const signals = [
    `LOWER(TRIM(COALESCE(${prefix}order_status, ''))) IN ('cancelled', 'canceled')`,
  ];
  if (columns.has("is_cancelled")) signals.push(`COALESCE(${prefix}is_cancelled, 0) = 1`);
  if (columns.has("cancelled_at")) signals.push(`${prefix}cancelled_at IS NOT NULL`);
  if (columns.has("canceled_at")) signals.push(`${prefix}canceled_at IS NOT NULL`);
  // Mirrors isCancellationMarkedOnOrder in orderController: a Delhivery
  // cancellation may only be recorded on the order row itself.
  if (columns.has("fulfillment_status")) {
    signals.push(`LOWER(TRIM(COALESCE(${prefix}fulfillment_status, ''))) IN ('cancelled', 'canceled')`);
  }
  if (columns.has("shipment_status")) {
    signals.push(`LOWER(TRIM(COALESCE(${prefix}shipment_status, ''))) IN ('cancelled', 'canceled')`);
  }
  if (includeInventoryHistory) {
    signals.push(`EXISTS (
      SELECT 1 FROM inventory_history cancellation_history
      WHERE cancellation_history.order_id = ${prefix}id
        AND UPPER(TRIM(COALESCE(cancellation_history.transaction_type, ''))) = 'CANCELLATION'
    )`);
  }
  if (includeShipmentsTable) {
    signals.push(`EXISTS (
      SELECT 1 FROM shipments cancellation_shipment
      WHERE cancellation_shipment.order_id = ${prefix}id
        AND (
          LOWER(TRIM(COALESCE(cancellation_shipment.fulfillment_status, ''))) IN ('cancelled', 'canceled')
          OR LOWER(TRIM(COALESCE(cancellation_shipment.shipment_status, ''))) IN ('cancelled', 'canceled')
        )
    )`);
  }
  return `(${signals.join(" OR ")})`;
}

/**
 * Converts an ISO calendar-date parameter (interpreted as Asia/Kolkata) to
 * the MySQL session timestamp used by order/payment columns. This avoids a
 * UTC session moving an IST date boundary by five and a half hours.
 */
function istDateParameterStartExpression(parameter = "?") {
  return `TIMESTAMPADD(SECOND,
    TIMESTAMPDIFF(SECOND, UTC_TIMESTAMP(), NOW()),
    DATE_SUB(CAST(${parameter} AS DATE), INTERVAL 330 MINUTE))`;
}

/** Current IST calendar date and first day of the IST month, as 'YYYY-MM-DD'. */
export function istCalendarDates(now = new Date()) {
  const ist = new Date(now.getTime() + 330 * 60 * 1000).toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ist)) throw new Error("Invalid IST date");
  return { todayIst: ist, monthStartIst: `${ist.slice(0, 8)}01` };
}

function rtoOrderPredicate(columns, { shipmentAlias = null } = {}) {
  const rtoStatuses = "'rto', 'returned'";
  const signals = [];
  if (columns.has("fulfillment_status")) {
    signals.push(`LOWER(TRIM(COALESCE(o.fulfillment_status, ''))) IN (${rtoStatuses})`);
  }
  if (columns.has("shipment_status")) {
    signals.push(`LOWER(COALESCE(o.shipment_status, '')) REGEXP '(^|[^a-z])rto([^a-z]|$)|return'`);
  }
  if (shipmentAlias) {
    signals.push(`LOWER(TRIM(COALESCE(${shipmentAlias}.fulfillment_status, ''))) IN (${rtoStatuses})`);
    signals.push(`LOWER(COALESCE(${shipmentAlias}.shipment_status, '')) REGEXP '(^|[^a-z])rto([^a-z]|$)|return'`);
  }
  return signals.length ? `(${signals.join(" OR ")})` : "FALSE";
}

/**
 * Builds the prepared-statement-safe device aggregate. This deliberately has
 * no CTEs or derived tables: MariaDB 11.8 has returned incomplete
 * device_orders CTE results through mysql2 execute() for newer orders.
 */
export function buildDeviceCountsQuery({ columns, includeShipmentsTable, includeInventoryHistory, from, to, now = new Date(), sku = PH_METER_SKU }) {
  const codExpr = codOrderPredicate(columns, "o");
  const deviceConfirmedExpr = deviceConfirmationPredicate(columns, "o");
  const cancellationExpr = cancellationPredicate(columns, "o", includeInventoryHistory, includeShipmentsTable);
  const rtoExpr = rtoOrderPredicate(columns, { shipmentAlias: includeShipmentsTable ? "s" : null });
  const units = productUnits(columns, "o", sku);
  const quantityExpr = units.quantityExpr;
  const paymentStatusExpr = columns.has("payment_status")
    ? "LOWER(TRIM(COALESCE(o.payment_status, '')))"
    : "''";
  const createdDateExpr = createdDateExpression(columns, "o");
  const paidDateExpr = paidDateExpression(columns, "o");
  const countedAtExpr = `CASE WHEN ${codExpr} THEN ${createdDateExpr} ELSE ${paidDateExpr} END`;
  const isPaidExpr = `${paymentStatusExpr} = 'paid'`;
  const eligibleExpr = `
    NOT ${cancellationExpr}
    AND ${deviceConfirmedExpr}
    AND (${codExpr} OR (NOT (${codExpr}) AND ${isPaidExpr}))
    AND NOT ${rtoExpr}
    ${columns.has("is_test_order") ? "AND COALESCE(o.is_test_order, 0) = 0" : ""}
    ${units.filter}`;
  const { todayIst, monthStartIst } = istCalendarDates(now);
  const todayStartExpr = istDateParameterStartExpression(`'${todayIst}'`);
  const monthStartExpr = istDateParameterStartExpression(`'${monthStartIst}'`);
  const todayExpr = `${countedAtExpr} >= ${todayStartExpr}
    AND ${countedAtExpr} < DATE_ADD(${todayStartExpr}, INTERVAL 1 DAY)`;
  const monthExpr = `${countedAtExpr} >= ${monthStartExpr}
    AND ${countedAtExpr} < DATE_ADD(${monthStartExpr}, INTERVAL 1 MONTH)`;
  const periodExpr = `(? IS NULL OR ${countedAtExpr} >= ${istDateParameterStartExpression("?")})
    AND (? IS NULL OR ${countedAtExpr} < DATE_ADD(${istDateParameterStartExpression("?")}, INTERVAL 1 DAY))`;
  const shipmentsJoin = includeShipmentsTable
    ? "LEFT JOIN shipments s ON s.order_id = o.id AND s.sequence_no = 1"
    : "";

  return {
    sql: `SELECT
      CAST(COALESCE(SUM(CASE WHEN ${isPaidExpr} THEN ${quantityExpr} ELSE 0 END), 0) AS SIGNED) AS devices_sold,
      CAST(COALESCE(SUM(CASE WHEN NOT (${isPaidExpr}) THEN ${quantityExpr} ELSE 0 END), 0) AS SIGNED) AS cod_pending_devices,
      CAST(COALESCE(SUM(CASE WHEN ${isPaidExpr} AND ${todayExpr} THEN ${quantityExpr} ELSE 0 END), 0) AS SIGNED) AS today_devices_sold,
      CAST(COALESCE(SUM(CASE WHEN NOT (${isPaidExpr}) AND ${todayExpr} THEN ${quantityExpr} ELSE 0 END), 0) AS SIGNED) AS today_cod_pending_devices,
      CAST(COALESCE(SUM(CASE WHEN ${isPaidExpr} AND ${monthExpr} THEN ${quantityExpr} ELSE 0 END), 0) AS SIGNED) AS month_devices_sold,
      CAST(COALESCE(SUM(CASE WHEN NOT (${isPaidExpr}) AND ${monthExpr} THEN ${quantityExpr} ELSE 0 END), 0) AS SIGNED) AS month_cod_pending_devices,
      CAST(COALESCE(SUM(CASE WHEN ${periodExpr} THEN ${quantityExpr} ELSE 0 END), 0) AS SIGNED) AS analysis_devices_sold
    FROM orders o
    ${shipmentsJoin}
    WHERE ${eligibleExpr}`,
    params: [from, from, to, to],
  };
}

/** CTE-free source of truth for all dashboard and inventory device quantities. */
export async function fetchDeviceCounts({ from, to, sku = PH_METER_SKU }) {
  const [columns, includeShipmentsTable, includeInventoryHistory] = await Promise.all([
    readOrdersColumns(),
    hasShipmentsTable(),
    hasInventoryHistoryTable(),
  ]);
  const { sql, params } = buildDeviceCountsQuery({
    columns,
    includeShipmentsTable,
    includeInventoryHistory,
    from,
    to,
    sku,
  });
  const { rows } = await query(sql, params);
  return rows[0] || {};
}

/**
 * Orders the Inventory top card counts as committed stock (Sold + Confirmed COD –
 * Payment Pending), one row per order with its quantity. Same rule as the
 * device_orders CTE in fetchDashboardStats: confirmed, not cancelled (incl. a
 * CANCELLATION inventory line), not RTO / returned, not a test order, and COD or Paid.
 * Inventory History is reconciled to this list so both "Remaining" numbers match.
 */
export async function fetchCommittedDeviceOrders({ sku = PH_METER_SKU } = {}) {
  const [columns, includeShipmentsTable, includeInventoryHistory] = await Promise.all([
    readOrdersColumns(),
    hasShipmentsTable(),
    hasInventoryHistoryTable(),
  ]);
  // Exactly the same rule as buildDeviceCountsQuery (the top card), and also
  // CTE-free: MariaDB 11.8 drops newer rows from CTE results through mysql2
  // execute(), which made recent confirmed orders look "not confirmed".
  const codExpr = codOrderPredicate(columns, "o");
  const deviceConfirmedExpr = deviceConfirmationPredicate(columns, "o");
  const cancellationExpr = cancellationPredicate(columns, "o", includeInventoryHistory, includeShipmentsTable);
  const rtoExpr = rtoOrderPredicate(columns, { shipmentAlias: includeShipmentsTable ? "s" : null });
  const units = productUnits(columns, "o", sku);
  const quantityExpr = units.quantityExpr;
  const paymentStatusExpr = columns.has("payment_status")
    ? "LOWER(TRIM(COALESCE(o.payment_status, '')))"
    : "''";
  const isPaidExpr = `${paymentStatusExpr} = 'paid'`;
  const shipmentsJoin = includeShipmentsTable
    ? "LEFT JOIN shipments s ON s.order_id = o.id AND s.sequence_no = 1"
    : "";
  const { rows } = await query(
    `SELECT o.id AS id, MAX(${quantityExpr}) AS quantity
     FROM orders o
     ${shipmentsJoin}
     WHERE NOT ${cancellationExpr}
       AND ${deviceConfirmedExpr}
       AND (${codExpr} OR (NOT (${codExpr}) AND ${isPaidExpr}))
       AND NOT ${rtoExpr}
       ${columns.has("is_test_order") ? "AND COALESCE(o.is_test_order, 0) = 0" : ""}
       ${units.filter}
     GROUP BY o.id`
  );
  const orders = rows.map((row) => ({ id: Number(row.id), quantity: Number(row.quantity) || 0 }));

  // Safety check: never reconcile Inventory History to a list that does not
  // add up to the top card's committed count (Sold + COD pending).
  const counts = await fetchDeviceCounts({ from: null, to: null, sku });
  const expected = Number(counts.devices_sold || 0) + Number(counts.cod_pending_devices || 0);
  const listed = orders.reduce((sum, order) => sum + order.quantity, 0);
  if (listed !== expected) {
    throw new Error(`Committed order list (${listed}) does not match top card (${expected}); inventory reconcile skipped`);
  }
  return orders;
}

async function fetchDashboardStats({ adminId, from, to }) {
  const columns = await readOrdersColumns();
  const includeViews = await hasAdminOrderViewsTable();
  const includeShipmentsTable = await hasShipmentsTable();
  const includeInventoryHistory = await hasInventoryHistoryTable();
  const analysisParams = [
    from, from, to, to, // devices sold
    from, from, to, to, // paid orders revenue
    from, from, to, to, // paid COD advances (₹199 partial / older ₹99 fee)
    from, from, to, to, // pending COD revenue
  ];
  const unseenJoin = includeViews
    ? `LEFT JOIN admins viewer ON viewer.id = ?
       LEFT JOIN admin_order_views aov
         ON aov.order_id = o.id
        AND aov.admin_id = viewer.id`
    : "";
  const shipmentsJoin = includeShipmentsTable
    ? `LEFT JOIN shipments s
         ON s.order_id = o.id
        AND s.sequence_no = 1`
    : "";
  const shipmentsSelect = includeShipmentsTable
    ? "s.waybill_number AS shipment_waybill_number, s.fulfillment_status AS shipment_fulfillment_status, s.shipment_status AS shipment_tracking_status,"
    : "";
  // Unpaid online orders live on the Leads page, so they do not count as unseen orders.
  const unseenPredicate = includeViews ? `is_seen = 0 AND NOT ${onlineLeadPredicate("o")}` : "FALSE";
  // Excludes a ₹199 COD partial payment (counted once, in cod_advances).
  const revenueExpr = `(${revenueExpression(columns)} - ${codPartialRevenueAdjustmentSql(columns)})`;
  const paidDateExpr = paidDateExpression(columns);
  const createdDateExpr = createdDateExpression(columns);
  // Today / this month use the same IST date-boundary expression as the
  // "Filter a period" summary, so the Sales overview TODAY tiles always match
  // a Today filter. The IST calendar date is computed in Node (not in SQL).
  const { todayIst, monthStartIst } = istCalendarDates();
  const todayStartExpr = istDateParameterStartExpression(`'${todayIst}'`);
  const monthStartExpr = istDateParameterStartExpression(`'${monthStartIst}'`);
  const shipmentExpr = shipmentPredicate(columns, "", includeShipmentsTable);
  const codExpr = codOrderPredicate(columns);
  // normalizePaymentMode defaults non-COD orders to Razorpay, so this is the
  // SQL equivalent of the frontend's !isCodOrder(order) check.
  const razorpayExpr = `NOT (${codExpr})`;
  const confirmedOrderExpr = confirmedOrderPredicate(columns);
  const deviceConfirmedExpr = deviceConfirmationPredicate(columns);
  const cancelledExpr = cancellationPredicate(
    columns,
    "o",
    includeInventoryHistory,
    includeShipmentsTable
  );
  const quantityExpr = columns.has("quantity") ? "quantity" : "0";
  const orderStatusExpr = columns.has("order_status")
    ? "COALESCE(order_status, '')"
    : "''";
  const paymentStatusExpr = columns.has("payment_status")
    ? "COALESCE(payment_status, '')"
    : "''";
  /* Shipments returning to origin (RTO in transit) or already returned are not sales. */
  const rtoStatuses = "'rto', 'returned'";
  const rtoSignals = [];
  if (columns.has("fulfillment_status")) {
    rtoSignals.push(`LOWER(TRIM(COALESCE(fulfillment_status, ''))) IN (${rtoStatuses})`);
  }
  // Older and Shipway rows can retain the carrier's raw tracking text rather
  // than the normalized fulfillment value. This reads that source data too.
  if (columns.has("shipment_status")) {
    rtoSignals.push(`LOWER(COALESCE(shipment_status, '')) REGEXP '(^|[^a-z])rto([^a-z]|$)|return'`);
  }
  if (includeShipmentsTable) {
    rtoSignals.push(`LOWER(TRIM(COALESCE(shipment_fulfillment_status, ''))) IN (${rtoStatuses})`);
    rtoSignals.push(`LOWER(COALESCE(shipment_tracking_status, '')) REGEXP '(^|[^a-z])rto([^a-z]|$)|return'`);
  }
  // logisticsState.js is the canonical carrier-status mapper. It stores all
  // RTO/return variants as `rto` or `returned` on the order and shipment.
  const rtoOrderExpr = rtoSignals.length ? `(${rtoSignals.join(" OR ")})` : "FALSE";
  const notRtoFilter = `AND NOT ${rtoOrderExpr}`;
  /* RTO split for the dashboard: already back at the warehouse ("returned" /
   * RTO Delivered) vs still on the way back (everything else that is RTO). */
  const rtoReturnedSignals = [];
  if (columns.has("fulfillment_status")) {
    rtoReturnedSignals.push(`LOWER(TRIM(COALESCE(fulfillment_status, ''))) = 'returned'`);
  }
  if (columns.has("shipment_status")) {
    rtoReturnedSignals.push(`LOWER(COALESCE(shipment_status, '')) REGEXP 'rto delivered|returned|return delivered'`);
  }
  if (includeShipmentsTable) {
    rtoReturnedSignals.push(`LOWER(TRIM(COALESCE(shipment_fulfillment_status, ''))) = 'returned'`);
    rtoReturnedSignals.push(`LOWER(COALESCE(shipment_tracking_status, '')) REGEXP 'rto delivered|returned|return delivered'`);
  }
  const rtoReturnedExpr = rtoReturnedSignals.length ? `(${rtoReturnedSignals.join(" OR ")})` : "FALSE";
  /* Stale COD: confirmed COD, still unpaid and never handed to the courier.
   * TESTING: counts every such order placed on/after STALE_COD_FROM (IST date).
   * To go back to "older than 30 days", set STALE_COD_FROM = null. */
  const STALE_COD_FROM = "2026-08-01";
  const STALE_COD_DAYS = 30;
  const staleCodDateFilter = STALE_COD_FROM
    ? `${createdDateExpr} >= ${istDateParameterStartExpression(`'${STALE_COD_FROM}'`)}`
    : `${createdDateExpr} < DATE_SUB(UTC_TIMESTAMP(), INTERVAL ${STALE_COD_DAYS} DAY)`;
  const notShippedStatuses = "'', 'unfulfilled', 'ready_to_ship', 'shipment_created', 'pickup_requested', 'pickup_failed'";
  const fulfillmentNowExpr = includeShipmentsTable
    ? "LOWER(TRIM(COALESCE(NULLIF(shipment_fulfillment_status, ''), fulfillment_status, '')))"
    : (columns.has("fulfillment_status") ? "LOWER(TRIM(COALESCE(fulfillment_status, '')))" : "''");
  /* Same RTO/return rule for the plain orders table (no shipment join columns):
   * RTO, RTO-in-transit and returned orders will never be collected, so they
   * are not pending revenue. */
  const pendingRtoSignals = [];
  if (columns.has("fulfillment_status")) {
    pendingRtoSignals.push(`LOWER(TRIM(COALESCE(orders.fulfillment_status, ''))) IN (${rtoStatuses})`);
  }
  if (columns.has("shipment_status")) {
    pendingRtoSignals.push(`LOWER(COALESCE(orders.shipment_status, '')) REGEXP '(^|[^a-z])rto([^a-z]|$)|return'`);
  }
  if (includeShipmentsTable) {
    pendingRtoSignals.push(`EXISTS (
      SELECT 1 FROM shipments pending_rto_shipment
      WHERE pending_rto_shipment.order_id = orders.id
        AND pending_rto_shipment.sequence_no = 1
        AND (
          LOWER(TRIM(COALESCE(pending_rto_shipment.fulfillment_status, ''))) IN (${rtoStatuses})
          OR LOWER(COALESCE(pending_rto_shipment.shipment_status, '')) REGEXP '(^|[^a-z])rto([^a-z]|$)|return'
        )
    )`);
  }
  const pendingNotRtoFilter = pendingRtoSignals.length
    ? `AND NOT (${pendingRtoSignals.join(" OR ")})`
    : "";
  const paidTestFilter = columns.has("is_test_order")
    ? "AND COALESCE(is_test_order, 0) = 0"
    : "";
  const deviceSkuFilter = productSkuFilter(columns, "", PH_METER_SKU);
  const codAdvanceCte = columns.has("cod_advance_fee") && columns.has("cod_advance_status")
    ? `SELECT COALESCE(cod_advance_fee, 0) AS advance_amount,
         ${columns.has("cod_advance_verified_at") ? `COALESCE(${purchasedOnExpression(columns) || "NULL"}, cod_advance_verified_at, ${createdDateExpr})` : createdDateExpr} AS advance_paid_at,
         ${createdDateExpr} AS advance_ordered_at
       FROM orders
       WHERE LOWER(TRIM(COALESCE(cod_advance_status, ''))) = 'paid'
         AND COALESCE(cod_advance_fee, 0) > 0
         ${paidTestFilter}`
    : "SELECT 0 AS advance_amount, NULL AS advance_paid_at, NULL AS advance_ordered_at FROM DUAL WHERE FALSE";

  const [statsResult, deviceCounts] = await Promise.all([
    query(
      `WITH order_rows AS (
       SELECT
         o.*,
         ${shipmentsSelect}
         ${cancelledExpr} AS cancellation_evidence,
         ${includeViews ? "(aov.order_id IS NOT NULL OR o.id <= COALESCE(viewer.order_notifications_after_id, 0))" : "0"} AS is_seen
       FROM orders o
       ${unseenJoin}
       ${shipmentsJoin}
     ),
     /* Full-table operations counts (no date filter, no LIMIT). Paid = payment_status Paid only. */
     operational AS (
       SELECT
         /* Total Orders excludes only Razorpay orders whose payment is still Pending or Failed. */
         CAST(SUM(CASE WHEN NOT (${razorpayExpr} AND LOWER(TRIM(${paymentStatusExpr})) IN ('failed', 'pending')) THEN 1 ELSE 0 END) AS SIGNED) AS total_orders,
         CAST(SUM(CASE WHEN ${razorpayExpr} AND LOWER(TRIM(${paymentStatusExpr})) IN ('failed', 'pending') THEN 1 ELSE 0 END) AS SIGNED) AS razorpay_failed_pending_orders,
         CAST(SUM(CASE WHEN LOWER(${orderStatusExpr}) IN ('new', 'pending') THEN 1 ELSE 0 END) AS SIGNED) AS new_orders,
         CAST(SUM(CASE WHEN ${paymentStatusExpr} = 'Paid' THEN 1 ELSE 0 END) AS SIGNED) AS paid_orders,
         CAST(SUM(CASE WHEN ${paymentStatusExpr} = 'Pending' THEN 1 ELSE 0 END) AS SIGNED) AS pending_payments,
         CAST(SUM(CASE WHEN ${codExpr} THEN 1 ELSE 0 END) AS SIGNED) AS cod_orders,
         /* Mirrors the Dashboard Razorpay Paid Orders card: paid, non-COD. */
         CAST(SUM(CASE WHEN ${razorpayExpr} AND LOWER(TRIM(${paymentStatusExpr})) = 'paid' THEN 1 ELSE 0 END) AS SIGNED) AS razorpay_paid_orders,
         /* Paid COD excludes RTO/return shipments. RTO/return is its own
          * operational count, independent of payment method or status. */
         CAST(SUM(CASE WHEN ${codExpr} AND LOWER(TRIM(${paymentStatusExpr})) = 'paid' AND NOT ${rtoOrderExpr} THEN 1 ELSE 0 END) AS SIGNED) AS cod_paid_orders,
         CAST(SUM(CASE WHEN ${rtoOrderExpr} THEN 1 ELSE 0 END) AS SIGNED) AS rto_return_orders,
         CAST(SUM(CASE WHEN ${rtoOrderExpr} AND ${rtoReturnedExpr} THEN 1 ELSE 0 END) AS SIGNED) AS rto_delivered_orders,
         CAST(SUM(CASE WHEN ${rtoOrderExpr} AND NOT ${rtoReturnedExpr} THEN 1 ELSE 0 END) AS SIGNED) AS rto_in_transit_orders,
         CAST(SUM(CASE WHEN ${codExpr}
               AND ${confirmedOrderExpr}
               AND LOWER(TRIM(${paymentStatusExpr})) = 'pending'
               AND NOT cancellation_evidence
               AND NOT ${rtoOrderExpr}
               AND ${staleCodDateFilter}
               AND ${fulfillmentNowExpr} IN (${notShippedStatuses})
             THEN 1 ELSE 0 END) AS SIGNED) AS stale_cod_orders,
         CAST(SUM(CASE WHEN ${shipmentExpr} THEN 1 ELSE 0 END) AS SIGNED) AS shipments_created,
         /* Cancelled card = cancelled orders that are not RTO. RTO / Returned
          * is its own card, so an order is never counted in both. */
         CAST(SUM(CASE WHEN cancellation_evidence AND NOT ${rtoOrderExpr} THEN 1 ELSE 0 END) AS SIGNED) AS cancelled_orders,
         CAST(SUM(CASE WHEN ${unseenPredicate} THEN 1 ELSE 0 END) AS SIGNED) AS unseen_orders
       FROM order_rows o
     ),
     /*
      * Device quantities and revenue deliberately have different eligibility
      * rules. Only confirmation-status Confirmed orders contribute: a confirmed
      * COD order is a sale from its creation date, even before collection, while
      * a confirmed Razorpay order must also be Paid. A paid payment does not
      * promote New or Pending. Revenue remains payment-confirmed only.
      * order_rows can repeat an order when the shipments or view join matches
      * more than one row, so quantity is collapsed to one row per order id
      * before it is summed.
      */
     device_orders AS (
       SELECT
         id,
         MAX(device_quantity) AS quantity,
         MAX(device_counted_at) AS device_counted_at,
         MAX(device_paid) AS is_paid
       FROM (
         SELECT
           id,
           ${quantityExpr} AS device_quantity,
           CASE WHEN ${codExpr} THEN ${createdDateExpr} ELSE ${paidDateExpr} END AS device_counted_at,
           CASE WHEN LOWER(TRIM(${paymentStatusExpr})) = 'paid' THEN 1 ELSE 0 END AS device_paid
         FROM order_rows
         WHERE NOT cancellation_evidence
           AND ${deviceConfirmedExpr}
           AND (
             ${codExpr}
             OR (
               NOT (${codExpr})
               AND LOWER(TRIM(${paymentStatusExpr})) = 'paid'
             )
           )
           ${notRtoFilter}
           ${paidTestFilter}
           ${deviceSkuFilter}
       ) device_order_rows
       GROUP BY id
     ),
     paid_orders AS (
       SELECT *, ${paidDateExpr} AS paid_at, ${createdDateExpr} AS ordered_at
       FROM orders
       WHERE ${paymentStatusExpr} = 'Paid'
         AND LOWER(${orderStatusExpr}) <> 'cancelled'
         ${paidTestFilter}
     ),
     /* Paid COD advances (₹199 partial payment; older orders a ₹99 fee),
      * collected online: revenue received on the verification date. The ₹199
      * is subtracted from paid/pending COD amounts (revenueExpr), so it is
      * never double counted when the COD balance is later collected. */
     cod_advances AS (
       ${codAdvanceCte}
     ),
     pending_cod_orders AS (
       SELECT *, ${createdDateExpr} AS pending_at
       FROM orders
       WHERE ${codExpr}
         AND ${confirmedOrderExpr}
         AND ${paymentStatusExpr} = 'Pending'
         ${pendingNotRtoFilter}
         ${paidTestFilter}
     ),
    sales AS (
      SELECT
         /* Devices Sold = paid orders only (Razorpay paid + COD marked paid).
          * COD Payment Pending = confirmed COD not yet marked paid. Together
          * they equal every confirmed, non-RTO device. */
         CAST(COALESCE((SELECT SUM(quantity) FROM device_orders WHERE is_paid = 1), 0) AS SIGNED) AS devices_sold,
         CAST(COALESCE((SELECT SUM(quantity) FROM device_orders WHERE is_paid = 0), 0) AS SIGNED) AS cod_pending_devices,
         CAST(COALESCE((SELECT SUM(${revenueExpr}) FROM paid_orders), 0)
           + COALESCE((SELECT SUM(advance_amount) FROM cod_advances), 0) AS DECIMAL(12,2)) AS revenue_received,
         CAST(COALESCE(
           (SELECT SUM(CASE
             WHEN device_counted_at IS NOT NULL
               AND device_counted_at >= ${todayStartExpr}
               AND device_counted_at < DATE_ADD(${todayStartExpr}, INTERVAL 1 DAY)
             THEN quantity ELSE 0 END)
            FROM device_orders WHERE is_paid = 1),
           0) AS SIGNED) AS today_devices_sold,
         CAST(COALESCE(
           (SELECT SUM(CASE
             WHEN device_counted_at IS NOT NULL
               AND device_counted_at >= ${todayStartExpr}
               AND device_counted_at < DATE_ADD(${todayStartExpr}, INTERVAL 1 DAY)
             THEN quantity ELSE 0 END)
            FROM device_orders WHERE is_paid = 0),
           0) AS SIGNED) AS today_cod_pending_devices,
         CAST(COALESCE(
           (SELECT SUM(CASE
             WHEN paid_at IS NOT NULL
               AND paid_at >= ${todayStartExpr}
               AND paid_at < DATE_ADD(${todayStartExpr}, INTERVAL 1 DAY)
             THEN ${revenueExpr} ELSE 0 END)
            FROM paid_orders),
           0)
           + COALESCE(
           (SELECT SUM(CASE
             WHEN advance_paid_at >= ${todayStartExpr}
               AND advance_paid_at < DATE_ADD(${todayStartExpr}, INTERVAL 1 DAY)
             THEN advance_amount ELSE 0 END)
            FROM cod_advances),
           0) AS DECIMAL(12,2)) AS today_revenue,
         CAST(COALESCE(
           (SELECT SUM(CASE
             WHEN device_counted_at IS NOT NULL
               AND device_counted_at >= ${monthStartExpr}
               AND device_counted_at < DATE_ADD(${monthStartExpr}, INTERVAL 1 MONTH)
             THEN quantity ELSE 0 END)
            FROM device_orders WHERE is_paid = 1),
           0) AS SIGNED) AS month_devices_sold,
         CAST(COALESCE(
           (SELECT SUM(CASE
             WHEN device_counted_at IS NOT NULL
               AND device_counted_at >= ${monthStartExpr}
               AND device_counted_at < DATE_ADD(${monthStartExpr}, INTERVAL 1 MONTH)
             THEN quantity ELSE 0 END)
            FROM device_orders WHERE is_paid = 0),
           0) AS SIGNED) AS month_cod_pending_devices,
         CAST(COALESCE(
           (SELECT SUM(CASE
             WHEN paid_at IS NOT NULL
               AND paid_at >= ${monthStartExpr}
               AND paid_at < DATE_ADD(${monthStartExpr}, INTERVAL 1 MONTH)
             THEN ${revenueExpr} ELSE 0 END)
            FROM paid_orders),
           0)
           + COALESCE(
           (SELECT SUM(CASE
             WHEN advance_paid_at >= ${monthStartExpr}
               AND advance_paid_at < DATE_ADD(${monthStartExpr}, INTERVAL 1 MONTH)
             THEN advance_amount ELSE 0 END)
            FROM cod_advances),
           0) AS DECIMAL(12,2)) AS month_revenue
     ),
     analysis AS (
       SELECT
         /* These three summaries share their contributing CTEs with the
          * preset tiles; only the same explicit IST date range changes. */
         /* Selected-period Devices Sold matches the "Total Devices Sold"
          * tiles: paid devices plus confirmed COD devices not yet paid. */
         CAST(COALESCE((
           SELECT SUM(quantity)
           FROM device_orders
           WHERE (? IS NULL OR device_counted_at >= ${istDateParameterStartExpression("?")})
             AND (? IS NULL OR device_counted_at < DATE_ADD(${istDateParameterStartExpression("?")}, INTERVAL 1 DAY))
         ), 0) AS SIGNED) AS analysis_devices_sold,
         CAST(COALESCE((
           SELECT SUM(${revenueExpr})
           FROM paid_orders
           /* Date-filtered revenue is attributed to the order date (e.g. COD
            * ordered 1 Nov, cash collected later, counts on 1 Nov). The
            * Sales overview tiles above stay on the payment date. */
           WHERE (? IS NULL OR ordered_at >= ${istDateParameterStartExpression("?")})
             AND (? IS NULL OR ordered_at < DATE_ADD(${istDateParameterStartExpression("?")}, INTERVAL 1 DAY))
         ), 0)
         + COALESCE((
           SELECT SUM(advance_amount)
           FROM cod_advances
           WHERE (? IS NULL OR advance_ordered_at >= ${istDateParameterStartExpression("?")})
             AND (? IS NULL OR advance_ordered_at < DATE_ADD(${istDateParameterStartExpression("?")}, INTERVAL 1 DAY))
         ), 0) AS DECIMAL(12,2)) AS analysis_revenue_received,
         CAST(COALESCE((
           SELECT SUM(${revenueExpr})
           FROM pending_cod_orders
           WHERE (? IS NULL OR pending_at >= ${istDateParameterStartExpression("?")})
             AND (? IS NULL OR pending_at < DATE_ADD(${istDateParameterStartExpression("?")}, INTERVAL 1 DAY))
         ), 0) AS DECIMAL(12,2)) AS analysis_pending_revenue
     )
     SELECT
       operational.*,
       sales.*,
       analysis.analysis_devices_sold,
       analysis.analysis_revenue_received,
       analysis.analysis_pending_revenue
     FROM operational
     CROSS JOIN sales
     CROSS JOIN analysis`,
      includeViews ? [adminId, ...analysisParams] : analysisParams
    ),
    fetchDeviceCounts({ from, to }),
  ]);
  const { rows } = statsResult;

  // Keep the main CTE query for operational/revenue data, but never use its
  // device_orders values. The CTE-free aggregate is reliable on MariaDB 11.8.
  return rows[0] ? { ...rows[0], ...deviceCounts } : null;
}

/**
 * The Inventory Sold card mirrors Revenue's "All-time Devices Sold":
 * the quantity of eligible paid devices, not the number of paid orders.
 */
export async function getInventoryDevicesSold(adminId, fetchStats = fetchDashboardStats) {
  const stats = await fetchStats({ adminId, from: null, to: null });
  return Number(stats?.devices_sold || 0);
}

/**
 * Inventory device quantities (all time):
 * - paidSold: Revenue's "All-time Devices Sold" (paid, confirmed, not cancelled/RTO/test)
 * - codPending: confirmed COD devices still Payment Pending (not cancelled/RTO/test).
 *   Website COD orders are created as Confirmed, so each new COD order adds its quantity;
 *   cancelling it removes it again.
 */
export async function getInventoryDeviceCounts(adminId, fetchStats = fetchDashboardStats) {
  const stats = await fetchStats({ adminId, from: null, to: null });
  return {
    paidSold: Number(stats?.devices_sold || 0),
    codPending: Number(stats?.cod_pending_devices || 0),
  };
}

export async function getStats(req, res) {
  const adminId = Number(req.user?.admin_id || req.user?.id);
  if (!Number.isInteger(adminId) || adminId <= 0) {
    return res.status(401).json({
      success: false,
      message: "Unauthorized",
    });
  }

  const range = parseRange(req);
  if (range.error) {
    return res.status(400).json({
      success: false,
      message: range.error,
    });
  }

  const { from, to } = range;

  try {
    const stats = await fetchDashboardStats({
      adminId,
      from,
      to,
    });

    if (!stats) {
      return res.status(200).json({
        success: true,
        totalOrders: 0,
        razorpayFailedPendingOrders: 0,
        newOrders: 0,
        paidOrders: 0,
        pendingPayments: 0,
        codOrders: 0,
        codPaidOrders: 0,
        rtoReturnOrders: 0,
        rtoDeliveredOrders: 0,
        rtoInTransitOrders: 0,
        staleCodOrders: 0,
        shipmentsCreated: 0,
        cancelledOrders: 0,
        unseenOrders: 0,
        devicesSold: 0,
        codPendingDevices: 0,
        revenueReceived: 0,
        todayDevicesSold: 0,
        todayCodPendingDevices: 0,
        todayRevenue: 0,
        monthDevicesSold: 0,
        monthCodPendingDevices: 0,
        monthRevenue: 0,
        deletedOrders: await countDeletedOrders(),
        analysis: emptyAnalysis(from, to),
      });
    }

    return res.status(200).json({
      success: true,
      ...mapStatsRow(stats, from, to),
      deletedOrders: await countDeletedOrders(),
    });
  } catch (error) {
    console.error("Dashboard stats error:", {
      message: error?.message,
      code: error?.code,
    });
    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
}
