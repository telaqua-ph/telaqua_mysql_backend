import test from "node:test";
import assert from "node:assert/strict";
import {
  PH_METER_SKU,
  SACHET_SKU,
  parseRequestedSku,
  productForOrder,
  shippingProductFor,
} from "../services/productCatalog.js";
import { nextOrderNumber } from "../services/orderNumber.js";
import { resolveOrderPricing } from "../services/orderPricing.js";
import { productSkuFilter } from "../controllers/dashboardController.js";

test("checkout without a sku is a pH meter order; unknown sku is refused", () => {
  assert.deepEqual(parseRequestedSku({}), { sku: PH_METER_SKU });
  assert.deepEqual(parseRequestedSku({ sku: SACHET_SKU }), { sku: SACHET_SKU });
  assert.ok(parseRequestedSku({ sku: "free-meter" }).error);
});

test("old and new product identifiers resolve to the correct new SKU", () => {
  for (const sku of ["telaqua-ph-meter", "tel-aqua-ph-meter", "PHM-001", "phm-001"]) {
    assert.deepEqual(parseRequestedSku({ sku }), { sku: PH_METER_SKU });
  }
  for (const sku of ["ph-buffer-sachet-3", "PHB-002", "phb-002"]) {
    assert.deepEqual(parseRequestedSku({ sku }), { sku: SACHET_SKU });
  }
  assert.equal(productForOrder({ sku: "ph-buffer-sachet-3" }).sku, SACHET_SKU);
});

test("pH meter order numbers stay TAQ-<id>", async () => {
  const query = async () => { throw new Error("must not touch the database"); };
  assert.equal(await nextOrderNumber({ orderId: 1333, sku: PH_METER_SKU }, { query }), "TAQ-001333");
});

test("sachet order numbers come from their own counter", async () => {
  let next = 0;
  const query = async () => ({ insertId: ++next, rows: [] });
  assert.equal(await nextOrderNumber({ orderId: 1400, sku: SACHET_SKU }, { query }), "TAS-000001");
  assert.equal(await nextOrderNumber({ orderId: 1401, sku: SACHET_SKU }, { query }), "TAS-000002");
});

test("asking twice for the same sachet order reuses its number", async () => {
  const query = async (sql) => {
    if (sql.startsWith("INSERT")) { const e = new Error("dup"); e.code = "ER_DUP_ENTRY"; throw e; }
    return { rows: [{ seq: 9 }] };
  };
  assert.equal(await nextOrderNumber({ orderId: 1402, sku: SACHET_SKU }, { query }), "TAS-000009");
});

test("sachets are always ₹499 each, online or COD, coupons ignored", async () => {
  for (const prepaid of [true, false]) {
    const p = await resolveOrderPricing({ sku: SACHET_SKU, quantity: 3, promo_code: "POND40" }, { prepaid });
    assert.equal(p.unit_price, 499);
    assert.equal(p.total_amount, 1497);
    assert.equal(p.promo_code, null);
    assert.equal(p.discount_amount, 0);
  }
});

test("device counts are pH meter only; sachet counts need the sku column", () => {
  assert.equal(productSkuFilter(new Set(), "o"), "");
  assert.equal(productSkuFilter(new Set(), "o", SACHET_SKU), "AND FALSE");
  assert.match(productSkuFilter(new Set(["sku"]), "o"), /= 'PHM-001'$/);
  assert.match(productSkuFilter(new Set(["sku"]), "o", SACHET_SKU), /= 'PHB-002'$/);
});

test("invoices and couriers use the sachet name only for sachet orders", () => {
  assert.equal(productForOrder({}).orderPrefix, "TAQ");
  assert.match(productForOrder({ sku: SACHET_SKU }).invoiceName, /pH Buffer Sachet Set/);
  const base = { name: "Tel-Aqua pH Meter", weightGm: 300 };
  assert.equal(shippingProductFor({}, base), base);
  assert.equal(shippingProductFor({ sku: SACHET_SKU }, base).name, "pH Buffer Sachet Set (Pack of 3)");
});
