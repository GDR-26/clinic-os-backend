/**
 * ============================================================
 * FILE: src/services/embeddingService.js
 * PURPOSE: Turns text into embedding vectors with the OpenAI API.
 *
 * WHAT IT DOES:
 *  - Sends texts to OpenAI in batches (default 64 per request).
 *  - Identical texts are sent only once (saves money).
 *  - Retries rate limits (429) and server errors (5xx) with a growing pause.
 *  - CHECKS every answer: right count, and every vector has exactly the
 *    configured number of dimensions (1536), made only of finite numbers.
 *  - Uses Node's built-in fetch. No extra package.
 *
 * ERRORS: always EmbeddingError with a SAFE message and a flag:
 *    retryable = true  -> trying the whole job again later may work
 *    retryable = false -> trying again cannot help (bad request, wrong size)
 *  The OpenAI response body is never copied into an error or a log,
 *  because it can echo the document text. The API key is never logged.
 *
 * CONNECTS TO: src/services/knowledgeWorker.js (the only caller)
 * ============================================================
 */

const DEFAULT_MODEL = "text-embedding-3-small";
const DEFAULT_DIMENSIONS = 1536;
const DEFAULT_URL = "https://api.openai.com/v1/embeddings";

const SAFE_MESSAGES = {
  NO_API_KEY: "The embedding service is not configured.",
  AUTH_FAILED: "The embedding service refused the request (check the API key).",
  RATE_LIMITED: "The embedding service is busy. Please try again later.",
  SERVER_ERROR: "The embedding service had a temporary problem.",
  NETWORK: "The embedding service could not be reached.",
  TIMEOUT: "The embedding service took too long to answer.",
  BAD_REQUEST: "The embedding service rejected the text.",
  BAD_RESPONSE: "The embedding service returned an unexpected answer.",
  WRONG_DIMENSIONS: "The embedding service returned vectors of the wrong size.",
  ABORTED: "Embedding was stopped.",
};

class EmbeddingError extends Error {
  constructor(code, retryable) {
    super(SAFE_MESSAGES[code] || SAFE_MESSAGES.BAD_RESPONSE);
    this.name = "EmbeddingError";
    this.code = SAFE_MESSAGES[code] ? code : "BAD_RESPONSE";
    this.retryable = Boolean(retryable);
  }
}

const defaultSleep = (ms, signal) =>
  new Promise((resolve) => {
    if (signal && signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      if (signal) signal.removeEventListener("abort", done);
      clearTimeout(timer);
      resolve();
    }
    if (signal) signal.addEventListener("abort", done, { once: true });
  });

/** "Retry-After: 3" (seconds) -> milliseconds, capped. Anything else -> null. */
const parseRetryAfter = (value, capMs) => {
  if (typeof value !== "string" || !/^\d{1,4}$/.test(value.trim())) return null;
  return Math.min(Number(value) * 1000, capMs);
};

/**
 * createEmbeddingService
 * @param {Object} options
 * @param {string} options.apiKey          - OpenAI key (never logged)
 * @param {string} [options.model]         - default text-embedding-3-small
 * @param {number} [options.dimensions]    - default 1536 (the database column size)
 * @param {Function} [options.fetchImpl]   - default global fetch (tests pass a fake)
 * @param {string} [options.url]
 * @param {number} [options.batchSize]     - texts per request (default 64)
 * @param {number} [options.maxAttempts]   - tries per request (default 4)
 * @param {number} [options.timeoutMs]     - per request (default 60000)
 * @param {number} [options.maxBackoffMs]  - longest pause between tries (default 20000)
 * @param {Function} [options.sleep]       - (ms, signal) => Promise (tests pass a fake)
 */
const createEmbeddingService = ({
  apiKey,
  model = DEFAULT_MODEL,
  dimensions = DEFAULT_DIMENSIONS,
  fetchImpl = globalThis.fetch,
  url = DEFAULT_URL,
  batchSize = 64,
  maxAttempts = 4,
  timeoutMs = 60000,
  maxBackoffMs = 20000,
  sleep = defaultSleep,
} = {}) => {
  if (!Number.isInteger(dimensions) || dimensions < 1) throw new TypeError("embeddingService: dimensions must be a positive whole number");
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 2048) throw new TypeError("embeddingService: batchSize must be 1-2048");
  if (typeof fetchImpl !== "function") throw new TypeError("embeddingService: no fetch available");

  /** One HTTP request for one batch, with retries. Returns an array of vectors in input order. */
  const requestBatch = async (texts, signal) => {
    if (!apiKey) throw new EmbeddingError("NO_API_KEY", false);

    let lastError = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (signal && signal.aborted) throw new EmbeddingError("ABORTED", true);

      // per-request timeout + the caller's abort signal
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort("timeout"), timeoutMs);
      const onAbort = () => controller.abort("stopped");
      if (signal) signal.addEventListener("abort", onAbort, { once: true });

      let waitMs = Math.min(1000 * 2 ** (attempt - 1), maxBackoffMs);
      try {
        let response;
        try {
          response = await fetchImpl(url, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
            body: JSON.stringify({ model, input: texts, dimensions, encoding_format: "float" }),
            signal: controller.signal,
          });
        } catch (_) {
          if (signal && signal.aborted) throw new EmbeddingError("ABORTED", true);
          lastError = new EmbeddingError(controller.signal.reason === "timeout" ? "TIMEOUT" : "NETWORK", true);
          response = null;
        }

        if (response) {
          const status = response.status;
          if (status >= 200 && status < 300) {
            let body;
            try {
              body = await response.json();
            } catch (_) {
              throw new EmbeddingError("BAD_RESPONSE", true);
            }
            return validateResponse(body, texts.length);
          }
          if (status === 429) {
            lastError = new EmbeddingError("RATE_LIMITED", true);
            const hinted = parseRetryAfter(response.headers && response.headers.get && response.headers.get("retry-after"), maxBackoffMs);
            if (hinted !== null) waitMs = hinted;
          } else if (status >= 500) {
            lastError = new EmbeddingError("SERVER_ERROR", true);
          } else if (status === 401 || status === 403) {
            // A wrong key is a setup problem, not the document's fault: retry later, do not fail the document for good.
            throw new EmbeddingError("AUTH_FAILED", true);
          } else if (status === 408 || status === 409) {
            lastError = new EmbeddingError("SERVER_ERROR", true);
          } else {
            throw new EmbeddingError("BAD_REQUEST", false); // 400, 404, 413, 422 ...: this text will never work
          }
        }
      } finally {
        clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
      }

      if (attempt < maxAttempts) await sleep(waitMs, signal);
    }
    throw lastError || new EmbeddingError("SERVER_ERROR", true);
  };

  /** Checks the whole answer. Throws EmbeddingError, never returns bad data. */
  const validateResponse = (body, expectedCount) => {
    const data = body && Array.isArray(body.data) ? body.data : null;
    if (!data || data.length !== expectedCount) throw new EmbeddingError("BAD_RESPONSE", true);
    const vectors = new Array(expectedCount).fill(null);
    for (const item of data) {
      if (!item || !Number.isInteger(item.index) || item.index < 0 || item.index >= expectedCount || vectors[item.index] !== null) {
        throw new EmbeddingError("BAD_RESPONSE", true);
      }
      const v = item.embedding;
      if (!Array.isArray(v)) throw new EmbeddingError("BAD_RESPONSE", true);
      if (v.length !== dimensions) throw new EmbeddingError("WRONG_DIMENSIONS", false);
      for (let i = 0; i < v.length; i++) {
        if (typeof v[i] !== "number" || !Number.isFinite(v[i])) throw new EmbeddingError("BAD_RESPONSE", true);
      }
      vectors[item.index] = v;
    }
    return vectors;
  };

  /**
   * embed - Returns one vector per input text, in the same order.
   * @param {string[]} texts - non-empty strings
   * @param {{ signal?: AbortSignal }} [options]
   */
  const embed = async (texts, { signal } = {}) => {
    if (!Array.isArray(texts) || texts.length === 0) throw new TypeError("embed: texts must be a non-empty array");
    for (const t of texts) {
      if (typeof t !== "string" || t.trim() === "") throw new TypeError("embed: every text must be a non-empty string");
    }
    if (!apiKey) throw new EmbeddingError("NO_API_KEY", false);

    // Identical texts are embedded once
    const unique = [];
    const indexOf = new Map();
    const order = texts.map((t) => {
      if (!indexOf.has(t)) {
        indexOf.set(t, unique.length);
        unique.push(t);
      }
      return indexOf.get(t);
    });

    const vectors = [];
    for (let i = 0; i < unique.length; i += batchSize) {
      const part = await requestBatch(unique.slice(i, i + batchSize), signal);
      for (const v of part) vectors.push(v);
    }
    return order.map((idx) => vectors[idx]);
  };

  return { embed, model, dimensions };
};

/**
 * The real service, configured from the environment.
 * @param {Object} [overrides] - e.g. { maxAttempts: 2, timeoutMs: 10000 } for live search (default: unchanged worker behaviour)
 */
const createEmbeddingServiceFromEnv = (env = process.env, overrides = {}) => {
  const dimensions = env.EMBEDDING_DIMENSIONS ? Number(env.EMBEDDING_DIMENSIONS) : DEFAULT_DIMENSIONS;
  return createEmbeddingService({
    apiKey: env.OPENAI_API_KEY,
    model: env.EMBEDDING_MODEL || DEFAULT_MODEL,
    dimensions,
    url: env.EMBEDDING_API_URL || DEFAULT_URL, // e.g. https://openrouter.ai/api/v1/embeddings
    ...overrides,
  });
};

module.exports = {
  createEmbeddingService,
  createEmbeddingServiceFromEnv,
  EmbeddingError,
  DEFAULT_MODEL,
  DEFAULT_DIMENSIONS,
};