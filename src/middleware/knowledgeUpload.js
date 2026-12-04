/**
 * ============================================================
 * FILE: src/middleware/knowledgeUpload.js
 * PURPOSE: Reads ONE uploaded file from a multipart/form-data request into
 *          memory, with strict limits, and turns upload problems into clear,
 *          safe error responses.
 *
 * WHY THIS FILE EXISTS:
 * multer (the upload library) reports problems as errors. If those reached the
 * global error handler, development mode would print internal messages and the
 * status code would be wrong. This wrapper answers them itself.
 *
 * WHAT THIS FILE DOES:
 *  - Accepts exactly ONE file, in the form field named "file".
 *  - Limit on file size = KNOWLEDGE_MAX_UPLOAD_MB (the same limit the rest of
 *    the knowledge code uses, read through documentProcessor.getProcessorLimits).
 *  - Limits the number and size of other form fields (only an optional
 *    "title" is used; every other field, including any "clinicId", is ignored
 *    by the controller).
 *  - Rejects an obviously oversized request from its Content-Length header
 *    before reading the body.
 *  - Keeps the file in memory (req.file.buffer): nothing is written to the
 *    server's disk, so there is no temporary file to clean up or leak.
 *
 * ROUTE ORDER (see src/routes/knowledge.js): login -> permission/clinic ->
 * rate limit -> THIS middleware -> controller. So nobody who is not allowed
 * to upload can make the server read a large body.
 *
 * IMPORTANT SECURITY NOTES:
 *  - The original file name and MIME type from multer are untrusted. They are
 *    only inputs to validation (documentProcessor.validateUpload).
 *  - Messages here are fixed sentences. No library error text is returned.
 * ============================================================
 */

const multer = require("multer");
const { getProcessorLimits } = require("../services/documentProcessor");
const { sendError } = require("../utils/response");

// Room for multipart boundaries and the small text fields around the file
const MULTIPART_OVERHEAD_BYTES = 64 * 1024;

const handleKnowledgeUpload = (req, res, next) => {
  const { maxBytes } = getProcessorLimits();
  const maxMb = Math.round((maxBytes / (1024 * 1024)) * 10) / 10;
  const tooLarge = () => {
    res.set("Connection", "close");
    return sendError(res, `The file is too large. The maximum size is ${maxMb} MB.`, 413);
  };

  const declaredLength = Number(req.headers["content-length"]);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes + MULTIPART_OVERHEAD_BYTES) return tooLarge();

  const upload = multer({
    storage: multer.memoryStorage(),
    defParamCharset: "utf8", // so non-English file names (Hindi, Telugu ...) are read correctly
    limits: {
      fileSize: maxBytes,
      files: 1,
      fields: 4,
      parts: 6,
      fieldSize: 4096,
      fieldNameSize: 100,
      headerPairs: 20,
    },
  }).single("file");

  upload(req, res, (err) => {
    if (!err) return next();
    if (err instanceof multer.MulterError) {
      if (err.code === "LIMIT_FILE_SIZE") return tooLarge();
      if (err.code === "LIMIT_FILE_COUNT" || err.code === "LIMIT_UNEXPECTED_FILE") {
        return sendError(res, "Please upload exactly one file, in the form field named \"file\".", 400);
      }
    }
    // Malformed multipart body, too many fields, anything else: do not echo the library's message
    return sendError(res, "The upload could not be read. Please check the file and try again.", 400);
  });
};

module.exports = { handleKnowledgeUpload };