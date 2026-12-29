/**
 * ============================================================
 * FILE: src/config/bookingStore.js
 * PURPOSE: One Railway setting, BOOKING_STORE, decides where bookings are kept:
 *   sheet     (or empty) the old way: n8n writes the Google Sheet, makes the Booking ID and sends messages
 *   both      the new way: Supabase leads, Replyo makes the Booking ID and sends the messages itself,
 *             and the old Google Sheet still gets a spare copy of every change
 *   supabase  the new way, without the spare copy
 *
 * WHY THIS FILE EXISTS:
 * One switch moves everything together (booking, the lists, attendance, reminders), so nothing is ever
 * done twice, and taking the setting off again is the way back.
 * ============================================================
 */
const bookingStore = (env = process.env) => {
  const v = String(env.BOOKING_STORE || "").trim().toLowerCase();
  return v === "both" || v === "supabase" ? v : "sheet";
};

/** True when Supabase leads. */
const inSupabase = (env = process.env) => bookingStore(env) !== "sheet";

module.exports = { bookingStore, inSupabase };
