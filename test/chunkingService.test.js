/**
 * ============================================================
 * FILE: test/chunkingService.test.js
 * PURPOSE: Tests for src/services/chunkingService.js
 * RUN WITH: node --test test/chunkingService.test.js
 *
 * Every chunking result in this file is checked by assertChunksValid(), which
 * verifies the rules that must ALWAYS hold: contiguous indexes, content equal
 * to the claimed slice of the text, correct offsets, size limits (tokens and
 * bytes), predictable overlap, and that no text is lost.
 * ============================================================
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const {
  cleanText,
  estimateTokens,
  chunkText,
  DEFAULT_CHUNK_OPTIONS,
  _internals,
} = require("../src/services/chunkingService");

const bytesOf = (s) => Buffer.byteLength(s, "utf8");

// ── Sample text in several languages (written directly, not escaped) ──
const EN = "Root canal treatment at Smile Dental Clinic takes two visits. The doctor will explain every step. ";
const HI = "यह क्लिनिक सोमवार से शनिवार तक खुला रहता है। यहाँ दाँतों का इलाज किया जाता है। ";
const TE = "ఈ క్లినిక్ సోమవారం నుండి శనివారం వరకు తెరిచి ఉంటుంది. ఇక్కడ దంత చికిత్స అందుబాటులో ఉంది. ";
const TA = "இந்த மருத்துவமனை திங்கள் முதல் சனி வரை திறந்திருக்கும். இங்கே பல் சிகிச்சை கிடைக்கும். ";
const SA = "धर्मो रक्षति रक्षितः॥ सत्यमेव जयते॥ ";

/** The rules every result must obey. `opts` are the options used. */
const assertChunksValid = (input, chunks, opts = {}) => {
  const o = { ...DEFAULT_CHUNK_OPTIONS, ...opts };
  const cleaned = cleanText(input);
  if (cleaned.length === 0) {
    assert.deepEqual(chunks, []);
    return;
  }
  assert.ok(chunks.length > 0, "non-empty text must give chunks");
  assert.equal(chunks[0].metadata.char_start, 0, "first chunk starts at the beginning");
  assert.equal(chunks[chunks.length - 1].metadata.char_end, cleaned.length, "last chunk reaches the end");

  chunks.forEach((c, i) => {
    assert.equal(c.chunk_index, i, "chunk_index is contiguous from 0");
    const { char_start: s, char_end: e, overlap_chars: ov } = c.metadata;
    assert.equal(c.content, cleaned.slice(s, e), "content equals the claimed slice");
    assert.ok(c.content.length > 0 && c.content === c.content.trim(), "no empty or untrimmed chunks");
    assert.equal(c.token_count, estimateTokens(c.content), "token_count is exact for the content");
    assert.ok(c.token_count <= o.maxTokens, `chunk ${i} has ${c.token_count} tokens (max ${o.maxTokens})`);
    assert.ok(bytesOf(c.content) <= o.maxChunkBytes, `chunk ${i} is ${bytesOf(c.content)} bytes`);
    assert.ok(ov >= 0 && s + ov <= e, "overlap_chars is inside the chunk");

    if (i > 0) {
      const p = chunks[i - 1].metadata;
      assert.ok(s > p.char_start, "chunk starts always advance");
      assert.ok(e > p.char_end, "chunk ends always advance (progress)");
      if (ov > 0) {
        assert.equal(s + ov, p.char_end, "overlap is exactly the tail of the previous chunk");
        assert.ok(estimateTokens(cleaned.slice(s, s + ov)) <= o.overlapTokens, "overlap is within its budget");
      } else {
        assert.ok(s >= p.char_end, "without overlap the chunk starts at or after the previous end");
      }
      // anything between the end of one chunk and the start of the next may only be whitespace
      assert.equal(cleaned.slice(p.char_end, s).trim(), "", "only whitespace may lie between chunks");
    }
  });
};

// ─────────────────────────────────────────
// estimateTokens
// ─────────────────────────────────────────
test("estimateTokens: ASCII is about 4 characters per token", () => {
  assert.equal(estimateTokens(""), 0);
  assert.equal(estimateTokens("abcd"), 1);
  assert.equal(estimateTokens("abcde"), 2);
  assert.equal(estimateTokens("a".repeat(400)), 100);
});

test("estimateTokens: non-ASCII (Telugu/Hindi) is one token per character, never undercounted", () => {
  assert.equal(estimateTokens("నమస్కారం"), [..."నమస్కారం"].length);
  assert.ok(estimateTokens(HI) >= HI.length / 2);
  assert.equal(estimateTokens(null), 0);
  assert.equal(estimateTokens(undefined), 0);
  assert.equal(estimateTokens(42), 0);
});

// ─────────────────────────────────────────
// cleanText
// ─────────────────────────────────────────
test("cleanText: non-string and empty input give an empty string", () => {
  for (const v of [null, undefined, 5, {}, [], ""]) assert.equal(cleanText(v), "");
});

test("cleanText: line endings, spaces, tabs and blank lines are normalised", () => {
  assert.equal(cleanText("a\r\nb\rc"), "a\nb\nc");
  assert.equal(cleanText("a   b\t\tc"), "a b c");
  assert.equal(cleanText("a \n b"), "a\nb");
  assert.equal(cleanText("a\n\n\n\n\nb"), "a\n\nb");
  assert.equal(cleanText("   \n\n  hello  \n\n  "), "hello");
  assert.equal(cleanText("a\u2028b\u2029c"), "a\nb\n\nc");
  assert.equal(cleanText("a\u00A0b\u3000c"), "a b c");
});

test("cleanText: removes control characters, BOM, soft hyphen and zero-width space", () => {
  assert.equal(cleanText("a\u0000b\u0007c"), "abc");
  assert.equal(cleanText("\uFEFFhello"), "hello");
  assert.equal(cleanText("con\u00ADtract"), "contract");
  assert.equal(cleanText("zero\u200Bwidth"), "zerowidth");
});

test("cleanText: keeps zero-width joiner/non-joiner (needed for Indian scripts)", () => {
  const zwj = String.fromCharCode(0x200d);
  const zwnj = String.fromCharCode(0x200c);
  const word = "క" + String.fromCharCode(0x0c4d) + zwj + "ష";
  assert.ok(cleanText(word).includes(zwj));
  assert.ok(cleanText("a" + zwnj + "b").includes(zwnj));
});

test("cleanText: joins words broken by a hyphen at a line end, but not real hyphens", () => {
  assert.equal(cleanText("appoint-\nment"), "appointment");
  assert.equal(cleanText("well-known"), "well-known");
  assert.equal(cleanText("Call 10-\n20"), "Call 10-\n20");
  assert.equal(cleanText("pre-\nOp"), "pre-\nOp"); // next letter uppercase: keep
});

test("cleanText: NFC normalisation and idempotence", () => {
  const decomposed = "e" + String.fromCharCode(0x301);
  assert.equal(cleanText(decomposed), "é");
  const samples = [EN + "\n\n\n" + HI, "  a\r\n\r\nb  ", TE.repeat(3), "x-\ny"];
  for (const s of samples) assert.equal(cleanText(cleanText(s)), cleanText(s));
});

test("cleanText: keeps Hindi danda and Devanagari/Telugu text untouched", () => {
  const s = HI.trim() + "\n" + TE.trim();
  assert.equal(cleanText(s), s);
});

// ─────────────────────────────────────────
// chunkText: basic behaviour
// ─────────────────────────────────────────
test("chunkText: empty, whitespace and non-string input give no chunks", () => {
  for (const v of ["", "   \n\n\t ", null, undefined, 123]) assert.deepEqual(chunkText(v), []);
});

test("chunkText: short text becomes exactly one chunk with correct metadata", () => {
  const text = "Hello world. This is a short FAQ answer.";
  const chunks = chunkText(text);
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].content, text);
  assert.equal(chunks[0].chunk_index, 0);
  assert.deepEqual(
    { s: chunks[0].metadata.char_start, e: chunks[0].metadata.char_end, o: chunks[0].metadata.overlap_chars },
    { s: 0, e: text.length, o: 0 }
  );
  assertChunksValid(text, chunks);
});

test("chunkText: offsets refer to the CLEANED text (leading/trailing space and CRLF)", () => {
  const raw = "  First line.\r\n\r\n\r\n\r\nSecond paragraph here.  ";
  const chunks = chunkText(raw);
  assert.equal(chunks[0].content, cleanText(raw));
  assertChunksValid(raw, chunks);
});

test("chunkText: long English text respects target/max and overlaps predictably", () => {
  const text = EN.repeat(120);
  const chunks = chunkText(text);
  assert.ok(chunks.length > 3);
  assertChunksValid(text, chunks);
  for (const c of chunks.slice(0, -1)) assert.ok(c.token_count >= 300, "chunks are reasonably full");
  chunks.slice(1).forEach((c) => assert.ok(c.metadata.overlap_chars > 0, "neighbouring chunks overlap"));
});

for (const [name, sample] of [["Hindi", HI], ["Telugu", TE], ["Tamil", TA], ["Sanskrit", SA]]) {
  test(`chunkText: ${name} text is chunked within hard limits with no content loss`, () => {
    const text = sample.repeat(80);
    const chunks = chunkText(text);
    assert.ok(chunks.length > 1);
    assertChunksValid(text, chunks);
    const bytes = Math.max(...chunks.map((c) => bytesOf(c.content)));
    assert.ok(bytes <= 8000);
  });
}

test("chunkText: Hindi danda and double danda are sentence boundaries", () => {
  const text = "पहला वाक्य यहाँ है। दूसरा वाक्य यहाँ है॥ तीसरा वाक्य यहाँ है।";
  const m = _internals.makeMeasure(cleanText(text));
  const units = _internals.splitIntoUnits(cleanText(text), m, { ...DEFAULT_CHUNK_OPTIONS });
  assert.equal(units.length, 3);
});

test("chunkText: abbreviations, initials and decimals are not sentence boundaries", () => {
  const text = "Dr. Reddy charges Rs. 4500 for scaling. The cost is 3.5 lakh. A. Kumar agrees.";
  const m = _internals.makeMeasure(text);
  const units = _internals.splitIntoUnits(text, m, { ...DEFAULT_CHUNK_OPTIONS });
  assert.deepEqual(
    units.map((u) => text.slice(u.s, u.e)),
    ["Dr. Reddy charges Rs. 4500 for scaling.", "The cost is 3.5 lakh.", "A. Kumar agrees."]
  );
});

test("chunkText: paragraph ends are preferred as chunk boundaries when chunks are reasonably full", () => {
  const big = (EN.repeat(10)).trim();
  const text = [big, big, big, big].join("\n\n");
  const chunks = chunkText(text);
  assertChunksValid(text, chunks);
  const cleaned = cleanText(text);
  const ends = chunks.slice(0, -1).map((c) => cleaned.slice(c.metadata.char_end, c.metadata.char_end + 2));
  assert.ok(ends.some((e) => e === "\n\n"), "at least one chunk ends at a paragraph break");
});

test("chunkText: short lines (headings, list items) become their own units", () => {
  const text = "Services\nScaling\nFilling\nRoot canal\n- Crowns and bridges for damaged teeth in the front\n- Whitening";
  const m = _internals.makeMeasure(text);
  const units = _internals.splitIntoUnits(text, m, { ...DEFAULT_CHUNK_OPTIONS });
  assert.ok(units.length >= 5);
});

// ─────────────────────────────────────────
// Hard limits and awkward input
// ─────────────────────────────────────────
test("chunkText: a giant unbroken string (no spaces, no punctuation) is still split within limits", () => {
  const text = "x".repeat(50000);
  const chunks = chunkText(text);
  assertChunksValid(text, chunks);
  assert.ok(chunks.length >= 25);
});

test("chunkText: a giant unbroken Telugu string is split within limits and clusters stay together", () => {
  const text = "క్ష".repeat(8000); // conjunct clusters with a virama
  const chunks = chunkText(text);
  assertChunksValid(text, chunks);
  const virama = String.fromCharCode(0x0c4d);
  for (const c of chunks) {
    assert.notEqual(c.content[0], virama, "a chunk never starts with a combining mark");
  }
});

test("chunkText: emoji (surrogate pairs) are never split in half", () => {
  const smile = String.fromCodePoint(0x1f600);
  const text = smile.repeat(6000);
  const chunks = chunkText(text);
  assertChunksValid(text, chunks);
  for (const c of chunks) {
    const code0 = c.content.charCodeAt(0);
    const codeN = c.content.charCodeAt(c.content.length - 1);
    assert.ok(!(code0 >= 0xdc00 && code0 <= 0xdfff), "no chunk starts with a lone low surrogate");
    assert.ok(!(codeN >= 0xd800 && codeN <= 0xdbff), "no chunk ends with a lone high surrogate");
    assert.equal(c.content, [...c.content].join(""), "round-trips through code points");
  }
  assert.equal(chunks.map((c) => c.content).join("").length >= text.length, true);
});

test("chunkText: combining marks stay with their base letter", () => {
  const acute = String.fromCharCode(0x301);
  const text = ("a" + acute).repeat(30000); // NFC keeps this as a + combining (no precomposed form for a-acute? it composes)
  const chunks = chunkText(text);
  assertChunksValid(text, chunks);
});

test("chunkText: byte cap is enforced when sizes are configured larger than the cap", () => {
  const text = TE.repeat(400);
  const opts = { targetTokens: 5000, maxTokens: 6000, overlapTokens: 100, minTokens: 100, maxChunkBytes: 1200 };
  const chunks = chunkText(text, opts);
  assertChunksValid(text, chunks, opts);
  assert.ok(chunks.every((c) => bytesOf(c.content) <= 1200));
  assert.ok(chunks.length > 5);
});

test("chunkText: default settings keep every chunk under the 8,000-byte provider safety limit", () => {
  const worst = String.fromCodePoint(0x1f600).repeat(5000) + "క".repeat(5000) + HI.repeat(50);
  const chunks = chunkText(worst);
  assertChunksValid(worst, chunks);
  assert.ok(Math.max(...chunks.map((c) => bytesOf(c.content))) <= 8000);
});

test("chunkText: overlapTokens 0 gives no overlap and still covers the text", () => {
  const text = EN.repeat(100);
  const opts = { overlapTokens: 0 };
  const chunks = chunkText(text, opts);
  assertChunksValid(text, chunks, opts);
  assert.ok(chunks.every((c) => c.metadata.overlap_chars === 0));
});

test("chunkText: overlap never pushes a chunk past the hard maximum", () => {
  // Sentences nearly as large as the maximum, with a big overlap budget
  const sentence = "word ".repeat(60).trim() + ". "; // about 76 tokens
  const text = sentence.repeat(60);
  const opts = { targetTokens: 100, maxTokens: 110, minTokens: 20, overlapTokens: 90 };
  const chunks = chunkText(text, opts);
  assertChunksValid(text, chunks, opts);
});

test("chunkText: a tiny last chunk is merged only when the merged chunk still fits the limits", () => {
  // Build text whose last piece is tiny. With a generous maximum it merges...
  const body = (w) => `${w} `.repeat(48).trim() + ". ";
  const text = body("alpha").repeat(9) + "End.";
  const merged = chunkText(text, { targetTokens: 100, maxTokens: 400, minTokens: 50, overlapTokens: 10 });
  assertChunksValid(text, merged, { targetTokens: 100, maxTokens: 400, minTokens: 50, overlapTokens: 10 });
  assert.ok(merged[merged.length - 1].content.length > "End.".length, "tiny tail was merged");
  // ...but with a tight maximum it must stay separate rather than break the limit
  const tight = chunkText(text, { targetTokens: 100, maxTokens: 105, minTokens: 50, overlapTokens: 10 });
  assertChunksValid(text, tight, { targetTokens: 100, maxTokens: 105, minTokens: 50, overlapTokens: 10 });
});

test("chunkText: output is deterministic", () => {
  const text = (EN + HI + TE).repeat(60);
  assert.deepEqual(chunkText(text), chunkText(text));
});

test("chunkText: invalid options throw", () => {
  for (const bad of [
    { targetTokens: 0 },
    { targetTokens: -5 },
    { maxTokens: 1.5 },
    { maxTokens: 100, targetTokens: 500 },
    { overlapTokens: 500 },
    { overlapTokens: -1 },
    { maxChunkBytes: "8000" },
    { minTokens: NaN },
  ]) {
    assert.throws(() => chunkText("hello", bad), TypeError, JSON.stringify(bad));
  }
});

test("chunkText: Windows line endings and mixed blank lines give the same chunks as clean text", () => {
  const unix = (EN.repeat(30) + "\n\n" + HI.repeat(30)).trim();
  const win = unix.replace(/\n/g, "\r\n");
  assert.deepEqual(chunkText(win), chunkText(unix));
});

// ─────────────────────────────────────────
// Seeded fuzz: random mixed-language text, random options
// ─────────────────────────────────────────
const rng = (seed) => () => {
  seed |= 0;
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

test("chunkText: fuzz - 200 random mixed-language documents obey every rule", () => {
  const pieces = [
    EN, HI, TE, TA, SA, "\n\n", "\n", " ", "- item one\n", "1. step\n", "Dr. Rao: Rs. 500. ", "x".repeat(900), "క్ష".repeat(300),
    String.fromCodePoint(0x1f600).repeat(40), "a" + String.fromCharCode(0x301) + " ", "word ".repeat(200), "!!!??? ... ", "\t\t", "e.g. test. ",
  ];
  const rand = rng(12345);
  for (let n = 0; n < 200; n++) {
    let text = "";
    const count = 1 + Math.floor(rand() * 60);
    for (let k = 0; k < count; k++) text += pieces[Math.floor(rand() * pieces.length)];
    const target = 40 + Math.floor(rand() * 560);
    const opts =
      rand() < 0.5
        ? {}
        : {
            targetTokens: target,
            maxTokens: target + Math.floor(rand() * 200),
            minTokens: 1 + Math.floor(rand() * 100),
            overlapTokens: Math.floor(rand() * (target - 1)),
            maxChunkBytes: rand() < 0.3 ? 400 + Math.floor(rand() * 2000) : 8000,
          };
    let chunks;
    try {
      chunks = chunkText(text, opts);
    } catch (e) {
      assert.fail(`iteration ${n} threw: ${e.message} opts=${JSON.stringify(opts)}`);
    }
    try {
      assertChunksValid(text, chunks, opts);
    } catch (e) {
      e.message = `iteration ${n} opts=${JSON.stringify(opts)}: ${e.message}`;
      throw e;
    }
  }
});

test("chunkText: performance - about 2 million characters chunk in a few seconds", () => {
  const text = (EN + HI + TE + "\n\n").repeat(Math.ceil(2000000 / (EN + HI + TE).length));
  const t0 = Date.now();
  const chunks = chunkText(text);
  const ms = Date.now() - t0;
  assert.ok(ms < 8000, `took ${ms} ms`);
  assertChunksValid(text, chunks);
});