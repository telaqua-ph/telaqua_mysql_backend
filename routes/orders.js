/**
 * routes/orders.js
 */

import { Router } from "express";
import {
  listOrders,
  exportOrders,
  createOrder,
  createManualCodOrder,
  createManualPrepaidOrder,
  createWebsiteCodOrder,
  collectCodPayment,
  collectBulkCodPayments,
  getOrderById,
  updateOrder,
  updateShipmentStatus,
  updateOrderPurchasedOn,
  updateOrderPromoCode,
  updateSachetAddon,
  deleteOrder,
  markOrderSeen,
  reconcileRazorpayPayment,
  reconcilePendingRazorpayPayments,
  listDeletedOrdersHandler,
} from "../controllers/orderController.js";
import {
  downloadOrderInvoice,
  processOrderInvoice,
  refreshOrderInvoiceHsn,
} from "../controllers/invoiceController.js";
import {
  getOrderDeliveryDetailsHistory,
  updateOrderDeliveryDetails,
} from "../controllers/orderDeliveryDetailsController.js";
import {
  captureCheckoutLead,
  createCodAdvanceOrder,
  listCodAdvanceIssuesHandler,
  listUnpaidCodCheckoutsHandler,
  deleteUnpaidCodCheckoutHandler,
  refundCodAdvance,
  retryCodAdvanceOrder,
  verifyCodAdvancePayment,
  confirmLeadHandler,
} from "../controllers/codAdvanceController.js";
import { requireAuth } from "../middleware/auth.js";
import { requireActiveAdmin } from "../middleware/requireActiveAdmin.js";

const router = Router();

router.get("/", requireAuth, listOrders);
// Must stay above "/:id" so "deleted" is not read as an order id.
router.get("/deleted", requireAuth, listDeletedOrdersHandler);
router.get("/deleted/export", requireAuth, listDeletedOrdersHandler);
router.post("/export", requireAuth, exportOrders);
router.post("/", createOrder);
router.post("/website-cod", createWebsiteCodOrder);
router.post("/checkout-lead", captureCheckoutLead);
router.post("/website-cod/advance/create-order", createCodAdvanceOrder);
router.post("/website-cod/advance/verify", verifyCodAdvancePayment);
router.get("/cod-advance/issues", requireAuth, listCodAdvanceIssuesHandler);
router.get("/cod-advance/unpaid", requireAuth, listUnpaidCodCheckoutsHandler);
router.delete("/cod-advance/unpaid/:id", requireAuth, deleteUnpaidCodCheckoutHandler);
router.post("/cod-advance/:razorpayOrderId/retry", requireAuth, retryCodAdvanceOrder);
router.post("/cod-advance/:id/refund", requireAuth, refundCodAdvance);
router.post("/manual-cod", requireAuth, createManualCodOrder);
// + Add Order → Prepaid (already paid by UPI / QR / bank / Razorpay link), with transaction ID.
router.post("/manual-prepaid", requireAuth, requireActiveAdmin, createManualPrepaidOrder);
// Leads → Confirm: customer paid the partial payment by QR; staff enter the UPI transaction ID.
router.post("/leads/confirm", requireAuth, requireActiveAdmin, confirmLeadHandler);
router.patch("/cod-payment/bulk", requireAuth, collectBulkCodPayments);
router.post("/:id/mark-seen", requireAuth, markOrderSeen);
router.post("/reconcile-razorpay", requireAuth, reconcileRazorpayPayment);
router.post("/reconcile-pending-razorpay", requireAuth, reconcilePendingRazorpayPayments);
router.post("/:orderId/invoice", requireAuth, processOrderInvoice);
router.post("/:orderId/retry-invoice", requireAuth, processOrderInvoice);
router.post("/:orderId/invoice/refresh-hsn", requireAuth, refreshOrderInvoiceHsn);
router.get("/:orderId/invoice/download", requireAuth, downloadOrderInvoice);
router.get("/:id/delivery-details/history", requireAuth, requireActiveAdmin, getOrderDeliveryDetailsHistory);
router.patch("/:id/delivery-details", requireAuth, requireActiveAdmin, updateOrderDeliveryDetails);
router.get("/:id", getOrderById);
router.patch("/:id/cod-payment", requireAuth, collectCodPayment);
router.patch("/:id/shipment-status", requireAuth, requireActiveAdmin, updateShipmentStatus);
router.patch("/:id/purchased-on", requireAuth, requireActiveAdmin, updateOrderPurchasedOn);
router.patch("/:id/promo-code", requireAuth, requireActiveAdmin, updateOrderPromoCode);
router.patch("/:id/sachet-addon", requireAuth, requireActiveAdmin, updateSachetAddon);
router.put("/:id", requireAuth, updateOrder);
router.delete("/:id", requireAuth, deleteOrder);

export default router;
