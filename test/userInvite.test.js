"use strict";
/**
 * ============================================================
 * FILE: test/userInvite.test.js
 * PURPOSE: Tests for staff invite links ("Set your password") that replace
 * emailed temporary passwords.
 *
 * WHY THIS FILE EXISTS:
 * The old code emailed a guessable password (first name + 2 digits + 2
 * characters of the clinic id). These tests prove that:
 *  - a new account has NO usable password until the person sets one,
 *  - the email carries a one-time link whose token is stored only as a hash,
 *  - the link works once, expires, and dies when the account is disabled,
 *  - "Resend invite" follows the same clinic rules as edit/disable,
 *  - names are HTML-escaped in the email.
 *
 * HOW IT CONNECTS:
 * Covers src/services/userService.js (createUser, resendInvite, disableUser),
 * src/services/authService.js (resetPassword), src/services/emailService.js
 * (sendInviteEmail) and src/controllers/userController.js.
 * Uses a FAKE in-memory database (same as userScoping.test.js). It proves the
 * code's checks and filters, not anything about the live Supabase database.
 * Run: node --test test/userInvite.test.js
 * ============================================================
 */
const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");
const bcrypt = require("bcryptjs");

const CLINIC_A = "11111111-1111-4111-8111-111111111111";
const CLINIC_B = "22222222-2222-4222-8222-222222222222";
const ADMIN_A = "a0000000-0000-4000-8000-000000000001";
const RECEP_A = "a0000000-0000-4000-8000-000000000002";
const DOCTOR_A = "a0000000-0000-4000-8000-000000000003";
const SUPER_A = "c0000000-0000-4000-8000-000000000002";
const RECEP_B = "b0000000-0000-4000-8000-000000000002";

const seedUsers = () => [
  { id: ADMIN_A, email: "admin.a@example.test", full_name: "Admin A", role: "admin", status: "active", clinic_id: CLINIC_A },
  { id: RECEP_A, email: "recep.a@example.test", full_name: "Recep A", role: "receptionist", status: "active", clinic_id: CLINIC_A, password_hash: "old", phone: "9000000001", last_login: null },
  { id: DOCTOR_A, email: "doctor.a@example.test", full_name: "Doctor A", role: "doctor", status: "disabled", clinic_id: CLINIC_A },
  { id: SUPER_A, email: "super2@example.test", full_name: "Super Two", role: "super_admin", status: "active", clinic_id: CLINIC_A },
  { id: RECEP_B, email: "recep.b@example.test", full_name: "Recep B", role: "receptionist", status: "active", clinic_id: CLINIC_B },
];

const db = {
  tables: {},
  queries: [],
  reset() {
    this.tables = { users: seedUsers(), refresh_tokens: [], audit_logs: [] };
    this.queries = [];
  },
  from(table) {
    const q = { table, op: "select", filters: [], payload: null };
    db.queries.push(q);
    // UUID columns match regardless of letter case, like Postgres uuid
    const same = (c, a, b) =>
      /(^|_)id$/.test(c) && typeof a === "string" && typeof b === "string"
        ? a.toLowerCase() === b.toLowerCase()
        : a === b;
    const matches = () =>
      (db.tables[table] || []).filter((row) => q.filters.every(([c, v]) => same(c, row[c], v)));
    const pick = (row) => {
      if (!row || !q.columns) return row ? { ...row } : row;
      const out = {};
      for (const c of q.columns.split(",").map((x) => x.trim())) out[c] = row[c];
      return out;
    };
    const run = () => {
      if (q.op === "insert") {
        db.tables[table].push({ ...q.payload });
        return [q.payload];
      }
      const rows = matches();
      if (q.op === "update") rows.forEach((r) => Object.assign(r, q.payload));
      if (q.op === "delete") db.tables[table] = db.tables[table].filter((r) => !rows.includes(r));
      return rows;
    };
    const chain = {
      select(cols) { q.columns = cols; return chain; },
      eq(col, val) { q.filters.push([col, val]); return chain; },
      order() { return chain; },
      update(payload) { q.op = "update"; q.payload = payload; return chain; },
      delete() { q.op = "delete"; return chain; },
      insert(payload) { q.op = "insert"; q.payload = payload; return chain; },
      async maybeSingle() {
        const rows = run();
        if (rows.length > 1) return { data: null, error: { message: "multiple rows" } };
        return { data: pick(rows[0]) || null, error: null };
      },
      async single() {
        const rows = run();
        if (rows.length !== 1) return { data: null, error: { message: "not exactly one row" } };
        return { data: pick(rows[0]), error: null };
      },
      then(resolve, reject) {
        try { resolve({ data: run().map(pick), error: null }); } catch (e) { reject(e); }
      },
    };
    return chain;
  },
};

const supabasePath = path.join(__dirname, "..", "src", "config", "supabase.js");
require.cache[supabasePath] = { id: supabasePath, filename: supabasePath, loaded: true, exports: db };

// Capture invite emails instead of sending them
const emailService = require("../src/services/emailService");
const realSendInviteEmail = emailService.sendInviteEmail;
let sent = [];
let emailFails = false;
emailService.sendInviteEmail = async (msg) => {
  if (emailFails) throw new Error("Email webhook error (500)");
  sent.push(msg);
  return { ok: true };
};

const userService = require("../src/services/userService");
const userController = require("../src/controllers/userController");
const authService = require("../src/services/authService");
const { UserAccessError } = userService;

const adminA = { id: ADMIN_A, role: "admin", clinicId: CLINIC_A };

const userRow = (id) => db.tables.users.find((u) => u.id === id);
const byEmail = (e) => db.tables.users.find((u) => u.email === e);
const tokenFrom = (url) => new URL(url).searchParams.get("token");
const auditOf = (action) => db.tables.audit_logs.filter((a) => a.action === action);

const fakeRes = () => {
  const res = { statusCode: null, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
};
const fakeReq = (user, params = {}, body = {}, clinicId = user.clinicId) => ({
  user, params, body, clinicId, headers: {}, connection: {},
});
const expectAccessError = async (promise, statusCode) => {
  await assert.rejects(promise, (err) => {
    assert.ok(err instanceof UserAccessError, `expected UserAccessError, got ${err && err.name}: ${err && err.message}`);
    assert.strictEqual(err.statusCode, statusCode, err.message);
    return true;
  });
};

test.beforeEach(() => {
  db.reset();
  sent = [];
  emailFails = false;
  process.env.FRONTEND_URL = "https://app.example.test/";
});

const createPriya = (extra = {}) =>
  userService.createUser({
    email: "Priya.New@Example.test", fullName: "Priya Nair", role: "doctor", phone: null,
    clinicId: CLINIC_A, createdByUserId: ADMIN_A, ipAddress: "1.2.3.4", ...extra,
  });

// ─────────────────────────────────────────
// Creating a staff member
// ─────────────────────────────────────────

test("I1 new account gets NO guessable password: old pattern and blank fail", async () => {
  const { user } = await createPriya();
  const row = userRow(user.id);
  assert.ok(row.password_hash && row.password_hash.startsWith("$2"), "password_hash must be a bcrypt hash");
  const suffix = CLINIC_A.replace(/-/g, "").slice(-2);
  // A few guesses in the old "firstname + 2 digits + clinic suffix" pattern
  for (const n of [10, 47, 99]) {
    assert.strictEqual(await bcrypt.compare(`priya${n}${suffix}`, row.password_hash), false);
  }
  assert.strictEqual(await bcrypt.compare("", row.password_hash), false);
});

test("I2 the email carries a one-time link; only a HASH of the token is stored", async () => {
  const { user, inviteEmailSent } = await createPriya();
  assert.strictEqual(inviteEmailSent, true);
  assert.strictEqual(sent.length, 1);
  const msg = sent[0];
  assert.strictEqual(msg.to, "priya.new@example.test", "goes to the new person's own (normalised) email");
  assert.ok(!("tempPassword" in msg), "no password in the email");
  const url = new URL(msg.setPasswordUrl);
  assert.strictEqual(url.origin + url.pathname, "https://app.example.test/reset-password", "no double slash");
  assert.strictEqual(url.searchParams.get("email"), "priya.new@example.test");
  assert.strictEqual(url.searchParams.get("invite"), "1");
  const token = url.searchParams.get("token");
  assert.ok(token.length >= 40, "token must be long and random");
  const row = userRow(user.id);
  assert.notStrictEqual(row.reset_token_hash, token, "raw token must never be stored");
  assert.ok(await bcrypt.compare(token, row.reset_token_hash));
  assert.strictEqual(msg.expiresInHours, 72);
});

test("I3 the link expires after about 72 hours", async () => {
  const before = Date.now();
  const { user } = await createPriya();
  const ms = new Date(userRow(user.id).reset_token_expires).getTime() - before;
  assert.ok(ms > 71.9 * 3600e3 && ms < 72.1 * 3600e3, `expiry was ${ms} ms`);
});

test("I4 two invites never share a token", async () => {
  await createPriya();
  await createPriya({ email: "other@example.test", fullName: "Priya Nair" });
  assert.notStrictEqual(tokenFrom(sent[0].setPasswordUrl), tokenFrom(sent[1].setPasswordUrl));
});

test("I5 full flow: the link sets the password once; a second use fails", async () => {
  await createPriya();
  const token = tokenFrom(sent[0].setPasswordUrl);
  await authService.resetPassword("priya.new@example.test", token, "MyOwnPass1", "1.2.3.4");
  const row = byEmail("priya.new@example.test");
  assert.ok(await bcrypt.compare("MyOwnPass1", row.password_hash));
  assert.strictEqual(row.reset_token_hash, null);
  await assert.rejects(authService.resetPassword("priya.new@example.test", token, "Another12", null));
});

test("I6 an expired link is refused", async () => {
  await createPriya();
  const token = tokenFrom(sent[0].setPasswordUrl);
  byEmail("priya.new@example.test").reset_token_expires = new Date(Date.now() - 1000).toISOString();
  await assert.rejects(authService.resetPassword("priya.new@example.test", token, "MyOwnPass1", null), /expired/);
});

test("I7 email failure: account still created, admin is told honestly (no fake 'sent')", async () => {
  emailFails = true;
  const res = fakeRes();
  await userController.createUser(fakeReq(adminA, {}, { email: "x@example.test", fullName: "X Y", role: "receptionist" }), res);
  assert.strictEqual(res.statusCode, 201);
  assert.strictEqual(res.body.data.invite_email_sent, false);
  assert.match(res.body.message, /could not be sent/);
  assert.ok(byEmail("x@example.test"));
});

test("I8 FRONTEND_URL missing: no broken 'undefined/...' link is emailed", async () => {
  delete process.env.FRONTEND_URL;
  const { inviteEmailSent } = await createPriya();
  assert.strictEqual(inviteEmailSent, false);
  assert.strictEqual(sent.length, 0);
});

test("I9 controller: success message and response never contain the token or a hash", async () => {
  const res = fakeRes();
  await userController.createUser(fakeReq(adminA, {}, { email: "z@example.test", fullName: "Zed", role: "doctor" }), res);
  assert.strictEqual(res.statusCode, 201);
  assert.strictEqual(res.body.data.invite_email_sent, true);
  assert.match(res.body.message, /Invite sent to z@example.test/);
  const body = JSON.stringify(res.body);
  assert.ok(!body.includes(tokenFrom(sent[0].setPasswordUrl)));
  assert.ok(!/reset_token|password_hash/.test(body));
  assert.strictEqual(auditOf("user.created").length, 1);
});

test("I10 generateTempPassword is gone", () => {
  assert.strictEqual(userService.generateTempPassword, undefined);
});

// ─────────────────────────────────────────
// Resend invite
// ─────────────────────────────────────────

test("R1 resend: new link to the person's OWN email; the old link stops working", async () => {
  await createPriya();
  const id = byEmail("priya.new@example.test").id;
  const oldToken = tokenFrom(sent[0].setPasswordUrl);
  await userService.resendInvite({ userId: id, actor: adminA, ipAddress: null });
  assert.strictEqual(sent.length, 2);
  assert.strictEqual(sent[1].to, "priya.new@example.test");
  const newToken = tokenFrom(sent[1].setPasswordUrl);
  assert.notStrictEqual(newToken, oldToken);
  await assert.rejects(authService.resetPassword("priya.new@example.test", oldToken, "MyOwnPass1", null));
  await authService.resetPassword("priya.new@example.test", newToken, "MyOwnPass1", null);
  assert.strictEqual(auditOf("user.invite_sent").length, 1);
});

test("R2 resend is clinic-scoped: clinic A admin -> clinic B user = 404, no write, no email", async () => {
  await expectAccessError(userService.resendInvite({ userId: RECEP_B, actor: adminA }), 404);
  assert.strictEqual(sent.length, 0);
  assert.strictEqual(userRow(RECEP_B).reset_token_hash, undefined);
  const writes = db.queries.filter((q) => q.table === "users" && q.op === "update");
  assert.strictEqual(writes.length, 0);
});

test("R3 resend to a super_admin by a clinic admin = 403", async () => {
  await expectAccessError(userService.resendInvite({ userId: SUPER_A, actor: adminA }), 403);
  assert.strictEqual(sent.length, 0);
});

test("R4 resend to yourself = 400 (use Forgot password)", async () => {
  await expectAccessError(userService.resendInvite({ userId: ADMIN_A, actor: adminA }), 400);
});

test("R5 resend to a disabled account = 409, nothing sent", async () => {
  await expectAccessError(userService.resendInvite({ userId: DOCTOR_A, actor: adminA }), 409);
  assert.strictEqual(sent.length, 0);
});

test("R6 resend: email failure = 502 and the attempt is audited", async () => {
  emailFails = true;
  await expectAccessError(userService.resendInvite({ userId: RECEP_A, actor: adminA }), 502);
  const a = auditOf("user.invite_sent");
  assert.strictEqual(a.length, 1);
  assert.strictEqual(a[0].details.emailSent, false);
});

test("R7 resend write carries the clinic filter (defence in depth)", async () => {
  await userService.resendInvite({ userId: RECEP_A, actor: adminA });
  const w = db.queries.find((q) => q.table === "users" && q.op === "update");
  assert.ok(w.filters.some(([c, v]) => c === "clinic_id" && v === CLINIC_A));
});

test("R8 actor with no clinic fails closed (403); missing actor 401", async () => {
  await expectAccessError(userService.resendInvite({ userId: RECEP_A, actor: { id: ADMIN_A, role: "admin" } }), 403);
  await expectAccessError(userService.resendInvite({ userId: RECEP_A, actor: null }), 401);
});

test("R9 controller: bad id 400, cross-clinic 404, same clinic 200", async () => {
  let res = fakeRes();
  await userController.resendInvite(fakeReq(adminA, { id: "not-a-uuid" }), res);
  assert.strictEqual(res.statusCode, 400);
  res = fakeRes();
  await userController.resendInvite(fakeReq(adminA, { id: RECEP_B }), res);
  assert.strictEqual(res.statusCode, 404);
  res = fakeRes();
  await userController.resendInvite(fakeReq(adminA, { id: RECEP_A }), res);
  assert.strictEqual(res.statusCode, 200);
  assert.match(res.body.message, /recep.a@example.test/);
  assert.ok(!JSON.stringify(res.body).includes(tokenFrom(sent[0].setPasswordUrl)));
});

// ─────────────────────────────────────────
// Disabled accounts and old links
// ─────────────────────────────────────────

test("D1 disabling someone cancels their unused link", async () => {
  await userService.resendInvite({ userId: RECEP_A, actor: adminA });
  const token = tokenFrom(sent[0].setPasswordUrl);
  await userService.disableUser({ userId: RECEP_A, actor: adminA });
  assert.strictEqual(userRow(RECEP_A).reset_token_hash, null);
  await assert.rejects(authService.resetPassword("recep.a@example.test", token, "MyOwnPass1", null));
});

test("D2 a disabled account cannot use a valid link even if one exists", async () => {
  await userService.resendInvite({ userId: RECEP_A, actor: adminA });
  const token = tokenFrom(sent[0].setPasswordUrl);
  userRow(RECEP_A).status = "disabled"; // e.g. disabled by an older code path
  await assert.rejects(authService.resetPassword("recep.a@example.test", token, "MyOwnPass1", null));
  assert.strictEqual(userRow(RECEP_A).password_hash, "old");
});

// ─────────────────────────────────────────
// Staff list and the email itself
// ─────────────────────────────────────────

test("L1 staff list includes phone and last_login but never hashes or tokens", async () => {
  const users = await userService.getClinicUsers(CLINIC_A);
  const q = db.queries.find((x) => x.table === "users" && x.op === "select");
  assert.match(q.columns, /phone/);
  assert.match(q.columns, /last_login/);
  assert.ok(!/password_hash|reset_token/.test(q.columns));
  assert.ok(users.every((u) => !("password_hash" in u)));
});

test("E1 invite email escapes names and has no password", async () => {
  const calls = [];
  const realFetch = global.fetch;
  global.fetch = async (url, opts) => { calls.push(JSON.parse(opts.body)); return { ok: true, json: async () => ({}) }; };
  try {
    await realSendInviteEmail({
      to: "a@example.test",
      name: '<script>alert(1)</script><a href="https://evil.example">x</a>',
      role: "doctor",
      setPasswordUrl: "https://app.example.test/reset-password?token=abc&email=a%40example.test&invite=1",
      expiresInHours: 72,
    });
  } finally {
    global.fetch = realFetch;
  }
  const { html, subject } = calls[0];
  assert.ok(!html.includes("<script>"));
  assert.ok(html.includes("&lt;script&gt;"));
  assert.ok(!html.includes('href="https://evil.example"'));
  assert.ok(html.includes("token=abc&amp;email="), "link is escaped but still works in the email");
  assert.ok(!/temporary password/i.test(html));
  assert.match(subject, /Set your password/);
});
