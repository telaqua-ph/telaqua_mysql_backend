/**
 * controllers/orderController.js
 *
 * Orders business logic — preserved from Vercel serverless handlers.
 * Includes restored DELETE /api/orders/:id.
 */

import { isMissingTableError } from "../lib/dbErrors.js";
import { archiveDeletedOrder, ensureDeletedOrdersTable, listDeletedOrders } from "../services/deletedOrdersService.js";
import { query } from "../config/db.js";
import { requiresAffiliateCodAdvance } from "../utils/codAffiliate.js";
import {
  ensureWhatsappConsentColumns,
  parseWhatsappConsent,
} from "../services/whatsappConsent.js";
import { logPaymentEvent, reconcileRazorpayOrder, triggerOrderFulfillmentAsync } from "../services/confirmRazorpayPayment.js";
import { triggerOrderPlacedWhatsAppAsync } from "../services/interaktOrderPlacedService.js";
import { getProduct, parseRequestedSku, PH_METER_SKU } from "../services/productCatalog.js";
import { nextOrderNumber } from "../services/orderNumber.js";
import { saveOrderSku } from "../services/orderProduct.js";
import {
  AddonError,
  getAvailableSachetsForAddon,
  normalizeAddonInput,
  setSachetAddon,
  wantsAddon,
} from "../services/sachetAddonService.js";
import {
  assertPrepaidReferenceUnused,
  deductStockOrRollback,
  ensureManualPrepaidColumns,
  paymentDateValue,
  validatePrepaidPayment,
  verifyRazorpayPayment,
} from "../services/manualPrepaidOrder.js";
import { triggerCalibrationVideoWhatsAppAsync } from "../services/interaktCalibrationVideoService.js";
import { scheduleMetaPurchase } from "../services/metaPurchase.js";
import {
  assertStockAvailable,
  deductStockForSale,
  dispatchInventoryAlertEmails,
  restoreStockForCancellation,
  undoInventoryForDeletedOrder,
} from "../services/inventoryService.js";
import {
  buildFinancialSnapshot,
  resolveOrderPricing,
} from "../services/orderPricing.js";
import { normalizePromoCode } from "../services/promoService.js";
import { deriveOrderConfirmationStatus } from "../services/orderDisplayStatus.js";
import { deriveShipmentStatusDisplay } from "../services/shipmentStatusDisplay.js";
import { assertSachetPacksAvailable, deductWebsiteSachets, parseSachetPacks, saveWebsiteSachetPacks } from "../services/websiteSachetPacks.js";
import { resolveSoldDevices } from "../services/soldDeviceQuantity.js";
import {
  isCodOrder,
  withNormalizedPaymentMode,
} from "../services/paymentMode.js";
import { isMissingColumnError } from "../lib/dbErrors.js";
import {
  attributionValues,
  isMissingAttributionColumnError,
  parseOrderAttribution,
} from "../lib/orderAttribution.js";
import { pool } from "../config/db.js";
import crypto from "node:crypto";
import { isSafeFailedShipmentPlaceholder } from "../services/shipmentDeletionSafety.js";
import { resolveOrderEmail } from "../utils/guestEmail.js";
import { onlineLeadPredicate } from "../services/leads.js";
import { hasCourierAssignment } from "../services/courierAssignment.js";
import { recordPrepaidDiscount } from "../services/prepaidDiscount.js";

const ALLOWED_ORDER_STATUSES = [
  "New",
  "Confirmed",
  "Processing",
  "Shipped",
  "Delivered",
  "Cancelled",
];

const ALLOWED_PAYMENT_STATUSES = ["Pending", "Paid", "Failed", "Refunded"];

export function createInvoiceAccessToken() {
  const token = crypto.randomBytes(32).toString("hex");
  const hash = crypto.createHash("sha256").update(token).digest("hex");
  return { token, hash };
}

async function attachLatestShipments(orders) {
  if (!orders.length) return orders;
  try {
    const ids = orders.map((order) => Number(order.id)).filter(Number.isInteger);
    if (!ids.length) return orders;
    const placeholders = ids.map(() => "?").join(",");
    const { rows } = await query(
      `SELECT * FROM shipments WHERE sequence_no=1 AND order_id IN (${placeholders})`,
      ids
    );
    const byOrder = new Map(rows.map((shipment) => [Number(shipment.order_id), shipment]));
    return orders.map((order) => {
      const shipment = byOrder.get(Number(order.id));
      if (!shipment) return order;
      return {
        ...order,
        shipment_record_id: shipment.id,
        shipping_provider: shipment.provider || "Delhivery",
        courier_name: shipment.courier_name || null,
        carrier_id: shipment.carrier_id || null,
        fulfillment_status: shipment.fulfillment_status || order.fulfillment_status,
        waybill: shipment.waybill_number || order.waybill,
        delhivery_shipment_id: shipment.shipment_id || order.delhivery_shipment_id,
        shipment_status: shipment.shipment_status || order.shipment_status,
        shipment_status_code: shipment.shipment_status_code,
        tracking_status_at: shipment.shipment_status_at,
        shipment_created_at: shipment.shipment_created_at || order.shipment_created_at,
        serviceable: shipment.serviceable,
        serviceability_message: shipment.serviceability_message,
        serviceability_checked_at: shipment.serviceability_checked_at,
        pickup_status: shipment.pickup_status || (shipment.pickup_requested_at ? "Requested" : order.pickup_status),
        pickup_requested_at: shipment.pickup_requested_at || order.pickup_requested_at,
        pickup_date: shipment.pickup_date,
        pickup_location: shipment.pickup_location,
        pickup_reference: shipment.pickup_reference,
        tracking_status: shipment.shipment_status || order.tracking_status,
        tracking_updated_at: shipment.last_tracking_update || order.tracking_updated_at,
        tracking_location: shipment.current_location,
        expected_delivery_date: shipment.expected_delivery_date,
        estimated_tat: shipment.estimated_tat,
        tat_checked_at: shipment.tat_checked_at,
        shipping_charge: shipment.shipping_charge,
        rate_calculated_at: shipment.rate_calculated_at,
        label_data: shipment.shipping_label_url || order.label_data,
        label_status: shipment.label_status,
        label_generated_at: shipment.label_generated_at,
        ndr_status: shipment.ndr_status,
        ndr_reason: shipment.ndr_reason,
        shipment_error: shipment.last_error || order.shipment_error,
        shipment_error_at: shipment.last_error_at,
      };
    });
  } catch (error) {
    if (error?.code === "ER_NO_SUCH_TABLE") return orders;
    throw error;
  }
}

function isCancellationMarkedOnOrder(order) {
  const status = String(order?.order_status || order?.status || "").trim().toLowerCase();
  if (["cancelled", "canceled"].includes(status)) return true;
  if (Number(order?.is_cancelled) === 1) return true;
  if (order?.cancelled_at || order?.canceled_at) return true;
  const fulfillment = String(order?.fulfillment_status || "").trim().toLowerCase();
  const shipment = String(order?.shipment_status || "").trim().toLowerCase();
  return ["cancelled", "canceled"].includes(fulfillment) || ["cancelled", "canceled"].includes(shipment);
}

/** Annotate list/detail rows with cancellation evidence from the audit tables. */
async function attachCancellationFlags(orders) {
  if (!orders.length) return orders;
  const ids = orders.map((order) => Number(order.id)).filter(Number.isInteger);
  if (!ids.length) return orders;
  const placeholders = ids.map(() => "?").join(",");
  const cancelledIds = new Set();

  try {
    const { rows } = await query(
      `SELECT DISTINCT order_id FROM inventory_history
       WHERE order_id IN (${placeholders})
         AND UPPER(TRIM(COALESCE(transaction_type, ''))) = 'CANCELLATION'`,
      ids
    );
    rows.forEach((row) => cancelledIds.add(Number(row.order_id)));
  } catch (error) {
    if (error?.code !== "ER_NO_SUCH_TABLE") throw error;
  }

  try {
    const { rows } = await query(
      `SELECT DISTINCT order_id FROM shipments
       WHERE order_id IN (${placeholders})
         AND (
           LOWER(TRIM(COALESCE(fulfillment_status, ''))) IN ('cancelled', 'canceled')
           OR LOWER(TRIM(COALESCE(shipment_status, ''))) IN ('cancelled', 'canceled')
         )`,
      ids
    );
    rows.forEach((row) => cancelledIds.add(Number(row.order_id)));
  } catch (error) {
    if (error?.code !== "ER_NO_SUCH_TABLE") throw error;
  }

  return orders.map((order) => ({
    ...order,
    is_cancelled: isCancellationMarkedOnOrder(order) || cancelledIds.has(Number(order.id)) ? 1 : 0,
  }));
}

function trimStr(value) {
  return typeof value === "string" ? value.trim() : value;
}

function withDisplayStatuses(order) {
  const normalized = withNormalizedPaymentMode(order);
  const sold = resolveSoldDevices(normalized);
  return {
    ...normalized,
    quantity: sold.quantity,
    unit_price: sold.unitPrice,
    email: resolveOrderEmail(normalized.email, normalized.phone),
    // This is a presentation-only confirmation label. Persisted order_status
    // and fulfillment_status remain available for lifecycle/detail views.
    confirmation_status: deriveOrderConfirmationStatus(normalized),
    shipment_status_display: deriveShipmentStatusDisplay(normalized),
    shipment_status_updated_at:
      normalized.tracking_status_at ||
      normalized.tracking_updated_at ||
      normalized.shipment_created_at ||
      null,
  };
}

const EXPORT_DATE = /^\d{4}-\d{2}-\d{2}$/;
const exportText = (value) => String(value ?? "").trim();
const exportDate = (value) => {
  const raw = exportText(value);
  const mysqlDate = raw.match(/^(\d{4}-\d{2}-\d{2})/);
  if (mysqlDate) return mysqlDate[1];
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return "";
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(date);
  const get = (type) => parts.find((part) => part.type === type)?.value || "";
  return `${get("year")}-${get("month")}-${get("day")}`;
};

function exportShipmentLabel(order) {
  const status = exportText(order.fulfillment_status).toLowerCase();
  const labels = { unfulfilled: "Unfulfilled", ready_to_ship: "Ready to Ship", shipment_created: "Shipment Created", pickup_requested: "Pickup Requested", picked_up: "Picked Up", in_transit: "In Transit", out_for_delivery: "Out for Delivery", delivered: "Delivered", delivery_failed: "Failed", pickup_failed: "Pickup Failed", ndr: "NDR / Exceptions", rto: "RTO / Returning", cancelled: "Cancelled", returned: "Returned" };
  if (status && status !== "unfulfilled" && labels[status]) return labels[status];
  const shipment = exportText(order.shipment_status || "Not Created").toLowerCase().replace(/_/g, " ");
  const tracking = exportText(order.tracking_status).toLowerCase().replace(/_/g, " ");
  const has = (value) => value != null && exportText(value) !== "" && exportText(value) !== "—" && exportText(value).toLowerCase() !== "null";
  if (tracking.includes("delivered") || tracking === "dlvd") return "Delivered";
  if (tracking.includes("ndr") || shipment.includes("ndr")) return "NDR / Exceptions";
  if (tracking.includes("exception") || shipment.includes("fail") || shipment.includes("error") || (has(order.shipment_error) && !has(order.waybill))) return "Failed";
  if (tracking.includes("out for delivery") || /\bofd\b/.test(tracking)) return "Out for Delivery";
  if (tracking.includes("transit")) return "In Transit";
  if (tracking.includes("picked up") || tracking.includes("pickup done")) return "Picked Up";
  const pickup = exportText(order.pickup_status).toLowerCase().replace(/_/g, " ");
  if (["requested", "confirmed", "successful", "success", "pickup requested"].includes(pickup) && has(order.pickup_requested_at)) return "Pickup Requested";
  if (has(order.label_data)) return "Label Generated";
  if (shipment && shipment !== "not created" && !shipment.startsWith("not ") && !shipment.includes("fail") && !shipment.includes("error") && (["created", "success", "successful", "confirmed"].includes(shipment) || shipment.includes("created"))) return "Shipment Created";
  if (has(order.waybill)) return "Ready to Ship";
  return labels[status] || "Unfulfilled";
}

function matchesExportMetric(order, metric) {
  if (!metric) return true;
  const status = exportText(order.order_status || order.status).toLowerCase();
  const payment = exportText(order.payment_status).toLowerCase();
  const mode = exportText(order.payment_mode).toLowerCase();
  const method = exportText(order.payment_method).toLowerCase();
  const isCod = mode === "cod" || (
    mode !== "razorpay" && ["cod", "cash on delivery", "cash_on_delivery"].includes(method)
  );
  const razorpayFailedOrPending = !isCod && ["failed", "pending"].includes(payment);
  const cancelled = Number(order.is_cancelled) === 1 || status === "cancelled";
  const rto = [
    order.fulfillment_status,
    order.shipment_status,
    order.tracking_status,
  ].some((value) => {
    const shipmentState = exportText(value).toLowerCase();
    return shipmentState === "rto" || shipmentState === "returned" ||
      /(^|[^a-z])rto([^a-z]|$)|return/.test(shipmentState);
  });
  const confirmed = deriveOrderConfirmationStatus(order) === "Confirmed" && !cancelled;
  if (metric === "new") return ["new", "pending"].includes(status);
  if (metric === "cod_paid") return isCod && payment === "paid" && !rto;
  if (metric === "rto_return") return rto;
  if (metric === "cancelled") return cancelled || rto;
  if (metric === "sales_devices") return confirmed && !rto && payment === "paid";
  if (metric === "sales_cod_pending_devices") return confirmed && !rto && mode === "cod" && payment !== "paid";
  if (metric === "sales_total_devices") {
    return confirmed && !rto && (
      payment === "paid" ||
      (mode === "cod" && payment !== "paid")
    );
  }
  if (metric === "sales_revenue_received") return payment === "paid" && !cancelled;
  if (metric === "sales_pending_revenue") return confirmed && isCod && payment === "pending" && !rto;
  if (metric === "shipments_created") return exportShipmentLabel(order) === "Shipment Created";
  if (metric === "razorpay_failed_pending") return razorpayFailedOrPending;
  return true;
}

/** Server-side export guard. Selected IDs never bypass the active filters. */
export function filterOrdersForExport(rows, input = {}) {
  const filters = input && typeof input === "object" ? input : {};
  const selectedIds = Array.isArray(filters.selectedOrderIds)
    ? new Set(filters.selectedOrderIds.map((id) => String(id)).filter((id) => /^\d+$/.test(id)))
    : new Set();
  const allTime = filters.allTime === true;
  const startDate = EXPORT_DATE.test(filters.startDate || "") ? filters.startDate : "";
  const endDate = EXPORT_DATE.test(filters.endDate || "") ? filters.endDate : "";
  const search = exportText(filters.search).toLowerCase();
  const status = exportText(filters.statusFilter || "All");
  const payment = exportText(filters.paymentFilter || "All");
  const paymentMode = exportText(filters.paymentModeFilter || "All");
  const shipment = exportText(filters.shipmentFilter || "All");
  const product = exportText(filters.productFilter || "All");
  const metric = exportText(filters.metricFilter);
  const hasActiveFilter = Boolean(startDate || endDate || search || metric || filters.unseenOnly === true ||
    status !== "All" || payment !== "All" || paymentMode !== "All" || shipment !== "All" || product !== "All");
  if (!allTime && selectedIds.size === 0 && !hasActiveFilter) return [];

  return rows.filter((order) => {
    const createdDate = EXPORT_DATE.test(order.purchased_on || "")
      ? order.purchased_on
      : exportDate(order.created_at);
    if ((startDate && createdDate < startDate) || (endDate && createdDate > endDate)) return false;
    if (selectedIds.size && !selectedIds.has(String(order.id))) return false;
    if (!matchesExportMetric(order, metric)) return false;
    if (status !== "All" && deriveOrderConfirmationStatus(order) !== status) return false;
    if (payment !== "All") {
      // Same as the admin list: Offline Paid and COD Paid count as Paid.
      const stored = exportText(order.payment_status);
      const asListed = ["offline paid", "cod paid"].includes(stored.toLowerCase()) ? "Paid" : (stored || "Pending");
      if (asListed !== payment) return false;
    }
    const normalizedMode = String(order.payment_mode || order.paymentMethod || "razorpay").toLowerCase() === "cod" ? "COD" : "Razorpay";
    if (paymentMode === "COD Advance") {
      if (normalizedMode !== "COD" || !order.cod_advance_status) return false;
    } else if (paymentMode !== "All" && normalizedMode !== paymentMode) return false;
    if (shipment !== "All") {
      // Match the label the admin Orders list shows in its Shipment column.
      const shown = exportText(order.shipment_status_display || deriveShipmentStatusDisplay(withNormalizedPaymentMode(order))) || exportShipmentLabel(order);
      if (shown !== shipment) return false;
    }
    if (product !== "All" && (order.sku || "PHM-001") !== product) return false;
    if (filters.unseenOnly === true && Boolean(order.is_seen)) return false;
    if (search) {
      const haystack = [order.order_number, order.customer_name, order.phone, order.email, order.product_name, order.waybill, order.promo_code, order.city]
        .map((value) => exportText(value).toLowerCase()).join(" ");
      if (!haystack.includes(search)) return false;
    }
    return true;
  });
}

async function loadOrdersForAdmin(adminId, { all = false } = {}) {
  // The Orders UI is intentionally bounded; exports must never inherit that cap.
  const limitClause = all ? "" : " LIMIT 2000";
  let rows;
  try {
    const result = await query(
      `SELECT o.*, (aov.order_id IS NOT NULL OR o.id <= COALESCE(viewer.order_notifications_after_id, 0)) AS is_seen, aov.first_viewed_at, aov.last_viewed_at
       FROM orders o LEFT JOIN admins viewer ON viewer.id = ?
       LEFT JOIN admin_order_views aov ON aov.order_id = o.id AND aov.admin_id = viewer.id
       WHERE NOT ${onlineLeadPredicate("o")}
       ORDER BY o.created_at DESC, o.id DESC${limitClause}`, [adminId]
    );
    rows = result.rows;
  } catch (joinError) {
    if (joinError?.code !== "ER_NO_SUCH_TABLE" || !String(joinError?.message || "").includes("admin_order_views")) throw joinError;
    rows = (await query(`SELECT o.*, 0 AS is_seen, NULL AS first_viewed_at, NULL AS last_viewed_at FROM orders o WHERE NOT ${onlineLeadPredicate("o")} ORDER BY o.created_at DESC, o.id DESC${limitClause}`)).rows;
  }
  return (await attachCancellationFlags(await attachLatestShipments(rows))).map(withDisplayStatuses);
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function validateCreateOrder(body) {
  if (!body || typeof body !== "object") {
    return { error: "Invalid JSON body" };
  }

  const customer_name = trimStr(body.customer_name);
  const phone = trimStr(body.phone);
  const emailRaw = trimStr(body.email);
  const address = trimStr(body.address);
  const city = trimStr(body.city);
  const state = trimStr(body.state);
  const pincode = trimStr(body.pincode);
  const payment_method = trimStr(body.payment_method);

  const quantity = Number(body.quantity);
  const unit_price = Number(body.unit_price);
  const total_amount = Number(body.total_amount);

  if (!customer_name) {
    return { error: "customer_name is required" };
  }
  if (!phone) {
    return { error: "phone is required" };
  }
  if (!/^\d{10}$/.test(String(phone))) {
    return { error: "phone must contain exactly 10 digits" };
  }
  if (!address) {
    return { error: "address is required" };
  }
  if (body.quantity === undefined || body.quantity === null || body.quantity === "") {
    return { error: "quantity is required" };
  }
  if (!Number.isFinite(quantity) || !Number.isInteger(quantity) || quantity <= 0) {
    return { error: "quantity must be an integer greater than 0" };
  }
  if (body.unit_price === undefined || body.unit_price === null || body.unit_price === "") {
    return { error: "unit_price is required" };
  }
  if (!Number.isFinite(unit_price) || unit_price <= 0) {
    return { error: "unit_price must be a positive number" };
  }
  if (body.total_amount === undefined || body.total_amount === null || body.total_amount === "") {
    return { error: "total_amount is required" };
  }
  if (!Number.isFinite(total_amount) || total_amount <= 0) {
    return { error: "total_amount must be a positive number" };
  }
  if (!payment_method) {
    return { error: "payment_method is required" };
  }

  const consent = parseWhatsappConsent(body);
  if (consent.error) {
    return { error: consent.error };
  }

  const suppliedEmail = typeof emailRaw === "string" ? emailRaw.trim() : "";
  if (suppliedEmail && !isValidEmail(suppliedEmail)) {
    return { error: "email must be a valid email address" };
  }
  const email = resolveOrderEmail(suppliedEmail, phone);

  return {
    data: {
      customer_name,
      phone: String(phone),
      email,
      address,
      city: city || null,
      state: state || null,
      pincode: pincode || null,
      quantity,
      unit_price,
      total_amount,
      payment_method,
      whatsapp_updates_consent: consent.whatsapp_updates_consent,
      whatsapp_consent_at: consent.whatsapp_consent_at,
    },
  };
}

const OFFLINE_SOLD_OPTIONS = ["COD Paid-Cash", "COD Paid-QR"];

function offlineSaleFromChoice(value) {
  const raw = String(value || "").trim();
  // Orders-page Add COD Order sends no paid type. That is a normal pending COD
  // and must stay off the Offline Sold list.
  if (!raw || raw.toLowerCase() === "cod pending") {
    return {
      offline_sold: null,
      payment_status: "Pending",
      payment_method: "cod",
    };
  }
  const label = OFFLINE_SOLD_OPTIONS.find(
    (item) => item.toLowerCase() === raw.toLowerCase()
  );
  if (!label) return null;
  return {
    offline_sold: label,
    payment_status: "Paid",
    payment_method: "cod",
  };
}

async function ensureOfflineSoldColumns() {
  const found = await query(
    `SELECT COLUMN_NAME AS column_name, DATA_TYPE AS data_type
     FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = 'orders'
       AND COLUMN_NAME IN ('offline_sold', 'order_channel', 'purchased_on')`
  );
  const columns = new Set(
    found.rows.map((row) => String(row.column_name || row.COLUMN_NAME || "").toLowerCase())
  );
  const purchasedOnType = found.rows.find(
    (row) => String(row.column_name || row.COLUMN_NAME || "").toLowerCase() === "purchased_on"
  );
  // Stored as 'YYYY-MM-DD' text so the driver never shifts the calendar day by
  // the server timezone (a DATE column comes back as a JS Date at local midnight).
  if (purchasedOnType && String(purchasedOnType.data_type || purchasedOnType.DATA_TYPE || "").toLowerCase() === "date") {
    await query(`ALTER TABLE orders MODIFY COLUMN purchased_on VARCHAR(10) NULL`);
  }
  if (!columns.has("offline_sold")) {
    await query(`ALTER TABLE orders ADD COLUMN offline_sold VARCHAR(32) NULL`);
  }
  if (!columns.has("order_channel")) {
    await query(`ALTER TABLE orders ADD COLUMN order_channel VARCHAR(32) NULL`);
  }
  if (!columns.has("purchased_on")) {
    await query(`ALTER TABLE orders ADD COLUMN purchased_on VARCHAR(10) NULL`);
  }
}

/** Today's date (YYYY-MM-DD) in India time, so "today" matches the admin's calendar. */
function todayInIndia() {
  return new Date(Date.now() + 330 * 60 * 1000).toISOString().slice(0, 10);
}

/** Purchased On must be a real YYYY-MM-DD date, not in the future. */
function parsePurchasedOn(value) {
  const raw = String(value || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
  const date = new Date(`${raw}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== raw) return null;
  if (raw > todayInIndia()) return null;
  return raw;
}

function validateManualCodOrder(body) {
  if (!body || typeof body !== "object") {
    return { error: "Invalid JSON body" };
  }

  const customer_name = trimStr(body.customer_name);
  const phone = trimStr(body.phone);
  const emailRaw = trimStr(body.email);
  const address = trimStr(body.address);
  const city = trimStr(body.city);
  const state = trimStr(body.state);
  const pincode = trimStr(body.pincode);

  const quantity = Number(body.quantity);
  const unit_price = Number(body.unit_price);
  const total_amount = Number(body.total_amount);

  const promoRaw =
    body.promo_code !== undefined &&
    body.promo_code !== null &&
    body.promo_code !== ""
      ? body.promo_code
      : body.coupon_code !== undefined &&
          body.coupon_code !== null &&
          body.coupon_code !== ""
        ? body.coupon_code
        : null;
  const promo_code = promoRaw ? normalizePromoCode(promoRaw) || null : null;

  if (!customer_name) {
    return { error: "customer_name is required" };
  }
  if (!phone) {
    return { error: "phone is required" };
  }
  if (!/^\d{10}$/.test(String(phone))) {
    return { error: "phone must contain exactly 10 digits" };
  }
  if (!address) {
    return { error: "address is required" };
  }
  if (!city) {
    return { error: "city is required" };
  }
  if (!state) {
    return { error: "state is required" };
  }
  if (!pincode) {
    return { error: "pincode is required" };
  }
  if (!/^\d{6}$/.test(String(pincode))) {
    return { error: "pincode must be a valid 6-digit Indian pincode" };
  }
  if (body.quantity === undefined || body.quantity === null || body.quantity === "") {
    return { error: "quantity is required" };
  }
  if (!Number.isFinite(quantity) || !Number.isInteger(quantity) || quantity <= 0) {
    return { error: "quantity must be an integer greater than 0" };
  }
  if (body.unit_price === undefined || body.unit_price === null || body.unit_price === "") {
    return { error: "unit_price is required" };
  }
  if (!Number.isFinite(unit_price) || unit_price <= 0) {
    return { error: "unit_price must be a positive number" };
  }
  if (body.total_amount === undefined || body.total_amount === null || body.total_amount === "") {
    return { error: "total_amount is required" };
  }
  if (!Number.isFinite(total_amount) || total_amount <= 0) {
    return { error: "total_amount must be a positive number" };
  }
  const offlineSale = offlineSaleFromChoice(body.offline_sold);
  if (!offlineSale) {
    return { error: "Choose Offline Sold: COD Paid-Cash or COD Paid-QR" };
  }

  // Purchased On is required for Offline Sold (cash / QR) orders only.
  let purchased_on = null;
  if (offlineSale.offline_sold) {
    if (!trimStr(body.purchased_on)) {
      return { error: "purchased_on is required" };
    }
    purchased_on = parsePurchasedOn(body.purchased_on);
    if (!purchased_on) {
      return { error: "purchased_on must be a valid date that is not in the future" };
    }
  }

  const suppliedEmail = typeof emailRaw === "string" ? emailRaw.trim() : "";
  if (suppliedEmail && !isValidEmail(suppliedEmail)) {
    return { error: "email must be a valid email address" };
  }
  const email = resolveOrderEmail(suppliedEmail, phone);

  return {
    data: {
      customer_name,
      phone: String(phone),
      email,
      address,
      city,
      state,
      pincode: String(pincode),
      quantity,
      unit_price,
      total_amount,
      promo_code,
      purchased_on,
      ...offlineSale,
    },
  };
}

/** Website COD: same shipping/qty rules as Razorpay create-order. Never trust client prices. */
export function validateWebsiteCodOrder(body) {
  if (!body || typeof body !== "object") {
    return { error: "Invalid JSON body" };
  }

  const customer_name = trimStr(body.customer_name);
  const phone = String(trimStr(body.phone) || "").replace(/\D/g, "");
  const emailRaw = trimStr(body.email);
  const address = trimStr(body.address);
  const city = trimStr(body.city);
  const state = trimStr(body.state);
  const pincode = String(trimStr(body.pincode) || "").replace(/\D/g, "");
  const quantity = Number(body.quantity);

  const promoRaw =
    body.promo_code !== undefined &&
    body.promo_code !== null &&
    body.promo_code !== ""
      ? body.promo_code
      : body.coupon_code !== undefined &&
          body.coupon_code !== null &&
          body.coupon_code !== ""
        ? body.coupon_code
        : null;
  const promo_code = promoRaw ? normalizePromoCode(promoRaw) : null;
  const requested = parseRequestedSku(body);
  if (requested.error) {
    return { error: requested.error };
  }
  const packs = parseSachetPacks(body, requested.sku);
  if (packs.error) {
    return { error: packs.error };
  }

  if (!customer_name) {
    return { error: "customer_name is required" };
  }
  if (!phone) {
    return { error: "phone is required" };
  }
  if (!/^\d{10}$/.test(phone)) {
    return { error: "phone must contain exactly 10 digits" };
  }
  if (!address) {
    return { error: "address is required" };
  }
  if (!city) {
    return { error: "city is required" };
  }
  if (!state) {
    return { error: "state is required" };
  }
  if (!pincode) {
    return { error: "pincode is required" };
  }
  if (!/^\d{6}$/.test(pincode)) {
    return { error: "pincode must contain exactly 6 digits" };
  }
  if (body.quantity === undefined || body.quantity === null || body.quantity === "") {
    return { error: "quantity is required" };
  }
  if (!Number.isFinite(quantity) || !Number.isInteger(quantity) || quantity <= 0) {
    return { error: "quantity must be an integer greater than 0" };
  }

  const consent = parseWhatsappConsent(body);
  if (consent.error) {
    return { error: consent.error };
  }

  const suppliedEmail = typeof emailRaw === "string" ? emailRaw.trim() : "";
  if (suppliedEmail && !isValidEmail(suppliedEmail)) {
    return { error: "email must be a valid email address" };
  }
  const email = resolveOrderEmail(suppliedEmail, phone);

  return {
    data: {
      customer_name,
      phone,
      email,
      address,
      city,
      state,
      pincode,
      quantity,
      promo_code,
      sku: requested.sku,
      sachet_packs: packs.packs,
      whatsapp_updates_consent: consent.whatsapp_updates_consent,
      whatsapp_consent_at: consent.whatsapp_consent_at,
      ...parseOrderAttribution(body),
    },
  };
}

/**
 * Lightweight checkout-lead validation. Unlike placing an order, a lead only
 * requires contact details; address fields may be added later and will update
 * the existing lead for the same phone number.
 */
export function validateCheckoutLead(body) {
  if (!body || typeof body !== "object") return { error: "Invalid JSON body" };

  const optionalText = (value) => typeof value === "string" ? value.trim() : "";
  const checkout_session_id = optionalText(body.checkout_session_id);
  const customer_name = trimStr(body.customer_name);
  const phone = String(trimStr(body.phone) || "").replace(/\D/g, "");
  if (!checkout_session_id || checkout_session_id.length > 100) return { error: "checkout_session_id is required" };
  if (phone && !/^\d{10}$/.test(phone)) return { error: "phone must contain exactly 10 digits" };

  const emailRaw = optionalText(body.email);
  if (emailRaw && !isValidEmail(emailRaw)) return { error: "email must be a valid email address" };

  const pincode = String(trimStr(body.pincode) || "").replace(/\D/g, "");
  const suppliedQuantity = Number(body.quantity);
  return {
    data: {
      checkout_session_id,
      customer_name,
      phone,
      // Leads show only information the visitor has entered; no placeholder email.
      email: emailRaw,
      address: optionalText(body.address),
      house_landmark: optionalText(body.house_landmark),
      village: optionalText(body.village),
      mandal_area: optionalText(body.mandal_area),
      city: optionalText(body.city),
      state: optionalText(body.state),
      pincode: /^\d{6}$/.test(pincode) ? pincode : "",
      quantity: Number.isFinite(suppliedQuantity) && suppliedQuantity > 0 ? Math.floor(suppliedQuantity) : 1,
      promo_code: body.promo_code ? normalizePromoCode(body.promo_code) : null,
      payment_method: optionalText(body.payment_method),
      product_name: optionalText(body.product_name),
      product_id: optionalText(body.product_id),
      original_amount: Number(body.original_amount) || 0,
      discount_amount: Number(body.discount_amount) || 0,
      final_amount: Number(body.final_amount) || 0,
      checkout_url: optionalText(body.checkout_url).slice(0, 500),
      lead_source: optionalText(body.lead_source).slice(0, 50) || "checkout",
    },
  };
}

function parseOrderId(raw) {
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) {
    return null;
  }
  return id;
}

/** Reduce stock for a COD order and write the SALE history row. */
async function recordCodInventorySale({ orderId, orderNumber, quantity, sku = undefined }) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const stockResult = await deductStockForSale(client, {
      orderId,
      orderNumber,
      quantity,
      isTestOrder: false,
      reason: "COD order",
      ...(sku ? { sku } : {}),
    });
    if (stockResult.status === "insufficient_stock") {
      await client.query("ROLLBACK");
      return stockResult;
    }
    await client.query("COMMIT");
    if (stockResult.pendingEmails?.length) {
      dispatchInventoryAlertEmails(stockResult.pendingEmails);
    }
    return stockResult;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    if (isMissingTableError(error)) return { status: "skipped" };
    throw error;
  } finally {
    client.release();
  }
}

function currentAdminId(req) {
  const id = Number(req.user?.admin_id ?? req.user?.id);
  return Number.isInteger(id) && id > 0 ? id : null;
}

function isPendingCodPaymentEligible(order) {
  const paymentStatus = String(order?.payment_status || "").trim().toLowerCase();
  const orderStatus = String(order?.order_status || order?.status || "").trim().toLowerCase();
  return isCodOrder(order) && paymentStatus === "pending" && orderStatus !== "cancelled";
}

let codPaymentAuditTableReady;

async function ensureCodPaymentAuditTable() {
  if (!codPaymentAuditTableReady) {
    codPaymentAuditTableReady = query(`
      CREATE TABLE IF NOT EXISTS cod_payment_audit_log (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        order_id BIGINT UNSIGNED NOT NULL,
        admin_id INT NOT NULL,
        action VARCHAR(80) NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        KEY idx_cod_payment_audit_order (order_id, created_at),
        KEY idx_cod_payment_audit_admin (admin_id, created_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `).catch((error) => {
      codPaymentAuditTableReady = null;
      throw error;
    });
  }
  return codPaymentAuditTableReady;
}

async function setCodPaymentStatus({ id, adminId, status = "Paid" }) {
  const { rows: existing } = await query(
    `SELECT * FROM orders WHERE id = ? LIMIT 1`,
    [id]
  );
  if (existing.length === 0) return { kind: "failed", reason: "Order not found" };

  const order = existing[0];
  if (String(order.order_status || order.status || "").trim().toLowerCase() === "cancelled") {
    return { kind: "failed", reason: "Cancelled orders cannot be marked as paid" };
  }
  if (!isCodOrder(order)) {
    return { kind: "failed", reason: "COD payment collection is not allowed for Razorpay orders" };
  }
  const currentStatus = String(order.payment_status || "").trim();
  if (currentStatus.toLowerCase() === status.toLowerCase()) {
    return { kind: "skipped", reason: `COD payment is already ${status}` };
  }
  if (status === "Paid" && !isPendingCodPaymentEligible(order)) {
    return { kind: "failed", reason: "COD payment can only move from Pending to Paid" };
  }

  // Ensure the audit destination exists before making the payment transition.
  await ensureCodPaymentAuditTable();

  const updated = await query(
    `UPDATE orders
     SET payment_status = ?,
         payment_date = CASE WHEN ? = 'Paid' THEN COALESCE(payment_date, CURRENT_TIMESTAMP) ELSE NULL END,
         updated_at = CURRENT_TIMESTAMP
     WHERE id = ?
       AND LOWER(COALESCE(order_status, '')) <> 'cancelled'`,
    [status, status, id]
  );
  if (!updated.rowCount) {
    return { kind: "skipped", reason: "Order is no longer eligible for a COD payment update" };
  }

  await query(
    `INSERT INTO cod_payment_audit_log (order_id, admin_id, action)
     VALUES (?, ?, ?)`,
    [id, adminId, status === "Paid" ? "cod_payment_marked_paid" : "cod_payment_marked_pending"]
  );

  const { rows } = await query(`SELECT * FROM orders WHERE id = ?`, [id]);
  return { kind: "success", order: rows[0] };
}

/** GET /api/orders — latest 2000 rows (stable sort). Dashboard cards use /api/dashboard/stats. */
export async function listOrders(req, res) {
  const adminId = currentAdminId(req);
  if (!adminId) {
    return res.status(401).json({
      success: false,
      message: "Unauthorized",
    });
  }

  try {
    const rows = await loadOrdersForAdmin(adminId);
    return res.status(200).json({
      success: true,
      orders: rows,
    });
  } catch (error) {
    logPaymentEvent("ADMIN_ORDER_FETCH_FAILED", {
      message: error?.message,
      code: error?.code,
    });
    console.error("Orders API error:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
}

/** POST /api/orders/export — validated export rows for the Orders page. */
export async function exportOrders(req, res) {
  const adminId = currentAdminId(req);
  if (!adminId) return res.status(401).json({ success: false, message: "Unauthorized" });
  try {
    const body = req.body || {};
    if ((body.startDate && !EXPORT_DATE.test(body.startDate)) || (body.endDate && !EXPORT_DATE.test(body.endDate))) {
      return res.status(422).json({ success: false, message: "Export dates must use YYYY-MM-DD." });
    }
    if (body.startDate && body.endDate && body.startDate > body.endDate) {
      return res.status(422).json({ success: false, message: "Export start date cannot be after the end date." });
    }
    const orders = filterOrdersForExport(await loadOrdersForAdmin(adminId, { all: true }), body);
    if (!orders.length) return res.status(422).json({ success: false, message: "No orders match the current export selection and filters." });
    return res.status(200).json({ success: true, orders, count: orders.length });
  } catch (error) {
    console.error("Orders export API error:", error);
    return res.status(500).json({ success: false, message: "Unable to prepare the order export." });
  }
}

/** POST /api/orders/:id/mark-seen */
export async function markOrderSeen(req, res) {
  const adminId = currentAdminId(req);
  if (!adminId) {
    return res.status(401).json({
      success: false,
      message: "Unauthorized",
    });
  }

  try {
    const id = parseOrderId(req.params.id);
    if (id === null) {
      return res.status(400).json({
        success: false,
        message: "Invalid order id",
      });
    }

    const { rows: orderRows } = await query(
      `SELECT id FROM orders WHERE id = ? LIMIT 1`,
      [id]
    );
    if (!orderRows.length) {
      return res.status(404).json({
        success: false,
        message: "Order not found",
      });
    }

    await query(
      `INSERT INTO admin_order_views (
         admin_id, order_id, first_viewed_at, last_viewed_at
       ) VALUES (?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON DUPLICATE KEY UPDATE last_viewed_at = CURRENT_TIMESTAMP`,
      [adminId, id]
    );

    return res.status(200).json({
      success: true,
      message: "Order marked as seen",
    });
  } catch (error) {
    if (
      error?.code === "ER_NO_SUCH_TABLE" &&
      String(error?.message || "").includes("admin_order_views")
    ) {
      return res.status(503).json({
        success: false,
        message: "Order view tracking table missing. Run sql/add_order_views.sql",
      });
    }
    console.error("Mark order seen API error:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
}

/**
 * POST /api/orders/reconcile-razorpay
 * Admin: confirm an existing Neon order from Razorpay if payment is captured.
 */
export async function reconcileRazorpayPayment(req, res) {
  try {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const razorpay_order_id = String(body.razorpay_order_id || "").trim();
    const order_id = Number(body.order_id);
    if (!razorpay_order_id && (!Number.isInteger(order_id) || order_id <= 0)) {
      return res.status(400).json({
        success: false,
        message: "Provide razorpay_order_id or order_id",
      });
    }

    const result = await reconcileRazorpayOrder({
      razorpayOrderId: razorpay_order_id || undefined,
      orderId: Number.isInteger(order_id) && order_id > 0 ? order_id : undefined,
    });

    if (result.status === "not_found") {
      return res.status(404).json({
        success: false,
        message: "Order not found in Neon for this Razorpay order",
        status: result.status,
      });
    }
    if (result.status === "not_captured") {
      return res.status(409).json({
        success: false,
        message: result.message || "Razorpay payment is not captured",
        status: result.status,
      });
    }
    if (result.status === "amount_mismatch") {
      return res.status(409).json({
        success: false,
        message: "Razorpay amount does not match the Neon order",
        status: result.status,
      });
    }
    if (result.status === "ineligible") {
      return res.status(400).json({
        success: false,
        message: result.message || "Order is not eligible for reconciliation",
        status: result.status,
      });
    }

    return res.status(200).json({
      success: true,
      status: result.status,
      order_id: result.order?.id,
      order_number: result.order?.order_number,
      payment_status: result.order?.payment_status || "Paid",
      razorpay_order_id: result.order?.razorpay_order_id,
      razorpay_payment_id: result.order?.razorpay_payment_id,
    });
  } catch (error) {
    logPaymentEvent("WEBHOOK_PROCESSING_FAILED", {
      reason: "reconcile",
      message: error?.message,
    });
    return res.status(500).json({
      success: false,
      message: "Reconciliation failed",
    });
  }
}

/**
 * POST /api/orders/reconcile-pending-razorpay
 * Admin: check recent Pending orders against Razorpay and confirm captured ones.
 */
export async function reconcilePendingRazorpayPayments(req, res) {
  try {
    const minutes = Math.min(Math.max(Number(req.body?.older_than_minutes) || 5, 1), 1440);
    const { rows } = await query(
      `SELECT id, order_number, razorpay_order_id, payment_status
       FROM orders
       WHERE payment_status IN ('Pending', 'Failed')
         AND razorpay_order_id IS NOT NULL
         AND created_at <= DATE_SUB(NOW(), INTERVAL ? MINUTE)
       ORDER BY created_at ASC
       LIMIT 50`,
      [minutes]
    );

    const results = [];
    for (const row of rows) {
      const result = await reconcileRazorpayOrder({
        razorpayOrderId: row.razorpay_order_id,
        orderId: row.id,
      });
      results.push({
        order_id: row.id,
        order_number: row.order_number,
        razorpay_order_id: row.razorpay_order_id,
        status: result.status,
      });
    }

    return res.status(200).json({
      success: true,
      scanned: rows.length,
      results,
    });
  } catch (error) {
    logPaymentEvent("WEBHOOK_PROCESSING_FAILED", {
      reason: "reconcile_pending",
      message: error?.message,
    });
    return res.status(500).json({
      success: false,
      message: "Pending reconciliation failed",
    });
  }
}

/** POST /api/orders */
export async function createOrder(req, res) {
  try {
    const body = req.body;
    if (body == null || typeof body !== "object") {
      return res.status(400).json({
        success: false,
        message: "Invalid JSON body",
      });
    }

    const validation = validateCreateOrder(body);
    if (validation.error) {
      return res.status(400).json({
        success: false,
        message: validation.error,
      });
    }

    const orderData = validation.data;

    try {
      await ensureWhatsappConsentColumns();
    } catch (colErr) {
      console.error("WhatsApp consent columns ensure failed:", colErr?.message);
      return res.status(500).json({
        success: false,
        message:
          "Orders table is missing WhatsApp consent columns. Run sql/add_whatsapp_consent.sql",
      });
    }

    const { rows: duplicates } = await query(
      `SELECT id
       FROM orders
       WHERE phone = ?
         AND total_amount = ?
         AND created_at >= DATE_SUB(NOW(), INTERVAL 2 MINUTE)
       LIMIT 1`,
      [orderData.phone, orderData.total_amount]
    );

    if (duplicates.length > 0) {
      return res.status(409).json({
        success: false,
        message:
          "Duplicate order detected. Please wait before placing another order.",
      });
    }

    const inserted = await query(
      `INSERT INTO orders (
        customer_name,
        phone,
        email,
        address,
        city,
        state,
        pincode,
        quantity,
        unit_price,
        total_amount,
        payment_method,
        payment_status,
        order_status,
        whatsapp_updates_consent,
        whatsapp_consent_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending', 'New', ?, ?
      )`,
      [
        orderData.customer_name,
        orderData.phone,
        orderData.email,
        orderData.address,
        orderData.city,
        orderData.state,
        orderData.pincode,
        orderData.quantity,
        orderData.unit_price,
        orderData.total_amount,
        orderData.payment_method,
        orderData.whatsapp_updates_consent ? 1 : 0,
        orderData.whatsapp_consent_at,
      ]
    );

    const id = inserted.insertId;
    const orderNumber = `TAQ-${String(id).padStart(6, "0")}`;

    await query(
      `UPDATE orders
       SET order_number = ?
       WHERE id = ?`,
      [orderNumber, id]
    );

    const { rows } = await query(`SELECT * FROM orders WHERE id = ?`, [id]);

    return res.status(201).json({
      success: true,
      message: "Order created successfully",
      order: withDisplayStatuses(rows[0]),
    });
  } catch (error) {
    console.error("Orders API error:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
}

/**
 * Offline Paid stays only on TAQ-001333.
 * Every other order that was labeled COD Paid / Offline Paid goes back to Paid / cod.
 * Safe to run again.
 */
export async function keepOfflinePaidOnlyOnOrder1333() {
  try {
    const found = await query(
      `SELECT COLUMN_NAME AS column_name
       FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME = 'orders'`
    );
    const columns = new Set(
      found.rows.map((row) => String(row.column_name || row.COLUMN_NAME || "").toLowerCase())
    );
    if (!columns.has("payment_status") || !columns.has("payment_method") || !columns.has("order_number")) {
      return { updated: 0 };
    }

    const keep = `(id = 1333 OR order_number = 'TAQ-001333')`;
    const labeled = [
      `LOWER(TRIM(COALESCE(payment_method, ''))) = 'offline paid'`,
      `LOWER(TRIM(COALESCE(payment_status, ''))) IN ('offline paid', 'cod paid')`,
    ];
    if (columns.has("order_channel")) {
      labeled.push(`LOWER(TRIM(COALESCE(order_channel, ''))) = 'admin'`);
    }

    const sets = [
      `payment_method = CASE
         WHEN LOWER(TRIM(COALESCE(payment_method, ''))) = 'offline paid' THEN 'cod'
         ELSE payment_method
       END`,
      `payment_status = CASE
         WHEN LOWER(TRIM(COALESCE(payment_status, ''))) IN ('offline paid', 'cod paid') THEN 'Paid'
         ELSE payment_status
       END`,
    ];
    if (columns.has("order_channel")) {
      sets.push(`order_channel = CASE
         WHEN LOWER(TRIM(COALESCE(order_channel, ''))) = 'admin' THEN NULL
         ELSE order_channel
       END`);
    }

    const cleared = await query(
      `UPDATE orders
       SET ${sets.join(", ")}
       WHERE NOT ${keep}
         AND (${labeled.join(" OR ")})`
    );

    const keepSets = [
      `payment_method = 'Offline Paid'`,
      `payment_status = 'COD Paid'`,
    ];
    if (columns.has("order_channel")) keepSets.push(`order_channel = 'admin'`);
    await query(
      `UPDATE orders
       SET ${keepSets.join(", ")}
       WHERE ${keep}`
    );

    const updated = Number(cleared.rowCount || 0);
    if (updated) {
      console.log("Offline Paid kept only on TAQ-001333:", { cleared: updated });
    }
    return { updated };
  } catch (error) {
    console.error("Offline Paid cleanup skipped:", error?.message || error);
    return { updated: 0 };
  }
}

/** POST /api/orders/manual-cod — admin-only COD order. Does not touch public POST /api/orders. */
/** PATCH /api/orders/:id/purchased-on — set or correct Purchased On for an Offline Sold order. */
export async function updateOrderPurchasedOn(req, res) {
  if (!currentAdminId(req)) {
    return res.status(401).json({ success: false, message: "Unauthorized" });
  }
  const id = parseOrderId(req.params.id);
  if (!id) return res.status(400).json({ success: false, message: "Invalid order id" });

  const purchasedOn = parsePurchasedOn(req.body?.purchased_on);
  if (!purchasedOn) {
    return res.status(400).json({
      success: false,
      message: "Purchased On must be a valid date that is not in the future",
    });
  }

  try {
    await ensureOfflineSoldColumns();
    const { rows: found } = await query(`SELECT id, offline_sold FROM orders WHERE id = ?`, [id]);
    if (!found[0]) return res.status(404).json({ success: false, message: "Order not found" });
    if (!offlineSaleFromChoice(found[0].offline_sold)?.offline_sold) {
      return res.status(400).json({
        success: false,
        message: "Purchased On can only be set on Offline Sold (cash / QR) orders",
      });
    }
    await query(`UPDATE orders SET purchased_on = ? WHERE id = ?`, [purchasedOn, id]);
    const { rows } = await query(`SELECT * FROM orders WHERE id = ?`, [id]);
    const { invoice_access_token_hash: _hash, invoice_attempt_token: _attempt, ...order } = rows[0] || {};
    return res.status(200).json({ success: true, order });
  } catch (error) {
    console.error("Purchased On update failed:", { id, message: error?.message });
    return res.status(500).json({ success: false, message: "Unable to update Purchased On." });
  }
}

/**
 * PATCH /api/orders/:id/promo-code — staff correct the promo code shown on an
 * order (e.g. a coupon given on the phone). Changes only the code on record:
 * the order amounts, invoice and payments stay as they are. An empty value
 * removes the code. The Activity Log records the old and new code.
 */
export async function updateOrderPromoCode(req, res) {
  if (!currentAdminId(req)) {
    return res.status(401).json({ success: false, message: "Unauthorized" });
  }
  const id = parseOrderId(req.params.id);
  if (!id) return res.status(400).json({ success: false, message: "Invalid order id" });

  const raw = String(req.body?.promo_code ?? "").trim();
  const promoCode = raw ? normalizePromoCode(raw) : null;
  if (raw && (!promoCode || !/^[A-Z0-9_-]{2,40}$/.test(promoCode))) {
    return res.status(400).json({
      success: false,
      message: "Promo code can use only letters, numbers, - and _ (2 to 40 characters).",
    });
  }

  try {
    const { rows: found } = await query(`SELECT id FROM orders WHERE id = ?`, [id]);
    if (!found[0]) return res.status(404).json({ success: false, message: "Order not found" });
    await query(`UPDATE orders SET promo_code = ? WHERE id = ?`, [promoCode, id]);
    const { rows } = await query(`SELECT * FROM orders WHERE id = ?`, [id]);
    const { invoice_access_token_hash: _hash, invoice_attempt_token: _attempt, ...order } = rows[0] || {};
    return res.status(200).json({ success: true, order });
  } catch (error) {
    console.error("Promo code update failed:", { id, message: error?.message });
    return res.status(500).json({ success: false, message: "Unable to update the promo code." });
  }
}

/* ---- Sachet add-on (sales team) ---- */

/** Validate the add-on fields of an Add Order request before the order is created. */
async function precheckAddon(body) {
  if (!wantsAddon(body)) return { input: null };
  try {
    const input = normalizeAddonInput(body);
    const available = await getAvailableSachetsForAddon();
    if (available !== null && available < input.qty) {
      return { error: `Not enough sachet stock for the add-on (only ${available} sachet${available === 1 ? "" : "s"} left)`, status: 409 };
    }
    return { input };
  } catch (error) {
    if (error instanceof AddonError) return { error: error.message, status: error.status };
    throw error;
  }
}

/** Attach the add-on to a just-created order. The order itself is never undone. */
async function applyAddonAfterCreate(orderId, input, adminId) {
  if (!input) return {};
  try {
    const result = await setSachetAddon({ orderId, input, adminId, allowAfterShipment: true });
    return { sachet_addon: result };
  } catch (error) {
    console.error("Sachet add-on on new order failed:", error?.message);
    return { sachet_addon_error: `Order created, but the sachet add-on was not saved: ${error?.message || "error"}. Add it from Order Details.` };
  }
}

/** PATCH /api/orders/:id/sachet-addon — add, change or remove the sachet add-on. */
export async function updateSachetAddon(req, res) {
  const adminId = currentAdminId(req);
  if (!adminId) return res.status(401).json({ success: false, message: "Unauthorized" });
  try {
    const input = normalizeAddonInput(req.body || {});
    const result = await setSachetAddon({ orderId: req.params.id, input, adminId });
    return res.status(200).json({ success: true, sachet_addon: result });
  } catch (error) {
    if (error instanceof AddonError) return res.status(error.status).json({ success: false, message: error.message });
    console.error("Sachet add-on update error:", error);
    return res.status(500).json({ success: false, message: "Could not save the sachet add-on" });
  }
}

export async function createManualCodOrder(req, res) {
  const adminId = currentAdminId(req);
  if (!adminId) {
    return res.status(401).json({
      success: false,
      message: "Unauthorized",
    });
  }

  try {
    const validation = validateManualCodOrder(req.body);
    if (validation.error) {
      return res.status(400).json({
        success: false,
        message: validation.error,
      });
    }
    const addonCheck = await precheckAddon(req.body);
    if (addonCheck.error) {
      return res.status(addonCheck.status).json({ success: false, message: addonCheck.error });
    }

    const orderData = validation.data;
    await ensureOfflineSoldColumns();

    const stockCheck = await assertStockAvailable(orderData.quantity);
    if (!stockCheck.ok) {
      return res.status(409).json({
        success: false,
        message: stockCheck.message,
        available: stockCheck.available,
      });
    }

    let pricing = null;
    if (orderData.promo_code) {
      // Coupon applied: price comes from the promo record, same as website COD.
      pricing = await resolveOrderPricing(orderData);
      if (pricing.error) {
        return res.status(400).json({
          success: false,
          message: pricing.error,
        });
      }
    }

    let inserted;
    try {
      if (pricing) {
        const financial = buildFinancialSnapshot(pricing);
        inserted = await query(
          `INSERT INTO orders (
            customer_name,
            phone,
            email,
            address,
            city,
            state,
            pincode,
            quantity,
            unit_price,
            total_amount,
            payment_method,
            payment_status,
            order_status,
            payment_mode,
            promo_code,
            original_amount,
            discount_amount,
            subtotal,
            taxable_amount,
            gst_amount,
            gst_rate,
            shipping_amount,
            final_total,
            invoice_status,
            whatsapp_updates_consent,
            whatsapp_consent_at,
            offline_sold,
            order_channel
          ) VALUES (
            ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
            ?, ?, 'Confirmed', 'cod',
            ?, ?, ?, ?, ?, ?, ?, ?, ?,
            'not_created', 0, NULL, ?, 'admin'
          )`,
          [
            orderData.customer_name,
            orderData.phone,
            orderData.email,
            orderData.address,
            orderData.city,
            orderData.state,
            orderData.pincode,
            orderData.quantity,
            pricing.unit_price,
            financial.finalTotal,
            orderData.payment_method,
            orderData.payment_status,
            pricing.promo_code,
            pricing.original_amount,
            pricing.discount_amount,
            financial.subtotal,
            financial.taxableAmount,
            financial.gstAmount,
            financial.gstRate,
            financial.shippingAmount,
            financial.finalTotal,
            orderData.offline_sold,
          ]
        );
      } else {
        inserted = await query(
          `INSERT INTO orders (
            customer_name,
            phone,
            email,
            address,
            city,
            state,
            pincode,
            quantity,
            unit_price,
            total_amount,
            payment_method,
            payment_status,
            order_status,
            payment_mode,
            whatsapp_updates_consent,
            whatsapp_consent_at,
            offline_sold,
            order_channel
          ) VALUES (
            ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Confirmed', 'cod', 0, NULL, ?, 'admin'
          )`,
          [
            orderData.customer_name,
            orderData.phone,
            orderData.email,
            orderData.address,
            orderData.city,
            orderData.state,
            orderData.pincode,
            orderData.quantity,
            orderData.unit_price,
            orderData.total_amount,
            orderData.payment_method,
            orderData.payment_status,
            orderData.offline_sold,
          ]
        );
      }
    } catch (error) {
      if (isMissingColumnError(error, "payment_mode")) {
        return res.status(503).json({
          success: false,
          message: "Orders table is missing payment_mode. Run node scripts/migrate-payment-mode.js",
        });
      }
      throw error;
    }

    const id = inserted.insertId;
    const orderNumber = `TAQ-${String(id).padStart(6, "0")}`;

    await query(
      `UPDATE orders
       SET order_number = ?
       WHERE id = ?`,
      [orderNumber, id]
    );
    if (orderData.purchased_on) {
      await query(`UPDATE orders SET purchased_on = ? WHERE id = ?`, [orderData.purchased_on, id]);
    }
    if (orderData.payment_status === "Paid") {
      try {
        await query(
          `UPDATE orders SET payment_date = COALESCE(payment_date, CURRENT_TIMESTAMP) WHERE id = ?`,
          [id]
        );
      } catch (error) {
        if (!isMissingColumnError(error, "payment_date")) throw error;
      }
    }

    const { rows } = await query(`SELECT * FROM orders WHERE id = ?`, [id]);

    const stockResult = await recordCodInventorySale({
      orderId: id,
      orderNumber,
      quantity: rows[0]?.quantity,
    });
    if (stockResult.status === "insufficient_stock") {
      await query(`DELETE FROM orders WHERE id = ?`, [id]);
      return res.status(409).json({
        success: false,
        message: "Not enough stock to place this COD order.",
        available: stockResult.available,
      });
    }

    // Sachet add-on chosen by the sales team (before the invoice is prepared).
    const addon = await applyAddonAfterCreate(id, addonCheck.input, adminId);

    triggerOrderFulfillmentAsync(id);
    triggerCalibrationVideoWhatsAppAsync({
      orderDbId: id,
      customerName: orderData.customer_name,
      customerPhone: orderData.phone,
      orderId: orderNumber,
    });

    return res.status(201).json({
      success: true,
      message: "COD order created successfully",
      order: withDisplayStatuses(rows[0]),
      ...addon,
    });
  } catch (error) {
    console.error("Manual COD order API error:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
}

/**
 * POST /api/orders/website-cod — storefront COD without the ₹199 partial payment.
 * The order is created as Confirmed with payment Pending until delivery.
 */
export async function createWebsiteCodOrder(req, res) {
  try {
    const body = req.body;
    if (body == null || typeof body !== "object") {
      return res.status(400).json({
        success: false,
        message: "Invalid JSON body",
      });
    }

    if (requiresAffiliateCodAdvance(body.promo_code || body.coupon_code)) {
      return res.status(409).json({ success: false, code: "COD_PARTIAL_PAYMENT_REQUIRED", message: "This affiliate offer requires the COD partial payment before the order is placed." });
    }

    const validation = validateWebsiteCodOrder(body);
    if (validation.error) {
      return res.status(400).json({
        success: false,
        message: validation.error,
      });
    }

    const orderData = validation.data;
    const pricing = await resolveOrderPricing(orderData);
    if (pricing.error) {
      return res.status(400).json({
        success: false,
        message: pricing.error,
      });
    }

    const product = getProduct(orderData.sku);
    const stockCheck = await assertStockAvailable(orderData.quantity, orderData.sku);
    if (!stockCheck.ok) {
      return res.status(409).json({
        success: false,
        message: stockCheck.message,
        available: stockCheck.available,
      });
    }
    const packsCheck = await assertSachetPacksAvailable(orderData.sachet_packs);
    if (!packsCheck.ok) {
      return res.status(409).json({ success: false, message: packsCheck.message, available: packsCheck.available });
    }

    try {
      await ensureWhatsappConsentColumns();
    } catch (colErr) {
      console.error("WhatsApp consent columns ensure failed:", colErr?.code, colErr?.message);
      // Only a MySQL error (ER_*) means the schema itself is the problem; anything
      // else (ECONNREFUSED, missing DB settings, ...) is the database connection.
      const isSchemaError = String(colErr?.code || "").startsWith("ER_");
      return res.status(isSchemaError ? 500 : 503).json({
        success: false,
        message: isSchemaError
          ? "Orders table is missing WhatsApp consent columns. Run sql/add_whatsapp_consent.sql"
          : "Could not connect to the database. Please try again shortly.",
      });
    }

    const financial = buildFinancialSnapshot(pricing, { gstRate: product.gstRate });

    let duplicates = [];
    try {
      const dupResult = await query(
        `SELECT id
         FROM orders
         WHERE phone = ?
           AND total_amount = ?
           AND payment_mode = 'cod'
           AND created_at >= DATE_SUB(NOW(), INTERVAL 2 MINUTE)
         LIMIT 1`,
        [orderData.phone, financial.finalTotal]
      );
      duplicates = dupResult.rows;
    } catch (error) {
      if (isMissingColumnError(error, "payment_mode")) {
        return res.status(503).json({
          success: false,
          message:
            "Orders table is missing payment_mode. Run node scripts/migrate-payment-mode.js",
        });
      }
      throw error;
    }
    if (duplicates.length > 0) {
      return res.status(409).json({
        success: false,
        message:
          "Duplicate order detected. Please wait before placing another order.",
      });
    }

    const codCoreValues = [
      orderData.customer_name,
      orderData.phone,
      orderData.email,
      orderData.address,
      orderData.city,
      orderData.state,
      orderData.pincode,
      orderData.quantity,
      pricing.unit_price,
      financial.finalTotal,
      pricing.promo_code,
      pricing.original_amount,
      pricing.discount_amount,
      financial.subtotal,
      financial.taxableAmount,
      financial.gstAmount,
      financial.gstRate,
      financial.shippingAmount,
      financial.finalTotal,
      orderData.whatsapp_updates_consent ? 1 : 0,
      orderData.whatsapp_consent_at,
    ];
    const insertCodWithoutAttribution = () =>
      query(
        `INSERT INTO orders (
          customer_name,
          phone,
          email,
          address,
          city,
          state,
          pincode,
          quantity,
          unit_price,
          total_amount,
          payment_method,
          payment_status,
          order_status,
          payment_mode,
          promo_code,
          original_amount,
          discount_amount,
          subtotal,
          taxable_amount,
          gst_amount,
          gst_rate,
          shipping_amount,
          final_total,
          invoice_status,
          whatsapp_updates_consent,
          whatsapp_consent_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
          'cod', 'Pending', 'Confirmed', 'cod',
          ?, ?, ?, ?, ?, ?, ?, ?, ?,
          'not_created', ?, ?
        )`,
        codCoreValues
      );

    let inserted;
    try {
      inserted = await query(
        `INSERT INTO orders (
          customer_name,
          phone,
          email,
          address,
          city,
          state,
          pincode,
          quantity,
          unit_price,
          total_amount,
          payment_method,
          payment_status,
          order_status,
          payment_mode,
          promo_code,
          original_amount,
          discount_amount,
          subtotal,
          taxable_amount,
          gst_amount,
          gst_rate,
          shipping_amount,
          final_total,
          invoice_status,
          whatsapp_updates_consent,
          whatsapp_consent_at,
          utm_source,
          utm_medium,
          utm_campaign,
          utm_term,
          utm_content,
          gclid,
          fbclid,
          fbp,
          fbc,
          landing_url,
          first_seen_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
          'cod', 'Pending', 'Confirmed', 'cod',
          ?, ?, ?, ?, ?, ?, ?, ?, ?,
          'not_created', ?, ?,
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        )`,
        [...codCoreValues, ...attributionValues(orderData)]
      );
    } catch (error) {
      if (isMissingAttributionColumnError(error)) {
        try {
          inserted = await insertCodWithoutAttribution();
        } catch (retryError) {
          error = retryError;
        }
      }
      if (!inserted) {
        const msg = String(error?.message || "");
        if (/Unknown column ['`]?payment_mode['`]?/i.test(msg) || (isMissingColumnError(error, "payment_mode") && /payment_mode/i.test(msg))) {
          return res.status(503).json({
            success: false,
            message:
              "Orders table is missing payment_mode. Run node scripts/migrate-payment-mode.js",
          });
        }
        if (error?.code === "ER_BAD_FIELD_ERROR" || /Unknown column/i.test(msg)) {
          inserted = await query(
            `INSERT INTO orders (
              customer_name,
              phone,
              email,
              address,
              city,
              state,
              pincode,
              quantity,
              unit_price,
              total_amount,
              payment_method,
              payment_status,
              order_status,
              payment_mode,
              whatsapp_updates_consent,
              whatsapp_consent_at
            ) VALUES (
              ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'cod', 'Pending', 'Confirmed', 'cod', ?, ?
            )`,
            [
              orderData.customer_name,
              orderData.phone,
              orderData.email,
              orderData.address,
              orderData.city,
              orderData.state,
              orderData.pincode,
              orderData.quantity,
              pricing.unit_price,
              financial.finalTotal,
              orderData.whatsapp_updates_consent ? 1 : 0,
              orderData.whatsapp_consent_at,
            ]
          );
        } else {
          throw error;
        }
      }
    }

    const id = inserted.insertId;
    if (orderData.sku !== PH_METER_SKU) {
      const saved = await saveOrderSku(id, orderData.sku);
      if (!saved.ok) {
        return res.status(503).json({ success: false, message: saved.message });
      }
    }
    // pH meter: TAQ-<id> as before. Sachets: TAS-000001… from their own counter.
    const orderNumber = await nextOrderNumber({ orderId: id, sku: orderData.sku });
    // Mixed cart: sachet packs saved on this order with their own TAS number.
    const sachetPacks = await saveWebsiteSachetPacks(id, orderData.sachet_packs, { paymentMethod: "cod" });
    const invoiceAccess = createInvoiceAccessToken();
    let invoiceAccessToken = null;

    try {
      await query(
        `UPDATE orders
         SET order_number = ?, invoice_access_token_hash = ?
         WHERE id = ?`,
        [orderNumber, invoiceAccess.hash, id]
      );
      invoiceAccessToken = invoiceAccess.token;
    } catch (error) {
      if (isMissingColumnError(error, "invoice_access_token_hash")) {
        await query(
          `UPDATE orders
           SET order_number = ?
           WHERE id = ?`,
          [orderNumber, id]
        );
      } else {
        throw error;
      }
    }

    const { rows } = await query(`SELECT * FROM orders WHERE id = ?`, [id]);

    const stockResult = await recordCodInventorySale({
      orderId: id,
      orderNumber,
      quantity: rows[0]?.quantity ?? orderData.quantity,
      sku: orderData.sku,
    });
    if (stockResult.status === "insufficient_stock") {
      await query(`DELETE FROM orders WHERE id = ?`, [id]);
      return res.status(409).json({
        success: false,
        message: "Not enough stock to place this COD order.",
        available: stockResult.available,
      });
    }
    if (sachetPacks) {
      const sachetStock = await deductWebsiteSachets(id, { orderNumber });
      if (sachetStock.status === "insufficient_stock") {
        // Give the pH meter stock back, then drop the order (nothing was shipped).
        const undo = await pool.connect();
        try {
          await undo.query("BEGIN");
          await undoInventoryForDeletedOrder(undo, { orderId: id, quantity: orderData.quantity });
          await undo.query("DELETE FROM orders WHERE id = ?", [id]);
          await undo.query("COMMIT");
        } catch (undoError) {
          await undo.query("ROLLBACK").catch(() => {});
          console.error("Mixed cart rollback failed:", id, undoError?.message);
        } finally {
          undo.release();
        }
        return res.status(409).json({ success: false, message: "Not enough pH Buffer Sachet stock to place this order." });
      }
    }

    triggerOrderFulfillmentAsync(id);
    triggerOrderPlacedWhatsAppAsync({
      orderDbId: id,
      customerName: orderData.customer_name,
      customerPhone: orderData.phone,
      orderId: orderNumber,
      orderAmount: financial.finalTotal,
      ...(orderData.sku !== PH_METER_SKU ? { productName: product.name } : {}),
    });
    if (product.sendCalibrationVideo) {
      triggerCalibrationVideoWhatsAppAsync({
        orderDbId: id,
        customerName: orderData.customer_name,
        customerPhone: orderData.phone,
        orderId: orderNumber,
        whatsappConsent: orderData.whatsapp_updates_consent,
      });
    }
    scheduleMetaPurchase({ id });

    return res.status(201).json({
      success: true,
      message: "COD order placed successfully",
      db_order_id: id,
      order_number: orderNumber,
      sku: orderData.sku,
      product_name: product.name,
      sachet_packs: sachetPacks?.packs || 0,
      sachet_order_number: sachetPacks?.tasNumber || null,
      payment_mode: "cod",
      payment_status: "Pending",
      total_amount: financial.finalTotal,
      invoice_access_token: invoiceAccessToken,
      order: withDisplayStatuses(rows[0]),
    });
  } catch (error) {
    if (isMissingColumnError(error, "payment_mode")) {
      return res.status(503).json({
        success: false,
        message:
          "Orders table is missing payment_mode. Run node scripts/migrate-payment-mode.js",
      });
    }
    console.error("Website COD order API error:", error);
    return res.status(500).json({
      success: false,
      message: "We could not place your COD order. Please try again.",
    });
  }
}

/** PATCH /api/orders/:id/cod-payment — Pending → Paid for COD only. */
export async function collectCodPayment(req, res) {
  const adminId = currentAdminId(req);
  if (!adminId) {
    return res.status(401).json({
      success: false,
      message: "Unauthorized",
    });
  }

  try {
    const id = parseOrderId(req.params.id);
    if (id === null) {
      return res.status(400).json({
        success: false,
        message: "Invalid order id",
      });
    }

    const status = trimStr(req.body?.status || "Paid");
    if (!["Paid", "Pending"].includes(status)) {
      return res.status(400).json({ success: false, message: "Status must be Paid or Pending" });
    }
    const result = await setCodPaymentStatus({ id, adminId, status });
    if (result.kind !== "success") {
      return res.status(409).json({
        success: false,
        message: result.reason,
      });
    }
    return res.status(200).json({
      success: true,
      message: `COD payment marked as ${status}`,
      order: withDisplayStatuses(result.order),
    });
  } catch (error) {
    if (isMissingColumnError(error, "payment_mode")) {
      return res.status(503).json({
        success: false,
        message: "Orders table is missing payment_mode. Run node scripts/migrate-payment-mode.js",
      });
    }
    console.error("COD payment API error:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
}

/** PATCH /api/orders/cod-payment/bulk — mark explicit pending COD order IDs as paid. */
export async function collectBulkCodPayments(req, res) {
  const adminId = currentAdminId(req);
  if (!adminId) return res.status(401).json({ success: false, message: "Unauthorized" });

  const rawIds = Array.isArray(req.body?.order_ids) ? req.body.order_ids : [];
  const ids = [...new Set(rawIds.map(parseOrderId).filter((id) => id !== null))];
  if (!ids.length) {
    return res.status(400).json({ success: false, message: "Select at least one valid order" });
  }
  if (ids.length > 100) {
    return res.status(400).json({ success: false, message: "A maximum of 100 orders can be updated at once" });
  }

  const succeeded = [];
  const failed = [];
  const skipped = [];
  try {
    for (const id of ids) {
      const result = await setCodPaymentStatus({ id, adminId });
      if (result.kind === "success") {
        succeeded.push({ id, order: withDisplayStatuses(result.order) });
      } else if (result.kind === "skipped") {
        skipped.push({ id, reason: result.reason });
      } else {
        failed.push({ id, reason: result.reason });
      }
    }
    return res.status(200).json({
      success: true,
      succeeded,
      failed,
      skipped,
      message: `${succeeded.length} COD payment${succeeded.length === 1 ? "" : "s"} marked as Paid`,
    });
  } catch (error) {
    if (isMissingColumnError(error, "payment_mode")) {
      return res.status(503).json({ success: false, message: "Orders table is missing payment_mode. Run node scripts/migrate-payment-mode.js" });
    }
    console.error("Bulk COD payment API error:", error);
    return res.status(500).json({ success: false, message: "COD payments could not be updated" });
  }
}

/** GET /api/orders/:id */
export async function getOrderById(req, res) {
  try {
    const id = parseOrderId(req.params.id);
    if (id === null) {
      return res.status(400).json({
        success: false,
        message: "Invalid order id",
      });
    }

    const { rows } = await query(
      `SELECT *
       FROM orders
       WHERE id = ?`,
      [id]
    );

    if (rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Order not found",
      });
    }

    const [withShipment] = await attachLatestShipments(rows);
    const [withCancellationFlag] = await attachCancellationFlags([withShipment]);
    const {
      invoice_access_token_hash: _invoiceAccessTokenHash,
      invoice_attempt_token: _invoiceAttemptToken,
      ...safeOrder
    } = withCancellationFlag;
    Object.assign(safeOrder, withDisplayStatuses(safeOrder));

    return res.status(200).json({
      success: true,
      order: safeOrder,
    });
  } catch (error) {
    console.error("Order by id API error:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
}

// Manual shipment statuses an admin can set from the Orders list.
// `label` is stored as the carrier-style status so the display mapping
// (deriveShipmentStatusDisplay) renders it the same way as a courier scan.
export const MANUAL_SHIPMENT_STATUSES = Object.freeze({
  unfulfilled: { fulfillment: "unfulfilled", label: "Unfulfilled" },
  picked_up: { fulfillment: "picked_up", label: "Picked Up" },
  in_transit: { fulfillment: "in_transit", label: "In Transit" },
  out_for_delivery: { fulfillment: "out_for_delivery", label: "Out for Delivery" },
  delivered: { fulfillment: "delivered", label: "Delivered" },
  cancelled: { fulfillment: "cancelled", label: "Cancelled" },
  rto_in_transit: { fulfillment: "rto", label: "RTO In-Transit" },
  rto_delivered: { fulfillment: "returned", label: "RTO Delivered" },
});

/** Errors where the shipment row update can fall back instead of failing the save. */
function isRecoverableShipmentUpdateError(error) {
  const code = String(error?.code || "");
  const message = String(error?.sqlMessage || error?.message || "");
  return (
    code === "ER_BAD_FIELD_ERROR" ||
    code === "ER_CANT_AGGREGATE_2COLLATIONS" ||
    code === "ER_CANT_AGGREGATE_3COLLATIONS" ||
    code === "ER_CANT_AGGREGATE_NCOLLATIONS" ||
    /illegal mix of collations/i.test(message)
  );
}

/** PATCH /api/orders/:id/shipment-status — admin manual shipment status override. */
export async function updateShipmentStatus(req, res) {
  try {
    const id = parseOrderId(req.params.id);
    if (id === null) {
      return res.status(400).json({ success: false, message: "Invalid order id" });
    }
    const key = trimStr(req.body?.status).toLowerCase();
    const target = MANUAL_SHIPMENT_STATUSES[key];
    if (!target) {
      return res.status(400).json({
        success: false,
        message: `Invalid status. Allowed values: ${Object.keys(MANUAL_SHIPMENT_STATUSES).join(", ")}`,
      });
    }

    const found = await query(`SELECT id, fulfillment_status FROM orders WHERE id = ?`, [id]);
    if (found.rows.length === 0) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }
    const prior = found.rows[0];
    const isDelivered = target.fulfillment === "delivered" ? 1 : 0;
    // Decided in JS and sent as 1/0: comparing a string parameter with a string
    // literal inside SQL triggers "Illegal mix of collations" on Hostinger MySQL.
    const isPickedUp = target.fulfillment === "picked_up" ? 1 : 0;

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      await client.query(
        `UPDATE orders
         SET fulfillment_status = ?, tracking_status = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
        [target.fulfillment, target.label, id]
      );

      let shipment = null;
      try {
        const { rows } = await client.query(
          `SELECT id, fulfillment_status, shipment_status, provider, courier_name FROM shipments
           WHERE order_id = ? AND sequence_no = 1`,
          [id]
        );
        shipment = rows[0] || null;
      } catch (error) {
        if (error?.code !== "ER_NO_SUCH_TABLE") throw error;
      }

      if (shipment) {
        if (!hasCourierAssignment(shipment)) {
          await client.query("ROLLBACK");
          return res.status(409).json({
            success: false,
            message: "Assign a courier to this shipment before marking it as shipped, delivered, or returned.",
          });
        }
        // shipment_status_at = NOW() so older courier events can't overwrite this manual update.
        try {
          await client.query(
            `UPDATE shipments SET
               fulfillment_status = ?,
               shipment_status = ?,
               shipment_status_code = NULL,
               shipment_status_at = NOW(),
               pickup_status = IF(? = 1, 'Picked Up', pickup_status),
               delivered_at = IF(? = 1, COALESCE(delivered_at, NOW()), delivered_at),
               last_error = NULL
             WHERE id = ?`,
            [target.fulfillment, target.label, isPickedUp, isDelivered, shipment.id]
          );
        } catch (error) {
          // Older shipment rows/tables may miss optional columns, and Hostinger MySQL can
          // still raise collation errors. Fall back to the core fields so the manual
          // status always saves instead of failing the whole request.
          if (!isRecoverableShipmentUpdateError(error)) throw error;
          console.warn("Manual shipment status: falling back to core columns:", error.sqlMessage || error.message);
          try {
            await client.query(
              `UPDATE shipments SET fulfillment_status = ?, shipment_status = ? WHERE id = ?`,
              [target.fulfillment, target.label, shipment.id]
            );
          } catch (fallbackError) {
            if (!isRecoverableShipmentUpdateError(fallbackError)) throw fallbackError;
            // The order row (what the admin list shows) is still updated below via COMMIT.
            console.error("Manual shipment status: shipment row not updated:", fallbackError.sqlMessage || fallbackError.message);
          }
        }
        try {
          await client.query(
            `INSERT INTO shipment_audit_log (shipment_id, admin_id, action, before_data, after_data)
             VALUES (?, ?, ?, ?, ?)`,
            [
              shipment.id,
              Number(req.user?.admin_id) || null,
              "manual_shipment_status_update",
              JSON.stringify({
                fulfillment_status: shipment.fulfillment_status,
                shipment_status: shipment.shipment_status,
              }),
              JSON.stringify({ fulfillment_status: target.fulfillment, shipment_status: target.label }),
            ]
          );
        } catch (error) {
          // The audit row is best-effort: never block the admin's status change on it.
          if (!isMissingTableError(error)) {
            console.warn("Manual shipment status audit log skipped:", error.sqlMessage || error.message);
          }
        }
      }

      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }

    const { rows } = await query(`SELECT * FROM orders WHERE id = ?`, [id]);
    // The status is already saved (committed). Decorating the response must not
    // turn a successful save into an "Internal server error".
    let withCancellationFlag = rows[0];
    try {
      const [withShipment] = await attachLatestShipments(rows);
      [withCancellationFlag] = await attachCancellationFlags([withShipment]);
    } catch (error) {
      console.warn("Manual shipment status: response decoration failed:", error.sqlMessage || error.message);
    }
    const {
      invoice_access_token_hash: _hash,
      invoice_attempt_token: _attempt,
      ...safeOrder
    } = withCancellationFlag;

    return res.status(200).json({
      success: true,
      message: `Shipment status updated to ${target.label}`,
      previous_fulfillment_status: prior.fulfillment_status,
      order: withDisplayStatuses(safeOrder),
    });
  } catch (error) {
    console.error("Update shipment status API error:", error);
    const detail = error?.sqlMessage || error?.code || "";
    return res.status(500).json({
      success: false,
      message: detail
        ? `Could not update shipment status: ${detail}`
        : "Internal server error",
    });
  }
}

/** PUT /api/orders/:id */
export async function updateOrder(req, res) {
  try {
    const id = parseOrderId(req.params.id);
    if (id === null) {
      return res.status(400).json({
        success: false,
        message: "Invalid order id",
      });
    }

    const body = req.body;
    if (body == null || typeof body !== "object") {
      return res.status(400).json({
        success: false,
        message: "Invalid JSON body",
      });
    }

    const order_status =
      body.order_status !== undefined ? trimStr(body.order_status) : undefined;
    const payment_status =
      body.payment_status !== undefined
        ? trimStr(body.payment_status)
        : undefined;

    if (order_status === undefined && payment_status === undefined) {
      return res.status(400).json({
        success: false,
        message: "Provide order_status and/or payment_status to update",
      });
    }

    if (
      order_status !== undefined &&
      !ALLOWED_ORDER_STATUSES.includes(order_status)
    ) {
      return res.status(400).json({
        success: false,
        message: `Invalid order_status. Allowed values: ${ALLOWED_ORDER_STATUSES.join(", ")}`,
      });
    }

    if (
      payment_status !== undefined &&
      !ALLOWED_PAYMENT_STATUSES.includes(payment_status)
    ) {
      return res.status(400).json({
        success: false,
        message: `Invalid payment_status. Allowed values: ${ALLOWED_PAYMENT_STATUSES.join(", ")}`,
      });
    }

    let existing;
    try {
      const found = await query(
        `SELECT id, order_status, payment_status, quantity, order_number,
                payment_method, payment_mode
         FROM orders WHERE id = ?`,
        [id]
      );
      existing = found.rows;
    } catch (error) {
      if (!isMissingColumnError(error, "payment_mode")) throw error;
      const found = await query(
        `SELECT id, order_status, payment_status, quantity, order_number,
                payment_method
         FROM orders WHERE id = ?`,
        [id]
      );
      existing = found.rows;
    }

    if (existing.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Order not found",
      });
    }

    const prior = existing[0];
    if (
      payment_status !== undefined &&
      String(payment_status).toLowerCase() !==
        String(prior.payment_status || "").toLowerCase()
    ) {
      if (isCodOrder(prior)) {
        return res.status(409).json({
          success: false,
          message:
            "COD payment status can only be updated via PATCH /api/orders/:id/cod-payment",
        });
      }
      return res.status(409).json({
        success: false,
        message: "Razorpay payment status cannot be updated manually",
      });
    }

    const nextOrderStatus = order_status ?? prior.order_status;
    const isCancelling =
      nextOrderStatus === "Cancelled" && prior.order_status !== "Cancelled";

    const client = await pool.connect();
    let inventoryEmails = [];
    try {
      await client.query("BEGIN");

      await client.query(
        `UPDATE orders
         SET
           order_status = COALESCE(?, order_status),
           payment_status = COALESCE(?, payment_status),
           updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
        [order_status ?? null, payment_status ?? null, id]
      );

      const { rows } = await client.query(`SELECT * FROM orders WHERE id = ?`, [id]);

      if (isCancelling) {
        const restoreResult = await restoreStockForCancellation(client, {
          orderId: prior.id,
          orderNumber: prior.order_number,
          quantity: prior.quantity,
          adminId: Number(req.user?.admin_id) || null,
        });
        inventoryEmails = restoreResult.pendingEmails || [];
      }

      await client.query("COMMIT");

      if (inventoryEmails.length) {
        dispatchInventoryAlertEmails(inventoryEmails);
      }

      return res.status(200).json({
        success: true,
        message: "Order updated successfully",
        order: withDisplayStatuses(rows[0]),
      });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error("Order by id API error:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
}

function isRowReferencedError(error) {
  return error?.code === "ER_ROW_IS_REFERENCED_2" || error?.errno === 1451;
}

function childTableFromFkError(error) {
  const match = String(error?.message || "").match(/`[^`]+`\.`([A-Za-z0-9_]+)`/);
  return match?.[1] || null;
}

/** Drop or detach the child row that blocked deleting an order. */
async function clearReferencingRows(client, table, orderId) {
  if (!/^[A-Za-z0-9_]+$/.test(table) || table === "orders") return;
  if (table === "inventory_history" || table === "cod_advance_payments") {
    try {
      await client.query(`UPDATE \`${table}\` SET order_id = NULL WHERE order_id = ?`, [orderId]);
      return;
    } catch (error) {
      if (error?.code !== "ER_BAD_NULL_ERROR" && !/cannot be null/i.test(String(error?.message || ""))) {
        throw error;
      }
    }
  }
  if (table === "order_push_notifications") {
    try {
      await client.query(
        `DELETE d FROM order_push_deliveries d
         INNER JOIN order_push_notifications n ON n.id = d.notification_id
         WHERE n.order_id = ?`,
        [orderId]
      );
    } catch (error) {
      if (!isMissingTableError(error)) throw error;
    }
  }
  await client.query(`DELETE FROM \`${table}\` WHERE order_id = ?`, [orderId]);
}

/** DELETE /api/orders/:id — restored */
export async function deleteOrder(req, res) {
  let client;
  try {
    const id = parseOrderId(req.params.id);
    if (id === null) {
      return res.status(400).json({
        success: false,
        message: "Invalid order id",
      });
    }

    // Create the archive table before the transaction (DDL would end it).
    await ensureDeletedOrdersTable();
    client = await pool.connect();
    await client.query("BEGIN");
    const found = await client.query("SELECT * FROM orders WHERE id=? FOR UPDATE", [id]);
    if (!found.rows[0]) {
      await client.query("ROLLBACK");
      return res.status(404).json({ success: false, message: "Order not found" });
    }
    const shipmentResult = await client.query("SELECT * FROM shipments WHERE order_id=? FOR UPDATE", [id]);
    const shipments = shipmentResult.rows;
    const protectedShipment = shipments.find((shipment) => !isSafeFailedShipmentPlaceholder(shipment));
    if (protectedShipment) {
      await client.query("ROLLBACK");
      return res.status(409).json({
        success: false,
        message: "This order has a real shipment record and cannot be deleted. Existing Delhivery and AWB shipments are preserved.",
      });
    }
    // Child rows are deliberately removed first. This only applies to unbooked,
    // non-Delhivery placeholders; child tracking/audit rows cascade from shipments.
    // Keep a full snapshot for the Deleted Orders card/list/CSV. If this fails,
    // the whole delete is rolled back so no order is ever lost.
    await archiveDeletedOrder(client, { order: found.rows[0], shipments, user: req.user });
    await undoInventoryForDeletedOrder(client, {
      orderId: found.rows[0].id,
      quantity: found.rows[0].quantity,
    });
    if (shipments.length) await client.query("DELETE FROM shipments WHERE order_id=?", [id]);
    let deleted;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        deleted = await client.query("DELETE FROM orders WHERE id=?", [id]);
        break;
      } catch (error) {
        const table = childTableFromFkError(error);
        if (!isRowReferencedError(error) || !table || attempt === 5) throw error;
        await clearReferencingRows(client, table, id);
      }
    }
    await client.query("COMMIT");

    if (!deleted.rowCount) return res.status(404).json({ success: false, message: "Order not found" });

    return res.status(200).json({
      success: true,
      message: "Order deleted successfully",
    });
  } catch (error) {
    await client?.query("ROLLBACK").catch(() => {});
    console.error("Order by id API error:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  } finally {
    client?.release();
  }
}

/** GET /api/orders/deleted and /api/orders/deleted/export (admin only) */
export async function listDeletedOrdersHandler(req, res) {
  try {
    const orders = await listDeletedOrders();
    return res.status(200).json({ success: true, count: orders.length, orders });
  } catch (error) {
    console.error("Deleted orders API error:", error?.message || error);
    return res.status(500).json({ success: false, message: "Failed to load deleted orders" });
  }
}

/**
 * POST /api/orders/manual-prepaid (admin)
 * "+ Add Order" → Prepaid (already paid): the customer paid the full amount by UPI / QR,
 * bank transfer or a Razorpay payment link; staff enter the transaction ID / UTR.
 * Creates a Confirmed, Paid, prepaid order (nothing to collect on delivery).
 */
export async function createManualPrepaidOrder(req, res) {
  const adminId = currentAdminId(req);
  if (!adminId) return res.status(401).json({ success: false, message: "Unauthorized" });

  try {
    // Same customer / address / quantity / price rules as Add COD Order.
    const validation = validateManualCodOrder({ ...(req.body || {}), offline_sold: "" });
    if (validation.error) return res.status(400).json({ success: false, message: validation.error });
    const orderData = validation.data;
    const addonCheck = await precheckAddon(req.body);
    if (addonCheck.error) return res.status(addonCheck.status).json({ success: false, message: addonCheck.error });

    let pricing = null;
    let financial = null;
    if (orderData.promo_code) {
      // Prepaid = coupon price minus ₹300 per unit (same as online payment on the website).
      pricing = await resolveOrderPricing(orderData, { prepaid: true });
      if (pricing.error) return res.status(400).json({ success: false, message: pricing.error });
      financial = buildFinancialSnapshot(pricing);
    }
    const orderTotal = financial ? financial.finalTotal : orderData.total_amount;

    const payment = validatePrepaidPayment(req.body || {}, { orderTotal });
    await ensureManualPrepaidColumns();
    await assertPrepaidReferenceUnused(payment.reference);

    let razorpayMethod = null;
    if (payment.isRazorpayId) razorpayMethod = await verifyRazorpayPayment(payment.reference, orderTotal);

    const stockCheck = await assertStockAvailable(orderData.quantity);
    if (!stockCheck.ok) {
      return res.status(409).json({ success: false, message: stockCheck.message, available: stockCheck.available });
    }

    const paymentMethod = razorpayMethod || payment.method;
    const paidAt = paymentDateValue(payment.paidOn);
    const common = [
      orderData.customer_name, orderData.phone, orderData.email, orderData.address,
      orderData.city, orderData.state, orderData.pincode, orderData.quantity,
    ];
    const manual = [
      payment.isRazorpayId ? payment.reference : null,
      payment.reference, payment.method, payment.isRazorpayId ? "razorpay" : "staff", adminId,
    ];

    let inserted;
    if (pricing) {
      inserted = await query(
        `INSERT INTO orders (
          customer_name, phone, email, address, city, state, pincode, quantity,
          unit_price, total_amount, payment_method, payment_status, order_status, payment_mode,
          promo_code, original_amount, discount_amount, subtotal, taxable_amount, gst_amount,
          gst_rate, shipping_amount, final_total, invoice_status, whatsapp_updates_consent,
          whatsapp_consent_at, order_channel, payment_date,
          razorpay_payment_id, manual_payment_reference, manual_payment_method,
          manual_payment_verified_by, manual_payment_recorded_by
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, 'Paid', 'Confirmed', 'razorpay',
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, 'not_created', 0,
          NULL, 'admin', COALESCE(?, CURRENT_TIMESTAMP),
          ?, ?, ?, ?, ?
        )`,
        [
          ...common,
          pricing.unit_price, financial.finalTotal, paymentMethod,
          pricing.promo_code, pricing.original_amount, pricing.discount_amount, financial.subtotal,
          financial.taxableAmount, financial.gstAmount, financial.gstRate, financial.shippingAmount,
          financial.finalTotal, paidAt, ...manual,
        ]
      );
    } else {
      inserted = await query(
        `INSERT INTO orders (
          customer_name, phone, email, address, city, state, pincode, quantity,
          unit_price, total_amount, final_total, payment_method, payment_status, order_status, payment_mode,
          whatsapp_updates_consent, whatsapp_consent_at, order_channel, payment_date,
          razorpay_payment_id, manual_payment_reference, manual_payment_method,
          manual_payment_verified_by, manual_payment_recorded_by
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, 'Paid', 'Confirmed', 'razorpay',
          0, NULL, 'admin', COALESCE(?, CURRENT_TIMESTAMP),
          ?, ?, ?, ?, ?
        )`,
        [
          ...common,
          orderData.unit_price, orderData.total_amount, orderData.total_amount, paymentMethod,
          paidAt, ...manual,
        ]
      );
    }

    const id = inserted.insertId;
    const orderNumber = `TAQ-${String(id).padStart(6, "0")}`;
    await query("UPDATE orders SET order_number = ? WHERE id = ?", [orderNumber, id]);
    if (pricing?.prepaid_discount) await recordPrepaidDiscount(id, pricing.prepaid_discount);
    await deductStockOrRollback(id, orderNumber, orderData.quantity);

    const { rows } = await query("SELECT * FROM orders WHERE id = ?", [id]);
    logPaymentEvent("MANUAL_PREPAID_ORDER_CREATED", {
      orderId: id, orderNumber, method: payment.method, verifiedBy: payment.isRazorpayId ? "razorpay" : "staff", adminId,
    });

    triggerOrderFulfillmentAsync(id);
    if (req.body?.notify !== false && req.body?.notify !== "false") {
      triggerOrderPlacedWhatsAppAsync({
        orderDbId: id, customerName: orderData.customer_name, customerPhone: orderData.phone,
        orderId: orderNumber, orderAmount: orderTotal,
      });
      triggerCalibrationVideoWhatsAppAsync({
        orderDbId: id, customerName: orderData.customer_name, customerPhone: orderData.phone, orderId: orderNumber,
      });
    }

    const addon = await applyAddonAfterCreate(id, addonCheck.input, adminId);
    return res.status(201).json({
      success: true,
      message: `Prepaid order ${orderNumber} created as Paid (${payment.methodLabel}, ref ${payment.reference}).`,
      order: withDisplayStatuses(rows[0]),
      ...addon,
    });
  } catch (error) {
    const status = error?.httpStatus || (error?.code === "ER_DUP_ENTRY" ? 409 : 500);
    if (status >= 500) console.error("Manual prepaid order error:", error);
    const message = error?.publicMessage
      || (error?.code === "ER_DUP_ENTRY" ? "This transaction ID is already recorded on another order." : null)
      || `Unable to create the prepaid order${error?.sqlMessage || error?.message ? `: ${String(error.sqlMessage || error.message).slice(0, 200)}` : "."}`;
    return res.status(status).json({ success: false, message });
  }
}
