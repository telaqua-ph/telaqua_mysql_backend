import { Router } from "express";
import {
  confirmPrebookLeadHandler,
  deletePrebookLeadHandler,
  listPrebookLeadsHandler,
  submitPrebookLead,
  updatePrebookLeadHandler,
} from "../controllers/prebookController.js";
import { requireAuth } from "../middleware/auth.js";
import { requireActiveAdmin } from "../middleware/requireActiveAdmin.js";

const router = Router();

router.post("/", submitPrebookLead);
router.get("/", requireAuth, listPrebookLeadsHandler);
router.patch("/:id", requireAuth, requireActiveAdmin, updatePrebookLeadHandler);
router.post("/:id/confirm", requireAuth, requireActiveAdmin, confirmPrebookLeadHandler);
router.delete("/:id", requireAuth, requireActiveAdmin, deletePrebookLeadHandler);

export default router;
