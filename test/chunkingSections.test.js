/**
 * ============================================================
 * FILE: test/chunkingSections.test.js
 * PURPOSE: Tests for chunkTextBySections() in src/services/chunkingService.js
 * RUN WITH: node --test test/chunkingSections.test.js
 *
 * WHY: a chunk that holds 3 to 5 topics matches a question about one topic
 * only weakly (found in the 2026-12-16 WhatsApp test). These tests prove that
 * each heading starts its own chunk, that nothing is lost or rewritten, and
 * that text without headings behaves exactly as before.
 * ============================================================
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  cleanText,
  chunkText,
  chunkTextBySections,
  _internals,
} = require("../src/services/chunkingService");

const { classifyHeadingLine, findSections } = _internals;

// ── helpers ──
const para = (topic, n = 6) =>
  Array.from({ length: n }, (_, i) => `The ${topic} explanation sentence number ${i} gives the patient clear and calm information.`).join(" ");

const doc = (sections) => sections.map(([h, body]) => `${h}\n\n${body}`).join("\n\n");

// The rules that must ALWAYS hold (same idea as chunkingService.test.js)
const assertValid = (text, chunks) => {
  const cleaned = cleanText(text);
  assert.deepEqual(chunks.map((c) => c.chunk_index), chunks.map((_, i) => i), "contiguous chunk_index from 0");
  for (const c of chunks) {
    assert.equal(c.content, cleaned.slice(c.metadata.char_start, c.metadata.char_end), "content is the exact slice");
    assert.ok(c.content.length > 0 && Number.isInteger(c.token_count) && c.token_count > 0);
    assert.equal(typeof c.metadata.overlap_chars, "number");
    assert.equal(typeof c.metadata.estimator, "string");
  }
  // every non-space character of the text is in at least one chunk (nothing lost)
  const covered = new Array(cleaned.length).fill(false);
  for (const c of chunks) for (let i = c.metadata.char_start; i < c.metadata.char_end; i++) covered[i] = true;
  for (let i = 0; i < cleaned.length; i++) if (!covered[i]) assert.ok(/\s/.test(cleaned[i]), `lost text at ${i}`);
};

// ═════════════════════════════════════════
// Heading detection
// ═════════════════════════════════════════
test("S1. headings: ALL CAPS, Title Case, markdown and ALL CAPS with a colon are recognised", () => {
  assert.equal(classifyHeadingLine("DENTAL IMPLANTS").heading, true);
  assert.equal(classifyHeadingLine("Root Canal Treatment").heading, true);
  assert.equal(classifyHeadingLine("## After a filling").heading, true);
  assert.equal(classifyHeadingLine("DENTAL EMERGENCIES: WHEN TO CONTACT US URGENTLY").heading, true);
});

test("S2. NOT headings: sentences, list items, key/value lines, numbers, very long lines", () => {
  assert.equal(classifyHeadingLine("Please arrive ten minutes early.").heading, false);
  assert.equal(classifyHeadingLine("Is the clinic open on Sundays?").heading, false);
  assert.equal(classifyHeadingLine("- Brush twice a day").heading, false);
  assert.equal(classifyHeadingLine("1. Bring your reports").heading, false);
  assert.equal(classifyHeadingLine("Languages: English and Hindi").heading, false);
  assert.equal(classifyHeadingLine("12345 678").heading, false);
  assert.equal(classifyHeadingLine("A".repeat(81)).heading, false);
  assert.equal(classifyHeadingLine("ab").heading, false);
  assert.equal(classifyHeadingLine("a lowercase short line").heading, false);
});

test("S3. a heading needs a blank line before it and body text after it", () => {
  const noBlankBefore = "Intro text here.\nIMPLANTS\n\nBody text.\n\nA\n\nB";
  assert.equal(findSections(cleanText(noBlankBefore)).length, 0, "fewer than 3 valid headings -> no sections");
  const lastLineHeading = `${doc([["ONE", para("one")], ["TWO", para("two")]])}\n\nTHREE`;
  const secs = findSections(cleanText(lastLineHeading));
  assert.equal(secs.length, 0, "a heading with no body after it is not a heading, so only 2 headings remain");
});

// ═════════════════════════════════════════
// Behaviour
// ═════════════════════════════════════════
test("S4. text without headings is chunked EXACTLY like chunkText", () => {
  const plain = Array.from({ length: 40 }, (_, i) => `Plain sentence ${i} about the clinic opening hours and parking.`).join(" ");
  assert.deepEqual(chunkTextBySections(plain), chunkText(plain));
  const twoHeadings = doc([["ONE", para("one")], ["TWO", para("two")]]);
  assert.deepEqual(chunkTextBySections(twoHeadings), chunkText(twoHeadings), "fewer than 3 headings: unchanged");
  assert.deepEqual(chunkTextBySections(""), []);
  assert.deepEqual(chunkTextBySections("   \n\n "), []);
});

test("S5. each section gets its own chunk, starting with its heading; topics are never mixed", () => {
  const text = doc([
    ["ROOT CANAL", para("rootcanal")],
    ["DENTAL IMPLANTS", para("implant")],
    ["BRACES", para("braces")],
    ["WHITENING", para("whitening")],
  ]);
  const chunks = chunkTextBySections(text);
  assertValid(text, chunks);
  assert.equal(chunks.length, 4);
  assert.ok(chunks[0].content.startsWith("ROOT CANAL"));
  assert.ok(chunks[1].content.startsWith("DENTAL IMPLANTS"));
  assert.ok(chunks[1].content.includes("implant") && !/rootcanal|braces|whitening/.test(chunks[1].content));
  assert.ok(chunks[3].content.startsWith("WHITENING") && !/implant/.test(chunks[3].content));
});

test("S6. the old chunker mixes these topics, the new one does not (the bug we are fixing)", () => {
  const text = doc([
    ["DENTURES", para("denture")],
    ["DENTAL IMPLANTS", para("implant")],
    ["BRACES", para("braces")],
    ["WHITENING", para("whitening")],
  ]);
  const old = chunkText(text);
  assert.ok(old.some((c) => /denture/.test(c.content) && /implant/.test(c.content)), "old chunker packs two topics together");
  const fresh = chunkTextBySections(text);
  assert.ok(!fresh.some((c) => /denture/.test(c.content) && /implant/.test(c.content)));
});

test("S7. a long section is split into several chunks; every chunk knows its heading through embed_text", () => {
  const longBody = Array.from({ length: 12 }, (_, i) => para(`long${i}`, 4)).join("\n\n");
  const text = doc([["FIRST TOPIC", para("first")], ["THE LONG TOPIC", longBody], ["LAST TOPIC", para("last")]]);
  const chunks = chunkTextBySections(text);
  assertValid(text, chunks);
  const inLong = chunks.filter((c) => /long\d/.test(c.content));
  assert.ok(inLong.length >= 2, "the long section needs several chunks");
  for (const c of inLong) assert.ok(c.embed_text.startsWith("THE LONG TOPIC"), "every part of the long section starts with its heading for the embedding");
  assert.ok(!chunks.some((c) => /first|last/.test(c.content) && /long\d/.test(c.content)), "no mixing with other sections");
});

test("S8. embed_text equals content when the content already starts with its heading; chunk fields are unchanged", () => {
  const text = doc([["ONE TOPIC", para("one")], ["TWO TOPIC", para("two")], ["THREE TOPIC", para("three")]]);
  const chunks = chunkTextBySections(text);
  for (const c of chunks) assert.equal(c.embed_text, c.content);
  assert.deepEqual(Object.keys(chunks[0].metadata).sort(), ["char_end", "char_start", "estimator", "overlap_chars"], "metadata keys unchanged: nothing new goes to the database");
});

test("S9. a tiny section joins the NEXT section; a tiny last section joins the one before", () => {
  const text = doc([
    ["BIG ONE", para("bigone", 8)],
    ["TINY", "Short note."],
    ["BIG TWO", para("bigtwo", 8)],
    ["TINY END", "Short end note."],
  ]);
  const chunks = chunkTextBySections(text);
  assertValid(text, chunks);
  const tiny = chunks.find((c) => c.content.includes("Short note."));
  assert.ok(tiny.content.includes("TINY") && tiny.content.includes("bigtwo"), "TINY sits with BIG TWO, never alone");
  assert.ok(chunks.every((c) => c.content.trim() !== "TINY"));
  const last = chunks[chunks.length - 1];
  assert.ok(last.content.includes("Short end note."), "tiny last section is kept");
  assert.ok(last.content.includes("bigtwo"), "and it joined the section before it");
});

test("S10. text before the first heading is kept (joined with the first section if tiny)", () => {
  const intro = "Smile Dental guide. This is the document title and a short introduction.";
  const text = `${intro}\n\n${doc([["ONE", para("one")], ["TWO", para("two")], ["THREE", para("three")]])}`;
  const chunks = chunkTextBySections(text);
  assertValid(text, chunks);
  assert.ok(chunks[0].content.startsWith("Smile Dental guide."));
  assert.ok(chunks[0].content.includes("ONE"));
});

test("S11. deterministic, input not changed, works with Windows line endings and a markdown document", () => {
  const md = "# Policies\n\n" + para("policy") + "\n\n## Cancellation\n\n" + para("cancel") + "\n\n## Payment\n\n" + para("pay") + "\n\n## Privacy\n\n" + para("privacy");
  const a = chunkTextBySections(md);
  assert.deepEqual(a, chunkTextBySections(md));
  assertValid(md, a);
  assert.ok(a.some((c) => c.content.startsWith("## Cancellation")));
  const crlf = md.replace(/\n/g, "\r\n");
  assert.deepEqual(chunkTextBySections(crlf).map((c) => c.content), a.map((c) => c.content));
});

test("S12. Hindi text with headings on their own lines is split by section too", () => {
  const hi = (n) => Array.from({ length: n }, () => "यह क्लिनिक सोमवार से शनिवार तक खुला रहता है।").join(" ");
  const text = doc([["दाँतों की सफाई", hi(6)], ["रूट कैनाल", hi(6)], ["इम्प्लांट", hi(6)]]);
  const chunks = chunkTextBySections(text);
  assertValid(text, chunks);
  assert.ok(chunks.length >= 3);
  assert.ok(chunks.some((c) => c.content.startsWith("रूट कैनाल")));
});

test("S13. invalid options still throw (same rules as chunkText)", () => {
  assert.throws(() => chunkTextBySections("a", { targetTokens: 0 }), TypeError);
  assert.throws(() => chunkTextBySections("a", { targetTokens: 900, maxTokens: 700 }), TypeError);
});

test("S14. size limits hold for every chunk, even a huge section", () => {
  const huge = Array.from({ length: 80 }, (_, i) => para(`huge${i}`, 5)).join("\n\n");
  const text = doc([["A TOPIC", para("a")], ["HUGE TOPIC", huge], ["Z TOPIC", para("z")]]);
  const chunks = chunkTextBySections(text);
  assertValid(text, chunks);
  for (const c of chunks) {
    assert.ok(c.token_count <= 700);
    assert.ok(Buffer.byteLength(c.content, "utf8") <= 8000);
    assert.ok(Buffer.byteLength(c.embed_text, "utf8") <= 8300);
  }
});

// ═════════════════════════════════════════
// Two real sample documents (made-up dental clinic texts kept in test/fixtures)
// ═════════════════════════════════════════
const fixture = (name) => fs.readFileSync(path.join(__dirname, "fixtures", name), "utf8");

test("S15. sample treatment guide: the implants healing time is in a chunk about implants only", () => {
  const text = fixture("sample-treatment-guide.txt");
  const chunks = chunkTextBySections(text);
  assertValid(text, chunks);
  const hit = chunks.filter((c) => /three to six months/.test(c.content));
  assert.equal(hit.length, 1);
  assert.ok(hit[0].content.startsWith("DENTAL IMPLANTS"));
  assert.ok(!/DENTURES|BRACES/.test(hit[0].content));
  assert.ok(chunks.length > chunkText(text).length, "more, smaller, single-topic chunks than before");
});

test("S16. sample policies document: the 15-minute late rule and the knocked-out tooth steps are in their own chunks", () => {
  const text = fixture("sample-policies.txt");
  const chunks = chunkTextBySections(text);
  assertValid(text, chunks);
  const late = chunks.find((c) => /more than 15 minutes late/.test(c.content));
  assert.ok(late && /LATE ARRIVAL/.test(late.content) && !/KNOCKED-OUT|PRIVACY/.test(late.content));
  const tooth = chunks.find((c) => /within 30 minutes/.test(c.content));
  assert.ok(tooth && tooth.content.startsWith("KNOCKED-OUT TOOTH"));
});

// ═════════════════════════════════════════
// PDF text (found 2026-12-16): extracted PDF text has NO blank lines, so headings are not
// preceded by a blank line. ALL CAPS headings must still be found.
// ═════════════════════════════════════════
test("S17. PDF-style text (no blank lines): ALL CAPS headings after a sentence end split the sections", () => {
  const oneLine = (topic) => para(topic, 6);
  const pdfLike = ["A short introduction to this document.", "FIRST TOPIC", oneLine("first"), "SECOND TOPIC", oneLine("second"), "THIRD TOPIC", oneLine("third")].join("\n");
  const secs = findSections(cleanText(pdfLike));
  assert.deepEqual(secs.map((s) => s.heading), [null, "FIRST TOPIC", "SECOND TOPIC", "THIRD TOPIC"]);
  const chunks = chunkTextBySections(pdfLike);
  assertValid(pdfLike, chunks);
  assert.ok(chunks.some((c) => c.content.startsWith("SECOND TOPIC") && !/first|third/.test(c.content)));
});

test("S18. PDF-style text: a Title Case line without a blank line before it is NOT a heading, and an ALL CAPS line in the middle of a sentence is not either", () => {
  const text = ["Intro sentence ends here.", "Appointment Policy", para("policy", 4), "More text without a heading", para("more", 4), "Last words here."].join("\n");
  assert.equal(findSections(cleanText(text)).length, 0);
  const midSentence = "We accept UPI and\nCARD\npayments at the front desk. " + para("x", 3) + "\nOTHER\n" + para("y", 3);
  assert.equal(findSections(cleanText(midSentence)).length, 0, "an ALL CAPS line after a line that does not end a sentence is kept inside its paragraph");
});

test("S19. the real text extracted from the sample policies PDF is split into one chunk per topic", () => {
  const text = fixture("sample-policies-pdf-extracted.txt");
  const chunks = chunkTextBySections(text);
  assertValid(text, chunks);
  assert.equal(findSections(cleanText(text)).length, 14);
  assert.ok(chunks.length >= 9, `expected at least 9 chunks, got ${chunks.length}`);
  const tooth = chunks.find((c) => /within 30 minutes/.test(c.content));
  assert.ok(tooth && tooth.content.startsWith("KNOCKED-OUT TOOTH"));
  const late = chunks.find((c) => /more than 15 minutes late/.test(c.content));
  assert.ok(late && /LATE ARRIVAL/.test(late.content) && !/KNOCKED-OUT|PRIVACY/.test(late.content));
});
