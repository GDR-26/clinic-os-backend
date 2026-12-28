/**
 * ============================================================
 * FILE: src/services/bookingMessageService.js
 * PURPOSE: The WhatsApp message a customer gets after booking or moving a visit: what, who, when, where,
 *          the phone number (tap to call) and a "Directions" button that opens Google Maps.
 *
 * WHY THIS FILE EXISTS:
 * The old text lived in n8n with a fixed "Dental Clinic Team" for every business. The backend knows each
 * business's own name, words, time zone and WhatsApp number, so it writes the message and n8n only sends it.
 *
 * GOOD TO KNOW:
 *  - WhatsApp allows ONE button in a normal message, so the phone number is a text link. A real "Copy"
 *    button exists only in templates approved by Meta. The customer copies the whole message instead: the
 *    booking form finds the Booking ID in it.
 *  - The Booking ID is made in n8n after this text is written: BOOKING_ID marks its place.
 *  - Trouble here never stops a booking: the answer is then "" and n8n sends its own short text.
 *
 * HOW IT CONNECTS: appointmentService (book, reschedule) -> n8n field `confirmation` -> WhatsApp.
 * ============================================================
 */
const { dateLabel, timeLabel, oneLine } = require("./reminderService");

const CODE_PLACE = "BOOKING_ID";

/** One line of text. * _ ~ ` would change WhatsApp's formatting. */
const plain = (value, max) => oneLine(String(value == null ? "" : value).replace(/[*_~`]/g, " "), max);

/** The business's own Google Maps link, or a search for its address (same rule as the booking form). */
const directionsUrl = ({ name, address, mapsUrl }) => {
  if (/^https:\/\//i.test(mapsUrl || "")) return mapsUrl;
  return address ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${name}, ${address}`)}` : null;
};

const minutesText = (minutes) => {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return [h ? `${h} hr` : "", m ? `${m} min` : ""].filter(Boolean).join(" ");
};

/** The message in WhatsApp's own format, without the receiver. kind = "booked" | "moved". */
const confirmationCard = ({ clinic, settings, row, kind, code = CODE_PLACE }) => {
  const s = settings || {};
  const friendly = s.tone !== "formal";
  const e = (emoji) => (friendly ? `${emoji} ` : "");
  const tz = s.timezone || "Asia/Kolkata";
  const name = plain(clinic.name, 80);
  const address = plain(clinic.address, 200);
  const phone = plain(clinic.phone || s.handover_phone, 20);
  const at = new Date(row.starts_at);
  const lines = [`${e("✅")}*${kind === "moved" ? "Your new time is set" : "You're booked"}*`, ""];
  if (row.service_name) lines.push(`${e(s.business_type === "dental_clinic" ? "🦷" : "📋")}For: *${plain(row.service_name, 120)}*${row.duration_minutes ? ` (${minutesText(row.duration_minutes)})` : ""}`);
  if (row.staff_name) lines.push(`${e("👤")}With: ${plain(row.staff_name, 80)}`);
  lines.push(`${e("📅")}When: *${dateLabel(tz, at)}, ${timeLabel(tz, at)}*`);
  lines.push(`${e("📍")}Where: ${[name, address].filter(Boolean).join(", ")}`);
  if (phone) lines.push(`${e("📞")}Call: ${phone}`);
  lines.push("", `${e("🆔")}Booking ID: ${code}`, "You need it to change or cancel. To copy it, press and hold this message.");
  const text = lines.join("\n");
  const url = directionsUrl({ name, address, mapsUrl: s.maps_url });
  if (!url) return { recipient_type: "individual", type: "text", text: { body: text } };
  return {
    recipient_type: "individual", type: "interactive",
    interactive: { type: "cta_url", body: { text }, action: { name: "cta_url", parameters: { display_text: "Directions", url } } },
  };
};

/** What appointmentService gives n8n: one text field with the business's WhatsApp number id and the message. "" = not connected. */
const createBookingMessageService = ({ db }) => ({
  messageFor: async ({ clinicId, row, kind, code }) => {
    const [clinic, settings] = await Promise.all([
      db.from("clinics").select("id, name, phone, address, whatsapp_phone_number_id").eq("id", clinicId).maybeSingle(),
      db.from("business_settings").select("clinic_id, timezone, business_type, tone, maps_url, handover_phone").eq("clinic_id", clinicId).maybeSingle(),
    ]);
    if (clinic.error || settings.error) throw clinic.error || settings.error;
    if (!clinic.data || !clinic.data.whatsapp_phone_number_id) return "";
    return JSON.stringify({ phone_number_id: clinic.data.whatsapp_phone_number_id, card: confirmationCard({ clinic: clinic.data, settings: settings.data, row, kind, code }) });
  },
});

module.exports = { CODE_PLACE, directionsUrl, confirmationCard, createBookingMessageService };
