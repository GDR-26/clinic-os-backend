/**
 * FILE: src/routes/chatInternal.js
 * BASE PATH: /api/internal/chat   (n8n only: internalAuth runs in src/index.js BEFORE the body is read)
 * clinic_id always comes from resolve-clinic, customer_phone/wa_message_id from WhatsApp's own data.
 */

const express = require("express");
const router = express.Router();
const { internalAuth } = require("../middleware/internalAuth");
const chat = require("../controllers/chatController");
const staffChat = require("../controllers/staffChatController");

router.post("/message-in", internalAuth, chat.messageIn);     // save customer message; is the AI paused?
router.post("/message-out", internalAuth, chat.messageOut);   // save the AI's reply
router.post("/escalate", internalAuth, chat.escalate);        // the AI's handover tool
router.post("/may-reply", internalAuth, staffChat.mayReply);  // just before the AI's answer goes out
router.post("/ai-error", internalAuth, staffChat.aiError);    // the AI failed for this customer
router.post("/housekeeping", internalAuth, chat.housekeeping); // hourly: clean-up + reminder emails

module.exports = router;
