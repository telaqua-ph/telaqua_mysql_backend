/**
 * routes/promo.js
 *
 * Promo offer + validate endpoints.
 */

import { Router } from "express";
import {
  getPromoOffer,
  validatePromoCode,
} from "../controllers/promoController.js";

const router = Router();

// Coupon availability and prices must not be served from a shared cache.
router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

router.get("/offer", getPromoOffer);
router.post("/validate", validatePromoCode);

export default router;
