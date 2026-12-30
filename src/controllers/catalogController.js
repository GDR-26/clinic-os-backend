/**
 * ============================================================
 * FILE: src/controllers/catalogController.js
 * PURPOSE: Handlers for a business's services and prices (Settings "Batch B"):
 *   GET    /api/clinic/services          any signed-in staff member (read only)
 *   POST   /api/clinic/services          admin   { name, category, description, price_type, price,
 *                                                   price_min, price_max, duration_minutes, aliases, is_active }
 *   PUT    /api/clinic/services/:id      admin   (only the fields sent change)
 *   DELETE /api/clinic/services/:id      admin
 *   PUT    /api/clinic/services/:id/offer   admin   { price, starts_on, ends_on, applies_to: "visit" | "booking" }
 *   DELETE /api/clinic/services/:id/offer   admin
 *   POST   /api/internal/whatsapp/service-prices   n8n only (internal key) { clinic_id, service }
 *
 * WHY THIS FILE EXISTS:
 * Each business keeps its own price list, and the WhatsApp AI quotes prices from it instead of
 * Smile Dental's Google Sheet.
 *
 * HOW IT CONNECTS:
 * Rules and the price finder: src/services/catalogService.js. Table: business_catalog_items
 * (only item_type 'service' is used for now). Routes: src/routes/clinic.js (verifyToken +
 * enforceClinicIsolation, so req.clinicId = the user's own business) and src/routes/whatsapp.js
 * (internalAuth; clinic_id comes from resolve-clinic, never from the AI). Every query filters
 * by clinic_id. Unknown or inactive business = an error the n8n tool turns into PRICES_UNAVAILABLE.
 * ============================================================
 */

const supabase = require("../config/supabase");
const { sendSuccess, sendError } = require("../utils/response");
const { createAuditLog, AUDIT_ACTIONS, getClientIp } = require("../middleware/audit");
const { isUuid, todayIn, DEFAULT_SETTINGS } = require("../services/businessSettingsService");
const { checkOffer, offerConflict } = require("../services/offerService");
const { ITEM_COLUMNS, MAX_ITEMS, checkItem, toPublicItem, sameName, findPrices } = require("../services/catalogService");

const businessId = (req, res) => {
  if (!req.clinicId) { sendError(res, "Choose a business first.", 400); return null; }
  if (!isUuid(String(req.clinicId))) { sendError(res, "Invalid business id.", 400); return null; }
  return String(req.clinicId).toLowerCase();
};

const fail = (res, where, error) => {
  console.error(`catalog ${where}:`, (error && (error.code || error.name)) || "unknown");
  return sendError(res, "Something went wrong. Please try again.", 500);
};

const listRows = async (clinicId) => {
  const { data, error } = await supabase
    .from("business_catalog_items")
    .select(ITEM_COLUMNS)
    .eq("clinic_id", clinicId)
    .eq("item_type", "service")
    .order("name", { ascending: true })
    .limit(MAX_ITEMS + 1);
  if (error) throw error;
  return data || [];
};

/** Today's date where the business is: offers start and end by it. */
const businessToday = async (clinicId) => {
  const { data, error } = await supabase.from("business_settings").select("timezone").eq("clinic_id", clinicId).maybeSingle();
  if (error) throw error;
  return todayIn((data && data.timezone) || DEFAULT_SETTINGS.timezone);
};

const audit = (req, clinicId, details) => createAuditLog({
  action: AUDIT_ACTIONS.CLINIC_SETTINGS_CHANGED,
  userId: req.user.id,
  clinicId,
  details: { area: "services", ...details },
  ipAddress: getClientIp(req),
});

/** GET /api/clinic/services */
const listServices = async (req, res) => {
  const clinicId = businessId(req, res);
  if (!clinicId) return undefined;
  try {
    const [rows, today] = await Promise.all([listRows(clinicId), businessToday(clinicId)]);
    return sendSuccess(res, "Services", { services: rows.slice(0, MAX_ITEMS).map((r) => toPublicItem(r, today)), max: MAX_ITEMS, today });
  } catch (error) {
    return fail(res, "list", error);
  }
};

/** POST /api/clinic/services (admin) */
const addService = async (req, res) => {
  const clinicId = businessId(req, res);
  if (!clinicId) return undefined;
  const { row, error: problem } = checkItem(req.body);
  if (problem) return sendError(res, problem, 400);
  try {
    const rows = await listRows(clinicId);
    if (rows.length >= MAX_ITEMS) return sendError(res, `A business can list up to ${MAX_ITEMS} services.`, 409);
    if (rows.some((r) => sameName(r.name, row.name))) return sendError(res, "A service with this name already exists.", 409);

    // Currency follows the business's settings (INR until other countries are opened).
    const { data: settings, error: settingsError } = await supabase
      .from("business_settings").select("currency").eq("clinic_id", clinicId).maybeSingle();
    if (settingsError) throw settingsError;

    const now = new Date().toISOString();
    const { data, error } = await supabase
      .from("business_catalog_items")
      .insert({
        metadata: {}, is_active: true, ...row,
        clinic_id: clinicId, item_type: "service", currency: (settings && settings.currency) || "INR",
        created_at: now, updated_at: now,
      })
      .select(ITEM_COLUMNS)
      .single();
    if (error || !data) throw error || new Error("not saved");

    await audit(req, clinicId, { added: data.name });
    return sendSuccess(res, "Service added.", { service: toPublicItem(data) }, 201);
  } catch (error) {
    return fail(res, "add", error);
  }
};

const findOwn = async (clinicId, id) => {
  const { data, error } = await supabase
    .from("business_catalog_items")
    .select(ITEM_COLUMNS)
    .eq("id", id)
    .eq("clinic_id", clinicId)
    .eq("item_type", "service")
    .maybeSingle();
  if (error) throw error;
  return data || null;
};

/** PUT /api/clinic/services/:id (admin). Only a service of the caller's own business. */
const updateService = async (req, res) => {
  const clinicId = businessId(req, res);
  if (!clinicId) return undefined;
  const id = req.params && req.params.id;
  if (!isUuid(id)) return sendError(res, "Invalid service id.", 400);
  try {
    const existing = await findOwn(clinicId, id);
    if (!existing) return sendError(res, "Service not found.", 404);
    const { row, error: problem } = checkItem(req.body, existing);
    if (problem) return sendError(res, problem, 400);
    const today = await businessToday(clinicId);
    const conflict = offerConflict({ ...existing, ...row }, today);
    if (conflict) return sendError(res, conflict, 409);
    if (row.name && !sameName(row.name, existing.name)) {
      const rows = await listRows(clinicId);
      if (rows.some((r) => r.id !== id && sameName(r.name, row.name))) return sendError(res, "A service with this name already exists.", 409);
    }
    const { data, error } = await supabase
      .from("business_catalog_items")
      .update({ ...row, updated_at: new Date().toISOString() })
      .eq("id", id)
      .eq("clinic_id", clinicId)
      .select(ITEM_COLUMNS)
      .single();
    if (error || !data) throw error || new Error("not saved");

    await audit(req, clinicId, { changed: data.name, fields: Object.keys(row) });
    return sendSuccess(res, "Service saved.", { service: toPublicItem(data, today) });
  } catch (error) {
    return fail(res, "update", error);
  }
};

/** DELETE /api/clinic/services/:id (admin). Only a service of the caller's own business. */
const deleteService = async (req, res) => {
  const clinicId = businessId(req, res);
  if (!clinicId) return undefined;
  const id = req.params && req.params.id;
  if (!isUuid(id)) return sendError(res, "Invalid service id.", 400);
  try {
    const { data, error } = await supabase
      .from("business_catalog_items")
      .delete()
      .eq("id", id)
      .eq("clinic_id", clinicId)
      .eq("item_type", "service")
      .select("id, name");
    if (error) throw error;
    if (!data || data.length === 0) return sendError(res, "Service not found.", 404);
    await audit(req, clinicId, { removed: data[0].name });
    return sendSuccess(res, "Service removed.", { id });
  } catch (error) {
    return fail(res, "delete", error);
  }
};

/** Saves metadata.offer of one own service (null = remove it); the other names stay as they are. */
const saveOffer = async (clinicId, existing, offer) => {
  const metadata = { ...(existing.metadata || {}) };
  if (offer) metadata.offer = offer; else delete metadata.offer;
  const { data, error } = await supabase
    .from("business_catalog_items")
    .update({ metadata, updated_at: new Date().toISOString() })
    .eq("id", existing.id)
    .eq("clinic_id", clinicId)
    .select(ITEM_COLUMNS)
    .single();
  if (error || !data) throw error || new Error("not saved");
  return data;
};

/** PUT /api/clinic/services/:id/offer (admin): adds the offer or replaces it. */
const setOffer = async (req, res) => {
  const clinicId = businessId(req, res);
  if (!clinicId) return undefined;
  const id = req.params && req.params.id;
  if (!isUuid(id)) return sendError(res, "Invalid service id.", 400);
  try {
    const [existing, today] = await Promise.all([findOwn(clinicId, id), businessToday(clinicId)]);
    if (!existing) return sendError(res, "Service not found.", 404);
    const { value, error: problem } = checkOffer(req.body, existing, today);
    if (problem) return sendError(res, problem, 400);
    const data = await saveOffer(clinicId, existing, value);
    await audit(req, clinicId, { offer_saved: data.name, ...value });
    return sendSuccess(res, "Offer saved.", { service: toPublicItem(data, today) });
  } catch (error) {
    return fail(res, "offer", error);
  }
};

/** DELETE /api/clinic/services/:id/offer (admin) */
const removeOffer = async (req, res) => {
  const clinicId = businessId(req, res);
  if (!clinicId) return undefined;
  const id = req.params && req.params.id;
  if (!isUuid(id)) return sendError(res, "Invalid service id.", 400);
  try {
    const [existing, today] = await Promise.all([findOwn(clinicId, id), businessToday(clinicId)]);
    if (!existing) return sendError(res, "Service not found.", 404);
    if (!existing.metadata || !existing.metadata.offer) return sendError(res, "This service has no offer.", 404);
    const data = await saveOffer(clinicId, existing, null);
    await audit(req, clinicId, { offer_removed: data.name });
    return sendSuccess(res, "Offer removed.", { service: toPublicItem(data, today) });
  } catch (error) {
    return fail(res, "offer remove", error);
  }
};

/**
 * POST /api/internal/whatsapp/service-prices  (n8n, internal key) { clinic_id, service }
 * clinic_id must come from resolve-clinic. Returns { result } with the same texts as the old
 * Sheet3 tool. Unknown business 404, inactive 403: the n8n tool then answers PRICES_UNAVAILABLE.
 */
const servicePrices = async (req, res) => {
  const clinicId = req.body && req.body.clinic_id;
  if (!isUuid(clinicId)) return sendError(res, "A valid clinic_id is required.", 400);
  const service = req.body.service;
  if (service !== undefined && service !== null && typeof service !== "string") return sendError(res, "service must be text.", 400);
  try {
    const id = clinicId.toLowerCase();
    const { data: clinic, error } = await supabase.from("clinics").select("id, status").eq("id", id).maybeSingle();
    if (error) throw error;
    if (!clinic) return sendError(res, "Clinic not found.", 404);
    if (clinic.status !== "active") return sendError(res, "Clinic is not active.", 403);

    const [rows, today] = await Promise.all([listRows(id), businessToday(id)]);
    return sendSuccess(res, "Service prices", { result: findPrices(rows, String(service || "").slice(0, 200), today) });
  } catch (error) {
    return fail(res, "prices", error);
  }
};

module.exports = { listServices, addService, updateService, deleteService, setOffer, removeOffer, servicePrices };
