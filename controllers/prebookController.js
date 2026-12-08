/**
 * Pre-book leads API.
 *   POST   /api/prebook-leads          (public — website pre-book form)
 *   GET    /api/prebook-leads          (admin)  ?product=do-basic&status=new
 *   PATCH  /api/prebook-leads/:id      (admin)  { status, notes }
 *   POST   /api/prebook-leads/:id/confirm (admin) { quantity, expected_price, advance_* , notes }
 *   DELETE /api/prebook-leads/:id      (admin)
 */
import {
  confirmPrebookLead,
  createPrebookLead,
  deletePrebookLead,
  listPrebookLeads,
  updatePrebookLead,
  validatePrebookLead,
} from "../services/prebookLeadService.js";
import { sendPrebookLeadEmail } from "../services/emailService.js";

export async function submitPrebookLead(req, res) {
  try {
    const validation = validatePrebookLead(req.body);
    if (validation.error) {
      return res.status(400).json({ success: false, message: validation.error });
    }
    const result = await createPrebookLead(validation.data);
    if (!result.duplicate) {
      // Never block the customer on email.
      sendPrebookLeadEmail({
        productName: validation.data.product_name,
        customerName: validation.data.customer_name,
        phone: validation.data.phone,
        email: validation.data.email,
        address: validation.data.address,
      }).catch(() => {});
    }
    return res.status(201).json({ success: true, id: result.id });
  } catch (error) {
    console.error("Pre-book lead error:", error?.message);
    return res.status(500).json({ success: false, message: "Could not save your enquiry. Please try again." });
  }
}

export async function listPrebookLeadsHandler(req, res) {
  try {
    const leads = await listPrebookLeads({
      productId: String(req.query.product || ""),
      status: String(req.query.status || ""),
    });
    return res.status(200).json({ success: true, leads });
  } catch (error) {
    console.error("List pre-book leads error:", error?.message);
    return res.status(500).json({ success: false, message: "Could not load pre-book leads" });
  }
}

export async function updatePrebookLeadHandler(req, res) {
  try {
    const result = await updatePrebookLead(req.params.id, req.body || {});
    if (result.error) return res.status(400).json({ success: false, message: result.error });
    if (!result.updated) return res.status(404).json({ success: false, message: "Lead not found" });
    return res.status(200).json({ success: true });
  } catch (error) {
    console.error("Update pre-book lead error:", error?.message);
    return res.status(500).json({ success: false, message: "Could not update the lead" });
  }
}

export async function confirmPrebookLeadHandler(req, res) {
  try {
    const adminId = Number(req.user?.admin_id || req.user?.id) || null;
    const result = await confirmPrebookLead(req.params.id, req.body || {}, { adminId });
    if (result.notFound) return res.status(404).json({ success: false, message: "Lead not found" });
    if (result.error) return res.status(400).json({ success: false, message: result.error });
    const advance = result.advance_amount > 0 ? ` Advance ₹${result.advance_amount} recorded.` : "";
    return res.status(200).json({ success: true, booking_number: result.bookingNumber, message: `Booking ${result.bookingNumber} confirmed.${advance}` });
  } catch (error) {
    console.error("Confirm pre-book lead error:", error?.message);
    return res.status(500).json({ success: false, message: "Could not confirm the booking" });
  }
}

export async function deletePrebookLeadHandler(req, res) {
  try {
    const removed = await deletePrebookLead(req.params.id);
    if (!removed) return res.status(404).json({ success: false, message: "Lead not found" });
    return res.status(200).json({ success: true });
  } catch (error) {
    console.error("Delete pre-book lead error:", error?.message);
    return res.status(500).json({ success: false, message: "Could not delete the lead" });
  }
}
