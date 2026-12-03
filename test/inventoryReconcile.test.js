import test from "node:test";
import assert from "node:assert/strict";
import { reconcileStockWithOrders } from "../services/inventoryService.js";

/* Minimal in-memory stand-in for the MySQL pool used by reconcileStockWithOrders. */
function fakeDb({ stock, history, orders }) {
  const state = { stock, history: history.map((h) => ({ ...h })), orders };
  const netFor = (pred) => -state.history.filter(pred).filter((h) => ["SALE", "CANCELLATION", "RETURN"].includes(h.transaction_type))
    .reduce((s, h) => s + h.quantity_change, 0);
  const run = async (sql, params = []) => {
    if (/GROUP BY order_id/.test(sql)) {
      const ids = [...new Set(state.history.map((h) => h.order_id ?? null))];
      return { rows: ids.map((id) => ({ order_id: id, net_units: netFor((h) => (h.order_id ?? null) === id) })) };
    }
    if (/FROM orders o WHERE o.id IN/.test(sql)) {
      return { rows: params.map((id) => state.orders[id] && ({ id, order_number: `TAQ-${id}`, ...state.orders[id] })).filter(Boolean) };
    }
    if (/SELECT \* FROM inventory WHERE sku/.test(sql)) return { rows: [{ id: 1, sku: "telaqua-ph-meter", current_stock: state.stock, low_stock_threshold: 10 }] };
    if (/WHERE order_id = \? AND sku/.test(sql)) return { rows: [{ net_units: netFor((h) => h.order_id === params[0]) }] };
    if (/WHERE order_id IS NULL AND sku/.test(sql)) return { rows: [{ net_units: netFor((h) => h.order_id == null) }] };
    if (/^UPDATE inventory SET current_stock/.test(sql.trim())) { state.stock = params[0]; return { rows: [] }; }
    if (/INSERT INTO inventory_history/.test(sql)) {
      state.history.push({ quantity_change: params[2], transaction_type: params[3], order_id: params[4], reason: params[6] });
      return { rows: [], insertId: state.history.length };
    }
    return { rows: [] };
  };
  return { state, query: run, connect: async () => ({ query: run, release() {} }) };
}

test("history stock is brought to the top card's committed orders", async () => {
  const sale = (id, q = 1) => ({ order_id: id, transaction_type: "SALE", quantity_change: -q });
  const db = fakeDb({
    stock: 90,
    history: [sale(1), sale(2), sale(3), sale(4), sale(5), sale(6, 2), sale(null), { order_id: 2, transaction_type: "RETURN", quantity_change: 1 }],
    orders: {
      1: {},                    // confirmed COD – counted
      2: { is_rto: 1 },         // already given back
      3: { is_rto: 1 },         // RTO – give back
      4: { is_cancelled: 1 },   // cancelled – give back
      5: {},                    // not confirmed – give back
      6: { is_test: 1 },        // test order (2 units) – give back
      7: {},                    // confirmed but never had a SALE line – take 1
    },
  });
  const committed = [{ id: 1, quantity: 1 }, { id: 7, quantity: 1 }];
  const result = await reconcileStockWithOrders(committed, { db });
  // gives back 3,4,5 (1 each) + 6 (2) + deleted (1) = 6 ; takes 1 for order 7
  assert.equal(result.unitsIn, 6);
  assert.equal(result.unitsOut, 1);
  assert.equal(db.state.stock, 95);
  const types = db.state.history.slice(8).map((h) => `${h.order_id}:${h.transaction_type}:${h.quantity_change}`);
  assert.deepEqual(types.sort(), ["3:RETURN:1", "4:CANCELLATION:1", "5:RETURN:1", "6:RETURN:2", "7:SALE:-1", "null:RETURN:1"].sort());
  // running it again changes nothing
  const again = await reconcileStockWithOrders(committed, { db });
  assert.equal(again.changed, 0);
  // order 5 gets confirmed later → stock taken again
  const later = await reconcileStockWithOrders([...committed, { id: 5, quantity: 1 }], { db });
  assert.equal(later.unitsOut, 1);
  assert.equal(db.state.stock, 94);
});
