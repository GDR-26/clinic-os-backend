/**
 * FILE: src/routes/reminders.js
 * BASE PATH: /api/internal/reminders   (n8n only: internalAuth runs in src/index.js BEFORE the body is read)
 */

const express = require("express");
const router = express.Router();
const { internalAuth } = require("../middleware/internalAuth");
const { reminderPlan } = require("../controllers/reminderController");

// POST /api/internal/reminders/plan  { clinic_id, job, rows }
// Who gets a reminder, review request or no-show follow-up now, with the finished text.
router.post("/plan", internalAuth, reminderPlan);

module.exports = router;
