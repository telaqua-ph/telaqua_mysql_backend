import test from "node:test";
import assert from "node:assert/strict";
import { invoiceDateFor } from "../services/localInvoicePdfService.js";

const placed = "2026-09-07T03:35:00.000Z"; // 7 Sep 2026, 09:05 IST
const downloaded = "2026-12-04T08:39:00.000Z"; // first invoice download

test("pending COD invoice uses the order date, not the download date", () => {
  const order = { payment_mode: "COD", payment_method: "cod", payment_status: "Pending", created_at: placed, payment_date: null, invoice_generated_at: downloaded };
  assert.equal(invoiceDateFor(order), placed);
});

test("collected COD invoice still uses the order date", () => {
  const order = { payment_mode: "COD", payment_status: "Paid", created_at: placed, payment_date: downloaded, invoice_generated_at: downloaded };
  assert.equal(invoiceDateFor(order), placed);
});

test("online paid invoice uses the payment date", () => {
  const paidAt = "2026-09-07T03:40:00.000Z";
  const order = { payment_mode: "Online", payment_method: "upi", payment_status: "Paid", created_at: placed, payment_date: paidAt, invoice_generated_at: downloaded };
  assert.equal(invoiceDateFor(order), paidAt);
});

test("Offline Sold invoice uses Purchased On (IST day)", () => {
  const order = { payment_mode: "COD", payment_status: "Paid", purchased_on: "2026-11-20", created_at: downloaded };
  assert.equal(invoiceDateFor(order), "2026-11-20T00:00:00+05:30");
});

test("older rows without an order date fall back to the stored dates", () => {
  assert.equal(invoiceDateFor({ payment_mode: "COD", invoice_generated_at: downloaded }), downloaded);
});
