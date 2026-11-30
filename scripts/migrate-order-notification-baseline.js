import "dotenv/config";
import { pool } from "../config/db.js";

try {
  const { rows } = await pool.query("SHOW COLUMNS FROM admins LIKE 'order_notifications_after_id'");
  if (!rows.length) {
    await pool.query("ALTER TABLE admins ADD COLUMN order_notifications_after_id BIGINT UNSIGNED NULL DEFAULT NULL");
    console.log("Added the per-admin order notification starting point.");
  } else {
    console.log("The per-admin order notification starting point already exists.");
  }
} finally {
  await pool.end();
}
