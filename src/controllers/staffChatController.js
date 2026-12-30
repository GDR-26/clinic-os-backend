/**
 * ============================================================
 * FILE: src/controllers/staffChatController.js
 * PURPOSE: Staff take over a WhatsApp chat and answer from the app.
 *
 *   App (login, src/routes/chat.js), own business, admin or receptionist:
 *   POST /api/chat/conversations/:id/take-over  { force? }             the AI goes silent, this person has the chat
 *   POST /api/chat/conversations/:id/messages   { body, client_key }   send one WhatsApp message
 *   (giving the chat back = POST /api/chat/escalations/:id/resolve in chatController.js)
 *
 *   n8n only (internal key, src/routes/chatInternal.js):
 *   POST /api/internal/chat/may-reply  { clinic_id, conversation_id }  just before the AI's answer goes out
 *   POST /api/internal/chat/ai-error   { clinic_id, conversation_id, body? }  the AI failed: mark it, email admins
 *
 * WHY THIS FILE EXISTS:
 * Until now staff could read chats but not answer them, and nobody at the business saw an AI error.
 *
 * HOW IT CONNECTS:
 * take_over_chat() (database) decides who has the chat. n8n "Send Staff Message" holds the WhatsApp
 * key and sends the text. A message is saved BEFORE it is sent, and client_key makes a double click
 * one message. The customer's number always comes from the saved chat, never from the browser.
 * ============================================================
 */
const supabase = require("../config/supabase");
const n8nService = require("../services/n8nService");
const { sendSuccess, sendError } = require("../utils/response");
const { createAuditLog, AUDIT_ACTIONS, getClientIp } = require("../middleware/audit");
const { isUuid, cleanBody } = require("../services/chatService");
const { canWrite, replyWindow, checkStaffMessage, sendOutcome, shownDelivery } = require("../services/staffChatService");
const { answerFacts } = require("./businessSettingsController");
const { checkAnswer, clearlyFine } = require("../services/aiGuardService");
const { fail, ownBusiness, ownChat, activeClinic, staffNames, emailAdmins, lastCustomerMessageAt } = require("./chatController");

const ALERT_EVERY_MS = 60 * 60 * 1000;
const WINDOW_CLOSED = "WhatsApp only allows a message within 24 hours of the customer's last one. Please call them, or wait until they write again.";

/** Shared start: own business, a person who may write, a valid chat id. Returns { clinicId, id } or null. */
const writer = (req, res) => {
  const clinicId = ownBusiness(req, res);
  if (!clinicId) return null;
  if (!canWrite(req.user)) { sendError(res, "Only admins and receptionists can answer customers.", 403); return null; }
  const id = req.params && req.params.id;
  if (!isUuid(id)) { sendError(res, "Invalid chat id.", 400); return null; }
  return { clinicId, id: id.toLowerCase() };
};

const takeOver = async (req, res) => {
  const w = writer(req, res);
  if (!w) return undefined;
  try {
    const { data, error } = await supabase.rpc("take_over_chat", {
      p_clinic_id: w.clinicId, p_conversation_id: w.id, p_user_id: req.user.id, p_force: Boolean(req.body && req.body.force === true),
    });
    if (error && error.code === "P0002") return sendError(res, "Chat not found.", 404);
    if (error || !data) throw error || new Error("bad result");
    if (data.status === "taken") {
      const names = await staffNames(w.clinicId, [data.taken_by]);
      const name = names[data.taken_by] || "Another staff member";
      return sendError(res, `${name} is handling this chat.`, 409, { reason: "taken", name });
    }
    if (data.status !== "mine") throw new Error("bad result");
    await createAuditLog({
      action: AUDIT_ACTIONS.CHAT_TAKEN_OVER, userId: req.user.id, clinicId: w.clinicId,
      details: { escalation_id: data.escalation_id, from_user: data.previous || null }, ipAddress: getClientIp(req),
    });
    return sendSuccess(res, "You are handling this chat. The AI is silent.", { escalation_id: data.escalation_id });
  } catch (error) {
    return fail(res, "take-over", error);
  }
};

const publicMessage = (m, name) => ({
  id: m.id, direction: "out", sender: "staff", body: m.body, created_at: m.created_at, delivery: shownDelivery(m), staff_name: name || null,
});
const MESSAGE_COLUMNS = "id, body, created_at, delivery, staff_user_id";

const sendMessage = async (req, res) => {
  const w = writer(req, res);
  if (!w) return undefined;
  const { value, error: problem } = checkStaffMessage(req.body || {});
  if (problem) return sendError(res, problem, 400);
  try {
    const chat = await ownChat(res, w.clinicId, w.id, "id, customer_phone");
    if (!chat) return undefined;
    const { data: open, error: openError } = await supabase.from("chat_escalations").select("id, taken_by")
      .eq("clinic_id", w.clinicId).eq("conversation_id", chat.id).eq("status", "open").maybeSingle();
    if (openError) throw openError;
    if (!open || open.taken_by !== req.user.id) return sendError(res, "Press Take over first. Someone else may be handling this chat now.", 409, { reason: "not_yours" });
    if (!replyWindow(await lastCustomerMessageAt(w.clinicId, chat.id)).open) return sendError(res, WINDOW_CLOSED, 409, { reason: "window_closed" });
    const { data: clinic, error: clinicError } = await supabase.from("clinics").select("whatsapp_phone_number_id").eq("id", w.clinicId).maybeSingle();
    if (clinicError) throw clinicError;
    if (!clinic || !clinic.whatsapp_phone_number_id) return sendError(res, "WhatsApp isn't connected for this business.", 409, { reason: "not_connected" });
    const name = (await staffNames(w.clinicId, [req.user.id]))[req.user.id];

    const { data: saved, error: saveError } = await supabase.from("chat_messages").insert({
      clinic_id: w.clinicId, conversation_id: chat.id, direction: "out", sender: "staff", body: value.body,
      staff_user_id: req.user.id, delivery: "sending", client_key: value.client_key,
    }).select(MESSAGE_COLUMNS).single();
    if (saveError && saveError.code === "23505") { // double click, or the app asked again: never a second send
      const { data: first, error: firstError } = await supabase.from("chat_messages").select(MESSAGE_COLUMNS)
        .eq("clinic_id", w.clinicId).eq("conversation_id", chat.id).eq("client_key", value.client_key).maybeSingle();
      if (firstError || !first) throw firstError || new Error("message not found");
      return sendSuccess(res, "Message", { message: publicMessage(first, name) });
    }
    if (saveError || !saved) throw saveError || new Error("message not saved");

    let result = null;
    try {
      result = await n8nService.sendStaffMessage({ to: chat.customer_phone, text: value.body, phone_number_id: clinic.whatsapp_phone_number_id }, w.clinicId);
    } catch (error) {
      console.error("chat staff send: outcome unknown", (error && error.name) || "unknown");
    }
    const delivery = sendOutcome(result);
    const now = new Date().toISOString();
    const { error: updateError } = await supabase.from("chat_messages")
      .update({ delivery, ...(delivery === "sent" ? { wa_message_id: result.wa_message_id.slice(0, 128) } : {}) })
      .eq("id", saved.id).eq("clinic_id", w.clinicId);
    if (updateError) console.error("chat staff send: result not saved", updateError.code || "unknown"); // shown as "not confirmed" later
    if (delivery !== "failed") {
      // Newest chat first in the list, and no "still waiting" emails while staff are writing.
      const { error: e1 } = await supabase.from("chat_conversations").update({ last_message_at: now, updated_at: now }).eq("id", chat.id).eq("clinic_id", w.clinicId);
      const { error: e2 } = await supabase.from("chat_escalations").update({ last_alert_at: now }).eq("id", open.id).eq("clinic_id", w.clinicId).eq("status", "open");
      if (e1 || e2) console.error("chat staff send: list not updated", (e1 || e2).code || "unknown");
    }
    return sendSuccess(res, "Message", { message: publicMessage({ ...saved, delivery }, name) });
  } catch (error) {
    return fail(res, "staff-send", error);
  }
};

// ───────────────────────── n8n (internal) ─────────────────────────

/** Business + chat of an internal call, or null (the error is already sent). */
const internalChat = async (req, res) => {
  const body = req.body || {};
  const clinic = await activeClinic(res, body.clinic_id);
  if (!clinic) return null;
  if (!isUuid(body.conversation_id)) { sendError(res, "A valid conversation_id is required.", 400); return null; }
  const chat = await ownChat(res, clinic.id, body.conversation_id.toLowerCase(), "id, customer_name, customer_phone");
  return chat ? { clinic, chat } : null;
};

/**
 * may_reply is false ONLY when a staff member took the chat while the AI was thinking. A handover the
 * AI itself just made must not stop the AI's own "I've passed this to our team" answer.
 * n8n also sends the finished answer: `reply` is the text to send instead when it promises a discount, a price
 * that isn't on the list, a dose, a strange link or shows Replyo's inside (aiGuardService.js); null = it is fine.
 * `found` (optional) = what knowledge_search gave the AI for this answer, so that fees from the business's own documents are known.
 */
const mayReply = async (req, res) => {
  try {
    const c = await internalChat(req, res);
    if (!c) return undefined;
    const { data, error } = await supabase.from("chat_escalations").select("id, taken_at")
      .eq("clinic_id", c.clinic.id).eq("conversation_id", c.chat.id).eq("status", "open").maybeSingle();
    if (error) throw error;
    const mayReplyNow = !(data && data.taken_at);
    const answer = req.body.answer;
    let reply = null;
    if (mayReplyNow && !clearlyFine(answer)) { // prices and settings are only read when the answer names a price, an offer, a link ...
      const checked = checkAnswer(answer, await answerFacts(c.clinic.id, c.chat.id, req.body.found));
      reply = checked.reply;
      if (reply) console.error("ai answer replaced:", checked.problem); // the kind only, never the text
    }
    return sendSuccess(res, "May the AI reply?", { may_reply: mayReplyNow, reply });
  } catch (error) {
    return fail(res, "may-reply", error);
  }
};

/** At most one email an hour per business: the claim is one atomic update, so two errors can't both win. */
const claimAlert = async (clinicId, now) => {
  const claim = () => supabase.from("business_settings").update({ ai_error_alert_at: now.toISOString() }).eq("clinic_id", clinicId);
  const first = await claim().is("ai_error_alert_at", null).select("clinic_id");
  if (first.error) throw first.error;
  if (first.data && first.data.length) return true;
  const later = await claim().lt("ai_error_alert_at", new Date(now.getTime() - ALERT_EVERY_MS).toISOString()).select("clinic_id");
  if (later.error) throw later.error;
  return Boolean(later.data && later.data.length);
};

const aiError = async (req, res) => {
  try {
    const c = await internalChat(req, res);
    if (!c) return undefined;
    const now = new Date();
    const { error } = await supabase.from("chat_conversations").update({ ai_error_at: now.toISOString(), last_message_at: now.toISOString(), updated_at: now.toISOString() })
      .eq("id", c.chat.id).eq("clinic_id", c.clinic.id);
    if (error) throw error;
    const text = cleanBody(req.body.body); // the "sorry" text the customer got
    if (text) {
      const { error: saveError } = await supabase.from("chat_messages").insert({ clinic_id: c.clinic.id, conversation_id: c.chat.id, direction: "out", sender: "system", body: text });
      if (saveError) console.error("chat ai-error: text not saved", saveError.code || "unknown");
    }
    let alertSent = false;
    try { alertSent = (await claimAlert(c.clinic.id, now)) && (await emailAdmins.aiProblem(c.clinic, c.chat)); }
    catch (e) { console.error("chat ai-error: email failed", (e && (e.code || e.name)) || "unknown"); }
    return sendSuccess(res, "Marked", { alert_sent: alertSent });
  } catch (error) {
    return fail(res, "ai-error", error);
  }
};

module.exports = { takeOver, sendMessage, mayReply, aiError };
