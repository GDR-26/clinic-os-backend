/**
 * ============================================================
 * FILE: src/services/n8nService.js
 * PURPOSE: Proxies requests to n8n webhooks securely
 *
 * WHY THIS FILE EXISTS:
 * Without a proxy:
 * - n8n URLs are exposed in frontend code
 * - API keys are visible in browser DevTools
 * - Anyone can call n8n directly
 *
 * With proxy:
 * - Frontend calls our backend (authenticated)
 * - Backend calls n8n with API key (hidden from users)
 * - n8n URLs never exposed to public
 * - We can validate/transform data before sending
 * ============================================================
 */

const N8N_BASE = process.env.N8N_BASE_URL;
const N8N_API_KEY = process.env.N8N_MASTER_API_KEY;

if (!N8N_BASE || !N8N_API_KEY) {
  console.warn("Warning: N8N_BASE_URL or N8N_MASTER_API_KEY not set");
}

// Same uuid-shape rule as the clinic middleware (Postgres uuid, not strict RFC)
const { normalizeClinicId } = require("../middleware/publicClinic");
const { inSupabase } = require("../config/bookingStore");

/**
 * N8nClinicContextError - thrown when a call to n8n has no valid clinic.
 * The call is stopped BEFORE anything is sent to n8n.
 */
class N8nClinicContextError extends Error {
  constructor() {
    super("n8n call blocked: missing or invalid clinic context");
    this.name = "N8nClinicContextError";
  }
}

// Keys a caller might use for a clinic. They are removed from caller data so
// only the trusted clinic_id (added below) ever reaches n8n.
const CLINIC_KEYS = ["clinic_id", "clinicId"];

/**
 * callN8n - Makes authenticated request to n8n webhook
 *
 * @param {string} path - Webhook path (e.g. 'form-book')
 * @param {string} method - HTTP method
 * @param {Object} body - Request body (for POST)
 * @param {Object} queryParams - URL query params (for GET)
 * @param {string} clinicId - REQUIRED. The trusted clinic ID, decided by the
 *                            backend (publicClinic / staffClinic middleware),
 *                            never by the browser. Sent to n8n as clinic_id:
 *                            in the query string for GET, in the body otherwise.
 *                            It always overrides any clinic_id/clinicId in the
 *                            caller's data. All other fields are kept as-is.
 * @throws {N8nClinicContextError} if clinicId is missing or invalid
 *                                 (nothing is sent to n8n)
 */
// Booking, reschedule and cancel stop waiting after this long. The outcome is then UNKNOWN (n8n may
// still finish): callers keep the time held and the booking checker settles it later.
const BOOKING_TIMEOUT_MS = 30000;
const STAFF_MESSAGE_TIMEOUT_MS = 20000;

/** Thrown when n8n did not answer in time. The work may or may not have been done. */
class N8nTimeoutError extends Error {
  constructor(path) {
    super(`n8n did not answer in time (${path})`);
    this.name = "N8nTimeoutError";
  }
}

/**
 * True when an error proves that n8n never started the work: workflow switched off or not there (404),
 * wrong key (401, 403), or nobody reachable at the address. Anything else, a timeout too, is "unknown".
 */
const NOT_REACHED = ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"];
const certainlyNotDone = (error) => Boolean(error) && ([401, 403, 404].includes(error.status) || NOT_REACHED.includes(error.cause && error.cause.code)
  || error.name === "N8nClinicContextError");

const callN8n = async (path, method = "POST", body = null, queryParams = {}, clinicId, { timeoutMs } = {}) => {
  // Fail closed BEFORE contacting n8n
  const trustedClinicId = normalizeClinicId(clinicId);
  if (!trustedClinicId) {
    throw new N8nClinicContextError();
  }

  const isGet = String(method).toUpperCase() === "GET";

  // Build URL with query params (caller's clinic keys are dropped)
  const url = new URL(`${N8N_BASE}/${path}`);
  Object.entries(queryParams || {}).forEach(([key, value]) => {
    if (CLINIC_KEYS.includes(key)) return;
    if (value !== undefined && value !== null) {
      url.searchParams.set(key, value);
    }
  });
  if (isGet) {
    url.searchParams.set("clinic_id", trustedClinicId);
  }

  const options = {
    method,
    headers: {
      "Content-Type": "application/json",
      "X-API-Key": N8N_API_KEY, // Hidden from frontend users
    },
  };

  if (!isGet) {
    const cleanBody = {};
    Object.entries(body || {}).forEach(([key, value]) => {
      if (!CLINIC_KEYS.includes(key)) cleanBody[key] = value;
    });
    cleanBody.clinic_id = trustedClinicId; // set last: always wins
    options.body = JSON.stringify(cleanBody);
  }

  let timer = null;
  if (Number.isInteger(timeoutMs) && timeoutMs > 0) {
    const controller = new AbortController();
    options.signal = controller.signal;
    timer = setTimeout(() => controller.abort(), timeoutMs);
  }
  let response;
  try {
    response = await fetch(url.toString(), options);
  } catch (error) {
    if (error && error.name === "AbortError") throw new N8nTimeoutError(path);
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }

  if (!response.ok) {
    const errorText = await response.text();
    throw Object.assign(new Error(`n8n error (${response.status}): ${errorText}`), { status: response.status });
  }

  return await response.json();
};

/**
 * getAvailableSlots - Gets available appointment slots for a date
 * grid (Settings Batch C, optional): { hours: "09:00-13:00,14:00-19:00", step: 30, tz_offset: "+05:30" }
 * = the business's opening hours for that date, so n8n's Generate Slots builds the same grid.
 * duration (Multi-staff Part 2d) = the service length in minutes, so n8n checks the whole visit.
 * main_calendar + calendars (doctor calendars) = the Google calendars to read: the business's main one
 * and, comma separated, the own calendars of the people who could take this booking.
 */
const getAvailableSlots = async (date, clinicId, grid = {}) => {
  const { hours, step, tz_offset, duration, main_calendar, calendars } = grid || {};
  return callN8n("get-slots", "GET", null, { date, hours, step, tz_offset, duration, main_calendar, calendars }, clinicId);
};

/**
 * bookAppointment - Creates a new appointment
 */
const bookAppointment = async (bookingData, clinicId) => {
  return callN8n("form-book", "POST", bookingData, {}, clinicId, { timeoutMs: BOOKING_TIMEOUT_MS });
};

/**
 * findAppointment - Finds appointment by ID or phone
 */
const findAppointment = async (bookingId, phone, clinicId) => {
  return callN8n("form-find", "POST", { bookingId, phone }, {}, clinicId);
};

/**
 * rescheduleAppointment - Reschedules an appointment
 */
const rescheduleAppointment = async (rescheduleData, clinicId) => {
  return callN8n("form-reschedule", "POST", rescheduleData, {}, clinicId, { timeoutMs: BOOKING_TIMEOUT_MS });
};

/**
 * cancelAppointment - Cancels an appointment
 * Calls Cancel Appointment Engine WF in n8n
 */
const cancelAppointment = async (cancelData, clinicId) => {
  return callN8n("form-cancel", "POST", cancelData, {}, clinicId, { timeoutMs: BOOKING_TIMEOUT_MS });
};

/**
 * changeAppointmentLength - moves the END of an event in Google Calendar (n8n "Change Appointment Length").
 * Sends no message to the customer. Answers { status: "changed" } only when Google confirmed.
 */
const changeAppointmentLength = async (data, clinicId) => {
  return callN8n("form-length", "POST", data, {}, clinicId, { timeoutMs: BOOKING_TIMEOUT_MS });
};

/**
 * sendStaffMessage - one WhatsApp text written by staff (n8n "Send Staff Message" holds the WhatsApp key).
 * Answers { status: "sent", wa_message_id } | { status: "refused", code } | { status: "unknown" }.
 */
const sendStaffMessage = async (data, clinicId) => {
  if (inSupabase()) return sendWhatsApp({ to: data.to, phone_number_id: data.phone_number_id, message: { type: "text", text: { preview_url: false, body: data.text } } }, clinicId);
  return callN8n("staff-message", "POST", data, {}, clinicId, { timeoutMs: STAFF_MESSAGE_TIMEOUT_MS });
};

// ─────────────────────────────────────────
// The new way (BOOKING_STORE, see src/config/bookingStore.js): three small workflows without a business inside
// ─────────────────────────────────────────
/** "Replyo Calendar": one Google Calendar event made, moved or removed. Asked by bookingEngine.js only. */
const calendarEvent = async (data, clinicId) => callN8n("calendar-event", "POST", data, {}, clinicId, { timeoutMs: BOOKING_TIMEOUT_MS });

/**
 * "Replyo Send Message": one WhatsApp message { to, phone_number_id, message } where message is Meta's own
 * format (text, interactive...). Same answers as sendStaffMessage.
 */
const sendWhatsApp = async (data, clinicId) => callN8n("send-message", "POST", data, {}, clinicId, { timeoutMs: STAFF_MESSAGE_TIMEOUT_MS });

/** "Sheet Spare Copy": writes one booking into the old Google Sheet (only during the change-over). */
const copyToSheet = async (row, clinicId) => callN8n("sheet-copy", "POST", { row }, {}, clinicId, { timeoutMs: STAFF_MESSAGE_TIMEOUT_MS });

module.exports = {
  callN8n,
  certainlyNotDone,
  calendarEvent,
  sendWhatsApp,
  copyToSheet,
  sendStaffMessage,
  getAvailableSlots,
  bookAppointment,
  findAppointment,
  rescheduleAppointment,
  cancelAppointment,
  changeAppointmentLength,
  N8nClinicContextError,
  N8nTimeoutError,
  BOOKING_TIMEOUT_MS,
};
