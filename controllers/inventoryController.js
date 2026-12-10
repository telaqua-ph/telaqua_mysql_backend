/**
 * Admin inventory management API.
 */

import {
  addStock,
  adjustStock,
  getInventoryHistory,
  getInventorySummary,
  reconcileStockWithOrders,
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  updateLowStockThreshold,
} from "../services/inventoryService.js";
import { fetchCommittedDeviceOrders, fetchDeviceCounts, getInventoryDeviceCounts } from "./dashboardController.js";
import { PH_METER_SKU, SACHET_SKU, getProduct } from "../services/productCatalog.js";
import { isMissingTableError } from "../lib/dbErrors.js";

function adminId(req) {
  const id = Number(req.user?.admin_id ?? req.user?.id);
  return Number.isInteger(id) && id > 0 ? id : null;
}

/** Bring Inventory History in line with the top card before showing the numbers. Never blocks the page. */
let syncRunning = null;
async function syncReturnedStock() {
  if (process.env.TELAQUA_SANDBOX === "true") return;
  if (!syncRunning) {
    syncRunning = (async () => {
      try {
        await reconcileStockWithOrders(await fetchCommittedDeviceOrders());
      } catch (error) {
        console.error("Inventory sync failed:", error?.message);
      }
      // Sachets get the same treatment (cancelled / RTO / test orders give stock back),
      // but only once their stock row exists (sql/add_product_sku.sql).
      try {
        await reconcileStockWithOrders(await fetchCommittedDeviceOrders({ sku: SACHET_SKU }), { sku: SACHET_SKU });
      } catch (error) {
        console.error("Sachet inventory sync failed:", error?.message);
      }
    })().finally(() => { syncRunning = null; });
  }
  return syncRunning;
}

export async function getInventory(req, res) {
  try {
    await syncReturnedStock();
    const [data, deviceCounts] = await Promise.all([
      getInventorySummary(),
      getInventoryDeviceCounts(adminId(req)),
    ]);
    // Sold = Revenue's "All-time Devices Sold" (paid) + confirmed COD devices
    // still Payment Pending. Cancelled and RTO orders are excluded from both.
    // Remaining is intentionally derived from the unchanged total stock.
    // The top cards (totals) stay pH meter only, exactly as before sachets existed.
    const meterItems = data.items.filter((item) => item.sku !== SACHET_SKU);
    data.totals.total_stock = meterItems.reduce((sum, item) => sum + Number(item.total_stock || 0), 0);
    data.totals.low_stock_count = meterItems.filter((item) => item.status === "LOW_STOCK").length;
    const committed = deviceCounts.paidSold + deviceCounts.codPending;
    data.totals.paid_sold = deviceCounts.paidSold;
    data.totals.cod_payment_pending = deviceCounts.codPending;
    data.totals.sold = committed;
    data.totals.remaining = Number(data.totals.total_stock || 0) - committed;

    // One set of cards per product for the Inventory page.
    const products = [{
      sku: PH_METER_SKU,
      product_name: meterItems.find((item) => item.sku === PH_METER_SKU)?.product_name || getProduct(PH_METER_SKU).name,
      ...data.totals,
    }];
    const sachetItem = data.items.find((item) => item.sku === SACHET_SKU);
    if (sachetItem) {
      let paid = 0;
      let codPending = 0;
      try {
        const counts = await fetchDeviceCounts({ from: null, to: null, sku: SACHET_SKU });
        paid = Number(counts.devices_sold || 0);
        codPending = Number(counts.cod_pending_devices || 0);
      } catch (error) {
        console.error("Sachet counts failed:", error?.message);
      }
      const sachetCommitted = paid + codPending;
      products.push({
        sku: SACHET_SKU,
        product_name: sachetItem.product_name,
        total_stock: Number(sachetItem.total_stock || 0),
        paid_sold: paid,
        cod_payment_pending: codPending,
        sold: sachetCommitted,
        remaining: Number(sachetItem.total_stock || 0) - sachetCommitted,
        low_stock_count: sachetItem.status === "LOW_STOCK" ? 1 : 0,
        low_stock_threshold: sachetItem.low_stock_threshold,
        status: sachetItem.status,
      });
    }
    data.products = products;
    return res.status(200).json({ success: true, ...data });
  } catch (err) {
    console.error("GET inventory error:", err?.message);
    if (isMissingTableError(err)) {
      return res.status(503).json({
        success: false,
        message: "Inventory tables missing. Run sql/add_inventory.sql",
      });
    }
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
}

export async function getHistory(req, res) {
  try {
    await syncReturnedStock();
    const sku = String(req.query.sku || "").trim() || undefined;
    const limit = Number(req.query.limit);
    const offset = Number(req.query.offset);
    const history = await getInventoryHistory({ sku, limit, offset });
    return res.status(200).json({ success: true, history });
  } catch (err) {
    console.error("GET inventory history error:", err?.message);
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
}

export async function postAddStock(req, res) {
  try {
    const body = req.body || {};
    const quantity = Number(body.quantity);
    const reason = String(body.reason || "").trim();
    const sku = String(body.sku || "").trim() || undefined;

    if (!Number.isInteger(quantity) || quantity <= 0) {
      return res.status(400).json({
        success: false,
        message: "Quantity must be a positive integer",
      });
    }
    if (!reason) {
      return res.status(400).json({
        success: false,
        message: "Reason is required",
      });
    }

    const result = await addStock({
      sku,
      quantity,
      reason,
      adminId: adminId(req),
    });

    return res.status(200).json({
      success: true,
      message: "Stock added successfully",
      inventory: result,
    });
  } catch (err) {
    console.error("POST add stock error:", err?.message);
    if (err?.message === "REASON_REQUIRED") {
      return res.status(400).json({ success: false, message: "Reason is required" });
    }
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
}

export async function postAdjustStock(req, res) {
  try {
    const body = req.body || {};
    const quantityChange = Number(body.quantity_change ?? body.quantityChange);
    const transactionType = String(
      body.transaction_type || body.transactionType || "ADJUSTMENT"
    ).trim();
    const reason = String(body.reason || "").trim();
    const sku = String(body.sku || "").trim() || undefined;

    if (!Number.isInteger(quantityChange) || quantityChange === 0) {
      return res.status(400).json({
        success: false,
        message: "quantity_change must be a non-zero integer",
      });
    }
    if (!reason) {
      return res.status(400).json({
        success: false,
        message: "Reason is required",
      });
    }

    const result = await adjustStock({
      sku,
      quantityChange,
      transactionType,
      reason,
      adminId: adminId(req),
    });

    return res.status(200).json({
      success: true,
      message: "Stock adjusted successfully",
      inventory: result,
    });
  } catch (err) {
    console.error("POST adjust stock error:", err?.message);
    if (err?.message === "INSUFFICIENT_STOCK") {
      return res.status(409).json({
        success: false,
        message: "Adjustment would make stock negative",
      });
    }
    if (err?.message === "INVENTORY_NOT_FOUND") {
      return res.status(404).json({ success: false, message: "Product not found" });
    }
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
}

export async function patchThreshold(req, res) {
  try {
    const sku = String(req.params.sku || "").trim();
    const threshold = Number(req.body?.threshold ?? req.body?.low_stock_threshold);
    if (!sku) {
      return res.status(400).json({ success: false, message: "SKU is required" });
    }
    if (!Number.isInteger(threshold) || threshold < 0) {
      return res.status(400).json({
        success: false,
        message: "Threshold must be a non-negative integer",
      });
    }

    const row = await updateLowStockThreshold({ sku, threshold });
    return res.status(200).json({
      success: true,
      message: "Threshold updated",
      inventory: row,
    });
  } catch (err) {
    console.error("PATCH threshold error:", err?.message);
    if (err?.message === "INVENTORY_NOT_FOUND") {
      return res.status(404).json({ success: false, message: "Product not found" });
    }
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
}

export async function getNotifications(req, res) {
  try {
    const unreadOnly = String(req.query.unread || "").toLowerCase() === "true";
    const data = await listNotifications({ unreadOnly });
    return res.status(200).json({ success: true, ...data });
  } catch (err) {
    console.error("GET notifications error:", err?.message);
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
}

export async function patchNotificationRead(req, res) {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ success: false, message: "Invalid notification id" });
    }
    const row = await markNotificationRead(id);
    if (!row) {
      return res.status(404).json({ success: false, message: "Notification not found" });
    }
    return res.status(200).json({ success: true, notification: row });
  } catch (err) {
    console.error("PATCH notification error:", err?.message);
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
}

export async function patchNotificationsReadAll(req, res) {
  try {
    await markAllNotificationsRead();
    return res.status(200).json({ success: true, message: "All notifications marked read" });
  } catch (err) {
    console.error("PATCH notifications read-all error:", err?.message);
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
}

export async function getPublicStock(req, res) {
  try {
    const { getAvailableStock, DEFAULT_PRODUCT_SKU } = await import(
      "../services/inventoryService.js"
    );
    const available = await getAvailableStock(DEFAULT_PRODUCT_SKU);
    if (available === null) {
      return res.status(200).json({
        success: true,
        sku: DEFAULT_PRODUCT_SKU,
        available: null,
        inventory_configured: false,
      });
    }
    return res.status(200).json({
      success: true,
      sku: DEFAULT_PRODUCT_SKU,
      available,
      inventory_configured: true,
    });
  } catch (err) {
    console.error("GET public stock error:", err?.message);
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
}
