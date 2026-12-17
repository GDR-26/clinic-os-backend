const express = require("express");
const router = express.Router();
const supabase = require("../config/supabase");
const { internalAuth } = require("../middleware/internalAuth");
const { sendError } = require("../utils/response");
const { getBusinessContext } = require("../controllers/businessSettingsController");
const { servicePrices } = require("../controllers/catalogController");

const MAX_PHONE_NUMBER_ID_LENGTH = 64;

// POST /api/internal/whatsapp/resolve-clinic
router.post("/resolve-clinic", internalAuth, async (req, res) => {
  // Only phone_number_id is read. Any clinic_id in body/query is ignored.
  const phoneNumberId = req.body && req.body.phone_number_id;

  if (
    typeof phoneNumberId !== "string" ||
    phoneNumberId.trim().length === 0 ||
    phoneNumberId.trim().length > MAX_PHONE_NUMBER_ID_LENGTH
  ) {
    return sendError(res, "A valid phone_number_id string is required.", 400);
  }

  try {
    const { data, error } = await supabase
      .from("clinics")
      .select("id, status")
      .eq("whatsapp_phone_number_id", phoneNumberId.trim())
      .maybeSingle();

    if (error) {
      console.error("resolve-clinic: database error", error.code || "unknown");
      return sendError(res, "Internal server error.", 500);
    }
    if (!data) return sendError(res, "Clinic not found.", 404);
    if (data.status !== "active") return sendError(res, "Clinic is not active.", 403);

    return res.status(200).json({ success: true, clinic_id: data.id });
  } catch (err) {
    console.error("resolve-clinic: unexpected error", err && err.name);
    return sendError(res, "Internal server error.", 500);
  }
});

// POST /api/internal/whatsapp/business-context  { clinic_id from resolve-clinic }
// The business's settings for the WhatsApp AI. Any error = n8n must not run the AI.
router.post("/business-context", internalAuth, getBusinessContext);

// POST /api/internal/whatsapp/service-prices  { clinic_id from resolve-clinic, service from the AI }
// Exact prices from this business's own list. The AI can choose the service words, never the business.
router.post("/service-prices", internalAuth, servicePrices);

module.exports = router;  