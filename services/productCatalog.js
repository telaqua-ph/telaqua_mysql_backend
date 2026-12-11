/**
 * Products sold through website checkout.
 *
 * Every order row carries a `sku` (sql/add_product_sku.sql). Orders created
 * before that column existed, and every pH meter order, use PH_METER_SKU, so
 * the pH meter path behaves exactly as before.
 */

export const PH_METER_SKU = "PHM-001";
export const SACHET_SKU = "PHB-002";

export function normalizeProductSku(value) {
  const sku = String(value || "").trim().toLowerCase();
  if (["phm-001", "telaqua-ph-meter", "tel-aqua-ph-meter"].includes(sku)) return PH_METER_SKU;
  if (["phb-002", "ph-buffer-sachet-3"].includes(sku)) return SACHET_SKU;
  return String(value || "").trim();
}

function positiveNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function catalog(env = process.env) {
  return {
    [PH_METER_SKU]: {
      sku: PH_METER_SKU,
      name: String(env.TELAQUA_PRODUCT_NAME || "").trim() || "Tel-Aqua pH Meter",
      invoiceName: "PH meter",
      orderPrefix: "TAQ",
      hsn: String(env.SWIPE_PRODUCT_HSN || "90314900"),
      gstRate: 18,
      // pH meter price comes from promo codes / PRODUCT_PRICE in orderPricing.js.
      fixedPrice: null,
      usesPromo: true,
      isDevice: true,
      sendCalibrationVideo: true,
      weightGm: null, // TELAQUA_PRODUCT_WEIGHT_GM is read by the shipping code
      stockUnitsPerItem: 1,
      stockUnitLabel: "units",
    },
    [SACHET_SKU]: {
      sku: SACHET_SKU,
      name: "pH Buffer Sachet Set (Pack of 3)",
      invoiceName: "pH Buffer Sachet Set — Pack of 3",
      orderPrefix: "TAS",
      // TODO(confirm with accounts): HSN and GST rate for buffer sachets.
      hsn: String(env.SWIPE_SACHET_HSN || "38220090"),
      gstRate: positiveNumber(env.SACHET_GST_RATE, 18),
      fixedPrice: positiveNumber(env.SACHET_PRICE, 499),
      usesPromo: false,
      isDevice: false,
      sendCalibrationVideo: false,
      weightGm: positiveNumber(env.TELAQUA_SACHET_WEIGHT_GM, null),
      // Stock is counted in single sachets: one ₹499 pack uses 3 sachets,
      // a sales-team add-on uses 1 sachet per unit.
      stockUnitsPerItem: 3,
      stockUnitLabel: "sachets",
    },
  };
}

export function getProduct(sku, env = process.env) {
  const all = catalog(env);
  return all[normalizeProductSku(sku)] || all[PH_METER_SKU];
}

/** Product for an order row (rows without a sku are pH meter orders). */
export function productForOrder(order, env = process.env) {
  return getProduct(order?.sku || PH_METER_SKU, env);
}

export function isSachetOrder(order) {
  return normalizeProductSku(order?.sku) === SACHET_SKU;
}

/**
 * Read the product a checkout request is for.
 * Missing → pH meter (older website builds never send it).
 * Unknown value → error, so a typo can never be sold as a pH meter.
 */
export function parseRequestedSku(body) {
  const raw = body?.sku ?? body?.product_sku ?? body?.product_id;
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return { sku: PH_METER_SKU };
  }
  const value = normalizeProductSku(raw);
  if (value === PH_METER_SKU || value === SACHET_SKU) return { sku: value };
  return { error: "Unknown product" };
}

/**
 * Courier product details for an order. pH meter orders keep the configured
 * defaults untouched; sachet orders use the sachet name, and their own weight
 * when TELAQUA_SACHET_WEIGHT_GM is set (otherwise the configured package weight).
 */
export function shippingProductFor(order, base = {}, env = process.env) {
  if (!isSachetOrder(order)) return base;
  const product = getProduct(SACHET_SKU, env);
  return {
    ...base,
    name: product.name,
    weightGm: product.weightGm || base.weightGm,
    sku: SACHET_SKU,
  };
}

/** Stock units one ordered item uses (pH meter 1, sachet pack 3). */
export function stockUnitsFor(sku, quantity = 1) {
  return Number(quantity) * getProduct(sku).stockUnitsPerItem;
}
