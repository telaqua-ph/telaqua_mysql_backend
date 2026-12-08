import test from "node:test";
import assert from "node:assert/strict";
import { createPrebookLead, validatePrebookLead, updatePrebookLead } from "../services/prebookLeadService.js";

test("pre-book form: name, 10-digit phone, address and a known product are required; email optional", () => {
  assert.ok(validatePrebookLead({ product_id: "do-basic", phone: "9876543210", address: "Bhimavaram, AP 534201" }).error);
  assert.ok(validatePrebookLead({ product_id: "do-basic", customer_name: "Ravi", phone: "9876543210" }).error);
  assert.ok(validatePrebookLead({ product_id: "do-basic", customer_name: "Ravi", phone: "123", address: "Bhimavaram, AP 534201" }).error);
  assert.ok(validatePrebookLead({ product_id: "free-meter", customer_name: "Ravi", phone: "9876543210", address: "Bhimavaram, AP 534201" }).error);
  assert.ok(validatePrebookLead({ product_id: "do-pro", customer_name: "Ravi", phone: "9876543210", email: "bad", address: "Bhimavaram, AP 534201" }).error);
  const ok = validatePrebookLead({ product_id: "PH-PRO", customer_name: " Ravi ", phone: "+91 98765 43210", address: " Bhimavaram, AP 534201 " });
  assert.deepEqual(
    { id: ok.data.product_id, name: ok.data.product_name, who: ok.data.customer_name, phone: ok.data.phone, email: ok.data.email, address: ok.data.address },
    { id: "ph-pro", name: "pH Pro", who: "Ravi", phone: "9876543210", email: null, address: "Bhimavaram, AP 534201" }
  );
});

test("a new enquiry is inserted; the same phone+product within minutes is not duplicated", async () => {
  const calls = [];
  let existing = [];
  const query = async (sql, params) => {
    calls.push(sql.trim().split(/\s+/)[0]);
    if (sql.startsWith("SELECT")) return { rows: existing };
    if (sql.trim().startsWith("INSERT")) return { insertId: 11, rows: [] };
    return { rows: [], rowCount: 1 };
  };
  const data = validatePrebookLead({ product_id: "do-basic", customer_name: "Ravi", phone: "9876543210", address: "Bhimavaram, AP 534201" }).data;
  assert.deepEqual(await createPrebookLead(data, { query }), { id: 11, duplicate: false });
  existing = [{ id: 11 }];
  assert.deepEqual(await createPrebookLead(data, { query }), { id: 11, duplicate: true });
  assert.ok(!calls.slice(-2).includes("INSERT"));
});

test("status must be one of the allowed values", async () => {
  const query = async () => ({ rows: [], rowCount: 1 });
  assert.ok((await updatePrebookLead(1, { status: "won" }, { query })).error);
  assert.deepEqual(await updatePrebookLead(1, { status: "contacted" }, { query }), { updated: 1 });
});

import { bookingNumberFor, confirmPrebookLead, validateBookingInput } from "../services/prebookLeadService.js";

test("booking input: advance needs method, UTR (except cash) and date", () => {
  assert.equal(validateBookingInput({ quantity: 2 }).data.advance_amount, 0);
  assert.match(validateBookingInput({ advance_amount: 500 }).error, /how the advance/);
  assert.match(validateBookingInput({ advance_amount: 500, advance_method: "upi", advance_paid_on: "2026-12-08" }).error, /UTR/);
  assert.equal(validateBookingInput({ advance_amount: 500, advance_method: "cash", advance_paid_on: "2026-12-08" }).data.advance_method, "cash");
  assert.match(validateBookingInput({ quantity: 0 }).error, /Quantity/);
  assert.equal(bookingNumberFor(7), "PB-000007");
});

test("confirming a pre-book lead sets status confirmed with a PB number", async () => {
  const calls = [];
  const query = async (sql, params = []) => {
    calls.push({ sql: sql.replace(/\s+/g, " ").trim(), params });
    if (/SELECT id, status FROM prebook_leads/.test(sql)) return { rows: [{ id: 12, status: "new" }] };
    return { rows: [], rowCount: 1 };
  };
  const result = await confirmPrebookLead(12, { quantity: 1, advance_amount: 1000, advance_method: "upi", advance_ref: "UTR123", advance_paid_on: "2026-12-08" }, { adminId: 3, query });
  assert.equal(result.bookingNumber, "PB-000012");
  const update = calls.find((c) => c.sql.startsWith("UPDATE prebook_leads SET status = 'confirmed'"));
  assert.ok(update);
  assert.equal(update.params[0], "PB-000012");
  assert.equal(update.params.at(-1), 12);
});
