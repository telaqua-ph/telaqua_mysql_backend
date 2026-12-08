/**
 * Additive migration for sachet orders on live Hostinger MySQL.
 *  - orders.sku (default 'telaqua-ph-meter', so every existing order stays a pH meter order)
 *  - order_sequence_tas (TAS-000001… numbering)
 *  - inventory row for ph-buffer-sachet-3 (stock 0)
 *  - prebook_leads table (Admin → Prebook Leads)
 *  - orders.sachet_addon* columns (sales team sachet add-on)
 * Inspects information_schema first; safe to run more than once. Never drops anything.
 *
 * Usage: npm run migrate:product-sku
 */
import "dotenv/config";
import { pool } from "../config/db.js";
import { PREBOOK_BOOKING_COLUMNS, PREBOOK_CREATE_SQL } from "../services/prebookLeadService.js";

async function hasColumn(client, table, column) {
  const { rows } = await client.query(
    `SELECT 1 FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ? LIMIT 1`,
    [table, column]
  );
  return rows.length > 0;
}

async function hasIndex(client, table, index) {
  const { rows } = await client.query(
    `SELECT 1 FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ? LIMIT 1`,
    [table, index]
  );
  return rows.length > 0;
}

async function main() {
  const client = await pool.connect();
  try {
    if (await hasColumn(client, "orders", "sku")) {
      console.log("orders.sku already exists.");
    } else {
      console.log("Adding orders.sku (default telaqua-ph-meter)…");
      await client.query(
        `ALTER TABLE orders ADD COLUMN sku VARCHAR(64) NOT NULL DEFAULT 'telaqua-ph-meter'`
      );
    }
    if (!(await hasIndex(client, "orders", "idx_orders_sku"))) {
      await client.query(`CREATE INDEX idx_orders_sku ON orders (sku)`);
      console.log("Index idx_orders_sku created.");
    }

    await client.query(
      `CREATE TABLE IF NOT EXISTS order_sequence_tas (
        seq INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        order_id INT NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY uq_order_sequence_tas_order (order_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`
    );
    console.log("order_sequence_tas ready.");

    // Sachet add-on given by the sales team with a pH meter order.
    const addonColumns = [
      ["sachet_addon", "VARCHAR(10) NOT NULL DEFAULT 'none'"],
      ["sachet_addon_qty", "INT NOT NULL DEFAULT 0"],
      ["sachet_addon_amount", "DECIMAL(10,2) NOT NULL DEFAULT 0"],
      ["sachet_addon_payment_method", "VARCHAR(30) NULL"],
      ["sachet_addon_payment_ref", "VARCHAR(100) NULL"],
      ["sachet_addon_updated_by", "INT NULL"],
      ["sachet_addon_updated_at", "DATETIME NULL"],
      ["sachet_addon_number", "VARCHAR(20) NULL"], // TAS number of website sachet packs (mixed cart)
    ];
    for (const [column, definition] of addonColumns) {
      if (await hasColumn(client, "orders", column)) continue;
      await client.query(`ALTER TABLE orders ADD COLUMN ${column} ${definition}`);
      console.log(`Added orders.${column}.`);
    }
    console.log("Sachet add-on columns ready.");

    await client.query(PREBOOK_CREATE_SQL);
    for (const [column, definition] of PREBOOK_BOOKING_COLUMNS) {
      if (await hasColumn(client, "prebook_leads", column)) continue;
      await client.query(`ALTER TABLE prebook_leads ADD COLUMN ${column} ${definition}`);
      console.log(`Added prebook_leads.${column}.`);
    }
    console.log("prebook_leads ready.");

    const inserted = await client.query(
      `INSERT IGNORE INTO inventory (sku, product_name, current_stock, low_stock_threshold)
       VALUES ('ph-buffer-sachet-3', 'pH Buffer Sachet Set (Pack of 3)', 0, 50)`
    );
    console.log(inserted.rowCount ? "Sachet inventory row created (stock 0)." : "Sachet inventory row already exists.");

    // One-time: sachet stock was counted in packs of 3; from now on it is
    // counted in single sachets (1 pack = 3 sachets). Runs only once.
    await client.query(
      `CREATE TABLE IF NOT EXISTS app_migrations (
        name VARCHAR(120) NOT NULL PRIMARY KEY,
        ran_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`
    );
    const MARK = "sachet_stock_in_single_sachets";
    const { rows: done } = await client.query(`SELECT 1 FROM app_migrations WHERE name = ? LIMIT 1`, [MARK]);
    if (done.length) {
      console.log("Sachet stock already counted in single sachets.");
    } else {
      await client.query("BEGIN");
      try {
        const before = (await client.query(
          `SELECT current_stock FROM inventory WHERE sku = 'ph-buffer-sachet-3'`
        )).rows[0];
        await client.query(
          `UPDATE inventory_history
           SET quantity_change = quantity_change * 3, previous_stock = previous_stock * 3, new_stock = new_stock * 3
           WHERE sku = 'ph-buffer-sachet-3'`
        );
        await client.query(
          `UPDATE inventory
           SET current_stock = current_stock * 3, low_stock_threshold = low_stock_threshold * 3,
               product_name = 'pH Buffer Sachets (single)'
           WHERE sku = 'ph-buffer-sachet-3'`
        );
        await client.query(`INSERT INTO app_migrations (name) VALUES (?)`, [MARK]);
        await client.query("COMMIT");
        console.log(`Sachet stock converted to single sachets: ${before ? `${before.current_stock} packs → ${before.current_stock * 3} sachets` : "no stock row"}.`);
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      }
    }

    const { rows } = await client.query(
      `SELECT sku, COUNT(*) AS orders FROM orders GROUP BY sku`
    );
    console.log("Orders by product:", rows);
    console.log("Done.");
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((error) => {
  console.error("migrate-product-sku failed:", error?.message || error);
  process.exit(1);
});
