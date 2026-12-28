/**
 * ============================================================
 * FILE: src/services/unansweredService.js
 * PURPOSE: "Questions the AI couldn't answer": decide what counts, tidy the question, group equal
 *          ones and save them (table knowledge_gaps).
 *
 * WHY THIS FILE EXISTS:
 * The admins can only fix a missing answer if they know customers asked for it. The list must stay
 * trustworthy, so it is strict:
 *   - only when the search WORKED and the AI still had to say "I don't have that information"
 *     (a technical problem is never counted),
 *   - only the short words the AI searched for, never chat text, phone numbers or email addresses,
 *   - only clearly equal questions are joined ("braces" and "Invisalign" stay separate).
 *
 * HOW IT CONNECTS:
 * n8n's "Save AI Reply" sends the AI's tool calls of that answer as `lookups`
 * (POST /api/internal/chat/message-out -> src/controllers/chatController.js -> recordUnanswered).
 * The sentence in NOT_KNOWN is the NO_MATCH reply of the AI's prompt: change both together.
 * The admins' list: src/controllers/unansweredController.js. Old rows are deleted by
 * purge_old_chat_data() (the chat keep-time; done and ignored ones after 30 days).
 * ============================================================
 */

const MAX_QUESTION = 200;          // same limit as the table
const MAX_LOOKUPS = 10;            // tool calls looked at per answer
const MAX_PER_REPLY = 3;           // new questions saved per answer
const MAX_OPEN = 500;              // open questions per business; far more than anyone reads
const SAME_CHAT_MS = 24 * 3600e3;  // one customer repeating a question is one "asked"

// ── did the AI say it doesn't know? ──
// English is the prompt's own sentence. For other languages: "information", then "not / is not" shortly after.
const NOT_KNOWN = [
  /do(?:n['’]?t| not) have (?:that|this|the|any) information/i,
  /(?:जानकारी|सूचना|माहिती|मालूमात).{0,25}(?:नहीं|नही|नाही|उपलब्ध न)/u,          // Hindi, Marathi
  /(?:సమాచారం|వివరాలు).{0,25}(?:లేదు|లేవు)/u,                                       // Telugu
  /(?:தகவல்|விவரம்).{0,25}இல்லை/u,                                                  // Tamil
  /ಮಾಹಿತಿ.{0,25}(?:ಇಲ್ಲ|ಲಭ್ಯವಿಲ್ಲ)/u,                                                 // Kannada
  /(?:വിവരം|വിവരങ്ങൾ).{0,25}(?:ഇല്ല|ലഭ്യമല്ല)/u,                                      // Malayalam
  /(?:માહિતી|જાણકારી).{0,25}નથી/u,                                                  // Gujarati
  /তথ্য.{0,25}(?:নেই|নাই)/u,                                                        // Bengali
  /ਜਾਣਕਾਰੀ.{0,25}ਨਹੀਂ/u,                                                             // Punjabi
  /(?:معلومات).{0,25}نہیں/u,                                                       // Urdu
  /\b(?:jaa?nkaa?ri|samacharam|samaachaaram)\b.{0,25}\b(?:nahi|nahin|nai|ledu)\b/i, // Hindi or Telugu in English letters
];
const saysNotKnown = (reply) => typeof reply === "string" && NOT_KNOWN.some((re) => re.test(reply));

// ── the words of a question ──
// Words that don't change what is asked. "who", "where", "how", "not", "without" DO, so they stay.
const FILLER = new Set(("a an the this that these those i me my we us our you your u he she it they do does did is are am was be been "
  + "have has had can could will would shall should may please pls plz kindly tell know want need like about any some what whats there here "
  + "for of to in at on with and also just offer offers provide provides available hi hello hey thanks thank ok okay sir madam").split(" "));
const PRICE_WORDS = new Set("price prices pricing cost costs charge charges fee fees rate rates amount much many how rs inr rupees service services treatment treatments".split(" "));

/** The question as it is saved and shown: one short line without contact details, or null. */
const tidyQuestion = (raw) => {
  if (typeof raw !== "string") return null;
  const text = raw
    .replace(/[\p{Cc}\p{Cf}]/gu, (c) => (c === "\u200c" || c === "\u200d" ? c : " ")) // keep the joiners Indian scripts need
    .replace(/\S+@\S+/g, " ").replace(/\b(?:https?:\/\/|www\.)\S+/gi, " ")
    .replace(/\+?\p{Nd}(?:[\s().-]?\p{Nd}){5,}/gu, " ") // 6 or more digits: a phone number or an ID
    .replace(/[<>{}]/g, " ").replace(/\s+/g, " ").trim();
  const short = Array.from(text).slice(0, MAX_QUESTION).join("").trim();
  return Array.from(short).length >= 3 && /[\p{L}\p{N}]/u.test(short) ? short : null;
};

/** What makes two questions "the same": the words that matter, in the same order. "" = nothing left. */
const questionKey = (question, category = "knowledge") => {
  const words = String(question || "").normalize("NFKC").toLowerCase().replace(/['’]/g, "").replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim().split(" ").filter(Boolean);
  const matter = words.filter((w) => !FILLER.has(w) && !(category === "service_price" && PRICE_WORDS.has(w)));
  return Array.from(matter.join(" ")).slice(0, MAX_QUESTION).join("");
};

// ── the AI's tool calls, as sent by n8n ──
/** n8n gives a tool's answer as JSON text ([{"result":"..."}]), possibly cut off. Only the text is needed. */
const answerText = (raw) => String(raw === undefined || raw === null ? "" : raw).slice(0, 4000)
  .replace(/^\s*\[?\s*\{\s*"[A-Za-z_]+"\s*:\s*"/, "").replace(/\\n/g, "\n").replace(/\\"/g, "\"");

/** What the AI asked the tool. n8n 1.121 leaves `input` empty and has it only in the log line: Calling x with input: {"query":"parking","id":"call_1"} */
const askedFor = (l) => {
  if (l.input && typeof l.input === "object" && Object.keys(l.input).length) return l.input;
  const log = typeof l.log === "string" ? l.log.slice(0, 4000) : "";
  try {
    const value = JSON.parse(log.slice(log.indexOf("{")));
    return value && typeof value === "object" ? value : {};
  } catch { return {}; }
};

const readLookups = (raw) => (Array.isArray(raw) ? raw : []).slice(0, MAX_LOOKUPS)
  .filter((l) => l && typeof l === "object" && typeof l.tool === "string")
  .map((l) => {
    const input = askedFor(l);
    return { tool: l.tool, asked: tidyQuestion(input.query ?? input.service), type: input.type, answer: answerText(l.result).trim() };
  });

// The only two answers of the "Knowledge Search Tool" workflow that mean the search worked.
const searchWorked = (l) => l.answer.startsWith("NO_MATCH") || l.answer.startsWith("CLINIC REFERENCE INFORMATION");

/** [{ category, question, source }] the AI could not answer in this reply. Empty in every case of doubt. */
const findUnanswered = ({ reply, lookups } = {}) => {
  const calls = readLookups(lookups);
  const out = [];

  const searches = calls.filter((l) => l.tool === "knowledge_search");
  const gaveUp = calls.some((l) => l.tool === "request_human" && l.type === "cant_answer");
  if (searches.length && searches.every(searchWorked) && (gaveUp || saysNotKnown(reply))) {
    // The AI searches twice: the customer's words, then only the key words. The shortest groups best and says least about the person.
    const best = searches.map((l) => l.asked).filter((q) => q && questionKey(q)).sort((a, b) => a.length - b.length)[0];
    if (best) out.push({ category: "knowledge", question: best, source: gaveUp ? "escalation" : "search_no_answer" });
  }

  const prices = calls.filter((l) => l.tool === "service_prices");
  const priced = prices.some((l) => l.answer.startsWith("PRICE_RESULT"));
  for (const l of prices) {
    if (!priced && l.answer.startsWith("PRICE_NOT_FOUND") && l.asked && questionKey(l.asked, "service_price")) {
      out.push({ category: "service_price", question: l.asked, source: "search_no_answer" });
    }
    // A listed service without a price. "Price after a consultation" is a choice of the business, not a gap.
    for (const m of l.answer.matchAll(/^(.{1,120}): PRICE_MISSING \(no price is listed/gm)) {
      const name = tidyQuestion(m[1]);
      if (name && questionKey(name, "service_price")) out.push({ category: "service_price", question: name, source: "search_no_answer" });
    }
  }
  const seen = new Set();
  return out.map((g) => ({ ...g, question_key: questionKey(g.question, g.category) }))
    .filter((g) => { const k = `${g.category}|${g.question_key}`; if (seen.has(k)) return false; seen.add(k); return true; })
    .slice(0, MAX_PER_REPLY);
};

// ── saving ──
/** Saves one question, or counts it once more. Two answers at the same moment never lose a count. */
const saveOne = async (db, clinicId, conversationId, gap, now) => {
  const nowIso = now.toISOString();
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const { data: row, error } = await db.from("knowledge_gaps")
      .select("id, status, times_asked, last_asked_at, last_conversation_id")
      .eq("clinic_id", clinicId).eq("category", gap.category).eq("question_key", gap.question_key).maybeSingle();
    if (error) throw error;

    if (!row) {
      const { count, error: countError } = await db.from("knowledge_gaps").select("id", { count: "exact", head: true }).eq("clinic_id", clinicId).eq("status", "open");
      if (countError) throw countError;
      if ((count || 0) >= MAX_OPEN) return "full";
      const { error: insertError } = await db.from("knowledge_gaps").insert({
        clinic_id: clinicId, category: gap.category, question: gap.question, question_key: gap.question_key, source: gap.source,
        first_asked_at: nowIso, last_asked_at: nowIso, last_conversation_id: conversationId,
      });
      if (!insertError) return "added";
      if (insertError.code !== "23505") throw insertError; // 23505 = someone else just saved the same question: count it instead
      continue;
    }
    if (row.status === "ignored") return "ignored"; // the admins said they don't want to see this one

    const again = row.status === "open" && row.last_conversation_id === conversationId && now.getTime() - Date.parse(row.last_asked_at) < SAME_CHAT_MS;
    const change = { last_asked_at: nowIso, last_conversation_id: conversationId, times_asked: row.times_asked + (again ? 0 : 1) };
    if (row.status === "done") { // marked done, yet the AI still can't answer it: back on the list
      Object.assign(change, { status: "open", status_changed_at: null, status_changed_by: null, recheck_result: "not_checked", rechecked_at: null, recheck_score: null });
    }
    const { data: saved, error: updateError } = await db.from("knowledge_gaps").update(change)
      .eq("id", row.id).eq("clinic_id", clinicId).eq("status", row.status).eq("times_asked", row.times_asked).select("id");
    if (updateError) throw updateError;
    if (saved && saved.length) return row.status === "done" ? "reopened" : "counted";
  }
  return "busy";
};

/** After an AI reply was saved. Never throws: the list must never break the chat. Returns how many were saved. */
const recordUnanswered = async (db, { clinicId, conversationId, reply, lookups }, now = new Date()) => {
  let saved = 0;
  try {
    for (const gap of findUnanswered({ reply, lookups })) {
      const how = await saveOne(db, clinicId, conversationId, gap, now);
      if (["added", "counted", "reopened"].includes(how)) saved += 1;
    }
  } catch (error) {
    console.error("unanswered: not saved:", (error && (error.code || error.name)) || "unknown"); // a short code only, never the question
  }
  return saved;
};

module.exports = { saysNotKnown, tidyQuestion, questionKey, findUnanswered, recordUnanswered, MAX_OPEN };
