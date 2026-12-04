"use strict";
/**
 * Tests for src/middleware/knowledgeClinic.js
 * Run: node --test test/knowledgeClinic.test.js
 *
 * IMPORTANT: these tests use a FAKE database. They prove the middleware's own
 * decisions (which clinic ID it picks, which requests it rejects). They do NOT
 * prove database-level isolation; that depends on every query including a
 * clinic_id filter and is covered by later tests against the real functions.
 */
const test = require("node:test");
const assert = require("node:assert");
const { knowledgeClinic } = require("../src/middleware/knowledgeClinic");

const A = "11111111-1111-4111-8111-111111111111"; // clinic A
const B = "22222222-2222-4222-8222-222222222222"; // clinic B
const SUSP = "33333333-3333-4333-8333-333333333333"; // suspended clinic
const MISSING = "44444444-4444-4444-8444-444444444444"; // does not exist

// Fake Supabase client. Records every lookup so tests can inspect it.
const makeDb = ({ error = null, throwError = false } = {}) => {
  const clinics = { [A]: "active", [B]: "active", [SUSP]: "suspended" };
  const calls = [];
  return {
    calls,
    from(table) {
      const q = { table, filters: {} };
      calls.push(q);
      const chain = {
        select(cols) { q.select = cols; return chain; },
        eq(col, val) { q.filters[col] = val; return chain; },
        async maybeSingle() {
          if (throwError) throw new Error("boom with secret db detail");
          if (error) return { data: null, error };
          const status = clinics[q.filters.id];
          return { data: status ? { id: q.filters.id, status } : null, error: null };
        },
      };
      return chain;
    },
  };
};

// Runs the middleware against a fake req/res and reports what happened
const run = async (mw, req) => {
  const out = { nextCalled: false, status: null, body: null };
  const res = {
    status(code) { out.status = code; return res; },
    json(body) { out.body = body; return res; },
  };
  // Fill in defaults on the SAME object, so tests can inspect what the middleware set on it
  req.query = req.query || {};
  req.body = req.body || {};
  req.params = req.params || {};
  await mw(req, res, () => { out.nextCalled = true; });
  return out;
};

const admin = (clinicId) => ({ id: "u-admin", role: "admin", clinicId });
const superAdmin = () => ({ id: "u-super", role: "super_admin", clinicId: null });

test("setup: unknown permission name fails at startup", () => {
  assert.throws(() => knowledgeClinic("NOT_A_REAL_PERMISSION"), /unknown permission/);
});

test("unauthenticated request -> 401, next not called, no database access", async () => {
  const db = makeDb();
  const out = await run(knowledgeClinic("VIEW_KNOWLEDGE", { db }), { user: undefined });
  assert.equal(out.status, 401);
  assert.equal(out.nextCalled, false);
  assert.equal(db.calls.length, 0);
});

test("receptionist and doctor are forbidden (admin/super_admin only) -> 403", async () => {
  for (const role of ["receptionist", "doctor"]) {
    const db = makeDb();
    for (const perm of ["VIEW_KNOWLEDGE", "MANAGE_KNOWLEDGE"]) {
      const out = await run(knowledgeClinic(perm, { db }), { user: { id: "u", role, clinicId: A } });
      assert.equal(out.status, 403, `${role}/${perm}`);
      assert.equal(out.nextCalled, false);
    }
    assert.equal(db.calls.length, 0, "role is checked before any database access");
  }
});

test("admin resolves THEIR clinic and the lookup is filtered by that id", async () => {
  const db = makeDb();
  const req = { user: admin(A) };
  const out = await run(knowledgeClinic("MANAGE_KNOWLEDGE", { db }), req);
  assert.equal(out.nextCalled, true);
  assert.equal(req.knowledgeClinicId, A);
  assert.equal(db.calls.length, 1);
  assert.equal(db.calls[0].table, "clinics");
  assert.equal(db.calls[0].select, "id, status");
  assert.deepEqual(db.calls[0].filters, { id: A });
});

test("TENANT ISOLATION: admin of A cannot override via query, body or params", async () => {
  const db = makeDb();
  const req = {
    user: admin(A),
    query: { clinicId: B, clinic_id: B },
    body: { clinicId: B, clinic_id: B },
    params: { clinicId: B },
  };
  const out = await run(knowledgeClinic("MANAGE_KNOWLEDGE", { db }), req);
  assert.equal(out.nextCalled, true);
  assert.equal(req.knowledgeClinicId, A, "must still be A");
  assert.deepEqual(db.calls.map((c) => c.filters.id), [A], "clinic B was never even looked up");
});

test("TENANT ISOLATION: a clinic B admin only ever gets B", async () => {
  const req = { user: admin(B), query: { clinicId: A } };
  await run(knowledgeClinic("VIEW_KNOWLEDGE", { db: makeDb() }), req);
  assert.equal(req.knowledgeClinicId, B);
});

test("req.knowledgeClinicId is read-only after being set", async () => {
  const req = { user: admin(A) };
  await run(knowledgeClinic("VIEW_KNOWLEDGE", { db: makeDb() }), req);
  assert.throws(() => { req.knowledgeClinicId = B; }, TypeError);
  assert.throws(() => { delete req.knowledgeClinicId; }, TypeError);
  assert.equal(req.knowledgeClinicId, A);
});

test("admin account with no clinic -> 403", async () => {
  const db = makeDb();
  const out = await run(knowledgeClinic("VIEW_KNOWLEDGE", { db }), { user: admin(null) });
  assert.equal(out.status, 403);
  assert.equal(db.calls.length, 0);
});

test("SUPER ADMIN with a valid active clinic -> allowed", async () => {
  const req = { user: superAdmin(), query: { clinicId: B } };
  const out = await run(knowledgeClinic("MANAGE_KNOWLEDGE", { db: makeDb() }), req);
  assert.equal(out.nextCalled, true);
  assert.equal(req.knowledgeClinicId, B);
});

test("SUPER ADMIN: uppercase UUID is normalised to lowercase", async () => {
  const req = { user: superAdmin(), query: { clinicId: B.toUpperCase() } };
  const out = await run(knowledgeClinic("VIEW_KNOWLEDGE", { db: makeDb() }), req);
  assert.equal(out.nextCalled, true);
  assert.equal(req.knowledgeClinicId, B);
});

test("SUPER ADMIN with NO clinic -> 400 (never 'all clinics')", async () => {
  for (const query of [{}, { clinicId: "" }]) {
    const db = makeDb();
    const out = await run(knowledgeClinic("VIEW_KNOWLEDGE", { db }), { user: superAdmin(), query });
    assert.equal(out.status, 400);
    assert.equal(out.nextCalled, false);
    assert.equal(db.calls.length, 0);
  }
});

test("SUPER ADMIN: clinic ID in the BODY is ignored -> still 400", async () => {
  const out = await run(knowledgeClinic("MANAGE_KNOWLEDGE", { db: makeDb() }), {
    user: superAdmin(), body: { clinicId: A, clinic_id: A },
  });
  assert.equal(out.status, 400);
  assert.equal(out.nextCalled, false);
});

test("SUPER ADMIN: invalid or non-string clinicId -> 400", async () => {
  const bad = ["not-a-uuid", "1; drop table clinics", `${A},${B}`, [A, B], { $ne: null }];
  for (const clinicId of bad) {
    const db = makeDb();
    const out = await run(knowledgeClinic("VIEW_KNOWLEDGE", { db }), { user: superAdmin(), query: { clinicId } });
    assert.equal(out.status, 400, JSON.stringify(clinicId));
    assert.equal(out.nextCalled, false);
    assert.equal(db.calls.length, 0);
  }
});

test("SUPER ADMIN: well-formed but unknown clinic -> 404", async () => {
  const out = await run(knowledgeClinic("VIEW_KNOWLEDGE", { db: makeDb() }), { user: superAdmin(), query: { clinicId: MISSING } });
  assert.equal(out.status, 404);
  assert.equal(out.nextCalled, false);
});

test("inactive clinic -> 403 for admin AND super admin", async () => {
  const mw = knowledgeClinic("VIEW_KNOWLEDGE", { db: makeDb() });
  assert.equal((await run(mw, { user: admin(SUSP) })).status, 403);
  assert.equal((await run(mw, { user: superAdmin(), query: { clinicId: SUSP } })).status, 403);
});

test("database error -> 500 with NO internal details and no secrets in logs", async () => {
  const logged = [];
  const orig = console.error;
  console.error = (...a) => logged.push(a.join(" "));
  try {
    const failing = [makeDb({ error: { code: "XX000", message: "secret db detail" } }), makeDb({ throwError: true })];
    for (const db of failing) {
      const out = await run(knowledgeClinic("VIEW_KNOWLEDGE", { db }), { user: admin(A) });
      assert.equal(out.status, 500);
      assert.equal(out.nextCalled, false);
      assert.ok(!JSON.stringify(out.body).includes("secret"));
    }
  } finally {
    console.error = orig;
  }
  assert.ok(logged.length >= 2);
  assert.ok(!logged.some((l) => l.includes("secret")), "logs must not contain DB details");
});

test("integration: real Express chain (fake verifyToken -> knowledgeClinic -> handler)", async () => {
  const express = require("express");
  const db = makeDb();
  const app = express();
  app.use((req, _res, next) => { // stands in for verifyToken
    const who = req.get("x-test-user");
    req.user = who === "adminA" ? admin(A) : who === "super" ? superAdmin() : undefined;
    next();
  });
  app.get("/k", knowledgeClinic("VIEW_KNOWLEDGE", { db }), (req, res) => res.json({ clinic: req.knowledgeClinicId }));
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}/k`;
  try {
    assert.equal((await fetch(base)).status, 401);
    const own = await fetch(`${base}?clinicId=${B}`, { headers: { "x-test-user": "adminA" } });
    assert.deepEqual(await own.json(), { clinic: A });
    assert.equal((await fetch(base, { headers: { "x-test-user": "super" } })).status, 400);
    const sup = await fetch(`${base}?clinicId=${B}`, { headers: { "x-test-user": "super" } });
    assert.deepEqual(await sup.json(), { clinic: B });
  } finally {
    server.close();
  }
});