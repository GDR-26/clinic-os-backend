/**
 * ============================================================
 * FILE: src/controllers/businessSettingsController.js
 * PURPOSE: Handlers for a business's own setup (Settings "Batch A"):
 *   GET    /api/clinic/business-settings        any signed-in staff member (read only)
 *   PUT    /api/clinic/business-settings        admin (booking_url: super admin only)
 *   GET    /api/clinic/closed-dates             any signed-in staff member
 *   POST   /api/clinic/closed-dates             admin   { date: "YYYY-MM-DD", reason }
 *   DELETE /api/clinic/closed-dates/:id         admin
 *   POST   /api/internal/whatsapp/business-context   n8n only (internal key) { clinic_id }
 *
 * WHY THIS FILE EXISTS:
 * Each business sets its own hours, links and AI receptionist texts, and the WhatsApp AI reads
 * them per business instead of Smile Dental's hardcoded text.
 *
 * HOW IT CONNECTS:
 * Rules and text building: src/services/businessSettingsService.js. Routes: src/routes/clinic.js
 * (verifyToken + enforceClinicIsolation first, so req.clinicId = the user's own business) and
 * src/routes/whatsapp.js (internalAuth). Missing business, settings or an inactive business
 * = an error (fail closed), never another business's data.
 * ============================================================
 */

const supabase = require("../config/supabase");
const { sendSuccess, sendError } = require("../utils/response");
const { createAuditLog, AUDIT_ACTIONS, getClientIp } = require("../middleware/audit");
const {
  SETTINGS_COLUMNS, ALL_SETTINGS_COLUMNS, DEFAULT_SETTINGS, isUuid, buildSettingsUpdates, toPublicSettings, settingsOptions,
  todayIn, addDays, checkClosedDate, buildBusinessContext, promptSafe, BUSINESS_TYPES,
} = require("../services/businessSettingsService");
const { handledBlock } = require("../services/staffChatService");
const { customerName } = require("../services/aiGuardService");
const { offersBlock, offerFacts } = require("../services/offerService");
const { usedByOtherBusiness, NOT_YOURS } = require("../services/calendarRules");
const { getBookingLinkService } = require("../services/bookingLinkService");

// The business id must be a real id. A super admin must pick one with ?clinicId=.
const businessId = (req, res) => {
  if (!req.clinicId) { sendError(res, "Choose a business first.", 400); return null; }
  if (!isUuid(String(req.clinicId))) { sendError(res, "Invalid business id.", 400); return null; }
  return String(req.clinicId).toLowerCase();
};

const fail = (res, where, error) => {
  // Log only a short code, never the settings text.
  console.error(`businessSettings ${where}:`, (error && (error.code || error.name)) || "unknown");
  return sendError(res, "Something went wrong. Please try again.", 500);
};

const loadSettings = async (clinicId, columns = SETTINGS_COLUMNS) => {
  const { data, error } = await supabase.from("business_settings").select(columns).eq("clinic_id", clinicId).maybeSingle();
  if (error) throw error;
  return data || null;
};

/** GET /api/clinic/business-settings */
const getSettings = async (req, res) => {
  const clinicId = businessId(req, res);
  if (!clinicId) return undefined;
  try {
    const row = await loadSettings(clinicId, ALL_SETTINGS_COLUMNS);
    return sendSuccess(res, "Business settings", { settings: toPublicSettings(row), options: settingsOptions() });
  } catch (error) {
    return fail(res, "get", error);
  }
};

/** PUT /api/clinic/business-settings (admin). Saves only the fields sent; creates the row on first save. */
const updateSettings = async (req, res) => {
  const clinicId = businessId(req, res);
  if (!clinicId) return undefined;
  const { updates, error: problem, status } = buildSettingsUpdates(req.body, { isSuperAdmin: req.isSuperAdmin === true });
  if (problem) return sendError(res, problem, status || 400);
  try {
    const { data: clinic, error: clinicError } = await supabase.from("clinics").select("id").eq("id", clinicId).maybeSingle();
    if (clinicError) throw clinicError;
    if (!clinic) return sendError(res, "Business not found.", 404);
    if (updates.main_calendar_id && await usedByOtherBusiness(supabase, clinicId, updates.main_calendar_id)) return sendError(res, NOT_YOURS, 409);

    const row = { ...updates, clinic_id: clinicId, updated_at: new Date().toISOString(), updated_by: req.user.id };
    const { data, error } = await supabase
      .from("business_settings")
      .upsert(row, { onConflict: "clinic_id" })
      .select(ALL_SETTINGS_COLUMNS)
      .single();
    if (error && error.code === "23505") return sendError(res, NOT_YOURS, 409); // two businesses saved it at the same moment
    if (error || !data) throw error || new Error("not saved");

    await createAuditLog({
      action: AUDIT_ACTIONS.CLINIC_SETTINGS_CHANGED,
      userId: req.user.id,
      clinicId,
      details: { area: "business_settings", fields: Object.keys(updates) },
      ipAddress: getClientIp(req),
    });
    return sendSuccess(res, "Settings saved.", { settings: toPublicSettings(data) });
  } catch (error) {
    return fail(res, "update", error);
  }
};

const timezoneOf = async (clinicId) => {
  const row = await loadSettings(clinicId);
  return (row && row.timezone) || DEFAULT_SETTINGS.timezone;
};

/** GET /api/clinic/closed-dates: today and later, in date order. */
const listClosedDates = async (req, res) => {
  const clinicId = businessId(req, res);
  if (!clinicId) return undefined;
  try {
    const today = todayIn(await timezoneOf(clinicId));
    const { data, error } = await supabase
      .from("business_closed_dates")
      .select("id, closed_on, reason")
      .eq("clinic_id", clinicId)
      .gte("closed_on", today)
      .order("closed_on", { ascending: true })
      .limit(200);
    if (error) throw error;
    return sendSuccess(res, "Closed dates", { closed_dates: data || [], today });
  } catch (error) {
    return fail(res, "list dates", error);
  }
};

/** POST /api/clinic/closed-dates (admin) { date, reason } */
const addClosedDate = async (req, res) => {
  const clinicId = businessId(req, res);
  if (!clinicId) return undefined;
  try {
    const today = todayIn(await timezoneOf(clinicId));
    const { value, error: problem } = checkClosedDate(req.body, today);
    if (problem) return sendError(res, problem, 400);

    const { data, error } = await supabase
      .from("business_closed_dates")
      .insert({ ...value, clinic_id: clinicId, created_by: req.user.id })
      .select("id, closed_on, reason")
      .single();
    if (error && error.code === "23505") return sendError(res, "That date is already marked as closed.", 409);
    if (error || !data) throw error || new Error("not saved");

    await createAuditLog({
      action: AUDIT_ACTIONS.CLINIC_SETTINGS_CHANGED,
      userId: req.user.id,
      clinicId,
      details: { area: "closed_dates", added: value.closed_on },
      ipAddress: getClientIp(req),
    });
    return sendSuccess(res, "Closed date added.", { closed_date: data }, 201);
  } catch (error) {
    return fail(res, "add date", error);
  }
};

/** DELETE /api/clinic/closed-dates/:id (admin). Only a date of the caller's own business. */
const deleteClosedDate = async (req, res) => {
  const clinicId = businessId(req, res);
  if (!clinicId) return undefined;
  const id = req.params && req.params.id;
  if (!isUuid(id)) return sendError(res, "Invalid closed date id.", 400);
  try {
    const { data, error } = await supabase
      .from("business_closed_dates")
      .delete()
      .eq("id", id)
      .eq("clinic_id", clinicId)
      .select("id, closed_on");
    if (error) throw error;
    if (!data || data.length === 0) return sendError(res, "Closed date not found.", 404);

    await createAuditLog({
      action: AUDIT_ACTIONS.CLINIC_SETTINGS_CHANGED,
      userId: req.user.id,
      clinicId,
      details: { area: "closed_dates", removed: data[0].closed_on },
      ipAddress: getClientIp(req),
    });
    return sendSuccess(res, "Closed date removed.", { id });
  } catch (error) {
    return fail(res, "delete date", error);
  }
};

/** The customer's own link code, or null. Trouble here only means the normal links: it must never stop the AI's answer. */
const personalCode = async (clinicId, conversationId) => {
  if (!isUuid(conversationId)) return null;
  try {
    return await getBookingLinkService().codeFor(clinicId, conversationId);
  } catch (error) {
    console.error("business context: no personal link", (error && (error.code || error.name)) || "unknown");
    return null;
  }
};

/**
 * What staff wrote in this chat, for the AI: only when a person handled it and gave it back in the last
 * 24 hours. "" when there is nothing, or when it can't be read (the AI must keep working).
 */
const staffHandled = async (clinicId, conversationId) => {
  if (!isUuid(conversationId)) return "";
  try {
    const id = conversationId.toLowerCase();
    const { data: rows, error } = await supabase.from("chat_escalations").select("created_at, resolved_at")
      .eq("clinic_id", clinicId).eq("conversation_id", id).eq("status", "resolved").not("taken_at", "is", null)
      .gte("resolved_at", new Date(Date.now() - 24 * 3600000).toISOString())
      .order("resolved_at", { ascending: false }).limit(1);
    if (error) throw error;
    if (!rows || !rows[0]) return "";
    const { data: messages, error: e2 } = await supabase.from("chat_messages").select("sender, body, delivery, created_at")
      .eq("clinic_id", clinicId).eq("conversation_id", id).gte("created_at", rows[0].created_at).lte("created_at", rows[0].resolved_at)
      .order("created_at", { ascending: false }).limit(40);
    if (e2) throw e2;
    return handledBlock((messages || []).reverse());
  } catch (error) {
    console.error("business context: staff part not read", (error && (error.code || error.name)) || "unknown");
    return "";
  }
};

/** The customer's WhatsApp name for the AI, cleaned; null = the AI gets no name (also when it can't be read). */
const chatCustomerName = async (clinicId, conversationId) => {
  if (!isUuid(conversationId)) return null;
  try {
    const { data, error } = await supabase.from("chat_conversations").select("customer_name").eq("clinic_id", clinicId).eq("id", conversationId.toLowerCase()).maybeSingle();
    if (error) throw error;
    return customerName(data && data.customer_name);
  } catch (error) {
    console.error("business context: no name", (error && (error.code || error.name)) || "unknown");
    return null;
  }
};

/** The offers running today, for the AI's settings text. "" when none, or when they can't be read (the AI must keep working). */
const offersNow = async (clinicId, today) => {
  try {
    const { data, error } = await supabase.from("business_catalog_items").select("name, price, price_type, currency, is_active, metadata")
      .eq("clinic_id", clinicId).eq("item_type", "service").eq("is_active", true).order("name", { ascending: true }).limit(500);
    if (error) throw error;
    const block = offersBlock(data, today, promptSafe);
    return block && `\n${block}`;
  } catch (error) {
    console.error("business context: offers not read", (error && (error.code || error.name)) || "unknown");
    return "";
  }
};

/** The AI's answers that already went out in this chat (24 hours): a fee it named once may be named again. */
const answersSent = async (clinicId, conversationId) => {
  const { data, error } = await supabase.from("chat_messages").select("body, created_at").eq("clinic_id", clinicId).eq("conversation_id", conversationId)
    .eq("sender", "ai").gte("created_at", new Date(Date.now() - 24 * 3600000).toISOString()).order("created_at", { ascending: false }).limit(10);
  if (error) throw error;
  return (data || []).map((m) => m.body || "").join("\n");
};

/** Names of the team, so that "Priya is free at 4" isn't read as a gift. */
const teamNames = async (clinicId) => {
  const { data, error } = await supabase.from("team_members").select("display_name").eq("clinic_id", clinicId).limit(200);
  if (error) throw error;
  return (data || []).map((m) => m.display_name).filter(Boolean);
};

/** A helper fact that can't be read only makes the check stricter: the price list and the settings decide. */
const orEmpty = async (read, empty) => {
  try { return await read(); } catch (error) {
    console.error("answer check: a part not read", (error && (error.code || error.name)) || "unknown");
    return empty;
  }
};

/**
 * What the AI may promise in this chat: the price list, the offers running today, and every word of the business's own settings
 * (the same text the AI got, plus what staff wrote). For the check just before an answer is sent.
 * found = what the search in the business's documents gave the AI for this answer (from n8n). It is good for fees and
 * free extras, never for discounts or another price of a listed service: aiGuardService.js keeps them apart.
 */
const answerFacts = async (clinicId, conversationId, found = "") => {
  // all at once: the customer is waiting for the answer
  const [{ data: clinic, error }, saved, { data: prices, error: priceError }, handled, sent, people] = await Promise.all([
    supabase.from("clinics").select("id, name, phone, address").eq("id", clinicId).maybeSingle(),
    loadSettings(clinicId),
    supabase.from("business_catalog_items").select("name, price, price_type, price_min, price_max, is_active, metadata").eq("clinic_id", clinicId).eq("is_active", true).limit(500),
    staffHandled(clinicId, conversationId),
    orEmpty(() => answersSent(clinicId, conversationId), ""),
    orEmpty(() => teamNames(clinicId), []),
  ]);
  if (error) throw error;
  if (priceError) throw priceError;
  const settings = saved || {};
  const context = buildBusinessContext({ clinic: clinic || {}, settings });
  // only what STAFF wrote: a customer who types "50% off" must not make it true
  const staffWords = handled.split("\n").filter((l) => l.startsWith("Staff: ")).join("\n");
  return {
    prices: prices || [],
    offers: offerFacts(prices, context.today),
    settingsText: [context.settings_block, staffWords, ...Object.values(context.replies)].join("\n"),
    // n8n hands the search result over as JSON text: its line breaks are written as \\n
    documents: typeof found === "string" ? found.slice(0, 12000).replace(/\\n/g, "\n") : "",
    said: sent,
    people,
    health: Boolean((BUSINESS_TYPES[settings.business_type] || BUSINESS_TYPES.other).health),
    phone: settings.handover_phone || (clinic && clinic.phone) || null,
    formal: settings.tone === "formal",
  };
};

/**
 * POST /api/internal/whatsapp/business-context  (n8n, internal key) { clinic_id }
 * clinic_id must come from resolve-clinic. Unknown business 404, inactive 403, no settings 404:
 * in every one of those cases n8n must NOT run the AI.
 * conversation_id (optional, from "Save Incoming Message") makes the booking links personal (personalCode).
 */
const getBusinessContext = async (req, res) => {
  const clinicId = req.body && req.body.clinic_id;
  if (!isUuid(clinicId)) return sendError(res, "A valid clinic_id is required.", 400);
  try {
    const id = clinicId.toLowerCase();
    const { data: clinic, error } = await supabase.from("clinics").select("id, name, phone, address, status").eq("id", id).maybeSingle();
    if (error) throw error;
    if (!clinic) return sendError(res, "Clinic not found.", 404);
    if (clinic.status !== "active") return sendError(res, "Clinic is not active.", 403);

    const settings = await loadSettings(id);
    if (!settings) return sendError(res, "Business settings are not set up.", 404);

    const today = todayIn(settings.timezone || DEFAULT_SETTINGS.timezone);
    const { data: closedDates, error: datesError } = await supabase
      .from("business_closed_dates")
      .select("closed_on, reason")
      .eq("clinic_id", id)
      .gte("closed_on", today)
      .lte("closed_on", addDays(today, 60))
      .order("closed_on", { ascending: true })
      .limit(10);
    if (datesError) throw datesError;

    // all at once: the customer is waiting for the answer
    const chatId = req.body.conversation_id;
    const [linkCode, handled, name, offers] = await Promise.all([settings.booking_url ? personalCode(id, chatId) : null, staffHandled(id, chatId), chatCustomerName(id, chatId), offersNow(id, today)]);
    const context = buildBusinessContext({ clinic, settings, closedDates: closedDates || [], linkCode });
    context.settings_block += offers;
    context.settings_block += handled; // already in the AI's prompt
    return sendSuccess(res, "Business context", { clinic_id: id, customer_name: name, ...context });
  } catch (error) {
    return fail(res, "context", error);
  }
};

module.exports = { getSettings, updateSettings, listClosedDates, addClosedDate, deleteClosedDate, getBusinessContext, answerFacts };
