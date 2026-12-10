/**
 * Pre-book leads (DO Basic, DO Pro, pH Pro). Kept in their own table so they
 * never mix with checkout leads and can never be "confirmed" into a pH meter order.
 */
import { query as defaultQuery } from "../config/db.js";

export const PREBOOK_PRODUCTS = {
  "do-basic": "DO Basic",
  "do-pro": "DO Pro",
  "ph-pro": "pH Pro",
};
export const PREBOOK_STATUSES = ["new", "contacted", "confirmed", "converted", "not_interested"];
export const BOOKING_PAYMENT_METHODS = ["upi", "cash", "bank_transfer", "payment_link", "other"];

/** Booking columns added after the table first shipped (confirm booking). */
export const PREBOOK_BOOKING_COLUMNS = [
  ["booking_number", "VARCHAR(20) NULL"],
  ["expected_price", "DECIMAL(10,2) NULL"],
  ["quantity", "INT UNSIGNED NOT NULL DEFAULT 1"],
  ["advance_amount", "DECIMAL(10,2) NOT NULL DEFAULT 0"],
  ["advance_method", "VARCHAR(30) NULL"],
  ["advance_ref", "VARCHAR(120) NULL"],
  ["advance_paid_on", "DATE NULL"],
  ["confirmed_by", "INT UNSIGNED NULL"],
  ["confirmed_at", "TIMESTAMP NULL"],
];

const CREATE_SQL = `CREATE TABLE IF NOT EXISTS prebook_leads (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  product_id VARCHAR(40) NOT NULL,
  product_name VARCHAR(100) NOT NULL,
  customer_name VARCHAR(120) NOT NULL,
  phone VARCHAR(15) NOT NULL,
  email VARCHAR(160) NULL,
  address TEXT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'new',
  notes TEXT NULL,
  source_url VARCHAR(500) NULL,
  utm_source VARCHAR(120) NULL,
  utm_campaign VARCHAR(160) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY idx_prebook_product (product_id),
  KEY idx_prebook_created (created_at),
  KEY idx_prebook_phone (phone)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`;

let ensured = null;
export function ensurePrebookTable({ query = defaultQuery } = {}) {
  if (!ensured) {
    ensured = (async () => {
      await query(CREATE_SQL);
      const { rows } = await query("SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'prebook_leads'");
      const existing = new Set(rows.map((row) => row.COLUMN_NAME || row.column_name));
      for (const [column, definition] of PREBOOK_BOOKING_COLUMNS) {
        if (!existing.has(column)) await query(`ALTER TABLE prebook_leads ADD COLUMN ${column} ${definition}`);
      }
    })().catch((error) => { ensured = null; throw error; });
  }
  return ensured;
}
export { CREATE_SQL as PREBOOK_CREATE_SQL };

const clean = (value, max) => (typeof value === "string" ? value.trim().slice(0, max) : "");

export function validatePrebookLead(body) {
  if (!body || typeof body !== "object") return { error: "Invalid request" };
  const product_id = clean(body.product_id, 40).toLowerCase();
  if (!PREBOOK_PRODUCTS[product_id]) return { error: "Unknown product" };
  const customer_name = clean(body.customer_name ?? body.name, 120);
  if (!customer_name) return { error: "Name is required" };
  const phone = String(body.phone ?? "").replace(/\D/g, "").slice(-10);
  if (!/^\d{10}$/.test(phone)) return { error: "Phone number must have 10 digits" };
  const address = clean(body.address, 500);
  if (address.length < 10) return { error: "Address is required" };
  const email = clean(body.email, 160);
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { error: "Email is not valid" };
  return {
    data: {
      product_id,
      product_name: PREBOOK_PRODUCTS[product_id],
      customer_name,
      phone,
      email: email || null,
      address,
      source_url: clean(body.source_url ?? body.checkout_url, 500) || null,
      utm_source: clean(body.utm_source, 120) || null,
      utm_campaign: clean(body.utm_campaign, 160) || null,
    },
  };
}

/** Same phone + product within 10 minutes = the same enquiry (double click / resubmit). */
export async function createPrebookLead(data, { query = defaultQuery } = {}) {
  await ensurePrebookTable({ query });
  const { rows } = await query(
    `SELECT id FROM prebook_leads
     WHERE phone = ? AND product_id = ? AND created_at >= DATE_SUB(NOW(), INTERVAL 10 MINUTE)
     ORDER BY id DESC LIMIT 1`,
    [data.phone, data.product_id]
  );
  if (rows[0]) {
    await query(
      `UPDATE prebook_leads SET customer_name = ?, email = COALESCE(?, email), address = COALESCE(?, address) WHERE id = ?`,
      [data.customer_name, data.email, data.address, rows[0].id]
    );
    return { id: rows[0].id, duplicate: true };
  }
  const inserted = await query(
    `INSERT INTO prebook_leads
       (product_id, product_name, customer_name, phone, email, address, source_url, utm_source, utm_campaign)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [data.product_id, data.product_name, data.customer_name, data.phone, data.email,
      data.address, data.source_url, data.utm_source, data.utm_campaign]
  );
  return { id: inserted.insertId, duplicate: false };
}

export async function listPrebookLeads({ productId = "", status = "" } = {}, { query = defaultQuery } = {}) {
  await ensurePrebookTable({ query });
  const where = [];
  const params = [];
  if (PREBOOK_PRODUCTS[productId]) { where.push("product_id = ?"); params.push(productId); }
  if (PREBOOK_STATUSES.includes(status)) { where.push("status = ?"); params.push(status); }
  const { rows } = await query(
    `SELECT * FROM prebook_leads ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
     ORDER BY created_at DESC, id DESC LIMIT 1000`,
    params
  );
  return rows;
}

export async function updatePrebookLead(id, { status, notes }, { query = defaultQuery } = {}) {
  const leadId = Number(id);
  if (!Number.isInteger(leadId) || leadId <= 0) return { error: "Invalid lead" };
  const sets = [];
  const params = [];
  if (status !== undefined) {
    if (!PREBOOK_STATUSES.includes(status)) return { error: "Invalid status" };
    sets.push("status = ?"); params.push(status);
  }
  if (notes !== undefined) { sets.push("notes = ?"); params.push(clean(String(notes), 2000) || null); }
  if (!sets.length) return { error: "Nothing to update" };
  await ensurePrebookTable({ query });
  const result = await query(`UPDATE prebook_leads SET ${sets.join(", ")} WHERE id = ?`, [...params, leadId]);
  return { updated: Number(result?.rowCount ?? 0) };
}

export const bookingNumberFor = (id) => `PB-${String(id).padStart(6, "0")}`;

/**
 * Sales confirms a pre-booking: the customer agreed to buy when the product
 * launches. Optional advance (amount, method, reference). No order, no stock.
 */
export function validateBookingInput(body = {}) {
  const quantity = Number(body.quantity ?? 1);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 50) return { error: "Quantity must be 1–50" };
  const expected = body.expected_price === "" || body.expected_price == null ? null : Number(body.expected_price);
  if (expected !== null && (!Number.isFinite(expected) || expected < 0 || expected > 1000000)) return { error: "Expected price is not valid" };
  const advance = body.advance_amount === "" || body.advance_amount == null ? 0 : Number(body.advance_amount);
  if (!Number.isFinite(advance) || advance < 0 || advance > 1000000) return { error: "Advance amount is not valid" };
  let method = null, ref = null, paidOn = null;
  if (advance > 0) {
    method = String(body.advance_method || "").toLowerCase();
    if (!BOOKING_PAYMENT_METHODS.includes(method)) return { error: "Choose how the advance was paid" };
    ref = clean(String(body.advance_ref ?? ""), 120) || null;
    if (method !== "cash" && !ref) return { error: "Enter the transaction ID / UTR for the advance" };
    paidOn = String(body.advance_paid_on || "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(paidOn)) return { error: "Enter the advance payment date" };
  }
  const notes = body.notes === undefined ? undefined : (clean(String(body.notes), 2000) || null);
  return { data: { quantity, expected_price: expected, advance_amount: advance, advance_method: method, advance_ref: ref, advance_paid_on: paidOn, notes } };
}

export async function confirmPrebookLead(id, body, { adminId = null, query = defaultQuery } = {}) {
  const leadId = Number(id);
  if (!Number.isInteger(leadId) || leadId <= 0) return { error: "Invalid lead" };
  const v = validateBookingInput(body);
  if (v.error) return { error: v.error };
  await ensurePrebookTable({ query });
  const { rows } = await query(`SELECT id, status FROM prebook_leads WHERE id = ? LIMIT 1`, [leadId]);
  if (!rows[0]) return { notFound: true };
  if (rows[0].status === "converted") return { error: "This booking was already converted to an order" };
  const d = v.data;
  const bookingNumber = bookingNumberFor(leadId);
  await query(
    `UPDATE prebook_leads
     SET status = 'confirmed', booking_number = ?, quantity = ?, expected_price = ?,
         advance_amount = ?, advance_method = ?, advance_ref = ?, advance_paid_on = ?,
         notes = COALESCE(?, notes), confirmed_by = ?, confirmed_at = COALESCE(confirmed_at, UTC_TIMESTAMP())
     WHERE id = ?`,
    [bookingNumber, d.quantity, d.expected_price, d.advance_amount, d.advance_method, d.advance_ref,
      d.advance_paid_on, d.notes ?? null, adminId, leadId]
  );
  return { bookingNumber, ...d };
}

export async function deletePrebookLead(id, { query = defaultQuery } = {}) {
  const leadId = Number(id);
  if (!Number.isInteger(leadId) || leadId <= 0) return 0;
  await ensurePrebookTable({ query });
  const result = await query(`DELETE FROM prebook_leads WHERE id = ?`, [leadId]);
  return Number(result?.rowCount ?? 0);
}
