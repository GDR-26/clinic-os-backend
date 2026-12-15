/**
 * ============================================================
 * FILE: src/routes/knowledge.js
 * BASE PATH: /api/knowledge  (mounted in src/index.js AFTER verifyToken)
 *
 * ENDPOINTS (Batch 3):
 *   POST /api/knowledge/documents/upload   multipart/form-data
 *        field "file"  (required)  one PDF or TXT file
 *        field "title" (optional)  a title for the document
 *        super admins only: add  ?clinicId=<uuid>  to the URL
 *
 *   GET /api/knowledge/documents?limit=&offset=   (RAG Phase 4)
 *        lists the user's clinic's documents with their processing status.
 *        super admins only: add  ?clinicId=<uuid>  to the URL
 *        checks: verifyToken -> knowledgeRateLimiter -> knowledgeClinic("VIEW_KNOWLEDGE")
 *
 *   POST /api/knowledge/documents/:documentId/retry   (RAG Phase 4)
 *        re-runs processing for a document whose status is "failed" (409 otherwise).
 *        super admins only: add  ?clinicId=<uuid>  to the URL
 *        checks: verifyToken -> knowledgeRateLimiter -> knowledgeClinic("MANAGE_KNOWLEDGE")
 *
 *   DELETE /api/knowledge/documents/:documentId   (RAG Phase 2)
 *        deletes one document of the user's clinic: its chunks, jobs and
 *        stored file. 404 if it is not in that clinic.
 *        super admins only: add  ?clinicId=<uuid>  to the URL
 *        checks: verifyToken -> knowledgeRateLimiter -> knowledgeClinic("MANAGE_KNOWLEDGE")
 *
 * ORDER OF CHECKS (each one only runs if the previous passed):
 *   verifyToken (in index.js)           -> who is this?
 *   knowledgeRateLimiter                -> too many knowledge requests?
 *   knowledgeClinic("MANAGE_KNOWLEDGE") -> may they manage knowledge, and for
 *                                          WHICH (active) clinic? sets req.knowledgeClinicId
 *   knowledgeUploadRateLimiter          -> too many uploads this hour?
 *   handleKnowledgeUpload               -> read the file (size limits)
 *   controller.uploadDocument           -> validate, store, create document
 *
 * The factory (createKnowledgeRouter) lets tests plug in fake dependencies.
 * ============================================================
 */

const express = require("express");
const { knowledgeClinic } = require("../middleware/knowledgeClinic");
const { handleKnowledgeUpload } = require("../middleware/knowledgeUpload");
const { knowledgeRateLimiter, knowledgeUploadRateLimiter } = require("../config/rateLimit");
const knowledgeController = require("../controllers/knowledgeController");

const createKnowledgeRouter = ({
  db,
  controller = knowledgeController,
  limiters = { general: knowledgeRateLimiter, upload: knowledgeUploadRateLimiter },
  upload = handleKnowledgeUpload,
} = {}) => {
  const router = express.Router();
  const manageKnowledge = knowledgeClinic("MANAGE_KNOWLEDGE", db ? { db } : undefined);
  const viewKnowledge = knowledgeClinic("VIEW_KNOWLEDGE", db ? { db } : undefined);

  router.use(limiters.general);
  router.post("/documents/upload", manageKnowledge, limiters.upload, upload, controller.uploadDocument);
  router.get("/documents", viewKnowledge, controller.listDocuments);
  router.post("/documents/:documentId/retry", manageKnowledge, controller.retryDocument);
  router.delete("/documents/:documentId", manageKnowledge, controller.deleteDocument);

  return router;
};

module.exports = createKnowledgeRouter();
module.exports.createKnowledgeRouter = createKnowledgeRouter;
