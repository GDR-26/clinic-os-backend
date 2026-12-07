/**
 * ============================================================
 * FILE: test/knowledgeDelete.test.js
 * PURPOSE: Tests for secure document deletion (RAG Phase 2):
 *          DELETE /api/knowledge/documents/:documentId
 *          src/routes/knowledge.js, src/controllers/knowledgeController.js,
 *          src/services/knowledgeDeleteService.js
 * RUN WITH: node --test test/knowledgeDelete.test.js
 *
 * HOW: a real Express app, the real router, controller, service and
 * knowledgeClinic middleware, real HTTP. Supabase is a fake that records every
 * call. Login is a stand-in that reads the user from a header (except the
 * "no token" test, which uses the REAL verifyToken).
 * These tests do NOT prove the real database function or bucket behave the
 * same way: that is the separate live delete test.
 * ============================================================
 */

process.env.SUPABASE_URL = process.env.SUPABASE_URL || "http://127.0.0.1:9";
process.env.SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || "test-service-key-not-real";
process.env.JWT_SECRET = process.env.JWT_SECRET || "test-jwt-secret-not-real";

const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const rateLimit = require("express-rate-limit");
const { createKnowledgeRouter } = require("../src/routes/knowledge");
const { createKnowledgeController } = require("../src/controllers/knowledgeController");
const { createKnowledgeDeleteService, _internals } = require("../src/services/knowledgeDeleteService");
const { verifyToken } = require("../src/middleware/auth");

const CLINIC_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CLINIC_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ADMIN_A = { id: "11111111-1111-4111-8111-111111111111", role: "admin", clinicId: CLINIC_A };
const ADMIN_B = { id: "22222222-2222-4222-8222-222222222222", role: "admin", clinicId: CLINIC_B };
const SUPER = { id: "33333333-3333-4333-8333-333333333333", role: "super_admin", clinicId: null };
const DOCTOR_A = { id: "44444444-4444-4444-8444-444444444444", role: "doctor", clinicId: CLINIC_A };
const RECEPTIONIST_A = { id: "55555555-5555-4555-8555-555555555555", role: "receptionist", clinicId: CLINIC_A };

const DOC_A_PDF = "d0000000-0000-4000-8000-0000000000a1"; // clinic A, has a stored PDF
const DOC_A_TXT = "d0000000-0000-4000-8000-0000000000a2"; // clinic A, text only
const DOC_B = "d0000000-0000-4000-8000-0000000000b1"; // clinic B

// ─────────────────────────────────────────
// Fake Supabase: documents per clinic + a bucket of files
// ─────────────────────────────────────────
const makeFakeDb = (opts = {}) => {
  const state = {
    clinics: { [CLINIC_A]: "active", [CLINIC_B]: "active", ...(opts.clinics || {}) },
    docs: {
      [DOC_A_PDF]: { clinic: CLINIC_A, storage_path: `${CLINIC_A}/${DOC_A_PDF}/source.pdf` },
      [DOC_A_TXT]: { clinic: CLINIC_A, storage_path: null },
      [DOC_B]: { clinic: CLINIC_B, storage_path: `${CLINIC_B}/${DOC_B}/source.pdf` },
    },
    files: new Set([`${CLINIC_A}/${DOC_A_PDF}/source.pdf`, `${CLINIC_B}/${DOC_B}/source.pdf`]),
    cleanupQueue: [],
    rpcCalls: [],
    listCalls: [],
    removeCalls: [],
    rpcOverride: null, // (name, args) => result
    listOverride: null,
    removeOverride: null,
  };
  const db = {
    state,
    rpc: async (name, args) => {
      state.rpcCalls.push({ name, args });
      if (state.rpcOverride) return state.rpcOverride(name, args);
      if (name !== "delete_knowledge_document") return { data: null, error: { code: "42883" } };
      // Behaves like the live function: clinic-scoped, queues the stored path
      const doc = state.docs[args.p_document_id];
      if (!doc || doc.clinic !== args.p_clinic_id) return { data: { deleted: false }, error: null };
      if (doc.storage_path) state.cleanupQueue.push(doc.storage_path);
      delete state.docs[args.p_document_id];
      return { data: { deleted: true }, error: null };
    },
    storage: {
      from: (bucket) => ({
        list: async (folder, options) => {
          state.listCalls.push({ bucket, folder, options });
          if (state.listOverride) return state.listOverride(folder);
          const prefix = `${folder}/`;
          const data = [...state.files].filter((p) => p.startsWith(prefix)).map((p) => ({ name: p.slice(prefix.length) }));
          return { data, error: null };
        },
        remove: async (paths) => {
          state.removeCalls.push({ bucket, paths });
          if (state.removeOverride) return state.removeOverride(paths);
          paths.forEach((p) => state.files.delete(p));
          return { data: paths.map((name) => ({ name })), error: null };
        },
      }),
    },
    from: (table) => {
      const filters = {};
      const chain = {
        select: () => chain,
        eq: (col, val) => ((filters[col] = val), chain),
        maybeSingle: async () => {
          if (table === "clinics") {
            const status = state.clinics[filters.id];
            return { data: status ? { id: filters.id, status } : null, error: null };
          }
          return { data: null, error: null };
        },
      };
      return chain;
    },
  };
  return db;
};

const silentLog = { error: () => {}, warn: () => {}, log: () => {} };
const passThrough = (req, res, next) => next();

const startApp = async ({ db = makeFakeDb(), limiters, authenticate, log = silentLog, createAuditLog } = {}) => {
  const auditCalls = [];
  const deleteService = createKnowledgeDeleteService({ db, bucket: "clinic-knowledge", log });
  const controller = createKnowledgeController({
    deleteService,
    audit: {
      AUDIT_ACTIONS: { KNOWLEDGE_DELETED: "knowledge.deleted" },
      createAuditLog: createAuditLog || ((entry) => auditCalls.push(entry)),
      getClientIp: () => "203.0.113.5",
    },
  });
  const stubAuth = (req, res, next) => {
    const raw = req.headers["x-test-user"];
    if (!raw) return res.status(401).json({ success: false, message: "Access denied. Please log in to continue." });
    req.user = JSON.parse(raw);
    next();
  };
  const app = express();
  app.use(
    "/api/knowledge",
    authenticate || stubAuth,
    createKnowledgeRouter({ db, controller, limiters: limiters || { general: passThrough, upload: passThrough } })
  );
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const del = async (documentId, { user = ADMIN_A, query = "", headers = {} } = {}) => {
    const h = { ...headers };
    if (user) h["x-test-user"] = JSON.stringify(user);
    const res = await fetch(`${base}/api/knowledge/documents/${documentId}${query}`, { method: "DELETE", headers: h });
    const text = await res.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch (_) {
      body = text;
    }
    return { status: res.status, body, text };
  };
  const close = () => new Promise((resolve) => server.close(resolve));
  return { db, del, close, auditCalls };
};

const withApp = async (opts, fn) => {
  const app = await startApp(opts);
  try {
    await fn(app);
  } finally {
    await app.close();
  }
};

// ─────────────────────────────────────────
// Who may delete
// ─────────────────────────────────────────
test("D1. no login token: 401 (real verifyToken), nothing deleted", async () => {
  await withApp({ authenticate: verifyToken }, async ({ db, del }) => {
    const r = await del(DOC_A_PDF, { user: null });
    assert.equal(r.status, 401);
    assert.equal(db.state.rpcCalls.length, 0);
  });
});

test("D2. doctor and receptionist: 403, nothing deleted", async () => {
  await withApp({}, async ({ db, del }) => {
    for (const user of [DOCTOR_A, RECEPTIONIST_A]) {
      const r = await del(DOC_A_PDF, { user });
      assert.equal(r.status, 403);
    }
    assert.equal(db.state.rpcCalls.length, 0);
    assert.ok(db.state.docs[DOC_A_PDF]);
  });
});

test("D3. super admin without ?clinicId=: 400, nothing deleted", async () => {
  await withApp({}, async ({ db, del }) => {
    const r = await del(DOC_A_PDF, { user: SUPER });
    assert.equal(r.status, 400);
    assert.equal(db.state.rpcCalls.length, 0);
  });
});

test("D4. suspended clinic: 403, nothing deleted", async () => {
  await withApp({ db: makeFakeDb({ clinics: { [CLINIC_A]: "suspended" } }) }, async ({ db, del }) => {
    const r = await del(DOC_A_PDF);
    assert.equal(r.status, 403);
    assert.equal(db.state.rpcCalls.length, 0);
  });
});

// ─────────────────────────────────────────
// Input
// ─────────────────────────────────────────
test("D5. a document id that is not uuid-shaped: 400, database never called", async () => {
  await withApp({}, async ({ db, del }) => {
    for (const bad of ["abc", "1", "..%2F..%2Fx", `${DOC_A_PDF}x`, "zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz", "%20"]) {
      const r = await del(bad);
      assert.equal(r.status, 400, bad);
      assert.equal(r.body.message, "Invalid document id.");
    }
    assert.equal(db.state.rpcCalls.length, 0);
    assert.equal(db.state.listCalls.length, 0);
  });
});

test("D6. upper-case id is accepted and lower-cased before use", async () => {
  await withApp({}, async ({ db, del }) => {
    const r = await del(DOC_A_TXT.toUpperCase());
    assert.equal(r.status, 200);
    assert.equal(db.state.rpcCalls[0].args.p_document_id, DOC_A_TXT);
  });
});

// ─────────────────────────────────────────
// Tenant isolation
// ─────────────────────────────────────────
test("D7. admin of clinic A deleting clinic B's document: 404, B untouched, rpc used clinic A", async () => {
  await withApp({}, async ({ db, del }) => {
    const r = await del(DOC_B);
    assert.equal(r.status, 404);
    assert.equal(r.body.message, "Document not found.");
    assert.deepEqual(db.state.rpcCalls[0].args, { p_clinic_id: CLINIC_A, p_document_id: DOC_B });
    assert.ok(db.state.docs[DOC_B]);
    assert.ok(db.state.files.has(`${CLINIC_B}/${DOC_B}/source.pdf`));
    assert.equal(db.state.listCalls.length, 0);
    assert.equal(db.state.removeCalls.length, 0);
  });
});

test("D8. clinicId in the query is IGNORED for a normal admin", async () => {
  await withApp({}, async ({ db, del }) => {
    const r = await del(DOC_B, { query: `?clinicId=${CLINIC_B}` });
    assert.equal(r.status, 404);
    assert.equal(db.state.rpcCalls[0].args.p_clinic_id, CLINIC_A);
    assert.ok(db.state.docs[DOC_B]);
  });
});

test("D9. a missing id gives the same 404 as another clinic's id (no existence leak)", async () => {
  await withApp({}, async ({ del }) => {
    const other = await del(DOC_B);
    const missing = await del("d0000000-0000-4000-8000-00000000ffff");
    assert.equal(other.status, missing.status);
    assert.equal(other.body.message, missing.body.message);
    assert.deepEqual(Object.keys(other.body).sort(), Object.keys(missing.body).sort());
  });
});

test("D10. super admin with ?clinicId= deletes in THAT clinic only", async () => {
  await withApp({}, async ({ db, del }) => {
    const wrong = await del(DOC_B, { user: SUPER, query: `?clinicId=${CLINIC_A}` });
    assert.equal(wrong.status, 404);
    const right = await del(DOC_B, { user: SUPER, query: `?clinicId=${CLINIC_B}` });
    assert.equal(right.status, 200);
    assert.equal(db.state.docs[DOC_B], undefined);
    assert.deepEqual(db.state.removeCalls[0].paths, [`${CLINIC_B}/${DOC_B}/source.pdf`]);
  });
});

// ─────────────────────────────────────────
// Successful delete and the stored file
// ─────────────────────────────────────────
test("D11. PDF document: database delete first, then only this document's folder is removed", async () => {
  await withApp({}, async ({ db, del, auditCalls }) => {
    const r = await del(DOC_A_PDF);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.data, { document: { id: DOC_A_PDF, deleted: true, stored_file: "removed" } });
    assert.equal(r.body.message, "Document deleted.");
    assert.equal(db.state.docs[DOC_A_PDF], undefined);
    assert.deepEqual(db.state.listCalls.map((c) => [c.bucket, c.folder]), [["clinic-knowledge", `${CLINIC_A}/${DOC_A_PDF}`]]);
    assert.deepEqual(db.state.removeCalls[0].paths, [`${CLINIC_A}/${DOC_A_PDF}/source.pdf`]);
    assert.ok(db.state.files.has(`${CLINIC_B}/${DOC_B}/source.pdf`), "other clinic's file untouched");
    assert.equal(auditCalls[0].details.stored_file, "removed");
  });
});

test("D12. text document: deleted, no file to remove", async () => {
  await withApp({}, async ({ db, del, auditCalls }) => {
    const r = await del(DOC_A_TXT);
    assert.equal(r.status, 200);
    assert.equal(r.body.data.document.stored_file, "none");
    assert.equal(db.state.removeCalls.length, 0);
    assert.equal(auditCalls[0].details.stored_file, "none");
  });
});

test("D13. second delete of the same document: 404", async () => {
  await withApp({}, async ({ del }) => {
    assert.equal((await del(DOC_A_PDF)).status, 200);
    assert.equal((await del(DOC_A_PDF)).status, 404);
  });
});

test("D14. a folder listing with odd names never produces a path outside the folder", async () => {
  const db = makeFakeDb();
  db.state.listOverride = () => ({ data: [{ name: "source.pdf" }, { name: "../../x" }, { name: ".." }, { name: "" }, null, { name: 5 }], error: null });
  await withApp({ db }, async ({ del }) => {
    const r = await del(DOC_A_PDF);
    assert.equal(r.status, 200);
    assert.deepEqual(db.state.removeCalls[0].paths, [`${CLINIC_A}/${DOC_A_PDF}/source.pdf`]);
  });
});

// ─────────────────────────────────────────
// Failures
// ─────────────────────────────────────────
test("D15. storage remove fails: still 200 (document is gone), file left queued for cleanup", async () => {
  const db = makeFakeDb();
  db.state.removeOverride = () => ({ data: null, error: { statusCode: "500", name: "StorageError", message: `secret path ${CLINIC_A}` } });
  const logged = [];
  await withApp({ db, log: { error: (m) => logged.push(m) } }, async ({ del, auditCalls }) => {
    const r = await del(DOC_A_PDF);
    assert.equal(r.status, 200);
    assert.equal(db.state.docs[DOC_A_PDF], undefined);
    assert.deepEqual(db.state.cleanupQueue, [`${CLINIC_A}/${DOC_A_PDF}/source.pdf`]);
    assert.equal(auditCalls[0].details.stored_file, "queued");
    assert.equal(r.body.data.document.stored_file, "queued");
    assert.match(r.body.message, /queued for clean-up/);
    assert.ok(logged.length >= 1, "failure is logged");
    assert.ok(logged.every((m) => !m.includes(CLINIC_A) && !m.includes("secret")));
  });
});

test("D16. storage throws or listing fails: still 200, left for cleanup", async () => {
  for (const override of [
    { listOverride: () => { throw new TypeError("network"); } },
    { listOverride: () => ({ data: null, error: { statusCode: "403" } }) },
  ]) {
    const db = makeFakeDb();
    Object.assign(db.state, override);
    await withApp({ db }, async ({ del, auditCalls }) => {
      const r = await del(DOC_A_PDF);
      assert.equal(r.status, 200);
      assert.equal(auditCalls[0].details.stored_file, "queued");
    });
  }
});

test("D17. database error, throw or odd reply: 500 with a generic message, no file touched, no audit", async () => {
  const cases = [
    () => ({ data: null, error: { code: "XX000", message: `boom ${CLINIC_A} storage_path` } }),
    () => { throw new Error(`socket ${CLINIC_A}`); },
    () => ({ data: null, error: null }),
    () => ({ data: [{ deleted: true }], error: null }),
    () => ({ data: { deleted: "yes" }, error: null }),
  ];
  for (const rpcOverride of cases) {
    const db = makeFakeDb();
    db.state.rpcOverride = rpcOverride;
    await withApp({ db }, async ({ del, auditCalls }) => {
      const r = await del(DOC_A_PDF);
      assert.equal(r.status, 500);
      assert.equal(r.body.message, "The document could not be deleted. Please try again.");
      assert.ok(!r.text.includes(CLINIC_A) && !r.text.includes("storage") && !r.text.includes("boom"));
      assert.equal(db.state.listCalls.length, 0);
      assert.equal(db.state.removeCalls.length, 0);
      assert.equal(auditCalls.length, 0);
    });
  }
});

// ─────────────────────────────────────────
// Audit and rate limit
// ─────────────────────────────────────────
test("D18. audit entry: knowledge.deleted, user, clinic, document id; no title, text or path", async () => {
  await withApp({}, async ({ del, auditCalls }) => {
    await del(DOC_A_PDF);
    assert.equal(auditCalls.length, 1);
    const a = auditCalls[0];
    assert.equal(a.action, "knowledge.deleted");
    assert.equal(a.userId, ADMIN_A.id);
    assert.equal(a.clinicId, CLINIC_A);
    assert.equal(a.entityType, "knowledge_document");
    assert.equal(a.entityId, DOC_A_PDF);
    assert.deepEqual(a.details, { stored_file: "removed" });
    assert.ok(!JSON.stringify(a).includes("source.pdf"));
  });
});

test("D19. the knowledge rate limiter runs before delete", async () => {
  const general = rateLimit({ windowMs: 60000, max: 2, keyGenerator: (req) => (req.user ? req.user.id : req.ip), standardHeaders: true, legacyHeaders: false });
  await withApp({ limiters: { general, upload: passThrough } }, async ({ db, del }) => {
    const codes = [];
    for (let i = 0; i < 3; i++) codes.push((await del("d0000000-0000-4000-8000-00000000ffff")).status);
    assert.deepEqual(codes, [404, 404, 429]);
    assert.equal(db.state.rpcCalls.length, 2);
  });
});

test("D20. admin B cannot touch admin A's document and vice versa (both directions)", async () => {
  await withApp({}, async ({ db, del }) => {
    assert.equal((await del(DOC_A_PDF, { user: ADMIN_B })).status, 404);
    assert.ok(db.state.docs[DOC_A_PDF]);
    assert.equal((await del(DOC_B, { user: ADMIN_A })).status, 404);
    assert.ok(db.state.docs[DOC_B]);
  });
});

test("D21. normalizeDocumentId", () => {
  const { normalizeDocumentId } = _internals;
  assert.equal(normalizeDocumentId(` ${DOC_A_PDF.toUpperCase()} `), DOC_A_PDF);
  assert.equal(normalizeDocumentId(undefined), null);
  assert.equal(normalizeDocumentId(["x"]), null);
  assert.equal(normalizeDocumentId(`${DOC_A_PDF}/..`), null);
});

test("D22. audit log throws or rejects: the completed delete still answers 200", async () => {
  const origError = console.error;
  console.error = () => {};
  try {
    for (const createAuditLog of [
      () => { throw new Error("audit table down"); },
      () => Promise.reject(new Error("audit insert failed")),
    ]) {
      await withApp({ createAuditLog }, async ({ db, del }) => {
        const r = await del(DOC_A_PDF);
        assert.equal(r.status, 200);
        assert.equal(r.body.data.document.deleted, true);
        assert.equal(db.state.docs[DOC_A_PDF], undefined);
        assert.ok(!db.state.files.has(`${CLINIC_A}/${DOC_A_PDF}/source.pdf`));
      });
    }
  } finally {
    console.error = origError;
  }
});

test("D23. a client-supplied path (query or body) is never used for Storage", async () => {
  await withApp({}, async ({ db, del }) => {
    const r = await del(DOC_A_PDF, { query: `?storage_path=${CLINIC_B}/${DOC_B}/source.pdf&path=../${CLINIC_B}` });
    assert.equal(r.status, 200);
    assert.deepEqual(db.state.listCalls.map((c) => c.folder), [`${CLINIC_A}/${DOC_A_PDF}`]);
    assert.deepEqual(db.state.removeCalls.flatMap((c) => c.paths), [`${CLINIC_A}/${DOC_A_PDF}/source.pdf`]);
    assert.ok(db.state.files.has(`${CLINIC_B}/${DOC_B}/source.pdf`));
  });
});
