/**
 * ============================================================
 * FILE: src/services/reminderService.js
 * PURPOSE: Decides which customers get an automatic message right now, and writes the message.
 *   job "reminder" - first and second reminder before a visit (Sheet flags reminder_24hr_sent /
 *                    reminder_1hr_sent; the names are old, the timing now comes from Settings)
 *   job "review"   - "please leave a Google review" after a visit marked Attended
 *   job "no_show"  - "would you like to book again?" after a missed (or cancelled) visit
 *
 * WHY THIS FILE EXISTS:
 * The 3 scheduled n8n jobs used fixed Smile Dental rules (24h + 1h, "Dental Clinic Team", a dummy
 * review link). Each business now chooses its own timing in Settings > Reminders, and one tested
 * rule here replaces the 3 n8n Code nodes. n8n only reads the Sheet, asks this rule, sends, and
 * marks the row as sent.
 *
 * HOW IT CONNECTS:
 * Used by src/controllers/reminderController.js (POST /api/internal/reminders/plan, n8n only).
 * Settings come from business_settings (columns added by the Settings Batch D SQL). Nothing here
 * talks to the database or sends anything: it only decides and formats, so it is easy to test.
 * Rows are the customer's own booking rows from the Sheet: they are only read, never logged.
 * ============================================================
 */

const { bookingAddress } = require("../utils/bookingAddress");

const JOBS = ["reminder", "review", "no_show"];

// Allowed choices (same lists as the SQL checks and the app's dropdowns).
const FIRST_CHOICES = [0, 60, 120, 180, 360, 720, 1440, 2880];
const SECOND_CHOICES = [0, 30, 60, 120, 180];
const REVIEW_DELAY_CHOICES = [1, 2, 3, 6, 12, 24];

const REMINDER_COLUMNS = [
  "reminder_first_minutes", "reminder_second_minutes", "review_request_on", "review_delay_hours",
  "no_show_followup_on", "no_show_include_cancelled",
];

// = the database defaults = what the n8n jobs did before Batch D.
const REMINDER_DEFAULTS = Object.freeze({
  reminder_first_minutes: 1440,
  reminder_second_minutes: 60,
  review_request_on: true,
  review_delay_hours: 1,
  no_show_followup_on: true,
  no_show_include_cancelled: true,
});

const MAX_ROWS = 3000;
const REVIEW_LATEST_HOURS = 72; // never ask for a review more than 3 days after the planned send time
const NO_SHOW_LATEST_DAYS = 7; // never follow up a visit older than 7 days (old rows when switched on)

// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/g;
const DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
const EMAIL_RE = /^[^\s@<>"']{1,64}@[^\s@<>"']{1,190}\.[A-Za-z]{2,}$/;

const escapeHtml = (value) =>
  String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

/** One line of plain text from a Sheet cell: no line breaks or control characters, at most `max` long. */
const oneLine = (v, max) => String(v == null ? "" : v).replace(CONTROL_RE, " ").replace(/\s+/g, " ").trim().slice(0, max);

const flagOf = (v) => oneLine(v, 20).toLowerCase();

/** Reads the 6 settings with safe fallbacks, so a strange value can never send more than allowed. */
const reminderRules = (settings = {}) => {
  const s = { ...REMINDER_DEFAULTS, ...settings };
  const pick = (v, list, dflt) => (list.includes(v) ? v : dflt);
  let first = pick(s.reminder_first_minutes, FIRST_CHOICES, REMINDER_DEFAULTS.reminder_first_minutes);
  const second = pick(s.reminder_second_minutes, SECOND_CHOICES, REMINDER_DEFAULTS.reminder_second_minutes);
  if (first && second && first <= second) first = 0; // the order rule broken: keep only the nearer one
  return {
    first,
    second,
    reviewOn: s.review_request_on === true,
    reviewDelay: pick(s.review_delay_hours, REVIEW_DELAY_CHOICES, REMINDER_DEFAULTS.review_delay_hours),
    noShowOn: s.no_show_followup_on === true,
    noShowCancelled: s.no_show_include_cancelled === true,
  };
};

/**
 * checkReminderUpdates - the Settings > Reminders fields from a PUT body.
 * Returns { updates } (only the fields sent), { error } or {} when none were sent.
 * The two reminder times must be sent together, so their order can always be checked.
 */
const checkReminderUpdates = (body = {}) => {
  const has = (k) => body[k] !== undefined;
  const u = {};
  if (has("reminder_first_minutes") || has("reminder_second_minutes")) {
    if (!has("reminder_first_minutes") || !has("reminder_second_minutes")) return { error: "Send both reminder times together." };
    const first = body.reminder_first_minutes;
    const second = body.reminder_second_minutes;
    if (!FIRST_CHOICES.includes(first)) return { error: "Choose the first reminder time from the list." };
    if (!SECOND_CHOICES.includes(second)) return { error: "Choose the second reminder time from the list." };
    if (first && second && first <= second) return { error: "The first reminder must come before the second one." };
    u.reminder_first_minutes = first;
    u.reminder_second_minutes = second;
  }
  for (const key of ["review_request_on", "no_show_followup_on", "no_show_include_cancelled"]) {
    if (!has(key)) continue;
    if (typeof body[key] !== "boolean") return { error: "Reminder switches must be on or off." };
    u[key] = body[key];
  }
  if (has("review_delay_hours")) {
    if (!REVIEW_DELAY_CHOICES.includes(body.review_delay_hours)) return { error: "Choose when the review message goes out from the list." };
    u.review_delay_hours = body.review_delay_hours;
  }
  return Object.keys(u).length ? { updates: u } : {};
};

// ── dates in the business's time zone ──

const ymdIn = (tz, d) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
const dateLabel = (tz, d) =>
  new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "short", day: "numeric", month: "short" }).format(d).replace(",", "");
const timeLabel = (tz, d) =>
  new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric", minute: "2-digit", hour12: true }).format(d);

/** "today at 4:00 PM", "tomorrow at 4:00 PM" or "on Mon 21 Dec at 4:00 PM". */
const whenText = (tz, appt, now) => {
  const a = ymdIn(tz, appt);
  const today = ymdIn(tz, now);
  // "tomorrow" = the calendar day after today in the business's own time zone.
  const next = new Date(`${today}T12:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  const nextYmd = next.toISOString().slice(0, 10);
  const day = a === today ? "today" : a === nextYmd ? "tomorrow" : `on ${dateLabel(tz, appt)}`;
  return `${day} at ${timeLabel(tz, appt)}`;
};

const actionLink = (bookingUrl, action) => {
  try {
    const u = bookingAddress(bookingUrl, action);
    return u.protocol === "https:" ? u.toString() : null;
  } catch {
    return null;
  }
};

/** A Sheet row cleaned to the fields the messages and the "mark sent" step need. Null = unusable. */
const cleanRow = (raw) => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const phone = oneLine(raw.phone, 20).replace(/[^\d+]/g, "");
  const digits = phone.replace(/\D/g, "");
  const email = oneLine(raw.email, 254);
  const row = {
    bookingId: oneLine(raw.bookingId, 40),
    row_number: Number.isInteger(raw.row_number) ? raw.row_number : null,
    name: oneLine(raw.name, 60),
    phone: digits,
    email: EMAIL_RE.test(email) ? email : "",
    date: oneLine(raw.date, 30),
    time: oneLine(raw.time, 20),
    service: oneLine(raw.service, 80),
    status: oneLine(raw.status, 30).toLowerCase(),
    booking_datetime: oneLine(raw.booking_datetime, 40),
  };
  row.flags = {
    first: flagOf(raw.reminder_24hr_sent),
    second: flagOf(raw.reminder_1hr_sent),
    review: flagOf(raw.review_sent),
    noShow: flagOf(raw.no_show_sent),
  };
  row.ok = Boolean(row.bookingId) && digits.length >= 8 && digits.length <= 15;
  const at = DATETIME_RE.test(row.booking_datetime) ? new Date(row.booking_datetime) : null;
  row.at = at && !Number.isNaN(at.getTime()) ? at : null;
  return row;
};

// ── the messages ──

const textsFor = ({ clinic, settings }) => {
  const s = settings || {};
  const friendly = s.tone !== "formal";
  return {
    biz: oneLine(clinic && clinic.name, 80) || "our team",
    phone: oneLine(clinic && clinic.phone, 20),
    tz: s.timezone || "Asia/Kolkata",
    friendly,
    e: (emoji) => (friendly ? `${emoji} ` : ""),
    serviceEmoji: s.business_type === "dental_clinic" ? "🦷" : "📋",
    bookingUrl: s.booking_url || null,
    reviewUrl: s.review_url || null,
  };
};

const reminderMessage = (t, row) => {
  const when = whenText(t.tz, row.at, t.now);
  const link = t.bookingUrl ? actionLink(t.bookingUrl, "reschedule") : null;
  const change = link ? `Need to change it? ${link}` : t.phone ? `Need to change it? Call us on ${t.phone}.` : null;
  const lines = [
    `${t.e("⏰")}Reminder: your appointment at ${t.biz} is ${when}.`,
    "",
  ];
  if (row.service) lines.push(`${t.e(t.serviceEmoji)}Service: ${row.service}`);
  lines.push(`${t.e("📅")}Date: ${dateLabel(t.tz, row.at)}`, `${t.e("⏰")}Time: ${timeLabel(t.tz, row.at)}`, `${t.e("🆔")}Booking ID: ${row.bookingId}`);
  if (change) lines.push("", change);
  lines.push("", t.friendly ? "See you soon! 😊" : "Kind regards,", t.biz);
  const subject = `Appointment reminder: ${when} - ${t.biz}`;
  const html = [
    `Dear ${escapeHtml(row.name || "customer")},<br><br>`,
    `Your appointment at ${escapeHtml(t.biz)} is ${escapeHtml(when)}.<br><br>`,
    `Booking ID: ${escapeHtml(row.bookingId)}<br>`,
    row.service ? `Service: ${escapeHtml(row.service)}<br>` : "",
    `Date: ${escapeHtml(dateLabel(t.tz, row.at))}<br>`,
    `Time: ${escapeHtml(timeLabel(t.tz, row.at))}<br><br>`,
    link ? `Need to change it? <a href="${escapeHtml(link)}">Reschedule here</a><br><br>` : "",
    `See you soon!<br>${escapeHtml(t.biz)}`,
  ].join("");
  return { message: lines.join("\n"), email_subject: subject, email_html: html };
};

const reviewMessage = (t, row) => ({
  message: [
    `Hi ${row.name || "there"}!${t.friendly ? " 😊" : ""}`,
    "",
    `Thank you for visiting ${t.biz}${row.service ? ` for your *${row.service}* appointment` : ""}.`,
    "We hope everything went well! Your feedback helps us improve and helps others find us.",
    "",
    `${t.e("⭐")}*Leave us a Google review (takes 30 seconds):*`,
    t.reviewUrl,
    "",
    t.friendly ? "Thank you! 🙏" : "Thank you.",
    `*${t.biz}*`,
  ].join("\n"),
});

const noShowMessage = (t, row) => {
  const link = t.bookingUrl ? actionLink(t.bookingUrl, "book") : null;
  const what = row.status === "cancelled" ? "was cancelled" : "was missed";
  return {
    message: [
      `Hi ${row.name || "there"}!${t.friendly ? " 😊" : ""}`,
      "",
      `We noticed your ${row.service ? `*${row.service}* ` : ""}appointment on ${dateLabel(t.tz, row.at)} at ${timeLabel(t.tz, row.at)} ${what}.`,
      "",
      `We understand things come up! Would you like to book again?`,
      link ? link : `Just reply *"Book appointment"* and we'll help you.`,
      "",
      t.friendly ? "See you soon!" : "Kind regards,",
      `*${t.biz}*`,
    ].join("\n"),
  };
};

/**
 * planMessages - which rows get which message now.
 * Returns { send: [...], skipped: { reason: count } }. Every row gets at most ONE message per run.
 * Timing windows match a 30-minute (reminders) or 1-hour (review, no-show) n8n schedule; a row that
 * was already sent ('yes') or tried ('failed') is never sent again.
 * Replyo's own clock (visitMessageService) looks every 5 minutes, so it passes slack 0 (send on time, not up to
 * 30 minutes early) and quiet = minutes to stay silent after a booking was made, moved or cancelled
 * ({ first, second, no_show }; the row's changed_at). A row with came_back gets no "book again?" message.
 */
const planMessages = ({ job, rows, clinic, settings, now = new Date(), slack = 30, quiet = {} }) => {
  const r = reminderRules(settings);
  const t = { ...textsFor({ clinic, settings }), now };
  const send = [];
  const skipped = {};
  const skip = (why) => { skipped[why] = (skipped[why] || 0) + 1; };

  if (job === "review" && !r.reviewOn) return { send, skipped: { switched_off: rows.length } };
  if (job === "review" && !actionLink(t.reviewUrl || "", "x")) return { send, skipped: { no_review_link: rows.length } };
  if (job === "no_show" && !r.noShowOn) return { send, skipped: { switched_off: rows.length } };
  if (job === "reminder" && !r.first && !r.second) return { send, skipped: { switched_off: rows.length } };

  const tooFresh = (raw, minutes) => Boolean(minutes && raw.changed_at) && now.getTime() - Date.parse(raw.changed_at) < minutes * 60000;
  const seen = new Set();
  for (const raw of rows) {
    const row = cleanRow(raw);
    if (!row || !row.ok) { skip("missing_phone_or_id"); continue; }
    if (!row.at) { skip("bad_time"); continue; }
    if (seen.has(row.bookingId)) { skip("duplicate_booking_id"); continue; }

    let out = null;
    if (job === "reminder") {
      if (["cancelled", "not_attended", "attended"].includes(row.status)) { skip("status"); continue; }
      const left = (row.at.getTime() - now.getTime()) / 60000;
      if (left <= 0) { skip("past"); continue; }
      const sent = (f) => f === "yes" || f === "failed";
      const secondDue = r.second && left <= r.second + slack && left > Math.max(10, r.second - 45);
      const firstFloor = r.second ? r.second + slack : 10;
      const firstDue = r.first && left <= r.first + slack && left > Math.max(r.first - 60, firstFloor);
      if ((secondDue && tooFresh(raw, quiet.second)) || (firstDue && tooFresh(raw, quiet.first))) { skip("just_changed"); continue; }
      if (secondDue && !sent(row.flags.second)) out = { reminder_type: "1hr", ...reminderMessage(t, row) };
      else if (firstDue && !sent(row.flags.first)) out = { reminder_type: "24hr", ...reminderMessage(t, row) };
      else { skip(secondDue || firstDue ? "already_sent" : "not_due"); continue; }
    } else if (job === "review") {
      if (row.status !== "attended") { skip("status"); continue; }
      if (row.flags.review !== "") { skip("already_sent"); continue; }
      const hours = (now.getTime() - row.at.getTime()) / 3600000;
      if (hours < r.reviewDelay) { skip("not_due"); continue; }
      if (hours > r.reviewDelay + REVIEW_LATEST_HOURS) { skip("too_old"); continue; }
      out = { reminder_type: "review", ...reviewMessage(t, row) };
    } else {
      const wanted = row.status === "not_attended" || (row.status === "cancelled" && r.noShowCancelled);
      if (!wanted) { skip("status"); continue; }
      if (row.flags.noShow !== "") { skip("already_sent"); continue; }
      if ((now.getTime() - row.at.getTime()) / 86400000 > NO_SHOW_LATEST_DAYS) { skip("too_old"); continue; }
      if (raw.came_back) { skip("already_back"); continue; }
      if (tooFresh(raw, quiet.no_show)) { skip("just_changed"); continue; }
      out = { reminder_type: "no_show", ...noShowMessage(t, row) };
    }

    seen.add(row.bookingId);
    const { flags, ok, at, ...fields } = row;
    send.push({ ...fields, ...out });
  }
  return { send, skipped };
};

module.exports = {
  JOBS,
  MAX_ROWS,
  FIRST_CHOICES,
  SECOND_CHOICES,
  REVIEW_DELAY_CHOICES,
  REMINDER_COLUMNS,
  REMINDER_DEFAULTS,
  reminderRules,
  checkReminderUpdates,
  whenText,
  dateLabel,
  timeLabel,
  oneLine,
  cleanRow,
  actionLink,
  escapeHtml,
  planMessages,
};
