/**
 * ============================================================
 * FILE: src/controllers/teamController.js
 * PURPOSE: Multi-staff Part 1: a business's team members (the people who take bookings).
 *   GET    /api/clinic/team                          any signed-in staff member (read only)
 *   POST   /api/clinic/team                          admin  { display_name, title, bookable, user_id,
 *                                                             weekly_hours, all_services, service_ids, sort_order }
 *   PUT    /api/clinic/team/:id                      admin  (only the fields sent change)
 *   DELETE /api/clinic/team/:id                      admin
 *   POST   /api/clinic/team/:id/time-off             admin  { starts_on, ends_on?, reason? }
 *   DELETE /api/clinic/team/:id/time-off/:offId      admin
 *
 * WHY THIS FILE EXISTS:
 * Lets each business list who takes bookings, with their own hours, days off and services.
 * Nothing in booking reads this yet (Part 2 does), so Part 1 changes no booking behaviour.
 *
 * HOW IT CONNECTS:
 * Rules: src/services/teamService.js. Routes: src/routes/clinic.js (verifyToken +
 * enforceClinicIsolation, so req.clinicId = the user's own business; super admins are refused
 * here because they have no business). EVERY query filters by clinic_id, and the database
 * foreign keys also refuse links to another business's login or service.
 * ============================================================
 */
const supabase = require("../config/supabase");
const { sendSuccess, sendError } = require("../utils/response");
const { createAuditLog, AUDIT_ACTIONS, getClientIp } = require("../middleware/audit");
const { isUuid, todayIn, isValidTimezone } = require("../services/businessSettingsService");
const { getAppointmentService } = require("../services/appointmentService");
const { usedByOtherBusiness, NOT_YOURS } = require("../services/calendarRules");
const {
  MAX_MEMBERS, MAX_TIME_OFF, MEMBER_COLUMNS, staffLabel, checkMember, checkTimeOff, overlaps, toPublicMember,
} = require("../services/teamService");

const businessId = (req, res) => {
  if (!req.clinicId) { sendError(res, "Choose a business first.", 400); return null; }
  if (!isUuid(String(req.clinicId))) { sendError(res, "Invalid business id.", 400); return null; }
  return String(req.clinicId).toLowerCase();
};

const fail = (res, where, error) => {
  console.error(`team ${where}:`, (error && (error.code || error.name)) || "unknown");
  return sendError(res, "Something went wrong. Please try again.", 500);
};
const isUniqueViolation = (error) => error && error.code === "23505";
const isAdmin = (req) => req.user && req.user.role === "admin";

const audit = (req, clinicId, details) => createAuditLog({
  action: AUDIT_ACTIONS.CLINIC_SETTINGS_CHANGED,
  userId: req.user.id,
  clinicId,
  details: { area: "team", ...details },
  ipAddress: getClientIp(req),
});

const loadSettings = async (clinicId) => {
  const { data, error } = await supabase.from("business_settings").select("business_type, timezone").eq("clinic_id", clinicId).maybeSingle();
  if (error) throw error;
  return data || {};
};
const todayFor = (settings) => todayIn(isValidTimezone(settings.timezone) ? settings.timezone : "Asia/Kolkata");

const findOwn = async (clinicId, id) => {
  if (!isUuid(id)) return null;
  const { data, error } = await supabase.from("team_members").select(MEMBER_COLUMNS)
    .eq("id", id.toLowerCase()).eq("clinic_id", clinicId).maybeSingle();
  if (error) throw error;
  return data || null;
};

/** The business's own services (ids). Used to refuse ids of another business or unknown ones. */
const ownServiceIds = async (clinicId) => {
  const { data, error } = await supabase.from("business_catalog_items").select("id")
    .eq("clinic_id", clinicId).eq("item_type", "service");
  if (error) throw error;
  return new Set((data || []).map((r) => String(r.id).toLowerCase()));
};

/**
 * A staff login can be linked when it belongs to THIS business, is active, and isn't already
 * linked to another member. Returns an error message or null.
 */
const loginProblem = async (clinicId, userId, memberId = null) => {
  if (userId === null || userId === undefined) return null;
  const { data: user, error } = await supabase.from("users").select("id, role, status")
    .eq("id", userId).eq("clinic_id", clinicId).maybeSingle();
  if (error) throw error;
  if (!user || user.role === "super_admin") return { status: 400, message: "Choose a staff login of your business." };
  if (user.status !== "active") return { status: 400, message: "That staff login is disabled." };
  const { data: linked, error: e2 } = await supabase.from("team_members").select("id")
    .eq("clinic_id", clinicId).eq("user_id", userId);
  if (e2) throw e2;
  if ((linked || []).some((m) => m.id !== memberId)) return { status: 409, message: "That staff login is already linked to another team member." };
  return null;
};

/** Saves exactly `wanted` as the member's service list (adds the new ones, removes the others). */
const saveServices = async (clinicId, memberId, wanted) => {
  const { data, error } = await supabase.from("team_member_services").select("service_id")
    .eq("clinic_id", clinicId).eq("team_member_id", memberId);
  if (error) throw error;
  const now = (data || []).map((r) => String(r.service_id).toLowerCase());
  const toAdd = wanted.filter((id) => !now.includes(id));
  for (const id of now.filter((x) => !wanted.includes(x))) {
    const r = await supabase.from("team_member_services").delete()
      .eq("clinic_id", clinicId).eq("team_member_id", memberId).eq("service_id", id);
    if (r.error) throw r.error;
  }
  if (toAdd.length) {
    const r = await supabase.from("team_member_services")
      .insert(toAdd.map((service_id) => ({ clinic_id: clinicId, team_member_id: memberId, service_id })));
    if (r.error) throw r.error;
  }
};

/** GET /api/clinic/team */
const listTeam = async (req, res) => {
  const clinicId = businessId(req, res);
  if (!clinicId) return undefined;
  try {
    const settings = await loadSettings(clinicId);
    const today = todayFor(settings);
    const { data: members, error } = await supabase.from("team_members").select(MEMBER_COLUMNS)
      .eq("clinic_id", clinicId).order("sort_order", { ascending: true }).limit(MAX_MEMBERS + 1);
    if (error) throw error;
    const rows = (members || []).slice(0, MAX_MEMBERS)
      .sort((a, b) => (a.sort_order - b.sort_order) || a.display_name.localeCompare(b.display_name));

    const [links, offs] = await Promise.all([
      supabase.from("team_member_services").select("team_member_id, service_id").eq("clinic_id", clinicId),
      supabase.from("team_member_time_off").select("id, team_member_id, starts_on, ends_on, reason")
        .eq("clinic_id", clinicId).gte("ends_on", today).order("starts_on", { ascending: true }),
    ]);
    if (links.error) throw links.error;
    if (offs.error) throw offs.error;

    // Admins also get the business's staff logins, to link one to a member.
    let logins;
    if (isAdmin(req)) {
      const u = await supabase.from("users").select("id, full_name, role, status").eq("clinic_id", clinicId);
      if (u.error) throw u.error;
      logins = (u.data || []).filter((x) => x.role !== "super_admin")
        .map((x) => ({ id: x.id, name: x.full_name, role: x.role, active: x.status === "active" }));
    }
    const loginName = Object.fromEntries((logins || []).map((l) => [l.id, l.name]));

    return sendSuccess(res, "Team", {
      label: staffLabel(settings.business_type),
      max: MAX_MEMBERS,
      members: rows.map((m) => toPublicMember(m, {
        serviceIds: (links.data || []).filter((l) => l.team_member_id === m.id).map((l) => l.service_id),
        timeOff: (offs.data || []).filter((t) => t.team_member_id === m.id),
        login: isAdmin(req) ? (m.user_id ? { id: m.user_id, name: loginName[m.user_id] || null } : null) : undefined,
      })),
      ...(logins ? { logins } : {}),
    });
  } catch (error) {
    return fail(res, "list", error);
  }
};

/** Shared checks for add/update: the login link, the calendar and the service ids. Returns { status, message } or null. */
const linkProblems = async (clinicId, row, serviceIds, memberId = null) => {
  const login = Object.prototype.hasOwnProperty.call(row, "user_id") ? await loginProblem(clinicId, row.user_id, memberId) : null;
  if (login) return login;
  if (row.calendar_id && await usedByOtherBusiness(supabase, clinicId, row.calendar_id)) return { status: 409, message: NOT_YOURS };
  if (serviceIds && serviceIds.length) {
    const own = await ownServiceIds(clinicId);
    if (serviceIds.some((id) => !own.has(id))) return { status: 400, message: "One of the services isn't on your services list." };
  }
  return null;
};

/** POST /api/clinic/team (admin) */
const addMember = async (req, res) => {
  const clinicId = businessId(req, res);
  if (!clinicId) return undefined;
  const { row, serviceIds, error: problem } = checkMember(req.body);
  if (problem) return sendError(res, problem, 400);
  try {
    const { data: existing, error } = await supabase.from("team_members").select("id, display_name").eq("clinic_id", clinicId);
    if (error) throw error;
    if ((existing || []).length >= MAX_MEMBERS) return sendError(res, `A business can have up to ${MAX_MEMBERS} team members.`, 409);
    if ((existing || []).some((m) => m.display_name.toLowerCase() === row.display_name.toLowerCase())) {
      return sendError(res, "A team member with this name already exists.", 409);
    }
    const links = await linkProblems(clinicId, row, serviceIds);
    if (links) return sendError(res, links.message, links.status);

    const now = new Date().toISOString();
    const { data, error: insertError } = await supabase.from("team_members")
      .insert({ ...row, clinic_id: clinicId, created_at: now, updated_at: now }).select(MEMBER_COLUMNS).single();
    if (isUniqueViolation(insertError)) return sendError(res, "That name or staff login is already used by another team member.", 409);
    if (insertError || !data) throw insertError || new Error("not saved");
    if (serviceIds && serviceIds.length) {
      try { await saveServices(clinicId, data.id, serviceIds); } catch (e) {
        await supabase.from("team_members").delete().eq("id", data.id).eq("clinic_id", clinicId); // all or nothing
        throw e;
      }
    }
    await audit(req, clinicId, { added_member: data.id });
    return sendSuccess(res, "Team member added.", { member: toPublicMember(data, { serviceIds: serviceIds || [] }) }, 201);
  } catch (error) {
    return fail(res, "add", error);
  }
};

/** PUT /api/clinic/team/:id (admin) */
const updateMember = async (req, res) => {
  const clinicId = businessId(req, res);
  if (!clinicId) return undefined;
  try {
    const member = await findOwn(clinicId, req.params.id);
    if (!member) return sendError(res, "Team member not found.", 404);
    const { row, serviceIds, error: problem } = checkMember(req.body, member);
    if (problem) return sendError(res, problem, 400);
    if (row.display_name && row.display_name.toLowerCase() !== member.display_name.toLowerCase()) {
      const { data: same, error } = await supabase.from("team_members").select("id, display_name").eq("clinic_id", clinicId);
      if (error) throw error;
      if ((same || []).some((m) => m.id !== member.id && m.display_name.toLowerCase() === row.display_name.toLowerCase())) {
        return sendError(res, "A team member with this name already exists.", 409);
      }
    }
    const links = await linkProblems(clinicId, row, serviceIds, member.id);
    if (links) return sendError(res, links.message, links.status);

    let saved = member;
    if (Object.keys(row).length) {
      const { data, error } = await supabase.from("team_members")
        .update({ ...row, updated_at: new Date().toISOString() })
        .eq("id", member.id).eq("clinic_id", clinicId).select(MEMBER_COLUMNS).single();
      if (isUniqueViolation(error)) return sendError(res, "That name or staff login is already used by another team member.", 409);
      if (error || !data) throw error || new Error("not saved");
      saved = data;
    }
    if (serviceIds !== undefined) await saveServices(clinicId, member.id, serviceIds);
    await audit(req, clinicId, { changed_member: member.id, fields: [...Object.keys(row), ...(serviceIds !== undefined ? ["service_ids"] : [])] });
    return sendSuccess(res, "Team member saved.", { member: toPublicMember(saved) });
  } catch (error) {
    return fail(res, "update", error);
  }
};

/** DELETE /api/clinic/team/:id (admin). Their days off and service list go with them. */
const deleteMember = async (req, res) => {
  const clinicId = businessId(req, res);
  if (!clinicId) return undefined;
  try {
    const member = await findOwn(clinicId, req.params.id);
    if (!member) return sendError(res, "Team member not found.", 404);
    // Multi-staff Part 2: their upcoming bookings would lose their person. Move or cancel them first.
    if (await getAppointmentService().upcomingForMember(clinicId, member.id)) {
      return sendError(res, "This person has upcoming bookings. Move or cancel them first, or switch off \"Takes bookings\".", 409);
    }
    const { error } = await supabase.from("team_members").delete().eq("id", member.id).eq("clinic_id", clinicId);
    if (error) throw error;
    await audit(req, clinicId, { removed_member: member.id });
    return sendSuccess(res, "Team member removed.", { id: member.id });
  } catch (error) {
    return fail(res, "delete", error);
  }
};

/** POST /api/clinic/team/:id/time-off (admin) */
const addTimeOff = async (req, res) => {
  const clinicId = businessId(req, res);
  if (!clinicId) return undefined;
  try {
    const member = await findOwn(clinicId, req.params.id);
    if (!member) return sendError(res, "Team member not found.", 404);
    const today = todayFor(await loadSettings(clinicId));
    const { row, error: problem } = checkTimeOff(req.body, today);
    if (problem) return sendError(res, problem, 400);
    const { data: upcoming, error } = await supabase.from("team_member_time_off").select("id, starts_on, ends_on")
      .eq("clinic_id", clinicId).eq("team_member_id", member.id).gte("ends_on", today);
    if (error) throw error;
    if ((upcoming || []).length >= MAX_TIME_OFF) return sendError(res, `Up to ${MAX_TIME_OFF} upcoming days off per team member.`, 409);
    if ((upcoming || []).some((t) => overlaps(t, row))) return sendError(res, "These days overlap days off already saved.", 409);
    const { data, error: insertError } = await supabase.from("team_member_time_off")
      .insert({ ...row, clinic_id: clinicId, team_member_id: member.id }).select("id, starts_on, ends_on, reason").single();
    if (insertError || !data) throw insertError || new Error("not saved");
    await audit(req, clinicId, { member: member.id, added_time_off: `${data.starts_on}..${data.ends_on}` });
    return sendSuccess(res, "Days off saved.", { time_off: { id: data.id, starts_on: data.starts_on, ends_on: data.ends_on, reason: data.reason || null } }, 201);
  } catch (error) {
    return fail(res, "time-off add", error);
  }
};

/** DELETE /api/clinic/team/:id/time-off/:offId (admin) */
const deleteTimeOff = async (req, res) => {
  const clinicId = businessId(req, res);
  if (!clinicId) return undefined;
  try {
    const member = await findOwn(clinicId, req.params.id);
    if (!member || !isUuid(req.params.offId)) return sendError(res, "Days off not found.", 404);
    const offId = req.params.offId.toLowerCase();
    const { data, error } = await supabase.from("team_member_time_off").select("id")
      .eq("id", offId).eq("clinic_id", clinicId).eq("team_member_id", member.id).maybeSingle();
    if (error) throw error;
    if (!data) return sendError(res, "Days off not found.", 404);
    const r = await supabase.from("team_member_time_off").delete().eq("id", offId).eq("clinic_id", clinicId).eq("team_member_id", member.id);
    if (r.error) throw r.error;
    await audit(req, clinicId, { member: member.id, removed_time_off: offId });
    return sendSuccess(res, "Days off removed.", { id: offId });
  } catch (error) {
    return fail(res, "time-off delete", error);
  }
};

module.exports = { listTeam, addMember, updateMember, deleteMember, addTimeOff, deleteTimeOff };
