/**
 * ============================================================
 * FILE: src/config/rateLimit.js
 * PURPOSE: Limits how many requests a user can make
 *
 * WHY THIS FILE EXISTS:
 * Without rate limiting, someone could:
 * - Spam login 1000 times to guess a password (brute force)
 * - Flood our booking system with fake requests
 * - Crash our server with too many requests (DDoS)
 *
 * We have different limits for different types of requests:
 * - Login: Very strict (5 attempts per 15 mins)
 * - Booking: Moderate (30 per hour)
 * - General: Lenient (100 per minute)
 * ============================================================
 */

const rateLimit = require("express-rate-limit");
const { hasValidInternalKey } = require("../middleware/internalAuth");

// ─────────────────────────────────────────
// GLOBAL RATE LIMITER
// Applied to ALL routes — basic protection
// ─────────────────────────────────────────
const globalRateLimiter = rateLimit({
  windowMs: 1 * 60 * 1000, // 1 minute window
  max: 100,                  // Max 100 requests per minute per IP
  message: {
    success: false,
    message: "Too many requests. Please slow down and try again in a minute.",
  },
  standardHeaders: true,  // Send rate limit info in response headers
  legacyHeaders: false,
  // Trusted n8n calls (correct x-replyo-internal-key) are not counted here:
  // all of n8n shares ONE IP, so 100/min would cap every clinic together.
  // Internal routes keep their own limits (e.g. knowledgeRetrieveRateLimiter).
  // A missing or wrong key is still counted, so key-guessing stays limited.
  skip: (req) => hasValidInternalKey(req),
});

// ─────────────────────────────────────────
// LOGIN RATE LIMITER
// Very strict — prevents password brute force attacks
// ─────────────────────────────────────────
const loginRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minute window
  max: 5,                    // Max 5 login attempts per 15 mins per IP
  message: {
    success: false,
    message:
      "Too many login attempts from this device. Please wait 15 minutes and try again.",
  },
  standardHeaders: true,
  legacyHeaders: false,

  // Skip rate limit for successful requests
  // (We only want to limit FAILED attempts)
  skipSuccessfulRequests: true,
});

// ─────────────────────────────────────────
// BOOKING RATE LIMITER
// Moderate — prevents spam bookings
// ─────────────────────────────────────────
const bookingRateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour window
  max: 30,                   // Max 30 booking attempts per hour per IP
  message: {
    success: false,
    message: "Too many booking requests. Please try again later.",
  },
  standardHeaders: true,
  legacyHeaders: false,
});

// ─────────────────────────────────────────
// NEW BOOKING FORM (per internet connection)
// times: each look may start one n8n run. find: Booking IDs can't be guessed by trying.
// ─────────────────────────────────────────
const timesRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 40,
  message: { success: false, message: "Too many tries. Please wait a minute and try again." },
  standardHeaders: true,
  legacyHeaders: false,
});
const findRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: { success: false, message: "Too many tries. Please wait 15 minutes and try again." },
  standardHeaders: true,
  legacyHeaders: false,
});

// ─────────────────────────────────────────
// PASSWORD RESET RATE LIMITER
// Strict — prevents email spam
// ─────────────────────────────────────────
const passwordResetRateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour window
  max: 3,                    // Max 3 reset emails per hour per IP
  message: {
    success: false,
    message: "Too many password reset requests. Please try again in an hour.",
  },
  standardHeaders: true,
  legacyHeaders: false,
});

// ─────────────────────────────────────────
// KNOWLEDGE RATE LIMITERS
// Counted per logged-in USER (verifyToken runs first), not per IP
// ─────────────────────────────────────────
const knowledgeKey = (req) => (req.user && req.user.id ? `user:${req.user.id}` : req.ip);

const knowledgeRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60, // 60 knowledge requests per minute per user
  keyGenerator: knowledgeKey,
  message: {
    success: false,
    message: "Too many knowledge requests. Please slow down and try again in a minute.",
  },
  standardHeaders: true,
  legacyHeaders: false,
});

const knowledgeUploadRateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 20, // 20 uploads per hour per user
  keyGenerator: knowledgeKey,
  message: {
    success: false,
    message: "Too many uploads. Please try again later.",
  },
  standardHeaders: true,
  legacyHeaders: false,
});

// Change password (signed in). Counted per USER: 5 tries per 15 minutes, so nobody can
// guess the current password on an unattended, signed-in computer.
const changePasswordRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  keyGenerator: knowledgeKey,
  message: {
    success: false,
    message: "Too many attempts. Please wait 15 minutes and try again.",
  },
  standardHeaders: true,
  legacyHeaders: false,
});

// Internal retrieval (n8n). Counted per IP, generous: a busy clinic sends many patient messages.
const retrieveMax = Number.parseInt(process.env.KNOWLEDGE_RETRIEVE_RATE_LIMIT_PER_MIN, 10);
const knowledgeRetrieveRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: Number.isInteger(retrieveMax) && retrieveMax > 0 ? retrieveMax : 300,
  message: {
    success: false,
    message: "Too many search requests. Please slow down and try again in a minute.",
  },
  standardHeaders: true,
  legacyHeaders: false,
});

module.exports = {
  globalRateLimiter,
  loginRateLimiter,
  bookingRateLimiter,
  timesRateLimiter,
  findRateLimiter,
  passwordResetRateLimiter,
  knowledgeRateLimiter,
  knowledgeUploadRateLimiter,
  knowledgeRetrieveRateLimiter,
  changePasswordRateLimiter,
};
