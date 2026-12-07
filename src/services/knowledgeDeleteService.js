/**
 * ============================================================
 * FILE: src/services/knowledgeDeleteService.js
 * PURPOSE: Deletes ONE knowledge document of ONE clinic, safely.
 *          (RAG Phase 2: secure document deletion.)
 *
 * WHAT THIS FILE DOES (deleteDocument):
 *  1. Checks the document id has the uuid shape. Anything else: 400.
 *  2. Calls the database function delete_knowledge_document(clinic, document).
 *     In ONE transaction it removes the document, its chunks (and embeddings)
 *     and its jobs, but only if the document belongs to THAT clinic. If the
 *     document had a stored PDF, the function also queues the file path in
 *     knowledge_storage_cleanup, so the file is never forgotten.
 *     Answer { deleted: false } = no such document in this clinic: 404.
 *  3. Only AFTER the database delete succeeded: removes the stored file(s)
 *     under "<clinicId>/<documentId>/" in the private bucket (best effort).
 *     If that fails, the document is still deleted (the AI can no longer use
 *     it) and the file stays queued in knowledge_storage_cleanup. The result
 *     then says "queued", never "removed".
 *     (Rare edge case: if listing fails for a TEXT document, the result also
 *     says "queued" although there is no file. Harmless.)
 *
 * WHY THE DATABASE GOES FIRST:
 *  A file without a document is harmless (private, and queued for cleanup).
 *  A document whose file was removed first would be broken.
 *
 * IMPORTANT SECURITY NOTES:
 *  - clinicId comes ONLY from the controller (req.knowledgeClinicId). It is
 *    never read from the request here.
 *  - The storage prefix is built from the validated clinic id and the validated
 *    document id, so it can never point into another clinic's folder.
 *  - Errors carry fixed, safe messages. Logs contain error codes only, never
 *    Supabase messages, paths or document text.
 * ============================================================
 */

const DEFAULT_BUCKET = "knowledge-documents";
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const GENERIC_FAILURE = "The document could not be deleted. Please try again.";

/** An error whose message is safe to show to the user. */
class KnowledgeDeleteError extends Error {
  constructor(status, message, code = "DELETE_FAILED") {
    super(message);
    this.name = "KnowledgeDeleteError";
    this.status = status;
    this.code = code;
  }
}

/** Trims and lower-cases; null unless it has the uuid shape Postgres accepts. */
const normalizeDocumentId = (value) => {
  if (typeof value !== "string") return null;
  const id = value.trim().toLowerCase();
  return UUID_SHAPE.test(id) ? id : null;
};

const createKnowledgeDeleteService = ({
  db,
  bucket = process.env.KNOWLEDGE_STORAGE_BUCKET || DEFAULT_BUCKET,
  log = console,
} = {}) => {
  // Loaded only when needed, so tests never need Supabase credentials
  const getDb = () => db || require("../config/supabase");

  /**
   * Removes every stored file in "<clinicId>/<documentId>/". Never throws.
   * The folder is built ONLY from the trusted clinic id and the validated
   * document id; no path from the client or the database is used.
   * @returns {Promise<"removed"|"none"|"queued">}
   *   removed = files found and removed; none = no files (text document);
   *   queued  = removal failed or could not be checked, the path stays in
   *             knowledge_storage_cleanup for a later clean-up
   */
  const removeStoredFiles = async (clinicId, documentId) => {
    const folder = `${clinicId}/${documentId}`;
    try {
      const store = getDb().storage.from(bucket);
      const { data, error } = await store.list(folder, { limit: 100 });
      if (error || !Array.isArray(data)) {
        log.error(`knowledge delete: listing stored files failed (${(error && (error.statusCode || error.name)) || "bad reply"})`);
        return "queued";
      }
      // Only plain file names directly inside this folder (no "/" or "..")
      const paths = data
        .map((entry) => entry && entry.name)
        .filter((name) => typeof name === "string" && name.length > 0 && !name.includes("/") && name !== "." && name !== "..")
        .map((name) => `${folder}/${name}`);
      if (paths.length === 0) return "none";

      const removed = await store.remove(paths);
      if (removed && removed.error) {
        log.error(`knowledge delete: removing stored files failed (${removed.error.statusCode || removed.error.name || "unknown"})`);
        return "queued";
      }
      return "removed";
    } catch (err) {
      log.error(`knowledge delete: storage call failed (${(err && err.name) || "unknown"})`);
      return "queued";
    }
  };

  /**
   * deleteDocument
   * @param {Object} input
   * @param {string} input.clinicId - From req.knowledgeClinicId ONLY
   * @param {string} input.documentId - From the URL; validated here
   * @returns {Promise<{ documentId: string, file: "removed"|"none"|"queued" }>}
   * @throws {KnowledgeDeleteError} always with a safe message
   */
  const deleteDocument = async ({ clinicId, documentId }) => {
    if (!clinicId) throw new KnowledgeDeleteError(500, GENERIC_FAILURE);
    const id = normalizeDocumentId(documentId);
    if (!id) throw new KnowledgeDeleteError(400, "Invalid document id.", "INVALID_ID");

    let data;
    try {
      const res = await getDb().rpc("delete_knowledge_document", { p_clinic_id: clinicId, p_document_id: id });
      if (res.error) {
        log.error(`knowledge delete: database refused (${res.error.code || "no code"})`);
        throw new KnowledgeDeleteError(500, GENERIC_FAILURE);
      }
      data = res.data;
    } catch (err) {
      if (err instanceof KnowledgeDeleteError) throw err;
      log.error(`knowledge delete: database call failed (${(err && err.name) || "unknown"})`);
      throw new KnowledgeDeleteError(500, GENERIC_FAILURE);
    }

    const ok = data && typeof data === "object" && !Array.isArray(data);
    if (ok && data.deleted === false) {
      // Not in THIS clinic (or never existed). Same answer either way, so nobody
      // can learn whether another clinic has a document with this id.
      throw new KnowledgeDeleteError(404, "Document not found.", "NOT_FOUND");
    }
    if (!ok || data.deleted !== true) {
      log.error("knowledge delete: unexpected reply from delete_knowledge_document");
      throw new KnowledgeDeleteError(500, GENERIC_FAILURE);
    }

    const file = await removeStoredFiles(clinicId, id);
    return { documentId: id, file };
  };

  return { deleteDocument };
};

let defaultService = null;
const getDefaultService = () => {
  if (!defaultService) defaultService = createKnowledgeDeleteService();
  return defaultService;
};

module.exports = {
  createKnowledgeDeleteService,
  getDefaultService,
  KnowledgeDeleteError,
  _internals: { normalizeDocumentId },
};
