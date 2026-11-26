const crypto = require("crypto");
const { sendError } = require("../utils/response");

const internalAuth = (req, res, next) => {
  const expected = process.env.N8N_INTERNAL_API_KEY;

  // Fail closed if the server is not configured
  if (!expected) {
    console.error("internalAuth: N8N_INTERNAL_API_KEY is not configured");
    return sendError(res, "Internal server error.", 500);
  }

  const provided = req.get("x-replyo-internal-key");
  if (typeof provided !== "string" || provided.length === 0) {
    return sendError(res, "Unauthorized.", 401);
  }

  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");

  // timingSafeEqual throws on different lengths, so check length first
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return sendError(res, "Unauthorized.", 401);
  }

  next();
};

module.exports = { internalAuth };