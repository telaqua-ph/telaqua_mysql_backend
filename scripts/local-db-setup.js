import "dotenv/config";
import bcrypt from "bcryptjs";
import { pool } from "../config/db.js";

const database = pool._mysql;

const migrations = [
  {
    version: "001-local-core",
    apply: async () => {
      await database.query(`
        CREATE TABLE IF NOT EXISTS admins (
          id INT UNSIGNED NOT NULL AUTO_INCREMENT,
          full_name VARCHAR(150) NOT NULL,
          username VARCHAR(80) NOT NULL,
          email VARCHAR(190) NOT NULL,
          password_hash VARCHAR(255) NOT NULL,
          is_active TINYINT(1) NOT NULL DEFAULT 1,
          last_login DATETIME NULL,
          order_notifications_after_id BIGINT UNSIGNED NULL,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          UNIQUE KEY uq_local_admin_username (username),
          UNIQUE KEY uq_local_admin_email (email)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);

      await database.query(`
        CREATE TABLE IF NOT EXISTS orders (
          id INT NOT NULL AUTO_INCREMENT,
          order_number VARCHAR(64) NOT NULL,
          customer_name VARCHAR(150) NOT NULL,
          email VARCHAR(190) NULL,
          phone VARCHAR(32) NOT NULL DEFAULT '',
          address TEXT NULL,
          city VARCHAR(100) NULL,
          state VARCHAR(100) NULL,
          pincode VARCHAR(16) NULL,
          product_name VARCHAR(255) NOT NULL DEFAULT 'Tel-Aqua pH Meter',
          quantity INT NOT NULL DEFAULT 1,
          total_amount DECIMAL(12,2) NOT NULL DEFAULT 0,
          final_total DECIMAL(12,2) NULL,
          subtotal DECIMAL(12,2) NULL,
          shipping_amount DECIMAL(12,2) NULL,
          payment_method VARCHAR(40) NULL,
          payment_mode ENUM('razorpay','cod') NULL,
          payment_status VARCHAR(40) NOT NULL DEFAULT 'Pending',
          order_status VARCHAR(40) NOT NULL DEFAULT 'New',
          fulfillment_status VARCHAR(32) NOT NULL DEFAULT 'unfulfilled',
          tracking_status VARCHAR(120) NULL,
          shipment_status VARCHAR(120) NULL,
          is_test_order TINYINT(1) NOT NULL DEFAULT 1,
          whatsapp_updates_consent TINYINT(1) NOT NULL DEFAULT 0,
          razorpay_order_id VARCHAR(100) NULL,
          razorpay_payment_id VARCHAR(100) NULL,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          UNIQUE KEY uq_local_order_number (order_number),
          KEY idx_local_orders_created (created_at),
          KEY idx_local_orders_status (order_status, payment_status)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);

      await database.query(`
        CREATE TABLE IF NOT EXISTS products (
          id INT UNSIGNED NOT NULL AUTO_INCREMENT,
          name VARCHAR(255) NOT NULL,
          slug VARCHAR(255) NULL,
          description TEXT NULL,
          price DECIMAL(12,2) NOT NULL DEFAULT 0,
          stock INT NOT NULL DEFAULT 0,
          is_active TINYINT(1) NOT NULL DEFAULT 1,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          UNIQUE KEY uq_local_product_slug (slug)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
    },
  },
  {
    version: "002-local-app-tables",
    apply: async () => {
      await database.query(`
        CREATE TABLE IF NOT EXISTS admin_activity_log (
          id BIGINT NOT NULL AUTO_INCREMENT,
          admin_id INT NULL,
          admin_name VARCHAR(150) NULL,
          admin_email VARCHAR(190) NULL,
          action VARCHAR(80) NOT NULL,
          action_label VARCHAR(190) NULL,
          entity_type VARCHAR(40) NULL,
          entity_id VARCHAR(64) NULL,
          order_id INT NULL,
          order_number VARCHAR(40) NULL,
          summary VARCHAR(1000) NULL,
          changes LONGTEXT NULL,
          request_method VARCHAR(10) NULL,
          request_path VARCHAR(255) NULL,
          request_body TEXT NULL,
          status_code INT NULL,
          ip_address VARCHAR(64) NULL,
          user_agent VARCHAR(255) NULL,
          created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
          PRIMARY KEY (id),
          KEY idx_aal_created (created_at),
          KEY idx_aal_admin (admin_id, created_at),
          KEY idx_aal_order (order_id, created_at),
          KEY idx_aal_action (action, created_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
      await database.query(`
        CREATE TABLE IF NOT EXISTS product_reviews (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          product_key VARCHAR(80) NOT NULL DEFAULT 'telaqua-ph-meter',
          order_id BIGINT UNSIGNED NOT NULL,
          customer_phone VARCHAR(20) NOT NULL,
          customer_name VARCHAR(120) NOT NULL,
          rating TINYINT UNSIGNED NOT NULL,
          title VARCHAR(140) NOT NULL,
          body TEXT NOT NULL,
          status ENUM('pending','published','hidden') NOT NULL DEFAULT 'published',
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          photo_data MEDIUMBLOB NULL,
          photo_type VARCHAR(20) NULL,
          photo2_data MEDIUMBLOB NULL,
          photo2_type VARCHAR(20) NULL,
          PRIMARY KEY (id),
          UNIQUE KEY uq_product_reviews_order (order_id),
          KEY idx_product_reviews_public (product_key, status, created_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
      await database.query(`
        CREATE TABLE IF NOT EXISTS checkout_leads (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          customer_name VARCHAR(150) NULL,
          phone VARCHAR(32) NULL,
          email VARCHAR(190) NULL,
          status VARCHAR(32) NOT NULL DEFAULT 'created',
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          KEY idx_checkout_leads_status (status, updated_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
      await database.query(`
        CREATE TABLE IF NOT EXISTS logistics_warehouses (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          name VARCHAR(120) NOT NULL,
          registered_name VARCHAR(160) NULL,
          address VARCHAR(500) NOT NULL,
          city VARCHAR(100) NOT NULL,
          state VARCHAR(100) NOT NULL,
          pincode CHAR(6) NOT NULL,
          phone VARCHAR(30) NOT NULL,
          delhivery_reference VARCHAR(160) NULL,
          is_default TINYINT(1) NOT NULL DEFAULT 0,
          is_active TINYINT(1) NOT NULL DEFAULT 1,
          raw_response JSON NULL,
          created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          UNIQUE KEY uq_logistics_warehouse_name (name),
          KEY idx_logistics_warehouse_default (is_default, is_active)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
      await database.query(`
        CREATE TABLE IF NOT EXISTS pincode_geocodes (
          pincode VARCHAR(10) NOT NULL,
          district VARCHAR(120) NULL,
          state VARCHAR(120) NULL,
          latitude DECIMAL(10,7) NULL,
          longitude DECIMAL(10,7) NULL,
          source_name VARCHAR(160) NOT NULL DEFAULT 'local-seed',
          source_updated_at DATETIME NULL,
          created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (pincode),
          KEY idx_pincode_geocodes_district (district, state)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
      await database.query(`
        CREATE TABLE IF NOT EXISTS farmer_intel_users (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          full_name VARCHAR(150) NOT NULL,
          email VARCHAR(190) NOT NULL,
          password_hash VARCHAR(255) NOT NULL,
          is_active TINYINT(1) NOT NULL DEFAULT 1,
          can_view_customer_data TINYINT(1) NOT NULL DEFAULT 0,
          can_manage_couriers TINYINT(1) NOT NULL DEFAULT 0,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          UNIQUE KEY uq_farmer_intel_email (email)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
    },
  },
];

async function seedDemoData() {
  const email = String(process.env.LOCAL_ADMIN_EMAIL || "").trim().toLowerCase();
  const password = String(process.env.LOCAL_ADMIN_PASSWORD || "");
  if (!email || !email.endsWith(".test") || password.length < 12) {
    throw new Error("Set LOCAL_ADMIN_EMAIL to a .test address and LOCAL_ADMIN_PASSWORD to a unique local-only password of at least 12 characters.");
  }

  const passwordHash = await bcrypt.hash(password, 12);
  await database.execute(
    `INSERT INTO admins (full_name, username, email, password_hash, is_active)
     VALUES (?, ?, ?, ?, 1)
     ON DUPLICATE KEY UPDATE email = VALUES(email)`,
    ["Tel-Aqua Local Developer", "local-developer", email, passwordHash]
  );

  await database.execute(
    `INSERT IGNORE INTO products (id, name, slug, description, price, stock, is_active)
     VALUES (1, 'Tel-Aqua pH Meter (sample)', 'telaqua-ph-meter-local-sample', 'Local-only placeholder product. No live inventory.', 0.00, 0, 1)`
  );

  await database.execute(
    `INSERT IGNORE INTO orders (
       id, order_number, customer_name, email, phone, address, city, state, pincode,
       product_name, quantity, total_amount, final_total, payment_method, payment_mode,
       payment_status, order_status, fulfillment_status, is_test_order
     ) VALUES (
       1, 'LOCAL-TEST-ORDER-001', 'Local Sample Customer', 'sample@example.test',
       '0000000000', 'Local development fixture only', 'Local', 'Local', '000000',
       'Tel-Aqua pH Meter (sample)', 1, 0.00, 0.00, 'test', 'cod',
       'Pending', 'New', 'unfulfilled', 1
     )`
  );
}

async function main() {
  await database.query(`
    CREATE TABLE IF NOT EXISTS local_schema_migrations (
      version VARCHAR(100) NOT NULL,
      applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (version)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  for (const migration of migrations) {
    const [existing] = await database.execute(
      "SELECT version FROM local_schema_migrations WHERE version = ?",
      [migration.version]
    );
    if (existing.length) {
      console.log(`Local migration already applied: ${migration.version}`);
      continue;
    }
    await migration.apply();
    await database.execute(
      "INSERT INTO local_schema_migrations (version) VALUES (?)",
      [migration.version]
    );
    console.log(`Applied local migration: ${migration.version}`);
  }

  await seedDemoData();
  console.log("Local-only sample admin, product, and test order are ready.");
}

main()
  .catch((error) => {
    console.error("Local database setup failed:", error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
