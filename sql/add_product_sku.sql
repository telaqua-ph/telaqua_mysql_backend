-- Sachet orders (7 Dec 2026). Additive only: nothing is dropped or rewritten.
-- Run with: npm run migrate:product-sku   (or paste into phpMyAdmin)
-- Test on a copy of the database first.

-- 1) Which product each order is for. Every existing order is a pH meter order.
ALTER TABLE orders
  ADD COLUMN sku VARCHAR(64) NOT NULL DEFAULT 'telaqua-ph-meter';
CREATE INDEX idx_orders_sku ON orders (sku);

-- 2) Separate running number for sachet orders: TAS-000001, TAS-000002, …
CREATE TABLE IF NOT EXISTS order_sequence_tas (
  seq INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  order_id INT NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_order_sequence_tas_order (order_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 3) Sachet stock row (starts at 0 — add stock from Admin → Inventory).
INSERT IGNORE INTO inventory (sku, product_name, current_stock, low_stock_threshold)
VALUES ('ph-buffer-sachet-3', 'pH Buffer Sachet Set (Pack of 3)', 0, 50);

-- 4) Pre-book leads (DO Basic, DO Pro, pH Pro) — separate from checkout leads.
CREATE TABLE IF NOT EXISTS prebook_leads (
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
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 5) Sachet add-on given by the sales team with a pH meter order (free or ₹149 collected by sales).
ALTER TABLE orders
  ADD COLUMN sachet_addon VARCHAR(10) NOT NULL DEFAULT 'none',
  ADD COLUMN sachet_addon_qty INT NOT NULL DEFAULT 0,
  ADD COLUMN sachet_addon_amount DECIMAL(10,2) NOT NULL DEFAULT 0,
  ADD COLUMN sachet_addon_payment_method VARCHAR(30) NULL,
  ADD COLUMN sachet_addon_payment_ref VARCHAR(100) NULL,
  ADD COLUMN sachet_addon_updated_by INT NULL,
  ADD COLUMN sachet_addon_updated_at DATETIME NULL;

-- 6) ONE TIME ONLY: count sachet stock in single sachets (1 pack = 3 sachets).
--    The npm script runs this once automatically. If pasting by hand, run it only once.
-- UPDATE inventory_history SET quantity_change = quantity_change * 3, previous_stock = previous_stock * 3, new_stock = new_stock * 3 WHERE sku = 'ph-buffer-sachet-3';
-- UPDATE inventory SET current_stock = current_stock * 3, low_stock_threshold = low_stock_threshold * 3, product_name = 'pH Buffer Sachets (single)' WHERE sku = 'ph-buffer-sachet-3';

-- 7) Mixed cart: TAS number of the sachet packs bought with a pH meter.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS sachet_addon_number VARCHAR(20) NULL;
