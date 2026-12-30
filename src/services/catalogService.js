/**
 * ============================================================
 * FILE: src/services/catalogService.js
 * PURPOSE: Rules for a business's services and prices (Settings "Batch B"), and the price
 *          finder that the WhatsApp AI's service_prices tool uses.
 *
 * WHY THIS FILE EXISTS:
 * Prices used to live in one Google Sheet (Sheet3) that every business would have shared.
 * Now each business keeps its own list in the table business_catalog_items, and the AI
 * quotes only an exact price from that list. Prices never go through knowledge search.
 *
 * HOW IT CONNECTS:
 * Used by src/controllers/catalogController.js (app screens + the internal n8n endpoint).
 * The price finder returns the SAME result texts the old n8n "Match Price" code returned
 * (PRICE_RESULT / PRICE_NOT_FOUND / PRICE_MISSING / PRICE_UNCLEAR), so prompt v5 still fits.
 * Offers (a lower price for some days) follow offerService.js; `today` is the date in the business's time zone.
 * Table rules (live, checked 2026-12-17): price_type fixed | starting_at | range | quote,
 * prices >= 0, price_min <= price_max, duration > 0, item_type service | product | ...
 * ============================================================
 */

const { cleanLine } = require("./businessSettingsService");
const { savedOffer, offerStatus, runningOffer, offerText } = require("./offerService");

const PRICE_TYPES = {
  fixed: "Fixed price",
  starting_at: "Starting from",
  range: "Price range",
  quote: "Price after consultation",
};
const ITEM_COLUMNS = "id, name, category, description, price, price_type, price_min, price_max, currency, duration_minutes, is_active, metadata, created_at, updated_at";
const MAX_ITEMS = 200;      // per business; plenty for a clinic or salon
const MAX_ALIASES = 10;
const MAX_PRICE = 10000000; // 1 crore: anything bigger is a typing mistake

/** A price: a number from 0 up to MAX_PRICE, at most 2 decimals. Strings like "3,500" are refused on purpose. */
const priceIn = (raw, label) => {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return { error: `${label} must be a number.` };
  if (raw < 0 || raw > MAX_PRICE) return { error: `${label} must be between 0 and ${MAX_PRICE.toLocaleString("en-IN")}.` };
  if (Math.round(raw * 100) !== raw * 100) return { error: `${label} can have at most 2 decimals.` };
  return { value: raw };
};

/** Other names the customer might use ("RCT" for root canal). Lowercase, no duplicates. */
const cleanAliases = (raw) => {
  if (raw === null || raw === undefined) return { value: [] };
  if (!Array.isArray(raw)) return { error: "Other names must be a list." };
  if (raw.length > MAX_ALIASES) return { error: `Up to ${MAX_ALIASES} other names.` };
  const out = [];
  for (const a of raw) {
    const c = cleanLine(a, "Each other name", 40);
    if (c.error) return { error: c.error };
    if (c.value && !out.includes(c.value.toLowerCase())) out.push(c.value.toLowerCase());
  }
  return { value: out };
};

/**
 * checkItem - checks a service sent by the app and returns { row } or { error }.
 * `existing` is the saved row when editing (so a partial edit still ends up complete).
 * Only these fields are read; clinic_id, id, currency, item_type and anything else in the body are ignored.
 */
const checkItem = (body, existing = null) => {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "Send the service as an object." };
  const has = (k) => Object.prototype.hasOwnProperty.call(body, k);
  const base = existing || { name: null, category: null, description: null, price: null, price_type: "fixed", price_min: null, price_max: null, duration_minutes: null, is_active: true, metadata: {} };
  const row = {};

  if (has("name") || !existing) {
    const c = cleanLine(has("name") ? body.name : null, "Service name", 80, { required: true });
    if (c.error) return { error: c.error };
    if (c.value.length < 2) return { error: "Service name must be at least 2 characters." };
    row.name = c.value;
  }
  for (const [k, label, max] of [["category", "Category", 40], ["description", "Description", 300]]) {
    if (!has(k)) continue;
    const c = cleanLine(body[k], label, max);
    if (c.error) return { error: c.error };
    row[k] = c.value;
  }
  if (has("price_type")) {
    if (!Object.prototype.hasOwnProperty.call(PRICE_TYPES, body.price_type)) return { error: "Choose a price type." };
    row.price_type = body.price_type;
  }
  for (const [k, label] of [["price", "Price"], ["price_min", "Lowest price"], ["price_max", "Highest price"]]) {
    if (!has(k)) continue;
    if (body[k] === null) { row[k] = null; continue; }
    const p = priceIn(body[k], label);
    if (p.error) return { error: p.error };
    row[k] = p.value;
  }
  if (has("duration_minutes")) {
    if (body.duration_minutes === null) row.duration_minutes = null;
    else if (!Number.isInteger(body.duration_minutes) || body.duration_minutes < 5 || body.duration_minutes > 600) {
      return { error: "Duration must be a whole number of minutes between 5 and 600." };
    } else row.duration_minutes = body.duration_minutes;
  }
  if (has("is_active")) {
    if (typeof body.is_active !== "boolean") return { error: "Active must be true or false." };
    row.is_active = body.is_active;
  }
  if (has("aliases")) {
    const a = cleanAliases(body.aliases);
    if (a.error) return { error: a.error };
    row.metadata = { ...(base.metadata || {}), aliases: a.value };
  }

  // The price fields must make sense together for the chosen type. Unused ones are cleared,
  // so the AI can never read a stale number from another type.
  const m = { ...base, ...row };
  if (m.price_type === "fixed" || m.price_type === "starting_at") {
    if (m.price === null || m.price === undefined) return { error: "Enter the price." };
    row.price = m.price; row.price_min = null; row.price_max = null;
  } else if (m.price_type === "range") {
    if (m.price_min == null || m.price_max == null) return { error: "Enter the lowest and highest price." };
    if (m.price_min > m.price_max) return { error: "The lowest price can't be more than the highest price." };
    row.price = null; row.price_min = m.price_min; row.price_max = m.price_max;
  } else {
    row.price = null; row.price_min = null; row.price_max = null;
  }
  return { row };
};

/** The offer for the app, with its state today: upcoming | running | ended. */
const publicOffer = (r, today) => {
  const o = today ? savedOffer(r) : null;
  return o ? { ...o, status: offerStatus(o, today) } : null;
};

/** What the app gets back for one service (no clinic_id). */
const toPublicItem = (r, today = null) => ({
  id: r.id,
  name: r.name,
  category: r.category || null,
  description: r.description || null,
  price_type: r.price_type,
  price: r.price === null || r.price === undefined ? null : Number(r.price),
  price_min: r.price_min === null || r.price_min === undefined ? null : Number(r.price_min),
  price_max: r.price_max === null || r.price_max === undefined ? null : Number(r.price_max),
  currency: r.currency || "INR",
  duration_minutes: r.duration_minutes ?? null,
  is_active: r.is_active !== false,
  aliases: Array.isArray(r.metadata && r.metadata.aliases) ? r.metadata.aliases : [],
  offer: publicOffer(r, today),
  updated_at: r.updated_at || null,
});

const sameName = (a, b) => String(a || "").trim().toLowerCase() === String(b || "").trim().toLowerCase();

// ── The price finder (used by the WhatsApp AI) ────────────────────────────────────────────
const norm = (s) => " " + String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim() + " ";
const money = (n, currency) => (currency && currency !== "INR" ? `${currency} ` : "Rs. ") + Number(n).toLocaleString("en-IN");
const CONFIRM = " (final price confirmed after an examination or consultation)";

const priceLine = (r, today = null) => {
  const p = toPublicItem(r);
  const offer = runningOffer(r, today);
  if (offer) return `${p.name}: ${offerText(r, offer)}${p.price_type === "starting_at" ? CONFIRM : ""}`;
  if (p.price_type === "fixed") return p.price == null ? `${p.name}: PRICE_MISSING (no price is listed for this service)` : `${p.name}: fixed price ${money(p.price, p.currency)}`;
  if (p.price_type === "starting_at") return p.price == null ? `${p.name}: PRICE_MISSING (no price is listed for this service)` : `${p.name}: starting from ${money(p.price, p.currency)}${CONFIRM}`;
  if (p.price_type === "range") {
    return p.price_min == null || p.price_max == null
      ? `${p.name}: PRICE_MISSING (no price is listed for this service)`
      : `${p.name}: between ${money(p.price_min, p.currency)} and ${money(p.price_max, p.currency)}${CONFIRM}`;
  }
  return `${p.name}: PRICE_MISSING (the business gives this price after a consultation; do not quote a number)`;
};

/**
 * findPrices - the same matching the old n8n "Match Price" code did, on this business's ACTIVE services only.
 * Whole-word match on the service name and its other names; the longest phrase wins
 * ("wisdom tooth extraction" beats "extraction"). Returns one text for the AI.
 */
const findPrices = (rows, asked, today = null) => {
  const q = norm(asked);
  if (q.trim() === "") return "PRICE_NOT_FOUND. No service name was given.";
  const active = (rows || []).filter((r) => r && r.is_active !== false && String(r.name || "").trim() !== "");
  if (active.length === 0) return "PRICE_NOT_FOUND. This business has no listed prices yet.";

  const phrases = [];
  for (const r of active) {
    const key = r.name.trim().toLowerCase();
    phrases.push({ p: norm(key), key });
    for (const a of (r.metadata && Array.isArray(r.metadata.aliases) ? r.metadata.aliases : [])) phrases.push({ p: norm(a), key });
  }
  const hits = phrases.filter((x) => x.p.trim() !== "" && q.includes(x.p));
  if (hits.length === 0) {
    const names = [...new Set(active.map((r) => r.name.trim()))].slice(0, 40);
    return "PRICE_NOT_FOUND. Services with a listed price: " + names.join(", ");
  }
  const kept = hits.filter((h) => !hits.some((o) => o.p.length > h.p.length && o.p.includes(h.p)));
  const keys = [...new Set(kept.map((h) => h.key))];
  const lines = keys.map((key) => {
    const same = active.filter((r) => r.name.trim().toLowerCase() === key);
    if (same.length > 1) return `${same[0].name.trim()}: PRICE_UNCLEAR (the price list has this service more than once; do not quote a number)`;
    return priceLine(same[0], today);
  });
  return "PRICE_RESULT (one line per service found)\n" + lines.join("\n");
};

module.exports = { PRICE_TYPES, ITEM_COLUMNS, MAX_ITEMS, checkItem, toPublicItem, sameName, findPrices, priceLine };
