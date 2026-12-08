/**
 * Idempotent Swipe invoice creation after a Razorpay payment is captured.
 * All money values come from the order snapshot; current product prices are never read.
 */

import { productForOrder, getProduct, SACHET_SKU } from "./productCatalog.js";
import { loadWebsiteSachets, splitMixedTotals } from "./websiteSachetPacks.js";
import crypto from "node:crypto";
import { query } from "../config/db.js";
import { resolveOrderEmail } from "../utils/guestEmail.js";
import { normalizeIndianPhone } from "../utils/phoneUtils.js";
import { isCodOrder } from "./paymentMode.js";
import { resolveSoldDevices } from "./soldDeviceQuantity.js";
import { generateLocalInvoicePdf } from "./localInvoicePdfService.js";
import { isCodPartialPaidOrder } from "../lib/codPartialPayment.js";
import {
  createSwipeInvoiceForOrder,
  getSwipeInvoiceDetails,
  getSwipeInvoicePdf,
  updateSwipeInvoiceForOrder,
} from "./swipeService.js";

/** Paid orders, or COD (including Pending). Never unpaid Razorpay. */
export function canGenerateOrderInvoice(order) {
  if (!order) return false;
  if (String(order.payment_status || "").trim() === "Paid") return true;
  return isCodOrder(order);
}

export function invoiceAlreadyGenerated(order) {
  const status = String(order?.invoice_status || "").toLowerCase();
  return Boolean(order?.swipe_invoice_id) ||
    status === "generated" ||
    status === "fallback_generated" ||
    (Boolean(String(order?.invoice_url || "").trim()) && Boolean(order?.invoice_number));
}

const INVOICE_CLAIM_ELIGIBLE_SQL = `
  (
    payment_status = 'Paid'
    OR LOWER(TRIM(COALESCE(payment_mode, ''))) = 'cod'
    OR (
      LOWER(TRIM(COALESCE(payment_mode, ''))) NOT IN ('cod', 'razorpay')
      AND LOWER(TRIM(COALESCE(payment_method, ''))) IN ('cod', 'cash on delivery', 'cash_on_delivery')
    )
  )
`;

const ORDER_SELECT = `
  SELECT
    id, customer_name, phone, email, address, city, state, pincode,
    quantity, unit_price, total_amount, payment_method, payment_mode, payment_status,
    order_status, order_number, razorpay_order_id, razorpay_payment_id,
    payment_date, promo_code, original_amount, discount_amount,
    COALESCE(is_test_order, 0) AS is_test_order,
    subtotal, taxable_amount, gst_amount, gst_rate, shipping_amount,
    final_total, invoice_number, invoice_url, invoice_generated_at,
    invoice_status, invoice_processing_started_at, invoice_attempt_token,
    swipe_invoice_id, swipe_invoice_error, whatsapp_invoice_status,
    whatsapp_invoice_message_id, whatsapp_invoice_sent_at,
    whatsapp_invoice_error, whatsapp_updates_consent, whatsapp_consent_at
    /*COD_ADVANCE*/
  FROM orders WHERE id = ? LIMIT 1
`;

// COD advance columns (sql/add_cod_advance_fee.sql): ₹199 partial payment (older orders: ₹99 fee).
const COD_ADVANCE_SELECT = ", cod_advance_fee, cod_advance_status, cod_advance_razorpay_payment_id, cod_amount_due";

export async function loadOrderForFulfillment(orderId) {
  let order;
  try {
    const { rows } = await query(ORDER_SELECT.replace("/*COD_ADVANCE*/", COD_ADVANCE_SELECT), [orderId]);
    order = await withManualPayment(rows[0] || null);
  } catch (error) {
    // Databases without the COD advance migration still load the order.
    if (error?.code !== "ER_BAD_FIELD_ERROR" || !/cod_a/i.test(String(error?.message))) throw error;
    const { rows } = await query(ORDER_SELECT, [orderId]);
    order = rows[0] ? await withInvoiceDates(rows[0]) : null;
  }
  if (!order) return null;
  try {
    const { rows } = await query("SELECT sku FROM orders WHERE id = ? LIMIT 1", [orderId]);
    order.sku = rows[0]?.sku;
  } catch (error) {
    if (error?.code !== "ER_BAD_FIELD_ERROR" || !/sku/i.test(String(error?.message))) throw error;
  }
  // Mixed cart: sachet packs bought with the meter (own TAS number on the invoice).
  order.website_sachets = await loadWebsiteSachets(orderId);
  return order;
}

/**
 * Dates the invoice date is chosen from (see invoiceDateFor in
 * localInvoicePdfService.js): the order date, and Purchased On for Offline
 * Sold orders. Loaded separately because purchased_on may not exist yet.
 */
async function withInvoiceDates(order) {
  if (!order?.id) return order;
  try {
    const { rows } = await query("SELECT created_at FROM orders WHERE id = ? LIMIT 1", [order.id]);
    order = { ...order, ...(rows[0] || {}) };
  } catch {
    // keep the order as loaded
  }
  try {
    const { rows } = await query("SELECT purchased_on FROM orders WHERE id = ? LIMIT 1", [order.id]);
    return { ...order, ...(rows[0] || {}) };
  } catch {
    return order; // column not added yet = no Offline Sold orders
  }
}

/** Manual prepaid orders (Add Order → Prepaid): add the UTR / transaction ID if the columns exist. */
async function withManualPayment(order) {
  if (!order) return order;
  order = await withInvoiceDates(order);
  try {
    const { rows } = await query(
      "SELECT manual_payment_reference, manual_payment_method FROM orders WHERE id = ? LIMIT 1",
      [order.id]
    );
    order = { ...order, ...(rows[0] || {}) };
  } catch {
    // columns not added yet = no manual prepaid orders
  }
  try {
    const { rows } = await query("SELECT prepaid_discount FROM orders WHERE id = ? LIMIT 1", [order.id]);
    return { ...order, ...(rows[0] || {}) };
  } catch {
    return order; // column not added yet = no prepaid discount orders
  }
}

/** Invoice note: coupon discount and the ₹300-per-unit prepaid discount shown separately. */
export function invoiceDiscountNote(order) {
  const prepaid = round2(order?.prepaid_discount || 0);
  const total = round2(order?.discount_amount || 0);
  const couponPart = round2(Math.max(0, total - prepaid));
  const parts = [];
  if (order?.promo_code) parts.push(`Coupon ${order.promo_code}; discount Rs ${couponPart}`);
  if (prepaid > 0) parts.push(`Prepaid discount Rs ${prepaid}`);
  return parts.length ? parts.join("; ") : undefined;
}

function round2(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

function round6(value) {
  return Math.round((Number(value) + Number.EPSILON) * 1_000_000) / 1_000_000;
}

function formatDate(value = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  return [
    String(date.getDate()).padStart(2, "0"),
    String(date.getMonth() + 1).padStart(2, "0"),
    date.getFullYear(),
  ].join("-");
}

function buildAddress(order) {
  return {
    addr_id: 1,
    addr_id_v2: `order-${order.id}-address`,
    address_line1: String(order.address || "").slice(0, 200),
    address_line2: "",
    city: String(order.city || ""),
    state: String(order.state || "").trim().toUpperCase(),
    country: "India",
    pincode: String(order.pincode || ""),
  };
}

function buildParty(order) {
  const phone = normalizeIndianPhone(order.phone);
  // An order-specific party preserves the billing snapshot if a customer later
  // changes their profile. Swipe updates old documents linked to reused party IDs.
  const party = {
    id: `TAQ-ORDER-${order.id}`,
    type: "customer",
    name: String(order.customer_name || `Order ${order.id}`),
    email: resolveOrderEmail(order.email, order.phone) || undefined,
  };
  if (!order.is_test_order) {
    party.billing_address = buildAddress(order);
    party.shipping_address = buildAddress(order);
  }
  if (!phone.error) {
    party.country_code = "91";
    party.phone_number = phone.phoneNumber;
  }
  return party;
}

function getFinancialSnapshot(order) {
  const finalTotal = round2(order.final_total ?? order.total_amount);
  const shipping = round2(order.shipping_amount || 0);
  const rate = round2(order.gst_rate ?? 18);
  let taxable = round2(
    order.taxable_amount ?? (finalTotal - shipping) / (1 + rate / 100)
  );
  let gst = round2(order.gst_amount ?? finalTotal - shipping - taxable);

  /* COD fallback INSERT can leave taxable/gst as 0 while total is set. Razorpay snapshots stay as stored. */
  if (
    isCodOrder(order) &&
    finalTotal > 0 &&
    round2(taxable + gst + shipping) !== finalTotal
  ) {
    taxable = round2((finalTotal - shipping) / (1 + rate / 100));
    gst = round2(finalTotal - shipping - taxable);
  }

  const productTotal = round2(taxable + gst);

  if (
    !Number.isFinite(finalTotal) ||
    finalTotal <= 0 ||
    round2(productTotal + shipping) !== finalTotal
  ) {
    const error = new Error("Order financial snapshot is inconsistent");
    error.statusCode = 400;
    throw error;
  }
  return { finalTotal, shipping, rate, taxable, gst, productTotal };
}

function mapPaymentMethod(value) {
  const method = String(value || "").trim().toLowerCase();
  return {
    upi: "upi", card: "card", netbanking: "netBanking", emi: "emi",
    cash: "cash", cheque: "cheque", wallet: "upi", paylater: "emi",
    bank_transfer: "netBanking", razorpay_link: "upi", other: "upi",
    razorpay: "upi",
    cod: "cash",
    "cash on delivery": "cash",
    cash_on_delivery: "cash",
  }[method] || "upi";
}

export function buildSwipePayload(order) {
  const money = getFinancialSnapshot(order);
  // Mixed cart: the sachet packs are their own line (TAS number); the meter line keeps the rest.
  const sachets = order.is_test_order ? null : order.website_sachets || null;
  const split = sachets ? splitMixedTotals(money.productTotal, sachets, money.rate) : null;
  const meterTotal = split ? split.meterTotal : money.productTotal;
  const quantity = resolveSoldDevices(split ? { ...order, final_total: meterTotal, total_amount: meterTotal } : order).quantity;
  const orderRef = sachets?.number ? `${order.order_number || order.id} + ${sachets.number}` : (order.order_number || order.id);
  // Swipe validates that unit_price + tax exactly reconciles to price_with_tax.
  // Keep additional precision for the tax-exclusive API value (especially for
  // the Rs 1 test invoice); the document still rounds currency to two decimals.
  const exactTaxable = round6(meterTotal / (1 + money.rate / 100));
  const productItem = {
    id: `TAQ-PRODUCT-ORDER-${order.id}`,
    name: order.is_test_order
      ? "Tel-Aqua Razorpay Test Product"
      : sachets?.number
        ? `${productForOrder(order).invoiceName} (${order.order_number || order.id})`
        : productForOrder(order).invoiceName,
    quantity,
    unit_price: round6(exactTaxable / quantity),
    tax_rate: money.rate,
    price_with_tax: round2(meterTotal / quantity),
    net_amount: exactTaxable,
    total_amount: meterTotal,
    item_type: "Product",
    unit: "UNT",
    hsn_code: productForOrder(order).hsn,
  };
  const items = [productItem];
  if (split && split.sachetTotal > 0) {
    const sachetProduct = getProduct(SACHET_SKU);
    const sachetTaxable = round6(split.sachetTotal / (1 + money.rate / 100));
    items.push({
      id: `TAS-PRODUCT-ORDER-${order.id}`,
      name: `${sachetProduct.invoiceName}${sachets.number ? ` (${sachets.number})` : ""}`,
      quantity: sachets.packs,
      unit_price: round6(sachetTaxable / sachets.packs),
      tax_rate: money.rate,
      price_with_tax: round2(split.sachetTotal / sachets.packs),
      net_amount: sachetTaxable,
      total_amount: split.sachetTotal,
      item_type: "Product",
      unit: "UNT",
      hsn_code: sachetProduct.hsn,
    });
  }
  if (money.shipping > 0) {
    items.push({
      id: `TAQ-SHIPPING-ORDER-${order.id}`,
      name: "Shipping",
      quantity: 1,
      unit_price: money.shipping,
      tax_rate: 0,
      price_with_tax: money.shipping,
      net_amount: money.shipping,
      total_amount: money.shipping,
      item_type: "Service",
      unit: "UNT",
    });
  }

  const couponNote = invoiceDiscountNote(order);
  const payload = {
    document_type: "invoice",
    document_date: formatDate(order.payment_date || new Date()),
    party: buildParty(order),
    items,
    notes: couponNote,
    // Swipe uses the order snapshot contact data for dashboard-configured email/
    // WhatsApp automation. send_wtsp is enabled only with explicit site consent.
    send_wtsp: Boolean(order.whatsapp_updates_consent && !order.is_test_order),
    send_sms: false,
  };

  if (isCodOrder(order)) {
    const isPaid = String(order.payment_status || "").trim() === "Paid";
    if (isCodPartialPaidOrder(order)) {
      // ₹199 partial payment received online; Swipe shows the invoice as
      // partially paid with the balance due collected in cash on delivery.
      const partial = round2(Number(order.cod_advance_fee));
      const balance = round2(money.finalTotal - partial);
      const rzRef = String(order.cod_advance_razorpay_payment_id || "");
      payload.reference = `Website Order: ${orderRef}; Payment: COD (Partially Paid Rs ${partial}, Balance Due Rs ${balance})`;
      payload.notes = [
        couponNote,
        `COD Partially Paid: Rs ${partial} paid online${rzRef ? ` (${/^pay_/i.test(rzRef) ? "Razorpay" : "UPI ref"} ${rzRef})` : ""}. ` +
          (isPaid ? `Balance Rs ${balance} collected in cash.` : `Remaining due Rs ${balance} payable on delivery.`),
      ].filter(Boolean).join("; ");
      payload.payments = [{
        amount: partial,
        method: "upi",
        notes: `COD partial payment${rzRef ? ` ${rzRef}` : ""}`,
      }];
      if (isPaid && balance > 0) {
        payload.payments.push({ amount: balance, method: "cash", notes: "COD balance" });
      }
      return payload;
    }
    payload.reference = `Website Order: ${orderRef}; Payment: COD`;
    if (isPaid) {
      payload.payments = [{
        amount: money.finalTotal,
        method: "cash",
        notes: "COD",
      }];
    }
    return payload;
  }

  payload.payments = [{
    amount: money.finalTotal,
    method: mapPaymentMethod(order.payment_method),
    notes: String(order.razorpay_payment_id || order.manual_payment_reference || ""),
  }];
  payload.reference = order.razorpay_payment_id
    ? `Website Order: ${orderRef}; Razorpay Payment: ${order.razorpay_payment_id}`
    : `Order: ${order.order_number || order.id}; Paid by ${String(order.manual_payment_method || order.payment_method || "UPI").replace(/_/g, " ")}, Ref: ${order.manual_payment_reference || "-"}`;
  return payload;
}

function existingInvoice(order) {
  return {
    invoice_number: order.invoice_number || null,
    invoice_url: order.invoice_url || null,
    invoice_generated_at: order.invoice_generated_at || null,
    swipe_invoice_id: order.swipe_invoice_id || null,
    created: false,
    pending: false,
  };
}

async function claimInvoiceCreation(orderId) {
  const token = crypto.randomUUID();
  const { rowCount } = await query(
    `UPDATE orders
     SET invoice_status = 'pending', invoice_attempt_token = ?,
         invoice_processing_started_at = CURRENT_TIMESTAMP,
         swipe_invoice_error = NULL, updated_at = CURRENT_TIMESTAMP
     WHERE id = ? AND swipe_invoice_id IS NULL
       AND ${INVOICE_CLAIM_ELIGIBLE_SQL}
       AND (
         invoice_status IS NULL
         OR LOWER(invoice_status) IN ('not_created', 'not created', 'failed')
         OR (LOWER(invoice_status) = 'pending' AND (
             invoice_processing_started_at IS NULL
             OR invoice_processing_started_at < DATE_SUB(NOW(), INTERVAL 5 MINUTE)
         ))
       )`,
    [token, orderId]
  );
  return rowCount ? token : null;
}

export async function ensureSwipeInvoiceForPaidOrder(orderId) {
  console.log(`[Invoice] Starting for order ${orderId}`);
  let order = await loadOrderForFulfillment(orderId);
  if (!order) {
    const error = new Error("Order not found");
    error.statusCode = 404;
    throw error;
  }
  if (!canGenerateOrderInvoice(order)) {
    const error = new Error("Order payment is not completed");
    error.statusCode = 400;
    throw error;
  }
  console.log(
    `[Invoice] Order eligible: ${order.order_number || order.id} (${order.payment_status || "unknown"}/${isCodOrder(order) ? "cod" : "prepaid"})`
  );
  if (order.swipe_invoice_id) {
    if (String(order.invoice_status || "").toLowerCase() !== "generated") {
      await query(
        `UPDATE orders SET invoice_status = 'generated',
           invoice_generated_at = COALESCE(invoice_generated_at, CURRENT_TIMESTAMP),
           swipe_invoice_error = NULL, invoice_attempt_token = NULL,
           invoice_processing_started_at = NULL, updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
        [order.id]
      );
      order = await loadOrderForFulfillment(order.id);
    }
    return existingInvoice(order);
  }

  const attemptToken = await claimInvoiceCreation(order.id);
  if (!attemptToken) {
    order = await loadOrderForFulfillment(order.id);
    if (order?.swipe_invoice_id) return existingInvoice(order);
    return { ...existingInvoice(order), pending: true };
  }

  console.log(`[Invoice] Calling Swipe for ${order.order_number || order.id}`);
  try {
    const result = await createSwipeInvoiceForOrder(order, buildSwipePayload(order));
    const hashId = String(result?.data?.hash_id || "");
    let serialNumber = result?.data?.serial_number
      ? String(result.data.serial_number)
      : null;
    if (!hashId) throw new Error("Swipe response missing hash_id");
    if (!serialNumber) {
      try {
        const details = await getSwipeInvoiceDetails(hashId);
        serialNumber = details?.data?.invoice_details?.serial_number ||
          details?.data?.serial_number || null;
      } catch (error) {
        console.warn("Swipe invoice number lookup failed", { orderId: order.id, message: error?.message });
      }
    }

    await query(
      `UPDATE orders SET invoice_number = ?, invoice_url = ?,
         invoice_generated_at = CURRENT_TIMESTAMP, invoice_status = 'generated',
         swipe_invoice_id = ?, swipe_invoice_error = NULL,
         invoice_attempt_token = NULL, invoice_processing_started_at = NULL,
         whatsapp_invoice_status = CASE
           WHEN whatsapp_updates_consent AND NOT COALESCE(is_test_order, 0)
             THEN 'pending' ELSE 'not_applicable' END,
         updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND invoice_attempt_token = ? AND swipe_invoice_id IS NULL`,
      [serialNumber, `/api/orders/${order.id}/invoice/download`, hashId, order.id, attemptToken]
    );
    const { rows } = await query(
      `SELECT invoice_number, invoice_url, invoice_generated_at, swipe_invoice_id
       FROM orders WHERE id = ? AND swipe_invoice_id = ? LIMIT 1`,
      [order.id, hashId]
    );
    if (!rows.length) throw new Error("Invoice claim was lost before it could be saved");
    const confirmed = await loadOrderForFulfillment(order.id);
    if (
      !confirmed?.swipe_invoice_id ||
      String(confirmed.invoice_status || "").toLowerCase() !== "generated"
    ) {
      throw new Error("Swipe invoice was created but database confirmation failed");
    }
    console.log(`[Invoice] Invoice generated: ${serialNumber || hashId}`);
    console.log(`[Invoice] Database updated for ${order.order_number || order.id}`);
    return { ...rows[0], created: true, pending: false };
  } catch (error) {
    const safeError = String(error?.message || "Swipe invoice creation failed").slice(0, 1000);
    await query(
      `UPDATE orders SET invoice_status = 'failed', swipe_invoice_error = ?,
         invoice_attempt_token = NULL, invoice_processing_started_at = NULL,
         whatsapp_invoice_status = CASE
           WHEN whatsapp_updates_consent AND NOT COALESCE(is_test_order, 0)
             THEN 'failed' ELSE 'not_applicable' END,
         whatsapp_invoice_error = CASE
           WHEN whatsapp_updates_consent AND NOT COALESCE(is_test_order, 0)
             THEN ? ELSE NULL END,
         updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND invoice_attempt_token = ?`,
      [safeError, safeError, order.id, attemptToken]
    ).catch(() => {});
    console.error(`Swipe invoice creation failed for ${order.order_number || order.id}`, { message: safeError });
    const wrapped = new Error("Swipe invoice creation failed");
    wrapped.statusCode = 502;
    throw wrapped;
  }
}

export async function getOrderInvoicePdfByOrderId(orderId) {
  let order = await loadOrderForFulfillment(orderId);
  if (!order) {
    const error = new Error("Order not found");
    error.statusCode = 404;
    throw error;
  }
  if (!canGenerateOrderInvoice(order)) {
    const error = new Error("Invoice is not available for this order yet");
    error.statusCode = 404;
    throw error;
  }
  if (order.swipe_invoice_id) {
    try {
      return await getSwipeInvoicePdf(order.swipe_invoice_id);
    } catch (error) {
      console.warn("[Invoice] Swipe PDF unavailable; using paid-order fallback", {
        orderId: order.id,
        message: error?.message || String(error),
      });
    }
  }

  const status = String(order.invoice_status || "").toLowerCase();
  const startedAt = order.invoice_processing_started_at
    ? new Date(order.invoice_processing_started_at).getTime()
    : 0;
  const inFlight =
    status === "pending" &&
    Number.isFinite(startedAt) &&
    startedAt > 0 &&
    Date.now() - startedAt < 5 * 60 * 1000;
  if (inFlight && !invoiceAlreadyGenerated(order) && !order.swipe_invoice_id) {
    const notReady = new Error("Invoice is currently being generated. Please try again shortly.");
    notReady.statusCode = 404;
    throw notReady;
  }

  order = (await persistFallbackInvoice(order)) || order;
  return generateLocalInvoicePdf(order);
}

async function persistFallbackInvoice(order) {
  if (!order?.id || !canGenerateOrderInvoice(order)) return order;
  const invoiceNumber =
    order.invoice_number ||
    order.order_number ||
    `TAQ-${String(order.id).padStart(6, "0")}`;
  const invoiceUrl =
    order.invoice_url || `/api/orders/${order.id}/invoice/download`;
  const nextStatus = order.swipe_invoice_id ? "generated" : "fallback_generated";
  try {
    await query(
      `UPDATE orders
       SET invoice_number = COALESCE(NULLIF(invoice_number, ''), ?),
           invoice_url = COALESCE(NULLIF(invoice_url, ''), ?),
           invoice_generated_at = COALESCE(invoice_generated_at, CURRENT_TIMESTAMP),
           invoice_status = ?,
           invoice_attempt_token = NULL,
           invoice_processing_started_at = NULL,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [invoiceNumber, invoiceUrl, nextStatus, order.id]
    );
  } catch (error) {
    console.warn("[Invoice] Could not persist fallback invoice row", {
      orderId: order.id,
      message: error?.message || String(error),
    });
    return order;
  }
  return (await loadOrderForFulfillment(order.id)) || order;
}

export async function refreshSwipeInvoiceHsn(orderId) {
  const order = await loadOrderForFulfillment(orderId);
  if (!order) {
    const error = new Error("Order not found");
    error.statusCode = 404;
    throw error;
  }
  if (!canGenerateOrderInvoice(order)) {
    const error = new Error("Order payment is not completed");
    error.statusCode = 400;
    throw error;
  }
  if (!order.swipe_invoice_id) {
    const error = new Error("Swipe invoice has not been generated");
    error.statusCode = 400;
    throw error;
  }

  const expectedHsn = productForOrder(order).hsn;
  const before = await getSwipeInvoiceDetails(order.swipe_invoice_id);
  const invoiceDetails = before?.data?.invoice_details || before?.data || {};
  const payload = buildSwipePayload(order);

  // Keep the master records already attached to this document. Updating by the
  // existing hash is what prevents a second Swipe invoice from being created.
  const existingPartyId = invoiceDetails?.party?.id || invoiceDetails?.customer?.id;
  const existingProductId = invoiceDetails?.items?.[0]?.id;
  if (existingPartyId) payload.party.id = existingPartyId;
  if (existingProductId) payload.items[0].id = existingProductId;

  // Editing an existing invoice must not resend customer notifications or add a
  // second Razorpay payment entry.
  delete payload.send_wtsp;
  delete payload.send_sms;
  delete payload.payments;

  await updateSwipeInvoiceForOrder(order, order.swipe_invoice_id, payload);
  const after = await getSwipeInvoiceDetails(order.swipe_invoice_id);
  const savedDetails = after?.data?.invoice_details || after?.data || {};
  const savedHsn = String(savedDetails?.items?.[0]?.hsn_code || "");
  if (savedHsn !== expectedHsn) {
    const error = new Error("Swipe invoice update did not persist the expected HSN code");
    error.statusCode = 502;
    throw error;
  }

  return {
    invoice_number: order.invoice_number,
    swipe_invoice_id: order.swipe_invoice_id,
    hsn_code: savedHsn,
  };
}

export async function processOrderFulfillment(orderId) {
  const invoice = await ensureSwipeInvoiceForPaidOrder(orderId);
  const order = await loadOrderForFulfillment(orderId);
  return {
    success: true,
    invoice,
    whatsapp: {
      status: order?.whatsapp_invoice_status || null,
      message_id: order?.whatsapp_invoice_message_id || null,
      sent_at: order?.whatsapp_invoice_sent_at || null,
      error: order?.whatsapp_invoice_error || null,
    },
  };
}
