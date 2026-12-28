/**
 * ============================================================
 * FILE: src/controllers/unansweredController.js
 * PURPOSE: The admins' list "Questions the AI couldn't answer" on the AI Receptionist page.
 *
 *   GET  /api/chat/questions?status=open|done|ignored   the list + how many are open
 *   POST /api/chat/questions/:id/check                  search again: what would the AI find now?
 *   PUT  /api/chat/questions/:id { status }             done | ignored | open
 *
 * WHY THIS FILE EXISTS:
 * A question may only be marked done after a fresh search. The search shows the closest text, and
 * the admin decides if it is the answer: a computer score alone can't tell.
 *
 * HOW IT CONNECTS:
 * Routes: src/routes/chat.js (login + own business) with requireAdmin. Super admins are refused,
 * as for chats. What gets on the list: src/services/unansweredService.js. The search is the same
 * one the AI uses: retrievalService.js for documents, catalogService.findPrices for prices.
 * ============================================================
 */

const supabase = require("../config/supabase");
const { sendSuccess, sendError } = require("../utils/response");
const { createAuditLog, AUDIT_ACTIONS, getClientIp } = require("../middleware/audit");
const { isUuid } = require("../services/chatService");
const { createRetrievalService } = require("../services/retrievalService");
const { createEmbeddingServiceFromEnv } = require("../services/embeddingService");
const { ITEM_COLUMNS, findPrices } = require("../services/catalogService");
const { fail, ownBusiness, staffNames } = require("./chatController");

const STATUSES = ["open", "done", "ignored"];
const PAGE = 200;
const CHECK_VALID_MS = 15 * 60000; // "Mark done" needs a search at most this old
const LIKELY = 0.4;                // from this similarity the text probably answers the question; only a hint
const COLUMNS = "id, category, question, times_asked, first_asked_at, last_asked_at, last_conversation_id, status, status_changed_at, status_changed_by, recheck_result, rechecked_at";

let retrieval = null; // built on first use, so a missing embedding key can't stop the server
const documents = () => {
  if (!retrieval) retrieval = createRetrievalService({ supabase, embedder: () => createEmbeddingServiceFromEnv(process.env, { maxAttempts: 2, timeoutMs: 10000 }) });
  return retrieval;
};
/** Tests only: use a pretend search. */
const setRetrieval = (service) => { retrieval = service; };

/** GET /api/chat/questions?status=open|done|ignored   most asked first */
const listQuestions = async (req, res) => {
  const clinicId = ownBusiness(req, res);
  if (!clinicId) return undefined;
  const status = (req.query && req.query.status) || "open";
  if (!STATUSES.includes(status)) return sendError(res, "status must be open, done or ignored.", 400);
  try {
    let query = supabase.from("knowledge_gaps").select(COLUMNS).eq("clinic_id", clinicId).eq("status", status);
    if (status === "open") query = query.order("times_asked", { ascending: false });
    const { data, error } = await query.order(status === "open" ? "last_asked_at" : "status_changed_at", { ascending: false }).limit(PAGE);
    if (error) throw error;
    const { count, error: countError } = await supabase.from("knowledge_gaps").select("id", { count: "exact", head: true }).eq("clinic_id", clinicId).eq("status", "open");
    if (countError) throw countError;
    const names = await staffNames(clinicId, (data || []).map((g) => g.status_changed_by));
    return sendSuccess(res, "Questions", {
      open_count: count || 0,
      questions: (data || []).map(({ status_changed_by: by, last_conversation_id: chat, ...g }) => ({ ...g, conversation_id: chat || null, changed_by_name: (by && names[by]) || null })),
    });
  } catch (error) {
    return fail(res, "questions", error);
  }
};

const ownQuestion = async (req, res, clinicId) => {
  const id = req.params && req.params.id;
  if (!isUuid(id)) { sendError(res, "Invalid question id.", 400); return null; }
  const { data, error } = await supabase.from("knowledge_gaps").select(COLUMNS).eq("id", id.toLowerCase()).eq("clinic_id", clinicId).maybeSingle();
  if (error) throw error;
  if (!data) { sendError(res, "Question not found.", 404); return null; }
  return data;
};

/** What the AI would find now: { result, score, found: { title, text } | null }. */
const searchAgain = async (clinicId, gap) => {
  if (gap.category === "service_price") {
    const { data, error } = await supabase.from("business_catalog_items").select(ITEM_COLUMNS).eq("clinic_id", clinicId).eq("item_type", "service").limit(500);
    if (error) throw error;
    const text = findPrices(data || [], gap.question);
    const ok = text.startsWith("PRICE_RESULT") && !/: PRICE_(?:MISSING \(no price is listed|UNCLEAR)/.test(text);
    const lines = text.split("\n").slice(1).join("\n").replace(/PRICE_MISSING \(the business gives[^)]*\)/g, "price given after a consultation");
    return { result: ok ? "answer_found" : "still_missing", score: null, found: ok ? { title: "Services & prices", text: lines.slice(0, 500) } : null };
  }
  let results;
  try {
    ({ results } = await documents().retrieve({ clinicId, query: gap.question, limit: 1 }));
  } catch (error) {
    console.error("questions check: search failed:", (error && (error.code || error.name)) || "unknown");
    return { result: "check_failed", score: null, found: null };
  }
  const best = results[0];
  if (!best) return { result: "still_missing", score: null, found: null };
  const text = Array.from(String(best.content || "").replace(/\s+/g, " ").trim());
  return {
    result: best.similarity >= LIKELY ? "answer_found" : "still_missing", score: best.similarity,
    found: { title: best.document_title || "Untitled", text: text.length > 500 ? `${text.slice(0, 500).join("")}…` : text.join("") },
  };
};

/** POST /api/chat/questions/:id/check */
const checkQuestion = async (req, res) => {
  const clinicId = ownBusiness(req, res);
  if (!clinicId) return undefined;
  try {
    const gap = await ownQuestion(req, res, clinicId);
    if (!gap) return undefined;
    const { result, score, found } = await searchAgain(clinicId, gap);
    const { error } = await supabase.from("knowledge_gaps")
      .update({ recheck_result: result, rechecked_at: new Date().toISOString(), recheck_score: score }).eq("id", gap.id).eq("clinic_id", clinicId);
    if (error) throw error;
    return sendSuccess(res, "Searched again", { id: gap.id, result, found });
  } catch (error) {
    return fail(res, "question check", error);
  }
};

/** PUT /api/chat/questions/:id { status: "done" | "ignored" | "open" } */
const setQuestionStatus = async (req, res) => {
  const clinicId = ownBusiness(req, res);
  if (!clinicId) return undefined;
  const status = req.body && req.body.status;
  if (!STATUSES.includes(status)) return sendError(res, "status must be open, done or ignored.", 400);
  try {
    const gap = await ownQuestion(req, res, clinicId);
    if (!gap) return undefined;
    if (gap.status === status) return sendSuccess(res, "Nothing to change.", { id: gap.id, status });
    if (status === "done") {
      const checked = gap.rechecked_at ? Date.parse(gap.rechecked_at) : 0;
      if (Date.now() - checked > CHECK_VALID_MS || checked < Date.parse(gap.last_asked_at)) {
        return sendError(res, "Search again first, then mark it done.", 409, { reason: "check_first" });
      }
    }
    const { data, error } = await supabase.from("knowledge_gaps")
      .update({ status, status_changed_at: status === "open" ? null : new Date().toISOString(), status_changed_by: status === "open" ? null : req.user.id })
      .eq("id", gap.id).eq("clinic_id", clinicId).eq("status", gap.status).select("id");
    if (error) throw error;
    if (!data || !data.length) return sendError(res, "This question was changed by someone else. Refresh the page.", 409, { reason: "changed" });
    await createAuditLog({
      action: AUDIT_ACTIONS.CHAT_QUESTION_CHANGED, userId: req.user.id, clinicId,
      details: { question_id: gap.id, category: gap.category, from: gap.status, to: status, recheck: gap.recheck_result }, ipAddress: getClientIp(req),
    });
    return sendSuccess(res, "Saved", { id: gap.id, status });
  } catch (error) {
    return fail(res, "question status", error);
  }
};

module.exports = { listQuestions, checkQuestion, setQuestionStatus, setRetrieval };
