/**
 * ============================================================
 * FILE: src/routes/publicBooking.js
 * PURPOSE: The new booking form (customers, no login). BASE PATH: /api/public/:slug
 *
 * bookingPage turns the public link name into the business; nothing else in the request can.
 * Limits per internet connection: looking at times 40 a minute (each may start one n8n run),
 * finding a booking 30 per 15 minutes (nobody can guess Booking IDs), booking 30 an hour.
 * ============================================================
 */
const express = require("express");
const router = express.Router({ mergeParams: true });
const c = require("../controllers/publicBookingController");
const proxyController = require("../controllers/proxyController");
const { bookingPage } = require("../middleware/bookingPage");
const { bookingRateLimiter, timesRateLimiter, findRateLimiter } = require("../config/rateLimit");

router.use(bookingPage());

router.get("/info", c.getInfo);
router.get("/calendar", c.getCalendar);
router.get("/times", timesRateLimiter, c.getTimes);
router.get("/next-free", timesRateLimiter, c.getNextFree);
router.post("/customer", findRateLimiter, c.getCustomer);
router.post("/book", bookingRateLimiter, c.book);
router.post("/waiting-list", bookingRateLimiter, c.joinWaitingList);
router.post("/find", findRateLimiter, c.phoneFromLink, c.find);
router.post("/move-times", timesRateLimiter, c.phoneFromLink, c.getMoveTimes);
router.post("/reschedule", bookingRateLimiter, c.phoneFromLink, proxyController.rescheduleAppointment);
router.post("/cancel", bookingRateLimiter, c.phoneFromLink, proxyController.cancelAppointment);

module.exports = router;
