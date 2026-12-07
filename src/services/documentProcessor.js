/**
 * ============================================================
 * FILE: src/services/documentProcessor.js
 * PURPOSE: Safely turns an uploaded file (PDF or TXT) into clean text.
 *
 * WHY THIS FILE EXISTS:
 * Clinics upload price lists, FAQs and brochures. Uploaded files are
 * untrusted: they can be the wrong type, empty, corrupted, huge, scanned
 * images, or built to hang or crash a PDF reader. This file is the single
 * gate every uploaded file goes through, so the rest of the system only ever
 * sees clean text or a clear, safe error.
 *
 * WHAT THIS FILE DOES:
 *  - extractText({ buffer, filename, mimeType }) -> { text, pageCount,
 *      sourceFormat, charCount, warnings }
 *  - Checks the file: size, declared type (MIME + extension must agree) and
 *    the real content (a ".pdf" must really start like a PDF).
 *  - Extracts text from PDF (pdf-parse) and TXT (UTF-8, BOM handled).
 *  - Detects scanned/blank PDFs (error NEEDS_OCR) instead of storing nothing.
 *  - Never truncates silently: too many pages or too much text is an error.
 *
 * HOW PDF PARSING IS KEPT SAFE (see also blockNativeModules below):
 * PDF parsing runs in a separate worker thread (worker_threads). The main
 * server keeps serving other clinics while it works. If parsing takes longer
 * than the time limit the worker is terminated for real (a plain Promise
 * timeout cannot stop a stuck loop; a worker can be killed). The worker also
 * has a memory limit, so a malicious file cannot take the server down.
 * This same file is the worker script (see the bottom of the file).
 *
 * ADDING A NEW FORMAT LATER (for example DOCX):
 * Write one extractor object { id, mimeTypes, extensions, validateContent,
 * extract } and register it with registerExtractor(). Validation, limits,
 * cleaning and error handling are shared and need no change.
 *
 * CONFIGURATION (environment variables, read at call time, all optional):
 *  KNOWLEDGE_MAX_UPLOAD_MB (10)        largest file accepted
 *  KNOWLEDGE_MAX_PDF_PAGES (100)       most pages accepted
 *  KNOWLEDGE_MAX_TEXT_CHARS (2000000)  most extracted characters accepted
 *  KNOWLEDGE_PARSE_TIMEOUT_MS (30000)  PDF parsing time limit
 *  KNOWLEDGE_PARSE_MEMORY_MB (256)     PDF worker memory limit
 * A missing or invalid value falls back to the default (with a warning that
 * names only the variable, never any document data).
 *
 * CONNECTS TO:
 *  - src/services/chunkingService.js (cleanText)
 *  - The upload service and background worker (later batches) call extractText.
 *    Errors carry { code, permanent }: permanent errors must not be retried
 *    (the same file will always fail); non-permanent ones can be.
 *
 * IMPORTANT SECURITY NOTES:
 *  - Error messages are fixed sentences. They never contain document text and
 *    never contain the file name (a file name can hold personal data).
 *  - The worker reports only an error CODE, never the parser's own message.
 *  - This file does not log document content and does not load Supabase.
 * ============================================================
 */

const path = require("path");
const { Worker, isMainThread, parentPort, workerData } = require("worker_threads");
const { cleanText } = require("./chunkingService");

const PDF_WORKER_TASK = "replyo-pdf-extract";
// After the worker has reported, how long it may take to shut down by itself before being terminated
const EXIT_GRACE_MS = 3000;

// ─────────────────────────────────────────
// ERRORS
// ─────────────────────────────────────────

// Fixed, safe messages. Never put file names or document text in here.
const ERROR_MESSAGES = {
  INVALID_INPUT: "No valid file was provided.",
  UNSUPPORTED_TYPE: "This file type is not supported. Please upload a PDF or a plain text (.txt) file.",
  TYPE_MISMATCH: "The file extension and the file type do not match. Please upload a genuine PDF or .txt file.",
  CONTENT_MISMATCH: "The file content does not match its type. Please upload a genuine PDF or .txt file.",
  FILE_TOO_LARGE: "The file is larger than the allowed upload size.",
  EMPTY_FILE: "The file is empty.",
  EMPTY_DOCUMENT: "The file contains no readable text.",
  NEEDS_OCR: "This PDF has no selectable text (it looks scanned). Please upload a text-based PDF or a .txt file.",
  CORRUPT_FILE: "The PDF is damaged or incomplete and cannot be read.",
  ENCRYPTED_PDF: "The PDF is password protected. Please remove the password and upload it again.",
  TOO_MANY_PAGES: "The PDF has more pages than the allowed maximum.",
  TEXT_TOO_LARGE: "The document contains more text than the allowed maximum.",
  UNSUPPORTED_ENCODING: "The text file is not valid UTF-8. Please save it as UTF-8 and upload it again.",
  PARSE_TIMEOUT: "Reading the file took too long and was stopped.",
  PARSE_MEMORY: "The file needs more memory to read than is allowed.",
  PARSE_FAILED: "The file could not be read.",
};

class DocumentProcessingError extends Error {
  /**
   * @param {string} code - One of the keys of ERROR_MESSAGES
   * @param {{ permanent?: boolean }} [opts] - permanent=true: retrying cannot help
   */
  constructor(code, opts = {}) {
    super(ERROR_MESSAGES[code] || ERROR_MESSAGES.PARSE_FAILED);
    this.name = "DocumentProcessingError";
    this.code = ERROR_MESSAGES[code] ? code : "PARSE_FAILED";
    this.permanent = opts.permanent !== undefined ? Boolean(opts.permanent) : true;
  }
}

// ─────────────────────────────────────────
// LIMITS
// ─────────────────────────────────────────

const LIMIT_DEFAULTS = Object.freeze({
  KNOWLEDGE_MAX_UPLOAD_MB: 10,
  KNOWLEDGE_MAX_PDF_PAGES: 100,
  KNOWLEDGE_MAX_TEXT_CHARS: 2000000,
  KNOWLEDGE_PARSE_TIMEOUT_MS: 30000,
  KNOWLEDGE_PARSE_MEMORY_MB: 256,
});

const warnedVars = new Set();
const readPositiveInt = (name) => {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return LIMIT_DEFAULTS[name];
  const n = Number(raw);
  if (Number.isInteger(n) && n > 0) return n;
  if (!warnedVars.has(name)) {
    warnedVars.add(name);
    console.warn(`documentProcessor: ${name} is not a positive whole number; using the default (${LIMIT_DEFAULTS[name]}).`);
  }
  return LIMIT_DEFAULTS[name];
};

/**
 * getProcessorLimits - Current limits (environment first, then overrides).
 *
 * @param {Object} [overrides] - { maxBytes, maxPages, maxChars, timeoutMs, memoryMb }
 * @returns {{ maxBytes: number, maxPages: number, maxChars: number, timeoutMs: number, memoryMb: number }}
 * @throws {TypeError} if an override is not a positive whole number
 */
const getProcessorLimits = (overrides = {}) => {
  const limits = {
    maxBytes: readPositiveInt("KNOWLEDGE_MAX_UPLOAD_MB") * 1024 * 1024,
    maxPages: readPositiveInt("KNOWLEDGE_MAX_PDF_PAGES"),
    maxChars: readPositiveInt("KNOWLEDGE_MAX_TEXT_CHARS"),
    timeoutMs: readPositiveInt("KNOWLEDGE_PARSE_TIMEOUT_MS"),
    memoryMb: readPositiveInt("KNOWLEDGE_PARSE_MEMORY_MB"),
  };
  for (const [k, v] of Object.entries(overrides || {})) {
    if (!(k in limits)) throw new TypeError(`getProcessorLimits: unknown limit "${k}"`);
    if (!Number.isInteger(v) || v < 1) throw new TypeError(`getProcessorLimits: "${k}" must be a positive whole number`);
    limits[k] = v;
  }
  return limits;
};

// ─────────────────────────────────────────
// PDF EXTRACTOR (runs the parser in a worker thread)
// ─────────────────────────────────────────

/**
 * WHY THE NATIVE ADDON IS BLOCKED INSIDE THE WORKER
 * pdf-parse (through pdf.js) tries to load "@napi-rs/canvas", a native addon used
 * ONLY to draw pages as images. We never draw pages, only read text. On Windows
 * with Node 24 that addon crashes the whole process (exit code 0xC0000005) as
 * soon as it is loaded inside a worker thread, which would take down the server.
 * So inside the worker we (1) make that one module refuse to load, and (2) give
 * pdf.js tiny stand-ins for the three browser classes it expects to exist at
 * start-up. Text extraction is identical (checked on many PDFs); drawing pages
 * would not work, and we never do that.
 */
const BLOCKED_NATIVE_MODULES = Object.freeze(["@napi-rs/canvas"]);

const blockNativeModules = (ModuleApi = require("module")) => {
  const original = ModuleApi._load;
  ModuleApi._load = function (request, ...rest) {
    if (BLOCKED_NATIVE_MODULES.includes(request)) {
      const err = new Error("native module disabled in the PDF worker");
      err.code = "MODULE_NOT_FOUND";
      throw err;
    }
    return original.call(this, request, ...rest);
  };
  return () => {
    ModuleApi._load = original;
  };
};

const installRenderingStubs = (target = globalThis) => {
  if (!target.DOMMatrix) {
    target.DOMMatrix = class DOMMatrix {
      constructor(init) {
        const m = Array.isArray(init) && init.length === 6 ? init : [1, 0, 0, 1, 0, 0];
        [this.a, this.b, this.c, this.d, this.e, this.f] = m;
      }
    };
  }
  if (!target.ImageData) target.ImageData = class ImageData {};
  if (!target.Path2D) target.Path2D = class Path2D {};
};

/** Loads pdf-parse inside the worker without the native addon (and without start-up warnings). */
const loadPdfParseSafely = () => {
  blockNativeModules(); // stays blocked for the life of this worker
  installRenderingStubs();
  const { log, warn } = console;
  console.log = () => {};
  console.warn = () => {};
  try {
    return require("pdf-parse");
  } finally {
    console.log = log;
    console.warn = warn;
  }
};

/**
 * Runs inside the worker thread. Reports only codes, never parser messages.
 * Only the parent's fixed messages ever reach callers.
 */
const runPdfWorker = async () => {
  const { data, maxPages, maxChars } = workerData;
  let parser = null;
  let outcome;
  try {
    const { PDFParse } = loadPdfParseSafely();
    parser = new PDFParse({ data });
    const info = await parser.getInfo();
    const total = Number(info && info.total) || 0;
    if (total > maxPages) {
      // Page limit is checked BEFORE any text is extracted
      outcome = { ok: false, code: "TOO_MANY_PAGES" };
    } else {
      const result = await parser.getText({ pageJoiner: "" });
      const text = result && typeof result.text === "string" ? result.text : "";
      // Generous guard only (raw text includes whitespace); the exact check is on cleaned text
      outcome =
        text.length > maxChars * 4
          ? { ok: false, code: "TEXT_TOO_LARGE" }
          : { ok: true, text, pageCount: total };
    }
  } catch (err) {
    const name = err && err.name;
    let code = "PARSE_FAILED";
    if (name === "InvalidPDFException") code = "CORRUPT_FILE";
    else if (name === "PasswordException") code = "ENCRYPTED_PDF";
    outcome = { ok: false, code };
  }
  // Clean up the parser BEFORE reporting. The parent must not stop this worker
  // while pdf.js (and its native canvas addon) is still shutting down.
  if (parser) {
    try {
      await parser.destroy();
    } catch (_) {
      /* nothing useful to do */
    }
  }
  parentPort.postMessage(outcome);
};

/**
 * parsePdfInWorker - Parses a PDF in a worker with a time and memory limit.
 * The worker is always terminated before this function settles.
 *
 * @param {Buffer} buffer
 * @param {Object} limits - from getProcessorLimits()
 * @param {{ workerFile?: string, onWorker?: Function }} [hooks] - test hooks
 * @returns {Promise<{ text: string, pageCount: number }>}
 */
const parsePdfInWorker = (buffer, limits, hooks = {}) =>
  new Promise((resolve, reject) => {
    // Copy into a fresh Uint8Array so it can be transferred (moved, not copied again)
    const data = new Uint8Array(buffer.length);
    data.set(buffer);

    let worker;
    try {
      worker = new Worker(hooks.workerFile || __filename, {
        workerData: { task: PDF_WORKER_TASK, data, maxPages: limits.maxPages, maxChars: limits.maxChars },
        transferList: [data.buffer],
        resourceLimits: { maxOldGenerationSizeMb: limits.memoryMb, maxYoungGenerationSizeMb: 32 },
      });
    } catch (_) {
      reject(new DocumentProcessingError("PARSE_FAILED", { permanent: false }));
      return;
    }
    if (typeof hooks.onWorker === "function") {
      try {
        hooks.onWorker(worker);
      } catch (_) {
        /* test hook problems must not affect processing */
      }
    }

    let settled = false;
    let outcome = null; // the worker's reply, once received
    let timer = null;
    let graceTimer = null;

    // Settle once, and only after the worker has really been terminated
    const finish = (action) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      Promise.resolve()
        .then(() => worker.terminate())
        .catch(() => {})
        .then(action);
    };
    const fail = (code, permanent) => finish(() => reject(new DocumentProcessingError(code, { permanent })));
    const settleWithOutcome = () => {
      if (outcome.ok) finish(() => resolve({ text: outcome.text, pageCount: outcome.pageCount }));
      else fail(outcome.code, true);
    };

    // Overall limit. If a result is already in, we only waited for cleanup: keep the result.
    timer = setTimeout(() => (outcome ? settleWithOutcome() : fail("PARSE_TIMEOUT", true)), limits.timeoutMs);

    worker.once("message", (msg) => {
      if (outcome) return;
      if (msg && msg.ok === true && typeof msg.text === "string") {
        outcome = { ok: true, text: msg.text, pageCount: Number(msg.pageCount) || 0 };
      } else {
        const code = msg && typeof msg.code === "string" && ERROR_MESSAGES[msg.code] ? msg.code : "PARSE_FAILED";
        outcome = { ok: false, code };
      }
      // Let the worker finish and exit on its own; terminate only if it lingers
      graceTimer = setTimeout(settleWithOutcome, EXIT_GRACE_MS);
    });
    worker.once("error", (err) => {
      if (outcome) return; // result already received; the exit handler settles it
      if (err && err.code === "ERR_WORKER_OUT_OF_MEMORY") fail("PARSE_MEMORY", true);
      else fail("PARSE_FAILED", false); // unknown crash: hide its message, allow a retry
    });
    worker.once("exit", () => {
      if (outcome) settleWithOutcome();
      else fail("PARSE_FAILED", false); // exited without a result (for example a crash)
    });
  });

const startsWith = (buf, bytes, offset = 0) => bytes.every((b, i) => buf[offset + i] === b);

const pdfExtractor = {
  id: "pdf",
  mimeTypes: ["application/pdf"],
  extensions: [".pdf"],
  emptyCode: "NEEDS_OCR", // a PDF with pages but no text is most likely a scan
  validateContent(buffer) {
    // A real PDF has "%PDF-" at the start (readers accept it within the first 1024 bytes)
    if (buffer.subarray(0, 1024).indexOf("%PDF-") === -1) {
      throw new DocumentProcessingError("CONTENT_MISMATCH");
    }
  },
  async extract(buffer, ctx) {
    const { text, pageCount } = await parsePdfInWorker(buffer, ctx.limits, ctx.hooks);
    return { text, pageCount };
  },
};

// ─────────────────────────────────────────
// TEXT EXTRACTOR
// ─────────────────────────────────────────

// Starts of well-known binary formats. A ".txt" starting like this is not text.
const BINARY_SIGNATURES = [
  [0x25, 0x50, 0x44, 0x46, 0x2d], // %PDF-
  [0x50, 0x4b, 0x03, 0x04], // zip / docx / xlsx
  [0x89, 0x50, 0x4e, 0x47], // png
  [0x47, 0x49, 0x46, 0x38], // gif
  [0xff, 0xd8, 0xff], // jpeg
  [0xd0, 0xcf, 0x11, 0xe0], // old Office files
  [0x7f, 0x45, 0x4c, 0x46], // executables (ELF)
  [0x4d, 0x5a], // executables (Windows)
];

const textExtractor = {
  id: "text",
  mimeTypes: ["text/plain"],
  extensions: [".txt"],
  emptyCode: "EMPTY_DOCUMENT",
  validateContent(buffer) {
    // UTF-16 files start with a byte-order mark; we only accept UTF-8
    if (startsWith(buffer, [0xff, 0xfe]) || startsWith(buffer, [0xfe, 0xff])) {
      throw new DocumentProcessingError("UNSUPPORTED_ENCODING");
    }
    if (BINARY_SIGNATURES.some((sig) => startsWith(buffer, sig))) {
      throw new DocumentProcessingError("CONTENT_MISMATCH");
    }
    if (buffer.indexOf(0) !== -1) throw new DocumentProcessingError("CONTENT_MISMATCH"); // NUL byte: binary
  },
  async extract(buffer) {
    // Remove a UTF-8 byte-order mark if present
    const body = startsWith(buffer, [0xef, 0xbb, 0xbf]) ? buffer.subarray(3) : buffer;
    try {
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body);
      return { text, pageCount: null };
    } catch (_) {
      throw new DocumentProcessingError("UNSUPPORTED_ENCODING");
    }
  },
};

// ─────────────────────────────────────────
// EXTRACTOR REGISTRY
// ─────────────────────────────────────────

const extractors = [pdfExtractor, textExtractor];

/**
 * registerExtractor - Adds support for a new format (for example DOCX).
 *
 * @param {{ id: string, mimeTypes: string[], extensions: string[], emptyCode?: string,
 *           validateContent: Function, extract: Function }} extractor
 * @throws {TypeError} if the extractor is malformed or clashes with an existing one
 */
const registerExtractor = (extractor) => {
  const ok =
    extractor &&
    typeof extractor.id === "string" &&
    Array.isArray(extractor.mimeTypes) && extractor.mimeTypes.length > 0 &&
    Array.isArray(extractor.extensions) && extractor.extensions.length > 0 &&
    typeof extractor.validateContent === "function" &&
    typeof extractor.extract === "function";
  if (!ok) throw new TypeError("registerExtractor: malformed extractor");
  const clash = extractors.some(
    (e) =>
      e.id === extractor.id ||
      e.mimeTypes.some((m) => extractor.mimeTypes.includes(m)) ||
      e.extensions.some((x) => extractor.extensions.includes(x))
  );
  if (clash) throw new TypeError("registerExtractor: id, MIME type or extension already registered");
  extractors.push({ emptyCode: "EMPTY_DOCUMENT", ...extractor });
};

/** getSupportedFormats - [{ id, mimeTypes, extensions }] for upload validation and UI messages */
const getSupportedFormats = () =>
  extractors.map((e) => ({ id: e.id, mimeTypes: [...e.mimeTypes], extensions: [...e.extensions] }));

// ─────────────────────────────────────────
// MAIN ENTRY POINT
// ─────────────────────────────────────────

const normalizeMime = (mimeType) =>
  typeof mimeType === "string" ? mimeType.split(";")[0].trim().toLowerCase() : "";

/**
 * validateUpload - The cheap checks only: size, declared type (MIME + extension)
 * and the real file content. It does NOT parse the document, so it is fast and
 * safe to call inside an upload request. extractText() calls it first, so both
 * always apply exactly the same rules.
 *
 * @param {Object} file - { buffer, filename, mimeType } (see extractText)
 * @param {Object} [options] - { limits } overrides (see getProcessorLimits)
 * @returns {{ format: string, extractor: Object, limits: Object }} format is e.g. "pdf" or "text"
 * @throws {DocumentProcessingError} with a safe message and a code
 */
const validateUpload = (file, options = {}) => {
  const limits = getProcessorLimits(options.limits);
  const buffer = file && file.buffer;
  if (!Buffer.isBuffer(buffer)) throw new DocumentProcessingError("INVALID_INPUT");

  // 1. Size
  if (buffer.length === 0) throw new DocumentProcessingError("EMPTY_FILE");
  if (buffer.length > limits.maxBytes) throw new DocumentProcessingError("FILE_TOO_LARGE");

  // 2. Declared type: MIME type and extension must BOTH be known and must agree
  const mime = normalizeMime(file.mimeType);
  const ext = typeof file.filename === "string" ? path.extname(file.filename).toLowerCase() : "";
  const byMime = extractors.find((e) => e.mimeTypes.includes(mime));
  const byExt = extractors.find((e) => e.extensions.includes(ext));
  if (!byMime || !byExt) throw new DocumentProcessingError("UNSUPPORTED_TYPE");
  if (byMime !== byExt) throw new DocumentProcessingError("TYPE_MISMATCH");
  const extractor = byMime;

  // 3. Real content (do not trust the declared type)
  extractor.validateContent(buffer);

  return { format: extractor.id, extractor, limits };
};

/**
 * extractText - Validates a file and returns its clean text.
 *
 * @param {Object} file
 * @param {Buffer} file.buffer - The file bytes
 * @param {string} file.filename - Original name (used ONLY for its extension)
 * @param {string} file.mimeType - Declared MIME type
 * @param {Object} [options]
 * @param {Object} [options.limits] - Override limits (see getProcessorLimits)
 * @param {string} [options.workerFile] - TEST ONLY: replacement worker script
 * @param {Function} [options.onWorker] - TEST ONLY: receives the Worker object
 * @returns {Promise<{ text: string, pageCount: number|null, sourceFormat: string,
 *                     charCount: number, warnings: string[] }>}
 * @throws {DocumentProcessingError} with a safe message, a code and `permanent`
 */
const extractText = async (file, options = {}) => {
  // 1-3. Size, declared type and real content
  const { extractor, limits } = validateUpload(file, options);
  const buffer = file.buffer;

  // 4. Extract
  const raw = await extractor.extract(buffer, {
    limits,
    hooks: { workerFile: options.workerFile, onWorker: options.onWorker },
  });

  // 5. Clean, then apply the text rules (never truncate silently)
  const text = cleanText(raw.text);
  if (text.length === 0) throw new DocumentProcessingError(extractor.emptyCode);
  if (text.length > limits.maxChars) throw new DocumentProcessingError("TEXT_TOO_LARGE");

  const warnings = [];
  // Many pages but almost no text: probably a mostly-scanned document
  if (raw.pageCount && raw.pageCount >= 2 && text.length / raw.pageCount < 50) warnings.push("LOW_TEXT_DENSITY");

  return {
    text,
    pageCount: raw.pageCount,
    sourceFormat: extractor.id,
    charCount: text.length,
    warnings,
  };
};

// ─────────────────────────────────────────
// WORKER ENTRY (this file is also the worker script)
// ─────────────────────────────────────────
if (!isMainThread && workerData && workerData.task === PDF_WORKER_TASK) {
  runPdfWorker().catch(() => {
    parentPort.postMessage({ ok: false, code: "PARSE_FAILED" });
  });
}

module.exports = {
  extractText,
  validateUpload,
  DocumentProcessingError,
  getProcessorLimits,
  getSupportedFormats,
  registerExtractor,
  // exposed for tests only
  _workerSafety: { blockNativeModules, installRenderingStubs, BLOCKED_NATIVE_MODULES },
  ERROR_CODES: Object.freeze(Object.keys(ERROR_MESSAGES)),
};