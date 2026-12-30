/**
 * ============================================================
 * FILE: src/services/chatService.js
 * PURPOSE: Rules for the AI Receptionist page: checking WhatsApp chat messages before they are
 *          saved, the handover (human escalation) types and the reply the customer gets, when a
 *          staff reminder email is due, and the two chat settings (keep-time, AI restart).
 *
 * WHY THIS FILE EXISTS:
 * Chats are stored for the first time. Every value that reaches the database or an email must be
 * checked here first. Nothing in this file talks to the database, so it is easy to test.
 *
 * HOW IT CONNECTS:
 * Used by src/controllers/chatController.js and src/services/businessSettingsService.js (settings).
 * Tables: chat_conversations, chat_messages, chat_escalations (AI Receptionist SQL, outside this
 * repo). Handovers are created ONLY by the database function open_chat_escalation(), which locks
 * the chat and closes expired handovers first.
 * ============================================================
 */

// ── settings (Settings page, admin only) ──
const CHAT_COLUMNS = ["chat_retention_days", "escalation_auto_resume_hours"];
// = the live database defaults (keep-time 30 since 2026-12-19; AI restart = never).
const CHAT_DEFAULTS = Object.freeze({ chat_retention_days: 30, escalation_auto_resume_hours: 0 });
const RETENTION_CHOICES = [30, 60, 90, 180, 365];
const AUTO_RESUME_CHOICES = [0, 24, 48];

/** The chat fields from a Settings PUT body: { updates } (only the fields sent) or { error }. */
const checkChatSettingUpdates = (body = {}) => {
  const u = {};
  if (body.chat_retention_days !== undefined) {
    if (!RETENTION_CHOICES.includes(body.chat_retention_days)) return { error: "Keep chats for 30, 60, 90, 180 or 365 days." };
    u.chat_retention_days = body.chat_retention_days;
  }
  if (body.escalation_auto_resume_hours !== undefined) {
    if (!AUTO_RESUME_CHOICES.includes(body.escalation_auto_resume_hours)) return { error: "AI restart after a handover must be never, 24 or 48 hours." };
    u.escalation_auto_resume_hours = body.escalation_auto_resume_hours;
  }
  return { updates: u };
};

// ── checking what n8n sends ──
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (v) => typeof v === "string" && UUID_RE.test(v);
// eslint-disable-next-line no-control-regex
const CONTROL_EXCEPT_NEWLINE = /[\u0000-\u0009\u000b-\u001f\u007f]/g;
// eslint-disable-next-line no-control-regex
const ANY_CONTROL = /[\u0000-\u001f\u007f]/g;

const MAX_BODY = 4096; // same limit as the table
const MAX_NAME = 80;

/** WhatsApp's customer id (wa_id): digits only, 8-15 long. A leading + or spaces are removed. */
const cleanPhone = (v) => {
  if (typeof v !== "string" && typeof v !== "number") return null;
  const digits = String(v).replace(/[\s+-]/g, "");
  return /^[0-9]{8,15}$/.test(digits) ? digits : null;
};

/** A message text: newlines kept, other control characters removed, cut to 4096 characters. */
const cleanBody = (v) => {
  if (typeof v !== "string") return null;
  const text = v.replace(/\r\n?/g, "\n").replace(CONTROL_EXCEPT_NEWLINE, "").trim();
  if (!text) return null;
  return Array.from(text).slice(0, MAX_BODY).join("");
};

/** The WhatsApp profile name: one line, cut to 80 characters; empty = not saved. */
const cleanName = (v) => {
  if (typeof v !== "string") return null;
  // < > { } are dropped: the customer chooses this name, and it is shown to staff and in emails
  const name = v.replace(ANY_CONTROL, " ").replace(/[<>{}]/g, "").replace(/\s+/g, " ").trim();
  return name ? Array.from(name).slice(0, MAX_NAME).join("") : null;
};

/** Meta's message id (wamid...). Used only to drop a message WhatsApp delivers twice. */
const cleanWaMessageId = (v) => (typeof v === "string" && /^[A-Za-z0-9._:=+/-]{1,128}$/.test(v) ? v : null);

/** The customer's message as sent by n8n: { value } or { error }. clinic_id is checked by the controller. */
const checkIncoming = (body = {}) => {
  const phone = cleanPhone(body.customer_phone);
  if (!phone) return { error: "A valid customer_phone (WhatsApp number, digits only) is required." };
  const text = cleanBody(body.body);
  if (!text) return { error: "The message text is empty." };
  if (body.wa_message_id !== undefined && body.wa_message_id !== null && !cleanWaMessageId(body.wa_message_id)) {
    return { error: "wa_message_id is not valid." };
  }
  return { value: { customer_phone: phone, customer_name: cleanName(body.customer_name), body: text, wa_message_id: cleanWaMessageId(body.wa_message_id) } };
};

/** The AI's (or a system) reply as sent by n8n: { value } or { error }. */
const checkOutgoing = (body = {}) => {
  if (!isUuid(body.conversation_id)) return { error: "A valid conversation_id is required." };
  const text = cleanBody(body.body);
  if (!text) return { error: "The reply text is empty." };
  const sender = body.sender === undefined ? "ai" : body.sender;
  if (!["ai", "system"].includes(sender)) return { error: "sender must be ai or system." };
  return { value: { conversation_id: body.conversation_id.toLowerCase(), body: text, sender } };
};

// ── handovers ──
const ESCALATION_TYPES = {
  asked_for_person: "Asked to talk to a person",
  cant_answer: "The AI couldn't answer",
  complaint: "Complaint",
  urgent_safety: "Urgent or safety",
};
// Shown in the app and emails. "staff_takeover" is made by staff only: the AI's tool can't choose it.
const TYPE_LABELS = { ...ESCALATION_TYPES, staff_takeover: "Taken over by staff" };
const SERIOUS = ["complaint", "urgent_safety"];

/** The AI's handover tool call: { value: { type, reason } } or { error }. The AI picks type and reason, never the business or chat. */
const checkEscalation = (body = {}) => {
  if (!Object.prototype.hasOwnProperty.call(ESCALATION_TYPES, body.type)) {
    return { error: `type must be one of: ${Object.keys(ESCALATION_TYPES).join(", ")}.` };
  }
  if (!isUuid(body.conversation_id)) return { error: "A valid conversation_id is required." };
  const raw = typeof body.reason === "string" ? body.reason.replace(ANY_CONTROL, " ").replace(/\s+/g, " ").trim() : "";
  // The reason is a short summary written by the AI. Kept short so no whole chat text is stored.
  const reason = Array.from(raw).slice(0, 200).join("");
  if (Array.from(reason).length < 3) return { error: "A short reason (3 to 200 characters) is required." };
  return { value: { type: body.type, reason, conversation_id: body.conversation_id.toLowerCase() } };
};

/**
 * The message the customer gets after a handover. Fixed sentences (not AI-written), so the promise
 * to the customer is always the same. handoverPhone/emergencyNote come from Settings (already checked
 * as one safe line when saved).
 */
const handoverReply = (type, { handoverPhone = null, emergencyNote = null } = {}) => {
  const call = handoverPhone ? ` If it's urgent, you can also call us on ${handoverPhone}.` : "";
  if (type === "urgent_safety") {
    const note = emergencyNote ? ` ${emergencyNote}` : " If this is a medical emergency, please contact your nearest emergency service now.";
    return `I've alerted our team and someone will contact you as soon as possible.${note}${handoverPhone ? ` You can also call us on ${handoverPhone}.` : ""}`;
  }
  if (type === "complaint") {
    return `I'm sorry about this. I've passed your message to our team and a staff member will contact you personally.${call}`;
  }
  return `I've passed your request to our team and a staff member will get back to you here soon.${call}`;
};

/**
 * Fixed text for a customer who writes again while their chat is paused (never AI-written).
 * Tells them the chat is paused, that the team has their messages, and what to do in an emergency.
 */
const waitingReply = ({ handoverPhone = null, emergencyNote = null } = {}) => {
  const emergency = emergencyNote ? ` ${emergencyNote}` : " If this is an emergency, please contact your nearest emergency service.";
  return `Your chat is paused until our team contacts you. They have your messages and will get back to you soon.${emergency}${handoverPhone ? ` You can also call us on ${handoverPhone}.` : ""}`;
};

// ── too many messages from one customer ──
// Every message starts the AI, which costs money. Counted here because n8n forgets between runs.
const MAX_MESSAGES_PER_HOUR = 30;
const tooManyReply = ({ handoverPhone = null, emergencyNote = null } = {}) => {
  const emergency = emergencyNote ? ` ${emergencyNote}` : " If this is an emergency, please contact your nearest emergency service.";
  return `You've sent a lot of messages in a short time, so our assistant is taking a break. Please try again in an hour.${emergency}${handoverPhone ? ` You can also call us on ${handoverPhone}.` : ""}`;
};

// ── a customer writes again while waiting ──
const WAITING_REPLY_EVERY_MS = 3 * 60 * 60 * 1000; // the paused text: at most once per 3 hours per chat
const WROTE_AGAIN_EVERY_MS = 60 * 60 * 1000;       // the "wrote again" staff email: at most once per hour per handover

/**
 * Is the paused text due? lastSystemAt = when the chat last got a system message (or null).
 * Due if it never got one since this handover started, or the last one is 3+ hours old.
 */
const waitingReplyDue = (esc, lastSystemAt, now = new Date()) => {
  if (!esc || esc.status !== "open") return false;
  if (!lastSystemAt) return true;
  const last = new Date(lastSystemAt).getTime();
  if (last < new Date(esc.created_at).getTime()) return true; // from an earlier handover
  return now.getTime() - last >= WAITING_REPLY_EVERY_MS;
};

/** Is a "customer wrote again" email due? Not within an hour of the last email; never past the email limit. */
const wroteAgainDue = (esc, now = new Date()) => {
  if (!esc || esc.status !== "open") return false;
  if ((Number(esc.alert_count) || 0) >= MAX_ALERTS) return false;
  if (!esc.last_alert_at) return true;
  return now.getTime() - new Date(esc.last_alert_at).getTime() >= WROTE_AGAIN_EVERY_MS;
};

// ── staff reminder emails for handovers that are still open ──
const FIRST_REMINDER_MS = 4 * 60 * 60 * 1000;
const LATER_REMINDER_MS = 24 * 60 * 60 * 1000;
const MAX_ALERTS = 30;

/**
 * Is a reminder email due for this open handover? The first email goes when it is created
 * (alert_count 1). Then: one reminder 4 hours later, then one a day, at most 30 emails in all.
 */
const reminderDue = (esc, now = new Date()) => {
  if (!esc || esc.status !== "open") return false;
  const count = Number(esc.alert_count) || 0;
  if (count >= MAX_ALERTS) return false;
  const last = esc.last_alert_at ? new Date(esc.last_alert_at).getTime() : null;
  if (count === 0 || last === null) return true; // the first email failed: try again
  const wait = count === 1 ? FIRST_REMINDER_MS : LATER_REMINDER_MS;
  return now.getTime() - last >= wait;
};

/** The phone number shown to staff, for example +919876543210. */
const displayPhone = (digits) => (digits ? `+${digits}` : "");

module.exports = {
  CHAT_COLUMNS,
  CHAT_DEFAULTS,
  RETENTION_CHOICES,
  AUTO_RESUME_CHOICES,
  checkChatSettingUpdates,
  isUuid,
  cleanPhone,
  cleanBody,
  cleanName,
  cleanWaMessageId,
  checkIncoming,
  checkOutgoing,
  ESCALATION_TYPES,
  TYPE_LABELS,
  SERIOUS,
  checkEscalation, 
  handoverReply,
  waitingReply,
  MAX_MESSAGES_PER_HOUR,
  tooManyReply,
  waitingReplyDue,
  wroteAgainDue,
  WAITING_REPLY_EVERY_MS,
  WROTE_AGAIN_EVERY_MS,
  reminderDue,
  MAX_ALERTS,
  displayPhone,
};
