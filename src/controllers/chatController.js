/**
 * ============================================================
 * FILE: src/controllers/chatController.js
 * PURPOSE: The AI Receptionist page: WhatsApp chat history + handovers to staff.
 *
 *   n8n only (internal key, src/routes/chatInternal.js), clinic_id ALWAYS from resolve-clinic:
 *   POST /api/internal/chat/message-in     save the customer's message; answer "is the AI paused?"
 *   POST /api/internal/chat/message-out    save the AI's reply (and what it couldn't answer)
 *   POST /api/internal/chat/escalate       the AI's handover tool: create it, email the admins
 *   POST /api/internal/chat/housekeeping   hourly: clean-up + reminder emails for open handovers
 *
 *   App (login, src/routes/chat.js), always the caller's OWN business only:
 *   GET  /api/chat/summary                       open handovers count (menu badge)
 *   GET  /api/chat/conversations                 chat list (?search= &filter=paused &before=)
 *   GET  /api/chat/conversations/:id/messages    one chat (?before=)
 *   GET  /api/chat/escalations                   handovers (?status=open|resolved)
 *   POST /api/chat/escalations/:id/resolve       staff resolve { note } -> the AI is back on
 *   (staff taking over and answering: src/controllers/staffChatController.js)
 *
 * WHY THIS FILE EXISTS:
 * Until now chats were stored nowhere and the AI could not hand a customer to a person.
 *
 * HOW IT CONNECTS:
 * Rules: src/services/chatService.js. Database functions (AI Receptionist SQL): chat_ai_paused,
 * open_chat_escalation (the ONLY way to create a handover; the backend has no direct insert),
 * purge_old_chat_data. Emails: src/services/emailService.js (sendEmail through n8n).
 * Every query filters on the trusted business id; another business's chat id is "not found".
 * ============================================================
 */

const supabase = require("../config/supabase");
const { sendSuccess, sendError } = require("../utils/response");
const { createAuditLog, AUDIT_ACTIONS, getClientIp } = require("../middleware/audit");
const { sendEmail, escapeHtml } = require("../services/emailService");
const {
  isUuid, checkIncoming, checkOutgoing, checkEscalation, handoverReply, reminderDue, waitingReply, waitingReplyDue, wroteAgainDue,
  MAX_MESSAGES_PER_HOUR, tooManyReply,
  TYPE_LABELS, MAX_ALERTS, displayPhone,
} = require("../services/chatService");
const { canWrite, replyWindow, shownDelivery } = require("../services/staffChatService");
const { recordUnanswered } = require("../services/unansweredService");

const fail = (res, where, error) => {
  // Log only a short code: never chat text, phone numbers or names.
  console.error(`chat ${where}:`, (error && (error.code || error.name)) || "unknown");
  return sendError(res, "Something went wrong. Please try again.", 500);
};

// ───────────────────────── n8n (internal) ─────────────────────────

/** The business from resolve-clinic must exist and be active. Returns { id, name } or sends the error. */
const activeClinic = async (res, rawId) => {
  if (!isUuid(rawId)) { sendError(res, "A valid clinic_id is required.", 400); return null; }
  const id = rawId.toLowerCase();
  const { data, error } = await supabase.from("clinics").select("id, name, status").eq("id", id).maybeSingle();
  if (error) throw error;
  if (!data) { sendError(res, "Clinic not found.", 404); return null; }
  if (data.status !== "active") { sendError(res, "Clinic is not active.", 403); return null; }
  return { id, name: data.name };
};

const isPaused = async (clinicId, conversationId) => {
  const { data, error } = await supabase.rpc("chat_ai_paused", { p_clinic_id: clinicId, p_conversation_id: conversationId });
  if (error) throw error;
  return data === true;
};

/**
 * POST /api/internal/chat/message-in { clinic_id, customer_phone, customer_name?, body, wa_message_id? }
 * customer_phone and wa_message_id must come from WhatsApp's own message data, never from the AI.
 * Answer: { conversation_id, duplicate, ai_paused }. n8n runs the AI only when both are false.
 */
const messageIn = async (req, res) => {
  const body = req.body || {};
  const { value, error: problem } = checkIncoming(body);
  try {
    const clinic = await activeClinic(res, body.clinic_id);
    if (!clinic) return undefined;
    if (problem) return sendError(res, problem, 400);

    const now = new Date().toISOString();
    const chat = { clinic_id: clinic.id, customer_phone: value.customer_phone, last_message_at: now, updated_at: now };
    if (value.customer_name) chat.customer_name = value.customer_name; // never wipe a saved name
    const { data: conv, error: convError } = await supabase
      .from("chat_conversations")
      .upsert(chat, { onConflict: "clinic_id,customer_phone" })
      .select("id")
      .single();
    if (convError || !conv) throw convError || new Error("chat not saved");

    const { error: msgError } = await supabase.from("chat_messages").insert({
      clinic_id: clinic.id, conversation_id: conv.id, direction: "in", sender: "customer",
      body: value.body, wa_message_id: value.wa_message_id,
    });
    // Same wamid twice = WhatsApp delivered the message again. Saved once; the AI must not answer twice.
    const duplicate = Boolean(msgError && msgError.code === "23505");
    if (msgError && !duplicate) throw msgError;

    const aiPaused = await isPaused(clinic.id, conv.id);
    let waitingText = aiPaused && !duplicate ? await whileWaiting(clinic, conv.id) : null;
    const limit = aiPaused || duplicate ? null : await overLimit(clinic, conv.id);
    if (limit) waitingText = limit.text;
    // n8n needs no change: "ai_paused" keeps the AI silent, "waiting_reply" is sent once.
    return sendSuccess(res, "Message saved", { conversation_id: conv.id, duplicate, ai_paused: aiPaused || Boolean(limit), waiting_reply: waitingText });
  } catch (error) {
    return fail(res, "message-in", error);
  }
};

/**
 * More than MAX_MESSAGES_PER_HOUR messages from this customer in the last hour? Returns null, or
 * { text }: the notice for the first message over the limit, null for the ones after it.
 * If the count can't be read the customer is served as usual.
 */
const overLimit = async (clinic, conversationId) => {
  try {
    const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const { count, error } = await supabase.from("chat_messages").select("id", { count: "exact", head: true })
      .eq("clinic_id", clinic.id).eq("conversation_id", conversationId).eq("direction", "in").gte("created_at", since);
    if (error) throw error;
    if (!(count > MAX_MESSAGES_PER_HOUR)) return null;
    if (count !== MAX_MESSAGES_PER_HOUR + 1) return { text: null };
    const text = tooManyReply(await replyContacts(clinic.id));
    const { error: saveError } = await supabase.from("chat_messages").insert({
      clinic_id: clinic.id, conversation_id: conversationId, direction: "out", sender: "system", body: text,
    });
    return { text: saveError ? null : text };
  } catch (error) {
    console.error("chat message limit:", (error && (error.code || error.name)) || "unknown");
    return null;
  }
};

/** The chat must belong to this business. Returns the row or sends 404. */
const ownChat = async (res, clinicId, conversationId, columns = "id") => {
  const { data, error } = await supabase
    .from("chat_conversations").select(columns).eq("id", conversationId).eq("clinic_id", clinicId).maybeSingle();
  if (error) throw error;
  if (!data) { sendError(res, "Chat not found.", 404); return null; }
  return data;
};

/** Handover phone (Settings, else the business phone) and emergency note, for the fixed customer texts. */
const replyContacts = async (clinicId) => {
  const { data: settings, error } = await supabase.from("business_settings")
    .select("handover_phone, emergency_note").eq("clinic_id", clinicId).maybeSingle();
  if (error) throw error;
  const { data: clinicRow } = await supabase.from("clinics").select("phone").eq("id", clinicId).maybeSingle();
  return {
    handoverPhone: (settings && settings.handover_phone) || (clinicRow && clinicRow.phone) || null,
    emergencyNote: (settings && settings.emergency_note) || null,
  };
};

/**
 * The customer wrote while their chat is paused. Returns the fixed "your chat is paused" text when one
 * is due (it is saved in the chat as a system message), else null. Emails the admins "wrote again" at
 * most once an hour. Never throws: the pause itself must keep working even if this part fails.
 */
const whileWaiting = async (clinic, conversationId) => {
  try {
    const { data: rows, error } = await supabase.from("chat_escalations")
      .select("id, conversation_id, type, reason, status, created_at, auto_resume_at, last_alert_at, alert_count, taken_at")
      .eq("clinic_id", clinic.id).eq("conversation_id", conversationId).eq("status", "open")
      .order("created_at", { ascending: false }).limit(1);
    if (error) throw error;
    const esc = rows && rows[0];
    if (!esc) return null;
    const now = new Date();

    // Staff email: claim the hourly slot first, so two messages at the same moment send one email.
    if (wroteAgainDue(esc, now)) {
      let claim = supabase.from("chat_escalations").update({ last_alert_at: now.toISOString() })
        .eq("id", esc.id).eq("clinic_id", clinic.id).eq("status", "open");
      claim = esc.last_alert_at ? claim.eq("last_alert_at", esc.last_alert_at) : claim.is("last_alert_at", null);
      const { data: claimed, error: claimError } = await claim.select("id");
      if (!claimError && claimed && claimed.length === 1) {
        await sendAlert({ clinicId: clinic.id, businessName: clinic.name, esc, reminder: false, wroteAgain: true });
      }
    }

    if (esc.taken_at) return null; // a staff member is writing with them: no "your chat is paused" text

    // Customer text: at most once per 3 hours.
    const { data: last, error: lastError } = await supabase.from("chat_messages")
      .select("created_at").eq("clinic_id", clinic.id).eq("conversation_id", conversationId)
      .eq("direction", "out").eq("sender", "system")
      .order("created_at", { ascending: false }).limit(1);
    if (lastError) throw lastError;
    if (!waitingReplyDue(esc, last && last[0] ? last[0].created_at : null, now)) return null;
    const text = waitingReply(await replyContacts(clinic.id));
    const { error: saveError } = await supabase.from("chat_messages").insert({
      clinic_id: clinic.id, conversation_id: conversationId, direction: "out", sender: "system", body: text,
    });
    if (saveError) throw saveError; // not saved = could repeat every message; send nothing instead
    return text;
  } catch (error) {
    console.error("chat while-waiting:", (error && (error.code || error.name)) || "unknown");
    return null;
  }
};

/**
 * POST /api/internal/chat/message-out { clinic_id, conversation_id, body, sender? (ai|system), lookups? }
 * lookups = the AI's tool calls for this reply [{ tool, input, log, result }]: used only to notice a
 * question it couldn't answer (services/unansweredService.js), never saved.
 */
const messageOut = async (req, res) => {
  const body = req.body || {};
  const { value, error: problem } = checkOutgoing(body);
  try {
    const clinic = await activeClinic(res, body.clinic_id);
    if (!clinic) return undefined;
    if (problem) return sendError(res, problem, 400);
    if (!(await ownChat(res, clinic.id, value.conversation_id))) return undefined;

    const now = new Date().toISOString();
    const { error } = await supabase.from("chat_messages").insert({
      clinic_id: clinic.id, conversation_id: value.conversation_id, direction: "out", sender: value.sender, body: value.body,
    });
    if (error) throw error;
    const { error: touchError } = await supabase.from("chat_conversations")
      .update({ last_message_at: now, updated_at: now, ...(value.sender === "ai" ? { ai_error_at: null } : {}) }).eq("id", value.conversation_id).eq("clinic_id", clinic.id);
    if (touchError) throw touchError;
    const unanswered = value.sender === "ai" && body.lookups
      ? await recordUnanswered(supabase, { clinicId: clinic.id, conversationId: value.conversation_id, reply: value.body, lookups: body.lookups }) : 0;
    return sendSuccess(res, "Reply saved", { conversation_id: value.conversation_id, unanswered });
  } catch (error) {
    return fail(res, "message-out", error);
  }
};

/** Active admins of this business (handover emails go to them). */
const adminEmails = async (clinicId) => {
  const { data, error } = await supabase.from("users").select("email, role, status").eq("clinic_id", clinicId).eq("role", "admin");
  if (error) throw error;
  return (data || []).filter((u) => u.status === "active" && typeof u.email === "string" && u.email.includes("@")).map((u) => u.email);
};

/** The staff email. Everything from the database or the AI is escaped. No chat text is included. */
const alertEmail = ({ businessName, esc, chat, reminder, wroteAgain = false }) => {
  const label = TYPE_LABELS[esc.type] || "Handover";
  const who = chat ? [chat.customer_name, displayPhone(chat.customer_phone)].filter(Boolean).join(", ") : "a customer";
  const since = new Date(esc.created_at).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" });
  const prefix = wroteAgain ? "Customer wrote again: " : reminder ? "Reminder: " : "";
  const subject = `${prefix}${label} from WhatsApp - ${businessName}`.replace(/[\r\n]+/g, " ").slice(0, 150);
  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
      <h2 style="color: #1a1a2e;">${wroteAgain ? "Wrote again while waiting: " : reminder ? "Still waiting: " : ""}${escapeHtml(label)}</h2>
      <p>A WhatsApp customer of <strong>${escapeHtml(businessName)}</strong> needs a person.${wroteAgain ? " They sent a new message while waiting. Read it in the app." : ""}</p>
      <p><strong>Customer:</strong> ${escapeHtml(who)}<br>
         <strong>${esc.type === "staff_takeover" ? "What happened" : "Reason (written by the AI)"}:</strong> ${escapeHtml(esc.reason)}<br>
         <strong>Since:</strong> ${escapeHtml(since)} (IST)</p>
      <p>${esc.auto_resume_at ? "The AI will start replying to this customer again automatically if nobody resolves it." : "The AI stays silent for this customer until a staff member resolves the handover."}</p>
      <p>Open the Replyo app, go to <strong>AI Receptionist</strong>, answer the customer, then give the chat back to the AI.</p>
    </div>`;
  return { subject, html };
}; 

/** One email per admin (the n8n email workflow sends to a single address). Returns how many went out. */
const emailEachAdmin = async (clinicId, { subject, html }) => {
  let delivered = 0;
  for (const address of await adminEmails(clinicId)) {
    try { await sendEmail({ to: address, subject, html }); delivered += 1; } catch (e) { console.error("chat alert: one email failed", (e && e.name) || "unknown"); }
  }
  return delivered;
};

const emailAdmins = {
  /** The AI couldn't answer a customer. No chat text in the email. */
  aiProblem: async (clinic, chat) => {
    const who = [chat.customer_name, displayPhone(chat.customer_phone)].filter(Boolean).join(", ");
    return (await emailEachAdmin(clinic.id, {
      subject: `The AI couldn't answer a WhatsApp customer - ${clinic.name}`.replace(/[\r\n]+/g, " ").slice(0, 150),
      html: `
    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
      <h2 style="color: #1a1a2e;">The AI had a problem</h2>
      <p>It couldn't answer a WhatsApp customer of <strong>${escapeHtml(clinic.name)}</strong>: ${escapeHtml(who)}.</p>
      <p>It tries again when they write their next message. To answer them yourself, open the Replyo app, go to <strong>AI Receptionist</strong>, open the chats marked <strong>AI problem</strong> and press <strong>Take over</strong>.</p>
      <p>You get this email at most once an hour, so other customers may be affected too.</p>
    </div>`,
    })) > 0;
  },
};

/** Email the admins and record it on the handover. Never throws: a failed email must not break the handover. */
const sendAlert = async ({ clinicId, businessName, esc, reminder, wroteAgain = false }) => {
  try {
    const { data: chat } = await supabase.from("chat_conversations")
      .select("customer_name, customer_phone").eq("id", esc.conversation_id).eq("clinic_id", clinicId).maybeSingle();
    const { subject, html } = alertEmail({ businessName, esc, chat, reminder, wroteAgain });
    if ((await emailEachAdmin(clinicId, { subject, html })) === 0) return false;
    const { error } = await supabase.from("chat_escalations")
      .update({ last_alert_at: new Date().toISOString(), alert_count: Math.min((Number(esc.alert_count) || 0) + 1, MAX_ALERTS) })
      .eq("id", esc.id).eq("clinic_id", clinicId).eq("status", "open");
    if (error) console.error("chat alert: could not record the email", error.code || "unknown");
    return true;
  } catch (error) {
    console.error("chat alert: email failed", (error && (error.code || error.name)) || "unknown");
    return false;
  }
};

/**
 * POST /api/internal/chat/escalate { clinic_id, conversation_id, type, reason }   (the AI's handover tool)
 * Answer: { status: created|already_open, escalation_id, reply, alert_sent }.
 * n8n sends `reply` to the customer word for word (a fixed text, not AI-written).
 */
const escalate = async (req, res) => {
  const body = req.body || {};
  const { value, error: problem } = checkEscalation(body);
  try {
    const clinic = await activeClinic(res, body.clinic_id);
    if (!clinic) return undefined;
    if (problem) return sendError(res, problem, 400);

    const { data, error } = await supabase.rpc("open_chat_escalation", {
      p_clinic_id: clinic.id, p_conversation_id: value.conversation_id, p_type: value.type, p_reason: value.reason,
    });
    if (error && error.code === "P0002") return sendError(res, "Chat not found.", 404);
    if (error || !data || !["created", "already_open"].includes(data.status)) throw error || new Error("bad result");

    const reply = handoverReply(data.status === "created" ? value.type : data.type, await replyContacts(clinic.id));

    let alertSent = false;
    if (data.status === "created") {
      const esc = { id: data.escalation_id, conversation_id: value.conversation_id, type: value.type, reason: value.reason,
        created_at: new Date().toISOString(), auto_resume_at: data.auto_resume_at, alert_count: 0, status: "open" };
      alertSent = await sendAlert({ clinicId: clinic.id, businessName: clinic.name, esc, reminder: false });
    }
    return sendSuccess(res, "Handover recorded", {
      status: data.status, escalation_id: data.escalation_id, type: data.status === "created" ? value.type : data.type,
      auto_resume_at: data.auto_resume_at || null, reply, alert_sent: alertSent,
    });
  } catch (error) {
    return fail(res, "escalate", error);
  }
};

/**
 * POST /api/internal/chat/housekeeping {}   (n8n, every hour)
 * 1. purge_old_chat_data(): AI restart for expired handovers + delete data past each business's keep-time.
 * 2. Reminder emails for handovers still open (4 h after the first email, then daily).
 */
const housekeeping = async (req, res) => {
  try {
    const { data: purged, error } = await supabase.rpc("purge_old_chat_data", {});
    if (error) throw error;

    const { data: open, error: openError } = await supabase.from("chat_escalations")
      .select("id, clinic_id, conversation_id, type, reason, status, created_at, auto_resume_at, last_alert_at, alert_count")
      .eq("status", "open").order("created_at").limit(500);
    if (openError) throw openError;
    const due = (open || []).filter((e) => reminderDue(e));

    const names = {};
    let sent = 0;
    for (const esc of due.slice(0, 100)) {
      if (names[esc.clinic_id] === undefined) {
        const { data: c } = await supabase.from("clinics").select("name, status").eq("id", esc.clinic_id).maybeSingle();
        names[esc.clinic_id] = c && c.status === "active" ? c.name : null;
      }
      if (!names[esc.clinic_id]) continue; // suspended business: no emails
      if (await sendAlert({ clinicId: esc.clinic_id, businessName: names[esc.clinic_id], esc, reminder: (Number(esc.alert_count) || 0) > 0 })) sent += 1;
    }
    return sendSuccess(res, "Housekeeping done", { purged: purged || {}, reminders_due: due.length, reminders_sent: sent });
  } catch (error) {
    return fail(res, "housekeeping", error);
  }
};

// ───────────────────────── app (login) ─────────────────────────

/** Chats are read only by the business's own staff (super admins: no, the chats are private to the business). */
const ownBusiness = (req, res) => {
  if (req.isSuperAdmin || !req.clinicId) { sendError(res, "Chats are only visible to the business's own team.", 403); return null; }
  if (!isUuid(String(req.clinicId))) { sendError(res, "Invalid business id.", 400); return null; }
  return String(req.clinicId).toLowerCase();
};

const PAGE = 30;
const MSG_PAGE = 50;
const isTime = (v) => typeof v === "string" && v.length <= 40 && !Number.isNaN(Date.parse(v));
const pausedNow = (esc, now = Date.now()) => esc.status === "open" && (!esc.auto_resume_at || Date.parse(esc.auto_resume_at) > now);

/** Open handovers of this business, by chat id. */
const openHandovers = async (clinicId) => {
  const { data, error } = await supabase.from("chat_escalations")
    .select("id, conversation_id, type, reason, status, created_at, auto_resume_at, taken_by, taken_at")
    .eq("clinic_id", clinicId).eq("status", "open").order("created_at", { ascending: false }).limit(500);
  if (error) throw error;
  const byChat = {};
  for (const e of data || []) if (e.conversation_id) byChat[e.conversation_id] = e;
  return { list: data || [], byChat };
};

/** { user id: full name } for staff of THIS business only (a deleted user, or another business's, has no name). */
const staffNames = async (clinicId, ids) => {
  const wanted = [...new Set((ids || []).filter(Boolean))];
  if (!wanted.length) return {};
  const { data, error } = await supabase.from("users").select("id, full_name").eq("clinic_id", clinicId).in("id", wanted);
  if (error) throw error;
  return Object.fromEntries((data || []).map((u) => [u.id, u.full_name || null]));
};

/** When the customer last wrote (WhatsApp's 24-hour limit counts from here), or null. */
const lastCustomerMessageAt = async (clinicId, conversationId) => {
  const { data, error } = await supabase.from("chat_messages").select("created_at")
    .eq("clinic_id", clinicId).eq("conversation_id", conversationId).eq("direction", "in")
    .order("created_at", { ascending: false }).limit(1);
  if (error) throw error;
  return data && data[0] ? data[0].created_at : null;
};

// names + me: who has the chat, as a name and "is it me", never a user id.
const publicHandover = (e, names = {}, me = null) => (e ? {
  id: e.id, type: e.type, type_label: TYPE_LABELS[e.type] || e.type, reason: e.reason, created_at: e.created_at,
  auto_resume_at: e.auto_resume_at || null, ai_paused: pausedNow(e),
  taken: Boolean(e.taken_at), taken_by_me: Boolean(e.taken_by && e.taken_by === me), taken_by_name: (e.taken_by && names[e.taken_by]) || null,
} : null);

/** GET /api/chat/summary -> { open_handovers, ai_problems } for the menu badge. */
const summary = async (req, res) => {
  const clinicId = ownBusiness(req, res);
  if (!clinicId) return undefined;
  try {
    const { list } = await openHandovers(clinicId);
    const { data: problems, error } = await supabase.from("chat_conversations").select("id")
      .eq("clinic_id", clinicId).not("ai_error_at", "is", null).limit(100);
    if (error) throw error;
    return sendSuccess(res, "Chat summary", { open_handovers: list.filter((e) => pausedNow(e)).length, ai_problems: (problems || []).length });
  } catch (error) {
    return fail(res, "summary", error);
  }
};

/** Search words: letters, digits and spaces only (it goes into a database filter). */
const cleanSearch = (v) => {
  if (typeof v !== "string") return "";
  return v.replace(/[^\p{L}\p{N} ]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 40);
};

/** GET /api/chat/conversations?search=&filter=paused|problem&before=<last_message_at> */
const listConversations = async (req, res) => {
  const clinicId = ownBusiness(req, res);
  if (!clinicId) return undefined;
  const q = req.query || {};
  if (q.before !== undefined && !isTime(q.before)) return sendError(res, "Invalid 'before' time.", 400);
  if (q.filter !== undefined && !["all", "paused", "problem"].includes(q.filter)) return sendError(res, "filter must be all, paused or problem.", 400);
  const search = cleanSearch(q.search);
  try {
    const { list, byChat } = await openHandovers(clinicId);
    let query = supabase.from("chat_conversations")
      .select("id, customer_phone, customer_name, last_message_at, created_at, ai_error_at")
      .eq("clinic_id", clinicId);
    if (q.filter === "problem") query = query.not("ai_error_at", "is", null);
    if (q.filter === "paused") {
      const ids = Object.keys(byChat);
      if (ids.length === 0) return sendSuccess(res, "Chats", { conversations: [], next_before: null });
      query = query.in("id", ids);
    }
    if (search) {
      const digits = search.replace(/\D/g, "");
      query = digits.length >= 3 && digits.length === search.replace(/ /g, "").length
        ? query.like("customer_phone", `%${digits}%`)
        : query.ilike("customer_name", `%${search}%`);
    }
    if (q.before) query = query.lt("last_message_at", new Date(q.before).toISOString());
    const { data, error } = await query.order("last_message_at", { ascending: false }).limit(PAGE);
    if (error) throw error;
    const names = await staffNames(clinicId, list.map((e) => e.taken_by));
    const rows = (data || []).map((c) => ({ ...c, handover: publicHandover(byChat[c.id], names, req.user.id) }));
    return sendSuccess(res, "Chats", {
      conversations: rows,
      next_before: rows.length === PAGE ? rows[rows.length - 1].last_message_at : null,
    });
  } catch (error) {
    return fail(res, "list", error);
  }
};

/** GET /api/chat/conversations/:id/messages?before=<created_at>  newest first, 50 a page. */
const listMessages = async (req, res) => {
  const clinicId = ownBusiness(req, res);
  if (!clinicId) return undefined;
  const id = req.params && req.params.id;
  if (!isUuid(id)) return sendError(res, "Invalid chat id.", 400);
  const before = req.query && req.query.before;
  if (before !== undefined && !isTime(before)) return sendError(res, "Invalid 'before' time.", 400);
  try {
    const chat = await ownChat(res, clinicId, id.toLowerCase(), "id, customer_phone, customer_name, last_message_at, created_at, ai_error_at");
    if (!chat) return undefined;
    let query = supabase.from("chat_messages").select("id, direction, sender, body, created_at, delivery, staff_user_id")
      .eq("clinic_id", clinicId).eq("conversation_id", chat.id);
    if (before) query = query.lt("created_at", new Date(before).toISOString());
    const { data, error } = await query.order("created_at", { ascending: false }).limit(MSG_PAGE);
    if (error) throw error;
    const { byChat } = await openHandovers(clinicId);
    const handover = byChat[chat.id];
    const names = await staffNames(clinicId, [handover && handover.taken_by, ...(data || []).map((m) => m.staff_user_id)]);
    const messages = (data || []).map(({ staff_user_id: staffId, ...m }) => (m.sender === "staff"
      ? { ...m, delivery: shownDelivery(m), staff_name: names[staffId] || null } : m));
    const { open, until } = replyWindow(await lastCustomerMessageAt(clinicId, chat.id));
    return sendSuccess(res, "Chat", {
      conversation: { ...chat, handover: publicHandover(handover, names, req.user.id), can_write: canWrite(req.user), reply_open: open, reply_until: until },
      messages,
      next_before: messages.length === MSG_PAGE ? messages[messages.length - 1].created_at : null,
    });
  } catch (error) {
    return fail(res, "messages", error);
  }
};

/** GET /api/chat/escalations?status=open|resolved  (open = default) */
const listEscalations = async (req, res) => {
  const clinicId = ownBusiness(req, res);
  if (!clinicId) return undefined;
  const status = (req.query && req.query.status) || "open";
  if (!["open", "resolved"].includes(status)) return sendError(res, "status must be open or resolved.", 400);
  try { 
    const { data, error } = await supabase.from("chat_escalations")
      .select("id, conversation_id, type, reason, status, created_at, auto_resume_at, resolved_at, resolved_how, resolution_note, resolved_by, taken_by, taken_at")
      .eq("clinic_id", clinicId).eq("status", status).order("created_at", { ascending: false }).limit(100);
    if (error) throw error;
    const ids = [...new Set((data || []).map((e) => e.conversation_id).filter(Boolean))];
    let chats = [];
    if (ids.length) {
      const r = await supabase.from("chat_conversations").select("id, customer_phone, customer_name").eq("clinic_id", clinicId).in("id", ids);
      if (r.error) throw r.error;
      chats = r.data || [];
    }
    const chatOf = Object.fromEntries(chats.map((c) => [c.id, c]));
    // Who resolved it / has it: names of THIS business's staff only (a deleted user just shows no name).
    const nameOf = await staffNames(clinicId, (data || []).flatMap((e) => [e.resolved_by, e.taken_by]));
    return sendSuccess(res, "Handovers", {
      escalations: (data || []).map((e) => ({
        ...publicHandover(e, nameOf, req.user.id), status: e.status, conversation_id: e.conversation_id,
        customer: chatOf[e.conversation_id] ? { name: chatOf[e.conversation_id].customer_name, phone: chatOf[e.conversation_id].customer_phone } : null,
        resolved_at: e.resolved_at || null, resolved_how: e.resolved_how || null, resolution_note: e.resolution_note || null,
        resolved_by_name: (e.resolved_by && nameOf[e.resolved_by]) || null,
      })),
    });
  } catch (error) {
    return fail(res, "escalations", error);
  }
};

/** POST /api/chat/escalations/:id/resolve { note? }  staff of THIS business only. The AI replies again. */
const resolveEscalation = async (req, res) => {
  const clinicId = ownBusiness(req, res);
  if (!clinicId) return undefined;
  const id = req.params && req.params.id;
  if (!isUuid(id)) return sendError(res, "Invalid handover id.", 400);
  const rawNote = req.body && req.body.note;
  if (rawNote !== undefined && rawNote !== null && typeof rawNote !== "string") return sendError(res, "The note must be text.", 400);
  // eslint-disable-next-line no-control-regex
  const note = typeof rawNote === "string" ? rawNote.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim() : "";
  if (Array.from(note).length > 300) return sendError(res, "Keep the note under 300 characters.", 400);
  try {
    let query = supabase.from("chat_escalations")
      .update({ status: "resolved", resolved_how: "staff", resolved_by: req.user.id, resolved_at: new Date().toISOString(), resolution_note: note || null })
      .eq("id", id.toLowerCase()).eq("clinic_id", clinicId).eq("status", "open");
    if (!canWrite(req.user)) query = query.is("taken_at", null); // doctors can't end a chat a colleague is handling
    const { data, error } = await query.select("id, conversation_id, type");
    if (error) throw error;
    if (!data || data.length === 0) return sendError(res, "This handover is not open (already resolved, or not found).", 409);

    await createAuditLog({
      action: AUDIT_ACTIONS.CHAT_HANDOVER_RESOLVED,
      userId: req.user.id,
      clinicId,
      details: { escalation_id: data[0].id, type: data[0].type },
      ipAddress: getClientIp(req),
    });
    return sendSuccess(res, "Handover resolved. The AI will reply to this customer again.", { id: data[0].id });
  } catch (error) {
    return fail(res, "resolve", error);
  }
};

module.exports = {
  messageIn, messageOut, escalate, housekeeping,
  summary, listConversations, listMessages, listEscalations, resolveEscalation,
  alertEmail, cleanSearch,
  // shared with staffChatController.js
  fail, ownBusiness, ownChat, activeClinic, staffNames, emailAdmins, lastCustomerMessageAt,
};
