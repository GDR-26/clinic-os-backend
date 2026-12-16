/**
 * ============================================================
 * FILE: src/services/clinicSettingsService.js
 * PURPOSE: Rules for reading and changing a clinic's (business's) own details on the
 *          Settings page: name, email, phone, address.
 *
 * WHY THIS FILE EXISTS:
 * The old PUT /api/clinic/settings accepted anything (no format checks) and could never
 * clear a field. This file checks every value, lets an admin clear the optional ones, and
 * never lets the request change anything else (plan, status, keys, WhatsApp id).
 *
 * HOW IT CONNECTS:
 * Used by src/controllers/clinicController.js. The clinic id always comes from the
 * login (req.clinicId), never from the request body.
 * ============================================================
 */

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const EDITABLE = ["name", "email", "phone", "address"];

// Columns the app may see. whatsapp_phone_number_id is read only to say "connected or not".
const CLINIC_COLUMNS = "id, name, email, phone, address, plan, status, whatsapp_phone_number_id, created_at, updated_at";

/**
 * toPublicClinic - what the app receives. The WhatsApp phone number id itself is internal
 * (it routes patient messages), so the app only gets a yes/no.
 */
const toPublicClinic = (row) => {
  if (!row) return row;
  const { whatsapp_phone_number_id: waId, ...rest } = row;
  return { ...rest, whatsapp_connected: Boolean(waId && String(waId).trim()) };
};

/**
 * buildClinicUpdates - checks the request body and returns { updates } or { error }.
 * Only name/email/phone/address are read; anything else in the body is ignored.
 * Name can't be empty. Email, phone and address can be cleared by sending "".
 */
const buildClinicUpdates = (body = {}) => {
  const updates = {};
  for (const key of EDITABLE) {
    if (body[key] === undefined) continue;
    if (body[key] !== null && typeof body[key] !== "string") return { error: `${key} must be text.` };
    const value = String(body[key] ?? "").trim();

    // No < or >: the OLD dashboard writes the business name into the page as HTML, so these
    // two characters could run code there. Nobody needs them in a name or address.
    if ((key === "name" || key === "address") && /[<>]/.test(value)) {
      return { error: `The ${key === "name" ? "business name" : "address"} can't contain < or >.` };
    }

    if (key === "name") {
      if (value.length < 2 || value.length > 100) return { error: "Business name must be 2 to 100 characters." };
      updates.name = value;
    } else if (key === "email") {
      if (value && (value.length > 254 || !EMAIL_RE.test(value))) return { error: "Enter a valid email address, or leave it empty." };
      updates.email = value ? value.toLowerCase() : null;
    } else if (key === "phone") {
      const digits = value.replace(/\D/g, "");
      if (value && (!/^[+\d\s()-]+$/.test(value) || digits.length < 10 || digits.length > 13)) {
        return { error: "Enter a valid phone number (10 to 13 digits), or leave it empty." };
      }
      updates.phone = value || null;
    } else if (key === "address") {
      if (value.length > 300) return { error: "Keep the address under 300 characters." };
      updates.address = value || null;
    }
  }
  if (Object.keys(updates).length === 0) return { error: "Nothing to update." };
  return { updates };
};

module.exports = { CLINIC_COLUMNS, toPublicClinic, buildClinicUpdates };
