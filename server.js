/**
 * server.js
 *
 * Entry point — loads env and starts the Express server.
 * Hostinger requires listening on 0.0.0.0 and process.env.PORT.
 */

import "dotenv/config";
import app from "./app.js";
import { isDatabaseConfigured } from "./config/db.js";
import { buildIdentity } from "./lib/buildIdentity.js";
import { startLogisticsTrackingSync, stopLogisticsTrackingSync } from "./services/logisticsSyncService.js";
import { startShipwayTrackingSync, stopShipwayTrackingSync } from "./services/shipwayTrackingSyncService.js";
import { startIndiaPostTrackingSync, stopIndiaPostTrackingSync } from "./services/indiaPostShipmentService.js";
import { startCheckoutReminderSync, stopCheckoutReminderSync } from "./services/checkoutReminderService.js";
import { startPincodeGeocodeSync, stopPincodeGeocodeSync } from "./services/pincodeGeocodeService.js";
import { startOrderPushWorker, stopOrderPushWorker } from "./services/orderPushWorker.js";
import { backfillCodOrderSales } from "./services/inventoryService.js";
import { isWebPushConfigured } from "./services/webPushConfig.js";

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || "0.0.0.0";

function logSafeStartupInfo() {
  let identity = { commit: null, sourceFingerprint: null };
  try {
    identity = buildIdentity();
  } catch {
    /* Fingerprint is best-effort; do not block startup. */
  }
  console.log("Startup:", {
    node: process.version,
    env: process.env.NODE_ENV || "development",
    host: HOST,
    port: PORT,
    databaseConfigured: isDatabaseConfigured(),
    jwtConfigured: Boolean(process.env.JWT_SECRET),
    razorpayConfigured: Boolean(
      process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET
    ),
    delhiveryConfigured: Boolean(process.env.DELHIVERY_API_TOKEN),
    delhiveryEnv: process.env.DELHIVERY_ENV || "(not set)",
    webPushConfigured: isWebPushConfigured(),
    commit: identity.commit,
    sourceFingerprint: identity.sourceFingerprint,
  });
}

let server;

try {
  logSafeStartupInfo();

  server = app.listen(PORT, HOST, () => {
    console.log(`Tel-Aqua API running on http://${HOST}:${PORT}`);
    startLogisticsTrackingSync();
    // Separate Shipway worker; it only starts when SHIPWAY_TRACKING_SYNC_ENABLED=true.
    startShipwayTrackingSync();
    // India Post tracking: only runs when INDIA_POST_USERNAME is set.
    startIndiaPostTrackingSync();
    startCheckoutReminderSync();
    // Farmer Intel Map: add coordinates for new order pincodes (every 15 min).
    startPincodeGeocodeSync();
    startOrderPushWorker();
    // Existing confirmed COD orders were never written to inventory history.
    if (process.env.TELAQUA_SANDBOX !== "true") {
      backfillCodOrderSales().catch((error) => {
        console.error("COD inventory backfill error:", error?.message || error);
      });
    }
    // Sale source must come from the explicit order record. Do not infer or
    // rewrite historical COD payment/source fields when the server starts.
  });

  server.on("error", (err) => {
    console.error("HTTP server error:", {
      code: err?.code,
      message: err?.message,
    });
    process.exit(1);
  });
} catch (err) {
  console.error("Failed to start Tel-Aqua API:", {
    message: err?.message,
    name: err?.name,
  });
  process.exit(1);
}

function shutdown(signal) {
  console.log(`Received ${signal}, shutting down...`);
  stopLogisticsTrackingSync();
  stopShipwayTrackingSync();
  stopIndiaPostTrackingSync();
  stopCheckoutReminderSync();
  stopPincodeGeocodeSync();
  stopOrderPushWorker();
  if (!server) {
    process.exit(0);
    return;
  }

  server.close(() => {
    console.log("HTTP server closed");
    process.exit(0);
  });

  setTimeout(() => {
    console.error("Forced shutdown after timeout");
    process.exit(1);
  }, 10000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

process.on("uncaughtException", (err) => {
  console.error("Uncaught exception:", {
    message: err?.message,
    name: err?.name,
  });
  process.exit(1);
});

process.on("unhandledRejection", (reason) => {
  console.error("Unhandled rejection:", {
    message: reason?.message || String(reason),
  });
});
