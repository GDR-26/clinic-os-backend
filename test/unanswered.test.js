"use strict";
/**
 * ============================================================
 * FILE: test/unanswered.test.js
 * PURPOSE: Tests for "Questions the AI couldn't answer": what counts, what is saved, grouping, and
 * the admins' list (check again, done, ignore, open again).
 *
 * WHY THIS FILE EXISTS:
 * Proves that a technical problem or an answered question never lands on the list, that no phone
 * number or email is saved, that a business only sees and changes its OWN questions, and that a
 * problem with the list never breaks the chat.
 *
 * HOW IT CONNECTS:
 * Covers src/services/unansweredService.js, src/controllers/unansweredController.js, the routes in
 * src/routes/chat.js and the message-out part of chatController.js. Uses a FAKE in-memory database;
 * the table's own rules are tested in the SQL harness (project-files/ai-receptionist/sql).
 * Run: node --test test/unanswered.test.js
 * ============================================================
 */
const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const ADMIN_A = "a0000000-0000-4000-8000-000000000001";
const ADMIN_B = "b0000000-0000-4000-8000-000000000001";
const CHAT_1 = "c0000000-0000-4000-8000-000000000001";
const CHAT_2 = "c0000000-0000-4000-8000-000000000002";
const CHAT_B = "c0000000-0000-4000-8000-00000000000b";

// ── fake database (only what this code uses) ──
let seq = 0;
const uid = () => `f0000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`;
const db = {
  tables: {}, failOn: null, beforeInsert: null, beforeUpdate: null,
  reset() {
    this.failOn = null; this.beforeInsert = null; this.beforeUpdate = null;
    this.tables = {
      clinics: [{ id: A, name: "Smile", status: "active" }, { id: B, name: "Glow", status: "active" }],
      users: [{ id: ADMIN_A, clinic_id: A, full_name: "Owner Rao" }, { id: ADMIN_B, clinic_id: B, full_name: "Owner Glow" }],
      chat_conversations: [{ id: CHAT_1, clinic_id: A }, { id: CHAT_2, clinic_id: A }, { id: CHAT_B, clinic_id: B }],
      chat_messages: [], knowledge_gaps: [],
      business_catalog_items: [
        { id: uid(), clinic_id: A, item_type: "service", name: "Braces", is_active: true, price: 25000, price_type: "starting_at", currency: "INR", metadata: {} },
        { id: uid(), clinic_id: B, item_type: "service", name: "Hair transplant", is_active: true, price: 900, price_type: "fixed", currency: "INR", metadata: {} },
      ],
    };
  },
  from(table) {
    const q = { op: "select", filters: [], orders: [] };
    const run = () => {
      if (db.failOn === table) return { data: null, error: { code: "XX000" } };
      const rows = db.tables[table];
      if (q.op === "insert") {
        if (db.beforeInsert) { const f = db.beforeInsert; db.beforeInsert = null; f(); }
        if (table === "knowledge_gaps" && rows.some((r) => ["clinic_id", "category", "question_key"].every((k) => r[k] === q.payload[k]))) return { data: null, error: { code: "23505" } };
        const row = table === "knowledge_gaps"
          ? { id: uid(), status: "open", times_asked: 1, status_changed_at: null, status_changed_by: null, recheck_result: "not_checked", rechecked_at: null, recheck_score: null, ...q.payload } : { id: uid(), ...q.payload };
        rows.push(row);
        return { data: [row], error: null };
      }
      if (q.op === "update" && db.beforeUpdate) { const f = db.beforeUpdate; db.beforeUpdate = null; f(); }
      let hit = rows.filter((r) => q.filters.every(([k, v]) => (Array.isArray(v) ? v.includes(r[k]) : r[k] === v)));
      if (q.op === "update") hit.forEach((r) => Object.assign(r, q.payload));
      for (const [k, asc] of [...q.orders].reverse()) hit = [...hit].sort((x, y) => (x[k] < y[k] ? -1 : x[k] > y[k] ? 1 : 0) * (asc ? 1 : -1));
      return { data: q.head ? null : hit.map((r) => ({ ...r })), count: hit.length, error: null };
    };
    const chain = {
      select(_c, o = {}) { q.head = o.head; return chain; }, eq(k, v) { q.filters.push([k, v]); return chain; }, in(k, v) { q.filters.push([k, v]); return chain; },
      order(k, o = {}) { q.orders.push([k, o.ascending !== false]); return chain; }, limit() { return chain; },
      insert(p) { q.op = "insert"; q.payload = p; return chain; }, update(p) { q.op = "update"; q.payload = p; return chain; },
      async maybeSingle() { const r = run(); return r.error ? r : { data: r.data[0] || null, error: null }; },
      then(ok, no) { try { ok(run()); } catch (e) { no(e); } },
    };
    return chain;
  },
};
const fake = (p, exports) => { const file = path.join(__dirname, "..", "src", p); require.cache[file] = { id: file, filename: file, loaded: true, exports }; };
fake("config/supabase.js", db);
const audits = [];
fake("middleware/audit.js", { ...require("../src/middleware/audit"), createAuditLog: async (e) => { audits.push(e); } });

const svc = require("../src/services/unansweredService");
const ctl = require("../src/controllers/unansweredController");
const chat = require("../src/controllers/chatController");

const makeRes = () => ({ statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } });
const call = async (fn, req) => { const res = makeRes(); await fn({ query: {}, params: {}, body: {}, headers: {}, ...req }, res); return res; };
const admin = (over = {}) => ({ user: { id: ADMIN_A, role: "admin" }, clinicId: A, isSuperAdmin: false, ip: "1.1.1.1", ...over });
const adminB = (over = {}) => admin({ user: { id: ADMIN_B, role: "admin" }, clinicId: B, ...over });

// What n8n sends: a tool's answer is JSON text, cut off at some length.
const obs = (text) => JSON.stringify([{ result: text }]);
const NO = "Sorry, I don't have that information right now. Please contact us directly and our team will help 😊";
const step = (tool, args, text) => ({ tool, input: {}, log: `Calling ${tool} with input: ${JSON.stringify({ ...args, id: "call_1" })}`, result: obs(text) }); // copied from a real n8n 1.121.3 run
const doc = (query, text = "NO_MATCH") => step("knowledge_search", { query }, text);
const price = (service, text) => step("service_prices", { service }, text);
const human = (type) => step("request_human", { type, reason: "x" }, "HANDOVER_OK: x");
const REF = "CLINIC REFERENCE INFORMATION. These are facts.\n\n[1] Source: FAQ\nWe have two floors.";
const found = (r) => svc.findUnanswered(r).map((g) => `${g.category}:${g.question}`);
const gaps = () => db.tables.knowledge_gaps;
const answer = (lookups, { reply = NO, conversationId = CHAT_1, clinicId = A, now } = {}) => svc.recordUnanswered(db, { clinicId, conversationId, reply, lookups }, now);

const realError = console.error;
test.beforeEach(() => { db.reset(); audits.length = 0; console.error = () => {}; ctl.setRetrieval({ retrieve: async () => ({ count: 0, results: [] }) }); });
test.afterEach(() => { console.error = realError; });

test("U1 counts only when the search worked and the AI said it doesn't know", () => {
  assert.deepStrictEqual(found({ reply: NO, lookups: [doc("Do you have parking?")] }), ["knowledge:Do you have parking?"]);
  assert.deepStrictEqual(found({ reply: NO, lookups: [doc("Is there a lift?", REF)] }), ["knowledge:Is there a lift?"], "weak results that didn't answer it count too");
  assert.deepStrictEqual(found({ reply: "Yes, parking is free.", lookups: [doc("parking", REF)] }), []);
  assert.deepStrictEqual(found({ reply: "We open at 9 AM.", lookups: [doc("opening hours")] }), [], "answered from Settings after an empty search");
  assert.deepStrictEqual(found({ reply: NO, lookups: [] }), [], "never without a search");
  assert.deepStrictEqual(found({ reply: NO }), []);
});

test("U2 a technical problem is never counted", () => {
  assert.deepStrictEqual(found({ reply: NO, lookups: [doc("parking", "SEARCH_UNAVAILABLE")] }), []);
  assert.deepStrictEqual(found({ reply: NO, lookups: [doc("parking for cars"), doc("parking", "SEARCH_UNAVAILABLE")] }), []);
  assert.deepStrictEqual(found({ reply: NO, lookups: [{ ...doc("parking"), result: "" }] }), []);
  assert.deepStrictEqual(found({ reply: NO, lookups: [doc("parking", "There was an error: workflow did not finish")] }), []);
  assert.deepStrictEqual(found({ reply: NO, lookups: [{ ...doc("parking"), log: "Calling knowledge_search with input: {\"que" }] }), [], "a cut-off log is no question");
  assert.deepStrictEqual(found({ reply: NO, lookups: [{ ...doc("x"), input: { query: "parking" }, log: "" }] }), ["knowledge:parking"], "a later n8n may fill the input itself");
  assert.deepStrictEqual(found({ reply: "Sorry, I can't check prices right now.", lookups: [price("braces", "PRICES_UNAVAILABLE")] }), []);
});

test("U3 two searches for one question save one, the shortest; a handover because the AI can't answer counts", () => {
  assert.deepStrictEqual(found({ reply: NO, lookups: [doc("hey do you guys also do hair transplants for men"), doc("hair transplant")] }), ["knowledge:hair transplant"]);
  const g = svc.findUnanswered({ reply: "I've passed your request to our team.", lookups: [doc("hair transplant"), human("cant_answer")] });
  assert.deepStrictEqual(g, [{ category: "knowledge", question: "hair transplant", source: "escalation", question_key: "hair transplant" }]);
  assert.deepStrictEqual(found({ reply: "I've passed it on.", lookups: [doc("hair transplant"), human("complaint")] }), []);
});

test("U4 prices: a service that isn't listed or has no price; not a wrong first try, not 'after a consultation'", () => {
  const none = "PRICE_NOT_FOUND. Services with a listed price: Braces, Cleaning";
  assert.deepStrictEqual(found({ reply: "no listed price", lookups: [price("hair transplant", none)] }), ["service_price:hair transplant"]);
  assert.deepStrictEqual(found({ reply: "Which service?", lookups: [price("how much does the treatment cost", none), price("price", none)] }), [], "no service named");
  assert.deepStrictEqual(found({ reply: "From ₹3,500", lookups: [price("RCT", none), price("root canal", "PRICE_RESULT (one line per service found)\nRoot Canal: starting from Rs. 3,500")] }), []);
  const two = "PRICE_RESULT (one line per service found)\nVeneers: PRICE_MISSING (no price is listed for this service)\nSurgery: PRICE_MISSING (the business gives this price after a consultation; do not quote a number)";
  assert.deepStrictEqual(found({ reply: "not available", lookups: [price("veneers and surgery", two)] }), ["service_price:Veneers"]);
});

test("U5 the AI's 'I don't know' is seen in other languages too, and normal answers aren't", () => {
  for (const s of ["Sorry, I don’t have that information right now.", "माफ़ कीजिए, मेरे पास अभी यह जानकारी नहीं है।", "క్షమించండి, ప్రస్తుతం ఆ సమాచారం నా దగ్గర లేదు.", "மன்னிக்கவும், அந்த தகவல் என்னிடம் இப்போது இல்லை.",
    "ಕ್ಷಮಿಸಿ, ಆ ಮಾಹಿತಿ ನನ್ನ ಬಳಿ ಇಲ್ಲ.", "માફ કરશો, મારી પાસે અત્યારે આ માહિતી નથી.", "দুঃখিত, এই মুহূর্তে আমার কাছে এই তথ্য নেই।", "Sorry, mere paas abhi yeh jaankari nahi hai."]) assert.ok(svc.saysNotKnown(s), s);
  for (const s of ["We don't have parking.", "I have that information: we open at 9.", "यह जानकारी हमारी वेबसाइट पर है।", "", null]) assert.ok(!svc.saysNotKnown(s), String(s));
});

test("U6 no phone number, email or link is saved; Indian scripts survive; useless text is dropped", () => {
  assert.strictEqual(svc.tidyQuestion("Call me on +91 98765 43210, do you\ndo braces?"), "Call me on , do you do braces?");
  assert.strictEqual(svc.tidyQuestion("mail asha@x.com about https://x.co/a braces"), "mail about braces");
  assert.strictEqual(svc.tidyQuestion("मेरा नंबर ९८७६५४३२१० है, पार्किंग है?"), "मेरा नंबर है, पार्किंग है?");
  assert.strictEqual(svc.tidyQuestion("Is 24/7 care open in 2027?"), "Is 24/7 care open in 2027?");
  assert.strictEqual(svc.tidyQuestion("<b>{{ x }}</b> braces"), "b x /b braces");
  assert.strictEqual(Array.from(svc.tidyQuestion("ప".repeat(500))).length, 200);
  for (const bad of ["", "??", "9876543210", "ok", null, 5]) assert.strictEqual(svc.tidyQuestion(bad), null, String(bad));
});

test("U7 only clearly equal questions are joined", () => {
  const same = (a, b) => svc.questionKey(a) === svc.questionKey(b);
  assert.ok(same("Do you have parking?", "parking"));
  assert.ok(same("Is there any PARKING available??", "do you offer parking"));
  assert.ok(!same("braces", "Invisalign"));
  assert.ok(!same("who does braces", "braces"));
  assert.ok(!same("cleaning without pain", "cleaning"));
  assert.ok(!same("whitening before cleaning", "cleaning before whitening"));
  assert.strictEqual(svc.questionKey("पार्किंग है?"), "पार्किंग है");
});

test("U8 counted once more for each customer, once a day for the same one; two at the same moment both count", async () => {
  const t0 = new Date("2026-12-29T05:00:00Z"); const later = (h) => new Date(t0.getTime() + h * 3600e3);
  assert.strictEqual(await answer([doc("parking")], { now: t0 }), 1);
  await answer([doc("Do you have parking?")], { now: later(1) });
  assert.deepStrictEqual([gaps().length, gaps()[0].times_asked, gaps()[0].last_asked_at], [1, 1, later(1).toISOString()]);
  await answer([doc("parking")], { conversationId: CHAT_2, now: later(2) });
  assert.strictEqual(gaps()[0].times_asked, 2);
  await answer([doc("parking")], { conversationId: CHAT_2, now: later(30) });
  assert.strictEqual(gaps()[0].times_asked, 3);
  db.beforeUpdate = () => { gaps()[0].times_asked += 1; gaps()[0].last_conversation_id = CHAT_2; };
  await answer([doc("parking")], { now: later(31) });
  assert.strictEqual(gaps()[0].times_asked, 5);
  db.beforeInsert = () => gaps().push({ id: uid(), clinic_id: A, category: "knowledge", question: "lift", question_key: "lift", status: "open", times_asked: 1, last_asked_at: t0.toISOString(), last_conversation_id: CHAT_2 });
  await answer([doc("lift")], { now: later(1) });
  assert.strictEqual(gaps().find((g) => g.question_key === "lift").times_asked, 2);
});

test("U9 ignored stays away; done comes back when the AI still can't answer; each business has its own", async () => {
  await answer([doc("parking")]);
  Object.assign(gaps()[0], { status: "ignored", status_changed_at: "x" });
  assert.strictEqual(await answer([doc("parking")], { conversationId: CHAT_2 }), 0);
  assert.deepStrictEqual([gaps()[0].status, gaps()[0].times_asked], ["ignored", 1]);
  Object.assign(gaps()[0], { status: "done", status_changed_by: ADMIN_A, recheck_result: "answer_found", rechecked_at: "x" });
  await answer([doc("parking")]);
  assert.deepStrictEqual([gaps()[0].status, gaps()[0].times_asked, gaps()[0].status_changed_at, gaps()[0].status_changed_by, gaps()[0].recheck_result, gaps()[0].rechecked_at], ["open", 2, null, null, "not_checked", null]);
  await answer([doc("parking")], { clinicId: B, conversationId: CHAT_B });
  assert.deepStrictEqual(gaps().map((g) => g.clinic_id), [A, B]);
});

test("U10 message-out: the reply is saved even if the list fails; old n8n without lookups works as before", async () => {
  const out = (extra) => call(chat.messageOut, { body: { clinic_id: A, conversation_id: CHAT_1, body: NO, ...extra } });
  assert.strictEqual((await out({ lookups: [doc("parking")] })).body.data.unanswered, 1);
  assert.strictEqual((await out({})).body.data.unanswered, 0);
  assert.strictEqual((await out({ sender: "system", lookups: [doc("lift")] })).body.data.unanswered, 0);
  for (const junk of ["x", 5, {}, [null, 1, {}], [{ tool: "knowledge_search", input: { query: {} }, log: {}, result: {} }], [{ tool: "knowledge_search", input: [1], log: "{", result: obs("NO_MATCH") }]]) assert.strictEqual((await out({ lookups: junk })).statusCode, 200);
  db.failOn = "knowledge_gaps";
  assert.strictEqual((await out({ lookups: [doc("lift")] })).statusCode, 200);
  assert.strictEqual(db.tables.chat_messages.length, 10);
  assert.ok(!JSON.stringify(gaps()).includes("Sorry"), "no chat text");
});

test("U11 the list: own business only, most asked first, no user ids; super admins refused", async () => {
  await answer([doc("parking")]); await answer([doc("lift")]); await answer([doc("lift")], { conversationId: CHAT_2 });
  await answer([doc("B only")], { clinicId: B, conversationId: CHAT_B });
  const r = (await call(ctl.listQuestions, admin())).body.data;
  assert.deepStrictEqual([r.open_count, r.questions.map((q) => `${q.question} ${q.times_asked}`)], [2, ["lift 2", "parking 1"]]);
  assert.strictEqual(r.questions[0].conversation_id, CHAT_2);
  assert.ok(!("status_changed_by" in r.questions[0]));
  assert.deepStrictEqual((await call(ctl.listQuestions, adminB())).body.data.questions.map((q) => q.question), ["B only"]);
  assert.strictEqual((await call(ctl.listQuestions, admin({ query: { status: "x" } }))).statusCode, 400);
  assert.strictEqual((await call(ctl.listQuestions, admin({ isSuperAdmin: true, clinicId: A }))).statusCode, 403);
});

test("U12 done needs a fresh search; the closest text is shown; another business can't touch it", async () => {
  await answer([doc("parking")]); const { id } = gaps()[0];
  const set = (status, who = admin) => call(ctl.setQuestionStatus, who({ params: { id }, body: { status } }));
  assert.strictEqual((await set("done")).body.errors.reason, "check_first");
  const asked = [];
  ctl.setRetrieval({ retrieve: async (q) => { asked.push(q); return { count: 1, results: [{ similarity: 0.61, document_title: "FAQ", content: "Parking is free.\n".repeat(60) }] }; } });
  const c = (await call(ctl.checkQuestion, admin({ params: { id } }))).body.data;
  assert.deepStrictEqual([c.result, c.found.title, Array.from(c.found.text).length], ["answer_found", "FAQ", 501]);
  assert.deepStrictEqual(asked, [{ clinicId: A, query: "parking", limit: 1 }]);
  for (const r of [await set("done", adminB), await call(ctl.checkQuestion, adminB({ params: { id } }))]) assert.strictEqual(r.statusCode, 404);
  assert.strictEqual((await set("done")).statusCode, 200);
  assert.deepStrictEqual([gaps()[0].status, gaps()[0].status_changed_by], ["done", ADMIN_A]);
  assert.strictEqual((await call(ctl.listQuestions, admin({ query: { status: "done" } }))).body.data.questions[0].changed_by_name, "Owner Rao");
  assert.strictEqual((await set("open")).statusCode, 200);
  assert.deepStrictEqual([gaps()[0].status, gaps()[0].status_changed_at, gaps()[0].status_changed_by], ["open", null, null]);
  assert.strictEqual((await set("ignored")).statusCode, 200);
  assert.deepStrictEqual(audits.map((a) => `${a.details.from}>${a.details.to}`), ["open>done", "done>open", "open>ignored"]);
  assert.ok(!JSON.stringify(audits).includes("parking"));
  assert.strictEqual((await set("x")).statusCode, 400);
  assert.strictEqual((await call(ctl.setQuestionStatus, admin({ params: { id: "1" }, body: { status: "open" } }))).statusCode, 400);
});

test("U13 an old search, or one from before the last question, isn't enough", async () => {
  await answer([doc("parking")]); const g = gaps()[0];
  const done = () => call(ctl.setQuestionStatus, admin({ params: { id: g.id }, body: { status: "done" } }));
  g.last_asked_at = new Date(Date.now() - 3600e3).toISOString();
  g.rechecked_at = new Date(Date.now() - 16 * 60000).toISOString();
  assert.strictEqual((await done()).statusCode, 409);
  g.rechecked_at = new Date(Date.now() - 60000).toISOString(); g.last_asked_at = new Date().toISOString();
  assert.strictEqual((await done()).statusCode, 409);
  g.last_asked_at = new Date(Date.now() - 120000).toISOString();
  assert.strictEqual((await done()).statusCode, 200);
});

test("U14 check: nothing found, a weak match, a search problem, and prices from this business's own list", async () => {
  await answer([doc("parking")]); const check = (g) => call(ctl.checkQuestion, admin({ params: { id: g.id } }));
  assert.deepStrictEqual((await check(gaps()[0])).body.data, { id: gaps()[0].id, result: "still_missing", found: null });
  ctl.setRetrieval({ retrieve: async () => ({ count: 1, results: [{ similarity: 0.3, document_title: "", content: "Two floors" }] }) });
  assert.deepStrictEqual((await check(gaps()[0])).body.data, { id: gaps()[0].id, result: "still_missing", found: { title: "Untitled", text: "Two floors" } });
  assert.strictEqual(gaps()[0].recheck_score, 0.3);
  ctl.setRetrieval({ retrieve: async () => { throw new Error("down"); } });
  assert.strictEqual((await check(gaps()[0])).body.data.result, "check_failed");
  await answer([price("hair transplant", "PRICE_NOT_FOUND. x")]); const g = gaps()[1];
  assert.strictEqual((await check(g)).body.data.result, "still_missing", "only the other business has it");
  db.tables.business_catalog_items.push({ id: uid(), clinic_id: A, item_type: "service", name: "Hair Transplant", is_active: true, price: null, price_type: "fixed", currency: "INR", metadata: {} });
  assert.strictEqual((await check(g)).body.data.result, "still_missing", "listed without a price");
  db.tables.business_catalog_items.at(-1).price = 50000;
  const r = (await check(g)).body.data;
  assert.strictEqual(r.result, "answer_found"); assert.match(r.found.text, /^Hair Transplant: fixed price/);
  db.tables.business_catalog_items.at(-1).price_type = "quote";
  assert.deepStrictEqual((await check(g)).body.data.found, { title: "Services & prices", text: "Hair Transplant: price given after a consultation" });
});

test("U15 the routes are for admins only and sit behind the own-business check", () => {
  const { stack } = require("../src/routes/chat");
  const { requireAdmin } = require("../src/middleware/role");
  const { enforceClinicIsolation } = require("../src/middleware/clinic");
  const routes = stack.filter((l) => l.route && l.route.path.startsWith("/questions"));
  assert.strictEqual(routes.length, 3);
  for (const l of routes) assert.strictEqual(l.route.stack[0].handle, requireAdmin, l.route.path);
  assert.ok(stack.findIndex((l) => l.handle === enforceClinicIsolation) < stack.indexOf(routes[0]));
});
