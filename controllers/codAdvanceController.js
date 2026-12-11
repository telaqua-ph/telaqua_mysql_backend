/**
 * controllers/codAdvanceController.js
 *
 * Website COD with ₹199 per unit (maximum ₹597) paid via Razorpay. The advance
 * is deducted from the order total (after any coupon); the balance is paid in
 * cash on delivery. The COD order is created only after the advance is verified.
 */

import { query } from "../config/db.js";
import { requiresAffiliateCodAdvance } from "../utils/codAffiliate.js";
import { getRazorpayClient } from "../config/razorpay.js";
import { buildFinancialSnapshot, resolveOrderPricing } from "../services/orderPricing.js";
import { assertStockAvailable } from "../services/inventoryService.js";
import { ensureWhatsappConsentColumns } from "../services/whatsappConsent.js";
import { isMissingTableError } from "../lib/dbErrors.js";
import {
  COD_ADVANCE_DESCRIPTION,
  codAdvanceBreakdown,
  createCodAdvanceCheckout,
  finalizeCodAdvancePayment,
  listCodAdvanceIssues,
  listUnpaidCodCheckouts,
  dismissUnpaidCodCheckout,
  markCodAdvanceRefunded,
  saveCheckoutLead,
} from "../services/codAdvanceService.js";
import { createInvoiceAccessToken, validateCheckoutLead, validateWebsiteCodOrder } from "./orderController.js";
import { listOnlineLeadOrders } from "../services/leads.js";
import { deleteCheckoutLead, listCheckoutLeads, upsertCheckoutLead } from "../services/checkoutLeadService.js";
import { isValidRazorpaySignature } from "./paymentController.js";
import { confirmCodLead, confirmOnlineLead } from "../services/leadConfirmation.js";

const MIGRATION_MESSAGE = "COD advance tables are missing. Run node scripts/migrate-cod-advance-fee.js";

function isMissingSchema(error) {
  return isMissingTableError(error) ||
    (error?.code === "ER_BAD_FIELD_ERROR" && /cod_advance|cod_amount_due|cod_fee_declaration/i.test(String(error?.message)));
}

function orderSummary(order) {
  const total = Number(order.final_total ?? order.total_amount);
  const paid = Number(order.cod_advance_fee || 0);
  const due = order.cod_amount_due == null ? total - paid : Number(order.cod_amount_due);
  const breakdown = {
    product_amount: total,
    advance_fee: paid,
    partial_payment: paid,
    pay_now: paid,
    pay_on_delivery: due,
    total_order_value: total,
  };
  return {
    db_order_id: order.id,
    order_number: order.order_number,
    payment_mode: "cod",
    payment_status: order.payment_status,
    payment_status_label: "COD Partially Paid",
    total_amount: total,
    cod_amount_due: due,
    order_status: order.order_status,
    advance_payment_status: order.cod_advance_status,
    razorpay_payment_id: order.cod_advance_razorpay_payment_id,
    ...breakdown,
  };
}

/** POST /api/orders/website-cod/advance/create-order */
export async function createCodAdvanceOrder(req, res) {
  try {
    const body = req.body;
    if (!requiresAffiliateCodAdvance(body?.promo_code || body?.coupon_code)) {
      return res.status(400).json({ success: false, code: "COD_PARTIAL_PAYMENT_NOT_AVAILABLE", message: "COD partial payment is only available for eligible affiliate offers." });
    }
    const validation = validateWebsiteCodOrder(body);
    if (validation.error) {
      return res.status(400).json({ success: false, message: validation.error });
    }
    const orderData = validation.data;
    const pricing = await resolveOrderPricing(orderData);
    if (pricing.error) {
      return res.status(400).json({ success: false, message: pricing.error });
    }
    const stockCheck = await assertStockAvailable(orderData.quantity);
    if (!stockCheck.ok) {
      return res.status(409).json({ success: false, message: stockCheck.message, available: stockCheck.available });
    }
    await ensureWhatsappConsentColumns();

    const financial = buildFinancialSnapshot(pricing);
    const invoiceAccess = createInvoiceAccessToken();
    const { attemptId, razorpayOrder } = await createCodAdvanceCheckout({
      orderData,
      productAmount: financial.finalTotal,
      invoiceAccessHash: invoiceAccess.hash,
    });

    return res.status(201).json({
      success: true,
      cod_advance_id: attemptId,
      order_id: razorpayOrder.id,
      amount: razorpayOrder.amount,
      currency: razorpayOrder.currency,
      key_id: process.env.RAZORPAY_KEY_ID,
      description: COD_ADVANCE_DESCRIPTION,
      phone: orderData.phone,
      email: orderData.email,
      promo_code: pricing.promo_code,
      discount_amount: pricing.discount_amount,
      invoice_access_token: invoiceAccess.token,
      ...codAdvanceBreakdown(financial.finalTotal, orderData.quantity),
    });
  } catch (error) {
    if (isMissingSchema(error)) return res.status(503).json({ success: false, message: MIGRATION_MESSAGE });
    console.error("COD advance create-order error:", error);
    return res.status(500).json({ success: false, message: "We could not start the COD partial payment. Please try again." });
  }
}

/** POST /api/orders/website-cod/advance/verify */
export async function verifyCodAdvancePayment(req, res) {
  const body = req.body || {};
  const razorpayOrderId = String(body.razorpay_order_id || "").trim();
  const razorpayPaymentId = String(body.razorpay_payment_id || "").trim();
  const signature = String(body.razorpay_signature || "").trim();
  if (!razorpayOrderId || !razorpayPaymentId || !signature) {
    return res.status(400).json({ success: false, message: "razorpay_order_id, razorpay_payment_id and razorpay_signature are required" });
  }

  try {
    if (!isValidRazorpaySignature(razorpayOrderId, razorpayPaymentId, signature)) {
      return res.status(400).json({ success: false, message: "Payment verification failed. Your COD order was not placed." });
    }

    const result = await finalizeCodAdvancePayment({ razorpayOrderId, razorpayPaymentId, source: "verify" });
    if (result.status === "created" || result.status === "already_created") {
      return res.status(result.status === "created" ? 201 : 200).json({
        success: true,
        message: "COD order confirmed. Partial payment received.",
        ...orderSummary(result.order),
      });
    }
    if (result.status === "not_found") {
      return res.status(404).json({ success: false, message: "This payment does not match a COD checkout." });
    }
    if (result.status === "order_failed") {
      return res.status(409).json({
        success: false,
        code: "COD_ADVANCE_ORDER_FAILED",
        message: "Your COD partial payment was received, but we could not confirm the order " +
          `(${result.reason}). Our team will contact you to complete or refund it. Please do not pay again.`,
      });
    }
    return res.status(400).json({
      success: false,
      message: `Payment could not be verified (${result.reason}). Your COD order was not placed.`,
    });
  } catch (error) {
    if (isMissingSchema(error)) return res.status(503).json({ success: false, message: MIGRATION_MESSAGE });
    console.error("COD advance verify error:", error);
    return res.status(500).json({
      success: false,
      message: "We could not confirm your payment right now. If an amount was debited, do not pay again — it will be confirmed automatically.",
    });
  }
}

/**
 * POST /api/orders/checkout-lead — storefront saves the shipping details once
 * after name + phone are entered, so a customer who leaves without ordering appears in Leads.
 */
export async function captureCheckoutLead(req, res) {
  try {
    const validation = validateCheckoutLead(req.body || {});
    if (validation.error) {
      return res.status(400).json({ success: false, message: validation.error });
    }
    const orderData = validation.data;
    const leadId = await upsertCheckoutLead(orderData);
    return res.json({ success: true, lead_id: leadId });
  } catch (error) {
    if (isMissingSchema(error)) return res.status(503).json({ success: false, message: MIGRATION_MESSAGE });
    console.error("Checkout lead capture error:", error);
    return res.status(500).json({ success: false, message: "Unable to save checkout details." });
  }
}

/** GET /api/orders/cod-advance/issues (admin) — paid advances without an order. */
export async function listCodAdvanceIssuesHandler(req, res) {
  try {
    return res.json({ success: true, issues: await listCodAdvanceIssues() });
  } catch (error) {
    if (isMissingSchema(error)) return res.status(503).json({ success: false, message: MIGRATION_MESSAGE });
    console.error("COD advance issues error:", error);
    return res.status(500).json({ success: false, message: "Unable to load COD advance payments." });
  }
}

/** GET /api/orders/cod-advance/unpaid (admin) — Leads: unpaid COD checkouts and unpaid online orders. */
export async function listUnpaidCodCheckoutsHandler(req, res) {
  try {
    const [checkoutLeads, checkouts, onlineOrders] = await Promise.all([listCheckoutLeads(), listUnpaidCodCheckouts(), listOnlineLeadOrders()]);
    // lead_source tells the admin which table a LEAD-xxxx row came from (ids can overlap).
    return res.json({
      success: true,
      checkouts: [
        ...checkoutLeads.map((row) => ({ ...row, lead_source: "checkout_lead" })),
        ...checkouts.map((row) => ({ ...row, lead_source: "cod_advance" })),
      ],
      online_orders: onlineOrders,
    });
  } catch (error) {
    if (isMissingSchema(error)) return res.status(503).json({ success: false, message: MIGRATION_MESSAGE });
    console.error("Unpaid COD checkouts error:", error);
    return res.status(500).json({ success: false, message: "Unable to load unpaid COD checkouts." });
  }
}

/**
 * POST /api/orders/leads/confirm (admin)
 * The customer paid the COD partial payment (₹199 per unit) by scanning the company QR code.
 * body: { lead_type: "cod" | "online", lead_source?: "checkout_lead" | "cod_advance", lead_id, reference, method?: "upi" | "bank_transfer" | "other", paid_on?: "YYYY-MM-DD", notify?: boolean }
 */
export async function confirmLeadHandler(req, res) {
  const body = req.body || {};
  const actorId = Number(req.user?.admin_id || req.user?.id) || null;
  const options = { reference: body.reference, method: body.method, paidOn: body.paid_on, actorId, notify: body.notify !== false && body.notify !== "false" };
  try {
    const result = String(body.lead_type || "").toLowerCase() === "online"
      ? await confirmOnlineLead(body.lead_id, options)
      : await confirmCodLead(body.lead_id, { ...options, source: body.lead_source || "cod_advance" });
    return res.status(201).json({
      success: true,
      message: `Order ${result.orderNumber} confirmed. ₹${result.advance} received, ₹${result.due} to collect on delivery.`,
      data: { id: result.orderId, order_number: result.orderNumber, advance_paid: result.advance, amount_due: result.due, total: result.total },
    });
  } catch (error) {
    const status = error?.httpStatus || 500;
    if (status >= 500) console.error("Confirm lead error:", error);
    // Admin-only endpoint: show the real reason instead of a generic message.
    const reason = error?.publicMessage || error?.sqlMessage || error?.message || "";
    return res.status(status).json({
      success: false,
      message: error?.publicMessage || `Unable to confirm this lead${reason ? `: ${String(reason).slice(0, 200)}` : "."}`,
    });
  }
}

/** DELETE /api/orders/cod-advance/unpaid/:id (admin) — remove a lead from the Leads page. */
export async function deleteUnpaidCodCheckoutHandler(req, res) {
  try {
    // Leads come from two tables whose ids overlap: checkout_leads (cart/checkout
    // page) and cod_advance_payments (₹199 advance checkouts). ?source= says which.
    const source = String(req.query?.source || req.body?.source || "cod_advance").toLowerCase();
    const dismissed = source === "checkout_lead"
      ? await deleteCheckoutLead(req.params.id)
      : await dismissUnpaidCodCheckout(req.params.id);
    if (!dismissed) return res.status(404).json({ success: false, message: "Lead not found or already removed." });
    return res.json({ success: true, dismissed });
  } catch (error) {
    if (isMissingSchema(error)) return res.status(503).json({ success: false, message: MIGRATION_MESSAGE });
    console.error("Delete lead error:", error);
    return res.status(500).json({ success: false, message: "Unable to delete the lead." });
  }
}

/** POST /api/orders/cod-advance/:razorpayOrderId/retry (admin) — re-verify and create the order. */
export async function retryCodAdvanceOrder(req, res) {
  try {
    const razorpayOrderId = String(req.params.razorpayOrderId || "").trim();
    // Allow a retry of a previously failed order creation.
    await query(
      `UPDATE cod_advance_payments SET failure_reason = NULL WHERE razorpay_order_id = ? AND status = 'paid_order_failed'`,
      [razorpayOrderId]
    );
    const result = await finalizeCodAdvancePayment({ razorpayOrderId, source: "admin_retry" });
    if (result.status === "created" || result.status === "already_created") {
      return res.json({ success: true, ...orderSummary(result.order) });
    }
    return res.status(409).json({ success: false, status: result.status, message: result.reason || "Order could not be created" });
  } catch (error) {
    console.error("COD advance retry error:", error);
    return res.status(500).json({ success: false, message: "Retry failed." });
  }
}

/**
 * POST /api/orders/cod-advance/:id/refund (admin)
 * Refunds the partial payment in Razorpay for an advance that never became an order, then records it.
 */
export async function refundCodAdvance(req, res) {
  try {
    const attemptId = Number(req.params.id);
    if (!Number.isInteger(attemptId) || attemptId <= 0) {
      return res.status(400).json({ success: false, message: "Invalid id" });
    }
    const { rows } = await query(
      `SELECT razorpay_payment_id, status, order_id, amount_paise FROM cod_advance_payments WHERE id = ?`,
      [attemptId]
    );
    const attempt = rows[0];
    if (!attempt || attempt.status !== "paid_order_failed" || attempt.order_id || !attempt.razorpay_payment_id) {
      return res.status(409).json({ success: false, message: "Only paid advances without an order can be refunded here." });
    }
    const refund = await getRazorpayClient().payments.refund(attempt.razorpay_payment_id, {
      // Refund exactly what was paid (₹199 now; older attempts were ₹99).
      amount: Number(attempt.amount_paise),
      notes: { reason: "COD order could not be created" },
    });
    await markCodAdvanceRefunded(attemptId, `Refunded: ${refund?.id || "razorpay"}`);
    return res.json({ success: true, refund_id: refund?.id || null });
  } catch (error) {
    console.error("COD advance refund error:", error?.error?.description || error?.message);
    return res.status(500).json({ success: false, message: "Refund failed. Refund it from the Razorpay dashboard instead." });
  }
}
