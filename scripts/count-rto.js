/**
 * READ-ONLY report: how many RTO / returned orders exist, from the first order to now.
 * Uses the same rule as the Admin Dashboard "RTO / Return" count:
 *   order.fulfillment_status IN ('rto','returned')  OR  order.shipment_status mentions RTO/return
 *   OR the first shipment (sequence_no = 1) matches the same.
 * Nothing is changed in the database.
 *
 * Run:  node scripts/count-rto.js
 */
import "dotenv/config";
import mysql from "mysql2/promise";

const RTO_TEXT = "'(^|[^a-z])rto([^a-z]|$)|return'";

const db = await mysql.createConnection({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  timezone: "Z",
});

const one = async (sql, params = []) => (await db.query(sql, params))[0];

try {
  const [{ total_orders: totalOrders, first_order: firstOrder, last_order: lastOrder }] = await one(
    `SELECT COUNT(*) AS total_orders, MIN(created_at) AS first_order, MAX(created_at) AS last_order FROM orders`
  );

  const rows = await one(`
    SELECT o.id,
           COALESCE(o.order_number, CONCAT('TAQ-', LPAD(o.id, 6, '0'))) AS order_number,
           o.customer_name, o.quantity, o.created_at, o.payment_mode, o.payment_status, o.order_status,
           o.fulfillment_status AS order_fulfillment, o.shipment_status AS order_tracking,
           s.fulfillment_status AS ship_fulfillment, s.shipment_status AS ship_tracking, s.waybill_number
    FROM orders o
    LEFT JOIN shipments s ON s.order_id = o.id AND s.sequence_no = 1
    WHERE LOWER(TRIM(COALESCE(o.fulfillment_status, ''))) IN ('rto', 'returned')
       OR LOWER(COALESCE(o.shipment_status, '')) REGEXP ${RTO_TEXT}
       OR LOWER(TRIM(COALESCE(s.fulfillment_status, ''))) IN ('rto', 'returned')
       OR LOWER(COALESCE(s.shipment_status, '')) REGEXP ${RTO_TEXT}
    ORDER BY o.id`);

  // Split: RTO Delivered (back at the warehouse) vs RTO still on the way back.
  const isReturned = (r) =>
    [r.order_fulfillment, r.ship_fulfillment].some((v) => String(v || "").trim().toLowerCase() === "returned") ||
    [r.order_tracking, r.ship_tracking].some((v) => /rto delivered|returned|return delivered/i.test(String(v || "")));
  const delivered = rows.filter(isReturned);
  const inTransit = rows.filter((r) => !isReturned(r));
  const units = (list) => list.reduce((sum, r) => sum + Number(r.quantity || 0), 0);

  const [{ n: returnLines, qty: returnQty }] = await one(
    `SELECT COUNT(DISTINCT order_id) AS n, COALESCE(SUM(quantity_change), 0) AS qty
     FROM inventory_history WHERE type = 'RETURN' AND order_id IS NOT NULL
       AND (sku IS NULL OR sku = 'telaqua-ph-meter')`
  ).catch(() => one(
    `SELECT COUNT(DISTINCT order_id) AS n, COALESCE(SUM(quantity_change), 0) AS qty
     FROM inventory_history WHERE type = 'RETURN' AND order_id IS NOT NULL`
  ));

  console.log("\n================ RTO REPORT (read-only) ================");
  console.log(`Orders in database      : ${totalOrders}  (${firstOrder?.toISOString?.() ?? firstOrder} → ${lastOrder?.toISOString?.() ?? lastOrder})`);
  console.log(`RTO / Return (dashboard): ${rows.length} orders, ${units(rows)} units`);
  console.log(`  • RTO Delivered        : ${delivered.length} orders, ${units(delivered)} units  (back at warehouse)`);
  console.log(`  • RTO in transit       : ${inTransit.length} orders, ${units(inTransit)} units  (on the way back)`);
  console.log(`Inventory RETURN lines  : ${returnLines} orders, +${returnQty} units put back in stock (pH meter)`);
  console.log("========================================================\n");

  const show = (title, list) => {
    console.log(`${title} (${list.length})`);
    console.table(list.map((r) => ({
      order: r.order_number,
      customer: String(r.customer_name || "").slice(0, 22),
      qty: r.quantity,
      created: r.created_at instanceof Date ? r.created_at.toISOString().slice(0, 10) : r.created_at,
      payment: `${r.payment_mode || ""}/${r.payment_status || ""}`,
      order_status: r.order_fulfillment || "",
      shipment: r.ship_fulfillment || "",
      tracking: String(r.ship_tracking || r.order_tracking || "").slice(0, 30),
      awb: r.waybill_number || "",
    })));
  };
  show("RTO DELIVERED", delivered);
  show("RTO IN TRANSIT", inTransit);
} finally {
  await db.end();
}
