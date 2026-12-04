/**
 * ============================================================
 * FILE: src/services/chunkingService.js
 * PURPOSE: Cleans extracted text and splits it into chunks that are ready
 *          to be turned into embeddings.
 *
 * WHY THIS FILE EXISTS:
 * An embedding model can only read a limited amount of text at once, and a
 * search works best when each piece is about one idea. So a long document
 * (a price list, a policy, a PDF brochure) must be cut into pieces of a
 * sensible size, without cutting sentences in half and without losing text.
 * This file is pure logic: no database, no network, no files. That makes it
 * easy to test, and it works for every business type and language.
 *
 * WHAT THIS FILE DOES:
 *  - cleanText(text)      tidy up raw text (line endings, odd characters, spaces)
 *  - estimateTokens(text) rough size of a text in "tokens"
 *  - chunkText(text)      cut text into chunks: [{ chunk_index, content,
 *                         token_count, metadata: { char_start, char_end, ... } }]
 *
 * HOW IT WORKS:
 *  1. The text is cleaned first. All offsets (char_start / char_end) refer to
 *     the CLEANED text, and every chunk's content is exactly
 *     cleanedText.slice(char_start, char_end). Nothing is rewritten or dropped.
 *  2. The text is cut into small "units": paragraphs -> sentences (a unit is
 *     never longer than the hard maximum; an over-long sentence is split at
 *     spaces, and only as a last resort inside a word).
 *  3. Units are packed into chunks of about 500 estimated tokens (never more
 *     than 700). A chunk prefers to end at a paragraph boundary.
 *  4. OVERLAP (predictable rule): a new chunk starts with the last WHOLE units
 *     of the previous chunk that fit in an 80-token budget. Overlap counts
 *     inside the chunk's size, so it can never push a chunk over the maximum.
 *     If no whole unit fits in the budget, there is no overlap.
 *  5. A tiny last chunk is merged into the previous one, but ONLY if the
 *     merged chunk still respects every limit; otherwise it stays separate.
 *
 * TOKEN ESTIMATE (an estimate, not a real tokenizer):
 *  English/ASCII text: about 4 characters per token.
 *  Non-ASCII text (Hindi, Telugu, Tamil ...): 1 token PER CHARACTER. Indian
 *  scripts need far more tokens per character than English, so counting them
 *  like English would badly undercount. This is deliberately conservative.
 *
 * TWO LIMITS, TWO PURPOSES:
 *  - Token limits (target 500 / max 700) control chunk QUALITY and size.
 *  - The 8,000-byte limit is a hard safety net for the embedding provider's
 *    input limit: a token is always at least one byte, so a chunk of at most
 *    8,000 bytes can never exceed 8,000 tokens, whatever the estimate says.
 *    With the default settings the token limits keep chunks far below this
 *    (at most about 2,800 bytes); the byte limit matters if sizes are
 *    configured larger.
 *
 * CONNECTS TO:
 *  - src/services/documentProcessor.js uses cleanText().
 *  - The background worker (a later batch) calls chunkText() and then adds
 *    embeddings. The output shape matches what the database function
 *    complete_knowledge_job expects (contiguous chunk_index from 0).
 *
 * IMPORTANT SECURITY NOTES:
 *  - Document text is untrusted DATA. This file never interprets it as
 *    instructions, and never logs it.
 *  - The cleaning keeps meaningful characters such as the zero-width joiner
 *    and non-joiner that Indian scripts need; it only removes invisible
 *    control characters.
 * ============================================================
 */

// ─────────────────────────────────────────
// SETTINGS
// These are starting values to evaluate with real documents, not final truths.
// ─────────────────────────────────────────
const DEFAULT_CHUNK_OPTIONS = Object.freeze({
  targetTokens: 500, // aim for about this size
  maxTokens: 700, // HARD maximum (estimated tokens)
  minTokens: 100, // a last chunk with less NEW text than this is merged back if possible
  overlapTokens: 80, // overlap budget between neighbouring chunks
  maxChunkBytes: 8000, // HARD maximum in UTF-8 bytes (provider safety net)
});

const ESTIMATOR_NAME = "ascii/4+nonascii/1";

// Words ending in "." that do NOT end a sentence ("Dr. Reddy", "Rs. 500")
const ABBREVIATIONS = new Set([
  "dr", "mr", "mrs", "ms", "prof", "sr", "jr", "st", "vs", "rs",
  "approx", "dept", "fig", "inc", "ltd",
]);

// ─────────────────────────────────────────
// TEXT CLEANING
// ─────────────────────────────────────────

/**
 * cleanText - Tidies raw extracted text.
 *
 * Does: Unicode NFC normalisation, unified line endings, removes null/control
 * characters, soft hyphens, BOM and zero-width spaces, turns odd spaces and
 * tabs into plain spaces, collapses repeated spaces, trims spaces around line
 * breaks, joins words broken by a hyphen at a line end ("appoint-\nment"), and
 * collapses 3+ blank lines into one blank line.
 * Keeps: zero-width joiner/non-joiner (needed by Indian scripts), paragraph
 * breaks, and all letters, digits and punctuation.
 *
 * @param {string} input - Raw text
 * @returns {string} Cleaned text ("" for empty or non-string input)
 */
const cleanText = (input) => {
  if (typeof input !== "string" || input.length === 0) return "";

  let t = input.normalize("NFC");
  t = t.replace(/\r\n?/g, "\n").replace(/\u2028/g, "\n").replace(/\u2029/g, "\n\n");
  // Control characters (except tab and newline), soft hyphen, BOM, zero-width space
  t = t.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u00AD\uFEFF\u200B]/g, "");
  // Tabs and unusual spaces become a normal space
  t = t.replace(/[\t\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ");
  t = t.replace(/ {2,}/g, " ");
  t = t.replace(/ *\n */g, "\n");
  // "appoint-\nment" -> "appointment" (only letter + hyphen + newline + lowercase letter)
  t = t.replace(/(\p{L})-\n(\p{Ll})/gu, "$1$2");
  t = t.replace(/\n{3,}/g, "\n\n");
  return t.trim();
};

// ─────────────────────────────────────────
// SIZE ESTIMATION
// ─────────────────────────────────────────

/**
 * estimateTokens - Rough token count (see the header for the rule).
 *
 * @param {string} text
 * @returns {number} Estimated tokens (rounded up)
 */
const estimateTokens = (text) => {
  if (typeof text !== "string" || text.length === 0) return 0;
  let ascii = 0;
  let other = 0;
  for (const ch of text) {
    if (ch.charCodeAt(0) < 128) ascii++;
    else other++;
  }
  return Math.ceil(ascii / 4 + other);
};

/**
 * makeMeasure - Builds fast size lookups for any slice of one text.
 * Prefix sums make "how big is text.slice(a, b)?" an O(1) question, and
 * because the estimate is additive the answer is exact for any slice.
 */
const makeMeasure = (text) => {
  const n = text.length;
  const ascii = new Int32Array(n + 1);
  const other = new Int32Array(n + 1);
  const bytes = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) {
    const c = text.charCodeAt(i);
    let a = 0;
    let o = 0;
    let b = 0;
    if (c < 128) {
      a = 1;
      b = 1;
    } else if (c >= 0xdc00 && c <= 0xdfff && i > 0 && text.charCodeAt(i - 1) >= 0xd800 && text.charCodeAt(i - 1) <= 0xdbff) {
      // second half of a surrogate pair: already counted with the first half
    } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < n) {
      o = 1;
      b = 4;
    } else {
      o = 1;
      b = c < 0x800 ? 2 : 3;
    }
    ascii[i + 1] = ascii[i] + a;
    other[i + 1] = other[i] + o;
    bytes[i + 1] = bytes[i] + b;
  }
  return {
    tok: (s, e) => Math.ceil((ascii[e] - ascii[s]) / 4 + (other[e] - other[s])),
    byt: (s, e) => bytes[e] - bytes[s],
  };
};

// ─────────────────────────────────────────
// SPLITTING INTO UNITS
// ─────────────────────────────────────────

const isCombining = (ch) => /[\p{M}\u200C\u200D]/u.test(ch);

/** True if the "." at periodIdx belongs to an abbreviation, initial or number */
const isNonBoundaryPeriod = (text, periodIdx) => {
  let k = periodIdx;
  while (k > 0 && /[\p{L}\p{N}]/u.test(text[k - 1])) k--;
  const word = text.slice(k, periodIdx);
  if (word === "") return false;
  if (/^\d+$/.test(word)) return true; // "1." list numbers, "3.5"
  if (/^[A-Za-z]$/.test(word)) return true; // initials, "e.g."
  return ABBREVIATIONS.has(word.toLowerCase());
};

/** Finds the sentence cut positions inside one paragraph [pS, pE) */
const sentenceCuts = (text, pS, pE) => {
  const cuts = [];
  const para = text.slice(pS, pE);

  // Sentence ends: . ? ! … and the Hindi/Sanskrit danda । ॥ (plus closing quotes/brackets)
  const re = /[.?!\u2026\u0964\u0965]["'\u201D\u2019)\]]*(?=\s)/g;
  let m;
  while ((m = re.exec(para)) !== null) {
    const idx = pS + m.index;
    if (m[0][0] === "." && isNonBoundaryPeriod(text, idx)) continue;
    cuts.push(pS + m.index + m[0].length);
  }

  // Single line breaks: cut after short lines (headings, list items) or before list markers.
  // Long lines are treated as hard-wrapped sentences and NOT cut.
  for (let p = pS; p < pE; p++) {
    if (text[p] !== "\n") continue;
    const lineStart = text.lastIndexOf("\n", p - 1) + 1;
    const prevLen = p - Math.max(lineStart, pS);
    const nextStarts = /^(?:[-*\u2022\u25CF\u25AA\u25E6]\s|\d{1,3}[.)]\s|[a-z]\)\s)/.test(text.slice(p + 1, p + 6));
    if (prevLen < 50 || nextStarts) cuts.push(p);
  }
  return cuts.sort((a, b) => a - b);
};

/**
 * splitOversized - Splits one range that is over the limits into pieces that
 * each fit the target size. Prefers spaces; inside an unbroken run it cuts
 * between characters but never inside a surrogate pair or before a combining
 * mark / joiner (so Indian-script letter clusters stay together).
 */
const splitOversized = (text, s, e, measure, limits) => {
  const pieces = [];
  let pos = s;
  while (pos < e) {
    // largest end such that [pos, end) fits (binary search; size only grows with end)
    let lo = pos + 1;
    let hi = e;
    let best = pos;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (measure.tok(pos, mid) <= limits.targetTokens && measure.byt(pos, mid) <= limits.maxChunkBytes) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (best <= pos) best = pos + 1; // always make progress
    let cut = best;
    if (best < e) {
      // prefer a space in the second half of the piece
      let w = best;
      while (w > pos + (best - pos) / 2 && !/\s/.test(text[w - 1] || "x") && !/\s/.test(text[w] || "x")) w--;
      if (w > pos + (best - pos) / 2 && (/\s/.test(text[w - 1]) || /\s/.test(text[w]))) {
        cut = w;
      } else {
        // no space: cut between characters, but keep clusters and surrogate pairs whole
        while (cut > pos + 1 && (isCombining(text[cut]) || (text.charCodeAt(cut) >= 0xdc00 && text.charCodeAt(cut) <= 0xdfff))) cut--;
      }
    } else {
      cut = e;
    }
    // trim the piece
    let ps = pos;
    let pe = cut;
    while (ps < pe && /\s/.test(text[ps])) ps++;
    while (pe > ps && /\s/.test(text[pe - 1])) pe--;
    if (pe > ps) pieces.push([ps, pe]);
    pos = cut;
    while (pos < e && /\s/.test(text[pos])) pos++;
  }
  return pieces;
};

/**
 * splitIntoUnits - Cuts cleaned text into units (sentences/short lines).
 * Every unit fits the hard limits. `paraEnd` marks the last unit of a paragraph.
 *
 * @returns {{ s: number, e: number, paraEnd: boolean }[]}
 */
const splitIntoUnits = (text, measure, limits) => {
  const units = [];
  const paraRe = /\n{2,}/g;
  const paragraphs = [];
  let start = 0;
  let m;
  while ((m = paraRe.exec(text)) !== null) {
    if (m.index > start) paragraphs.push([start, m.index]);
    start = m.index + m[0].length;
  }
  if (start < text.length) paragraphs.push([start, text.length]);

  for (const [pS, pE] of paragraphs) {
    const cuts = sentenceCuts(text, pS, pE);
    const bounds = [pS, ...cuts, pE];
    const paraUnits = [];
    for (let b = 0; b < bounds.length - 1; b++) {
      let s = bounds[b];
      let e = bounds[b + 1];
      while (s < e && /\s/.test(text[s])) s++;
      while (e > s && /\s/.test(text[e - 1])) e--;
      if (e <= s) continue;
      if (measure.tok(s, e) > limits.maxTokens || measure.byt(s, e) > limits.maxChunkBytes) {
        for (const [ps, pe] of splitOversized(text, s, e, measure, limits)) paraUnits.push({ s: ps, e: pe, paraEnd: false });
      } else {
        paraUnits.push({ s, e, paraEnd: false });
      }
    }
    if (paraUnits.length > 0) {
      paraUnits[paraUnits.length - 1].paraEnd = true;
      units.push(...paraUnits);
    }
  }
  return units;
};

// ─────────────────────────────────────────
// CHUNKING
// ─────────────────────────────────────────

const resolveOptions = (options = {}) => {
  const o = { ...DEFAULT_CHUNK_OPTIONS, ...options };
  for (const [k, v] of Object.entries(o)) {
    if (!Number.isInteger(v) || v < 0 || (k !== "overlapTokens" && v < 1)) {
      throw new TypeError(`chunkText: option "${k}" must be a positive whole number`);
    }
  }
  if (o.maxTokens < o.targetTokens) throw new TypeError("chunkText: maxTokens must be >= targetTokens");
  if (o.overlapTokens >= o.targetTokens) throw new TypeError("chunkText: overlapTokens must be smaller than targetTokens");
  return o;
};

/**
 * chunkText - Splits text into overlapping chunks.
 *
 * @param {string} text - Raw or already-cleaned text (it is cleaned again; cleaning is idempotent)
 * @param {Object} [options] - Override DEFAULT_CHUNK_OPTIONS (mainly for tests)
 * @returns {{ chunk_index: number, content: string, token_count: number,
 *             metadata: { char_start: number, char_end: number, overlap_chars: number, estimator: string } }[]}
 *   chunk_index is contiguous from 0. Offsets refer to cleanText(text).
 *   An empty or whitespace-only text gives [].
 * @throws {TypeError} for invalid options
 */
const chunkText = (text, options) => {
  const limits = resolveOptions(options);
  const cleaned = cleanText(text);
  if (cleaned.length === 0) return [];

  const measure = makeMeasure(cleaned);
  const units = splitIntoUnits(cleaned, measure, limits);
  if (units.length === 0) return [];

  const fits = (i, j, maxTok) =>
    measure.tok(units[i].s, units[j].e) <= maxTok && measure.byt(units[i].s, units[j].e) <= limits.maxChunkBytes;
  const minFill = Math.ceil(limits.targetTokens * 0.6);

  // Each draft: i = first unit (including overlap), n0 = first NEW unit, j = last unit
  const drafts = [];
  let i = 0;
  let n0 = 0;
  for (;;) {
    let j = n0;
    while (j + 1 < units.length && fits(i, j + 1, limits.targetTokens)) j++;
    // Prefer ending at a paragraph boundary if that still gives a reasonably full chunk
    if (j < units.length - 1 && !units[j].paraEnd) {
      for (let k = j; k >= n0; k--) {
        if (units[k].paraEnd && measure.tok(units[i].s, units[k].e) >= minFill) {
          j = k;
          break;
        }
      }
    }
    drafts.push({ i, n0, j });
    if (j >= units.length - 1) break;

    // Next chunk: overlap = last whole units of this chunk that fit the overlap budget
    const next = j + 1;
    let ni = next;
    while (ni - 1 >= i + 1 && measure.tok(units[ni - 1].s, units[j].e) <= limits.overlapTokens) ni--;
    // Overlap must never push the first new unit over the HARD maximum
    while (ni < next && !fits(ni, next, limits.maxTokens)) ni++;
    i = ni;
    n0 = next;
  }

  // Merge a tiny last chunk into the previous one, only if every limit still holds
  if (drafts.length >= 2) {
    const last = drafts[drafts.length - 1];
    const prev = drafts[drafts.length - 2];
    const newTokens = measure.tok(units[last.n0].s, units[last.j].e);
    if (newTokens < limits.minTokens && fits(prev.i, last.j, limits.maxTokens)) {
      prev.j = last.j;
      drafts.pop();
    }
  }

  return drafts.map((d, index) => {
    const start = units[d.i].s;
    const end = units[d.j].e;
    const chunk = {
      chunk_index: index,
      content: cleaned.slice(start, end),
      token_count: measure.tok(start, end),
      metadata: {
        char_start: start,
        char_end: end,
        overlap_chars: d.n0 > d.i ? units[d.n0 - 1].e - start : 0, // characters that repeat the previous chunk
        estimator: ESTIMATOR_NAME,
      },
    };
    // Last line of defence: the hard limits must hold for EVERY chunk
    if (chunk.token_count > limits.maxTokens || measure.byt(start, end) > limits.maxChunkBytes || chunk.content.length === 0) {
      throw new Error("chunkText: internal error, a chunk broke the size limits");
    }
    return chunk;
  });
};

module.exports = {
  cleanText,
  estimateTokens,
  chunkText,
  DEFAULT_CHUNK_OPTIONS,
  // exposed for tests only
  _internals: { makeMeasure, splitIntoUnits },
};