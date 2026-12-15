/**
 * ============================================================
 * FILE: test/knowledgeList.test.js
 * PURPOSE: Tests for listing documents and retrying a failed one (RAG Phase 4):
 *          GET  /api/knowledge/documents
 *          POST /api/knowledge/documents/:documentId/retry
 *          src/routes/knowledge.js, src/controllers/knowledgeController.js,
 *          src/services/knowledgeListService.js
 * RUN WITH: node --test test/knowledgeList.test.js
 *
 * HOW: a real Express app, the real router, controller, service and
 * knowledgeClinic middleware, real HTTP. Supabase is a fake that records every
 * call and behaves like the planned SQL functions (clinic-scoped).
 * These tests do NOT prove the real SQL functions behave the same way: that is
 * the separate live test after the SQL is applied.
 * ============================================================
 */

process.env.SUPABASE_URL = process.env.SUPABASE_URL || "http://127.0.0.1:9";
process.env.SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || "test-service-key-not-real";
process.env.JWT_SECRET = process.env.JWT_SECRET || "test-jwt-secret-not-real";

const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const rateLimit = require("express-rate-limit");
const { createKnowledgeRouter } = require("../src/routes/knowledge");
const { createKnowledgeController } = require("../src/controllers/knowledgeController");
const { createKnowledgeListService, _internals } = require("../src/services/knowledgeListService");
const { verifyToken } = require("../src/middleware/auth");

const CLINIC_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CLINIC_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ADMIN_A = { id: "11111111-1111-4111-8111-111111111111", role: "admin", clinicId: CLINIC_A };
const ADMIN_B = { id: "22222222-2222-4222-8222-222222222222", role: "admin", clinicId: CLINIC_B };
const SUPER = { id: "33333333-3333-4333-8333-333333333333", role: "super_admin", clinicId: null };
const DOCTOR_A = { id: "44444444-4444-4444-8444-444444444444", role: "doctor", clinicId: CLINIC_A };
const RECEPTIONIST_A = { id: "55555555-5555-4555-8555-555555555555", role: "receptionist", clinicId: CLINIC_A };

const DOC_A_OK = "d0000000-0000-4000-8000-0000000000a1"; // clinic A, ready
const DOC_A_FAILED = "d0000000-0000-4000-8000-0000000000a2"; // clinic A, failed
const DOC_A_BUSY = "d0000000-0000-4000-8000-0000000000a3"; // clinic A, processing
const DOC_B_FAILED = "d0000000-0000-4000-8000-0000000000b1"; // clinic B, failed

// ─────────────────────────────────────────
// Fake Supabase: documents per clinic; the two functions behave like the planned SQL
// ─────────────────────────────────────────
const makeFakeDb = (opts = {}) => {
  const state = {
    clinics: { [CLINIC_A]: "active", [CLINIC_B]: "active", ...(opts.clinics || {}) },
    docs: {
      [DOC_A_OK]: { clinic: CLINIC_A, title: "FAQ", source_type: "text", status: "active", chunks: 3, created_at: "2026-12-09T10:00:00Z", job: { status: "completed", attempt_count: 1, max_attempts: 3, error_message: null } },
      [DOC_A_FAILED]: { clinic: CLINIC_A, title: "Scan.pdf", source_type: "pdf", status: "failed", chunks: 0, created_at: "2026-12-10T10:00:00Z", job: { status: "failed", attempt_count: 1, max_attempts: 3, error_message: "No readable text was found in the document." } },
      [DOC_A_BUSY]: { clinic: CLINIC_A, title: "New", source_type: "text", status: "processing", chunks: 0, created_at: "2026-12-11T10:00:00Z", job: { status: "pending", attempt_count: 0, max_attempts: 3, error_message: null } },
      [DOC_B_FAILED]: { clinic: CLINIC_B, title: "B secret", source_type: "pdf", status: "failed", chunks: 0, created_at: "2026-12-10T11:00:00Z", job: { status: "failed", attempt_count: 3, max_attempts: 3, error_message: "B's error" } },
    },
    rpcCalls: [],
    rpcOverride: null, // (name, args) => result
    nextJob: 1,
  };
  const toRow = (id, d) => ({
    id, title: d.title, source_type: d.source_type, status: d.status, mime_type: "x",
    original_filename: `${d.title}`, size_bytes: 1234, char_count: null, version: 0,
    chunk_count: d.chunks, created_at: d.created_at, updated_at: d.created_at, job: d.job,
    // the real SQL computes this with the same rule as retry (status failed + a type the worker can process)
    can_retry: d.status === "failed" && !d.unsupported,
    // fields the real function must NOT return, but a buggy one might: the service must drop them
    ...(opts.leaky ? { storage_path: `${d.clinic}/${id}/source.pdf`, content: "SECRET TEXT", content_hash: "abc", created_by: "u1" } : {}),
  });
  const db = {
    state,
    rpc: async (name, args) => {
      state.rpcCalls.push({ name, args });
      if (state.rpcOverride) return state.rpcOverride(name, args);
      if (name === "list_knowledge_documents") {
        const mine = Object.entries(state.docs).filter(([, d]) => d.clinic === args.p_clinic_id)
          .sort((a, b) => b[1].created_at.localeCompare(a[1].created_at));
        const page = mine.slice(args.p_offset, args.p_offset + args.p_limit).map(([id, d]) => toRow(id, d));
        return { data: { documents: page, total: mine.length }, error: null };
      }
      if (name === "retry_knowledge_document") {
        const d = state.docs[args.p_document_id];
        if (!d || d.clinic !== args.p_clinic_id) return { data: { retried: false, reason: "not_found" }, error: null };
        if (d.status !== "failed") return { data: { retried: false, reason: "not_failed" }, error: null };
        if (d.unsupported) return { data: { retried: false, reason: "not_supported" }, error: null };
        d.status = "processing";
        d.job = { status: "pending", attempt_count: 0, max_attempts: 3, error_message: null };
        return { data: { retried: true, job_id: `00000000-0000-4000-8000-00000000000${state.nextJob++}` }, error: null };
      }
      return { data: null, error: { code: "42883" } };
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
  const listService = createKnowledgeListService({ db, log });
  const controller = createKnowledgeController({
    listService,
    audit: {
      AUDIT_ACTIONS: { KNOWLEDGE_REPROCESSED: "knowledge.reprocessed" },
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
  const call = async (method, path, { user = ADMIN_A, headers = {}, body } = {}) => {
    const h = { ...headers };
    if (user) h["x-test-user"] = JSON.stringify(user);
    if (body) h["content-type"] = "application/json";
    const res = await fetch(`${base}/api/knowledge${path}`, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch (_) {
      json = text;
    }
    return { status: res.status, body: json, text };
  };
  const list = (query = "", opts) => call("GET", `/documents${query}`, opts);
  const retry = (documentId, query = "", opts) => call("POST", `/documents/${documentId}/retry${query}`, opts);
  const close = () => new Promise((resolve) => server.close(resolve));
  return { db, list, retry, close, auditCalls };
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
// Who may list
// ─────────────────────────────────────────
test("L1. no login token: 401 (real verifyToken), database never called", async () => {
  const db = makeFakeDb();
  await withApp({ db, authenticate: verifyToken }, async ({ list }) => {
    const r = await list("", { user: null });
    assert.equal(r.status, 401);
    assert.equal(db.state.rpcCalls.length, 0);
  });
});

test("L2. doctor and receptionist: 403, database never called", async () => {
  await withApp({}, async ({ db, list }) => {
    assert.equal((await list("", { user: DOCTOR_A })).status, 403);
    assert.equal((await list("", { user: RECEPTIONIST_A })).status, 403);
    assert.equal(db.state.rpcCalls.length, 0);
  });
});

test("L3. super admin without ?clinicId=: 400", async () => {
  await withApp({}, async ({ db, list }) => {
    assert.equal((await list("", { user: SUPER })).status, 400);
    assert.equal(db.state.rpcCalls.length, 0);
  });
});

test("L4. suspended clinic: 403", async () => {
  const db = makeFakeDb({ clinics: { [CLINIC_A]: "suspended" } });
  await withApp({ db }, async ({ list }) => {
    assert.equal((await list()).status, 403);
    assert.equal(db.state.rpcCalls.length, 0);
  });
});

// ─────────────────────────────────────────
// What the list returns
// ─────────────────────────────────────────
test("L5. admin of clinic A sees only clinic A's documents, newest first, with the clinic from the login", async () => {
  await withApp({}, async ({ db, list }) => {
    const r = await list();
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.data.documents.map((d) => d.id), [DOC_A_BUSY, DOC_A_FAILED, DOC_A_OK]);
    assert.equal(r.body.data.total, 3);
    assert.equal(db.state.rpcCalls[0].name, "list_knowledge_documents");
    assert.equal(db.state.rpcCalls[0].args.p_clinic_id, CLINIC_A);
    assert.ok(!r.text.includes("B secret"));
  });
});

test("L6. clinicId in the query is IGNORED for a normal admin", async () => {
  await withApp({}, async ({ db, list }) => {
    const r = await list(`?clinicId=${CLINIC_B}`);
    assert.equal(r.status, 200);
    assert.equal(db.state.rpcCalls[0].args.p_clinic_id, CLINIC_A);
    assert.ok(!r.text.includes("B secret"));
  });
});

test("L7. super admin with ?clinicId= sees THAT clinic only", async () => {
  await withApp({}, async ({ db, list }) => {
    const r = await list(`?clinicId=${CLINIC_B}`, { user: SUPER });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.data.documents.map((d) => d.id), [DOC_B_FAILED]);
    assert.equal(db.state.rpcCalls[0].args.p_clinic_id, CLINIC_B);
  });
});

test("L8. each document has the fields the dashboard needs; failed ones carry the error and can_retry", async () => {
  await withApp({}, async ({ list }) => {
    const docs = (await list()).body.data.documents;
    const failed = docs.find((d) => d.id === DOC_A_FAILED);
    assert.equal(failed.status, "failed");
    assert.equal(failed.can_retry, true);
    assert.equal(failed.error, "No readable text was found in the document.");
    assert.equal(failed.chunk_count, 0);
    const ok = docs.find((d) => d.id === DOC_A_OK);
    assert.equal(ok.can_retry, false);
    assert.equal(ok.error, null);
    assert.equal(ok.chunk_count, 3);
    assert.equal(ok.size_bytes, 1234);
    const busy = docs.find((d) => d.id === DOC_A_BUSY);
    assert.equal(busy.job_status, "pending");
  });
});

test("L9. fields the database should not return (storage path, text, hash, user id) never reach the answer", async () => {
  const db = makeFakeDb({ leaky: true });
  await withApp({ db }, async ({ list }) => {
    const r = await list();
    assert.equal(r.status, 200);
    for (const secret of ["source.pdf", "SECRET TEXT", "content_hash", "created_by", "storage_path", "abc"]) {
      assert.ok(!r.text.includes(secret), `leaked: ${secret}`);
    }
  });
});

test("L10. limit and offset are bounded before they reach the database", async () => {
  await withApp({}, async ({ db, list }) => {
    await list("?limit=100000&offset=-5");
    assert.deepEqual([db.state.rpcCalls[0].args.p_limit, db.state.rpcCalls[0].args.p_offset], [100, 0]);
    await list("?limit=abc&offset=xyz");
    assert.deepEqual([db.state.rpcCalls[1].args.p_limit, db.state.rpcCalls[1].args.p_offset], [50, 0]);
    await list("?limit=2&offset=1");
    assert.deepEqual([db.state.rpcCalls[2].args.p_limit, db.state.rpcCalls[2].args.p_offset], [2, 1]);
    await list("?limit=1.5&limit=3");
    assert.equal(db.state.rpcCalls[3].args.p_limit, 50); // a repeated parameter becomes an array: ignored
  });
});

test("L11. list: database error, throw or odd reply give 500 with a generic message", async () => {
  for (const override of [
    () => ({ data: null, error: { code: "XX000", message: "secret db text" } }),
    () => { throw new Error("secret network text"); },
    () => ({ data: { nope: true }, error: null }),
    () => ({ data: [], error: null }),
  ]) {
    const db = makeFakeDb();
    db.state.rpcOverride = override;
    await withApp({ db }, async ({ list }) => {
      const r = await list();
      assert.equal(r.status, 500);
      assert.equal(r.body.message, "The documents could not be loaded. Please try again.");
      assert.ok(!r.text.includes("secret"));
    });
  }
});

test("L12. an empty clinic gets an empty list, not an error", async () => {
  const db = makeFakeDb();
  db.state.docs = {};
  await withApp({ db }, async ({ list }) => {
    const r = await list();
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.data.documents, []);
    assert.equal(r.body.data.total, 0);
  });
});

// ─────────────────────────────────────────
// Retry
// ─────────────────────────────────────────
test("R1. doctor and receptionist cannot retry: 403, database never called", async () => {
  await withApp({}, async ({ db, retry }) => {
    assert.equal((await retry(DOC_A_FAILED, "", { user: DOCTOR_A })).status, 403);
    assert.equal((await retry(DOC_A_FAILED, "", { user: RECEPTIONIST_A })).status, 403);
    assert.equal(db.state.rpcCalls.length, 0);
  });
});

test("R2. no login token: 401", async () => {
  await withApp({ authenticate: verifyToken }, async ({ db, retry }) => {
    assert.equal((await retry(DOC_A_FAILED, "", { user: null })).status, 401);
    assert.equal(db.state.rpcCalls.length, 0);
  });
});

test("R3. a failed document is retried: 200, new job id, clinic from the login", async () => {
  await withApp({}, async ({ db, retry }) => {
    const r = await retry(DOC_A_FAILED);
    assert.equal(r.status, 200);
    assert.equal(r.body.data.document.id, DOC_A_FAILED);
    assert.equal(r.body.data.document.status, "processing");
    assert.match(r.body.data.document.job_id, /^00000000-/);
    assert.deepEqual(db.state.rpcCalls[0], { name: "retry_knowledge_document", args: { p_clinic_id: CLINIC_A, p_document_id: DOC_A_FAILED } });
  });
});

test("R4. a document that did not fail (ready or still processing): 409, nothing queued", async () => {
  await withApp({}, async ({ db, retry }) => {
    assert.equal((await retry(DOC_A_OK)).status, 409);
    assert.equal((await retry(DOC_A_BUSY)).status, 409);
    assert.equal(db.state.docs[DOC_A_OK].status, "active");
  });
});

test("R5. a second retry right after the first: 409 (only one job is queued)", async () => {
  await withApp({}, async ({ db, retry }) => {
    assert.equal((await retry(DOC_A_FAILED)).status, 200);
    assert.equal((await retry(DOC_A_FAILED)).status, 409);
    assert.equal(db.state.nextJob, 2);
  });
});

test("R6. clinic A's admin retrying clinic B's document: 404, B untouched; a missing id gives the same 404", async () => {
  await withApp({}, async ({ db, retry }) => {
    const other = await retry(DOC_B_FAILED);
    const missing = await retry("d0000000-0000-4000-8000-00000000ffff");
    assert.equal(other.status, 404);
    assert.equal(missing.status, 404);
    assert.equal(other.body.message, missing.body.message);
    assert.equal(db.state.docs[DOC_B_FAILED].status, "failed");
    assert.equal(db.state.rpcCalls[0].args.p_clinic_id, CLINIC_A);
  });
});

test("R7. clinicId in the query is IGNORED for a normal admin; super admin needs it", async () => {
  await withApp({}, async ({ db, retry }) => {
    assert.equal((await retry(DOC_B_FAILED, `?clinicId=${CLINIC_B}`)).status, 404);
    assert.equal(db.state.rpcCalls[0].args.p_clinic_id, CLINIC_A);
    assert.equal((await retry(DOC_B_FAILED, "", { user: SUPER })).status, 400);
    assert.equal((await retry(DOC_B_FAILED, `?clinicId=${CLINIC_B}`, { user: SUPER })).status, 200);
  });
});

test("R8. a document id that is not uuid-shaped: 400, database never called; upper case is accepted", async () => {
  await withApp({}, async ({ db, retry }) => {
    assert.equal((await retry("not-a-uuid")).status, 400);
    assert.equal(db.state.rpcCalls.length, 0);
    assert.equal((await retry(DOC_A_FAILED.toUpperCase())).status, 200);
    assert.equal(db.state.rpcCalls[0].args.p_document_id, DOC_A_FAILED);
  });
});

test("R9. retry: database error, throw or odd reply give 500 and no audit; an inactive clinic code gives 403", async () => {
  for (const override of [
    () => ({ data: null, error: { code: "XX000", message: "secret db text" } }),
    () => { throw new Error("secret network text"); },
    () => ({ data: { whatever: 1 }, error: null }),
  ]) {
    const db = makeFakeDb();
    db.state.rpcOverride = override;
    await withApp({ db }, async ({ retry, auditCalls }) => {
      const r = await retry(DOC_A_FAILED);
      assert.equal(r.status, 500);
      assert.equal(r.body.message, "The document could not be retried. Please try again.");
      assert.ok(!r.text.includes("secret"));
      assert.equal(auditCalls.length, 0);
    });
  }
  const db = makeFakeDb();
  db.state.rpcOverride = () => ({ data: null, error: { code: "KN004" } });
  await withApp({ db }, async ({ retry }) => assert.equal((await retry(DOC_A_FAILED)).status, 403));
});

test("R10. audit entry: knowledge.reprocessed with user, clinic, document id and job id; no title or text", async () => {
  await withApp({}, async ({ retry, auditCalls }) => {
    await retry(DOC_A_FAILED);
    assert.equal(auditCalls.length, 1);
    const a = auditCalls[0];
    assert.equal(a.action, "knowledge.reprocessed");
    assert.equal(a.userId, ADMIN_A.id);
    assert.equal(a.clinicId, CLINIC_A);
    assert.equal(a.entityId, DOC_A_FAILED);
    assert.deepEqual(Object.keys(a.details).sort(), ["job_id", "via"]);
    assert.ok(!JSON.stringify(a).includes("Scan.pdf"));
  });
});

test("R11. audit log throws or rejects: the queued retry still answers 200", async () => {
  for (const createAuditLog of [() => { throw new Error("audit down"); }, () => Promise.reject(new Error("audit down"))]) {
    await withApp({ createAuditLog }, async ({ retry }) => {
      assert.equal((await retry(DOC_A_FAILED)).status, 200);
    });
  }
});

test("R12. the knowledge rate limiter runs before list and retry", async () => {
  const general = rateLimit({ windowMs: 60000, max: 2, keyGenerator: (req) => (req.user ? req.user.id : req.ip), standardHeaders: true, legacyHeaders: false });
  await withApp({ limiters: { general, upload: passThrough } }, async ({ db, list, retry }) => {
    assert.equal((await list()).status, 200);
    assert.equal((await retry(DOC_A_OK)).status, 409);
    assert.equal((await list()).status, 429);
    assert.equal(db.state.rpcCalls.length, 2);
  });
});

test("R13. toBoundedInt and toPublicDocument", () => {
  const { toBoundedInt, toPublicDocument } = _internals;
  assert.equal(toBoundedInt("7", { min: 1, max: 100, fallback: 50 }), 7);
  assert.equal(toBoundedInt(["7"], { min: 1, max: 100, fallback: 50 }), 50);
  assert.equal(toBoundedInt(undefined, { min: 0, max: 9, fallback: 0 }), 0);
  const d = toPublicDocument({ id: "x", title: "T".repeat(500), status: "active", chunk_count: "3", job: { status: "completed", error_message: "old error" } });
  assert.equal(d.title.length, 300);
  assert.equal(d.chunk_count, 0); // a string is not accepted as a number
  assert.equal(d.error, null); // errors only shown for failed documents
});

// ─────────────────────────────────────────
// Phase 4 pre-checks: safe failure text, retry only when it can work
// ─────────────────────────────────────────
const ROOT = path.join(__dirname, "..");
const readSource = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const quoted = (text) => [...text.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1].replace(/\\"/g, '"'));
const failedDoc = (message, extra = {}) => ({
  clinic: CLINIC_A, title: "X", source_type: "pdf", status: "failed", chunks: 0, created_at: "2026-12-12T10:00:00Z",
  job: { status: "failed", attempt_count: 3, max_attempts: 3, error_message: message }, ...extra,
});

test("L13. the stored failure text is never shown as stored: unknown, hostile or missing text becomes one generic sentence", () => {
  const { toPublicDocument, GENERIC_FAILED } = _internals;
  const errorFor = (message, job = true) => toPublicDocument({ id: "x", status: "failed", job: job ? { status: "failed", error_message: message } : null }).error;
  const hostile = [
    "OpenAI said: sk-LEAKEDKEY-123 for Clinic B secret price list",
    "ENOENT: no such file /app/uploads/aaaaaaaa/source.pdf",
    "<script>alert(1)</script>",
    "No readable text was found in the document. sk-LEAK", // a known sentence with extra text is NOT a match
    "", "   ", null, undefined, 42, { a: 1 },
  ];
  for (const text of hostile) {
    const shown = errorFor(text);
    assert.equal(shown, GENERIC_FAILED, `hostile text must not pass through: ${JSON.stringify(text)}`);
  }
  assert.equal(errorFor(null, false), GENERIC_FAILED, "a failed document with no job still gets a sentence");
  // known sentences still come through
  assert.equal(errorFor("No readable text was found in the document."), "No readable text was found in the document.");
  assert.equal(errorFor("  The file is empty.  "), "The file is empty.");
  // not failed: no error at all
  assert.equal(toPublicDocument({ id: "x", status: "active", job: { error_message: "No readable text was found in the document." } }).error, null);
});

test("L14. internal-sounding or 'will be retried' sentences are reworded; section numbers are never shown", () => {
  const { friendlyError } = _internals;
  const apiKey = friendlyError("The embedding service refused the request (check the API key).");
  assert.ok(!/api key|embedding|database|worker/i.test(apiKey), apiKey);
  assert.ok(!/api key|embedding|database|worker/i.test(friendlyError("The embedding service is not configured.")));
  assert.ok(!/will be retried/i.test(friendlyError("A temporary database problem occurred. It will be retried.")));
  assert.ok(!/will be retried/i.test(friendlyError("The stored file could not be downloaded. It will be retried.")));
  const big = friendlyError("The document is too large to process (4512 sections; the maximum is 2000). Please split it into smaller documents.");
  assert.equal(big, "The document is too large to process. Please split it into smaller documents.");
  assert.ok(!/\d/.test(big));
});

test("L14b. no failure sentence mentions a Retry button (the button is not shown for every failed document)", () => {
  const { SHOWN_AS_IS, REWORDED, GENERIC_FAILED } = _internals;
  const shown = [...SHOWN_AS_IS, ...REWORDED.values(), GENERIC_FAILED];
  assert.deepEqual(shown.filter((t) => /retry/i.test(t)), []);
});

test("L15. every message the worker can store is known here (reads the three source files, so a new message cannot be forgotten)", () => {
  const { SHOWN_AS_IS, REWORDED, TOO_MANY_SECTIONS } = _internals;
  const known = (m) => SHOWN_AS_IS.has(m) || REWORDED.has(m);

  const block = (src, startMarker) => {
    const from = src.indexOf(startMarker);
    assert.ok(from >= 0, `marker not found: ${startMarker}`);
    return src.slice(from, src.indexOf("};", from));
  };
  const processor = quoted(block(readSource("src/services/documentProcessor.js"), "const ERROR_MESSAGES = {")).filter((x) => x.includes(" "));
  const embedding = quoted(block(readSource("src/services/embeddingService.js"), "const SAFE_MESSAGES = {")).filter((x) => x.includes(" "));
  const worker = [...readSource("src/services/knowledgeWorker.js").matchAll(/new ProcessingFailure\([^,\n]+,\s*"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]);

  // guards against the extraction silently finding nothing
  assert.ok(processor.length >= 16, `documentProcessor messages found: ${processor.length}`);
  assert.ok(embedding.length >= 10, `embeddingService messages found: ${embedding.length}`);
  assert.ok(worker.length >= 11, `worker messages found: ${worker.length}`);

  // The 4th place a message is stored: the SQL function claim_knowledge_job (its text was read from the live
  // database on 2026-12-16; it is not in this repository, so it is listed here by hand).
  const sqlSide = ["Processing timed out and the maximum number of attempts was reached."];

  const missing = [...processor, ...embedding, ...worker, ...sqlSide].filter((m) => !known(m));
  assert.deepEqual(missing, [], "these stored messages are not in knowledgeListService.js (add them to SHOWN_AS_IS or REWORDED)");

  // the worker's one template sentence (with numbers) is matched by a pattern
  assert.match(readSource("src/services/knowledgeWorker.js"), /is too large to process \(\$\{n\} sections; the maximum is \$\{max\}\)\. Please split it into smaller documents\./);
  assert.ok(TOO_MANY_SECTIONS.test("The document is too large to process (3 sections; the maximum is 2). Please split it into smaller documents."));
});

test("L16. can_retry comes from the database rule: an unsupported or unmarked document gets no Retry button", async () => {
  const DOC_URL = "d0000000-0000-4000-8000-0000000000c9";
  const db = makeFakeDb();
  db.state.docs[DOC_URL] = failedDoc("The document source could not be read.", { source_type: "url", unsupported: true });
  await withApp({ db }, async ({ list }) => {
    const docs = (await list()).body.data.documents;
    assert.equal(docs.find((d) => d.id === DOC_URL).status, "failed");
    assert.equal(docs.find((d) => d.id === DOC_URL).can_retry, false);
    assert.equal(docs.find((d) => d.id === DOC_A_FAILED).can_retry, true);
  });
  // an older SQL version that does not send can_retry at all: fail closed
  const old = makeFakeDb();
  old.state.rpcOverride = async (name, args) => {
    const full = await makeFakeDb().rpc(name, args);
    full.data.documents.forEach((d) => delete d.can_retry);
    return full;
  };
  await withApp({ db: old }, async ({ list }) => {
    const docs = (await list()).body.data.documents;
    assert.ok(docs.length > 0);
    assert.ok(docs.every((d) => d.can_retry === false));
  });
});

test("R14. retry of a failed document the worker cannot process: 409 NOT_RETRYABLE with a safe sentence, nothing queued, no audit entry", async () => {
  const DOC_URL = "d0000000-0000-4000-8000-0000000000c9";
  const db = makeFakeDb();
  db.state.docs[DOC_URL] = failedDoc("The document source could not be read.", { source_type: "url", unsupported: true });
  await withApp({ db }, async ({ retry, auditCalls }) => {
    const r = await retry(DOC_URL);
    assert.equal(r.status, 409);
    assert.match(r.body.message, /delete it and upload it again/i);
    assert.equal(db.state.docs[DOC_URL].status, "failed");
    assert.equal(auditCalls.length, 0);
  });
  // the service names the reason (the controller only passes the sentence on)
  const service = createKnowledgeListService({ db, log: silentLog });
  await assert.rejects(service.retryDocument({ clinicId: CLINIC_A, documentId: DOC_URL }), (e) => e.status === 409 && e.code === "NOT_RETRYABLE");
});
