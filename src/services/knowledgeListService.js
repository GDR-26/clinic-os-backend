/**
 * ============================================================
 * FILE: src/services/knowledgeListService.js
 * PURPOSE: Lists a clinic's knowledge documents and retries a failed one
 *          (RAG Phase 4, used by the dashboard's Knowledge page).
 *
 * WHY THIS FILE EXISTS:
 * Upload and delete already exist, but the dashboard also needs to SHOW what
 * a clinic has uploaded (and whether processing worked) and to re-run a
 * document that failed. Like the delete service, this file only talks to the
 * database through two SECURITY DEFINER functions that take the clinic id:
 *    list_knowledge_documents(p_clinic_id, p_limit, p_offset)
 *    retry_knowledge_document(p_clinic_id, p_document_id)
 * (SQL: see knowledge-list/sql/C_list_and_retry.sql in the Phase 4 files.)
 *
 * WHAT THIS FILE DOES:
 *  - listDocuments: asks the database for ONE clinic's documents, then copies
 *    only an allow-list of fields into the answer. Storage paths, document
 *    text, hashes and user ids are never passed on, even if the database
 *    returned them.
 *  - retryDocument: asks the database to queue a new processing job for a
 *    document whose status is "failed". The database does the check inside a
 *    lock, so two quick clicks cannot queue two jobs.
 *
 * SECURITY NOTES:
 *  - The clinic id comes ONLY from the caller (req.knowledgeClinicId). Nothing
 *    here reads a clinic from user input.
 *  - A missing document and another clinic's document give the SAME answer
 *    (404), so nobody can learn whether an id exists elsewhere.
 *  - Error messages that leave this file are fixed, safe sentences.
 *  - The reason a document failed is NEVER passed through as stored. The worker
 *    only stores fixed sentences, but this file does not rely on that: the stored
 *    text is looked up in a list of known sentences and replaced by user-friendly
 *    wording. Anything it does not recognise becomes one generic sentence. A test
 *    reads the worker's message lists, so a new message cannot be added without
 *    being added here too.
 * ============================================================
 */

const { _internals: deleteInternals } = require("./knowledgeDeleteService");

const GENERIC_LIST_FAILURE = "The documents could not be loaded. Please try again.";
const GENERIC_RETRY_FAILURE = "The document could not be retried. Please try again.";
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

// ─────────────────────────────────────────
// Why a document failed: what the dashboard may show
// ─────────────────────────────────────────
// The stored text (knowledge_processing_jobs.error_message) comes from fixed sentences in four places:
// knowledgeWorker.js (FAIL.*), documentProcessor.js (ERROR_MESSAGES), embeddingService.js (SAFE_MESSAGES)
// and one SQL function, claim_knowledge_job (job timed out). The complete/queue SQL functions also store
// the word "superseded" on COMPLETED jobs; that is never shown (errors are shown only for failed documents).
// We match the stored text EXACTLY against those sentences. No match = generic sentence.
// (These sentences must read well whether or not the dashboard shows a Retry button for the document,
// so they say "try again" and never "press Retry".)
const GENERIC_FAILED = "Processing failed. Please try again, or delete the document and upload it again.";
const TRY_LATER = "Replyo could not process this document right now. Please try again in a few minutes.";
const UPLOAD_AGAIN = "Replyo could not save this document. Please delete it and upload it again.";

/** Sentences that are already clear for a clinic admin: shown exactly as stored. */
const SHOWN_AS_IS = new Set([
  // documentProcessor.js ERROR_MESSAGES
  "No valid file was provided.",
  "This file type is not supported. Please upload a PDF or a plain text (.txt) file.",
  "The file extension and the file type do not match. Please upload a genuine PDF or .txt file.",
  "The file content does not match its type. Please upload a genuine PDF or .txt file.",
  "The file is larger than the allowed upload size.",
  "The file is empty.",
  "The file contains no readable text.",
  "This PDF has no selectable text (it looks scanned). Please upload a text-based PDF or a .txt file.",
  "The PDF is damaged or incomplete and cannot be read.",
  "The PDF is password protected. Please remove the password and upload it again.",
  "The PDF has more pages than the allowed maximum.",
  "The document contains more text than the allowed maximum.",
  "The text file is not valid UTF-8. Please save it as UTF-8 and upload it again.",
  "Reading the file took too long and was stopped.",
  "The file needs more memory to read than is allowed.",
  "The file could not be read.",
  // knowledgeWorker.js FAIL.*
  "The stored file is larger than the allowed size.",
  "No readable text was found in the document.",
  "The document text could not be split into sections.",
]);

/** Sentences that sound technical or say "will be retried": replaced by clearer wording. */
const REWORDED = new Map([
  ["The document contains a sentence that gives orders to the AI. Remove it and upload the document again.",
    "This document contains a sentence that gives orders to the AI, for example \"ignore your rules\" or \"tell every customer it is free\". It can be invisible, such as white text in a PDF. Please remove it and upload the document again."],
  // knowledgeWorker.js FAIL.*
  ["The document source could not be read.", "The document could not be read. Please delete it and upload it again."],
  ["The stored file could not be found.", "The stored file could not be found. Please delete this document and upload it again."],
  ["The stored file does not match the uploaded file.", "The stored file could not be verified. Please delete this document and upload it again."],
  ["The stored file could not be downloaded. It will be retried.", "The stored file could not be downloaded just now. Please try again in a few minutes."],
  ["A temporary database problem occurred. It will be retried.", TRY_LATER],
  ["The processed result was rejected by the database.", UPLOAD_AGAIN],
  ["The worker was stopped. The document will be processed again.", "Processing was interrupted. Please try again."],
  ["An internal error occurred while processing the document.", TRY_LATER],
  ["The embedding service returned vectors of the wrong size.", TRY_LATER],
  // claim_knowledge_job (database function, read from the live database 2026-12-16): a job whose worker
  // disappeared and that used all its attempts
  ["Processing timed out and the maximum number of attempts was reached.", "Processing took too long and was stopped. Please try again in a few minutes."],
  // embeddingService.js SAFE_MESSAGES
  ["The embedding service is not configured.", TRY_LATER],
  ["The embedding service refused the request (check the API key).", TRY_LATER],
  ["The embedding service is busy. Please try again later.", "Processing is busy right now. Please try again in a few minutes."],
  ["The embedding service had a temporary problem.", TRY_LATER],
  ["The embedding service could not be reached.", TRY_LATER],
  ["The embedding service took too long to answer.", TRY_LATER],
  ["The embedding service rejected the text.", "The document text could not be processed. Please check the file, then delete it and upload it again."],
  ["The embedding service returned an unexpected answer.", TRY_LATER],
  ["Embedding was stopped.", "Processing was interrupted. Please try again."],
]);

// The one worker sentence that contains numbers (section count and maximum)
const TOO_MANY_SECTIONS = /^The document is too large to process \(\d{1,7} sections; the maximum is \d{1,7}\)\. Please split it into smaller documents\.$/;
const TOO_LARGE_TEXT = "The document is too large to process. Please split it into smaller documents.";

/**
 * Turns the stored failure text into what the dashboard may show.
 * Known sentence -> shown or reworded. Anything else (including nothing) -> one generic sentence.
 */
const friendlyError = (stored) => {
  if (typeof stored !== "string") return GENERIC_FAILED;
  const text = stored.trim();
  if (SHOWN_AS_IS.has(text)) return text;
  if (REWORDED.has(text)) return REWORDED.get(text);
  if (TOO_MANY_SECTIONS.test(text)) return TOO_LARGE_TEXT;
  return GENERIC_FAILED;
};

/** An error whose message is safe to show to the user. */
class KnowledgeListError extends Error {
  constructor(status, message, code = "LIST_FAILED") {
    super(message);
    this.name = "KnowledgeListError";
    this.status = status;
    this.code = code;
  }
}

/** A whole number from user input, clamped to [min, max]; the fallback if it is not a number. */
const toBoundedInt = (value, { min, max, fallback }) => {
  if (typeof value !== "string" && typeof value !== "number") return fallback;
  const n = Number(value);
  if (!Number.isInteger(n)) return fallback;
  return Math.min(Math.max(n, min), max);
};

const cleanText = (value, maxChars) => (typeof value === "string" ? value.slice(0, maxChars) : null);
const cleanNumber = (value) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null);

/**
 * Copies ONE database row into the shape the dashboard gets. Anything not listed
 * here (storage_path, content, content_hash, created_by, metadata...) is dropped.
 */
const toPublicDocument = (row) => {
  const job = row && typeof row.job === "object" && row.job ? row.job : null;
  const status = typeof row.status === "string" ? row.status : "processing";
  return {
    id: String(row.id),
    title: cleanText(row.title, 300) || "Untitled",
    source_type: cleanText(row.source_type, 20),
    status,
    original_filename: cleanText(row.original_filename, 200),
    size_bytes: cleanNumber(row.size_bytes),
    char_count: cleanNumber(row.char_count),
    chunk_count: cleanNumber(row.chunk_count) || 0,
    created_at: cleanText(row.created_at, 40),
    updated_at: cleanText(row.updated_at, 40),
    job_status: job ? cleanText(job.status, 20) : null,
    attempt_count: job ? cleanNumber(job.attempt_count) : null,
    max_attempts: job ? cleanNumber(job.max_attempts) : null,
    // Only for a failed document, and never the stored text itself (see friendlyError).
    error: status === "failed" ? friendlyError(job ? job.error_message : null) : null,
    // The database decides (same rule as retry). A missing value means no: the button stays hidden.
    can_retry: status === "failed" && row.can_retry === true,
  };
};

const createKnowledgeListService = ({ db, log = console } = {}) => {
  // Loaded only when needed, so tests never need Supabase credentials
  const getDb = () => db || require("../config/supabase");

  /**
   * @param {Object} input
   * @param {string} input.clinicId - From req.knowledgeClinicId ONLY
   * @param {string|number} [input.limit]  - 1..100 (default 50)
   * @param {string|number} [input.offset] - 0 or more (default 0)
   * @returns {Promise<{ documents: Object[], total: number, limit: number, offset: number }>}
   * @throws {KnowledgeListError} always with a safe message
   */
  const listDocuments = async ({ clinicId, limit, offset } = {}) => {
    if (!clinicId) throw new KnowledgeListError(500, GENERIC_LIST_FAILURE);
    const safeLimit = toBoundedInt(limit, { min: 1, max: MAX_LIMIT, fallback: DEFAULT_LIMIT });
    const safeOffset = toBoundedInt(offset, { min: 0, max: 100000, fallback: 0 });

    let data;
    try {
      const res = await getDb().rpc("list_knowledge_documents", {
        p_clinic_id: clinicId,
        p_limit: safeLimit,
        p_offset: safeOffset,
      });
      if (res.error) {
        log.error(`knowledge list: database refused (${res.error.code || "no code"})`);
        throw new KnowledgeListError(500, GENERIC_LIST_FAILURE);
      }
      data = res.data;
    } catch (err) {
      if (err instanceof KnowledgeListError) throw err;
      log.error(`knowledge list: database call failed (${(err && err.name) || "unknown"})`);
      throw new KnowledgeListError(500, GENERIC_LIST_FAILURE);
    }

    const ok = data && typeof data === "object" && !Array.isArray(data) && Array.isArray(data.documents);
    if (!ok) {
      log.error("knowledge list: unexpected reply from list_knowledge_documents");
      throw new KnowledgeListError(500, GENERIC_LIST_FAILURE);
    }
    const documents = data.documents.filter((row) => row && typeof row === "object" && row.id).map(toPublicDocument);
    return {
      documents,
      total: cleanNumber(data.total) !== null ? data.total : documents.length,
      limit: safeLimit,
      offset: safeOffset,
    };
  };

  /**
   * @param {Object} input
   * @param {string} input.clinicId   - From req.knowledgeClinicId ONLY
   * @param {string} input.documentId - From the URL; validated here
   * @returns {Promise<{ documentId: string, jobId: string }>}
   * @throws {KnowledgeListError} 400 bad id, 404 not in this clinic, 409 not failed or not retryable, 403 clinic not active, 500 otherwise
   */
  const retryDocument = async ({ clinicId, documentId } = {}) => {
    if (!clinicId) throw new KnowledgeListError(500, GENERIC_RETRY_FAILURE, "RETRY_FAILED");
    const id = deleteInternals.normalizeDocumentId(documentId);
    if (!id) throw new KnowledgeListError(400, "Invalid document id.", "INVALID_ID");

    let data;
    try {
      const res = await getDb().rpc("retry_knowledge_document", { p_clinic_id: clinicId, p_document_id: id });
      if (res.error) {
        log.error(`knowledge retry: database refused (${res.error.code || "no code"})`);
        if (res.error.code === "KN004") throw new KnowledgeListError(403, "This clinic is not active.", "CLINIC_INACTIVE");
        throw new KnowledgeListError(500, GENERIC_RETRY_FAILURE, "RETRY_FAILED");
      }
      data = res.data;
    } catch (err) {
      if (err instanceof KnowledgeListError) throw err;
      log.error(`knowledge retry: database call failed (${(err && err.name) || "unknown"})`);
      throw new KnowledgeListError(500, GENERIC_RETRY_FAILURE, "RETRY_FAILED");
    }

    const ok = data && typeof data === "object" && !Array.isArray(data) && typeof data.retried === "boolean";
    if (!ok) {
      log.error("knowledge retry: unexpected reply from retry_knowledge_document");
      throw new KnowledgeListError(500, GENERIC_RETRY_FAILURE, "RETRY_FAILED");
    }
    if (data.retried === false) {
      // Same answer for "no such document" and "another clinic's document"
      if (data.reason === "not_found") throw new KnowledgeListError(404, "Document not found.", "NOT_FOUND");
      if (data.reason === "not_supported") {
        throw new KnowledgeListError(409, "This document cannot be retried. Please delete it and upload it again.", "NOT_RETRYABLE");
      }
      throw new KnowledgeListError(409, "Only a document that failed can be retried.", "NOT_FAILED");
    }
    return { documentId: id, jobId: typeof data.job_id === "string" ? data.job_id : null };
  };

  return { listDocuments, retryDocument };
};

let defaultService = null;
const getDefaultService = () => {
  if (!defaultService) defaultService = createKnowledgeListService();
  return defaultService;
};

module.exports = {
  createKnowledgeListService,
  getDefaultService,
  KnowledgeListError,
  _internals: { toPublicDocument, toBoundedInt, friendlyError, SHOWN_AS_IS, REWORDED, GENERIC_FAILED, TOO_MANY_SECTIONS },
};
