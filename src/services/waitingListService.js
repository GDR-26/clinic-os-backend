/**
 * ============================================================
 * FILE: src/services/waitingListService.js
 * PURPOSE: The waiting list. A customer whose day is full leaves their name; when a time opens, the
 *          team is told who is first in line, and books it for them from the staff app.
 *
 * HOW A TIME REACHES SOMEONE:
 *   1. A booking is cancelled, moved or made shorter -> appointmentService calls timeFreed().
 *   2. The rows waiting for that day are marked check_wanted and looked at in order (oldest first).
 *      The whole visit must fit, for the person and the part of the day they asked for, in our records
 *      AND in the Google calendars.
 *   3. The first one who fits becomes 'time_open' and the admins get one email.
 *   4. Staff call them and press Book. Nothing is held meanwhile: whoever books first gets the time.
 * The mark is only taken off once the row was really looked at, so a restart or an unreadable calendar
 * just means "look again" at the next five-minute round.
 *
 * TENANT SAFETY: every query is limited to one clinic_id (from the middleware or from the row itself).
 * ============================================================
 */
const { todayIn, addDays, isUuid } = require("./businessSettingsService");
const { effectiveRules } = require("./bookingRulesService");
const { slotMinute, busyByLane, busyFor, samePhone } = require("./appointmentRules");

const COLUMNS = "id, clinic_id, wanted_on, part_of_day, team_member_id, staff_name, services, service_name, duration_minutes, "
  + "customer_name, customer_phone, customer_email, status, open_at, open_lane, alerted_at, check_wanted, created_at";
const PARTS = { any: [0, 1440], morning: [0, 720], afternoon: [720, 1020], evening: [1020, 1440] };
const MAX_PER_PHONE = 3;       // days one number can wait for at the same time
const KEEP_DAYS = 30;          // after the day they wanted, the row is deleted
const HOUSEKEEPING_MS = 3600000;

const MESSAGES = {
  already: "You're already on the waiting list for this day.",
  too_many: `You can be on the waiting list for up to ${MAX_PER_PHONE} days at a time.`,
  still_free: "There are still free times on this day. Please choose one of them.",
  closed: "We're closed or not available on this day. Please pick another date.",
  gone: "This person is no longer on the waiting list. Refresh the list.",
};

const inPart = (value, part) => {
  const m = slotMinute(value);
  const [from, to] = PARTS[part] || PARTS.any;
  return m !== null && m >= from && m < to;
};
const isUnique = (e) => e && e.code === "23505";

const createWaitingListService = ({ db, form, appointments, now = () => new Date(), notifyAdmins = async () => false, log = console, links = null } = {}) => {
  const idsOf = (row) => (Array.isArray(row.services) ? row.services.map((s) => s.id).filter(Boolean) : []);
  const pickOf = (row) => ({ serviceIds: idsOf(row), other: row.service_name, person: row.team_member_id || null });

  const setRow = async (clinicId, id, patch, guard = {}) => {
    let q = db.from("waiting_list").update({ ...patch, updated_at: now().toISOString() }).eq("id", id).eq("clinic_id", clinicId);
    for (const [k, v] of Object.entries(guard)) q = q.eq(k, v);
    const { data, error } = await q.select(COLUMNS);
    if (error) throw error;
    return (data && data[0]) || null;
  };

  const todayOf = async (clinicId) => {
    const { data, error } = await db.from("business_settings").select("timezone").eq("clinic_id", clinicId).maybeSingle();
    if (error) throw error;
    return todayIn(effectiveRules(data || {}).timezone, now());
  };

  // ── customers ──
  /** Join. Returns { ok: true, id } or { error, status }. `phone` is already checked and digits only. */
  const join = async ({ clinicId, date, booking, pick, part = "any", name, phone, email = null }) => {
    const partOfDay = Object.prototype.hasOwnProperty.call(PARTS, part) ? part : "any";
    const t = await form.times({ clinicId, date, booking, pick });
    if (t.error) return { error: t.error, status: 400 };
    if (t.state === "closed" || t.state === "off") return { error: MESSAGES.closed, status: 409 };
    if (t.available.some((s) => inPart(s.value, partOfDay))) return { error: MESSAGES.still_free, status: 409, still_free: true };

    const { data: mine, error: e0 } = await db.from("waiting_list").select("id, wanted_on").eq("clinic_id", clinicId)
      .eq("customer_phone", phone).in("status", ["waiting", "time_open"]).gte("wanted_on", await todayOf(clinicId));
    if (e0) throw e0;
    if ((mine || []).some((r) => r.wanted_on === date)) return { error: MESSAGES.already, status: 409 };
    if ((mine || []).length >= MAX_PER_PHONE) return { error: MESSAGES.too_many, status: 409 };

    const visit = await appointments.visitFor(clinicId, { serviceIds: pick.serviceIds, serviceName: pick.other });
    let staffName = null;
    if (pick.person) {
      const person = (await appointments.loadTeam(clinicId, date)).find((m) => m.id === pick.person && m.bookable !== false);
      if (!person) return { error: "Please choose the person again.", status: 400 };
      staffName = person.display_name;
    }
    const { data, error } = await db.from("waiting_list").insert({
      clinic_id: clinicId, wanted_on: date, part_of_day: partOfDay, team_member_id: pick.person || null, staff_name: staffName,
      services: visit.services, service_name: visit.name.slice(0, 120), duration_minutes: visit.duration,
      customer_name: name, customer_phone: phone, customer_email: email,
    }).select("id").single();
    if (isUnique(error)) return { error: MESSAGES.already, status: 409 };
    if (error) throw error;
    return { ok: true, id: data.id };
  };

  /** They have a booking on that day now: off the list. */
  const customerBooked = async (clinicId, phone, date) => {
    const { data, error } = await db.from("waiting_list").select("id, customer_phone").eq("clinic_id", clinicId)
      .eq("wanted_on", date).in("status", ["waiting", "time_open"]);
    if (error) throw error;
    for (const r of data || []) {
      if (samePhone(r.customer_phone, phone)) await setRow(clinicId, r.id, { status: "booked", open_at: null, open_lane: null, check_wanted: false });
    }
  };

  // ── a time opened ──
  /** Mark the day and look at it. The look runs on its own, so the customer who cancelled doesn't wait for it. */
  const timeFreed = async (clinicId, startsAt) => {
    const { data: s, error: e0 } = await db.from("business_settings").select("timezone").eq("clinic_id", clinicId).maybeSingle();
    if (e0) throw e0;
    await lookAgain(clinicId, todayIn(effectiveRules(s || {}).timezone, new Date(startsAt)));
  };

  const lookAgain = async (clinicId, date) => {
    const { data, error } = await db.from("waiting_list").update({ check_wanted: true })
      .eq("clinic_id", clinicId).eq("wanted_on", date).eq("status", "waiting").select("id");
    if (error) throw error;
    if (data && data.length) running = checkDay(clinicId, date).catch((e) => log.error("waiting list: check failed", (e && (e.code || e.name)) || "unknown"));
    return (data || []).length;
  };
  let running = Promise.resolve();

  /** Everyone marked for one day, oldest first. Returns how many now have an open time. */
  const checkDay = async (clinicId, date) => {
    const { data: due, error } = await db.from("waiting_list").update({ check_wanted: false })
      .eq("clinic_id", clinicId).eq("wanted_on", date).eq("status", "waiting").eq("check_wanted", true).select(COLUMNS);
    if (error) throw error;
    const rows = [...(due || [])].sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0));
    if (!rows.length) return 0;
    const back = (r) => setRow(clinicId, r.id, { check_wanted: true }, { status: "waiting" });
    const booking = await form.loadRules(clinicId);
    if (!booking || date < await todayOf(clinicId)) return 0;

    // A time already promised to someone further up is not offered twice.
    const { data: open, error: e2 } = await db.from("waiting_list").select(COLUMNS).eq("clinic_id", clinicId).eq("wanted_on", date).eq("status", "time_open");
    if (e2) throw e2;
    const promised = (open || []).map((r) => ({ lane: r.open_lane, start: Date.parse(r.open_at), end: Date.parse(r.open_at) + r.duration_minutes * 60000 }));
    const cache = new Map();
    const opened = [];
    for (const [i, row] of rows.entries()) {
      try {
        const pick = pickOf(row);
        const key = JSON.stringify(pick);
        if (!cache.has(key)) {
          const a = await appointments.availability({ clinicId, date, booking, serviceIds: pick.serviceIds, serviceName: pick.other, person: pick.person, notice: 0 });
          cache.set(key, a.badService ? { slots: [], duration: 0 } : { ...(await form.googleTimes(clinicId, date, a)), duration: a.duration });
        }
        const { slots, unreadable, duration } = cache.get(key);
        if (unreadable) { await back(row); continue; }
        let hit = null;
        for (const s of slots.filter((x) => inPart(x.value, row.part_of_day))) {
          const lane = s.lanes.find((l) => !promised.some((p) => p.lane === l && p.start < s.ms + duration * 60000 && s.ms < p.end));
          if (lane) { hit = { ms: s.ms, lane }; break; }
        }
        if (!hit) continue;
        const saved = await setRow(clinicId, row.id, { status: "time_open", open_at: new Date(hit.ms).toISOString(), open_lane: hit.lane }, { status: "waiting" });
        if (!saved) continue;
        promised.push({ lane: hit.lane, start: hit.ms, end: hit.ms + duration * 60000 });
        opened.push(saved);
      } catch (e) {
        log.error("waiting list: could not look at the day", (e && (e.code || e.name)) || "unknown");
        for (const r of rows.slice(i)) await back(r); // n8n or the database had a problem: next round again
        break;
      }
    }
    if (opened.length) {
      let sent = false;
      try { sent = await notifyAdmins(clinicId, opened); } catch (e) { sent = false; }
      if (sent) for (const r of opened) await setRow(clinicId, r.id, { alerted_at: now().toISOString() });
    }
    return opened.length;
  };

  let cleanedAt = 0;
  /** Every five minutes: days still marked (after a restart or an unreadable calendar) and the hourly clean-up. */
  const round = async () => {
    const { data, error } = await db.from("waiting_list").select("clinic_id, wanted_on").eq("check_wanted", true).eq("status", "waiting")
      .gte("wanted_on", addDays(now().toISOString().slice(0, 10), -1)).limit(200);
    if (error) throw error;
    const days = new Map((data || []).map((r) => [`${r.clinic_id}|${r.wanted_on}`, r]));
    for (const r of days.values()) await checkDay(r.clinic_id, r.wanted_on);
    if (now().getTime() - cleanedAt >= HOUSEKEEPING_MS) {
      cleanedAt = now().getTime();
      const { error: e2 } = await db.from("waiting_list").delete().lt("wanted_on", addDays(now().toISOString().slice(0, 10), -KEEP_DAYS));
      if (e2) throw e2;
      if (links) await links.deleteExpired();
    }
  };

  // ── staff ──
  /** The list for the staff app. A time_open that was taken meanwhile goes back to waiting first. */
  const list = async (clinicId) => {
    const { data, error } = await db.from("waiting_list").select(COLUMNS).eq("clinic_id", clinicId)
      .in("status", ["waiting", "time_open"]).gte("wanted_on", await todayOf(clinicId))
      .order("wanted_on", { ascending: true }).order("created_at", { ascending: true }).limit(300);
    if (error) throw error;
    const names = new Map((await appointments.loadTeam(clinicId, "2000-01-01")).map((m) => [m.id, m.display_name]));
    const out = [];
    for (let r of data || []) {
      if (r.status === "time_open") {
        const start = Date.parse(r.open_at);
        const busy = busyFor({ id: r.open_lane }, busyByLane(await appointments.rowsAround(clinicId, r.wanted_on)), clinicId);
        const taken = start < now().getTime() || busy.some((b) => b.start < start + r.duration_minutes * 60000 && start < b.end);
        if (taken) r = await setRow(clinicId, r.id, { status: "waiting", open_at: null, open_lane: null, check_wanted: start >= now().getTime() }, { status: "time_open" }) || r;
      }
      out.push({
        id: r.id, wanted_on: r.wanted_on, part_of_day: r.part_of_day, person: r.team_member_id, person_name: r.staff_name,
        service_name: r.service_name, duration_minutes: r.duration_minutes, customer_name: r.customer_name,
        customer_phone: r.customer_phone, customer_email: r.customer_email, state: r.status === "time_open" ? "time_open" : "waiting",
        open_at: r.open_at, open_with: r.open_lane ? names.get(r.open_lane) || null : null, joined_at: r.created_at,
      });
    }
    return out;
  };

  const find = async (clinicId, id) => {
    if (!isUuid(id)) return null;
    const { data, error } = await db.from("waiting_list").select(COLUMNS).eq("id", id.toLowerCase()).eq("clinic_id", clinicId)
      .in("status", ["waiting", "time_open"]).maybeSingle();
    if (error) throw error;
    return data || null;
  };

  /** Free times of the wanted day for one waiting customer (staff may book right up to now). */
  const timesFor = async (clinicId, id) => {
    const row = await find(clinicId, id);
    if (!row) return { error: MESSAGES.gone, status: 404 };
    const booking = await form.loadRules(clinicId);
    if (!booking) return { error: "Opening hours aren't set up yet.", status: 503 };
    const t = await form.times({ clinicId, date: row.wanted_on, booking, pick: pickOf(row), notice: 0 });
    return t.error ? { error: t.error, status: 409 } : t;
  };

  /** Book a time for them. Passes on what appointmentService.book says; booked = off the list (onBooked). */
  const bookFor = async ({ clinicId, id, bookingTime, userId }) => {
    const row = await find(clinicId, id);
    if (!row) return { kind: "gone", message: MESSAGES.gone };
    const booking = await form.loadRules(clinicId);
    if (!booking) return { kind: "gone", message: "Opening hours aren't set up yet." };
    const pick = pickOf(row);
    const out = await appointments.book({
      clinicId, booking, notice: 0, source: "staff", userId,
      fields: { name: row.customer_name, phone: row.customer_phone, mail: row.customer_email || "", booking_time: bookingTime,
        service: row.service_name, services: pick.serviceIds, person: pick.person },
    });
    // Outcome unknown: "Bookings to check" takes over, the customer must not be offered a second time.
    if (out.kind === "confirming") await setRow(clinicId, row.id, { status: "booked", open_at: null, open_lane: null, check_wanted: false });
    return { ...out, row };
  };

  /** Off the list; the next in line is looked at if a time was open for this one. */
  const remove = async (clinicId, id) => {
    const row = await find(clinicId, id);
    if (!row) return false;
    await setRow(clinicId, row.id, { status: "removed", open_at: null, open_lane: null, check_wanted: false });
    if (row.status === "time_open") await lookAgain(clinicId, row.wanted_on);
    return true;
  };

  return { join, customerBooked, timeFreed, lookAgain, checkDay, round, list, timesFor, bookFor, remove, settled: () => running };
};

/** One email per active admin. No customer name or number in it: the app shows them. */
const emailAdmins = async (db, clinicId, rows) => {
  const { sendEmail, escapeHtml } = require("./emailService");
  const { data: admins, error } = await db.from("users").select("email, role, status").eq("clinic_id", clinicId).eq("role", "admin");
  if (error) throw error;
  const to = (admins || []).filter((u) => u.status === "active" && typeof u.email === "string" && u.email.includes("@")).map((u) => u.email);
  if (!to.length) return false;
  const { data: s } = await db.from("business_settings").select("timezone").eq("clinic_id", clinicId).maybeSingle();
  const tz = effectiveRules(s || {}).timezone;
  const items = rows.map((r) => `<li><strong>${escapeHtml(new Date(r.open_at).toLocaleString("en-IN", { timeZone: tz, dateStyle: "medium", timeStyle: "short" }))}</strong>: ${escapeHtml(r.service_name)}</li>`).join("");
  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
      <h2 style="color: #1a1a2e;">A time opened for your waiting list</h2>
      <ul>${items}</ul>
      <p>Open the Replyo app, go to <strong>Appointments</strong> and look at <strong>Waiting list</strong> to see who to call.
         The time isn't held: whoever books it first gets it.</p>
    </div>`;
  let delivered = 0;
  for (const address of to) {
    try { await sendEmail({ to: address, subject: "A time opened for your waiting list", html }); delivered += 1; } catch (e) { console.error("waiting list: one email failed", (e && e.name) || "unknown"); }
  }
  return delivered > 0;
};

let real = null;
const getWaitingListService = () => {
  if (!real) {
    const db = require("../config/supabase");
    real = createWaitingListService({
      db, form: require("./bookingFormService").getBookingFormService(), appointments: require("./appointmentService").getAppointmentService(),
      notifyAdmins: (clinicId, rows) => emailAdmins(db, clinicId, rows), links: require("./bookingLinkService").getBookingLinkService(),
    });
  }
  return real;
};

module.exports = { createWaitingListService, getWaitingListService, emailAdmins, MESSAGES, PARTS, MAX_PER_PHONE, inPart };
