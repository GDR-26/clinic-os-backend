/**
 * ============================================================
 * FILE: test/knowledgeUpload.test.js
 * PURPOSE: Tests for the document upload API (Batch 3):
 *          src/routes/knowledge.js, src/middleware/knowledgeUpload.js,
 *          src/controllers/knowledgeController.js,
 *          src/services/knowledgeUploadService.js
 * RUN WITH: node --test test/knowledgeUpload.test.js
 *
 * HOW THESE TESTS WORK:
 *  - A real Express app, real multer and real HTTP requests are used.
 *  - Supabase is replaced by a fake (makeFakeDb) that records every call and
 *    can be told to fail. NO real Supabase credentials are needed.
 *  - Login is replaced by a tiny stand-in that reads the user from a request
 *    header (except in the "unauthenticated" tests, which use the REAL
 *    verifyToken middleware).
 *  - These tests prove the application logic. They do NOT prove that the real
 *    Storage bucket exists or that the real database functions accept the call:
 *    that needs the manual check described in the Batch 3 instructions.
 * ============================================================
 */

// Fake values so the real auth middleware can be loaded without a real project.
// (It rejects a missing/invalid token BEFORE it would ever contact the database.)
process.env.SUPABASE_URL = process.env.SUPABASE_URL || "http://127.0.0.1:9";
process.env.SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || "test-service-key-not-real";
process.env.JWT_SECRET = process.env.JWT_SECRET || "test-jwt-secret-not-real";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const net = require("node:net");
const express = require("express");
const { createKnowledgeRouter } = require("../src/routes/knowledge");
const { createKnowledgeController } = require("../src/controllers/knowledgeController");
const { createKnowledgeUploadService, _internals } = require("../src/services/knowledgeUploadService");
const { knowledgeRateLimiter, knowledgeUploadRateLimiter } = require("../src/config/rateLimit");
const { verifyToken } = require("../src/middleware/auth");

// ─────────────────────────────────────────
// Test data
// ─────────────────────────────────────────
const CLINIC_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CLINIC_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ADMIN_A = { id: "11111111-1111-4111-8111-111111111111", role: "admin", clinicId: CLINIC_A, email: "a@example.com" };
const ADMIN_B = { id: "22222222-2222-4222-8222-222222222222", role: "admin", clinicId: CLINIC_B, email: "b@example.com" };
const SUPER = { id: "33333333-3333-4333-8333-333333333333", role: "super_admin", clinicId: null, email: "s@example.com" };
const DOCTOR_A = { id: "44444444-4444-4444-8444-444444444444", role: "doctor", clinicId: CLINIC_A, email: "d@example.com" };
const RECEPTIONIST_A = { id: "55555555-5555-4555-8555-555555555555", role: "receptionist", clinicId: CLINIC_A, email: "r@example.com" };

/** A tiny valid PDF with the given text on each page */
const makePdf = (pages) => {
  const objs = [];
  const n = pages.length;
  objs.push("<< /Type /Catalog /Pages 2 0 R >>");
  objs.push(`<< /Type /Pages /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(" ")}] /Count ${n} >>`);
  objs.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  pages.forEach((text, i) => {
    const stream = `BT /F1 12 Tf 72 700 Td (${text}) Tj ET`;
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${5 + i * 2} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`);
    objs.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  });
  let out = "%PDF-1.4\n";
  const offsets = [];
  objs.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  offsets.forEach((o) => (out += `${String(o).padStart(10, "0")} 00000 n \n`));
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
};
const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");

// ─────────────────────────────────────────
// Fake Supabase
// ─────────────────────────────────────────
const makeFakeDb = (opts = {}) => {
  const state = {
    calls: [], // everything, in order: { type, ... }
    clinics: { [CLINIC_A]: "active", [CLINIC_B]: "active", ...(opts.clinics || {}) },
    uploads: [],
    removed: [],
    cleanupRows: [],
    rpcCalls: [],
    // behaviours (tests change these)
    uploadResult: () => ({ data: { path: "ok" }, error: null }),
    removeResult: () => ({ data: [], error: null }),
    rpcResult: (name, args) => ({ data: { document_id: args.p_document_id, job_id: "99999999-9999-4999-8999-999999999999" }, error: null }),
    cleanupInsertResult: () => ({ error: null }),
    documentExists: () => ({ data: null, error: null }),
  };
  const db = {
    state,
    storage: {
      from: (bucket) => ({
        upload: async (path, body, options) => {
          state.calls.push({ type: "upload", bucket, path });
          state.uploads.push({ bucket, path, body, options });
          return state.uploadResult();
        },
        remove: async (paths) => {
          state.calls.push({ type: "remove", bucket, paths });
          state.removed.push({ bucket, paths });
          return state.removeResult();
        },
      }),
    },
    rpc: async (name, args) => {
      if (name === "knowledge_document_exists") {
        // the existence check (a DB function; the backend key cannot read the table directly)
        const filters = { id: args.p_document_id, clinic_id: args.p_clinic_id };
        state.calls.push({ type: "select", table: "knowledge_documents", filters });
        const r = state.documentExists(filters);
        return r.error ? { data: null, error: r.error } : { data: Boolean(r.data), error: null };
      }
      state.calls.push({ type: "rpc", name });
      state.rpcCalls.push({ name, args });
      return state.rpcResult(name, args);
    },
    from: (table) => {
      const filters = {};
      const chain = {
        select: () => chain,
        eq: (col, val) => ((filters[col] = val), chain),
        maybeSingle: async () => {
          state.calls.push({ type: "select", table, filters: { ...filters } });
          if (table === "clinics") {
            const status = state.clinics[filters.id];
            return { data: status ? { id: filters.id, status } : null, error: null };
          }
          if (table === "knowledge_documents") return state.documentExists(filters);
          return { data: null, error: null };
        },
        insert: async (row) => {
          state.calls.push({ type: "insert", table });
          if (table === "knowledge_storage_cleanup") {
            const result = state.cleanupInsertResult();
            if (!result.error) state.cleanupRows.push(row);
            return result;
          }
          return { error: null };
        },
      };
      return chain;
    },
  };
  return db;
};

// ─────────────────────────────────────────
// Test server
// ─────────────────────────────────────────
const silentLog = { error: () => {}, warn: () => {}, log: () => {} };
const passThrough = (req, res, next) => next();

/** Starts the real router with a fake database. Returns helpers. */
const startApp = async ({ db = makeFakeDb(), limiters, authenticate, audit } = {}) => {
  let counter = 0;
  const auditCalls = [];
  const service = createKnowledgeUploadService({
    db,
    log: silentLog,
    newId: () => `00000000-0000-4000-8000-${String(++counter).padStart(12, "0")}`,
  });
  const controller = createKnowledgeController({
    service,
    audit: audit || {
      AUDIT_ACTIONS: { KNOWLEDGE_CREATED: "knowledge.created" },
      createAuditLog: (entry) => auditCalls.push(entry),
      getClientIp: () => "203.0.113.5",
    },
  });
  const app = express();
  const stubAuth = (req, res, next) => {
    const raw = req.headers["x-test-user"];
    if (!raw) return res.status(401).json({ success: false, message: "Access denied. Please log in to continue." });
    req.user = JSON.parse(raw);
    next();
  };
  app.use("/api/knowledge", authenticate || stubAuth, createKnowledgeRouter({ db, controller, limiters: limiters || { general: passThrough, upload: passThrough } }));
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  /** Sends a multipart upload. */
  const upload = async ({ user = ADMIN_A, file, fields = {}, query = "", headers = {}, fileField = "file" } = {}) => {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) form.append(k, v);
    if (file) form.append(fileField, new File([file.bytes], file.name, { type: file.type }));
    const h = { ...headers };
    if (user) h["x-test-user"] = JSON.stringify(user);
    const res = await fetch(`${base}/api/knowledge/documents/upload${query}`, { method: "POST", body: form, headers: h });
    const text = await res.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch (_) {
      body = { raw: text };
    }
    return { status: res.status, body, text };
  };

  return { db, base, upload, auditCalls, close: () => new Promise((r) => server.close(r)) };
};

const pdfFile = (name = "price-list.pdf", pages = ["Scaling costs Rs 500"]) => ({ bytes: makePdf(pages), name, type: "application/pdf" });
const txtFile = (content = "Opening hours: Monday to Saturday, 9am to 6pm.", name = "faq.txt") => ({
  bytes: Buffer.from(content, "utf8"),
  name,
  type: "text/plain",
});

/** Strings that must never appear in an error response */
const FORBIDDEN_IN_ERRORS = [/supabase/i, /source\.pdf/i, /knowledge-documents/i, /SECRET/, /stack/i, /\bat .*\(.*:\d+:\d+\)/, /service[_ ]?key/i, /service_role/i, /jwt/i, /PGRST/, /\bKN00\d\b/, /23505/, /postgres/i];
const assertNoLeak = (res) => {
  for (const re of FORBIDDEN_IN_ERRORS) assert.ok(!re.test(res.text), `response leaks ${re}: ${res.text}`);
  assert.ok(!/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\//i.test(res.text), "response must not contain a storage path");
};

// Runs fn with an environment variable set, then restores it
const withEnv = async (name, value, fn) => {
  const before = process.env[name];
  process.env[name] = value;
  try {
    return await fn();
  } finally {
    if (before === undefined) delete process.env[name];
    else process.env[name] = before;
  }
};

// ─────────────────────────────────────────
// 1. Authentication (the REAL verifyToken)
// ─────────────────────────────────────────
test("1. unauthenticated upload is rejected with 401 and touches nothing", async () => {
  const app = await startApp({ authenticate: verifyToken });
  try {
    const noHeader = await app.upload({ user: null, file: pdfFile() });
    assert.equal(noHeader.status, 401);
    const badToken = await app.upload({ user: null, file: pdfFile(), headers: { authorization: "Bearer not-a-real-token" } });
    assert.equal(badToken.status, 401);
    assert.equal(app.db.state.calls.length, 0, "no storage or database call happened");
  } finally {
    await app.close();
  }
});

// ─────────────────────────────────────────
// 2. Permission
// ─────────────────────────────────────────
test("2. users without MANAGE_KNOWLEDGE (doctor, receptionist) get 403 and nothing is stored", async () => {
  const app = await startApp();
  try {
    for (const user of [DOCTOR_A, RECEPTIONIST_A, { ...ADMIN_A, role: "patient" }]) {
      const res = await app.upload({ user, file: pdfFile() });
      assert.equal(res.status, 403, `role ${user.role}`);
      assertNoLeak(res);
    }
    assert.equal(app.db.state.uploads.length, 0);
    assert.equal(app.db.state.rpcCalls.length, 0);
  } finally {
    await app.close();
  }
});

// ─────────────────────────────────────────
// 3. Tenant isolation
// ─────────────────────────────────────────
test("3. clinic A admin cannot write into clinic B (clinicId in form, query, extra fields is ignored)", async () => {
  const app = await startApp();
  try {
    const res = await app.upload({
      user: ADMIN_A,
      file: pdfFile(),
      fields: { clinicId: CLINIC_B, clinic_id: CLINIC_B, p_clinic_id: CLINIC_B, storage_path: `${CLINIC_B}/x/source.pdf` },
      query: `?clinicId=${CLINIC_B}&clinic_id=${CLINIC_B}`,
    });
    assert.equal(res.status, 201);
    const { uploads, rpcCalls } = app.db.state;
    assert.equal(uploads.length, 1);
    assert.ok(uploads[0].path.startsWith(`${CLINIC_A}/`), "storage path is inside clinic A's folder");
    assert.ok(!uploads[0].path.includes(CLINIC_B));
    assert.equal(rpcCalls[0].args.p_clinic_id, CLINIC_A);
    assert.ok(rpcCalls[0].args.p_storage_path.startsWith(`${CLINIC_A}/${rpcCalls[0].args.p_document_id}/`));
    assert.ok(!JSON.stringify(rpcCalls[0].args).includes(CLINIC_B), "clinic B appears nowhere in what we sent");
    assert.equal(app.auditCalls[0].clinicId, CLINIC_A);
  } finally {
    await app.close();
  }
});

test("3b. clinic B admin only ever gets clinic B", async () => {
  const app = await startApp();
  try {
    await app.upload({ user: ADMIN_B, file: pdfFile(), fields: { clinicId: CLINIC_A } });
    assert.equal(app.db.state.rpcCalls[0].args.p_clinic_id, CLINIC_B);
    assert.ok(app.db.state.uploads[0].path.startsWith(`${CLINIC_B}/`));
  } finally {
    await app.close();
  }
});

test("3c. super admin must choose a clinic explicitly (?clinicId=); without it the request is refused", async () => {
  const app = await startApp();
  try {
    const none = await app.upload({ user: SUPER, file: pdfFile() });
    assert.equal(none.status, 400);
    assert.equal(app.db.state.uploads.length, 0);

    const bodyOnly = await app.upload({ user: SUPER, file: pdfFile(), fields: { clinicId: CLINIC_B } });
    assert.equal(bodyOnly.status, 400, "a clinic in the form body is not accepted");

    const ok = await app.upload({ user: SUPER, file: pdfFile(), query: `?clinicId=${CLINIC_B}` });
    assert.equal(ok.status, 201);
    assert.equal(app.db.state.rpcCalls[0].args.p_clinic_id, CLINIC_B);
    assert.ok(app.db.state.uploads[0].path.startsWith(`${CLINIC_B}/`));

    const unknown = await app.upload({ user: SUPER, file: pdfFile(), query: "?clinicId=cccccccc-cccc-4ccc-8ccc-cccccccccccc" });
    assert.equal(unknown.status, 404);
  } finally {
    await app.close();
  }
});

test("3d. a suspended clinic cannot upload", async () => {
  const db = makeFakeDb({ clinics: { [CLINIC_A]: "suspended" } });
  const app = await startApp({ db });
  try {
    const res = await app.upload({ user: ADMIN_A, file: pdfFile() });
    assert.equal(res.status, 403);
    assert.equal(db.state.uploads.length, 0);
  } finally {
    await app.close();
  }
});

// ─────────────────────────────────────────
// 4. Missing / wrong file
// ─────────────────────────────────────────
test("4. missing file is rejected (no file, wrong field name, two files)", async () => {
  const app = await startApp();
  try {
    const none = await app.upload({ fields: { title: "No file here" } });
    assert.equal(none.status, 400);
    assert.match(none.body.message, /file/i);

    const wrongField = await app.upload({ file: pdfFile(), fileField: "document" });
    assert.equal(wrongField.status, 400);

    // two files in the "file" field
    const form = new FormData();
    form.append("file", new File([makePdf(["a"])], "a.pdf", { type: "application/pdf" }));
    form.append("file", new File([makePdf(["b"])], "b.pdf", { type: "application/pdf" }));
    const two = await fetch(`${app.base}/api/knowledge/documents/upload`, { method: "POST", body: form, headers: { "x-test-user": JSON.stringify(ADMIN_A) } });
    assert.equal(two.status, 400);

    // not multipart at all
    const json = await fetch(`${app.base}/api/knowledge/documents/upload`, {
      method: "POST",
      body: JSON.stringify({ file: "hello" }),
      headers: { "content-type": "application/json", "x-test-user": JSON.stringify(ADMIN_A) },
    });
    assert.equal(json.status, 400);

    // broken multipart body
    const broken = await fetch(`${app.base}/api/knowledge/documents/upload`, {
      method: "POST",
      body: "--nope\r\ngarbage",
      headers: { "content-type": "multipart/form-data; boundary=nope", "x-test-user": JSON.stringify(ADMIN_A) },
    });
    assert.equal(broken.status, 400);
    const brokenBody = await broken.json();
    assert.equal(brokenBody.message, "The upload could not be read. Please check the file and try again.", "only the fixed sentence is returned, never the library's own message");

    assert.equal(app.db.state.uploads.length, 0);
    assert.equal(app.db.state.rpcCalls.length, 0);
  } finally {
    await app.close();
  }
});

// ─────────────────────────────────────────
// 5. Unsupported types
// ─────────────────────────────────────────
test("5. unsupported file types are rejected with 415", async () => {
  const app = await startApp();
  try {
    const cases = [
      { bytes: Buffer.from("hello"), name: "notes.docx", type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" },
      { bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]), name: "photo.png", type: "image/png" },
      { bytes: Buffer.from("<html></html>"), name: "page.html", type: "text/html" },
      { bytes: Buffer.from("a,b"), name: "data.csv", type: "text/csv" },
      { bytes: Buffer.from("hello"), name: "noextension", type: "text/plain" },
      { bytes: Buffer.from("hello"), name: "x.txt", type: "application/octet-stream" },
      { bytes: Buffer.from("MZ\x90\x00"), name: "run.exe", type: "application/x-msdownload" },
    ];
    for (const file of cases) {
      const res = await app.upload({ file });
      assert.equal(res.status, 415, `${file.name} (${file.type}) -> ${res.status}`);
      assertNoLeak(res);
    }
    assert.equal(app.db.state.uploads.length + app.db.state.rpcCalls.length, 0);
  } finally {
    await app.close();
  }
});

// ─────────────────────────────────────────
// 6. MIME / extension / content mismatches
// ─────────────────────────────────────────
test("6. MIME type, extension and real content must all agree", async () => {
  const app = await startApp();
  try {
    const pdfBytes = makePdf(["real pdf"]);
    const mismatches = [
      { why: "text file renamed .pdf", file: { bytes: Buffer.from("just text, not a pdf"), name: "fake.pdf", type: "application/pdf" } },
      { why: "PDF content named .txt", file: { bytes: pdfBytes, name: "sneaky.txt", type: "text/plain" } },
      { why: "pdf MIME with .txt extension", file: { bytes: pdfBytes, name: "a.txt", type: "application/pdf" } },
      { why: "text MIME with .pdf extension", file: { bytes: pdfBytes, name: "a.pdf", type: "text/plain" } },
      { why: "PNG content named .pdf", file: { bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), name: "a.pdf", type: "application/pdf" } },
      { why: "ZIP content named .txt", file: { bytes: Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00]), name: "a.txt", type: "text/plain" } },
      { why: "binary NUL bytes named .txt", file: { bytes: Buffer.from([0x68, 0x69, 0x00, 0x01, 0x02]), name: "a.txt", type: "text/plain" } },
      { why: "UTF-16 text", file: { bytes: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("hi", "utf16le")]), name: "a.txt", type: "text/plain" } },
      { why: "invalid UTF-8", file: { bytes: Buffer.from([0x63, 0x61, 0x66, 0xe9]), name: "a.txt", type: "text/plain" } },
      { why: "empty TXT", file: { bytes: Buffer.alloc(0), name: "a.txt", type: "text/plain" } },
      { why: "whitespace-only TXT", file: { bytes: Buffer.from("  \n\t \n"), name: "a.txt", type: "text/plain" } },
    ];
    for (const { why, file } of mismatches) {
      const res = await app.upload({ file });
      assert.ok(res.status >= 400 && res.status < 500, `${why} -> ${res.status}`);
      assert.equal(res.body.success, false, why);
      assertNoLeak(res);
    }
    assert.equal(app.db.state.uploads.length, 0, "nothing was stored");
    assert.equal(app.db.state.rpcCalls.length, 0, "no document was created");
  } finally {
    await app.close();
  }
});

// ─────────────────────────────────────────
// 7. Size limit
// ─────────────────────────────────────────
test("7. the size limit from KNOWLEDGE_MAX_UPLOAD_MB is enforced (413), even right at the edge", async () => {
  await withEnv("KNOWLEDGE_MAX_UPLOAD_MB", "1", async () => {
    const app = await startApp();
    try {
      const big = { bytes: Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(1024 * 1024 + 10, 0x41)]), name: "big.pdf", type: "application/pdf" };
      const res = await app.upload({ file: big });
      assert.equal(res.status, 413);
      assert.match(res.body.message, /1 MB/);

      const bigText = { bytes: Buffer.alloc(2 * 1024 * 1024, 0x61), name: "big.txt", type: "text/plain" };
      assert.equal((await app.upload({ file: bigText })).status, 413);

      // a file under the limit still works
      const ok = await app.upload({ file: txtFile("small enough") });
      assert.equal(ok.status, 201);
      assert.equal(app.db.state.uploads.length, 0, "the oversized PDF never reached Storage");
      assert.equal(app.db.state.rpcCalls.length, 1);
    } finally {
      await app.close();
    }
  });
});

test("7b. a request that DECLARES a huge size is refused from its headers, before the body is read", async () => {
  await withEnv("KNOWLEDGE_MAX_UPLOAD_MB", "1", async () => {
    const app = await startApp();
    try {
      const port = Number(new URL(app.base).port);
      const response = await new Promise((resolve, reject) => {
        const socket = net.connect(port, "127.0.0.1", () => {
          socket.write(
            "POST /api/knowledge/documents/upload HTTP/1.1\r\nHost: x\r\n" +
              `x-test-user: ${JSON.stringify(ADMIN_A)}\r\n` +
              "Content-Type: multipart/form-data; boundary=zzz\r\nContent-Length: 999999999\r\n\r\n"
          );
        });
        let data = "";
        socket.on("data", (d) => {
          data += d.toString();
          if (/\r\n\r\n/.test(data) && /"success"/.test(data)) {
            socket.destroy();
            resolve(data);
          }
        });
        socket.on("error", reject);
        setTimeout(() => (socket.destroy(), resolve(data)), 3000);
      });
      assert.match(response, /HTTP\/1\.1 413/);
    } finally {
      await app.close();
    }
  });
});

// ─────────────────────────────────────────
// 8. Valid PDF
// ─────────────────────────────────────────
test("8. a valid PDF follows the whole expected flow", async () => {
  const app = await startApp();
  try {
    const file = pdfFile("Price List 2026.pdf", ["Scaling Rs 500", "Filling Rs 1200"]);
    const res = await app.upload({ file, fields: { title: "  Fees & prices  " } });
    assert.equal(res.status, 201);
    assert.equal(res.body.success, true);
    const doc = res.body.data.document;
    assert.equal(doc.id, "00000000-0000-4000-8000-000000000001");
    assert.equal(doc.status, "processing");
    assert.equal(doc.source_type, "pdf");
    assert.equal(doc.title, "Fees & prices");
    assert.match(doc.job_id, /^[0-9a-f-]{36}$/);
    assert.ok(!/source\.pdf|knowledge-documents/.test(res.text), "response has no storage path or bucket name");

    const { calls, uploads, rpcCalls } = app.db.state;
    // order: validate -> upload file -> create document (which also queues the first job)
    assert.deepEqual(calls.filter((c) => c.type !== "select").map((c) => c.type), ["upload", "rpc"]);
    assert.equal(uploads[0].bucket, "knowledge-documents");
    assert.equal(uploads[0].path, `${CLINIC_A}/${doc.id}/source.pdf`);
    assert.equal(uploads[0].options.contentType, "application/pdf");
    assert.equal(uploads[0].options.upsert, false, "never overwrites an existing object");
    assert.ok(Buffer.compare(uploads[0].body, file.bytes) === 0, "the original bytes are stored unchanged");

    assert.equal(rpcCalls.length, 1);
    assert.equal(rpcCalls[0].name, "create_knowledge_document");
    assert.deepEqual(rpcCalls[0].args, {
      p_clinic_id: CLINIC_A,
      p_document_id: doc.id,
      p_title: "Fees & prices",
      p_source_type: "pdf",
      p_storage_path: `${CLINIC_A}/${doc.id}/source.pdf`,
      p_mime_type: "application/pdf",
      p_content_hash: sha256(file.bytes),
      p_content: null,
      p_metadata: { original_filename: "Price List 2026.pdf", original_size_bytes: file.bytes.length, uploaded_via: "admin_upload" },
      p_created_by: ADMIN_A.id,
    });
    assert.ok(!app.db.state.rpcCalls.some((c) => c.name === "queue_knowledge_update"), "no second queue call: the first job is created with the document");
    assert.equal(app.db.state.removed.length, 0, "nothing is cleaned up on success");

    assert.equal(app.auditCalls.length, 1);
    assert.equal(app.auditCalls[0].action, "knowledge.created");
    assert.equal(app.auditCalls[0].clinicId, CLINIC_A);
    assert.equal(app.auditCalls[0].userId, ADMIN_A.id);
    assert.equal(app.auditCalls[0].entityId, doc.id);
    assert.ok(!JSON.stringify(app.auditCalls[0]).includes("Price List"), "audit entry holds no file name");
  } finally {
    await app.close();
  }
});

test("8b. the title defaults to the file name; the storage path never uses the file name", async () => {
  const app = await startApp();
  try {
    const evil = "../../etc/passwd/..\\..\\Fee Schedule.pdf";
    const res = await app.upload({ file: pdfFile(evil) });
    assert.equal(res.status, 201);
    const { uploads, rpcCalls } = app.db.state;
    assert.equal(rpcCalls[0].args.p_title, "Fee Schedule");
    assert.equal(rpcCalls[0].args.p_metadata.original_filename, "Fee Schedule.pdf");
    assert.match(uploads[0].path, new RegExp(`^${CLINIC_A}/00000000-0000-4000-8000-000000000001/source\\.pdf$`));
    assert.ok(!/passwd|\.\./.test(uploads[0].path));
  } finally {
    await app.close();
  }
});

// ─────────────────────────────────────────
// 9. Valid TXT
// ─────────────────────────────────────────
test("9. a valid TXT (English, Hindi, Telugu, with BOM) is stored inline, with no Storage object", async () => {
  const app = await startApp();
  try {
    const content = "Opening hours: Monday to Saturday.\r\n\r\nयह क्लिनिक सोमवार को खुला है।\r\nఈ క్లినిక్ సోమవారం తెరిచి ఉంటుంది.";
    const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(content, "utf8")]);
    const res = await app.upload({ file: { bytes, name: "క్లినిక్ FAQ.txt", type: "text/plain; charset=utf-8" } });
    assert.equal(res.status, 201);
    assert.equal(res.body.data.document.source_type, "text");
    assert.equal(res.body.data.document.status, "processing");
    assert.equal(res.body.data.document.title, "క్లినిక్ FAQ", "non-English file names survive the upload");

    const { uploads, rpcCalls } = app.db.state;
    assert.equal(uploads.length, 0, "TXT is kept inline in the database, not in Storage");
    const args = rpcCalls[0].args;
    assert.equal(rpcCalls[0].name, "create_knowledge_document");
    assert.equal(args.p_source_type, "text");
    assert.equal(args.p_storage_path, null);
    assert.equal(args.p_mime_type, "text/plain");
    assert.equal(args.p_content, "Opening hours: Monday to Saturday.\n\nयह क्लिनिक सोमवार को खुला है।\nఈ క్లినిక్ సోమవారం తెరిచి ఉంటుంది.");
    assert.equal(args.p_content_hash, sha256(Buffer.from(args.p_content, "utf8")), "the hash is of the exact text sent");
    assert.equal(args.p_clinic_id, CLINIC_A);
    assert.equal(args.p_created_by, ADMIN_A.id);
    assert.equal(args.p_metadata.original_filename, "క్లినిక్ FAQ.txt");
    assert.equal(app.auditCalls.length, 1);
  } finally {
    await app.close();
  }
});

test("9b. form fields that look like internal hooks (workerFile, limits, onWorker, bucket) have no effect; stuffing many fields is refused", async () => {
  const app = await startApp();
  try {
    const res = await app.upload({
      file: txtFile("harmless text"),
      fields: { workerFile: "/etc/passwd", onWorker: "x", limits: '{"maxBytes":1}', bucket: "other" },
    });
    assert.equal(res.status, 201);
    const args = app.db.state.rpcCalls[0].args;
    assert.equal(args.p_created_by, ADMIN_A.id);
    assert.equal(args.p_content, "harmless text");
    assert.equal(app.db.state.uploads.length, 0, "the bucket field did not redirect anything");

    // more than 4 non-file fields is refused outright
    const stuffed = await app.upload({
      file: txtFile("another text"),
      fields: { a: "1", b: "2", c: "3", d: "4", e: "5" },
    });
    assert.equal(stuffed.status, 400);
    assert.equal(app.db.state.rpcCalls.length, 1, "no second document was created");
  } finally {
    await app.close();
  }
});

// ─────────────────────────────────────────
// 10 / 11. Database failure; "queue" failure (the first job is created with the document)
// ─────────────────────────────────────────
test("10. a database refusal after the file was stored: safe 500, file removed, nothing leaked", async () => {
  const db = makeFakeDb();
  db.state.rpcResult = () => ({ data: null, error: { code: "P0001", message: "SECRET internal: relation knowledge_documents violates something", details: "SECRET detail", hint: "SECRET hint" } });
  const app = await startApp({ db });
  try {
    const res = await app.upload({ file: pdfFile() });
    assert.equal(res.status, 500);
    assert.equal(res.body.success, false);
    assertNoLeak(res);
    assert.equal(db.state.uploads.length, 1);
    assert.equal(db.state.removed.length, 1, "the stored file was removed");
    assert.deepEqual(db.state.removed[0].paths, [db.state.uploads[0].path]);
    assert.equal(db.state.cleanupRows.length, 0, "no cleanup task needed when removal worked");
    assert.equal(app.auditCalls.length, 0, "no audit entry for a failed upload");
  } finally {
    await app.close();
  }
});

test("10b. duplicate content -> 409, inactive clinic -> 403; the stored file is removed in both cases", async () => {
  for (const [code, status] of [["23505", 409], ["KN004", 403]]) {
    const db = makeFakeDb();
    db.state.rpcResult = () => ({ data: null, error: { code, message: "SECRET " + code } });
    const app = await startApp({ db });
    try {
      const res = await app.upload({ file: pdfFile() });
      assert.equal(res.status, status, code);
      assertNoLeak(res);
      assert.equal(db.state.removed.length, 1, `file removed for ${code}`);
    } finally {
      await app.close();
    }
  }
});

test("10c. a refused TXT creates no Storage object, so there is nothing to clean up", async () => {
  const db = makeFakeDb();
  db.state.rpcResult = () => ({ data: null, error: { code: "23505", message: "dup" } });
  const app = await startApp({ db });
  try {
    const res = await app.upload({ file: txtFile() });
    assert.equal(res.status, 409);
    assert.equal(db.state.uploads.length, 0);
    assert.equal(db.state.removed.length, 0);
  } finally {
    await app.close();
  }
});

test("10d. if Storage itself fails, no document is created and the answer is a safe 502", async () => {
  const db = makeFakeDb();
  db.state.uploadResult = () => ({ data: null, error: { message: "SECRET bucket not found", statusCode: "404" } });
  const app = await startApp({ db });
  try {
    const res = await app.upload({ file: pdfFile() });
    assert.equal(res.status, 502);
    assertNoLeak(res);
    assert.equal(db.state.rpcCalls.length, 0, "no document row without its file");
  } finally {
    await app.close();
  }
});

test("11. unknown outcome (network error) and the document does NOT exist: file removed, safe 500", async () => {
  const db = makeFakeDb();
  db.state.rpcResult = () => {
    throw new Error("SECRET fetch failed: ECONNRESET");
  };
  db.state.documentExists = () => ({ data: null, error: null });
  const app = await startApp({ db });
  try {
    const res = await app.upload({ file: pdfFile() });
    assert.equal(res.status, 500);
    assertNoLeak(res);
    assert.equal(db.state.removed.length, 1);
    assert.ok(!db.state.rpcCalls.some((c) => c.name === "queue_knowledge_update"));
  } finally {
    await app.close();
  }
});

test("11b. unknown outcome but the document DOES exist: reported as success and the file is KEPT", async () => {
  const db = makeFakeDb();
  db.state.rpcResult = () => ({ data: null, error: { code: "", message: "SECRET timeout" } }); // no Postgres code = unknown outcome
  db.state.documentExists = (filters) => ({ data: { id: filters.id }, error: null });
  const app = await startApp({ db });
  try {
    const res = await app.upload({ file: pdfFile() });
    assert.equal(res.status, 201);
    assert.equal(db.state.removed.length, 0, "the file of an existing document is never removed");
    const check = db.state.calls.find((c) => c.type === "select" && c.table === "knowledge_documents");
    assert.equal(check.filters.clinic_id, CLINIC_A, "the existence check is also limited to this clinic");
  } finally {
    await app.close();
  }
});

test("11c. unknown outcome and we cannot find out: the file is KEPT (a stray file is harmless) and the answer is a safe 500", async () => {
  const db = makeFakeDb();
  db.state.rpcResult = () => {
    throw new Error("SECRET network down");
  };
  db.state.documentExists = () => ({ data: null, error: { message: "SECRET also down" } });
  const app = await startApp({ db });
  try {
    const res = await app.upload({ file: pdfFile() });
    assert.equal(res.status, 500);
    assertNoLeak(res);
    assert.equal(db.state.removed.length, 0);
    assert.equal(db.state.cleanupRows.length, 0, "not queued for deletion either: the document might exist");
  } finally {
    await app.close();
  }
});

// ─────────────────────────────────────────
// 11d. The database answered WITHOUT an error, but not with { document_id, job_id }
// ─────────────────────────────────────────
const DOC_1 = "00000000-0000-4000-8000-000000000001"; // the id the test app generates for the first upload
const JOB = "99999999-9999-4999-8999-999999999999";
const MALFORMED_RPC_RESPONSES = [
  ["data is null", null],
  ["data is undefined", undefined],
  ["empty object", {}],
  ["no job id", { document_id: DOC_1 }],
  ["no document id", { job_id: JOB }],
  ["document id of another document", { document_id: "00000000-0000-4000-8000-0000000000ff", job_id: JOB }],
  ["job id is an empty string", { document_id: DOC_1, job_id: "" }],
  ["job id is a number", { document_id: DOC_1, job_id: 123 }],
  ["job id is not a UUID", { document_id: DOC_1, job_id: "not-a-uuid" }],
  ["a string instead of an object", "ok"],
  ["an array", [{ document_id: DOC_1, job_id: JOB }]],
  ["a number", 1],
  ["true", true],
];

test("11d. a malformed or empty reply is NOT success: when the document does not exist, the file is removed and the answer is a safe 500", async () => {
  for (const [why, data] of MALFORMED_RPC_RESPONSES) {
    const db = makeFakeDb();
    db.state.rpcResult = () => ({ data, error: null });
    db.state.documentExists = () => ({ data: null, error: null });
    const app = await startApp({ db });
    try {
      const res = await app.upload({ file: pdfFile() });
      assert.equal(res.status, 500, why);
      assert.equal(res.body.success, false, why);
      assertNoLeak(res);
      assert.equal(app.auditCalls.length, 0, `${why}: no audit entry for a failed upload`);

      const checks = db.state.calls.filter((c) => c.type === "select" && c.table === "knowledge_documents");
      assert.equal(checks.length, 1, `${why}: existence was checked`);
      assert.deepEqual(checks[0].filters, { id: DOC_1, clinic_id: CLINIC_A }, `${why}: checked by document id AND clinic id`);

      assert.equal(db.state.removed.length, 1, `${why}: the stored file was removed`);
      assert.deepEqual(db.state.removed[0].paths, [db.state.uploads[0].path]);
    } finally {
      await app.close();
    }
  }
});

test("11e. a malformed reply but the document DOES exist (confirmed by id + clinic): success with no job id, and the file is KEPT", async () => {
  for (const [why, data] of MALFORMED_RPC_RESPONSES) {
    const db = makeFakeDb();
    db.state.rpcResult = () => ({ data, error: null });
    db.state.documentExists = (filters) => ({ data: { id: filters.id }, error: null });
    const app = await startApp({ db });
    try {
      const res = await app.upload({ file: pdfFile() });
      assert.equal(res.status, 201, why);
      assert.equal(res.body.data.document.id, DOC_1, why);
      assert.equal(res.body.data.document.job_id, null, `${why}: the job id is unknown, so none is claimed`);
      assert.equal(db.state.removed.length, 0, `${why}: the file of an existing document is kept`);
      const check = db.state.calls.find((c) => c.type === "select" && c.table === "knowledge_documents");
      assert.deepEqual(check.filters, { id: DOC_1, clinic_id: CLINIC_A }, `${why}: checked by document id AND clinic id`);
      assert.equal(app.auditCalls.length, 1, `${why}: confirmed documents are audited`);
    } finally {
      await app.close();
    }
  }
});

test("11f. a malformed reply and the existence check also fails: not success, and the file is KEPT", async () => {
  for (const [why, data] of MALFORMED_RPC_RESPONSES) {
    const db = makeFakeDb();
    db.state.rpcResult = () => ({ data, error: null });
    db.state.documentExists = () => ({ data: null, error: { message: "SECRET check failed" } });
    const app = await startApp({ db });
    try {
      const res = await app.upload({ file: pdfFile() });
      assert.equal(res.status, 500, why);
      assertNoLeak(res);
      assert.equal(db.state.removed.length, 0, `${why}: file kept because the document might exist`);
      assert.equal(db.state.cleanupRows.length, 0, `${why}: and not queued for deletion either`);
    } finally {
      await app.close();
    }
  }
});

test("11g. a malformed reply for a TXT upload follows the same rules (no Storage file involved)", async () => {
  // does not exist -> 500
  let db = makeFakeDb();
  db.state.rpcResult = () => ({ data: null, error: null });
  let app = await startApp({ db });
  try {
    const res = await app.upload({ file: txtFile() });
    assert.equal(res.status, 500);
    assertNoLeak(res);
    assert.equal(db.state.uploads.length + db.state.removed.length, 0);
  } finally {
    await app.close();
  }
  // exists -> 201 without a job id
  db = makeFakeDb();
  db.state.rpcResult = () => ({ data: {}, error: null });
  db.state.documentExists = (filters) => ({ data: { id: filters.id }, error: null });
  app = await startApp({ db });
  try {
    const res = await app.upload({ file: txtFile() });
    assert.equal(res.status, 201);
    assert.equal(res.body.data.document.job_id, null);
  } finally {
    await app.close();
  }
});

test("11h. a correct reply is still success with its real job id, and needs no existence check", async () => {
  const app = await startApp();
  try {
    const res = await app.upload({ file: pdfFile() });
    assert.equal(res.status, 201);
    assert.equal(res.body.data.document.job_id, JOB);
    assert.equal(app.db.state.calls.filter((c) => c.type === "select" && c.table === "knowledge_documents").length, 0);
  } finally {
    await app.close();
  }
});

test("isValidCreateResponse accepts only { document_id: <this document>, job_id: <uuid> }", () => {
  const { isValidCreateResponse } = _internals;
  assert.equal(isValidCreateResponse({ document_id: DOC_1, job_id: JOB }, DOC_1), true);
  assert.equal(isValidCreateResponse({ document_id: DOC_1, job_id: JOB, extra: 1 }, DOC_1), true);
  for (const [why, data] of MALFORMED_RPC_RESPONSES) assert.equal(isValidCreateResponse(data, DOC_1), false, why);
});

// ─────────────────────────────────────────
// 12. Cleanup
// ─────────────────────────────────────────
test("12. if removing the stored file fails, a cleanup task is queued for this clinic's path", async () => {
  const db = makeFakeDb();
  db.state.rpcResult = () => ({ data: null, error: { code: "P0001", message: "x" } });
  db.state.removeResult = () => ({ data: null, error: { message: "SECRET storage down" } });
  const app = await startApp({ db });
  try {
    const res = await app.upload({ file: pdfFile() });
    assert.equal(res.status, 500);
    assertNoLeak(res);
    assert.equal(db.state.cleanupRows.length, 1);
    const row = db.state.cleanupRows[0];
    assert.equal(row.clinic_id, CLINIC_A);
    assert.equal(row.document_id, null);
    assert.equal(row.storage_path, db.state.uploads[0].path);
    assert.ok(row.storage_path.startsWith(`${CLINIC_A}/`), "matches the table's clinic-folder constraint");
  } finally {
    await app.close();
  }
});

test("12b. if removal AND the cleanup queue both fail, the user still gets a safe 500 (and the failure is logged)", async () => {
  const db = makeFakeDb();
  db.state.rpcResult = () => ({ data: null, error: { code: "P0001", message: "x" } });
  db.state.removeResult = () => {
    throw new Error("SECRET remove exploded");
  };
  db.state.cleanupInsertResult = () => ({ error: { message: "SECRET insert failed" } });
  const logged = [];
  const service = createKnowledgeUploadService({ db, log: { error: (m) => logged.push(m) } });
  await assert.rejects(
    service.uploadDocument({ clinicId: CLINIC_A, userId: ADMIN_A.id, file: { buffer: makePdf(["x"]), originalname: "a.pdf", mimetype: "application/pdf" } }),
    (e) => e.status === 500 && !/SECRET/.test(e.message)
  );
  assert.ok(logged.some((m) => /could not be removed or queued/.test(m)));
  assert.ok(!logged.some((m) => /SECRET/.test(m)), "log lines contain no database or storage message");
});

// ─────────────────────────────────────────
// 13. No sensitive details in responses
// ─────────────────────────────────────────
test("13. an unexpected crash inside the service is answered with a generic message (no error text, no stack)", async () => {
  const controller = createKnowledgeController({
    service: {
      uploadDocument: async () => {
        throw new Error("SECRET /srv/app/node_modules/x.js:12:3 password=hunter2");
      },
    },
    audit: { AUDIT_ACTIONS: {}, createAuditLog() {}, getClientIp: () => "x" },
  });
  const original = console.error;
  console.error = () => {};
  const app = express();
  app.use((req, res, next) => ((req.user = ADMIN_A), (req.knowledgeClinicId = CLINIC_A), next()));
  app.use((req, res, next) => require("multer")({ storage: require("multer").memoryStorage() }).single("file")(req, res, next));
  app.post("/u", controller.uploadDocument);
  const server = await new Promise((r) => {
    const s = app.listen(0, "127.0.0.1", () => r(s));
  });
  try {
    const form = new FormData();
    form.append("file", new File(["hello"], "a.txt", { type: "text/plain" }));
    const res = await fetch(`http://127.0.0.1:${server.address().port}/u`, { method: "POST", body: form });
    const text = await res.text();
    assert.equal(res.status, 500);
    assert.ok(!/SECRET|hunter2|node_modules/.test(text));
  } finally {
    console.error = original;
    await new Promise((r) => server.close(r));
  }
});

test("13b. success responses contain only id, title, type, status and job id", async () => {
  const app = await startApp();
  try {
    const res = await app.upload({ file: pdfFile() });
    assert.deepEqual(Object.keys(res.body.data.document).sort(), ["id", "job_id", "source_type", "status", "title"]);
    assert.ok(!/knowledge-documents|source\.pdf|storage|bucket/i.test(res.text));
  } finally {
    await app.close();
  }
});

// ─────────────────────────────────────────
// Rate limiting is wired in
// ─────────────────────────────────────────
test("rate limiting: the real upload limiter is part of the route (21st upload in an hour is refused)", async () => {
  const app = await startApp({ limiters: { general: knowledgeRateLimiter, upload: knowledgeUploadRateLimiter } });
  try {
    const user = { ...ADMIN_A, id: "77777777-7777-4777-8777-777777777777" };
    let lastStatus = 0;
    for (let i = 0; i < 21; i++) {
      const res = await app.upload({ user, file: txtFile(`document number ${i}`) });
      lastStatus = res.status;
      if (i < 20) assert.equal(res.status, 201, `upload ${i + 1}`);
    }
    assert.equal(lastStatus, 429);
  } finally {
    await app.close();
  }
});

// ─────────────────────────────────────────
// Small helpers
// ─────────────────────────────────────────
test("names and titles: control and direction-override characters are removed and length is limited", () => {
  const { cleanDisplayName, cleanFileName, deriveTitle, isDefiniteDbError } = _internals;
  assert.equal(cleanDisplayName("a\u0000b\u202Ec\u2067d"), "a b c d");
  assert.equal(cleanDisplayName(["x"]), "");
  assert.equal(cleanDisplayName(undefined), "");
  assert.equal(cleanFileName("C:\\Users\\me\\Documents\\fees.pdf"), "fees.pdf");
  assert.equal(cleanFileName("/etc/passwd"), "passwd");
  assert.equal([...cleanFileName("x".repeat(500) + ".pdf")].length, 200);
  assert.equal(cleanDisplayName("క".repeat(300), 200), "క".repeat(200), "counts characters, not bytes");
  assert.equal(deriveTitle("", "report.final.pdf"), "report.final");
  assert.equal(deriveTitle(undefined, ""), "Untitled document");
  assert.equal(deriveTitle("x".repeat(500), "a.pdf").length, 200);
  assert.equal(isDefiniteDbError({ code: "23505" }), true);
  assert.equal(isDefiniteDbError({ code: "KN007" }), true);
  assert.equal(isDefiniteDbError({ code: "PGRST202" }), true);
  assert.equal(isDefiniteDbError({ code: "" }), false);
  assert.equal(isDefiniteDbError({ code: "ECONNRESET" }), false);
  assert.equal(isDefiniteDbError(new Error("fetch failed")), false);
  assert.equal(isDefiniteDbError(null), false);
});

test("the service refuses to run without a clinic or user (no accidental default clinic)", async () => {
  const service = createKnowledgeUploadService({ db: makeFakeDb(), log: silentLog });
  const file = { buffer: Buffer.from("hello"), originalname: "a.txt", mimetype: "text/plain" };
  await assert.rejects(service.uploadDocument({ clinicId: undefined, userId: ADMIN_A.id, file }), (e) => e.status === 500);
  await assert.rejects(service.uploadDocument({ clinicId: CLINIC_A, userId: undefined, file }), (e) => e.status === 500);
  await assert.rejects(service.uploadDocument({ clinicId: CLINIC_A, userId: ADMIN_A.id, file: undefined }), (e) => e.status === 500);
});

test("11i. the service never reads or writes the knowledge tables directly (the backend key has no table access)", async () => {
  const db = makeFakeDb();
  const direct = [];
  const originalFrom = db.from;
  db.from = (table) => {
    direct.push(table);
    return originalFrom(table);
  };
  db.state.rpcResult = () => ({ data: null, error: null }); // forces the existence check
  db.state.documentExists = () => ({ data: null, error: null });
  const app = await startApp({ db });
  try {
    await app.upload({ file: pdfFile() });
    assert.ok(!direct.some((t) => t.startsWith("knowledge_") && t !== "knowledge_storage_cleanup"), `direct table use: ${direct}`);
    const check = db.state.calls.find((c) => c.type === "select");
    assert.ok(check, "existence was checked through the function");
  } finally {
    await app.close();
  }
});

test("11j. an existence reply that is not true/false is treated as unknown (file kept)", async () => {
  const db = makeFakeDb();
  const orig = db.rpc;
  db.rpc = async (name, args) => (name === "knowledge_document_exists" ? { data: "yes", error: null } : orig(name, args));
  db.state.rpcResult = () => ({ data: null, error: null });
  const app = await startApp({ db });
  try {
    const res = await app.upload({ file: pdfFile() });
    assert.equal(res.status, 500);
    assert.equal(db.state.removed.length, 0, "unknown: the file is kept");
  } finally {
    await app.close();
  }
});