import path from "node:path";
import { fileURLToPath } from "node:url";
import PDFDocument from "pdfkit";
import { productForOrder, getProduct, SACHET_SKU } from "./productCatalog.js";
import { loadWebsiteSachets, splitMixedTotals } from "./websiteSachetPacks.js";
import { isCodOrder } from "./paymentMode.js";
import { resolveSoldDevices } from "./soldDeviceQuantity.js";
import { resolveOrderEmail } from "../utils/guestEmail.js";
import { isCodPartialPaidOrder } from "../lib/codPartialPayment.js";

// PDFKit's built-in Helvetica font has no Telugu glyphs. Keep this font with
// the backend so generated invoices render the same Unicode address that the
// admin dashboard already displays.
const TELUGU_FONT = "NotoSansTelugu";
const TELUGU_FONT_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "assets",
  "fonts",
  "NotoSansTelugu-Regular.ttf"
);
const containsTelugu = (value) => /[\u0C00-\u0C7F]/.test(String(value ?? ""));

function billedToText(doc, value, x, y, options) {
  return doc
    .font(containsTelugu(value) ? TELUGU_FONT : "Helvetica")
    .text(String(value ?? ""), x, y, options);
}

function money(value) {
  const amount = Number(value || 0);
  return `Rs. ${Number.isFinite(amount) ? amount.toFixed(2) : "0.00"}`;
}

function date(value) {
  const parsed = value ? new Date(value) : new Date();
  return Number.isNaN(parsed.getTime())
    ? ""
    : parsed.toLocaleDateString("en-IN", {
        day: "2-digit", month: "2-digit", year: "numeric",
        timeZone: "Asia/Kolkata",
      });
}

function line(doc, y, color = "#D6DEE8") {
  doc.moveTo(45, y).lineTo(550, y).strokeColor(color).lineWidth(1).stroke();
}

function cell(doc, text, x, y, width, options = {}) {
  doc.fillColor(options.color || "#14213D")
    .font(options.bold ? "Helvetica-Bold" : "Helvetica")
    .fontSize(options.size || 9)
    .text(String(text ?? ""), x, y, {
      width,
      align: options.align || "left",
      lineBreak: false,
    });
}

/** Generate an invoice PDF when Swipe PDF retrieval is unavailable. */
/**
 * Invoice date = the date of the sale, never the day the invoice was downloaded:
 *   Offline Sold (cash / QR)  → Purchased On
 *   COD (paid or pending)     → order date
 *   Online / prepaid paid     → payment date
 * Older rows without these dates fall back to the order date, then the
 * payment date, then the stored invoice date.
 */
export function invoiceDateFor(order = {}) {
  const purchasedOn = String(order.purchased_on || "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(purchasedOn)) return `${purchasedOn}T00:00:00+05:30`;
  const mode = `${order.payment_mode || ""} ${order.payment_method || ""}`.toLowerCase();
  const isCod = /\bcod\b|cash on delivery/.test(mode);
  const paid = String(order.payment_status || "").trim().toLowerCase() === "paid";
  if (!isCod && paid && order.payment_date) return order.payment_date;
  return order.created_at || order.payment_date || order.invoice_generated_at || null;
}

export async function generateLocalInvoicePdf(order) {
  const chunks = [];
  const doc = new PDFDocument({ size: "A4", margin: 45, info: {
    Title: `Invoice ${order.invoice_number || order.order_number || order.id}`,
    Author: process.env.TELAQUA_BUSINESS_NAME || "Tel-Aqua",
  } });
  doc.registerFont(TELUGU_FONT, TELUGU_FONT_PATH);
  doc.on("data", (chunk) => chunks.push(chunk));
  const completed = new Promise((resolve, reject) => {
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });

  const invoiceNumber = order.invoice_number || order.order_number || `ORDER-${order.id}`;
  const businessName = process.env.TELAQUA_BUSINESS_NAME || "Tel-Aqua";
  const productName = order.is_test_order
    ? "Tel-Aqua Razorpay Test Product"
    : productForOrder(order).invoiceName;
  const finalTotal = Number(order.final_total ?? order.total_amount ?? 0);
  // Mixed cart: sachet packs bought with the meter get their own row (TAS number).
  const sachets = order.is_test_order
    ? null
    : order.website_sachets !== undefined ? order.website_sachets : await loadWebsiteSachets(order.id).catch(() => null);
  const shipping = Number(order.shipping_amount || 0);
  const taxable = Number(order.taxable_amount ?? finalTotal - shipping);
  const gst = Number(order.gst_amount || 0);
  const gstRate = Number(order.gst_rate ?? 18);
  const isPaid = String(order.payment_status || "").trim() === "Paid";
  const cod = isCodOrder(order);
  // ₹199 partial payment paid online and deducted from the total (current COD flow).
  const partialPaid = cod && isCodPartialPaidOrder(order) ? Number(order.cod_advance_fee || 0) : 0;
  const balanceDue = partialPaid > 0 ? Math.max(0, finalTotal - partialPaid) : 0;
  // Older COD orders: ₹99 non-refundable delivery charge paid on top of the total.
  const deliveryCharge = cod && !partialPaid && order.cod_advance_status === "paid"
    ? Number(order.cod_advance_fee || 0)
    : 0;
  const paymentLabel = cod
    ? (partialPaid > 0 && !isPaid ? "COD (Partially Paid)" : "COD")
    : String(order.payment_method || "Razorpay");
  const statusLabel = isPaid ? "PAID" : partialPaid > 0 ? "PARTIALLY PAID" : "PENDING";
  const statusColor = isPaid ? "#008060" : "#B45309";
  const totalLabel = isPaid ? "TOTAL PAID" : partialPaid > 0 ? "REMAINING DUE" : "TOTAL DUE";
  const footerReference = partialPaid > 0
    ? `Cash on delivery - partially paid. ${money(partialPaid)} paid online` +
      (order.cod_advance_razorpay_payment_id ? ` (${/^pay_/i.test(String(order.cod_advance_razorpay_payment_id)) ? "Razorpay" : "UPI"} reference ${order.cod_advance_razorpay_payment_id})` : "") +
      (isPaid
        ? `; balance of ${money(balanceDue)} collected in cash.`
        : `; remaining ${money(balanceDue)} payable in cash on delivery.`)
    : cod
    ? (isPaid
      ? "COD payment collected."
      : `Cash on delivery. ${money(finalTotal)} payable on delivery.`) +
      (deliveryCharge > 0
        ? ` Delivery charge of ${money(deliveryCharge)} paid online in advance (non-refundable)` +
          (order.cod_advance_razorpay_payment_id ? `, Razorpay reference ${order.cod_advance_razorpay_payment_id}.` : ".")
        : "")
    : order.razorpay_payment_id
      ? `Razorpay payment reference: ${order.razorpay_payment_id}`
      : `Paid in advance. Payment reference: ${order.manual_payment_reference || "-"}`;
  const footerNote = isPaid
    ? "This fallback copy was generated from the paid order snapshot."
    : partialPaid > 0
      ? "This fallback copy was generated from the order snapshot. Balance payment is pending."
      : "This fallback copy was generated from the order snapshot. Payment is pending.";

  doc.rect(0, 0, 595.28, 112).fill("#063970");
  // Shrink long business names so they stay on one line above the tagline.
  doc.font("Helvetica-Bold");
  let nameSize = 25;
  while (nameSize > 14 && doc.fontSize(nameSize).widthOfString(businessName) > 320) {
    nameSize -= 1;
  }
  doc.fillColor("#FFFFFF").fontSize(nameSize)
    .text(businessName, 45, 34, { width: 320, lineBreak: false, ellipsis: true });
  doc.font("Helvetica").fontSize(10).text("Water-quality instruments", 45, 67);
  doc.font("Helvetica-Bold").fontSize(20).text("INVOICE", 380, 34, {
    width: 170, align: "right",
  });
  doc.font("Helvetica").fontSize(9).text(invoiceNumber, 380, 65, {
    width: 170, align: "right",
  });

  doc.fillColor("#14213D").font("Helvetica-Bold").fontSize(10)
    .text("BILLED TO", 45, 138);
  // Each line starts below the previous one so wrapped addresses never overlap.
  doc.fontSize(10);
  billedToText(doc, order.customer_name || "Customer", 45, 157, { width: 280 });
  billedToText(doc, order.address || "", 45, doc.y + 2, { width: 280 });
  billedToText(doc, [order.city, order.state, order.pincode].filter(Boolean).join(", "), 45, doc.y + 2, { width: 280 });
  billedToText(doc, resolveOrderEmail(order.email, order.phone) || "", 45, doc.y + 2, { width: 280 });

  cell(doc, "Invoice date", 355, 140, 90, { bold: true });
  cell(doc, date(invoiceDateFor(order)), 445, 140, 105, { align: "right" });
  cell(doc, "Order", 355, 159, 90, { bold: true });
  cell(doc, order.order_number || order.id, 445, 159, 105, { align: "right" });
  cell(doc, "Payment", 355, 178, 90, { bold: true });
  cell(doc, paymentLabel, 445, 178, 105, { align: "right" });
  cell(doc, "Status", 355, 197, 90, { bold: true });
  cell(doc, statusLabel, 445, 197, 105, { align: "right", bold: true, color: statusColor });

  const top = 250;
  doc.rect(45, top, 505, 28).fill("#EAF2F8");
  cell(doc, "Description", 53, top + 9, 165, { bold: true });
  cell(doc, "HSN", 220, top + 9, 70, { bold: true });
  cell(doc, "Qty", 295, top + 9, 40, { bold: true, align: "right" });
  cell(doc, "Taxable", 345, top + 9, 85, { bold: true, align: "right" });
  cell(doc, "GST", 435, top + 9, 45, { bold: true, align: "right" });
  cell(doc, "Total", 485, top + 9, 57, { bold: true, align: "right" });

  let rowY = top + 43;
  const split = sachets ? splitMixedTotals(taxable + gst, sachets, gstRate) : null;
  const meterRow = split
    ? { taxable: split.meterTaxable, total: split.meterTotal }
    : { taxable, total: taxable + gst };
  const quantity = resolveSoldDevices(split ? { ...order, final_total: split.meterTotal, total_amount: split.meterTotal } : order).quantity;
  cell(doc, productName, 53, rowY, 165);
  if (split && sachets.number) cell(doc, `Order ${order.order_number || order.id}`, 53, rowY + 12, 165, { size: 7.5, color: "#52616B" });
  cell(doc, productForOrder(order).hsn, 220, rowY, 70);
  cell(doc, quantity, 295, rowY, 40, { align: "right" });
  cell(doc, money(meterRow.taxable), 345, rowY, 85, { align: "right" });
  cell(doc, `${gstRate}%`, 435, rowY, 45, { align: "right" });
  cell(doc, money(meterRow.total), 485, rowY, 57, { align: "right" });
  line(doc, rowY + 24);
  if (split && split.sachetTotal > 0) {
    rowY += 34;
    const sachetProduct = getProduct(SACHET_SKU);
    cell(doc, sachetProduct.invoiceName, 53, rowY, 165);
    if (sachets.number) cell(doc, `Order ${sachets.number}`, 53, rowY + 12, 165, { size: 7.5, color: "#52616B" });
    cell(doc, sachetProduct.hsn, 220, rowY, 70);
    cell(doc, sachets.packs, 295, rowY, 40, { align: "right" });
    cell(doc, money(split.sachetTaxable), 345, rowY, 85, { align: "right" });
    cell(doc, `${gstRate}%`, 435, rowY, 45, { align: "right" });
    cell(doc, money(split.sachetTotal), 485, rowY, 57, { align: "right" });
    line(doc, rowY + 24);
  }

  let summaryY = rowY + 52;
  cell(doc, "Taxable amount", 365, summaryY, 100);
  cell(doc, money(taxable), 465, summaryY, 77, { align: "right" });
  summaryY += 20;
  cell(doc, `GST (${gstRate}%)`, 365, summaryY, 100);
  cell(doc, money(gst), 465, summaryY, 77, { align: "right" });
  if (shipping > 0) {
    summaryY += 20;
    cell(doc, "Shipping", 365, summaryY, 100);
    cell(doc, money(shipping), 465, summaryY, 77, { align: "right" });
  }
  // Prepaid (online) orders: ₹300 per unit off the COD price, already inside the total.
  const prepaidDiscount = Number(order.prepaid_discount || 0);
  if (prepaidDiscount > 0) {
    summaryY += 18;
    cell(doc, `Includes prepaid discount of ${money(prepaidDiscount)}`, 365, summaryY, 177, { size: 7, color: "#52616B" });
  }
  // The delivery charge is already paid, so TOTAL DUE stays the product amount
  // and a paid COD order shows the full order value (product + delivery charge).
  let boxTotal = finalTotal;
  if (partialPaid > 0) {
    summaryY += 20;
    cell(doc, "Order total", 365, summaryY, 100, { bold: true });
    cell(doc, money(finalTotal), 465, summaryY, 77, { align: "right", bold: true });
    summaryY += 20;
    // Give the online partial payment the same prominent treatment as the balance due.
    doc.rect(355, summaryY - 7, 195, 32).fill("#063970");
    cell(doc, "Partially paid (online)", 365, summaryY + 3, 110, {
      bold: true, size: 11, color: "#FFFFFF",
    });
    cell(doc, `- ${money(partialPaid)}`, 465, summaryY + 3, 77, {
      align: "right", bold: true, size: 11, color: "#FFFFFF",
    });
    // Leave a clear gap below the 32pt highlight before the remaining-due box.
    summaryY += 32;
    if (isPaid) {
      summaryY += 8;
      cell(doc, "Balance paid (cash)", 365, summaryY, 110, { color: "#008060" });
      cell(doc, `- ${money(balanceDue)}`, 465, summaryY, 77, { align: "right", color: "#008060" });
    }
    boxTotal = isPaid ? finalTotal : balanceDue;
  } else if (deliveryCharge > 0) {
    summaryY += 20;
    cell(doc, "Delivery charges", 365, summaryY, 100);
    cell(doc, money(deliveryCharge), 465, summaryY, 77, { align: "right" });
    summaryY += 14;
    cell(doc, "(paid online, non-refundable)", 365, summaryY, 177, { size: 7, color: "#52616B" });
    summaryY += 28;
    doc.rect(355, summaryY - 7, 195, 32).fill("#063970");
    cell(doc, "ORDER VALUE", 365, summaryY + 3, 90, { bold: true, size: 11, color: "#FFFFFF" });
    cell(doc, money(finalTotal + deliveryCharge), 455, summaryY + 3, 87, {
      bold: true, size: 11, color: "#FFFFFF", align: "right",
    });
    if (isPaid) boxTotal = finalTotal + deliveryCharge;
    summaryY += 12;
  }
  summaryY += 28;
  doc.rect(355, summaryY - 7, 195, 32).fill("#063970");
  cell(doc, totalLabel, 365, summaryY + 3, 90, { bold: true, size: 11, color: "#FFFFFF" });
  cell(doc, money(boxTotal), 455, summaryY + 3, 87, {
    bold: true, size: 11, color: "#FFFFFF", align: "right",
  });

  doc.fillColor("#52616B").font("Helvetica").fontSize(8)
    .text(footerReference, 45, 690, { width: 505 });
  // Below the reference, which can wrap to two lines on COD advance orders.
  doc.text(footerNote, 45, Math.max(708, doc.y + 6), { width: 505 })
    .text("Thank you for choosing Tel-Aqua.", 45, 750, { width: 505, align: "center" });
  doc.end();

  return {
    buffer: await completed,
    contentType: "application/pdf",
    fileName: `${String(invoiceNumber).replace(/[^a-zA-Z0-9._-]/g, "-")}.pdf`,
    source: "local_fallback",
  };
}
