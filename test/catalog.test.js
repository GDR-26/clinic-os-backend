"use strict";
/**
 * ============================================================
 * FILE: test/catalog.test.js
 * PURPOSE: Tests for Settings "Batch B": a business's services and prices, and the price finder
 * the WhatsApp AI's service_prices tool calls (n8n).
 *
 * WHY THIS FILE EXISTS:
 * Proves every service is checked before it is saved, that a business can only see and change
 * its OWN services, that the AI only ever gets the prices of the business resolve-clinic found,
 * and that the price finder gives the same answers the old Sheet3 tool gave.
 *
 * HOW IT CONNECTS:
 * Covers src/services/catalogService.js, src/controllers/catalogController.js and the route
 * wiring in src/routes/clinic.js and src/routes/whatsapp.js. Uses a FAKE in-memory database:
 * it proves the code's checks and filters, not the live table's own rules.
 * Run: node --test test/catalog.test.js
 * ============================================================
 */
const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");

const CLINIC_A = "11111111-1111-4111-8111-111111111111";
const CLINIC_B = "22222222-2222-4222-8222-222222222222";
const CLINIC_S = "33333333-3333-4333-8333-333333333333"; // suspended
const ADMIN_A = "a0000000-0000-4000-8000-000000000001";
const RCT_A = "a0000000-0000-4000-8000-0000000000c1";
const WISDOM_A = "a0000000-0000-4000-8000-0000000000c2";
const EXTRACT_A = "a0000000-0000-4000-8000-0000000000c3";
const OLD_A = "a0000000-0000-4000-8000-0000000000c4";
const HAIR_B = "b0000000-0000-4000-8000-0000000000c1";
const svcRow = (id, clinic_id, name, extra = {}) => ({ id, clinic_id, item_type: "service", name, category: null, description: null, price: null, price_type: "fixed", price_min: null, price_max: null, currency: "INR", duration_minutes: null, is_active: true, metadata: {}, ...extra });

const seed = () => ({
  clinics: [
    { id: CLINIC_A, name: "Smile Dental", status: "active" },
    { id: CLINIC_B, name: "Glow Salon", status: "active" },
    { id: CLINIC_S, name: "Paused", status: "suspended" },
  ],
  business_settings: [{ clinic_id: CLINIC_A, currency: "INR" }, { clinic_id: CLINIC_B, currency: "INR" }],
  business_catalog_items: [
    svcRow(RCT_A, CLINIC_A, "Root canal", { price: 3500, price_type: "starting_at", metadata: { aliases: ["rct", "root canal treatment"] } }),
    svcRow(WISDOM_A, CLINIC_A, "Wisdom tooth extraction", { price: 2500 }),
    svcRow(EXTRACT_A, CLINIC_A, "Extraction", { price: 1000, metadata: { aliases: ["tooth removal"] } }),
    svcRow(OLD_A, CLINIC_A, "Old offer", { price: 99, is_active: false }),
    svcRow(HAIR_B, CLINIC_B, "Hair spa", { price: 1800 }),
    svcRow("b0000000-0000-4000-8000-0000000000c2", CLINIC_B, "Root canal", { price: 1 }),
  ],
  audit_logs: [],
});

const db = {
  tables: {},
  queries: [],
  reset() { this.tables = seed(); this.queries = []; },
  from(table) {
    const q = { table, op: "select", filters: [], payload: null };
    db.queries.push(q);
    const same = (c, a, b) => (/(^|_)id$/.test(c) && typeof a === "string" && typeof b === "string" ? a.toLowerCase() === b.toLowerCase() : a === b);
    const matches = () => (db.tables[table] || []).filter((row) => q.filters.every(([kind, c, v]) =>
      kind === "eq" ? same(c, row[c], v) : kind === "gte" ? row[c] >= v : row[c] <= v));
    const pick = (row) => {
      if (!row || !q.columns) return row ? { ...row } : row;
      const out = {};
      for (const c of q.columns.split(",").map((x) => x.trim())) out[c] = row[c];
      return out;
    };
    const run = () => {
      if (q.op === "insert") {
        if (table === "business_closed_dates" && db.tables[table].some((r) => r.clinic_id === q.payload.clinic_id && r.closed_on === q.payload.closed_on)) {
          return { rows: [], error: { code: "23505" } };
        }
        const row = { id: `new-${db.tables[table].length}`, ...q.payload };
        db.tables[table].push(row);
        return { rows: [row] };
      }
      if (q.op === "upsert") {
        const existing = db.tables[table].find((r) => r.clinic_id === q.payload.clinic_id);
        if (existing) { Object.assign(existing, q.payload); return { rows: [existing] }; }
        db.tables[table].push({ ...q.payload });
        return { rows: [db.tables[table][db.tables[table].length - 1]] };
      }
      let rows = matches();
      if (q.op === "update") rows.forEach((r) => Object.assign(r, q.payload));
      if (q.op === "delete") db.tables[table] = db.tables[table].filter((r) => !rows.includes(r));
      if (q.order) rows = [...rows].sort((a, b) => (a[q.order] < b[q.order] ? -1 : 1));
      if (q.limit) rows = rows.slice(0, q.limit);
      return { rows };
    };
    const chain = {
      select(cols) { q.columns = cols; return chain; },
      eq(col, val) { q.filters.push(["eq", col, val]); return chain; },
      gte(col, val) { q.filters.push(["gte", col, val]); return chain; },
      lte(col, val) { q.filters.push(["lte", col, val]); return chain; },
      order(col) { q.order = col; return chain; },
      limit(n) { q.limit = n; return chain; },
      update(payload) { q.op = "update"; q.payload = payload; return chain; },
      upsert(payload, opts) { q.op = "upsert"; q.payload = payload; q.opts = opts; return chain; },
      delete() { q.op = "delete"; return chain; },
      insert(payload) { q.op = "insert"; q.payload = payload; return chain; },
      async maybeSingle() {
        const { rows, error } = run();
        if (error) return { data: null, error };
        if (rows.length > 1) return { data: null, error: { message: "multiple rows" } };
        return { data: pick(rows[0]) || null, error: null };
      },
      async single() {
        const { rows, error } = run();
        if (error) return { data: null, error };
        if (rows.length !== 1) return { data: null, error: { message: "not exactly one row" } };
        return { data: pick(rows[0]), error: null };
      },
      then(resolve, reject) {
        try { const { rows, error } = run(); resolve({ data: error ? null : rows.map(pick), error: error || null }); } catch (e) { reject(e); }
      },
    };
    return chain;
  },
};

const supabasePath = path.join(__dirname, "..", "src", "config", "supabase.js");
require.cache[supabasePath] = { id: supabasePath, filename: supabasePath, loaded: true, exports: db };
const auditPath = path.join(__dirname, "..", "src", "middleware", "audit.js");
const realAudit = require(auditPath);
const audits = [];
require.cache[auditPath].exports = { ...realAudit, createAuditLog: async (e) => { audits.push(e); } };

const svc = require("../src/services/catalogService");
const ctl = require("../src/controllers/catalogController");

const fakeRes = () => {
  const res = { statusCode: null, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
};
const req = ({ clinicId = CLINIC_A, body = {}, params = {} } = {}) =>
  ({ user: { id: ADMIN_A, role: "admin", clinicId }, clinicId, isSuperAdmin: false, body, params, headers: {}, connection: {}, query: {} });
const call = async (fn, r) => { const res = fakeRes(); await fn(r, res); return res; };
const rowsOf = (clinic) => db.tables.business_catalog_items.filter((r) => r.clinic_id === clinic);
const byId = (id) => db.tables.business_catalog_items.find((r) => r.id === id);

test.beforeEach(() => { db.reset(); audits.length = 0; });

// ── rules (no database) ──

test("C1 a service is checked; price fields must fit the price type; unknown fields ignored", () => {
  const ok = svc.checkItem({ name: "  Teeth   whitening ", price_type: "starting_at", price: 4000, price_min: 5, aliases: ["Whitening", "whitening", "Bleaching"], duration_minutes: 45, clinic_id: CLINIC_B, currency: "USD", item_type: "product", id: "x" });
  assert.strictEqual(ok.error, undefined);
  assert.deepStrictEqual(ok.row, { name: "Teeth whitening", price_type: "starting_at", price: 4000, price_min: null, price_max: null, duration_minutes: 45, metadata: { aliases: ["whitening", "bleaching"] } });
  const range = svc.checkItem({ name: "Braces", price_type: "range", price_min: 25000, price_max: 60000, price: 1 });
  assert.deepStrictEqual([range.row.price, range.row.price_min, range.row.price_max], [null, 25000, 60000]);
  const quote = svc.checkItem({ name: "Implant", price_type: "quote", price: 20000 });
  assert.deepStrictEqual([quote.row.price, quote.row.price_min, quote.row.price_max], [null, null, null]);
  for (const bad of [
    {}, { name: "A", price: 1 }, { name: "Cleaning" }, { name: "Cleaning", price: "1,500" }, { name: "Cleaning", price: -1 },
    { name: "Cleaning", price: 1.234 }, { name: "Cleaning", price: 20000000 }, { name: "<b>x</b>", price: 1 }, { name: "{{ $env }}", price: 1 },
    { name: "Braces", price_type: "range", price_min: 9, price_max: 1 }, { name: "Braces", price_type: "range", price_min: 9 },
    { name: "Cleaning", price: 1, price_type: "free" }, { name: "Cleaning", price: 1, duration_minutes: 2 }, { name: "Cleaning", price: 1, duration_minutes: 30.5 },
    { name: "Cleaning", price: 1, aliases: "rct" }, { name: "Cleaning", price: 1, aliases: Array(11).fill("x y") }, { name: "Cleaning", price: 1, is_active: "yes" },
    { name: "Cleaning\u0007", price: 1 }, null, [],
  ]) assert.ok(svc.checkItem(bad).error, JSON.stringify(bad));
});

test("C2 editing only the name keeps the saved price; switching to 'quote' clears every price", () => {
  const saved = svcRow(RCT_A, CLINIC_A, "Root canal", { price: 3500, price_type: "starting_at", metadata: { aliases: ["rct"] } });
  const rename = svc.checkItem({ name: "Root canal treatment" }, saved);
  assert.strictEqual(rename.row.price, 3500);
  assert.strictEqual(rename.row.metadata, undefined); // aliases untouched
  const q = svc.checkItem({ price_type: "quote" }, saved);
  assert.deepStrictEqual([q.row.price, q.row.price_min, q.row.price_max], [null, null, null]);
  assert.ok(svc.checkItem({ price_type: "range" }, saved).error);
});

test("C3 price finder: other names, longest match wins, same texts as the old Sheet3 tool", () => {
  const rows = seed().business_catalog_items.filter((r) => r.clinic_id === CLINIC_A);
  const rct = svc.findPrices(rows, "How much is RCT?");
  assert.match(rct, /^PRICE_RESULT/);
  assert.match(rct, /Root canal: starting from Rs\. 3,500 \(final price confirmed/);
  const wisdom = svc.findPrices(rows, "wisdom tooth extraction price");
  assert.match(wisdom, /Wisdom tooth extraction: fixed price Rs\. 2,500/);
  assert.ok(!/Extraction: fixed price Rs\. 1,000/.test(wisdom), "the shorter 'extraction' must not also match");
  const both = svc.findPrices(rows, "rct and tooth removal");
  assert.match(both, /Root canal/); assert.match(both, /Extraction: fixed price Rs\. 1,000/);
  const none = svc.findPrices(rows, "hair transplant");
  assert.match(none, /^PRICE_NOT_FOUND\. Services with a listed price: /);
  assert.ok(!none.includes("Old offer"), "switched-off services are never offered");
  assert.strictEqual(svc.findPrices(rows, "old offer"), svc.findPrices(rows, "zzz"));
  assert.strictEqual(svc.findPrices(rows, "   "), "PRICE_NOT_FOUND. No service name was given.");
  assert.strictEqual(svc.findPrices([], "rct"), "PRICE_NOT_FOUND. This business has no listed prices yet.");
});

test("C4 price finder: range, quote, duplicates and missing price never give a made-up number", () => {
  const rows = [
    svcRow("1", CLINIC_A, "Braces", { price_type: "range", price_min: 25000, price_max: 60000 }),
    svcRow("2", CLINIC_A, "Implant", { price_type: "quote" }),
    svcRow("3", CLINIC_A, "Cleaning", { price: 1500 }), svcRow("4", CLINIC_A, "cleaning", { price: 1200 }),
    svcRow("5", CLINIC_A, "Crown", { price: null }),
  ];
  assert.match(svc.findPrices(rows, "braces"), /Braces: between Rs\. 25,000 and Rs\. 60,000/);
  assert.match(svc.findPrices(rows, "implant"), /Implant: PRICE_MISSING .*do not quote a number/);
  assert.match(svc.findPrices(rows, "cleaning"), /PRICE_UNCLEAR/);
  assert.match(svc.findPrices(rows, "crown"), /Crown: PRICE_MISSING/);
});

// ── app endpoints ──

test("C5 list shows only the caller's own services, without clinic_id", async () => {
  const res = await call(ctl.listServices, req());
  assert.strictEqual(res.statusCode, 200);
  const names = res.body.data.services.map((s) => s.name);
  assert.deepStrictEqual(names.sort(), ["Extraction", "Old offer", "Root canal", "Wisdom tooth extraction"]);
  assert.ok(!JSON.stringify(res.body).includes(CLINIC_A) && !JSON.stringify(res.body).includes("Hair spa"));
  assert.deepStrictEqual(res.body.data.services.find((s) => s.name === "Root canal").aliases, ["rct", "root canal treatment"]);
  assert.strictEqual((await call(ctl.listServices, req({ clinicId: null }))).statusCode, 400);
});

test("C6 add: saved to the caller's business whatever the body says; duplicate names refused; audited", async () => {
  const res = await call(ctl.addService, req({ body: { name: "Teeth whitening", price_type: "starting_at", price: 4000, clinic_id: CLINIC_B, currency: "USD" } }));
  assert.strictEqual(res.statusCode, 201);
  const saved = db.tables.business_catalog_items.find((r) => r.name === "Teeth whitening");
  assert.strictEqual(saved.clinic_id, CLINIC_A);
  assert.strictEqual(saved.currency, "INR");
  assert.strictEqual(saved.item_type, "service");
  assert.strictEqual(audits.length, 1);
  assert.strictEqual(audits[0].clinicId, CLINIC_A);
  const dup = await call(ctl.addService, req({ body: { name: "ROOT CANAL", price: 1 } }));
  assert.strictEqual(dup.statusCode, 409);
  // B already has "Root canal" too: that does not block A, and A's add did not touch B
  assert.strictEqual(rowsOf(CLINIC_B).length, 2);
  assert.strictEqual((await call(ctl.addService, req({ body: { name: "x", price: 1 } }))).statusCode, 400);
});

test("C7 edit and delete only work on the caller's own services", async () => {
  const edit = await call(ctl.updateService, req({ params: { id: HAIR_B }, body: { price: 1 } }));
  assert.strictEqual(edit.statusCode, 404);
  assert.strictEqual(byId(HAIR_B).price, 1800);
  const del = await call(ctl.deleteService, req({ params: { id: HAIR_B } }));
  assert.strictEqual(del.statusCode, 404);
  assert.ok(byId(HAIR_B));
  const ok = await call(ctl.updateService, req({ params: { id: RCT_A }, body: { price: 4000, aliases: ["RCT"] } }));
  assert.strictEqual(ok.statusCode, 200);
  assert.strictEqual(byId(RCT_A).price, 4000);
  assert.deepStrictEqual(byId(RCT_A).metadata.aliases, ["rct"]);
  const clash = await call(ctl.updateService, req({ params: { id: RCT_A }, body: { name: "extraction" } }));
  assert.strictEqual(clash.statusCode, 409);
  assert.strictEqual((await call(ctl.updateService, req({ params: { id: "nope" }, body: {} }))).statusCode, 400);
  const gone = await call(ctl.deleteService, req({ params: { id: EXTRACT_A } }));
  assert.strictEqual(gone.statusCode, 200);
  assert.strictEqual(byId(EXTRACT_A), undefined);
});

// ── the n8n tool ──

test("C8 AI prices: only the resolved business's list; unknown 404, suspended 403, bad id 400", async () => {
  const a = await call(ctl.servicePrices, req({ body: { clinic_id: CLINIC_A, service: "root canal" } }));
  assert.strictEqual(a.statusCode, 200);
  assert.match(a.body.data.result, /Root canal: starting from Rs\. 3,500/);
  const b = await call(ctl.servicePrices, req({ body: { clinic_id: CLINIC_B, service: "root canal" } }));
  assert.match(b.body.data.result, /Root canal: fixed price Rs\. 1$/m);
  const bHair = await call(ctl.servicePrices, req({ body: { clinic_id: CLINIC_A, service: "hair spa" } }));
  assert.match(bHair.body.data.result, /^PRICE_NOT_FOUND/);
  assert.ok(!bHair.body.data.result.includes("Hair spa"), "never another business's services");
  assert.strictEqual((await call(ctl.servicePrices, req({ body: { clinic_id: "a0000000-0000-4000-8000-00000000ffff", service: "x" } }))).statusCode, 404);
  assert.strictEqual((await call(ctl.servicePrices, req({ body: { clinic_id: CLINIC_S, service: "x" } }))).statusCode, 403);
  assert.strictEqual((await call(ctl.servicePrices, req({ body: { clinic_id: "smile", service: "x" } }))).statusCode, 400);
  assert.strictEqual((await call(ctl.servicePrices, req({ body: { clinic_id: CLINIC_A, service: { a: 1 } } }))).statusCode, 400);
});

// ── route wiring ──

test("C9 route wiring: changes need requireAdmin; the AI price lookup needs the internal key", () => {
  const { requireAdmin } = require("../src/middleware/role");
  const { internalAuth } = require("../src/middleware/internalAuth");
  const clinicRouter = require("../src/routes/clinic");
  const route = (router, p, m) => router.stack.find((l) => l.route && l.route.path === p && l.route.methods[m]);
  assert.ok(route(clinicRouter, "/services", "get"));
  for (const [p, m] of [["/services", "post"], ["/services/:id", "put"], ["/services/:id", "delete"]]) {
    const layer = route(clinicRouter, p, m);
    assert.ok(layer, `${m} ${p} exists`);
    assert.ok(layer.route.stack.some((s) => s.handle === requireAdmin), `${m} ${p} needs requireAdmin`);
  }
  const wa = require("../src/routes/whatsapp");
  const prices = route(wa, "/service-prices", "post");
  assert.ok(prices);
  assert.strictEqual(prices.route.stack[0].handle, internalAuth);
});

// ── offers (offerService.js) ──

const offers = require("../src/services/offerService");
const { todayIn, addDays, promptSafe } = require("../src/services/businessSettingsService");
const TODAY = todayIn("Asia/Kolkata");
const OFFER = { price: 2800, starts_on: TODAY, ends_on: addDays(TODAY, 10), applies_to: "visit" };
const rct = (extra = {}) => svcRow(RCT_A, CLINIC_A, "Root canal", { price: 3500, price_type: "starting_at", ...extra });
const JAN = { price: 3200, starts_on: "2027-01-01", ends_on: "2027-01-31", applies_to: "visit" };
const whitening = (offer = JAN, extra = {}) => svcRow("w", CLINIC_A, "Teeth whitening", { price: 4000, metadata: { aliases: ["whitening"], offer }, ...extra });

test("O1 an offer counts from its first to its last day, both included, and never without a date", () => {
  for (const [day, on] of [["2026-12-31", false], ["2027-01-01", true], ["2027-01-31", true], ["2027-02-01", false], [undefined, false], [null, false]]) {
    const text = svc.findPrices([whitening()], "whitening", day);
    assert.strictEqual(text.includes("3,200"), on, String(day));
    assert.ok(text.includes("4,000"));
    assert.strictEqual(offers.offersBlock([whitening()], day, promptSafe) !== "", on);
    assert.strictEqual(offers.offerFacts([whitening()], day).length, on ? 1 : 0);
  }
  assert.strictEqual(svc.findPrices([whitening()], "whitening", "2027-02-01"), svc.findPrices([whitening(undefined, { metadata: { aliases: ["whitening"] } })], "whitening"), "after the end: exactly the normal text");
});

test("O2 the text says what the last day means; the percentage only when it is a whole number", () => {
  assert.strictEqual(svc.findPrices([whitening()], "whitening", "2027-01-15").split("\n")[1],
    "Teeth whitening: special offer Rs. 3,200 instead of Rs. 4,000 (20% off), for visits until 31 January 2027; later visits pay the normal price");
  assert.match(svc.findPrices([whitening({ ...JAN, applies_to: "booking" })], "whitening", "2027-01-15"), /for everyone who books by 31 January 2027, also when the visit is later$/);
  const odd = svc.findPrices([rct({ metadata: { offer: { ...JAN, price: 2999 } } })], "root canal", "2027-01-15");
  assert.match(odd, /special offer starting from Rs\. 2,999 instead of starting from Rs\. 3,500, for visits until .*\(final price confirmed/);
  assert.ok(!odd.includes("%"));
});

test("O3 no offer when the service is off, its price type changed, its price fell or the saved offer is damaged", () => {
  for (const row of [whitening(JAN, { is_active: false }), whitening(JAN, { price_type: "quote" }), whitening(JAN, { price: 3200 }), whitening(JAN, { price: null }),
    whitening({ ...JAN, ends_on: "31-01-2027" }), whitening({ ...JAN, price: "3200" }), whitening({ ...JAN, applies_to: "x" }), whitening("free")]) {
    assert.strictEqual(offers.runningOffer(row, "2027-01-15"), null, JSON.stringify(row));
  }
});

test("O4 checking an offer: lower than the normal price, real days, a clear meaning of the last day", () => {
  const ok = offers.checkOffer({ ...JAN, clinic_id: CLINIC_B, status: "running" }, rct(), "2026-12-30");
  assert.deepStrictEqual(ok, { value: JAN });
  assert.ok(offers.checkOffer({ ...JAN, price: 1.15 }, rct(), "2026-12-30").value);
  for (const bad of [null, [], {}, { ...JAN, price: 3500 }, { ...JAN, price: 0 }, { ...JAN, price: "3200" }, { ...JAN, price: 9.999 }, { ...JAN, price: NaN },
    { ...JAN, starts_on: "2027-02-30" }, { ...JAN, ends_on: "2026-12-31" }, { ...JAN, starts_on: "2026-12-01", ends_on: "2026-12-29" }, { ...JAN, ends_on: "2028-06-01" },
    { ...JAN, starts_on: "2028-06-01", ends_on: "2028-06-02" }, { ...JAN, applies_to: undefined }]) {
    assert.ok(offers.checkOffer(bad, rct(), "2026-12-30").error, JSON.stringify(bad));
  }
  for (const row of [rct({ price_type: "quote", price: null }), rct({ price_type: "range", price: null, price_min: 1, price_max: 9000 })]) assert.ok(offers.checkOffer(JAN, row, "2026-12-30").error);
});

test("O5 save, list, use on WhatsApp and remove an offer; the other names stay; it is written in the history", async () => {
  const saved = await call(ctl.setOffer, req({ params: { id: RCT_A }, body: { ...OFFER, clinic_id: CLINIC_B } }));
  assert.strictEqual(saved.statusCode, 200);
  assert.deepStrictEqual(saved.body.data.service.offer, { ...OFFER, status: "running" });
  assert.deepStrictEqual(byId(RCT_A).metadata, { aliases: ["rct", "root canal treatment"], offer: OFFER });
  assert.strictEqual(audits.at(-1).details.offer_saved, "Root canal");
  const list = (await call(ctl.listServices, req())).body.data;
  assert.strictEqual(list.today, TODAY);
  assert.strictEqual(list.services.find((s) => s.id === RCT_A).offer.status, "running");
  assert.strictEqual(list.services.find((s) => s.id === WISDOM_A).offer, null);
  const ask = async (clinic_id) => (await call(ctl.servicePrices, { body: { clinic_id, service: "root canal" } })).body.data.result;
  assert.match(await ask(CLINIC_A), /special offer starting from Rs\. 2,800/);
  assert.ok(!(await ask(CLINIC_B)).includes("offer"), "another business hears nothing about it");
  // editing the other names keeps the offer
  await call(ctl.updateService, req({ params: { id: RCT_A }, body: { aliases: ["canal"] } }));
  assert.deepStrictEqual(byId(RCT_A).metadata, { aliases: ["canal"], offer: OFFER });
  const gone = await call(ctl.removeOffer, req({ params: { id: RCT_A } }));
  assert.strictEqual(gone.statusCode, 200);
  assert.deepStrictEqual(byId(RCT_A).metadata, { aliases: ["canal"] });
  assert.strictEqual((await call(ctl.removeOffer, req({ params: { id: RCT_A } }))).statusCode, 404);
});

test("O6 another business's service: no offer can be set or removed; bad input 400", async () => {
  byId(HAIR_B).metadata = { offer: { ...OFFER, price: 1000 } };
  assert.strictEqual((await call(ctl.setOffer, req({ params: { id: HAIR_B }, body: { ...OFFER, price: 1 } }))).statusCode, 404);
  assert.strictEqual((await call(ctl.removeOffer, req({ params: { id: HAIR_B } }))).statusCode, 404);
  assert.strictEqual(byId(HAIR_B).metadata.offer.price, 1000);
  assert.strictEqual((await call(ctl.setOffer, req({ params: { id: "x" }, body: OFFER }))).statusCode, 400);
  assert.strictEqual((await call(ctl.setOffer, req({ params: { id: RCT_A }, body: { ...OFFER, price: 99999 } }))).statusCode, 400);
  assert.strictEqual((await call(ctl.setOffer, req({ clinicId: null, params: { id: RCT_A }, body: OFFER }))).statusCode, 400);
});

test("O7 a new normal price that no longer fits a current offer is refused; an ended offer is no problem", async () => {
  byId(RCT_A).metadata.offer = OFFER;
  for (const body of [{ price: 2800 }, { price_type: "quote" }]) {
    assert.strictEqual((await call(ctl.updateService, req({ params: { id: RCT_A }, body }))).statusCode, 409);
  }
  assert.strictEqual(byId(RCT_A).price, 3500);
  assert.strictEqual((await call(ctl.updateService, req({ params: { id: RCT_A }, body: { price: 3000 } }))).statusCode, 200);
  byId(RCT_A).metadata.offer = { ...OFFER, starts_on: addDays(TODAY, -9), ends_on: addDays(TODAY, -1) };
  assert.strictEqual((await call(ctl.updateService, req({ params: { id: RCT_A }, body: { price: 2000 } }))).statusCode, 200);
});

test("O8 only admins can set or remove an offer", () => {
  const { requireAdmin } = require("../src/middleware/role");
  const router = require("../src/routes/clinic");
  for (const m of ["put", "delete"]) {
    const layer = router.stack.find((l) => l.route && l.route.path === "/services/:id/offer" && l.route.methods[m]);
    assert.ok(layer && layer.route.stack.some((s) => s.handle === requireAdmin), m);
  }
});
