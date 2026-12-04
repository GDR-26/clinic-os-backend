/**
 * ============================================================
 * FILE: src/services/knowledgeUploadService.js
 * PURPOSE: Takes one uploaded PDF or TXT file, checks it, stores it safely and
 *          creates the knowledge document that the background worker will
 *          process later.
 *
 * WHY THIS FILE EXISTS:
 * The upload route (src/routes/knowledge.js) only deals with HTTP. All the
 * decisions - is this file allowed, where does it go, what happens if one step
 * fails - live here, in one place that can be tested without a real database.
 *
 * WHAT THIS FILE DOES (uploadDocument):
 *  1. Validates the file with documentProcessor.validateUpload(): size, MIME type
 *     AND extension must agree, and the real content must match (a ".pdf" must
 *     really be a PDF). It does NOT parse the document.
 *  2. TXT file: decodes it (UTF-8) and keeps the text INLINE in the database
 *     (source_type 'text'). No file is stored in Storage for TXT: the database
 *     function create_knowledge_document does not allow a storage path for
 *     text documents, and we do not change the database in this batch.
 *  3. PDF file: uploads the original file to the PRIVATE Storage bucket under
 *     a generated path  <clinicId>/<documentId>/source.pdf  (the user's file
 *     name is never used in a path).
 *  4. Calls the database function create_knowledge_document. It creates the
 *     document AND its first processing job in one transaction, so no second
 *     "queue" call is needed (calling queue_knowledge_update now would only
 *     replace that first job with an identical one).
 *  5. If a PDF was stored but the document could not be created, the stored file
 *     is removed so it is not left behind (see "FAILURE HANDLING").
 *
 * FAILURE HANDLING (PDF only, because only PDFs have a stored file):
 *  - The database refused (duplicate, inactive clinic, ...): the file is removed.
 *    If removing it fails too, a row is added to knowledge_storage_cleanup, which
 *    the cleanup worker (a later batch) retries until the file is gone.
 *  - The database answer is UNKNOWN (network error, timeout, or a reply that is
 *    not the expected { document_id, job_id }): the document may already exist. We check. If it exists we report success; if it does not, we
 *    clean up; if we cannot tell, we KEEP the file (a stray file is harmless, a
 *    document whose file was deleted is broken) and report an error.
 *
 * CONNECTS TO:
 *  - src/services/documentProcessor.js  (validateUpload, extractText)
 *  - DB functions: create_knowledge_document; table knowledge_storage_cleanup
 *  - Supabase Storage bucket (default name "knowledge-documents", private)
 *
 * IMPORTANT SECURITY NOTES:
 *  - clinicId is a parameter that ONLY the controller supplies, from
 *    req.knowledgeClinicId. This file never reads it from the request.
 *  - Errors thrown from here (KnowledgeUploadError) carry fixed, safe messages.
 *    They never contain Supabase messages, storage paths, or document text.
 *  - The original file name is stored only as metadata (cleaned of control and
 *    direction-override characters), never as a path.
 * ============================================================
 */

const crypto = require("crypto");
const { validateUpload, extractText, DocumentProcessingError } = require("./documentProcessor");

const DEFAULT_BUCKET = "knowledge-documents";
const MAX_TITLE_CHARS = 200;
const MAX_FILENAME_CHARS = 200;

/** An error whose message is safe to show to the user. */
class KnowledgeUploadError extends Error {
  /**
   * @param {number} status - HTTP status to answer with
   * @param {string} message - Safe message for the user
   * @param {string} [code] - Short machine-readable code
   */
  constructor(status, message, code = "UPLOAD_FAILED") {
    super(message);
    this.name = "KnowledgeUploadError";
    this.status = status;
    this.code = code;
  }
}

const GENERIC_FAILURE = "The document could not be uploaded. Please try again.";

// HTTP status for each document-processing error code (the message comes from DocumentProcessingError)
const PROCESSING_ERROR_STATUS = {
  UNSUPPORTED_TYPE: 415,
  TYPE_MISMATCH: 400,
  CONTENT_MISMATCH: 400,
  EMPTY_FILE: 400,
  EMPTY_DOCUMENT: 400,
  UNSUPPORTED_ENCODING: 400,
  INVALID_INPUT: 400,
  FILE_TOO_LARGE: 413,
  TEXT_TOO_LARGE: 413,
};

const sha256Hex = (data) => crypto.createHash("sha256").update(data).digest("hex");

/**
 * cleanDisplayName - Makes a user-supplied name safe to keep as text:
 * removes control characters and text-direction overrides (which can make a
 * name look like something else), collapses spaces, and limits the length by
 * characters (never cutting a character in half).
 */
const cleanDisplayName = (value, maxChars) => {
  if (typeof value !== "string") return "";
  const cleaned = value
    .normalize("NFC")
    .replace(/[\p{Cc}\u202A-\u202E\u2066-\u2069]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return [...cleaned].slice(0, maxChars).join("").trim();
};

/** Keeps only the last part of a path-like name ("C:\\x\\a.pdf" -> "a.pdf"), cleaned. */
const cleanFileName = (name) => cleanDisplayName(String(name || "").split(/[\\/]/).pop(), MAX_FILENAME_CHARS);

/** Title: the one the admin typed, else the file name without its extension. */
const deriveTitle = (explicitTitle, fileName) => {
  const typed = cleanDisplayName(explicitTitle, MAX_TITLE_CHARS);
  if (typed) return typed;
  const fromFile = cleanDisplayName(fileName.replace(/\.[^.]*$/, ""), MAX_TITLE_CHARS);
  return fromFile || "Untitled document";
};

// A definite database answer carries a Postgres code (23505, KN004, P0001 ...) or PostgREST code (PGRST...).
// Network failures and timeouts do not, so their outcome is UNKNOWN.
const isDefiniteDbError = (error) => {
  const code = error && typeof error.code === "string" ? error.code : "";
  return /^(PGRST\d+|[0-9A-Z]{5})$/.test(code);
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// create_knowledge_document must answer { document_id, job_id }. Anything else (null, {}, wrong id,
// missing or malformed job id, a string, an array ...) means we cannot be sure what happened.
const isValidCreateResponse = (data, documentId) =>
  Boolean(data) &&
  typeof data === "object" &&
  !Array.isArray(data) &&
  data.document_id === documentId &&
  typeof data.job_id === "string" &&
  UUID_PATTERN.test(data.job_id);

const createKnowledgeUploadService = ({
  db,
  bucket = process.env.KNOWLEDGE_STORAGE_BUCKET || DEFAULT_BUCKET,
  newId = crypto.randomUUID,
  log = console,
} = {}) => {
  // The real client is loaded only when needed, so tests never need Supabase credentials
  const getDb = () => db || require("../config/supabase");

  /** Removes a stored file; if that fails, queues it for the cleanup worker. Never throws. */
  const discardStoredFile = async (clinicId, documentId, storagePath) => {
    try {
      const { error } = await getDb().storage.from(bucket).remove([storagePath]);
      if (!error) return "removed";
    } catch (_) {
      /* fall through to the cleanup queue */
    }
    try {
      const { error } = await getDb()
        .from("knowledge_storage_cleanup")
        .insert({ clinic_id: clinicId, document_id: null, storage_path: storagePath });
      if (!error) return "queued";
    } catch (_) {
      /* fall through */
    }
    log.error(`knowledge upload: a stored file could not be removed or queued for cleanup (document ${documentId})`);
    return "failed";
  };

  /** Translates a refused create_knowledge_document call into a safe error for the user. */
  const refusalToUserError = (error) => {
    const code = error && error.code;
    if (code === "23505") {
      return new KnowledgeUploadError(409, "This document has already been uploaded.", "DUPLICATE_CONTENT");
    }
    if (code === "KN004") {
      return new KnowledgeUploadError(403, "This clinic is not active.", "CLINIC_INACTIVE");
    }
    return new KnowledgeUploadError(500, GENERIC_FAILURE, "UPLOAD_FAILED");
  };

  /**
   * uploadDocument
   *
   * @param {Object} input
   * @param {string} input.clinicId - From req.knowledgeClinicId ONLY
   * @param {string} input.userId - The logged-in user (created_by)
   * @param {{ buffer: Buffer, originalname: string, mimetype: string }} input.file
   * @param {string} [input.title] - Optional title typed by the admin
   * @returns {Promise<{ documentId: string, jobId: string|null, status: string, sourceType: string, title: string, sizeBytes: number }>}
   * @throws {KnowledgeUploadError} always with a safe message
   */
  const uploadDocument = async ({ clinicId, userId, file, title }) => {
    if (!clinicId || !userId || !file) throw new KnowledgeUploadError(500, GENERIC_FAILURE);

    const declared = { buffer: file.buffer, filename: file.originalname, mimeType: file.mimetype };

    // 1. Validate (cheap checks only; the PDF itself is parsed later by the worker)
    let format;
    let text = null;
    try {
      ({ format } = validateUpload(declared));
      if (format === "text") text = (await extractText(declared)).text; // decoding a TXT is trivial and needed for inline storage
    } catch (err) {
      if (err instanceof DocumentProcessingError) {
        throw new KnowledgeUploadError(PROCESSING_ERROR_STATUS[err.code] || 400, err.message, err.code);
      }
      throw new KnowledgeUploadError(500, GENERIC_FAILURE);
    }
    if (format !== "pdf" && format !== "text") {
      // A format was registered in documentProcessor but this upload API does not handle it yet
      throw new KnowledgeUploadError(415, "This file type is not supported. Please upload a PDF or a plain text (.txt) file.", "UNSUPPORTED_TYPE");
    }

    const documentId = newId();
    const fileName = cleanFileName(file.originalname);
    const sourceType = format === "pdf" ? "pdf" : "text";
    const isPdf = format === "pdf";
    const storagePath = isPdf ? `${clinicId}/${documentId}/source.pdf` : null;
    const contentHash = isPdf ? sha256Hex(file.buffer) : sha256Hex(Buffer.from(text, "utf8"));
    const documentTitle = deriveTitle(title, fileName);
    const metadata = {
      original_filename: fileName,
      original_size_bytes: file.buffer.length,
      uploaded_via: "admin_upload",
    };
    if (!isPdf) metadata.char_count = text.length;

    // 2. PDF: store the original file in the private bucket
    if (isPdf) {
      let uploadError = null;
      try {
        const res = await getDb().storage.from(bucket).upload(storagePath, file.buffer, {
          contentType: "application/pdf",
          upsert: false, // never overwrite an existing object
        });
        uploadError = res && res.error;
      } catch (err) {
        uploadError = err || new Error("upload failed");
      }
      if (uploadError) {
        log.error(`knowledge upload: storing the file failed (${(uploadError && (uploadError.statusCode || uploadError.name)) || "unknown"})`);
        throw new KnowledgeUploadError(502, "The file could not be stored. Please try again.", "STORAGE_FAILED");
      }
    }

    // 3. Create the document and its first job (one database transaction)
    let created = null;
    let failure = null;
    try {
      const { data, error } = await getDb().rpc("create_knowledge_document", {
        p_clinic_id: clinicId,
        p_document_id: documentId,
        p_title: documentTitle,
        p_source_type: sourceType,
        p_storage_path: storagePath,
        p_mime_type: isPdf ? "application/pdf" : "text/plain",
        p_content_hash: contentHash,
        p_content: isPdf ? null : text,
        p_metadata: metadata,
        p_created_by: userId,
      });
      if (error) failure = error;
      else if (!isValidCreateResponse(data, documentId)) {
        // No error but not the expected answer either: treat the outcome as UNKNOWN
        // (no Postgres code), so the existence check below decides what is true.
        failure = { code: "", message: "unexpected response from create_knowledge_document" };
      } else created = data;
    } catch (err) {
      failure = err || new Error("database call failed"); // network problem: outcome unknown
    }

    if (!failure) {
      return {
        documentId,
        jobId: created.job_id,
        status: "processing",
        sourceType,
        title: documentTitle,
        sizeBytes: file.buffer.length,
      };
    }

    // 4. Something went wrong. Never expose the database's message; log only its code.
    log.error(`knowledge upload: creating the document failed (${(failure && failure.code) || "no code"})`);

    if (isDefiniteDbError(failure)) {
      // The database refused: nothing was created, so the stored file is an orphan
      if (isPdf) await discardStoredFile(clinicId, documentId, storagePath);
      throw refusalToUserError(failure);
    }

    // The outcome is UNKNOWN: the document may exist. Check before touching the file.
    let exists = null;
    try {
      // Through a database function: the backend key has no direct access to the knowledge tables.
      const { data, error } = await getDb().rpc("knowledge_document_exists", {
        p_clinic_id: clinicId,
        p_document_id: documentId,
      });
      if (!error && typeof data === "boolean") exists = data;
    } catch (_) {
      /* exists stays null = still unknown */
    }
    if (exists === true) {
      return { documentId, jobId: null, status: "processing", sourceType, title: documentTitle, sizeBytes: file.buffer.length };
    }
    if (exists === false && isPdf) await discardStoredFile(clinicId, documentId, storagePath);
    // exists === null: keep the file on purpose (see header)
    throw new KnowledgeUploadError(500, GENERIC_FAILURE);
  };

  return { uploadDocument };
};

let defaultService = null;
/** The real service (real Supabase client), created the first time it is needed. */
const getDefaultService = () => {
  if (!defaultService) defaultService = createKnowledgeUploadService();
  return defaultService;
};

module.exports = {
  createKnowledgeUploadService,
  getDefaultService,
  KnowledgeUploadError,
  DEFAULT_BUCKET,
  // exposed for tests only
  _internals: { cleanDisplayName, cleanFileName, deriveTitle, sha256Hex, isDefiniteDbError, isValidCreateResponse },
};