/**
 * FILE: src/routes/waitingList.js
 * PURPOSE: The staff app's waiting list. BASE PATH: /api/waiting-list (verifyToken in index.js).
 * Admins and receptionists of the business only: these rows hold customers' names and numbers.
 */
const express = require("express");
const router = express.Router();
const c = require("../controllers/staffBookingController");
const { requirePermission } = require("../middleware/role");
const { staffClinic } = require("../middleware/staffClinic");

router.use(requirePermission("RESCHEDULE_APPOINTMENT"), staffClinic());

router.get("/", c.listWaiting);
router.post("/check", c.checkWaiting);
router.get("/:id/times", c.waitingTimes);
router.post("/:id/book", c.bookWaiting);
router.delete("/:id", c.removeWaiting);

module.exports = router;
