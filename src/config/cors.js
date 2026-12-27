/**
 * ============================================================
 * FILE: src/config/cors.js
 * PURPOSE: Controls which websites can call our API
 *
 * WHY THIS FILE EXISTS:
 * Without CORS restrictions, ANY website could call our API.
 * We only want our frontend to be able to call our backend.
 *
 * CORS (Cross-Origin Resource Sharing) is a browser security
 * feature. Our server tells browsers:
 * "Only allow requests from these specific domains."
 * ============================================================
 */

// List of domains allowed to call our API
const ALLOWED_ORIGINS = [
  "https://smile-dental-appointment.netlify.app",       // Patient booking form
  "https://smile-dental-dash.netlify.app",             // Staff dashboard
  "http://localhost:3000",                             // Local development
  "http://localhost:3001",                             // Booking form, local development
  "http://localhost:5173",                             // Vite dev server
  "http://localhost:8080",                             // Other local dev
];

/**
 * More websites from the Railway setting ALLOWED_ORIGINS_EXTRA (comma separated), so a new address for the
 * booking form or the staff app needs no code change. Only complete https:// addresses count; "*" or a
 * half address is ignored.
 */
const extraOrigins = (value = process.env.ALLOWED_ORIGINS_EXTRA) => String(value || "").split(",").map((s) => s.trim().replace(/\/$/, ""))
  .filter((s) => /^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(s)).map((s) => s.toLowerCase());

const corsOptions = {
  // Check if the request origin is in our allowed list
  origin: (origin, callback) => {
    // Allow requests with no origin (e.g. mobile apps, Postman, server-to-server)
    if (!origin) {
      return callback(null, true);
    }

    if (ALLOWED_ORIGINS.includes(origin) || extraOrigins().includes(origin.toLowerCase())) {
      // Origin is allowed
      callback(null, true);
    } else {
      // Origin is NOT allowed — block the request
      callback(new Error(`CORS: Origin ${origin} is not allowed`));
    }
  },

  // Which HTTP methods are allowed
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],

  // Which headers the frontend can send
  allowedHeaders: ["Content-Type", "Authorization", "X-API-Key"],

  // Allow cookies and auth headers to be sent
  credentials: true,

  // Cache preflight response for 24 hours
  // (reduces OPTIONS requests from browser)
  maxAge: 86400,
};

module.exports = { corsOptions, ALLOWED_ORIGINS, extraOrigins };
