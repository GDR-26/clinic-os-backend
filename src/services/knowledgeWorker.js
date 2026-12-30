/**
 * ============================================================
 * FILE: src/services/knowledgeWorker.js
 * PURPOSE: Background worker that turns uploaded knowledge documents into
 *          searchable chunks with embeddings.
 *
 * WHAT IT DOES (one job at a time):
 *   1. claim_knowledge_job            -> the database hands out ONE job and a lease
 *   2. get_knowledge_job_source       -> what to process (text, or the PDF's storage path)
 *   3. PDF: download from the private bucket and check the file's SHA-256;
 *      text: use the stored text and check its SHA-256
 *   4. extractText (PDF only) + chunkTextBySections (one topic per chunk; the heading is
 *      added to the EMBEDDING input only, never to the stored text)
 *   5. chunk count check (KNOWLEDGE_MAX_CHUNKS) BEFORE any paid API call
 *   6. embeddingService.embed         -> OpenAI vectors (1536 numbers each)
 *   7. complete_knowledge_job         -> saves ALL chunks and makes the document
 *                                        'active' in ONE database transaction
 *   Any problem -> fail_knowledge_job (retry later, or fail for good).
 *
 * SECURITY RULES (this is a trusted backend process, not an API):
 *   - Every database call uses the clinic_id of the CLAIMED job. No other source.
 *   - The database answer is cross-checked (same job, clinic and document).
 *   - A stored file must live under "<clinic_id>/<document_id>/" or it is refused
 *     before any download.
 *   - No direct table access: only the approved database functions and Storage.
 *   - Logs and stored error messages contain job ids and fixed sentences only.
 *     Never document text, file names, file paths, API keys or provider messages.
 *
 * RELIABILITY:
 *   - Only ONE job at a time in this process. Two workers can never take the same
 *     job (the database claims with a lease and a unique index).
 *   - A job is "completed" only by complete_knowledge_job, after ALL chunks are saved.
 *   - If the lease is lost (error KN001) the worker abandons the job quietly:
 *     someone else owns it now.
 *   - Graceful stop: no new jobs; the running job gets a grace period; after that
 *     it is cancelled and released for a retry.
 *
 * ENV (all optional except the key when enabled):
 *   RUN_KNOWLEDGE_WORKER=true|false (default false)   KNOWLEDGE_WORKER_POLL_MS (5000)
 *   KNOWLEDGE_JOB_LEASE_SECONDS (600)   KNOWLEDGE_MAX_CHUNKS (500)
 *   KNOWLEDGE_STORAGE_BUCKET   OPENAI_API_KEY   EMBEDDING_MODEL   EMBEDDING_DIMENSIONS (1536)
 *
 * CONNECTS TO: documentProcessor.js, chunkingService.js, embeddingService.js,
 *              src/config/supabase.js, src/index.js (starts and stops it)
 * ============================================================
 */

const crypto = require("crypto");
const os = require("os");
const { talksToTheAi } = require("./aiGuardService");

const REQUIRED_DIMENSIONS = 1536; // the database column is vector(1536); it cannot be changed here
const INLINE_TYPES = new Set(["manual", "faq", "text"]);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_RETRY_DELAY_SECONDS = 900;

// ─────────────────────────────────────────
// CONFIG
// ─────────────────────────────────────────
const clampInt = (raw, fallback, min, max) => {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.floor(n), min), max);
};

const readWorkerConfig = (env = process.env) => ({
  enabled: env.RUN_KNOWLEDGE_WORKER === "true",
  pollMs: clampInt(env.KNOWLEDGE_WORKER_POLL_MS, 5000, 250, 60000),
  leaseSeconds: clampInt(env.KNOWLEDGE_JOB_LEASE_SECONDS, 600, 30, 3600),
  maxChunks: clampInt(env.KNOWLEDGE_MAX_CHUNKS, 500, 1, 5000),
  bucket: env.KNOWLEDGE_STORAGE_BUCKET || "knowledge-documents",
  model: env.EMBEDDING_MODEL || "text-embedding-3-small",
  dimensions: env.EMBEDDING_DIMENSIONS ? Number(env.EMBEDDING_DIMENSIONS) : REQUIRED_DIMENSIONS,
});

// ─────────────────────────────────────────
// ERRORS (all messages are fixed, safe sentences; they are stored in the job row)
// ─────────────────────────────────────────
/** A problem with a known outcome: retry later (permanent=false) or fail for good (permanent=true). */
class ProcessingFailure extends Error {
  constructor(code, message, permanent) {
    super(message);
    this.name = "ProcessingFailure";
    this.code = code;
    this.permanent = Boolean(permanent);
  }
}
/** The lease is gone (KN001) or the worker is leaving: do not touch the job any more. */
class Abandon extends Error {
  constructor(reason) {
    super(reason);
    this.name = "Abandon";
    this.reason = reason;
  }
}

const FAIL = {
  SOURCE_INVALID: (why) => new ProcessingFailure(why || "SOURCE_INVALID", "The document source could not be read.", true),
  FILE_MISSING: () => new ProcessingFailure("FILE_MISSING", "The stored file could not be found.", true),
  FILE_CHANGED: () => new ProcessingFailure("FILE_CHANGED", "The stored file does not match the uploaded file.", true),
  FILE_TOO_LARGE: () => new ProcessingFailure("FILE_TOO_LARGE", "The stored file is larger than the allowed size.", true),
  EMPTY_TEXT: () => new ProcessingFailure("EMPTY_TEXT", "No readable text was found in the document.", true),
  CHUNKING: () => new ProcessingFailure("CHUNKING_FAILED", "The document text could not be split into sections.", true),
  TALKS_TO_AI: () => new ProcessingFailure("TALKS_TO_AI", "The document contains a sentence that gives orders to the AI. Remove it and upload the document again.", true),
  TOO_MANY_CHUNKS: (n, max) =>
    new ProcessingFailure("TOO_MANY_CHUNKS", `The document is too large to process (${n} sections; the maximum is ${max}). Please split it into smaller documents.`, true),
  STORAGE_TEMP: () => new ProcessingFailure("STORAGE_TEMP", "The stored file could not be downloaded. It will be retried.", false),
  DB_TEMP: () => new ProcessingFailure("DB_TEMP", "A temporary database problem occurred. It will be retried.", false),
  DB_REJECTED: () => new ProcessingFailure("DB_REJECTED", "The processed result was rejected by the database.", true),
  STOPPED: () => new ProcessingFailure("STOPPED", "The worker was stopped. The document will be processed again.", false),
  INTERNAL: () => new ProcessingFailure("INTERNAL", "An internal error occurred while processing the document.", false),
};

/** An error from a database function, reduced to its code. Never keeps the database's message. */
class DbCallError extends Error {
  constructor(code) {
    super(`database call failed (${code || "no code"})`);
    this.name = "DbCallError";
    this.code = typeof code === "string" ? code : "";
  }
}

const sha256Hex = (data) => crypto.createHash("sha256").update(data).digest("hex");

// ─────────────────────────────────────────
// THE WORKER
// ─────────────────────────────────────────
/**
 * @param {Object} deps
 * @param {Object} deps.db            - Supabase client (rpc + storage)
 * @param {Object} deps.embedder      - { embed(texts, {signal}) }
 * @param {Function} deps.extractText - documentProcessor.extractText
 * @param {Function} deps.chunkText   - chunkingService.chunkTextBySections (or chunkText); may add `embed_text`
 * @param {Object} [deps.config]      - readWorkerConfig() result (tests override)
 * @param {Object} [deps.log]
 * @param {string} [deps.workerId]
 * @param {number} [deps.shutdownGraceMs] - how long stop() waits for the running job (default 30000)
 * @param {Function} [deps.getMaxBytes]   - () => largest PDF in bytes (default from documentProcessor limits)
 */
const createKnowledgeWorker = ({
  db,
  embedder,
  extractText,
  chunkText,
  config = readWorkerConfig(),
  log = console,
  workerId = `${os.hostname()}-${process.pid}-${crypto.randomBytes(4).toString("hex")}`.slice(0, 100),
  shutdownGraceMs = 30000,
  getMaxBytes = () => require("./documentProcessor").getProcessorLimits().maxBytes,
} = {}) => {
  let running = false; // a job is being processed right now
  let stopping = false;
  let loopPromise = null;
  let abortController = new AbortController();
  let wakeSleeper = null;

  const short = (id) => String(id).slice(0, 8);

  // ── database helper: returns data, or throws DbCallError with ONLY the code ──
  const callDb = async (name, args) => {
    let result;
    try {
      result = await db.rpc(name, args);
    } catch (_) {
      throw new DbCallError("");
    }
    if (!result || result.error) throw new DbCallError(result && result.error && result.error.code);
    return result.data;
  };

  /** Turns a database error into Abandon / ProcessingFailure. */
  const classifyDb = (err) => {
    if (err instanceof DbCallError) {
      if (err.code === "KN001") return new Abandon("lease_lost");
      if (["KN002", "KN005", "KN006", "KN007"].includes(err.code)) return FAIL.DB_REJECTED();
    }
    return FAIL.DB_TEMP();
  };

  const throwIfStopped = () => {
    if (abortController.signal.aborted) throw FAIL.STOPPED();
  };

  // ── 1. claim ──
  const claim = async () => {
    const data = await callDb("claim_knowledge_job", { p_worker_id: workerId, p_lease_seconds: config.leaseSeconds });
    const row = Array.isArray(data) ? data[0] : data;
    return row && typeof row === "object" && row.id ? row : null;
  };

  /** The claimed row must be ours, valid and still leased. Otherwise we touch nothing. */
  const claimLooksValid = (job) =>
    UUID_PATTERN.test(String(job.id)) &&
    UUID_PATTERN.test(String(job.clinic_id)) &&
    UUID_PATTERN.test(String(job.document_id)) &&
    job.status === "processing" &&
    job.locked_by === workerId &&
    typeof job.lease_expires_at === "string" &&
    Date.parse(job.lease_expires_at) > Date.now();

  // ── 2. source ──
  const loadSource = async (job) => {
    let src;
    try {
      src = await callDb("get_knowledge_job_source", { p_job_id: job.id, p_worker_id: workerId, p_clinic_id: job.clinic_id });
    } catch (e) {
      throw classifyDb(e);
    }
    // The answer must be about THIS job, THIS clinic and THIS document
    if (
      !src || typeof src !== "object" ||
      src.job_id !== job.id || src.clinic_id !== job.clinic_id || src.document_id !== job.document_id ||
      typeof src.content_hash !== "string" || !/^[0-9a-f]{64}$/.test(src.content_hash) ||
      (job.pending_content_hash && job.pending_content_hash !== src.content_hash)
    ) {
      throw FAIL.SOURCE_INVALID("CROSS_CHECK_FAILED");
    }
    const inline = INLINE_TYPES.has(src.source_type);
    if (!inline && src.source_type !== "pdf") throw FAIL.SOURCE_INVALID("UNSUPPORTED_SOURCE");
    if (inline && (typeof src.content !== "string" || src.content.trim() === "")) throw FAIL.SOURCE_INVALID();
    return { src, inline };
  };

  // ── 3. text of the document ──
  const downloadPdf = async (job, src) => {
    const path = src.storage_path;
    const folder = `${job.clinic_id}/${job.document_id}/`;
    if (
      typeof path !== "string" || !path.startsWith(folder) || path.length === folder.length ||
      path.includes("..") || path.includes("\\") || /[\u0000-\u001f]/.test(path)
    ) {
      throw FAIL.SOURCE_INVALID("PATH_REFUSED");
    }
    let result;
    try {
      result = await db.storage.from(config.bucket).download(path);
    } catch (_) {
      throw FAIL.STORAGE_TEMP();
    }
    if (!result || result.error || !result.data) {
      const e = (result && result.error) || {};
      const missing = String(e.statusCode || e.status || "") === "404" || /not.?found/i.test(String(e.message || ""));
      throw missing ? FAIL.FILE_MISSING() : FAIL.STORAGE_TEMP();
    }
    const maxBytes = getMaxBytes();
    if (typeof result.data.size === "number" && result.data.size > maxBytes) throw FAIL.FILE_TOO_LARGE();
    let buffer;
    try {
      buffer = Buffer.from(await result.data.arrayBuffer());
    } catch (_) {
      throw FAIL.STORAGE_TEMP();
    }
    if (buffer.length > maxBytes) throw FAIL.FILE_TOO_LARGE();
    // The file must be exactly the one that was uploaded for this document
    if (sha256Hex(buffer) !== src.content_hash) throw FAIL.FILE_CHANGED();
    return buffer;
  };

  const getText = async (job, src, inline) => {
    if (inline) {
      if (sha256Hex(Buffer.from(src.content, "utf8")) !== src.content_hash) throw FAIL.SOURCE_INVALID("TEXT_HASH_MISMATCH");
      return { text: src.content, storedContent: src.content };
    }
    const buffer = await downloadPdf(job, src);
    throwIfStopped();
    try {
      const extracted = await extractText({ buffer, filename: "source.pdf", mimeType: "application/pdf" });
      return { text: extracted.text, storedContent: extracted.text };
    } catch (e) {
      // DocumentProcessingError: safe message + permanent flag
      if (e && e.name === "DocumentProcessingError") throw new ProcessingFailure(e.code || "EXTRACTION_FAILED", e.message, e.permanent !== false);
      throw FAIL.INTERNAL();
    }
  };

  // ── 4-5. chunks (with the size check BEFORE any paid call) ──
  const makeChunks = (text) => {
    let chunks;
    try {
      chunks = chunkText(text);
    } catch (_) {
      throw FAIL.CHUNKING();
    }
    if (!Array.isArray(chunks)) throw FAIL.CHUNKING();
    if (chunks.length === 0) throw FAIL.EMPTY_TEXT();
    if (chunks.length > config.maxChunks) throw FAIL.TOO_MANY_CHUNKS(chunks.length, config.maxChunks);
    return chunks;
  };

  // ── 6. embeddings ──
  const makeEmbeddings = async (chunks) => {
    let vectors;
    try {
      // embed_text = section heading + content (set by chunkTextBySections); plain chunkers only give content
      vectors = await embedder.embed(chunks.map((c) => (typeof c.embed_text === "string" && c.embed_text ? c.embed_text : c.content)), { signal: abortController.signal });
    } catch (e) {
      if (abortController.signal.aborted) throw FAIL.STOPPED();
      if (e && e.name === "EmbeddingError") throw new ProcessingFailure(e.code, e.message, !e.retryable);
      throw FAIL.INTERNAL();
    }
    // Defence in depth: never send a wrong-sized vector to the database
    if (
      !Array.isArray(vectors) || vectors.length !== chunks.length ||
      vectors.some((v) => !Array.isArray(v) || v.length !== REQUIRED_DIMENSIONS)
    ) {
      throw new ProcessingFailure("WRONG_DIMENSIONS", "The embedding service returned vectors of the wrong size.", true);
    }
    return vectors;
  };

  // ── 7. complete ──
  const complete = async (job, src, storedContent, chunks, vectors) => {
    const payload = chunks.map((c, i) => ({
      chunk_index: c.chunk_index,
      content: c.content,
      token_count: c.token_count,
      metadata: c.metadata || {},
      embedding: vectors[i],
      source_hash: src.content_hash,
    }));
    try {
      return await callDb("complete_knowledge_job", {
        p_job_id: job.id,
        p_worker_id: workerId,
        p_clinic_id: job.clinic_id,
        p_content: storedContent,
        p_content_hash: src.content_hash,
        p_chunks: payload,
        p_embedding_model: config.model,
      });
    } catch (e) {
      throw classifyDb(e);
    }
  };

  // ── failure reporting ──
  const retryDelaySeconds = (job) => {
    const attempt = Number.isInteger(job.attempt_count) && job.attempt_count > 0 ? job.attempt_count : 1;
    return Math.min(60 * 2 ** (attempt - 1), MAX_RETRY_DELAY_SECONDS);
  };

  const reportFailure = async (job, failure) => {
    try {
      await callDb("fail_knowledge_job", {
        p_job_id: job.id,
        p_worker_id: workerId,
        p_clinic_id: job.clinic_id,
        p_error: failure.message,
        p_permanent: failure.permanent,
        p_retry_delay_seconds: failure.code === "STOPPED" ? 0 : retryDelaySeconds(job),
      });
      return failure.permanent ? "failed" : "retry_scheduled";
    } catch (e) {
      // KN001: the lease is gone, someone else owns the job. Anything else: the lease will expire and the job is claimed again.
      log.error(`knowledge worker: could not record the failure of job ${short(job.id)} (${e.code || "no code"})`);
      return e && e.code === "KN001" ? "lease_lost" : "failure_not_recorded";
    }
  };

  // ── the whole life of one claimed job ──
  const processJob = async (job) => {
    if (!claimLooksValid(job)) {
      log.error("knowledge worker: a claimed job did not pass the safety check and was left alone");
      return { status: "invalid_claim" };
    }
    try {
      throwIfStopped();
      const { src, inline } = await loadSource(job);
      const { text, storedContent } = await getText(job, src, inline);
      if (talksToTheAi(text)) throw FAIL.TALKS_TO_AI(); // before any paid call; nothing of it is stored as a section
      throwIfStopped();
      const chunks = makeChunks(text);
      const vectors = await makeEmbeddings(chunks);
      throwIfStopped();
      const result = await complete(job, src, storedContent, chunks, vectors);
      if (result && result.applied === false) {
        log.log(`knowledge worker: job ${short(job.id)} was already superseded by a newer version`);
        return { status: "superseded" };
      }
      log.log(`knowledge worker: job ${short(job.id)} completed (${chunks.length} chunks)`);
      return { status: "completed", chunks: chunks.length };
    } catch (e) {
      if (e instanceof Abandon) {
        log.warn(`knowledge worker: job ${short(job.id)} abandoned (${e.reason})`);
        return { status: "abandoned", reason: e.reason };
      }
      const failure = e instanceof ProcessingFailure ? e : FAIL.INTERNAL();
      log.warn(`knowledge worker: job ${short(job.id)} problem (${failure.code}, ${failure.permanent ? "permanent" : "will retry"})`);
      const recorded = await reportFailure(job, failure);
      return { status: recorded === "lease_lost" ? "abandoned" : recorded, code: failure.code };
    }
  };

  /** Claims and processes at most ONE job. Never runs two jobs at the same time. */
  const runOnce = async () => {
    if (running) return { status: "busy" };
    running = true;
    try {
      const job = await claim();
      if (!job) return { status: "idle" };
      const outcome = await processJob(job);
      return { status: "processed", outcome };
    } finally {
      running = false;
    }
  };

  // ── the loop ──
  const sleep = (ms) =>
    new Promise((resolve) => {
      const timer = setTimeout(done, ms);
      function done() {
        clearTimeout(timer);
        wakeSleeper = null;
        resolve();
      }
      wakeSleeper = done;
    });

  const loop = async () => {
    let failures = 0;
    while (!stopping) {
      let result;
      try {
        result = await runOnce();
        failures = 0;
      } catch (e) {
        failures += 1;
        log.error(`knowledge worker: could not look for jobs (${(e && e.code) || "error"})`);
        result = { status: "error" };
      }
      if (stopping) break;
      if (result.status === "processed") continue; // there may be more work: look again straight away
      const wait = result.status === "error" ? Math.min(config.pollMs * 2 ** Math.min(failures, 5), 60000) : config.pollMs;
      await sleep(wait);
    }
  };

  const start = () => {
    if (loopPromise) return;
    stopping = false;
    abortController = new AbortController();
    log.log(`knowledge worker: started (poll ${config.pollMs} ms, one job at a time)`);
    loopPromise = loop().finally(() => {
      loopPromise = null;
    });
  };

  /** Stop taking jobs; give the running job `graceMs`; then cancel it and release it for a retry. */
  const stop = async ({ graceMs = shutdownGraceMs } = {}) => {
    stopping = true;
    if (wakeSleeper) wakeSleeper();
    const pending = loopPromise;
    if (!pending) return { clean: true };
    const timedOut = Symbol("timeout");
    // Wait for the loop to end, but give up after `ms`. The timer is always cleared.
    const finishedWithin = async (ms) => {
      let timer;
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve(timedOut), ms);
      });
      try {
        return (await Promise.race([pending, timeout])) !== timedOut;
      } finally {
        clearTimeout(timer);
      }
    };
    if (await finishedWithin(graceMs)) {
      log.log("knowledge worker: stopped");
      return { clean: true };
    }
    abortController.abort(); // cancels the OpenAI call; the job is released for a retry
    const released = await finishedWithin(10000);
    log.warn("knowledge worker: stopped after cancelling the running job");
    return { clean: false, released };
  };

  return { start, stop, runOnce, isRunning: () => Boolean(loopPromise), workerId };
};

// ─────────────────────────────────────────
// STARTING FROM src/index.js
// ─────────────────────────────────────────
/**
 * Starts the worker ONLY when RUN_KNOWLEDGE_WORKER=true. Returns the worker, or null.
 * Never throws: a configuration problem is logged and the web server keeps running.
 * @param {Object} [env]
 * @param {Object} [overrides] - tests: { db, embedder, extractText, chunkText, log, ... }
 */
const startKnowledgeWorkerIfEnabled = (env = process.env, overrides = {}) => {
  const log = overrides.log || console;
  const config = readWorkerConfig(env);
  if (!config.enabled) return null; // disabled: nothing is loaded, nothing is started

  if (!env.OPENAI_API_KEY && !overrides.embedder) {
    log.error("knowledge worker: NOT started (OPENAI_API_KEY is missing)");
    return null;
  }
  if (config.dimensions !== REQUIRED_DIMENSIONS) {
    log.error(`knowledge worker: NOT started (EMBEDDING_DIMENSIONS must be ${REQUIRED_DIMENSIONS})`);
    return null;
  }
  try {
    const deps = {
      db: overrides.db || require("../config/supabase"),
      embedder: overrides.embedder || require("./embeddingService").createEmbeddingServiceFromEnv(env),
      extractText: overrides.extractText || require("./documentProcessor").extractText,
      chunkText: overrides.chunkText || require("./chunkingService").chunkTextBySections,
      config,
      log,
    };
    if (overrides.workerId) deps.workerId = overrides.workerId;
    if (overrides.shutdownGraceMs !== undefined) deps.shutdownGraceMs = overrides.shutdownGraceMs;
    const worker = createKnowledgeWorker(deps);
    worker.start();
    return worker;
  } catch (_) {
    log.error("knowledge worker: NOT started (setup failed)");
    return null;
  }
};

module.exports = {
  createKnowledgeWorker,
  startKnowledgeWorkerIfEnabled,
  readWorkerConfig,
  ProcessingFailure,
  REQUIRED_DIMENSIONS,
};