// Deliberately restricted to the local Docker sandbox. Run after taking a backup.
import mysql from "mysql2/promise";

if (process.env.TELAQUA_SANDBOX !== "true" || process.env.DB_HOST !== "db" || process.env.DB_NAME !== "telaqua_live_copy") {
  throw new Error("Refusing SKU migration outside the local Docker sandbox database.");
}
const db = await mysql.createConnection({ host: process.env.DB_HOST, user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME });
const mappings = [["telaqua-ph-meter", "PHM-001"], ["ph-buffer-sachet-3", "PHB-002"]];
const targets = [["inventory", "sku"], ["inventory_history", "sku"], ["orders", "sku"], ["checkout_leads", "product_id"], ["admin_notifications", "sku"], ["prebook_leads", "product_id"]];
try {
  for (const [oldSku, newSku] of mappings) {
    const [rows] = await db.execute("SELECT sku FROM inventory WHERE sku IN (?, ?)", [oldSku, newSku]);
    if (rows.length > 1) throw new Error(`Both inventory SKUs exist: ${oldSku} and ${newSku}`);
  }
  await db.beginTransaction();
  for (const [table, column] of targets) {
    for (const [oldSku, newSku] of mappings) {
      const [result] = await db.execute(`UPDATE \`${table}\` SET \`${column}\` = ? WHERE \`${column}\` = ?`, [newSku, oldSku]);
      console.log(`${table}.${column}: ${oldSku} -> ${newSku}: ${result.affectedRows}`);
    }
  }
  await db.commit();
  // DDL commits implicitly; apply only after the transactional row updates succeed.
  await db.query("ALTER TABLE orders ALTER COLUMN sku SET DEFAULT 'PHM-001'");
  console.log("Sandbox SKU migration completed.");
} catch (error) {
  await db.rollback();
  throw error;
} finally {
  await db.end();
}
