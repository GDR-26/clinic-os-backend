/**
 * ============================================================
 * FILE: src/services/bookingLinkService.js
 * PURPOSE: The personal booking link a customer gets on WhatsApp. It carries a random code; the form
 *          sends the code back and gets the customer's name filled in, and their number partly hidden.
 *
 * WHY THIS FILE EXISTS:
 * Customers shouldn't type what WhatsApp already told us, but a name or number in a web address ends up
 * in browser history and screenshots. A random code says nothing by itself and stops working after a day.
 * The full number is never sent to the browser: a forwarded link shows only 98•••••210.
 *
 * HOW IT CONNECTS:
 *  - businessSettingsController.getBusinessContext asks for a code when n8n sends the conversation id.
 *  - publicBookingController turns a code back into the name and number.
 * Table: booking_links. Every read and write is limited to one business.
 * ============================================================
 */
const crypto = require("node:crypto");
const { isUuid, addDays } = require("./businessSettingsService");

const HOUR = 3600000;
const VALID_MS = 24 * HOUR;  // after the last WhatsApp answer that contained the link
const REUSE_MS = 12 * HOUR;  // one code serves a whole chat instead of one per message
const CODE_RE = /^[A-Za-z0-9_-]{16,40}$/;

const isCode = (v) => typeof v === "string" && CODE_RE.test(v);

/** 919876543210 -> 98•••••210 */
const hidePhone = (phone) => {
  const d = String(phone || "").replace(/\D/g, "");
  const local = d.length === 12 && d.startsWith("91") ? d.slice(2) : d;
  return local.length < 7 ? "" : `${local.slice(0, 2)}${"•".repeat(local.length - 5)}${local.slice(-3)}`;
};

const createBookingLinkService = ({ db, now = () => new Date(), makeCode = () => crypto.randomBytes(12).toString("base64url") } = {}) => {
  /** The code for this WhatsApp chat (business + conversation must match), or null. */
  const codeFor = async (clinicId, conversationId) => {
    if (!isUuid(conversationId)) return null;
    const { data: chat, error } = await db.from("chat_conversations").select("customer_phone, customer_name")
      .eq("id", conversationId.toLowerCase()).eq("clinic_id", clinicId).maybeSingle();
    if (error) throw error;
    if (!chat) return null;
    const t = now().getTime();
    const expires_at = new Date(t + VALID_MS).toISOString();
    const { data: last, error: e2 } = await db.from("booking_links").select("code")
      .eq("clinic_id", clinicId).eq("customer_phone", chat.customer_phone).gt("created_at", new Date(t - REUSE_MS).toISOString())
      .order("created_at", { ascending: false }).limit(1);
    if (e2) throw e2;
    if (last && last.length) {
      const { error: e3 } = await db.from("booking_links").update({ expires_at, customer_name: chat.customer_name || null })
        .eq("code", last[0].code).eq("clinic_id", clinicId);
      if (e3) throw e3;
      return last[0].code;
    }
    const code = makeCode();
    const { error: e4 } = await db.from("booking_links").insert({
      code, clinic_id: clinicId, customer_phone: chat.customer_phone, customer_name: chat.customer_name || null,
      created_at: new Date(t).toISOString(), expires_at,
    });
    if (e4) throw e4;
    return code;
  };

  /** The customer behind a code of THIS business, or null (unknown, expired, another business's). Backend only. */
  const customerOf = async (clinicId, code) => {
    if (!isCode(code)) return null;
    const { data, error } = await db.from("booking_links").select("customer_phone, customer_name, expires_at")
      .eq("code", code).eq("clinic_id", clinicId).maybeSingle();
    if (error) throw error;
    if (!data || Date.parse(data.expires_at) <= now().getTime()) return null;
    return { phone: data.customer_phone, name: data.customer_name || "" };
  };

  const deleteExpired = async () => {
    const { error } = await db.from("booking_links").delete().lt("expires_at", `${addDays(now().toISOString().slice(0, 10), -1)}T00:00:00Z`);
    if (error) throw error;
  };

  return { codeFor, customerOf, deleteExpired };
};

let real = null;
const getBookingLinkService = () => {
  if (!real) real = createBookingLinkService({ db: require("../config/supabase") });
  return real;
};

module.exports = { createBookingLinkService, getBookingLinkService, hidePhone, isCode, VALID_MS, REUSE_MS };
