const crypto = require("crypto");
const { sendError } = require("../utils/response");

/**
 * hasValidInternalKey - true only when the request carries the correct
 * x-replyo-internal-key header (timing-safe compare). Never throws.
 * Also used by the global rate limiter (src/config/rateLimit.js) so that
 * trusted n8n calls are not counted against the 100/min per-IP limit.
 * Requests with a missing or wrong key are still counted.
 */
const hasValidInternalKey = (req) => {
  const expected = process.env.N8N_INTERNAL_API_KEY;
  if (!expected) return false;

  const provided = req && typeof req.get === "function" ? req.get("x-replyo-internal-key") : undefined;
  if (typeof provided !== "string" || provided.length === 0) return false;

  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");

  // timingSafeEqual throws on different lengths, so check length first
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

const internalAuth = (req, res, next) => {
  // Fail closed if the server is not configured
  if (!process.env.N8N_INTERNAL_API_KEY) {
    console.error("internalAuth: N8N_INTERNAL_API_KEY is not configured");
    return sendError(res, "Internal server error.", 500);
  }

  if (!hasValidInternalKey(req)) {
    return sendError(res, "Unauthorized.", 401);
  }

  next();
};

module.exports = { internalAuth, hasValidInternalKey };