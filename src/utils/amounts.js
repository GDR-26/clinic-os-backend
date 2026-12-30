/**
 * ============================================================
 * FILE: src/utils/amounts.js
 * PURPOSE: Reads money in a sentence ("₹1,500", "Rs. 60k", "1.5 lakh rupees", "$40") and checks simple sums.
 *
 * WHY THIS FILE EXISTS:
 * The check of the AI's answers (services/aiGuardService.js) only lets amounts out that the business really
 * charges. "A haircut and a facial are ₹1,600 together" is a good answer although ₹1,600 stands in no price
 * list: it is 400 + 1,200. A wrong sum is not in the list and not a sum either, so it is still noticed.
 *
 * HOW IT CONNECTS: used by aiGuardService.js only. No database here: only text and numbers in, answer out.
 * ============================================================
 */

const MONEY = "₹|\\$|€|£|\\brs\\.?|\\b(?:inr|usd|eur|gbp|aed|sgd|aud|cad|rupees?|dollars?|euros?|pounds?|dirhams?)\\b";
// {0,14}, not *: a very long row of digits would take seconds otherwise
const NUMBER = "(\\d[\\d,]{0,14}(?:\\.\\d{1,4})?)(?:\\s*(k|thousand|la(?:kh|c)s?|crores?)\\b)?";
const AFTER = `${MONEY}|\\/-`;
const AMOUNT = new RegExp(`(?:${MONEY})\\s*${NUMBER}|${NUMBER}\\s*(?:${AFTER})`, "giu");
// "a cleaning costs only 99": a price without ₹. Not "costs 2 hours", "charges 50%", "pay on 5 January".
const BARE = /\b(?:costs?|priced at|price (?:is|of|starts? (?:at|from))|pay|for (?:just|only))\s+(?:you\s+)?(?:only\s+|just\s+|about\s+|around\s+|from\s+)*(\d[\d,]{0,14}(?:\.\d{1,4})?)(?![\d,.]{0,20}\d)(?!\s*(?:%|:|\/\d|-|st\b|nd\b|rd\b|th\b|per ?cent|percent|k\b|la(?:kh|c)|crore|thousand|rs\b|inr|rupee|₹|(?:min(?:ute)?s?|hours?|hrs?|days?|weeks?|months?|years?|am|pm|times?|sessions?|classes|visits?|people|persons?|points?|km|mg|ml|january|february|march|april|may|june|july|august|september|october|november|december)\b))/giu;
const TIMES = { k: 1e3, thousand: 1e3, lakh: 1e5, lac: 1e5, crore: 1e7 };

const number = (s) => Number(String(s).replace(/,/g, ""));
const value = (digits, unit) => number(digits) * (unit ? TIMES[unit.toLowerCase().replace(/s$/, "")] || 1 : 1);

/** Every amount of money in the text, as numbers. */
const amountsIn = (text) => {
  const t = String(text == null ? "" : text);
  const found = [...t.matchAll(AMOUNT)].map((m) => (m[1] !== undefined ? value(m[1], m[2]) : value(m[3], m[4])));
  return [...found, ...[...t.matchAll(BARE)].map((m) => number(m[1]))].filter((n) => Number.isFinite(n));
};

const WORDS = { two: 2, both: 2, couple: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12, fifteen: 15, twenty: 20 };

/** How many (sessions, people, months) the text speaks of: 2 to 100, never the amounts themselves. */
const countsIn = (text) => {
  const t = String(text == null ? "" : text).replace(AMOUNT, " ").toLowerCase();
  const out = new Set([...t.matchAll(/(?<![\d.,:])(\d{1,3})(?![\d:%]|[.,]\d|\s*(?:%|percent|per cent|am\b|pm\b|min))/g)].map((m) => Number(m[1])).filter((n) => n >= 2 && n <= 100));
  for (const w of t.match(/\p{L}+/gu) || []) if (WORDS[w]) out.add(WORDS[w]);
  if (/\byear/.test(t) && /\bmonth/.test(t)) out.add(12);
  return [...out];
};

const same = (a, b) => Math.abs(a - b) < 1.01; // rounded to whole rupees

/**
 * Can this amount be worked out from amounts we know?
 * @param {number} n
 * @param {{ list: number[], named: number[], counts: number[], taxes: number[], off: number[], offPercents: number[], shares: number[] }} known
 *   list = every price; named = prices of the services in this answer + known amounts it repeats;
 *   off / offPercents = savings the business itself wrote down; shares = parts to pay it wrote down ("30% advance").
 */
const canBeWorkedOut = (n, { list = [], named = [], counts = [], taxes = [], off = [], offPercents = [], shares = [] }) => {
  if (!(n > 0)) return false;
  const some = [...new Set(named)].filter((v) => v > 0).slice(0, 12);
  if (list.some((v) => v > 0 && counts.some((k) => same(n, v * k)))) return true;           // 6 sessions of ₹800
  if (some.some((v) => counts.some((k) => same(n, v / k)))) return true;                     // ₹12,000 a year = ₹1,000 a month
  if (some.some((v) => taxes.some((p) => same(n, v * (1 + p / 100)) || same(n, (v * p) / 100)))) return true;
  if (list.some((v) => v > 0 && shares.some((p) => same(n, (v * p) / 100) || same(n, v * (1 - p / 100))))) return true;
  if (some.some((v) => off.some((d) => same(n, v - d)) || offPercents.some((p) => same(n, v * (1 - p / 100)) || same(n, (v * p) / 100)))) return true;
  const adds = (from, left, howMany) => howMany >= 2 && same(left, 0) ? true : howMany < 4 && some.some((v, i) => i >= from && v <= left + 1 && adds(i + 1, left - v, howMany + 1));
  return adds(0, n, 0);                                                                       // a haircut and a facial
};

module.exports = { amountsIn, countsIn, canBeWorkedOut, number };
