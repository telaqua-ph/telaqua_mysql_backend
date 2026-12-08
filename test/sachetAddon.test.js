import test from "node:test";
import assert from "node:assert/strict";
import { normalizeAddonInput, setSachetAddon, AddonError } from "../services/sachetAddonService.js";
import { productUnits } from "../controllers/dashboardController.js";

test("add-on input: none / free / paid ₹149 with how it was collected", () => {
  assert.deepEqual(normalizeAddonInput({ sachet_addon: "none" }).qty, 0);
  assert.deepEqual(normalizeAddonInput({ sachet_addon: "free", sachet_addon_qty: 2 }), { mode: "free", qty: 2, amount: 0, paymentMethod: null, paymentRef: null });
  assert.equal(normalizeAddonInput({ sachet_addon: "paid", sachet_addon_qty: 2, sachet_addon_payment_method: "upi", sachet_addon_payment_ref: "UTR123" }).amount, 298);
  assert.throws(() => normalizeAddonInput({ sachet_addon: "paid" }), AddonError); // no payment method
  assert.throws(() => normalizeAddonInput({ sachet_addon: "free", sachet_addon_qty: 0 }), AddonError);
  assert.throws(() => normalizeAddonInput({ sachet_addon: "gift" }), AddonError);
});

function fakeDb({ order, stock = 10, shipment = false }) {
  const state = { stock, order: { ...order }, history: [], committed: false };
  const client = {
    async query(sql, params = []) {
      const q = sql.replace(/\s+/g, " ").trim();
      if (/^(BEGIN|ROLLBACK)/.test(q)) return { rows: [] };
      if (q === "COMMIT") { state.committed = true; return { rows: [] }; }
      if (q.startsWith("SELECT id, order_number, sku, order_status, waybill")) return { rows: [state.order] };
      if (q.startsWith("SELECT 1 FROM shipments")) return { rows: shipment ? [{ 1: 1 }] : [] };
      if (q.startsWith("SELECT * FROM inventory WHERE sku")) return { rows: [{ id: 2, sku: params[0], current_stock: state.stock, low_stock_threshold: 1 }] };
      if (q.startsWith("UPDATE inventory SET current_stock")) { state.stock = params[0]; return { rows: [], rowCount: 1 }; }
      if (q.startsWith("INSERT INTO inventory_history")) { state.history.push({ sku: params[1], change: params[2], type: params[3], order_id: params[4], order_number: params[5], reason: params[6] }); return { rows: [] }; }
      if (q.startsWith("UPDATE orders SET sachet_addon")) { Object.assign(state.order, { sachet_addon: params[0], sachet_addon_qty: params[1], sachet_addon_amount: params[2] }); return { rows: [], rowCount: 1 }; }
      if (q.startsWith("UPDATE inventory SET low_stock") || q.startsWith("UPDATE inventory SET out_of_stock") || q.includes("admin_notifications")) return { rows: [], rowCount: 1, insertId: 1 };
      return { rows: [], rowCount: 0 };
    },
    release() {},
  };
  return { state, db: { connect: async () => client } };
}

const meterOrder = { id: 7, order_number: "TAQ-001640", sku: "telaqua-ph-meter", order_status: "Confirmed", waybill: null, sachet_addon: "none", sachet_addon_qty: 0 };

test("adding a free sachet takes 1 from sachet stock only, linked to the meter order", async () => {
  const { state, db } = fakeDb({ order: meterOrder, stock: 10 });
  const out = await setSachetAddon({ orderId: 7, input: normalizeAddonInput({ sachet_addon: "free" }), adminId: 3 }, { db });
  assert.equal(state.stock, 9);
  assert.equal(out.stock_change, -1);
  assert.deepEqual(state.history.map((h) => [h.sku, h.change, h.type, h.order_id, h.order_number]), [["ph-buffer-sachet-3", -1, "SALE", 7, null]]);
  assert.match(state.history[0].reason, /Free sachet add-on with TAQ-001640/);
  assert.equal(state.committed, true);
});

test("changing 2 paid → none gives both packs back", async () => {
  const { state, db } = fakeDb({ order: { ...meterOrder, sachet_addon: "paid", sachet_addon_qty: 2 }, stock: 5 });
  await setSachetAddon({ orderId: 7, input: normalizeAddonInput({ sachet_addon: "none" }) }, { db });
  assert.equal(state.stock, 7);
  assert.equal(state.history[0].type, "RETURN");
  assert.equal(state.order.sachet_addon_qty, 0);
});

test("blocked after the courier is booked, on sachet orders, and when stock is short", async () => {
  await assert.rejects(setSachetAddon({ orderId: 7, input: normalizeAddonInput({ sachet_addon: "free" }) }, { db: fakeDb({ order: meterOrder, shipment: true }).db }), /courier is already booked/);
  await assert.rejects(setSachetAddon({ orderId: 7, input: normalizeAddonInput({ sachet_addon: "free" }) }, { db: fakeDb({ order: { ...meterOrder, sku: "ph-buffer-sachet-3" } }).db }), /already a sachet order/);
  await assert.rejects(setSachetAddon({ orderId: 7, input: normalizeAddonInput({ sachet_addon: "free", sachet_addon_qty: 3 }) }, { db: fakeDb({ order: meterOrder, stock: 2 }).db }), /only 2 sachets left/);
});

test("sachet counts include add-on packs; pH meter counts are unchanged", () => {
  const cols = new Set(["quantity", "sku", "sachet_addon_qty"]);
  const sachet = productUnits(cols, "o", "ph-buffer-sachet-3");
  assert.match(sachet.quantityExpr, /quantity, 0\) \* 3/); // a pack is 3 sachets
  assert.match(sachet.quantityExpr, /sachet_addon_qty/);   // + 1 per add-on sachet
  assert.match(sachet.filter, /OR COALESCE\(o\.sachet_addon_qty, 0\) > 0/);
  const meter = productUnits(cols, "o", "telaqua-ph-meter");
  assert.equal(meter.quantityExpr, "COALESCE(o.quantity, 0)");
  assert.doesNotMatch(meter.filter, /addon/);
});

import { deductStockForSale } from "../services/inventoryService.js";
import { stockUnitsFor } from "../services/productCatalog.js";

test("stock units: pH meter 1 per item, sachet pack 3 single sachets", () => {
  assert.equal(stockUnitsFor("telaqua-ph-meter", 2), 2);
  assert.equal(stockUnitsFor("ph-buffer-sachet-3", 2), 6);
});

test("a website order for 1 sachet pack takes 3 sachets from stock; a pH meter takes 1", async () => {
  for (const [sku, expected] of [["ph-buffer-sachet-3", 297], ["telaqua-ph-meter", 299]]) {
    let stock = 300;
    const history = [];
    const client = {
      async query(sql, params = []) {
        const q = sql.replace(/\s+/g, " ").trim();
        if (q.startsWith("SELECT id, sku FROM inventory_history")) return { rows: [] };
        if (q.startsWith("SELECT * FROM inventory WHERE sku")) return { rows: [{ id: 1, sku: params[0], current_stock: stock, low_stock_threshold: 1 }] };
        if (q.startsWith("UPDATE inventory SET current_stock")) { stock = params[0]; return { rows: [] }; }
        if (q.startsWith("INSERT INTO inventory_history")) { history.push(params[2]); return { rows: [] }; }
        return { rows: [], rowCount: 1 };
      },
    };
    const out = await deductStockForSale(client, { orderId: 9, orderNumber: "X", quantity: 1, sku });
    assert.equal(out.status, "deducted");
    assert.equal(stock, expected);
    assert.equal(history[0], -(300 - expected));
  }
});
