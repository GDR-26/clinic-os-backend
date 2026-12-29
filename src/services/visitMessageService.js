/**
 * ============================================================
 * FILE: src/services/visitMessageService.js
 * PURPOSE: Every automatic message about a visit, for every business (new way, BOOKING_STORE):
 *   announce()  right after a change: "You're booked", "Your new time is set", "Your booking is cancelled"
 *   sendDue()   Replyo's own clock: first and second reminder, review request, "would you like to book again?"
 *
 * WHY THIS FILE EXISTS:
 * Three n8n timers read the Google Sheet of one business. Here one clock looks at Supabase for all active
 * businesses. The words and timing are each business's own (Settings > Reminders); n8n only delivers.
 *
 * NEVER TWICE: a row in booking_messages is written BEFORE sending. The database refuses a second row for
 * the same visit time, so two servers, or a restart halfway, can't send the same reminder again. Only
 * when n8n certainly never took the message is the row removed, so the next round tries again.
 *
 * PRIVACY: no message text, name or number is saved here or logged.
 * TENANT SAFETY: the clock handles one business at a time and every query carries that business's id.
 * ============================================================
 */
const { inSupabase } = require("../config/bookingStore");
const { fullPhone } = require("../utils/fullPhone");
const { planMessages, actionLink, escapeHtml, dateLabel, timeLabel, oneLine, REMINDER_COLUMNS } = require("./reminderService");
const { confirmationCard } = require("./bookingMessageService");
const { effectiveRules } = require("./bookingRulesService");
const { createBookingListService } = require("./bookingListService");

const VISIT = "id, clinic_id, booking_code, service_name, staff_name, duration_minutes, starts_at, customer_name, customer_phone, customer_email, status, created_at, updated_at, calendar_event_id";
const CLINIC = "id, name, phone, address, status, whatsapp_phone_number_id";
const SETTINGS = ["clinic_id", "timezone", "business_type", "tone", "booking_url", "review_url", "maps_url", "handover_phone", ...REMINDER_COLUMNS].join(", ");
const KIND = { "24hr": "first_reminder", "1hr": "second_reminder", review: "review", no_show: "no_show" };
const QUIET = { first: 180, second: 30, no_show: 60 }; // minutes without a timed message after a change (see planMessages)
const SLOW_JOBS_MS = 30 * 60000;  // reviews and "book again?" don't need a look every 5 minutes
const MAX_PER_ROUND = 40;         // per business; the rest goes in the next round
const HOUR = 3600000;

// ── the words of announce() ──

const TITLE = { booked: "You're booked", moved: "Your new time is set", cancelled: "Your booking is cancelled" };

const cancelledCard = ({ settings, row }) => {
  const s = settings || {};
  const friendly = s.tone !== "formal";
  const e = (emoji) => (friendly ? `${emoji} ` : "");
  const tz = effectiveRules(s).timezone;
  const at = new Date(row.starts_at);
  const link = s.booking_url ? actionLink(s.booking_url, "book") : null;
  const clean = (v) => oneLine(String(v || "").replace(/[*_~`]/g, " "), 120);
  const body = [
    `${e("✅")}*${TITLE.cancelled}*`, "", `${e("📋")}For: ${clean(row.service_name)}`, `${e("📅")}It was on: ${dateLabel(tz, at)}, ${timeLabel(tz, at)}`,
    `${e("🆔")}Booking ID: ${row.booking_code}`, "", link ? `To book a new time: ${link}` : "You can book a new time here whenever you like.",
  ].join("\n");
  return { recipient_type: "individual", type: "text", text: { preview_url: false, body } };
};

const visitEmail = ({ clinic, settings, row, kind }) => {
  const s = settings || {};
  const tz = effectiveRules(s).timezone;
  const at = new Date(row.starts_at);
  const biz = oneLine(clinic.name, 80);
  const when = `${dateLabel(tz, at)} at ${timeLabel(tz, at)}`;
  const link = (action) => (s.booking_url ? actionLink(s.booking_url, action) : null);
  const line = (label, value) => (value ? `${label}: ${escapeHtml(value)}<br>` : "");
  const a = (href, text) => (href ? `<a href="${escapeHtml(href)}">${text}</a>` : "");
  const actions = kind === "cancelled" ? a(link("book"), "Book a new time") : [a(link("reschedule"), "Change the time"), a(link("cancel"), "Cancel")].filter(Boolean).join(" &middot; ");
  return {
    subject: `${kind === "booked" ? "Booked" : kind === "moved" ? "New time" : "Cancelled"}: ${when} - ${biz}`,
    html: [
      `Dear ${escapeHtml(row.customer_name || "customer")},<br><br><b>${TITLE[kind]}</b> at ${escapeHtml(biz)}.<br><br>`,
      line("For", row.service_name), line("With", row.staff_name), line(kind === "cancelled" ? "It was on" : "When", when),
      kind === "cancelled" ? "" : line("Where", clinic.address), line("Booking ID", row.booking_code), kind === "cancelled" ? "" : line("Phone", clinic.phone),
      actions ? `<br>${actions}<br>` : "", `<br>${escapeHtml(biz)}`,
    ].join(""),
  };
};

const createVisitMessageService = ({
  db, n8n, sendEmail, isNew = inSupabase, now = () => new Date(), log = console, onSent = async () => {},
}) => {
  const list = createBookingListService({ db });
  let slowJobsAt = 0;

  const one = async (query) => { const { data, error } = await query; if (error) throw error; return data; };
  const settingsOf = (clinicId) => one(db.from("business_settings").select(SETTINGS).eq("clinic_id", clinicId).maybeSingle());

  /** The row that says "this message is mine to send", or null when it was sent (or is being sent) already. */
  const claim = async (row, kind) => {
    const { data, error } = await db.from("booking_messages")
      .insert({ clinic_id: row.clinic_id, appointment_id: row.id, kind, starts_at: row.starts_at, status: "sending" }).select("id").single();
    if (error && error.code === "23505") return null;
    if (error) throw error;
    return data.id;
  };

  /**
   * deliver - one message by WhatsApp and, when there is one, by email.
   * Returns "sent" | "failed" | "already" | "try_later" (n8n never took it; only with retry).
   */
  const deliver = async ({ clinic, row, kind, message, email, retry = false }) => {
    const id = await claim(row, kind);
    if (!id) return "already";
    const out = { whatsapp: "off", email: "off", error_code: null };
    if (clinic.whatsapp_phone_number_id) {
      try {
        const r = await n8n.sendWhatsApp({ to: fullPhone(row.customer_phone), phone_number_id: clinic.whatsapp_phone_number_id, message }, clinic.id);
        out.whatsapp = r && ["sent", "refused"].includes(r.status) ? r.status : "unsure";
        if (r && Number.isInteger(r.code)) out.error_code = r.code;
      } catch (e) {
        if (retry && n8n.certainlyNotDone(e)) {
          await one(db.from("booking_messages").delete().eq("id", id).eq("clinic_id", clinic.id));
          return "try_later";
        }
        out.whatsapp = n8n.certainlyNotDone(e) ? "refused" : "unsure";
      }
    }
    if (email && row.customer_email) {
      try { await sendEmail({ to: row.customer_email, ...email }); out.email = "sent"; } catch (e) { out.email = "failed"; }
    }
    const status = out.whatsapp === "sent" || out.email === "sent" ? "sent" : "failed";
    await one(db.from("booking_messages").update({ ...out, status, finished_at: now().toISOString() }).eq("id", id).eq("clinic_id", clinic.id));
    if (status === "failed") log.warn(`visit message not delivered: ${kind}`, out.error_code || out.whatsapp);
    return status;
  };

  /** kind = booked | moved | cancelled. `row` = the saved booking as it is now. */
  const announce = async ({ row, kind }) => {
    if (!TITLE[kind] || (kind !== "cancelled" && Date.parse(row.starts_at) <= now().getTime())) return "nothing";
    const clinic = await one(db.from("clinics").select(CLINIC).eq("id", row.clinic_id).maybeSingle());
    const settings = await settingsOf(row.clinic_id);
    if (!clinic) return "nothing";
    const message = kind === "cancelled" ? cancelledCard({ settings, row }) : confirmationCard({ clinic, settings, row, kind, code: row.booking_code });
    return deliver({ clinic, row, kind, message, email: visitEmail({ clinic, settings, row, kind }) });
  };

  // ── the clock ──

  const visits = (clinicId, more) => {
    const q = db.from("appointments").select(VISIT).eq("clinic_id", clinicId).is("hold_for", null).eq("check_state", "ok").not("booking_code", "is", null);
    return one(more(q).order("starts_at", { ascending: true }).limit(1000));
  };

  const candidates = {
    reminder: (clinicId, t) => visits(clinicId, (q) => q.eq("status", "booked").gt("starts_at", t(0)).lt("starts_at", t(49 * HOUR))),
    review: (clinicId, t) => visits(clinicId, (q) => q.eq("status", "attended").gt("starts_at", t(-97 * HOUR)).lt("starts_at", t(0))),
    no_show: (clinicId, t) => visits(clinicId, (q) => q.in("status", ["not_attended", "cancelled"]).gt("starts_at", t(-168 * HOUR)).gt("updated_at", t(-168 * HOUR))),
  };

  /** Phone numbers (last 10 digits) that already have a later visit: nobody asks them to book again. */
  const laterVisits = async (clinicId, t) => {
    const rows = await visits(clinicId, (q) => q.in("status", ["booked", "attended"]).gt("starts_at", t(-168 * HOUR)));
    const last = new Map();
    for (const r of rows) last.set(r.customer_phone.replace(/\D/g, "").slice(-10), Date.parse(r.starts_at)); // rows come oldest first
    return (r) => { const at = last.get(r.customer_phone.replace(/\D/g, "").slice(-10)); return at !== undefined && (at > Date.parse(r.starts_at) || at > now().getTime()); };
  };

  const runJob = async (clinic, settings, job) => {
    const t = (ms) => new Date(now().getTime() + ms).toISOString();
    const rows = await candidates[job](clinic.id, t);
    if (!rows.length) return 0;
    const isBack = job === "no_show" ? await laterVisits(clinic.id, t) : () => false;
    const shaped = await list.rowsFor(clinic.id, rows);
    const { send } = planMessages({
      job, clinic, settings, now: now(), slack: 0, quiet: QUIET,
      rows: shaped.map((s, i) => ({ ...s, row_number: i, changed_at: rows[i].updated_at, came_back: isBack(rows[i]) })),
    });
    let sent = 0;
    for (const m of send.slice(0, MAX_PER_ROUND)) {
      const row = rows[m.row_number];
      const result = await deliver({
        clinic, row, kind: KIND[m.reminder_type], retry: true, message: { type: "text", text: { preview_url: false, body: m.message } },
        email: m.email_html ? { subject: m.email_subject, html: m.email_html } : null,
      });
      if (result === "try_later") { log.error("visit messages: n8n 'Replyo Send Message' did not take the message"); break; }
      if (result === "sent") sent += 1;
      await onSent({ clinicId: clinic.id, id: row.id });
    }
    return sent;
  };

  /** One round over all active businesses. One business failing never stops the others. */
  const sendDue = async () => {
    if (!isNew()) return { sent: 0 };
    const slow = now().getTime() - slowJobsAt >= SLOW_JOBS_MS;
    if (slow) slowJobsAt = now().getTime();
    let sent = 0;
    for (const clinic of await one(db.from("clinics").select(CLINIC).eq("status", "active").order("id", { ascending: true }))) {
      try {
        const settings = await settingsOf(clinic.id);
        if (!settings) continue; // not set up yet
        for (const job of slow ? ["reminder", "review", "no_show"] : ["reminder"]) sent += await runJob(clinic, settings, job);
      } catch (e) {
        log.error("visit messages: one business failed", (e && (e.code || e.name)) || "unknown");
      }
    }
    if (sent) log.log(`visit messages: ${sent} sent`);
    return { sent };
  };

  return { announce, sendDue, deliver };
};

let real = null;
const getVisitMessageService = () => {
  if (!real) {
    real = createVisitMessageService({
      db: require("../config/supabase"), n8n: require("./n8nService"), sendEmail: (m) => require("./emailService").sendEmail(m),
      onSent: ({ clinicId, id }) => require("./sheetCopyService").getSheetCopyService().copy(clinicId, id),
    });
  }
  return real;
};

module.exports = { createVisitMessageService, getVisitMessageService, cancelledCard, visitEmail, KIND, QUIET };
