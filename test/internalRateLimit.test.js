/**
 * ============================================================
 * FILE: test/internalRateLimit.test.js
 * PURPOSE: RAG Phase 2 Closing batch A. Proves that the GLOBAL rate limiter
 *          (100/min per IP, src/config/rateLimit.js) does not cap trusted
 *          n8n calls, while callers with no key or a wrong key are still capped.
 * RUN WITH: node --test test/internalRateLimit.test.js
 *
 * HOW: a real Express app in the same order as src/index.js
 * (express.json -> globalRateLimiter -> internal knowledge route), real
 * internalAuth, real HTTP. The retrieval service is a fake. No network,
 * no Supabase, no credentials.
 * ============================================================
 */

process.env.SUPABASE_URL = process.env.SUPABASE_URL || "http://127.0.0.1:9";
process.env.SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || "test-service-key-not-real";
process.env.N8N_INTERNAL_API_KEY = "test-internal-key-1234567890";

const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");

const KEY = process.env.N8N_INTERNAL_API_KEY;
const CLINIC = "a0000000-0000-0000-0000-000000000001";

// Fresh modules per app, so every test gets its own limiter counters
const freshApp = ({ retrieveMax } = {}) => {
  for (const id of Object.keys(require.cache)) {
    if (id.includes("/src/") || id.includes("\\src\\")) delete require.cache[id];
  }
  if (retrieveMax) process.env.KNOWLEDGE_RETRIEVE_RATE_LIMIT_PER_MIN = String(retrieveMax);
  else delete process.env.KNOWLEDGE_RETRIEVE_RATE_LIMIT_PER_MIN;

  const { globalRateLimiter } = require("../src/config/rateLimit");
  const { createKnowledgeInternalRouter } = require("../src/routes/knowledgeInternal");
  const { knowledgeRetrieveRateLimiter } = require("../src/config/rateLimit");

  const app = express();
  app.set("trust proxy", 1);
  app.use(express.json({ limit: "10kb" }));
  app.use(globalRateLimiter);
  app.use(
    "/api/internal/knowledge",
    createKnowledgeInternalRouter({
      retrievalService: { retrieve: async () => ({ count: 0, results: [] }) },
      limiter: knowledgeRetrieveRateLimiter,
    })
  );
  app.get("/ping", (req, res) => res.json({ ok: true }));
  return app;
};

const withServer = async (app, fn) => {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
};

const count = async (n, send) => {
  const codes = {};
  for (let i = 0; i < n; i++) {
    const r = await send();
    codes[r.status] = (codes[r.status] || 0) + 1;
  }
  return codes;
};

const retrieve = (base, key) => () =>
  fetch(`${base}/api/internal/knowledge/retrieve`, {
    method: "POST",
    headers: key === undefined ? { "content-type": "application/json" } : { "content-type": "application/json", "x-replyo-internal-key": key },
    body: JSON.stringify({ clinic_id: CLINIC, query: "What time do you open?" }),
  });

test("A1. 150 trusted n8n retrieve calls in a minute are NOT cut at the global 100", async () => {
  await withServer(freshApp(), async (base) => {
    const codes = await count(150, retrieve(base, KEY));
    assert.deepEqual(codes, { 200: 150 });
  });
});

test("A2. the endpoint's own limit still applies to trusted calls", async () => {
  await withServer(freshApp({ retrieveMax: 120 }), async (base) => {
    const codes = await count(130, retrieve(base, KEY));
    assert.deepEqual(codes, { 200: 120, 429: 10 });
  });
});

test("A3. a WRONG key is still counted by the global limiter (401 x100, then 429)", async () => {
  await withServer(freshApp(), async (base) => {
    const codes = await count(110, retrieve(base, "wrong-key-wrong-key-wrong-k"));
    assert.deepEqual(codes, { 401: 100, 429: 10 });
  });
});

test("A4. a MISSING key is still counted by the global limiter", async () => {
  await withServer(freshApp(), async (base) => {
    const codes = await count(105, retrieve(base, undefined));
    assert.deepEqual(codes, { 401: 100, 429: 5 });
  });
});

test("A5. the key does not unlock anything outside the internal routes' own auth (ordinary routes keep the 100/min cap without a key)", async () => {
  await withServer(freshApp(), async (base) => {
    const codes = await count(105, () => fetch(`${base}/ping`));
    assert.deepEqual(codes, { 200: 100, 429: 5 });
  });
});

test("A6. no N8N_INTERNAL_API_KEY configured: nothing is skipped (fail closed)", async () => {
  const saved = process.env.N8N_INTERNAL_API_KEY;
  delete process.env.N8N_INTERNAL_API_KEY;
  try {
    const { hasValidInternalKey } = require("../src/middleware/internalAuth");
    assert.equal(hasValidInternalKey({ get: () => "" }), false);
    assert.equal(hasValidInternalKey({ get: () => saved }), false);
    assert.equal(hasValidInternalKey(undefined), false);
  } finally {
    process.env.N8N_INTERNAL_API_KEY = saved;
  }
});
