/**
 * ============================================================
 * FILE: src/services/retrievalService.js
 * PURPOSE: Finds the knowledge chunks that best answer a patient's question.
 *
 * WHAT IT DOES (for ONE clinic, chosen by the caller, never by the text):
 *   1. Validates clinic id (UUID), question text (1..500 chars) and result limit.
 *   2. Checks in the backend that the clinic exists and is 'active'.
 *   3. Turns the question into a vector (embeddingService, 2 tries, 10 s).
 *   4. Calls the database function search_knowledge_chunks, which independently
 *      enforces clinic / document / chunk isolation and the active-only rules.
 *   5. Re-checks the answer (shape, finite similarity numbers) and returns ONLY
 *      safe fields. No storage paths, hashes, file names or clinic ids.
 *
 * NO DIRECT TABLE ACCESS: the knowledge tables are locked. The only table read
 * is `clinics` (same as the existing resolve-clinic route). Everything else is
 * the database function.
 *
 * LOGGING: error codes and clinic ids only. The question text, the vector and
 * provider messages are never logged.
 *
 * ENV (all optional):
 *   KNOWLEDGE_SEARCH_DEFAULT_LIMIT=5   KNOWLEDGE_SEARCH_MAX_LIMIT=10
 *   KNOWLEDGE_MIN_SIMILARITY=0.25 (experimental starting value; tune with real questions)
 *   KNOWLEDGE_MAX_QUERY_CHARS=500
 *
 * CONNECTS TO: src/routes/knowledgeInternal.js, src/services/embeddingService.js,
 *              database function public.search_knowledge_chunks (v6 migration)
 * ============================================================
 */

const { EmbeddingError } = require("./embeddingService");
const { talksToTheAi } = require("./aiGuardService");

const REQUIRED_DIMENSIONS = 1536;
const DB_HARD_MAX_LIMIT = 20; // the database function clamps to 20 as well
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class RetrievalError extends Error {
  /** @param {string} code  @param {number} status  @param {string} message - safe, user-facing */
  constructor(code, status, message) {
    super(message);
    this.name = "RetrievalError";
    this.code = code;
    this.status = status;
  }
}

const readInt = (raw, fallback, min, max, name, warn) => {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    warn(`retrieval: ${name} is invalid (need a whole number ${min}-${max}); using ${fallback}`);
    return fallback;
  }
  return n;
};

/** Reads and VALIDATES the settings. A bad value never reaches the database: it falls back to the default. */
const readSearchConfig = (env = process.env, warn = console.warn) => {
  const maxLimit = readInt(env.KNOWLEDGE_SEARCH_MAX_LIMIT, 10, 1, DB_HARD_MAX_LIMIT, "KNOWLEDGE_SEARCH_MAX_LIMIT", warn);
  const defaultLimit = Math.min(readInt(env.KNOWLEDGE_SEARCH_DEFAULT_LIMIT, 5, 1, DB_HARD_MAX_LIMIT, "KNOWLEDGE_SEARCH_DEFAULT_LIMIT", warn), maxLimit);
  const maxQueryChars = readInt(env.KNOWLEDGE_MAX_QUERY_CHARS, 500, 1, 2000, "KNOWLEDGE_MAX_QUERY_CHARS", warn);

  let minSimilarity = 0.25;
  const raw = env.KNOWLEDGE_MIN_SIMILARITY;
  if (raw !== undefined && raw !== null && String(raw).trim() !== "") {
    const n = Number(raw); // Number("NaN") is NaN, Number("Infinity") is Infinity: both rejected below
    if (Number.isFinite(n) && n >= 0 && n <= 1) minSimilarity = n;
    else warn("retrieval: KNOWLEDGE_MIN_SIMILARITY is invalid (need a number from 0 to 1); using 0.25");
  }
  return { defaultLimit, maxLimit, maxQueryChars, minSimilarity };
};

/**
 * @param {Object} deps
 * @param {Object} deps.supabase   - service-role client (needs .from("clinics") and .rpc)
 * @param {Function|Object} deps.embedder - { embed(texts), dimensions } or a function returning one (built on first use)
 * @param {Object} [deps.config]   - from readSearchConfig
 * @param {Object} [deps.logger]
 */
const createRetrievalService = ({ supabase, embedder, config = readSearchConfig(), logger = console } = {}) => {
  if (!supabase) throw new TypeError("retrievalService: supabase is required");
  let embedderInstance = typeof embedder === "function" ? null : embedder;

  const getEmbedder = () => {
    if (embedderInstance) return embedderInstance;
    try {
      embedderInstance = embedder();
    } catch (_) {
      throw new RetrievalError("SEARCH_UNAVAILABLE", 503, "Knowledge search is temporarily unavailable.");
    }
    return embedderInstance;
  };

  const validate = ({ clinicId, query, limit }) => {
    if (typeof clinicId !== "string" || !UUID_RE.test(clinicId)) {
      throw new RetrievalError("INVALID_CLINIC", 400, "A valid clinic_id is required.");
    }
    if (typeof query !== "string") throw new RetrievalError("INVALID_QUERY", 400, "A question text is required.");
    const text = query.replace(/\s+/g, " ").trim();
    if (text.length === 0) throw new RetrievalError("INVALID_QUERY", 400, "A question text is required.");
    if (text.length > config.maxQueryChars) {
      throw new RetrievalError("QUERY_TOO_LONG", 400, `The question must be at most ${config.maxQueryChars} characters.`);
    }
    let n = config.defaultLimit;
    if (limit !== undefined && limit !== null) {
      if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > config.maxLimit) {
        throw new RetrievalError("INVALID_LIMIT", 400, `limit must be a whole number from 1 to ${config.maxLimit}.`);
      }
      n = limit;
    }
    return { clinicId: clinicId.toLowerCase(), text, limit: n };
  };

  const requireActiveClinic = async (clinicId) => {
    let result;
    try {
      result = await supabase.from("clinics").select("id, status").eq("id", clinicId).maybeSingle();
    } catch (_) {
      throw new RetrievalError("DB_ERROR", 500, "Internal server error.");
    }
    if (result.error) {
      logger.error("retrieval: clinic lookup failed", result.error.code || "unknown");
      throw new RetrievalError("DB_ERROR", 500, "Internal server error.");
    }
    if (!result.data) throw new RetrievalError("CLINIC_NOT_FOUND", 404, "Clinic not found.");
    if (result.data.status !== "active") throw new RetrievalError("CLINIC_INACTIVE", 403, "Clinic is not active.");
  };

  const embedQuery = async (text) => {
    const service = getEmbedder();
    if (service.dimensions !== REQUIRED_DIMENSIONS) {
      logger.error("retrieval: embedding dimensions must be 1536");
      throw new RetrievalError("SEARCH_UNAVAILABLE", 503, "Knowledge search is temporarily unavailable.");
    }
    try {
      const vectors = await service.embed([text]);
      const v = vectors && vectors[0];
      if (!Array.isArray(v) || v.length !== REQUIRED_DIMENSIONS || !v.every((x) => typeof x === "number" && Number.isFinite(x))) {
        throw new EmbeddingError("BAD_RESPONSE", true);
      }
      return v;
    } catch (err) {
      if (err instanceof RetrievalError) throw err;
      const code = err instanceof EmbeddingError ? err.code : "UNEXPECTED";
      logger.error("retrieval: embedding failed", code); // code only: never the text
      if (code === "BAD_REQUEST") throw new RetrievalError("QUERY_REJECTED", 400, "The question could not be processed.");
      throw new RetrievalError("SEARCH_UNAVAILABLE", 503, "Knowledge search is temporarily unavailable.");
    }
  };

  const shapeRow = (row) => {
    if (!row || typeof row !== "object") return null;
    const sim = row.similarity;
    if (typeof sim !== "number" || !Number.isFinite(sim)) return null;
    if (typeof row.chunk_id !== "string" || typeof row.document_id !== "string" || typeof row.content !== "string") return null;
    const meta = row.metadata && typeof row.metadata === "object" && !Array.isArray(row.metadata) ? row.metadata : {};
    const safeMeta = {};
    for (const key of ["char_start", "char_end", "page"]) {
      if (Number.isFinite(meta[key])) safeMeta[key] = meta[key];
    }
    return {
      chunk_id: row.chunk_id,
      document_id: row.document_id,
      document_title: typeof row.document_title === "string" ? row.document_title : "",
      source_type: typeof row.source_type === "string" ? row.source_type : "",
      chunk_index: Number.isInteger(row.chunk_index) ? row.chunk_index : 0,
      content: row.content,
      similarity: Math.round(Math.max(0, Math.min(1, sim)) * 10000) / 10000,
      metadata: safeMeta,
    };
  };

  /** @returns {Promise<{count:number, results:Object[]}>} */
  const retrieve = async (input) => {
    const { clinicId, text, limit } = validate(input || {});
    await requireActiveClinic(clinicId);
    const vector = await embedQuery(text);

    let result;
    try {
      result = await supabase.rpc("search_knowledge_chunks", {
        p_clinic_id: clinicId,
        p_query_embedding: `[${vector.join(",")}]`,
        p_match_count: limit,
        p_min_similarity: config.minSimilarity,
      });
    } catch (_) {
      throw new RetrievalError("DB_ERROR", 500, "Internal server error.");
    }
    if (result.error) {
      logger.error("retrieval: search failed", result.error.code || "unknown");
      throw new RetrievalError("DB_ERROR", 500, "Internal server error.");
    }
    if (!Array.isArray(result.data)) {
      logger.error("retrieval: search returned an unexpected shape");
      throw new RetrievalError("DB_ERROR", 500, "Internal server error.");
    }
    const results = [];
    for (const row of result.data) {
      const shaped = shapeRow(row);
      if (!shaped) {
        logger.error("retrieval: a search row failed validation and was dropped");
        continue;
      }
      if (talksToTheAi(`${shaped.document_title}\n${shaped.content}`)) {
        logger.error("retrieval: a section that gives orders to the AI was left out");
        continue;
      }
      results.push(shaped);
      if (results.length >= limit) break;
    }
    return { count: results.length, results };
  };

  return { retrieve };
};

module.exports = { createRetrievalService, readSearchConfig, RetrievalError, UUID_RE };