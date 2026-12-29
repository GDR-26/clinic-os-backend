/**
 * ============================================================
 * FILE: src/index.js
 * PURPOSE: Main entry point for the Replyo backend API
 *
 * WHY THIS FILE EXISTS:
 * This is where our Express server starts. It:
 * - Loads all environment variables
 * - Sets up security middleware (helmet, cors, rate limiting)
 * - Connects all API routes
 * - Starts listening for requests
 *
 * CONNECTS TO:
 * - config/   → loads settings
 * - middleware/ → security layers
 * - routes/   → API endpoints
 * ============================================================
 */

// Load environment variables FIRST before anything else
require("dotenv").config();

const express = require("express");
const helmet = require("helmet");
const cors = require("cors");

// Import our custom config and routes
const { corsOptions } = require("./config/cors");
const { globalRateLimiter } = require("./config/rateLimit");
const authRoutes = require("./routes/auth");
const userRoutes = require("./routes/users");
const clinicRoutes = require("./routes/clinic");
const apiKeyRoutes = require("./routes/apiKeys");
const proxyRoutes = require("./routes/proxy");
const auditRoutes = require("./routes/audit");
const dashboardRoutes = require("./routes/dashboard");
const whatsappInternalRoutes = require("./routes/whatsapp");
const knowledgeInternalRoutes = require("./routes/knowledgeInternal");
const knowledgeRoutes = require("./routes/knowledge");
const reminderInternalRoutes = require("./routes/reminders");
const chatInternalRoutes = require("./routes/chatInternal");
const chatRoutes = require("./routes/chat");
const publicBookingRoutes = require("./routes/publicBooking");
const waitingListRoutes = require("./routes/waitingList");
const { internalAuth } = require("./middleware/internalAuth");
const { startKnowledgeWorkerIfEnabled } = require("./services/knowledgeWorker");
const { startBookingCheckerIfEnabled } = require("./services/appointmentService");
const { getWaitingListService } = require("./services/waitingListService");
const { getVisitMessageService } = require("./services/visitMessageService");
const { bookingStore } = require("./config/bookingStore");

// Import auth middleware — protects routes that need login
const { verifyToken } = require("./middleware/auth");

// ─────────────────────────────────────────
// CREATE EXPRESS APP
// ─────────────────────────────────────────
const app = express();

// ─────────────────────────────────────────
// TRUST PROXY
// Railway runs behind a reverse proxy
// This tells Express to trust the X-Forwarded-For header
// Required for rate limiting to work correctly
// ─────────────────────────────────────────
app.set("trust proxy", 1);

// ─────────────────────────────────────────
// SECURITY MIDDLEWARE
// These run on EVERY request before it reaches any route
// ─────────────────────────────────────────

// Helmet adds important HTTP security headers automatically
// e.g. prevents clickjacking, XSS, etc.
app.use(helmet());

// CORS — controls which websites can call our API
// Without this, any website could call our backend
app.use(cors(corsOptions));

// n8n's reminder jobs send a whole Sheet of booking rows, which is bigger than 10kb.
// The key is checked FIRST, so only n8n can ever send a body this large.
app.use("/api/internal/reminders", internalAuth, express.json({ limit: "512kb" }));

// A WhatsApp message may be 4,096 characters; in Indian scripts that is up to ~12 KB. Key checked first.
app.use("/api/internal/chat", internalAuth, express.json({ limit: "64kb" }));

// Parse incoming JSON request bodies
app.use(express.json({ limit: "10kb" })); // Limit body size to prevent abuse

// Apply global rate limiting to all requests
// Prevents someone from spamming our API
app.use(globalRateLimiter);

// ─────────────────────────────────────────
// HEALTH CHECK ROUTE
// Used by Railway/monitoring to check if server is alive
// ─────────────────────────────────────────
app.get("/health", (req, res) => {
  res.status(200).json({
    success: true,
    message: "Replyo API is running",
    environment: process.env.NODE_ENV,
    timestamp: new Date().toISOString(),
  });
});

// ─────────────────────────────────────────
// PUBLIC ROUTES (no login required)
// ─────────────────────────────────────────
app.use("/api/auth", authRoutes); // Login, logout, reset password
app.use("/api/public/:slug", publicBookingRoutes); // New booking form: the business comes from its public link name

// ─────────────────────────────────────────
// PROTECTED ROUTES (login required)
// verifyToken middleware checks JWT before allowing access
// ─────────────────────────────────────────
app.use("/api/users", verifyToken, userRoutes);                 // User management
app.use("/api/clinic", verifyToken, clinicRoutes);              // Clinic settings
app.use("/api/keys", verifyToken, apiKeyRoutes);                // API key management
app.use("/api/proxy", proxyRoutes);                             // n8n webhook proxy (mixed auth)
app.use("/api/waiting-list", verifyToken, waitingListRoutes);    // Waiting list (own business, admins and receptionists)
app.use("/api/dashboard-data", dashboardRoutes);                // Secure proxy for n8n dashboard data (JWT check is inside the route itself)
app.use("/api/audit", verifyToken, auditRoutes);                // Audit logs
app.use("/api/internal/knowledge", knowledgeInternalRoutes);    // INTERNAL: knowledge search for n8n (API-key auth inside the route)
app.use("/api/internal/whatsapp", whatsappInternalRoutes);      // INTERNAL ROUTES (n8n only, API-key auth inside the route, NOT JWT)
app.use("/api/internal/reminders", reminderInternalRoutes);     // INTERNAL: reminder/review/no-show plan for n8n's scheduled jobs
app.use("/api/internal/chat", chatInternalRoutes);              // INTERNAL: WhatsApp chat log + handovers (n8n)
app.use("/api/chat", verifyToken, chatRoutes);                  // AI Receptionist page (own business only)
app.use("/api/knowledge", verifyToken, knowledgeRoutes);        // Knowledge base: document upload (login required, admin/super_admin only)


// ─────────────────────────────────────────
// 404 HANDLER
// Catches any request that didn't match a route above
// ─────────────────────────────────────────
app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: `Route ${req.method} ${req.path} not found`,
  });
});

// ─────────────────────────────────────────
// GLOBAL ERROR HANDLER
// Catches any unhandled errors from routes/controllers
// Always put this LAST
// ─────────────────────────────────────────
app.use((err, req, res, next) => {
  // Log error for debugging (don't expose details to client)
  console.error("Unhandled error:", err.message);

  res.status(err.status || 500).json({
    success: false,
    message:
      process.env.NODE_ENV === "production"
        ? "Something went wrong. Please try again."
        : err.message, // Show real error only in development
  });
});

// ─────────────────────────────────────────
// START SERVER
// ─────────────────────────────────────────
const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log(`\nReplyo backend`);
  console.log(`Bookings are kept in: ${bookingStore()}`);
  console.log(`✅ Server running on port ${PORT}`);
  console.log(`🌍 Environment: ${process.env.NODE_ENV}`);
  console.log(`📡 Health check: http://localhost:${PORT}/health\n`);
});


// Knowledge worker: runs ONLY when RUN_KNOWLEDGE_WORKER=true
const knowledgeWorker = startKnowledgeWorkerIfEnabled();
if (knowledgeWorker) {
  const shutdown = async (signal) => {
    console.log(`${signal} received: stopping the knowledge worker...`);
    await knowledgeWorker.stop();
    process.exit(0);
  };
  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));
}

// Booking checker (multi-staff Part 2): every 5 minutes it settles bookings whose n8n outcome was
// unknown, from evidence only (never frees a time on a guess). On unless RUN_BOOKING_CHECKER=false.
// The same clock looks after the waiting list (days still to check, old rows and links deleted).
// New way (BOOKING_STORE): reminders, review requests and "book again?" messages go out on this clock too.
startBookingCheckerIfEnabled(process.env, { alsoRun: [() => getWaitingListService().round(), () => getVisitMessageService().sendDue()] });


module.exports = app;
