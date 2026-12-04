/**
 * ============================================================
 * FILE: src/controllers/knowledgeController.js
 * PURPOSE: HTTP handlers for the knowledge base. (Batch 3: upload only.)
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

const createKnowledgeController = ({ service, audit } = {}) => {
  // Loaded when first needed, so tests can inject fakes and never need Supabase credentials
  const getService = () => service || getDefaultService();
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

  return { uploadDocument };
};

const defaultController = createKnowledgeController();

module.exports = { ...defaultController, createKnowledgeController };