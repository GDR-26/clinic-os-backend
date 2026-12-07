/**
 * ============================================================
 * FILE: src/routes/knowledgeInternal.js
 * PURPOSE: Internal knowledge search for n8n.
 *
 * ENDPOINT: POST /api/internal/knowledge/retrieve
 *   Header : x-replyo-internal-key: <N8N_INTERNAL_API_KEY>   (NOT a user login)
 *   Body   : { "clinic_id": "<uuid from /api/internal/whatsapp/resolve-clinic>",
 *              "query": "what are your timings?", "limit": 5 (optional) }
 *   200    : { success, message, data: { count, results: [ {chunk_id, document_id,
 *              document_title, source_type, chunk_index, content, similarity, metadata} ] } }
 *            No match is a normal 200 with count 0.
 *   400 bad clinic_id / query / limit    401 wrong key    403 clinic inactive
 *   404 unknown clinic    429 too many requests    503 search/embedding unavailable
 *
 * The minimum similarity is a SERVER setting. Callers cannot lower it.
 * The route never logs the question text.
 *
 * CONNECTS TO: src/services/retrievalService.js, src/middleware/internalAuth.js,
 *              src/config/rateLimit.js, src/index.js
 * ============================================================
 */

const express = require("express");
const supabase = require("../config/supabase");
const { internalAuth } = require("../middleware/internalAuth");
const { knowledgeRetrieveRateLimiter } = require("../config/rateLimit");
const { createRetrievalService, RetrievalError } = require("../services/retrievalService");
const { createEmbeddingServiceFromEnv } = require("../services/embeddingService");
const { sendSuccess, sendError } = require("../utils/response");

const createKnowledgeInternalRouter = ({
  retrievalService,
  auth = internalAuth,
  limiter = knowledgeRetrieveRateLimiter,
} = {}) => {
  const router = express.Router();
  let service = retrievalService || null;
  // Built on first use so a missing embedding key cannot stop the whole server from starting.
  const getService = () => {
    if (!service) {
      service = createRetrievalService({
        supabase,
        embedder: () => createEmbeddingServiceFromEnv(process.env, { maxAttempts: 2, timeoutMs: 10000 }),
      });
    }
    return service;
  };

  router.post("/retrieve", auth, limiter, async (req, res) => {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    try {
      const data = await getService().retrieve({ clinicId: body.clinic_id, query: body.query, limit: body.limit });
      return sendSuccess(res, "Search complete.", data);
    } catch (err) {
      if (err instanceof RetrievalError) return sendError(res, err.message, err.status);
      console.error("knowledge retrieve: unexpected error", err && err.name);
      return sendError(res, "Internal server error.", 500);
    }
  });

  return router;
};

module.exports = createKnowledgeInternalRouter();
module.exports.createKnowledgeInternalRouter = createKnowledgeInternalRouter;