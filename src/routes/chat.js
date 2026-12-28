/**
 * FILE: src/routes/chat.js
 * BASE PATH: /api/chat   (login required: verifyToken runs in src/index.js)
 * The AI Receptionist page. Every query is limited to the caller's OWN business
 * (enforceClinicIsolation). Super admins are refused: chats are private to the business.
 */

const express = require("express");
const router = express.Router();
const { enforceClinicIsolation } = require("../middleware/clinic");
const chat = require("../controllers/chatController");
const staffChat = require("../controllers/staffChatController");
const unanswered = require("../controllers/unansweredController");
const { requireAdmin } = require("../middleware/role");
const { knowledgeRateLimiter } = require("../config/rateLimit");

router.use(enforceClinicIsolation);

router.get("/summary", chat.summary);                               // open handovers (menu badge)
router.get("/conversations", chat.listConversations);               // chat list
router.get("/conversations/:id/messages", chat.listMessages);       // one chat
router.post("/conversations/:id/take-over", staffChat.takeOver);      // staff take the chat -> AI silent
router.post("/conversations/:id/messages", staffChat.sendMessage);    // staff write to the customer
router.get("/escalations", chat.listEscalations);                   // handovers
router.post("/escalations/:id/resolve", chat.resolveEscalation);    // staff resolve -> AI back on

// Questions the AI couldn't answer: admins only
router.get("/questions", requireAdmin, unanswered.listQuestions);
router.post("/questions/:id/check", requireAdmin, knowledgeRateLimiter, unanswered.checkQuestion); // search again
router.put("/questions/:id", requireAdmin, unanswered.setQuestionStatus);                          // done, ignored, open

module.exports = router;
