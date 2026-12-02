"use strict";
/**
 * Tests for user-management access rules (Batch 1: user scoping).
 * Covers src/services/userService.js updateUser / disableUser / enableUser
 * and the matching handlers in src/controllers/userController.js.
 * Run: node --test test/userScoping.test.js
 *
 * IMPORTANT: these tests use a FAKE in-memory database that applies the
 * .eq() filters each query sends. They prove which filters and checks the code
 * applies. They do NOT prove anything about the live Supabase database.
 */
const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");

// ─────────────────────────────────────────
// Fake Supabase client (in-memory, applies eq filters, records every query)
// ─────────────────────────────────────────
const CLINIC_A = "11111111-1111-4111-8111-111111111111";
const CLINIC_B = "22222222-2222-4222-8222-222222222222";

const ADMIN_A = "a0000000-0000-4000-8000-000000000001";
const RECEP_A = "a0000000-0000-4000-8000-000000000002";
const DOCTOR_A = "a0000000-0000-4000-8000-000000000003";
const ADMIN_B = "b0000000-0000-4000-8000-000000000001";
const RECEP_B = "b0000000-0000-4000-8000-000000000002";
const SUPER = "c0000000-0000-4000-8000-000000000001";
const SUPER_2 = "c0000000-0000-4000-8000-000000000002";
const NO_CLINIC_ADMIN = "d0000000-0000-4000-8000-000000000001";
const ADMIN_A2 = "a0000000-0000-4000-8000-000000000004"; // added per test when needed

const seedUsers = () => [
  { id: ADMIN_A, email: "admin.a@example.test", full_name: "Admin A", role: "admin", status: "active", clinic_id: CLINIC_A },
  { id: RECEP_A, email: "recep.a@example.test", full_name: "Recep A", role: "receptionist", status: "active", clinic_id: CLINIC_A },
  { id: DOCTOR_A, email: "doctor.a@example.test", full_name: "Doctor A", role: "doctor", status: "disabled", clinic_id: CLINIC_A },
  { id: ADMIN_B, email: "admin.b@example.test", full_name: "Admin B", role: "admin", status: "active", clinic_id: CLINIC_B },
  { id: RECEP_B, email: "recep.b@example.test", full_name: "Recep B", role: "receptionist", status: "disabled", clinic_id: CLINIC_B },
  { id: SUPER, email: "super@example.test", full_name: "Super", role: "super_admin", status: "active", clinic_id: null },
  { id: SUPER_2, email: "super2@example.test", full_name: "Super Two", role: "super_admin", status: "active", clinic_id: CLINIC_A },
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

// Install the fake before anything requires config/supabase (which would
// otherwise throw because SUPABASE_URL is not set in tests).
const supabasePath = path.join(__dirname, "..", "src", "config", "supabase.js");
require.cache[supabasePath] = { id: supabasePath, filename: supabasePath, loaded: true, exports: db };

// Never send real email from tests
const emailService = require("../src/services/emailService");
emailService.sendWelcomeEmail = async () => ({ ok: true });

const userService = require("../src/services/userService");
const userController = require("../src/controllers/userController");
const { UserAccessError } = userService;

// Actors as verifyToken builds req.user
const adminA = { id: ADMIN_A, role: "admin", clinicId: CLINIC_A };
const superAdmin = { id: SUPER, role: "super_admin", clinicId: null };

const userRow = (id) => db.tables.users.find((u) => u.id === id);
const addSecondAdminA = (status = "active") =>
  db.tables.users.push({ id: ADMIN_A2, email: "admin.a2@example.test", full_name: "Admin A2", role: "admin", status, clinic_id: CLINIC_A });
const addSecondAdminB = () =>
  db.tables.users.push({ id: "b0000000-0000-4000-8000-000000000003", email: "admin.b2@example.test", full_name: "Admin B2", role: "admin", status: "active", clinic_id: CLINIC_B });
const writesTo = (table) => db.queries.filter((q) => q.table === table && q.op !== "select");
const userWrites = () => writesTo("users");

const expectAccessError = async (promise, statusCode) => {
  await assert.rejects(promise, (err) => {
    assert.ok(err instanceof UserAccessError, `expected UserAccessError, got ${err && err.name}: ${err && err.message}`);
    assert.strictEqual(err.statusCode, statusCode, err.message);
    return true;
  });
};

test.beforeEach(() => db.reset());

// ─────────────────────────────────────────
// Cross-clinic isolation (confirmation 2)
// ─────────────────────────────────────────
test("admin of clinic A cannot edit a clinic-B user: 404 and no write", async () => {
  await expectAccessError(
    userService.updateUser({ userId: RECEP_B, updates: { full_name: "Hacked" }, updatedByUserId: ADMIN_A, actor: adminA }),
    404
  );
  assert.strictEqual(userRow(RECEP_B).full_name, "Recep B");
  assert.strictEqual(userWrites().length, 0);
});

test("admin of clinic A cannot change a clinic-B user's role: 404 and no write", async () => {
  await expectAccessError(
    userService.updateUser({ userId: ADMIN_B, updates: { role: "receptionist" }, actor: adminA }),
    404
  );
  assert.strictEqual(userRow(ADMIN_B).role, "admin");
  assert.strictEqual(userWrites().length, 0);
});

test("admin of clinic A cannot disable a clinic-B user: 404, no write, tokens kept", async () => {
  db.tables.refresh_tokens.push({ user_id: ADMIN_B, token_hash: "x" });
  await expectAccessError(userService.disableUser({ userId: ADMIN_B, disabledByUserId: ADMIN_A, actor: adminA }), 404);
  assert.strictEqual(userRow(ADMIN_B).status, "active");
  assert.strictEqual(db.tables.refresh_tokens.length, 1);
  assert.strictEqual(userWrites().length, 0);
});

test("admin of clinic A cannot enable a clinic-B user: 404 and no write", async () => {
  await expectAccessError(userService.enableUser({ userId: RECEP_B, enabledByUserId: ADMIN_A, actor: adminA }), 404);
  assert.strictEqual(userRow(RECEP_B).status, "disabled");
  assert.strictEqual(userWrites().length, 0);
});

test("admin with no clinic is refused (fails closed): 403", async () => {
  const noClinic = { id: NO_CLINIC_ADMIN, role: "admin", clinicId: null };
  await expectAccessError(userService.updateUser({ userId: RECEP_A, updates: { full_name: "x" }, actor: noClinic }), 403);
  await expectAccessError(userService.disableUser({ userId: RECEP_A, actor: noClinic }), 403);
  await expectAccessError(userService.enableUser({ userId: DOCTOR_A, actor: noClinic }), 403);
  assert.strictEqual(userWrites().length, 0);
});

test("missing actor is refused (fails closed): 401", async () => {
  await expectAccessError(userService.updateUser({ userId: RECEP_A, updates: { full_name: "x" }, updatedByUserId: ADMIN_A }), 401);
  assert.strictEqual(userWrites().length, 0);
});

// ─────────────────────────────────────────
// Self role change and self-promotion (confirmations 3 and 4)
// ─────────────────────────────────────────
test("admin cannot promote themselves to super_admin: 403", async () => {
  await expectAccessError(userService.updateUser({ userId: ADMIN_A, updates: { role: "super_admin" }, actor: adminA }), 403);
  assert.strictEqual(userRow(ADMIN_A).role, "admin");
  assert.strictEqual(userWrites().length, 0);
});

test("admin cannot change their own role at all (e.g. to doctor): 403", async () => {
  await expectAccessError(userService.updateUser({ userId: ADMIN_A, updates: { role: "doctor" }, actor: adminA }), 403);
  assert.strictEqual(userRow(ADMIN_A).role, "admin");
});

test("admin may resend their own unchanged role alongside a name change", async () => {
  const user = await userService.updateUser({ userId: ADMIN_A, updates: { full_name: "Admin A2", role: "admin" }, actor: adminA });
  assert.strictEqual(user.full_name, "Admin A2");
  assert.strictEqual(userRow(ADMIN_A).role, "admin");
});

test("admin cannot promote another clinic-A user to super_admin: 403", async () => {
  await expectAccessError(userService.updateUser({ userId: RECEP_A, updates: { role: "super_admin" }, actor: adminA }), 403);
  assert.strictEqual(userRow(RECEP_A).role, "receptionist");
  assert.strictEqual(userWrites().length, 0);
});

test("invalid role value is rejected: 400", async () => {
  await expectAccessError(userService.updateUser({ userId: RECEP_A, updates: { role: "owner" }, actor: adminA }), 400);
  assert.strictEqual(userRow(RECEP_A).role, "receptionist");
});

test("fields outside full_name/phone/role are ignored (no clinic_id, status or password changes)", async () => {
  await expectAccessError(
    userService.updateUser({
      userId: RECEP_A,
      updates: { clinic_id: CLINIC_B, status: "active", password_hash: "x", failed_attempts: 0 },
      actor: adminA,
    }),
    400
  );
  await userService.updateUser({ userId: RECEP_A, updates: { full_name: "Recep A2", clinic_id: CLINIC_B }, actor: adminA });
  assert.strictEqual(userRow(RECEP_A).clinic_id, CLINIC_A);
  assert.strictEqual(userWrites()[0].payload.clinic_id, undefined);
});

// ─────────────────────────────────────────
// Super admin accounts (confirmation 1)
// ─────────────────────────────────────────
test("admin cannot edit, disable or enable a super_admin in their own clinic: 403", async () => {
  await expectAccessError(userService.updateUser({ userId: SUPER_2, updates: { full_name: "x" }, actor: adminA }), 403);
  await expectAccessError(userService.updateUser({ userId: SUPER_2, updates: { role: "receptionist" }, actor: adminA }), 403);
  await expectAccessError(userService.disableUser({ userId: SUPER_2, actor: adminA }), 403);
  await expectAccessError(userService.enableUser({ userId: SUPER_2, actor: adminA }), 403);
  assert.strictEqual(userRow(SUPER_2).role, "super_admin");
  assert.strictEqual(userRow(SUPER_2).status, "active");
  assert.strictEqual(userWrites().length, 0);
});

test("super admin can edit, promote, disable and enable users in any clinic", async () => {
  addSecondAdminA();
  addSecondAdminB();
  const u1 = await userService.updateUser({ userId: RECEP_B, updates: { full_name: "Recep B2" }, actor: superAdmin });
  assert.strictEqual(u1.full_name, "Recep B2");
  await userService.updateUser({ userId: ADMIN_B, updates: { role: "super_admin" }, actor: superAdmin });
  assert.strictEqual(userRow(ADMIN_B).role, "super_admin");
  await userService.disableUser({ userId: ADMIN_A, actor: superAdmin });
  assert.strictEqual(userRow(ADMIN_A).status, "disabled");
  await userService.enableUser({ userId: RECEP_B, actor: superAdmin });
  assert.strictEqual(userRow(RECEP_B).status, "active");
  // Super admin queries carry no clinic filter
  assert.ok(userWrites().every((q) => !q.filters.some(([c]) => c === "clinic_id")));
  db.queries = [];
});

test("super admin can manage another super_admin account", async () => {
  await userService.updateUser({ userId: SUPER_2, updates: { full_name: "Super Two B" }, actor: superAdmin });
  await userService.disableUser({ userId: SUPER_2, actor: superAdmin });
  assert.strictEqual(userRow(SUPER_2).status, "disabled");
});

test("super admin cannot change their own role either: 403", async () => {
  await expectAccessError(userService.updateUser({ userId: SUPER, updates: { role: "admin" }, actor: superAdmin }), 403);
  assert.strictEqual(userRow(SUPER).role, "super_admin");
});

// ─────────────────────────────────────────
// Existing behaviour preserved
// ─────────────────────────────────────────
test("admin can rename a receptionist in their own clinic; read and write both carry clinic_id", async () => {
  const user = await userService.updateUser({ userId: RECEP_A, updates: { full_name: "Recep A2", phone: "000" }, actor: adminA });
  assert.strictEqual(user.full_name, "Recep A2");
  const read = db.queries.find((q) => q.table === "users" && q.op === "select");
  const write = userWrites()[0];
  for (const q of [read, write]) {
    assert.deepStrictEqual(q.filters.find(([c]) => c === "clinic_id"), ["clinic_id", CLINIC_A]);
    assert.deepStrictEqual(q.filters.find(([c]) => c === "id"), ["id", RECEP_A]);
  }
  const audit = db.tables.audit_logs.at(-1);
  assert.strictEqual(audit.action, "user.updated");
  assert.strictEqual(audit.user_id, ADMIN_A);
  assert.strictEqual(audit.clinic_id, CLINIC_A);
});

test("admin can change a same-clinic user's role between admin, doctor and receptionist", async () => {
  await userService.updateUser({ userId: RECEP_A, updates: { role: "doctor" }, actor: adminA });
  assert.strictEqual(userRow(RECEP_A).role, "doctor");
});

test("admin can disable a same-clinic user; their refresh tokens are removed", async () => {
  db.tables.refresh_tokens.push({ user_id: RECEP_A, token_hash: "x" }, { user_id: ADMIN_B, token_hash: "y" });
  const user = await userService.disableUser({ userId: RECEP_A, disabledByUserId: ADMIN_A, actor: adminA });
  assert.strictEqual(user.full_name, "Recep A");
  assert.strictEqual(userRow(RECEP_A).status, "disabled");
  assert.deepStrictEqual(db.tables.refresh_tokens.map((t) => t.user_id), [ADMIN_B]);
  assert.strictEqual(db.tables.audit_logs.at(-1).action, "user.disabled");
});

test("admin can enable a same-clinic user; lockout counters reset", async () => {
  Object.assign(userRow(DOCTOR_A), { failed_attempts: 5, locked_until: "2099-01-01T00:00:00Z" });
  await userService.enableUser({ userId: DOCTOR_A, enabledByUserId: ADMIN_A, actor: adminA });
  assert.strictEqual(userRow(DOCTOR_A).status, "active");
  assert.strictEqual(userRow(DOCTOR_A).failed_attempts, 0);
  assert.strictEqual(userRow(DOCTOR_A).locked_until, null);
  assert.strictEqual(db.tables.audit_logs.at(-1).action, "user.enabled");
});

test("nobody can disable their own account: 403", async () => {
  await expectAccessError(userService.disableUser({ userId: ADMIN_A, actor: adminA }), 403);
  assert.strictEqual(userRow(ADMIN_A).status, "active");
});

test("unknown user id: 404", async () => {
  await expectAccessError(
    userService.updateUser({ userId: "e0000000-0000-4000-8000-000000000009", updates: { full_name: "x" }, actor: superAdmin }),
    404
  );
});

test("getClinicUsers still filters by clinic", async () => {
  const users = await userService.getClinicUsers(CLINIC_A);
  assert.ok(users.length > 0);
  const q = db.queries.at(-1);
  assert.deepStrictEqual(q.filters, [["clinic_id", CLINIC_A]]);
});

// ─────────────────────────────────────────
// Controller: status codes reach the client, actor is passed through
// ─────────────────────────────────────────
const fakeRes = () => {
  const res = { statusCode: null, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
};
const fakeReq = (user, params = {}, body = {}, clinicId = user.clinicId) => ({
  user, params, body, clinicId, headers: {}, connection: {},
});

test("controller: cross-clinic update returns 404", async () => {
  const res = fakeRes();
  await userController.updateUser(fakeReq(adminA, { id: RECEP_B }, { full_name: "x" }), res);
  assert.strictEqual(res.statusCode, 404);
  assert.strictEqual(res.body.success, false);
});

test("controller: self-promotion returns 403", async () => {
  const res = fakeRes();
  await userController.updateUser(fakeReq(adminA, { id: ADMIN_A }, { role: "super_admin" }), res);
  assert.strictEqual(res.statusCode, 403);
});

test("controller: invalid role returns 400, empty body returns 400", async () => {
  let res = fakeRes();
  await userController.updateUser(fakeReq(adminA, { id: RECEP_A }, { role: "owner" }), res);
  assert.strictEqual(res.statusCode, 400);
  res = fakeRes();
  await userController.updateUser(fakeReq(adminA, { id: RECEP_A }, {}), res);
  assert.strictEqual(res.statusCode, 400);
});

test("controller: same-clinic update returns 200", async () => {
  const res = fakeRes();
  await userController.updateUser(fakeReq(adminA, { id: RECEP_A }, { full_name: "Recep A3" }), res);
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.data.user.full_name, "Recep A3");
});

test("controller: disable/enable cross-clinic return 404, self-disable 403", async () => {
  let res = fakeRes();
  await userController.disableUser(fakeReq(adminA, { id: ADMIN_B }), res);
  assert.strictEqual(res.statusCode, 404);
  res = fakeRes();
  await userController.enableUser(fakeReq(adminA, { id: RECEP_B }), res);
  assert.strictEqual(res.statusCode, 404);
  res = fakeRes();
  await userController.disableUser(fakeReq(adminA, { id: ADMIN_A }), res);
  assert.strictEqual(res.statusCode, 403);
  assert.strictEqual(userWrites().length, 0);
});

test("controller: enable now validates the id format: 400", async () => {
  const res = fakeRes();
  await userController.enableUser(fakeReq(adminA, { id: "not-a-uuid" }), res);
  assert.strictEqual(res.statusCode, 400);
  assert.strictEqual(db.queries.length, 0);
});

test("controller: createUser still refuses role super_admin for everyone: 403", async () => {
  for (const actor of [adminA, superAdmin]) {
    const res = fakeRes();
    await userController.createUser(
      fakeReq(actor, {}, { email: "new@example.test", fullName: "New", role: "super_admin" }, CLINIC_A),
      res
    );
    assert.strictEqual(res.statusCode, 403);
  }
  assert.strictEqual(db.queries.length, 0);
});

// ─────────────────────────────────────────
// Fix 1: self-disable cannot be bypassed with an uppercase ID
// ─────────────────────────────────────────
test("admin cannot disable themselves using an uppercase version of their ID: 403", async () => {
  addSecondAdminA(); // so the last-admin rule is not what stops it
  await expectAccessError(userService.disableUser({ userId: ADMIN_A.toUpperCase(), actor: adminA }), 403);
  assert.strictEqual(userRow(ADMIN_A).status, "active");
  assert.strictEqual(userWrites().length, 0);
});

test("controller: uppercase self-disable passes ID validation but is refused: 403", async () => {
  addSecondAdminA();
  const res = fakeRes();
  await userController.disableUser(fakeReq(adminA, { id: ADMIN_A.toUpperCase() }), res);
  assert.strictEqual(res.statusCode, 403);
  assert.strictEqual(userRow(ADMIN_A).status, "active");
});

test("uppercase ID of another same-clinic user still works normally", async () => {
  await userService.disableUser({ userId: RECEP_A.toUpperCase(), actor: adminA });
  assert.strictEqual(userRow(RECEP_A).status, "disabled");
});

// ─────────────────────────────────────────
// Fix 2: a clinic keeps at least one active admin
// A clinic admin acting normally is always an active admin, so the rule
// fires for them only if their own account was disabled or demoted a moment
// earlier by a concurrent request. Those tests simulate that state.
// ─────────────────────────────────────────
const adminA2 = { id: ADMIN_A2, role: "admin", clinicId: CLINIC_A };

test("admin cannot disable the last active admin in their clinic: 409", async () => {
  // A2 still holds an admin session, but A2 was disabled a moment ago
  addSecondAdminA("disabled");
  await expectAccessError(userService.disableUser({ userId: ADMIN_A, actor: adminA2 }), 409);
  assert.strictEqual(userRow(ADMIN_A).status, "active");
  assert.strictEqual(userWrites().length, 0);
});

test("admin cannot demote the last active admin: 409", async () => {
  addSecondAdminA("disabled");
  for (const role of ["doctor", "receptionist"]) {
    await expectAccessError(userService.updateUser({ userId: ADMIN_A, updates: { role }, actor: adminA2 }), 409);
  }
  assert.strictEqual(userRow(ADMIN_A).role, "admin");
  assert.strictEqual(userWrites().length, 0);
});

test("super admin is also stopped from disabling or demoting the last active admin: 409", async () => {
  await expectAccessError(userService.disableUser({ userId: ADMIN_A, actor: superAdmin }), 409);
  await expectAccessError(userService.updateUser({ userId: ADMIN_A, updates: { role: "doctor" }, actor: superAdmin }), 409);
  await expectAccessError(userService.updateUser({ userId: ADMIN_A, updates: { role: "super_admin" }, actor: superAdmin }), 409);
  assert.strictEqual(userRow(ADMIN_A).role, "admin");
  assert.strictEqual(userRow(ADMIN_A).status, "active");
});

test("super_admin accounts are not counted as clinic admins", async () => {
  // SUPER_2 is a super_admin whose clinic_id is clinic A; ADMIN_A is the only real admin
  assert.strictEqual(userRow(SUPER_2).clinic_id, CLINIC_A);
  await expectAccessError(userService.disableUser({ userId: ADMIN_A, actor: superAdmin }), 409);
  const countQuery = db.queries.find((q) => q.filters.some(([c, v]) => c === "role" && v === "admin"));
  assert.ok(countQuery, "admin count query was issued");
  assert.deepStrictEqual(
    countQuery.filters,
    [["clinic_id", CLINIC_A], ["role", "admin"], ["status", "active"]]
  );
});

test("disabled admins are not counted as active admins", async () => {
  addSecondAdminA("disabled");
  await expectAccessError(userService.disableUser({ userId: ADMIN_A, actor: superAdmin }), 409);
});

test("admins of another clinic are not counted", async () => {
  addSecondAdminB();
  await expectAccessError(userService.disableUser({ userId: ADMIN_A, actor: superAdmin }), 409);
});

test("admin can disable another admin when another active admin remains", async () => {
  addSecondAdminA();
  const user = await userService.disableUser({ userId: ADMIN_A2, actor: adminA });
  assert.strictEqual(user.full_name, "Admin A2");
  assert.strictEqual(userRow(ADMIN_A2).status, "disabled");
  assert.strictEqual(userRow(ADMIN_A).status, "active");
});

test("admin can demote another admin when another active admin remains", async () => {
  addSecondAdminA();
  await userService.updateUser({ userId: ADMIN_A2, updates: { role: "receptionist" }, actor: adminA });
  assert.strictEqual(userRow(ADMIN_A2).role, "receptionist");
  addSecondAdminB();
  await userService.updateUser({ userId: ADMIN_B, updates: { role: "doctor" }, actor: superAdmin });
  assert.strictEqual(userRow(ADMIN_B).role, "doctor");
});

test("disabling or demoting an already-disabled admin is not blocked", async () => {
  addSecondAdminA("disabled");
  await userService.updateUser({ userId: ADMIN_A2, updates: { role: "doctor" }, actor: adminA });
  assert.strictEqual(userRow(ADMIN_A2).role, "doctor");
});

test("renaming the last admin, or resending role admin, is not blocked", async () => {
  await userService.updateUser({ userId: ADMIN_A, updates: { full_name: "Still Admin", role: "admin" }, actor: adminA });
  assert.strictEqual(userRow(ADMIN_A).full_name, "Still Admin");
});

test("controller: last-admin refusal returns 409", async () => {
  const res = fakeRes();
  await userController.disableUser(fakeReq(superAdmin, { id: ADMIN_A }), res);
  assert.strictEqual(res.statusCode, 409);
  assert.strictEqual(res.body.success, false);
});

test("super_admin can recover a clinic by enabling a disabled admin", async () => {
  userRow(ADMIN_A).status = "disabled";
  Object.assign(userRow(ADMIN_A), { failed_attempts: 5, locked_until: "2099-01-01T00:00:00Z" });
  const res = fakeRes();
  await userController.enableUser(fakeReq(superAdmin, { id: ADMIN_A }), res);
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(userRow(ADMIN_A).status, "active");
  assert.strictEqual(userRow(ADMIN_A).failed_attempts, 0);
  assert.strictEqual(userRow(ADMIN_A).locked_until, null);
});

// ─────────────────────────────────────────
// Intended role policy is unchanged
// ─────────────────────────────────────────
test("clinic admin can promote a same-clinic user to admin", async () => {
  await userService.updateUser({ userId: RECEP_A, updates: { role: "admin" }, actor: adminA });
  assert.strictEqual(userRow(RECEP_A).role, "admin");
});

test("controller: clinic admin can create another admin, always in their own clinic", async () => {
  const res = fakeRes();
  await userController.createUser(
    fakeReq(adminA, {}, { email: "new.admin@example.test", fullName: "New Admin", role: "admin", clinic_id: CLINIC_B, clinicId: CLINIC_B }),
    res
  );
  assert.strictEqual(res.statusCode, 201);
  const created = db.tables.users.find((u) => u.email === "new.admin@example.test");
  assert.strictEqual(created.role, "admin");
  assert.strictEqual(created.clinic_id, CLINIC_A);
});

test("controller: normal edit, disable and enable of a receptionist still return 200", async () => {
  let res = fakeRes();
  await userController.updateUser(fakeReq(adminA, { id: RECEP_A }, { phone: "111" }), res);
  assert.strictEqual(res.statusCode, 200);
  res = fakeRes();
  await userController.disableUser(fakeReq(adminA, { id: RECEP_A }), res);
  assert.strictEqual(res.statusCode, 200);
  res = fakeRes();
  await userController.enableUser(fakeReq(adminA, { id: RECEP_A }), res);
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(userRow(RECEP_A).status, "active");
});
