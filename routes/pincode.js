import { Router } from "express";

const router = Router();
const cache = new Map();
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

function cached(pin) {
  const item = cache.get(pin);
  return item?.expiresAt > Date.now() ? item.location : null;
}

async function fetchJson(url, headers = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);
  try {
    const response = await fetch(url, { headers, signal: controller.signal });
    if (!response.ok) throw new Error(`Location lookup returned ${response.status}`);
    return response.json();
  } finally {
    clearTimeout(timer);
  }
}

async function lookup(pin) {
  const existing = cached(pin);
  if (existing) return existing;

  // India Post is preferred, but it intermittently has a TLS certificate
  // failure. Do not make checkout depend on that one external service.
  try {
    const data = await fetchJson(`https://api.postalpincode.in/pincode/${pin}`);
    const office = Array.isArray(data) && data[0]?.Status === "Success"
      ? data[0].PostOffice?.[0]
      : null;
    const city = String(office?.District || office?.Block || office?.Name || "").trim();
    const state = String(office?.State || "").trim();
    if (city && state) return { city, state, source: "india-post" };
  } catch {
    // Fall through to OpenStreetMap.
  }

  const params = new URLSearchParams({
    format: "jsonv2", addressdetails: "1", country: "India", postalcode: pin, limit: "1",
  });
  const places = await fetchJson(
    `https://nominatim.openstreetmap.org/search?${params}`,
    { "User-Agent": "Tel-Aqua checkout address lookup/1.0 (support@telaqua.in)" }
  );
  const address = Array.isArray(places) ? places[0]?.address : null;
  const city = String(address?.city || address?.town || address?.village || address?.state_district || "").trim();
  const state = String(address?.state || "").trim();
  if (!city || !state) throw new Error("Pincode location was not found");
  return { city, state, source: "openstreetmap" };
}

router.get("/:pincode", async (req, res) => {
  const pincode = String(req.params.pincode || "").trim();
  if (!/^[1-9]\d{5}$/.test(pincode)) {
    return res.status(400).json({ success: false, message: "Pincode must be six digits." });
  }
  try {
    const location = await lookup(pincode);
    cache.set(pincode, { location, expiresAt: Date.now() + CACHE_TTL_MS });
    return res.json({ success: true, pincode, ...location });
  } catch {
    return res.status(404).json({ success: false, pincode, message: "Pincode location was not found." });
  }
});

export default router;
