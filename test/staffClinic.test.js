"use strict";
/**
 * Tests for src/middleware/staffClinic.js and src/middleware/publicClinic.js
 * (Batch 3: clinic context for the n8n proxy routes).
 * Run: node --test test/staffClinic.test.js
 *
 * IMPORTANT: these tests use a FAKE database. They prove the middleware's own
 * decisions (which clinic it picks, which requests it rejects). They do NOT
 * prove anything about the live Supabase data or the live n8n workflows.
 */
const test = require("node:test");
const assert = require("node:assert");
const { staffClinic } = require("../src/middleware/staffClinic");
const {
  publicClinic,
  getConfiguredClinicId,
  checkClinicActive,
} = require("../src/middleware/publicClinic");

const SMILE = "11111111-1111-4111-8111-111111111111"; // configured clinic (N8N_CLINIC_ID)
const OTHER = "22222222-2222-4222-8222-222222222222"; // another active clinic
const SUSP = "33333333-3333-4333-8333-333333333333"; // suspended clinic
const MISSING = "44444444-4444-4444-8444-444444444444"; // not in the database

const makeDb = ({ clinics, error = null, throwError = false } = {}) => {
  const rows = clinics || { [SMILE]: "active", [OTHER]: "active", [SUSP]: "suspended" };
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
          const status = rows[q.filters.id];
          return { data: status ? { id: q.filters.id, status } : null, error: null };
        },
      };
      return chain;
    },
  };
};

const run = async (mw, req) => {
  const out = { nextCalled: false, status: null, body: null };
  const res = {
    status(code) { out.status = code; return res; },
    json(body) { out.body = body; return res; },
  };
  req.query = req.query || {};
  req.body = req.body || {};
  req.params = req.params || {};
  await mw(req, res, () => { out.nextCalled = true; });
  return out;
};

const staff = (role, clinicId) => ({ id: `u-${role}`, role, clinicId });
const superAdmin = () => ({ id: "u-super", role: "super_admin", clinicId: null });

// Each test sets the env var it needs; restore afterwards
const withClinicEnv = async (value, fn) => {
  const before = process.env.N8N_CLINIC_ID;
  if (value === undefined) delete process.env.N8N_CLINIC_ID;
  else process.env.N8N_CLINIC_ID = value;
  try { return await fn(); } finally {
    if (before === undefined) delete process.env.N8N_CLINIC_ID;
    else process.env.N8N_CLINIC_ID = before;
  }
};

// ─────────────────────────────────────────
// getConfiguredClinicId
// ─────────────────────────────────────────
test("config: N8N_CLINIC_ID is trimmed, lower-cased and must be a UUID", async () => {
  await withClinicEnv(`  ${SMILE.toUpperCase()}  `, () => assert.equal(getConfiguredClinicId(), SMILE));
  await withClinicEnv(undefined, () => assert.equal(getConfiguredClinicId(), null));
  await withClinicEnv("", () => assert.equal(getConfiguredClinicId(), null));
  await withClinicEnv("smile-dental", () => assert.equal(getConfiguredClinicId(), null));
});

test("checkClinicActive: active / suspended / missing / lookup error", async () => {
  assert.deepEqual(await checkClinicActive(makeDb(), SMILE), { ok: true, clinicId: SMILE });
  assert.deepEqual(await checkClinicActive(makeDb(), SUSP), { ok: false, reason: "inactive" });
  assert.deepEqual(await checkClinicActive(makeDb(), MISSING), { ok: false, reason: "not_found" });
  assert.deepEqual(
    await checkClinicActive(makeDb({ error: { code: "XX000", message: "secret detail" } }), SMILE),
    { ok: false, reason: "lookup_failed" }
  );
});

// ─────────────────────────────────────────
// staffClinic — normal staff
// ─────────────────────────────────────────
test("staff of the configured clinic pass; clinic comes from their login", async () => {
  await withClinicEnv(SMILE, async () => {
    for (const role of ["admin", "doctor", "receptionist"]) {
      const db = makeDb();
      const req = { user: staff(role, SMILE) };
      const out = await run(staffClinic({ db }), req);
      assert.equal(out.nextCalled, true, role);
      assert.equal(req.staffClinicId, SMILE);
      assert.equal(db.calls[0].filters.id, SMILE);
    }
  });
});

test("staff: browser-supplied clinic IDs (query, body, params) are ignored", async () => {
  await withClinicEnv(SMILE, async () => {
    // Own clinic is SMILE; the request tries to name OTHER everywhere
    const req = {
      user: staff("receptionist", SMILE),
      query: { clinicId: OTHER, clinic_id: OTHER },
      body: { clinicId: OTHER, clinic_id: OTHER },
      params: { clinicId: OTHER },
    };
    const out = await run(staffClinic({ db: makeDb() }), req);
    assert.equal(out.nextCalled, true);
    assert.equal(req.staffClinicId, SMILE);

    // Own clinic is OTHER; naming SMILE in the request does not let them in
    const req2 = {
      user: staff("admin", OTHER),
      query: { clinicId: SMILE },
      body: { clinic_id: SMILE },
    };
    const out2 = await run(staffClinic({ db: makeDb() }), req2);
    assert.equal(out2.status, 403);
    assert.equal(out2.nextCalled, false);
    assert.equal(req2.staffClinicId, undefined);
  });
});

test("staff of another (active) clinic -> 403 before any database lookup", async () => {
  await withClinicEnv(SMILE, async () => {
    const db = makeDb();
    const out = await run(staffClinic({ db }), { user: staff("admin", OTHER) });
    assert.equal(out.status, 403);
    assert.equal(out.nextCalled, false);
    assert.equal(db.calls.length, 0);
  });
});

test("staff whose clinic is suspended -> 403; missing clinic -> 404", async () => {
  // Suspended: configured clinic itself is suspended
  await withClinicEnv(SUSP, async () => {
    const out = await run(staffClinic({ db: makeDb() }), { user: staff("admin", SUSP) });
    assert.equal(out.status, 403);
    assert.equal(out.nextCalled, false);
  });
  // Missing: configured clinic row does not exist
  await withClinicEnv(MISSING, async () => {
    const out = await run(staffClinic({ db: makeDb() }), { user: staff("admin", MISSING) });
    assert.equal(out.status, 404);
    assert.equal(out.nextCalled, false);
  });
});

test("staff with no clinic on their account -> 403", async () => {
  await withClinicEnv(SMILE, async () => {
    const out = await run(staffClinic({ db: makeDb() }), { user: staff("admin", null) });
    assert.equal(out.status, 403);
    assert.equal(out.nextCalled, false);
  });
});

test("staff: uppercase clinic ID on the account still matches", async () => {
  await withClinicEnv(SMILE, async () => {
    const req = { user: staff("doctor", SMILE.toUpperCase()) };
    const out = await run(staffClinic({ db: makeDb() }), req);
    assert.equal(out.nextCalled, true);
    assert.equal(req.staffClinicId, SMILE);
  });
});

test("staff: not logged in -> 401", async () => {
  await withClinicEnv(SMILE, async () => {
    const out = await run(staffClinic({ db: makeDb() }), { user: undefined });
    assert.equal(out.status, 401);
    assert.equal(out.nextCalled, false);
  });
});

// ─────────────────────────────────────────
// staffClinic — super admin
// ─────────────────────────────────────────
test("super admin without ?clinicId -> 400, never a default", async () => {
  await withClinicEnv(SMILE, async () => {
    const db = makeDb();
    const out = await run(staffClinic({ db }), { user: superAdmin() });
    assert.equal(out.status, 400);
    assert.equal(out.nextCalled, false);
    assert.equal(db.calls.length, 0);
  });
});

test("super admin: clinic in BODY is ignored -> still 400", async () => {
  await withClinicEnv(SMILE, async () => {
    const out = await run(staffClinic({ db: makeDb() }), {
      user: superAdmin(),
      body: { clinicId: SMILE, clinic_id: SMILE },
    });
    assert.equal(out.status, 400);
    assert.equal(out.nextCalled, false);
  });
});

test("super admin: invalid or repeated ?clinicId -> 400", async () => {
  await withClinicEnv(SMILE, async () => {
    for (const bad of ["not-a-uuid", [SMILE, OTHER], "   "]) {
      const out = await run(staffClinic({ db: makeDb() }), { user: superAdmin(), query: { clinicId: bad } });
      assert.equal(out.status, 400, JSON.stringify(bad));
      assert.equal(out.nextCalled, false);
    }
  });
});

test("super admin with ?clinicId=<configured, active> passes", async () => {
  await withClinicEnv(SMILE, async () => {
    const req = { user: superAdmin(), query: { clinicId: SMILE.toUpperCase() } };
    const out = await run(staffClinic({ db: makeDb() }), req);
    assert.equal(out.nextCalled, true);
    assert.equal(req.staffClinicId, SMILE);
  });
});

test("super admin with another clinic -> 403; suspended configured clinic -> 403", async () => {
  await withClinicEnv(SMILE, async () => {
    const out = await run(staffClinic({ db: makeDb() }), { user: superAdmin(), query: { clinicId: OTHER } });
    assert.equal(out.status, 403);
    assert.equal(out.nextCalled, false);
  });
  await withClinicEnv(SUSP, async () => {
    const out = await run(staffClinic({ db: makeDb() }), { user: superAdmin(), query: { clinicId: SUSP } });
    assert.equal(out.status, 403);
    assert.equal(out.nextCalled, false);
  });
});

// ─────────────────────────────────────────
// staffClinic — fail closed
// ─────────────────────────────────────────
test("staff: N8N_CLINIC_ID unset or invalid -> 500, no database lookup", async () => {
  for (const value of [undefined, "", "smile"]) {
    await withClinicEnv(value, async () => {
      const db = makeDb();
      const out = await run(staffClinic({ db }), { user: staff("admin", SMILE) });
      assert.equal(out.status, 500, String(value));
      assert.equal(out.nextCalled, false);
      assert.equal(db.calls.length, 0);
    });
  }
});

test("staff: database error or exception -> 500 without leaking details", async () => {
  await withClinicEnv(SMILE, async () => {
    for (const db of [makeDb({ error: { code: "XX000", message: "secret detail" } }), makeDb({ throwError: true })]) {
      const out = await run(staffClinic({ db }), { user: staff("admin", SMILE) });
      assert.equal(out.status, 500);
      assert.equal(out.nextCalled, false);
      assert.doesNotMatch(JSON.stringify(out.body), /secret/);
    }
  });
});

test("staff: req.staffClinicId cannot be overwritten later", async () => {
  await withClinicEnv(SMILE, async () => {
    const req = { user: staff("admin", SMILE) };
    await run(staffClinic({ db: makeDb() }), req);
    assert.throws(() => { "use strict"; req.staffClinicId = OTHER; });
    assert.equal(req.staffClinicId, SMILE);
  });
});

// ─────────────────────────────────────────
// publicClinic
// ─────────────────────────────────────────
test("public: uses configured N8N_CLINIC_ID; browser clinic IDs ignored", async () => {
  await withClinicEnv(SMILE, async () => {
    const db = makeDb();
    const req = { query: { clinicId: OTHER, clinic_id: OTHER }, body: { clinic_id: OTHER, clinicId: OTHER } };
    const out = await run(publicClinic({ db }), req);
    assert.equal(out.nextCalled, true);
    assert.equal(req.publicClinicId, SMILE);
    assert.equal(db.calls.length, 1);
    assert.equal(db.calls[0].filters.id, SMILE);
  });
});

test("public: N8N_CLINIC_ID unset/invalid -> 503, no database lookup", async () => {
  for (const value of [undefined, "", "not-a-uuid"]) {
    await withClinicEnv(value, async () => {
      const db = makeDb();
      const out = await run(publicClinic({ db }), {});
      assert.equal(out.status, 503, String(value));
      assert.equal(out.nextCalled, false);
      assert.equal(db.calls.length, 0);
    });
  }
});

test("public: configured clinic suspended -> 403; missing -> 503; db error -> 503", async () => {
  await withClinicEnv(SUSP, async () => {
    const out = await run(publicClinic({ db: makeDb() }), {});
    assert.equal(out.status, 403);
    assert.equal(out.nextCalled, false);
  });
  await withClinicEnv(MISSING, async () => {
    const out = await run(publicClinic({ db: makeDb() }), {});
    assert.equal(out.status, 503);
    assert.equal(out.nextCalled, false);
  });
  await withClinicEnv(SMILE, async () => {
    for (const db of [makeDb({ error: { code: "XX000", message: "secret detail" } }), makeDb({ throwError: true })]) {
      const out = await run(publicClinic({ db }), {});
      assert.equal(out.status, 503);
      assert.equal(out.nextCalled, false);
      assert.doesNotMatch(JSON.stringify(out.body), /secret/);
    }
  });
});

// ─────────────────────────────────────────
// Hotfix: clinic IDs that are valid Postgres uuids but NOT strict RFC 4122
// (e.g. created by hand or by a seed script). Live Smile Dental's ID is one.
// ─────────────────────────────────────────
const HANDMADE = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"; // version digit 'c', variant 'd'

test("hotfix: non-RFC but valid uuid-shaped N8N_CLINIC_ID is accepted", async () => {
  await withClinicEnv(HANDMADE.toUpperCase(), () => assert.equal(getConfiguredClinicId(), HANDMADE));
  // still rejects anything that is not uuid-shaped
  for (const bad of ["aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeee", "gggggggg-bbbb-cccc-dddd-eeeeeeeeeeee", "aaaaaaaabbbbccccddddeeeeeeeeeeee", "'" + HANDMADE + "'"]) {
    await withClinicEnv(bad, () => assert.equal(getConfiguredClinicId(), null, bad));
  }
});

test("hotfix: public route works with a non-RFC configured clinic", async () => {
  await withClinicEnv(HANDMADE, async () => {
    const db = makeDb({ clinics: { [HANDMADE]: "active" } });
    const req = {};
    const out = await run(publicClinic({ db }), req);
    assert.equal(out.nextCalled, true);
    assert.equal(req.publicClinicId, HANDMADE);
  });
});

test("hotfix: staff and super admin work with a non-RFC configured clinic", async () => {
  await withClinicEnv(HANDMADE, async () => {
    const db = makeDb({ clinics: { [HANDMADE]: "active" } });
    const req = { user: staff("doctor", HANDMADE) };
    const out = await run(staffClinic({ db }), req);
    assert.equal(out.nextCalled, true);
    assert.equal(req.staffClinicId, HANDMADE);

    const req2 = { user: superAdmin(), query: { clinicId: HANDMADE.toUpperCase() } };
    const out2 = await run(staffClinic({ db }), req2);
    assert.equal(out2.nextCalled, true);
    assert.equal(req2.staffClinicId, HANDMADE);

    // a different (also non-RFC) clinic is still refused
    const out3 = await run(staffClinic({ db }), { user: staff("admin", "bbbbbbbb-cccc-dddd-eeee-ffffffffffff") });
    assert.equal(out3.status, 403);
  });
});
