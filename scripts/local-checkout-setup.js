import mysql from 'mysql2/promise';

// This script is exclusively for the disposable Docker sandbox.
if (process.env.TELAQUA_SANDBOX !== 'true' || process.env.DB_HOST !== 'db' || process.env.DB_NAME !== 'telaqua_local') {
  throw new Error('Refusing to modify a database outside the local Docker sandbox');
}

const db = await mysql.createConnection({ host: 'db', user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: 'telaqua_local' });
try {
  async function addMissing(table, definitions) {
    const [rows] = await db.execute('SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [table]);
    const present = new Set(rows.map(row => row.COLUMN_NAME));
    if (!rows.length) throw new Error(`Required local table missing: ${table}`);
    for (const [name, definition] of Object.entries(definitions)) {
      if (!present.has(name)) await db.query(`ALTER TABLE \`${table}\` ADD COLUMN \`${name}\` ${definition}`);
    }
  }
  await addMissing('checkout_leads', {
    session_id: 'VARCHAR(100) NULL', lead_status: "VARCHAR(20) NOT NULL DEFAULT 'started'",
    address: 'TEXT NULL', city: 'VARCHAR(120) NULL', state: 'VARCHAR(120) NULL', pincode: 'VARCHAR(10) NULL',
    product_name: 'VARCHAR(500) NULL', product_id: 'VARCHAR(255) NULL', quantity: 'INT UNSIGNED NULL',
    original_amount: 'DECIMAL(12,2) NULL', discount_amount: 'DECIMAL(12,2) NULL', final_amount: 'DECIMAL(12,2) NULL',
    promo_code: 'VARCHAR(100) NULL', payment_method: 'VARCHAR(40) NULL', checkout_url: 'VARCHAR(500) NULL',
    lead_source: "VARCHAR(50) NOT NULL DEFAULT 'checkout'", payload: 'JSON NULL', converted_order_id: 'BIGINT UNSIGNED NULL',
    last_activity_at: 'TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP',
  });
  const [indexes] = await db.query("SHOW INDEX FROM checkout_leads WHERE Key_name = 'uq_checkout_leads_session'");
  if (!indexes.length) await db.query('ALTER TABLE checkout_leads ADD UNIQUE KEY uq_checkout_leads_session (session_id)');
  await addMissing('orders', {
    unit_price: 'DECIMAL(12,2) NULL', promo_code: 'VARCHAR(100) NULL', original_amount: 'DECIMAL(12,2) NULL',
    discount_amount: 'DECIMAL(12,2) NULL', taxable_amount: 'DECIMAL(12,2) NULL', gst_amount: 'DECIMAL(12,2) NULL',
    gst_rate: 'DECIMAL(5,2) NULL', invoice_status: 'VARCHAR(32) NULL', whatsapp_consent_at: 'DATETIME NULL',
  });
  const [orderNumber] = await db.query("SHOW COLUMNS FROM orders LIKE 'order_number'");
  if (orderNumber[0]?.Null === 'NO') await db.query('ALTER TABLE orders MODIFY order_number VARCHAR(64) NULL');
  await db.query(`CREATE TABLE IF NOT EXISTS promo_codes (
    id INT NOT NULL AUTO_INCREMENT PRIMARY KEY, platform VARCHAR(80), language VARCHAR(80), code VARCHAR(100) NOT NULL UNIQUE,
    original_price DECIMAL(12,2) NOT NULL, promo_price DECIMAL(12,2) NOT NULL, is_active BOOLEAN NOT NULL DEFAULT TRUE,
    usage_limit INT NULL, used_count INT NOT NULL DEFAULT 0, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP, valid_from DATETIME NULL, valid_until DATETIME NULL
  ) ENGINE=InnoDB`);
  await db.execute('INSERT IGNORE INTO promo_codes (platform, language, code, original_price, promo_price) VALUES (?, ?, ?, ?, ?)', ['Website', 'Direct', 'POND40', 2999, 1799]);
  console.log('Local checkout schema is ready; existing data retained.');
} finally {
  await db.end();
}
