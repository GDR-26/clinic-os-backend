/**
 * ============================================================
 * FILE: src/controllers/knowledgeController.js
 * PURPOSE: HTTP handlers for the knowledge base: upload (Batch 3),
 *          delete (RAG Phase 2, src/services/knowledgeDeleteService.js),
 *          list and retry (RAG Phase 4, src/services/knowledgeListService.js).
 *
 * WHY THIS FILE EXISTS:
 * Controllers turn an HTTP request into a service call and the result into a
 * response, like the other controllers in this project. The real work is in
 * src/services/knowledgeUploadService.js.
 *
 * WHAT THIS FILE DOES (uploadDocument):
 *  - takes the clinic ONLY from req.knowledgeClinicId (set by the
 *    knowledgeClinic middleware); body, query and params are never used for it
 *  - hands the uploaded file (req.file) and the optional "title" to the service
 *  - writes an audit log entry on success
 *  - answers with the document id, job id and processing status
 *
 * IMPORTANT SECURITY NOTES:
 *  - Responses never contain storage paths, Supabase messages or stack traces.
 *    Unexpected errors are logged by NAME only and answered with a generic
 *    message (the shared sendServerError helper is not used here because it
 *    shows error messages outside production).
 *  - The audit entry holds only the document id, source type and size. It does
 *    not contain the file name or any document text.
 * ============================================================
 */

const { sendSuccess, sendError } = require("../utils/response");
const { KnowledgeUploadError, getDefaultService } = require("../services/knowledgeUploadService");
const {
  KnowledgeDeleteError,
  getDefaultService: getDefaultDeleteService,
} = require("../services/knowledgeDeleteService");
const {
  KnowledgeListError,
  getDefaultService: getDefaultListService,
} = require("../services/knowledgeListService");

const createKnowledgeController = ({ service, deleteService, listService, audit } = {}) => {
  // Loaded when first needed, so tests can inject fakes and never need Supabase credentials
  const getService = () => service || getDefaultService();
  const getDeleteService = () => deleteService || getDefaultDeleteService();
  const getListService = () => listService || getDefaultListService();
  const getAudit = () => audit || require("../middleware/audit");

  const uploadDocument = async (req, res) => {
    const file = req.file;
    if (!file || !Buffer.isBuffer(file.buffer)) {
      return sendError(res, "Please attach a PDF or TXT file in the form field named \"file\".", 400);
    }

    try {
      const result = await getService().uploadDocument({
        clinicId: req.knowledgeClinicId, // the ONLY source of the clinic
        userId: req.user.id,
        file: { buffer: file.buffer, originalname: file.originalname, mimetype: file.mimetype },
        title: req.body && req.body.title,
      });

      const { AUDIT_ACTIONS, createAuditLog, getClientIp } = getAudit();
      createAuditLog({
        action: AUDIT_ACTIONS.KNOWLEDGE_CREATED,
        userId: req.user.id,
        clinicId: req.knowledgeClinicId,
        entityType: "knowledge_document",
        entityId: result.documentId,
        details: { source_type: result.sourceType, size_bytes: result.sizeBytes, via: "upload" },
        ipAddress: getClientIp(req),
      });

      return sendSuccess(
        res,
        "Document uploaded. It will be ready to use once processing finishes.",
        {
          document: {
            id: result.documentId,
            title: result.title,
            source_type: result.sourceType,
            status: result.status,
            job_id: result.jobId,
          },
        },
        201
      );
    } catch (err) {
      if (err instanceof KnowledgeUploadError) return sendError(res, err.message, err.status);
      console.error("Knowledge upload failed:", err && err.name);
      return sendError(res, "The document could not be uploaded. Please try again.", 500);
    } finally {
      file.buffer = null; // let the memory go as soon as possible
    }
  };

  /**
   * deleteDocument - DELETE /api/knowledge/documents/:documentId
   * The clinic comes ONLY from req.knowledgeClinicId. The audit entry holds the
   * document id and what happened to the stored file, never a title or text.
   */
  const deleteDocument = async (req, res) => {
    try {
      const result = await getDeleteService().deleteDocument({
        clinicId: req.knowledgeClinicId, // the ONLY source of the clinic
        documentId: req.params.documentId,
      });

      // The delete is permanent and already done: an audit failure must never
      // turn it into an error answer. It is logged (by name only) instead.
      try {
        const { AUDIT_ACTIONS, createAuditLog, getClientIp } = getAudit();
        const pending = createAuditLog({
          action: AUDIT_ACTIONS.KNOWLEDGE_DELETED,
          userId: req.user.id,
          clinicId: req.knowledgeClinicId,
          entityType: "knowledge_document",
          entityId: result.documentId,
          details: { stored_file: result.file }, // never a title or document text
          ipAddress: getClientIp(req),
        });
        if (pending && typeof pending.catch === "function") {
          pending.catch((auditErr) => console.error("Knowledge delete: audit log failed:", auditErr && auditErr.name));
        }
      } catch (auditErr) {
        console.error("Knowledge delete: audit log failed:", auditErr && auditErr.name);
      }

      const message =
        result.file === "queued"
          ? "Document deleted. Its stored file could not be removed yet and is queued for clean-up."
          : "Document deleted.";
      return sendSuccess(res, message, {
        document: { id: result.documentId, deleted: true, stored_file: result.file },
      });
    } catch (err) {
      if (err instanceof KnowledgeDeleteError) return sendError(res, err.message, err.status);
      console.error("Knowledge delete failed:", err && err.name);
      return sendError(res, "The document could not be deleted. Please try again.", 500);
    }
  };

  /**
   * listDocuments - GET /api/knowledge/documents?limit=&offset=
   * The clinic comes ONLY from req.knowledgeClinicId. Read-only: no audit entry.
   */
  const listDocuments = async (req, res) => {
    try {
      const result = await getListService().listDocuments({
        clinicId: req.knowledgeClinicId, // the ONLY source of the clinic
        limit: req.query && req.query.limit,
        offset: req.query && req.query.offset,
      });
      return sendSuccess(res, "Documents loaded.", result);
    } catch (err) {
      if (err instanceof KnowledgeListError) return sendError(res, err.message, err.status);
      console.error("Knowledge list failed:", err && err.name);
      return sendError(res, "The documents could not be loaded. Please try again.", 500);
    }
  };

  /**
   * retryDocument - POST /api/knowledge/documents/:documentId/retry
   * Queues a new processing job for a document whose status is "failed".
   * The audit entry holds only the document id and the new job id.
   */
  const retryDocument = async (req, res) => {
    try {
      const result = await getListService().retryDocument({
        clinicId: req.knowledgeClinicId, // the ONLY source of the clinic
        documentId: req.params.documentId,
      });

      // The job is already queued: an audit failure must not turn that into an error answer.
      try {
        const { AUDIT_ACTIONS, createAuditLog, getClientIp } = getAudit();
        const pending = createAuditLog({
          action: AUDIT_ACTIONS.KNOWLEDGE_REPROCESSED,
          userId: req.user.id,
          clinicId: req.knowledgeClinicId,
          entityType: "knowledge_document",
          entityId: result.documentId,
          details: { via: "retry", job_id: result.jobId },
          ipAddress: getClientIp(req),
        });
        if (pending && typeof pending.catch === "function") {
          pending.catch((auditErr) => console.error("Knowledge retry: audit log failed:", auditErr && auditErr.name));
        }
      } catch (auditErr) {
        console.error("Knowledge retry: audit log failed:", auditErr && auditErr.name);
      }

      return sendSuccess(
        res,
        "Processing restarted. It will be ready to use once processing finishes.",
        { document: { id: result.documentId, status: "processing", job_id: result.jobId } }
      );
    } catch (err) {
      if (err instanceof KnowledgeListError) return sendError(res, err.message, err.status);
      console.error("Knowledge retry failed:", err && err.name);
      return sendError(res, "The document could not be retried. Please try again.", 500);
    }
  };

  return { uploadDocument, deleteDocument, listDocuments, retryDocument };
};

const defaultController = createKnowledgeController();

module.exports = { ...defaultController, createKnowledgeController };
