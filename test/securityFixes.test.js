"use strict";
/**
 * ============================================================
 * FILE: test/securityFixes.test.js
 * PURPOSE: The fixes from the security audit of December 2026 (SEC-01, 04, 13, 15, 30, 40), through
 * the REAL app (src/index.js) with a FAKE in-memory database:
 *   - one refresh request compares one hash, however many people are signed in
 *   - a failed login never tells whether an email address has an account
 *   - an invented internet address (x-forwarded-for) is not saved in the history
 *   - names, services, emails and phones that carry HTML are refused, also by the old booking address
 * The message limit is in chat.test.js, "cancelled five times" in bookingsInSupabase.test.js.
 * Run: node --test test/securityFixes.test.js
 * ============================================================
 */
const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");

const A = "11111111-1111-4111-8111-111111111111";
const ADMIN = "a0000000-0000-4000-8000-000000000001";
const DOCTOR = "a0000000-0000-4000-8000-000000000002";
Object.assign(process.env, {
  JWT_SECRET: "test-jwt-not-real", N8N_BASE_URL: "http://127.0.0.1:9/webhook", N8N_MASTER_API_KEY: "x", N8N_CLINIC_ID: A,
  RUN_BOOKING_CHECKER: "false", RUN_KNOWLEDGE_WORKER: "false", BOOKING_STORE: "supabase", NODE_ENV: "test",
});
const CODE = "<img src=x onerror=alert(1)>";
const T = {};

// ── fake database (only what these addresses use) ──
const db = {
  from(table) {
    let op = "select"; let payload; let joinUsers = false; const f = [];
    const run = () => {
      const rows = (T[table] || []).filter((r) => f.every((x) => x(r)));
      if (op === "insert") (T[table] = T[table] || []).push({ ...payload });
      if (op === "insert") return [{ ...payload }];
      if (op === "update") rows.forEach((r) => Object.assign(r, payload));
      if (op === "delete") T[table] = T[table].filter((r) => !rows.includes(r));
      return rows.map((r) => ({ ...r, ...(joinUsers ? { users: T.users.find((u) => u.id === r.user_id) || null } : {}) }));
    };
    const one = (strict) => async () => { const r = run(); return r.length === 1 || (!strict && !r.length) ? { data: r[0] || null, error: null } : { data: null, error: { message: "not one row" } }; };
    const add = (x) => { f.push(x); return q; };
    const q = {
      select: (c) => { joinUsers = /users\(\*\)/.test(c || ""); return q; },
      insert: (p) => { op = "insert"; payload = p; return q; }, update: (p) => { op = "update"; payload = p; return q; }, delete: () => { op = "delete"; return q; },
      eq: (c, v) => add((r) => r[c] === v), neq: (c, v) => add((r) => r[c] !== v), in: (c, v) => add((r) => v.includes(r[c])), gt: (c, v) => add((r) => r[c] > v), gte: (c, v) => add((r) => r[c] >= v),
      is: () => q, order: () => q, limit: () => q, range: () => q, single: one(true), maybeSingle: one(false),
      then: (ok, bad) => Promise.resolve({ data: run(), error: null }).then(ok, bad),
    };
    return q;
  },
  rpc: async () => ({ data: null, error: null }),
  storage: { from: () => ({}) },
};
const fake = (file, exports) => { const p = path.resolve(__dirname, file); require.cache[p] = { id: p, filename: p, loaded: true, exports }; };
fake("../src/config/supabase.js", db);

// index.js starts its own server: hold it back, the tests open one on a free port
const express = require("express");
const listen = express.application.listen;
express.application.listen = function () { return this; };
const app = require("../src/index");
express.application.listen = listen;

let server; let base; let HASH; let ip = 0;
test.before(async () => {
  HASH = await bcrypt.hash("RightPass1", 4);
  server = listen.call(app, 0); await new Promise((r) => server.once("listening", r)); base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());
test.beforeEach(() => {
  const person = (id, email, role) => ({ id, email, full_name: role, role, status: "active", clinic_id: A, password_hash: HASH, failed_attempts: 0, locked_until: null, phone: null });
  Object.assign(T, {
    clinics: [{ id: A, name: "Test", status: "active" }], business_settings: [], business_closed_dates: [], business_catalog_items: [], appointments: [], refresh_tokens: [], audit_logs: [],
    users: [person(ADMIN, "admin@example.test", "admin"), person(DOCTOR, "doctor@example.test", "doctor")],
  });
});

const call = async (method, url, body, { user, from } = {}) => {
  ip += 1; // another address each time, so the rate limits don't answer first
  const r = await fetch(base + url, {
    method, body: JSON.stringify(body),
    headers: { "content-type": "application/json", "x-forwarded-for": from || `10.7.${ip >> 8}.${ip & 255}`, ...(user ? { authorization: `Bearer ${jwt.sign({ userId: user }, process.env.JWT_SECRET, { expiresIn: "5m" })}` } : {}) },
  });
  return { status: r.status, json: await r.json() };
};
const login = (email, password, o) => call("POST", "/api/auth/login", { email, password }, o);
const refresh = (refreshToken) => call("POST", "/api/auth/refresh", { refreshToken });
/** How many hashes a request compares. */
const compares = async (fn) => { const real = bcrypt.compare; let n = 0; bcrypt.compare = (...a) => { n += 1; return real(...a); }; try { await fn(); } finally { bcrypt.compare = real; } return n; };

// ── SEC-04: refresh ──
test("X1 refresh: works, gives a new token each time, and the used one is dead", async () => {
  const one = (await login("admin@example.test", "RightPass1")).json.data.refreshToken;
  assert.strictEqual(T.refresh_tokens.length, 1);
  assert.ok(!T.refresh_tokens[0].token_hash.includes(one.split(".")[1]), "only a hash is stored");
  const r = await refresh(one);
  assert.strictEqual(r.status, 200);
  assert.strictEqual(jwt.verify(r.json.data.accessToken, process.env.JWT_SECRET).userId, ADMIN);
  assert.notStrictEqual(r.json.data.refreshToken, one);
  assert.strictEqual(T.refresh_tokens.length, 1);
  assert.strictEqual((await refresh(one)).status, 401, "used once = finished");
  assert.strictEqual((await refresh(r.json.data.refreshToken)).status, 200);
});

test("X2 refresh: 200 people signed in, still at most one hash compared; a guess costs none", async () => {
  const mine = (await login("admin@example.test", "RightPass1")).json.data.refreshToken;
  for (let i = 0; i < 200; i++) T.refresh_tokens.push({ id: `other${i}`, user_id: DOCTOR, token_hash: HASH, expires_at: "2099-01-01T00:00:00.000Z" });
  const [id, secret] = mine.split(".");
  const nobody = "00000000-0000-4000-8000-000000000000";
  assert.strictEqual(await compares(async () => assert.strictEqual((await refresh(`${nobody}.${secret}`)).status, 401)), 0, "unknown id");
  assert.strictEqual(await compares(async () => assert.strictEqual((await refresh(secret)).status, 401)), 0, "a token from before this change");
  for (const odd of [`${id}.`, `.${secret}`, `${mine}x`, "x".repeat(5000), { a: 1 }, ["x"]]) {
    assert.strictEqual(await compares(async () => assert.ok([400, 401].includes((await refresh(odd)).status), JSON.stringify(odd).slice(0, 60))), 0);
  }
  assert.strictEqual(await compares(async () => assert.strictEqual((await refresh(`${id}.${nobody}`)).status, 401)), 1, "right id, wrong secret");
  assert.strictEqual(await compares(async () => assert.strictEqual((await refresh(mine)).status, 200)), 1);
});

test("X3 refresh: an expired session and a disabled person get nothing", async () => {
  const token = async () => (await login("doctor@example.test", "RightPass1")).json.data.refreshToken;
  const old = await token(); T.refresh_tokens[0].expires_at = "2020-01-01T00:00:00.000Z";
  assert.strictEqual((await refresh(old)).status, 401);
  const two = await token(); T.users[1].status = "disabled";
  assert.strictEqual((await refresh(two)).status, 401);
});

test("X4 logout ends only this session, and never somebody else's", async () => {
  const mine = (await login("admin@example.test", "RightPass1")).json.data.refreshToken;
  const phone = (await login("admin@example.test", "RightPass1")).json.data.refreshToken;
  const doctor = (await login("doctor@example.test", "RightPass1")).json.data.refreshToken;
  await call("POST", "/api/auth/logout", { refreshToken: doctor }, { user: ADMIN });
  assert.strictEqual((await refresh(doctor)).status, 200, "the admin can't end the doctor's session");
  assert.strictEqual((await call("POST", "/api/auth/logout", { refreshToken: mine }, { user: ADMIN })).status, 200);
  assert.strictEqual((await refresh(mine)).status, 401);
  assert.strictEqual((await refresh(phone)).status, 200);
});

// ── SEC-15: login ──
test("X5 login: unknown email, wrong password, locked and disabled all get the same answer", async () => {
  const unknown = await login("nobody@example.test", "x");
  assert.strictEqual(unknown.status, 401);
  const answers = [];
  for (let i = 0; i < 7; i++) answers.push(await login("admin@example.test", `wrong${i}`)); // locked from the 5th
  assert.ok(new Date(T.users[0].locked_until) > new Date(), "still locks after 5 wrong tries");
  answers.push(await login("admin@example.test", "RightPass1")); // locked: also the right password waits
  T.users[1].status = "disabled"; answers.push(await login("doctor@example.test", "x"));
  for (const a of answers) assert.deepStrictEqual([a.status, a.json.message, Object.keys(a.json)], [401, unknown.json.message, Object.keys(unknown.json)]);
  assert.match((await login("doctor@example.test", "RightPass1")).json.message, /account has been disabled/, "the person themself is told why");
  assert.deepStrictEqual(T.audit_logs.map((l) => l.details.reason || l.action), ["user_not_found", ...Array(4).fill("wrong_password"), "auth.account_locked", "wrong_password", ...Array(3).fill("account_locked"), "wrong_password"], "the history still knows");
});

test("X6 login: an unknown email and a locked account cost one hash too, and nobody else's email is read", async () => {
  assert.strictEqual(await compares(() => login("nobody@example.test", "x")), 1);
  T.users[0].locked_until = "2099-01-01T00:00:00.000Z";
  assert.strictEqual(await compares(() => login("admin@example.test", "x")), 1);
  const from = db.from; const all = [];
  db.from = (table) => { const q = from(table); let filtered = false; const eq = q.eq; q.eq = (...a) => { filtered = true; return eq(...a); }; const then = q.then; q.then = (...a) => { if (table === "users" && !filtered) all.push(table); return then(...a); }; return q; };
  try { await login("doctor@example.test", "RightPass1"); } finally { db.from = from; }
  assert.deepStrictEqual(all, [], "no list of all users");
});

// ── SEC-30: the address in the history ──
test("X7 history: the address Railway saw is saved, not the one the caller invented", async () => {
  await login("nobody@example.test", "x", { from: "1.2.3.4, 10.99.0.7" });
  assert.strictEqual(T.audit_logs.at(-1).ip_address, "10.99.0.7");
});

// ── SEC-01 / SEC-13: HTML ──
test("X8 the old booking address refuses HTML in the name, service, email and phone, and saves nothing", async () => {
  const good = { name: "Asha Rao", phone: "919811122210", service: "Cleaning", booking_time: "2099-01-05T10:00:00+05:30", mail: "asha@example.test" };
  const bad = { name: [CODE, "Ann\u0007", "x".repeat(81), "{{ $json }}", { a: 1 }], service: [CODE, "x".repeat(121)], mail: [`"${CODE}"@example.test`, "no-email", { a: 1 }], phone: [`${CODE}9811122210`.replace("1)", ")"), "<b>9811122210</b>"] };
  for (const [key, values] of Object.entries(bad)) for (const v of values) {
    const r = await call("POST", "/api/proxy/book", { ...good, [key]: v });
    assert.strictEqual(r.status, 400, `${key} ${JSON.stringify(v).slice(0, 40)} ${r.status} ${r.json.message}`);
  }
  assert.deepStrictEqual([T.appointments, T.audit_logs], [[], []]);
  const r = await call("POST", "/api/proxy/book", good); // a normal booking gets past these checks: refused later, for the date
  assert.ok(!/Name|Service|email|phone/.test(r.json.message), r.json.message);
});

test("X9 staff logins: HTML in a name or phone is refused for a new person and for a change", async () => {
  const person = { email: "new@example.test", fullName: "Dr. O'Brien-Rao", role: "doctor", phone: "+91 98111 22210" };
  for (const x of [{ fullName: CODE }, { phone: CODE }, { fullName: ["x"] }]) assert.strictEqual((await call("POST", "/api/users", { ...person, ...x }, { user: ADMIN })).status, 400, JSON.stringify(x));
  assert.strictEqual(T.users.length, 2);
  for (const x of [{ full_name: CODE }, { full_name: "" }, { phone: CODE }]) assert.strictEqual((await call("PUT", `/api/users/${DOCTOR}`, x, { user: ADMIN })).status, 400, JSON.stringify(x));
  assert.strictEqual((await call("PUT", `/api/users/${DOCTOR}`, { full_name: " Dr.  Rao ", phone: "" }, { user: ADMIN })).status, 200);
  assert.deepStrictEqual([T.users[1].full_name, T.users[1].phone], ["Dr. Rao", null]);
});
