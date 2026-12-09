import assert from "node:assert/strict";
import test from "node:test";

const {
  normalizePaymentReference,
  normalizeManualMethod,
  manualAdvanceSplit,
  normalizeAdvancePaidOn,
  isUnpaidOnlineLead,
  confirmOnlineLead,
  confirmCodLead,
} = await import("../services/leadConfirmation.js");
const { matchActivityRoute } = await import("../services/adminActivityLog.js");

test("payment reference: UTR and UPI ids accepted, junk rejected", () => {
  assert.equal(normalizePaymentReference(" 6320 8210 6728 "), "632082106728");
  assert.equal(normalizePaymentReference("vamsi@okaxis"), "vamsi@okaxis");
  assert.throws(() => normalizePaymentReference("12"), /transaction ID/);
  assert.throws(() => normalizePaymentReference("abc<script>"), /transaction ID/);
  assert.throws(() => normalizePaymentReference(""), /transaction ID/);
});

test("payment method defaults to UPI", () => {
  assert.equal(normalizeManualMethod("BANK_TRANSFER"), "bank_transfer");
  assert.equal(normalizeManualMethod("cash"), "upi");
  assert.equal(normalizeManualMethod(undefined), "upi");
});

test("lead confirmation accepts a past payment-received date and rejects future dates", () => {
  assert.deepEqual(normalizeAdvancePaidOn("2026-11-23", "2026-11-24"), {
    paidOn: "2026-11-23", verifiedAt: "2026-11-23 06:30:00",
  });
  assert.throws(() => normalizeAdvancePaidOn("2026-11-25", "2026-11-24"), /cannot be in the future/);
});

test("₹199 per unit is deducted from the total, max 3 units", () => {
  assert.deepEqual(manualAdvanceSplit(1799, 1), { total: 1799, advance: 199, due: 1600 });
  assert.deepEqual(manualAdvanceSplit(3598, 2), { total: 3598, advance: 398, due: 3200 });
  assert.deepEqual(manualAdvanceSplit(7196, 4), { total: 7196, advance: 597, due: 6599 });
});

test("only unpaid non-COD orders are online leads", () => {
  assert.equal(isUnpaidOnlineLead({ payment_mode: "razorpay", payment_status: "Pending" }), true);
  assert.equal(isUnpaidOnlineLead({ payment_mode: "razorpay", payment_status: "Failed" }), true);
  assert.equal(isUnpaidOnlineLead({ payment_mode: "razorpay", payment_status: "Paid" }), false);
  assert.equal(isUnpaidOnlineLead({ payment_mode: "cod", payment_status: "Pending" }), false);
});

test("checkout-lead details are cleaned like a website COD order (no undefined values)", async () => {
  const { normalizeLeadOrderData } = await import("../services/leadConfirmation.js");
  const { orderData, missing } = normalizeLeadOrderData({
    checkout_session_id: "abc", customer_name: "Bale suvarna raju", phone: "9885303323", email: "",
    address: "Chataparru Road, Near Indian Petrol Bunk", village: "Eluru", city: "Eluru", state: "Andhra Pradesh",
    pincode: "534001", quantity: 1, promo_code: "TA40",
  });
  assert.deepEqual(missing, []);
  assert.equal(orderData.email, "9885303323@guest.tel-aqua.in");
  assert.equal(orderData.whatsapp_consent_at, null);
  assert.equal(orderData.whatsapp_updates_consent, false);
  assert.equal(orderData.address, "Chataparru Road, Near Indian Petrol Bunk, Eluru");
  assert.ok(Object.values(orderData).every((v) => v !== undefined));

  const empty = normalizeLeadOrderData({ customer_name: "Kaushal kumar", phone: "7004759928" });
  assert.deepEqual(empty.missing, ["address", "city", "state", "6-digit pincode"]);
});

test("activity log records lead confirmation", () => {
  assert.equal(matchActivityRoute("POST", "/orders/leads/confirm").action, "lead_confirmed");
});

/** Fake DB for the online-lead flow. */
function fakeDb({ order, lead, usedRef = false, stock = 50 }) {
  const calls = [];
  const handle = async (sql, params = []) => {
    const s = sql.replace(/\s+/g, " ").trim();
    calls.push({ sql: s, params });
    if (s.startsWith("SELECT order_number FROM orders WHERE cod_advance_razorpay_payment_id")) return { rows: usedRef ? [{ order_number: "TAQ-000001" }] : [] };
    if (s.startsWith("SELECT id FROM cod_advance_payments WHERE razorpay_payment_id")) return { rows: [] };
    if (s.startsWith("SELECT * FROM orders WHERE id")) return { rows: order ? [order] : [] };
    if (s.startsWith("SELECT * FROM checkout_leads")) return { rows: lead ? [lead] : [] };
    if (s.startsWith("INSERT INTO orders")) return { insertId: 1600, rows: [] };
    if (s.startsWith("INSERT INTO order_sequence_tas")) return { insertId: 42, rows: [] };
    if (s.startsWith("SELECT id FROM inventory_history")) return { rows: [] };
    if (s.startsWith("SELECT * FROM inventory WHERE sku")) return { rows: [{ id: 1, sku: "telaqua-ph-meter", current_stock: stock, low_stock_threshold: 5 }] };
    return { rows: [], rowCount: 1 };
  };
  return { calls, query: handle, async connect() { return { query: handle, release() {} }; } };
}

const onlineOrder = { id: 1551, order_number: "TAQ-001551", payment_mode: "razorpay", payment_status: "Failed", final_total: "1799.00", quantity: 1, customer_name: "P sri sandeep", phone: "9999999999" };

test("online lead becomes a COD order with ₹199 paid and ₹1600 due, stock deducted", async () => {
  const db = fakeDb({ order: onlineOrder });
  let afterArgs = null;
  const result = await confirmOnlineLead(1551, { reference: "632082106728", actorId: 3 }, { db, after: (a) => { afterArgs = a; } });
  assert.deepEqual([result.advance, result.due, result.orderNumber], [199, 1600, "TAQ-001551"]);
  const update = db.calls.find((c) => c.sql.startsWith("UPDATE orders SET payment_mode = 'cod'"));
  assert.deepEqual(update.params, [199, "632082106728", null, 1600, 1551]);
  assert.ok(db.calls.some((c) => c.sql.startsWith("UPDATE inventory SET current_stock") && c.params[0] === 49));
  assert.ok(db.calls.some((c) => c.sql.startsWith("INSERT INTO cod_payment_audit_log") && c.params[1] === 3));
  assert.equal(afterArgs.orderNumber, "TAQ-001551");
});

test("refuses a reused reference, a paid order, and no stock", async () => {
  await assert.rejects(confirmOnlineLead(1551, { reference: "632082106728" }, { db: fakeDb({ order: onlineOrder, usedRef: true }), after() {} }), /already recorded on order TAQ-000001/);
  await assert.rejects(confirmOnlineLead(1551, { reference: "632082106728" }, { db: fakeDb({ order: { ...onlineOrder, payment_status: "Paid" } }), after() {} }), /not an unpaid online lead/);
  await assert.rejects(confirmOnlineLead(1551, { reference: "632082106728" }, { db: fakeDb({ order: onlineOrder, stock: 0 }), after() {} }), /Not enough stock/);
});

test("COD lead rejects unknown source and bad ids before touching the database", async () => {
  await assert.rejects(confirmCodLead(5, { source: "other", reference: "632082106728" }, { db: fakeDb({}) }), /Unknown lead type/);
  await assert.rejects(confirmCodLead("x", { reference: "632082106728" }, { db: fakeDb({}) }), /Invalid lead/);
});

test("sachet checkout lead creates a TAS order and deducts three sachets per pack", async () => {
  const lead = { product_id: "ph-buffer-sachet-3", final_amount: 499, customer_name: "Test", phone: "9876543210", address: "Test Road", city: "Hyderabad", state: "Telangana", pincode: "500001", quantity: 1 };
  const db = fakeDb({ lead });
  let afterArgs;
  const result = await confirmCodLead(5, { source: "checkout_lead", reference: "TEST1234" }, { db, after: (args) => { afterArgs = args; } });
  assert.deepEqual([result.orderNumber, result.total, result.advance, result.due], ["TAS-000042", 499, 199, 300]);
  assert.ok(db.calls.some(c => c.sql.startsWith("UPDATE orders SET sku") && c.params[0] === "ph-buffer-sachet-3"));
  assert.ok(db.calls.some(c => c.sql.startsWith("SELECT * FROM inventory WHERE sku") && c.params[0] === "ph-buffer-sachet-3"));
  assert.ok(db.calls.some(c => c.sql.startsWith("UPDATE inventory SET current_stock") && c.params[0] === 47));
  assert.equal(afterArgs.sku, "ph-buffer-sachet-3");
});

test("existing unpaid sachet order keeps its TAS number and deducts sachet stock", async () => {
  const db = fakeDb({ order: { ...onlineOrder, sku: "ph-buffer-sachet-3", order_number: "TAS-000010", final_total: 499 } });
  const result = await confirmOnlineLead(1551, { reference: "TEST1234" }, { db, after() {} });
  assert.equal(result.orderNumber, "TAS-000010");
  assert.ok(db.calls.some(c => c.sql.startsWith("SELECT * FROM inventory WHERE sku") && c.params[0] === "ph-buffer-sachet-3"));
  assert.ok(db.calls.some(c => c.sql.startsWith("UPDATE inventory SET current_stock") && c.params[0] === 47));
});
