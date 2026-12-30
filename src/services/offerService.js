/**
 * ============================================================
 * FILE: src/services/offerService.js
 * PURPOSE: Rules for offers (Settings > Services & prices > Offers): a lower price for one service,
 *          from a first day to a last day.
 *
 * WHY THIS FILE EXISTS:
 * An offer typed into "Extra wishes" never ended by itself. Here the code decides, in the business's
 * own time zone, if an offer is running today. The AI never compares dates: outside those days it
 * doesn't hear about the offer at all.
 *
 * HOW IT CONNECTS:
 * Saved with the service: business_catalog_items.metadata.offer = { price, starts_on, ends_on, applies_to }.
 * One offer per service, only for price types fixed and starting_at.
 *   applies_to "visit"   = the visit must be on or before the last day
 *   applies_to "booking" = booking by the last day is enough, the visit can be later
 * Used by catalogService.js (price finder, app list), businessSettingsController.js (the AI's settings text
 * and the facts for the answer check) and aiGuardService.js (what the AI may promise).
 * No database here.
 * ============================================================
 */

const { isRealDate, addDays } = require("./businessSettingsService");

const APPLIES_TO = ["visit", "booking"];
const PRICED = ["fixed", "starting_at"];
const MAX_DAYS = 366; // an "offer" longer than a year is a normal price

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const longDate = (ymd) => { const [y, m, d] = ymd.split("-").map(Number); return `${d} ${MONTHS[m - 1]} ${y}`; };
const rupees = (n, currency) => (currency && currency !== "INR" ? `${currency} ` : "Rs. ") + Number(n).toLocaleString("en-IN");

/** The saved offer of a service, or null when there is none or it is damaged. */
const savedOffer = (row) => {
  const o = row && row.metadata && row.metadata.offer;
  if (!o || typeof o !== "object" || typeof o.price !== "number" || !isRealDate(o.starts_on) || !isRealDate(o.ends_on) || !APPLIES_TO.includes(o.applies_to)) return null;
  return { price: o.price, starts_on: o.starts_on, ends_on: o.ends_on, applies_to: o.applies_to };
};

const offerStatus = (offer, today) => (today < offer.starts_on ? "upcoming" : today > offer.ends_on ? "ended" : "running");

/** The offer customers may hear about today, or null. No date given = no offer (never guess). */
const runningOffer = (row, today) => {
  const o = savedOffer(row);
  if (!o || !isRealDate(today) || offerStatus(o, today) !== "running") return null;
  if (row.is_active === false || !PRICED.includes(row.price_type) || row.price == null || !(o.price < Number(row.price))) return null;
  return o;
};

/** Checks an offer sent by the app for this saved service: { value } or { error }. Unknown fields are ignored. */
const checkOffer = (body, row, today) => {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "Send the offer as an object." };
  if (!PRICED.includes(row.price_type) || row.price == null) return { error: "An offer needs a service with a fixed price or a starting price." };
  const price = body.price;
  if (typeof price !== "number" || !Number.isFinite(price) || price <= 0) return { error: "Offer price must be a number above 0." };
  if (Math.round(price * 100) / 100 !== price) return { error: "Offer price can have at most 2 decimals." };
  if (price >= Number(row.price)) return { error: `The offer price must be lower than the normal price (${Number(row.price).toLocaleString("en-IN")}).` };
  if (!isRealDate(body.starts_on)) return { error: "Choose a valid first day." };
  if (!isRealDate(body.ends_on)) return { error: "Choose a valid last day." };
  if (body.ends_on < body.starts_on) return { error: "The last day can't be before the first day." };
  if (body.ends_on < today) return { error: "The last day must be today or later." };
  if (body.starts_on > addDays(today, 366)) return { error: "Choose a first day within the next year." };
  if (body.ends_on > addDays(body.starts_on, MAX_DAYS)) return { error: "An offer can run for at most one year." };
  if (!APPLIES_TO.includes(body.applies_to)) return { error: "Choose what the last day means: the visit or the booking." };
  return { value: { price, starts_on: body.starts_on, ends_on: body.ends_on, applies_to: body.applies_to } };
};

/**
 * Editing a service must not break its offer: error text, or null.
 * An offer that has ended doesn't count.
 */
const offerConflict = (row, today) => {
  const o = savedOffer(row);
  if (!o || offerStatus(o, today) === "ended") return null;
  if (PRICED.includes(row.price_type) && row.price != null && o.price < Number(row.price)) return null;
  return "This service has an offer, and the new price no longer fits it. Change or remove the offer first.";
};

/** "20% off", only when it is a whole number: the AI must not round. */
const percentOff = (offer, normal) => {
  const p = Math.round(((normal - offer.price) / normal) * 10000) / 100;
  return Number.isInteger(p) ? p : null;
};

const offerDays = (o) => (o.applies_to === "booking"
  ? `for everyone who books by ${longDate(o.ends_on)}, also when the visit is later`
  : `for visits until ${longDate(o.ends_on)}; later visits pay the normal price`);

/** "special offer Rs. 3,200 instead of Rs. 4,000 (20% off), for visits until ..." */
const offerText = (row, o) => {
  const from = row.price_type === "starting_at" ? "starting from " : "";
  const p = percentOff(o, Number(row.price));
  return `special offer ${from}${rupees(o.price, row.currency)} instead of ${from}${rupees(row.price, row.currency)}${p === null ? "" : ` (${p}% off)`}, ${offerDays(o)}`;
};

const running = (rows, today) => (rows || []).map((row) => ({ row, offer: runningOffer(row, today) })).filter((x) => x.offer);

/** The lines for the AI's settings text ("" when no offer runs). `safe` cleans the service name. */
const offersBlock = (rows, today, safe) => {
  const list = running(rows, today);
  if (!list.length) return "";
  return ["Offers running today (tell customers who ask; use exactly these prices and days):",
    ...list.map(({ row, offer }) => `- ${safe(row.name)}: ${offerText(row, offer)}`)].join("\n");
};

/** What the answer check needs to know about the offers running today. */
const offerFacts = (rows, today) => running(rows, today).map(({ row, offer }) => ({
  names: [row.name, ...(Array.isArray(row.metadata.aliases) ? row.metadata.aliases : [])],
  price: offer.price,
  saving: Math.round((Number(row.price) - offer.price) * 100) / 100,
  percent: percentOff(offer, Number(row.price)),
}));

module.exports = { savedOffer, offerStatus, runningOffer, checkOffer, offerConflict, offerText, offersBlock, offerFacts };
