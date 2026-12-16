"use strict";
/**
 * ============================================================
 * FILE: test/settings.test.js
 * PURPOSE: Tests for the Settings page backend: clinic details (GET /api/clinic,
 * PUT /api/clinic/settings) and POST /api/auth/change-password.
 *
 * WHY THIS FILE EXISTS:
 * Proves that clinic details are checked, can be cleared, only touch the signed-in
 * user's own clinic, never expose the WhatsApp phone number id, and that changing a
 * password needs the current one and signs out every session.
 *
 * HOW IT CONNECTS:
 * Covers src/services/clinicSettingsService.js, src/controllers/clinicController.js,
 * src/services/authService.js (changePassword), src/controllers/authController.js and the
 * route wiring in src/routes/clinic.js and src/routes/auth.js.
 * Uses a FAKE in-memory database (like userScoping.test.js): it proves the code's checks
 * and filters, not anything about the live Supabase database.
 * Run: node --test test/settings.test.js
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

let HASH;
const seedClinics = () => [
  { id: CLINIC_A, name: "Smile Dental", email: "hello@smile.test", phone: "9876543210", address: "MG Road", plan: "starter", status: "active", whatsapp_phone_number_id: "123456789012345", created_at: "2026-11-01", updated_at: "2026-11-01" },
  { id: CLINIC_B, name: "Other Clinic", email: "b@other.test", phone: null, address: null, plan: "starter", status: "active", whatsapp_phone_number_id: null, created_at: "2026-11-01", updated_at: "2026-11-01" },
];
const seedUsers = () => [
  { id: ADMIN_A, email: "admin.a@example.test", full_name: "Admin A", role: "admin", status: "active", clinic_id: CLINIC_A, password_hash: HASH, failed_attempts: 2, reset_token_hash: "old-link", reset_token_expires: "2099-01-01" },
  { id: RECEP_A, email: "recep.a@example.test", full_name: "Recep A", role: "receptionist", status: "disabled", clinic_id: CLINIC_A, password_hash: HASH },
];
const seedTokens = () => [{ user_id: ADMIN_A, token_hash: "t1" }, { user_id: ADMIN_A, token_hash: "t2" }, { user_id: RECEP_A, token_hash: "t3" }];

const db = {
  tables: {},
  queries: [],
  reset() {
    this.tables = { users: seedUsers(), clinics: seedClinics(), refresh_tokens: seedTokens(), audit_logs: [] };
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

const { buildClinicUpdates, toPublicClinic } = require("../src/services/clinicSettingsService");
const clinicController = require("../src/controllers/clinicController");
const authService = require("../src/services/authService");
const authController = require("../src/controllers/authController");

const fakeRes = () => {
  const res = { statusCode: null, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
};
const req = ({ user = { id: ADMIN_A, role: "admin", clinicId: CLINIC_A }, clinicId = CLINIC_A, body = {} } = {}) =>
  ({ user, clinicId, body, headers: {}, connection: {}, params: {}, query: {} });
const clinic = (id) => db.tables.clinics.find((c) => c.id === id);
const user = (id) => db.tables.users.find((u) => u.id === id);

test.before(async () => { HASH = await bcrypt.hash("OldPass123", 4); });
test.beforeEach(() => db.reset());

// ── clinic details: rules ──
test("S1 buildClinicUpdates: trims, lower-cases email, clears optional fields with empty text", () => {
  const { updates, error } = buildClinicUpdates({ name: "  Bright Smiles ", email: " Hi@Bright.TEST ", phone: "", address: "" });
  assert.strictEqual(error, undefined);
  assert.deepStrictEqual(updates, { name: "Bright Smiles", email: "hi@bright.test", phone: null, address: null });
});

test("S2 buildClinicUpdates: refuses bad values with a clear reason", () => {
  assert.match(buildClinicUpdates({ name: "" }).error, /2 to 100/);
  assert.match(buildClinicUpdates({ name: "x".repeat(101) }).error, /2 to 100/);
  assert.match(buildClinicUpdates({ email: "not-an-email" }).error, /valid email/);
  assert.match(buildClinicUpdates({ phone: "12ab34" }).error, /valid phone/);
  assert.match(buildClinicUpdates({ phone: "12345" }).error, /valid phone/);
  assert.match(buildClinicUpdates({ address: "a".repeat(301) }).error, /300/);
  assert.match(buildClinicUpdates({ name: { $ne: 1 } }).error, /must be text/);
  assert.match(buildClinicUpdates({}).error, /Nothing to update/);
  assert.match(buildClinicUpdates({ name: "<img src=x onerror=alert(1)>" }).error, /can't contain < or >/);
  assert.match(buildClinicUpdates({ address: "Road <b>1</b>" }).error, /can't contain < or >/);
});

test("S3 buildClinicUpdates: ignores plan, status, id, whatsapp id and clinic_id in the body", () => {
  const { updates } = buildClinicUpdates({ name: "Ok Name", plan: "pro", status: "suspended", id: CLINIC_B, clinic_id: CLINIC_B, whatsapp_phone_number_id: "999" });
  assert.deepStrictEqual(Object.keys(updates), ["name"]);
});

test("S4 toPublicClinic: says connected yes/no but never returns the WhatsApp id", () => {
  const out = toPublicClinic(seedClinics()[0]);
  assert.strictEqual(out.whatsapp_connected, true);
  assert.ok(!("whatsapp_phone_number_id" in out));
  assert.strictEqual(toPublicClinic(seedClinics()[1]).whatsapp_connected, false);
});

// ── clinic details: handlers ──
test("S5 GET /api/clinic returns only the caller's clinic, without the WhatsApp id", async () => {
  const res = fakeRes();
  await clinicController.getClinic(req(), res);
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.data.clinic.id, CLINIC_A);
  assert.strictEqual(res.body.data.clinic.whatsapp_connected, true);
  assert.ok(!JSON.stringify(res.body).includes("123456789012345"));
});

test("S6 PUT settings updates ONLY the caller's clinic and audits it", async () => {
  const res = fakeRes();
  await clinicController.updateSettings(req({ body: { name: "Smile Dental Care", address: "", clinic_id: CLINIC_B } }), res);
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(clinic(CLINIC_A).name, "Smile Dental Care");
  assert.strictEqual(clinic(CLINIC_A).address, null);
  assert.strictEqual(clinic(CLINIC_B).name, "Other Clinic", "other clinic untouched");
  const w = db.queries.find((q) => q.table === "clinics" && q.op === "update");
  assert.deepStrictEqual(w.filters, [["id", CLINIC_A]]);
  assert.strictEqual(db.tables.audit_logs.filter((a) => a.action === "clinic.settings_changed").length, 1);
  assert.ok(!JSON.stringify(res.body).includes("123456789012345"));
});

test("S7 PUT settings: bad input = 400 and no write", async () => {
  const res = fakeRes();
  await clinicController.updateSettings(req({ body: { email: "nope" } }), res);
  assert.strictEqual(res.statusCode, 400);
  assert.strictEqual(db.queries.filter((q) => q.table === "clinics" && q.op === "update").length, 0);
});

test("S8 super admin without ?clinicId= gets 400 (never 'all clinics', never a crash)", async () => {
  for (const fn of [clinicController.getClinic, clinicController.updateSettings]) {
    const res = fakeRes();
    await fn(req({ user: { id: "s", role: "super_admin", clinicId: null }, clinicId: null, body: { name: "X Name" } }), res);
    assert.strictEqual(res.statusCode, 400);
  }
  assert.strictEqual(db.queries.filter((q) => q.table === "clinics" && q.op === "update").length, 0);
});

test("S9 route wiring: PUT /settings sits behind requireAdmin", () => {
  const { requireAdmin } = require("../src/middleware/role");
  const router = require("../src/routes/clinic");
  const put = router.stack.find((l) => l.route && l.route.path === "/settings");
  assert.ok(put.route.methods.put);
  assert.ok(put.route.stack.some((s) => s.handle === requireAdmin));
});

// ── change password ──
test("P1 right current password: new hash saved, links cleared, ALL sessions signed out, audited", async () => {
  await authService.changePassword(ADMIN_A, "OldPass123", "NewPass456", "1.2.3.4");
  const u = user(ADMIN_A);
  assert.ok(await bcrypt.compare("NewPass456", u.password_hash));
  assert.strictEqual(u.reset_token_hash, null);
  assert.strictEqual(u.failed_attempts, 0);
  assert.deepStrictEqual(db.tables.refresh_tokens.map((t) => t.user_id), [RECEP_A], "only the other user's tokens remain");
  assert.strictEqual(db.tables.audit_logs.filter((a) => a.action === "auth.password_changed").length, 1);
});

test("P2 wrong current password: refused, nothing changed", async () => {
  await assert.rejects(authService.changePassword(ADMIN_A, "Wrong999", "NewPass456", null), /current password is not correct/);
  assert.ok(await bcrypt.compare("OldPass123", user(ADMIN_A).password_hash));
  assert.strictEqual(db.tables.refresh_tokens.length, 3);
});

test("P3 new password equal to the current one is refused", async () => {
  await assert.rejects(authService.changePassword(ADMIN_A, "OldPass123", "OldPass123", null), /different/);
});

test("P4 disabled account can't change its password", async () => {
  await assert.rejects(authService.changePassword(RECEP_A, "OldPass123", "NewPass456", null));
  assert.ok(await bcrypt.compare("OldPass123", user(RECEP_A).password_hash));
});

test("P5 controller: weak new password 400; missing fields 400; success uses req.user only", async () => {
  let res = fakeRes();
  await authController.changePassword(req({ body: { currentPassword: "OldPass123", newPassword: "short" } }), res);
  assert.strictEqual(res.statusCode, 400);
  res = fakeRes();
  await authController.changePassword(req({ body: { newPassword: "NewPass456" } }), res);
  assert.strictEqual(res.statusCode, 400);
  res = fakeRes();
  // a userId in the body must be ignored: the user always comes from the login
  await authController.changePassword(req({ body: { currentPassword: "OldPass123", newPassword: "NewPass456", userId: RECEP_A } }), res);
  assert.strictEqual(res.statusCode, 200);
  assert.ok(await bcrypt.compare("NewPass456", user(ADMIN_A).password_hash));
  assert.ok(await bcrypt.compare("OldPass123", user(RECEP_A).password_hash));
});

test("P6 route wiring: change-password needs verifyToken and has its own rate limit", () => {
  const { verifyToken } = require("../src/middleware/auth");
  const { changePasswordRateLimiter } = require("../src/config/rateLimit");
  const router = require("../src/routes/auth");
  const layer = router.stack.find((l) => l.route && l.route.path === "/change-password");
  assert.ok(layer && layer.route.methods.post);
  const handles = layer.route.stack.map((s) => s.handle);
  assert.strictEqual(handles[0], verifyToken);
  assert.strictEqual(handles[1], changePasswordRateLimiter);
});
