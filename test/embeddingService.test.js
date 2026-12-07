/**
 * Tests for src/services/embeddingService.js - NO real network: a fake fetch plays OpenAI.
 * Run: node --test
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { createEmbeddingService, createEmbeddingServiceFromEnv, EmbeddingError } = require("../src/services/embeddingService");

const DIMS = 1536;
const vec = (seed = 0.1) => Array.from({ length: DIMS }, (_, i) => seed + i * 1e-6);

/** Fake OpenAI. `script` is an array of steps used in order (the last one repeats). */
const makeFetch = (script) => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, init, body });
    const step = script[Math.min(calls.length - 1, script.length - 1)];
    if (typeof step === "function") return step(body, init, calls.length);
    return step;
  };
  fetchImpl.calls = calls;
  return fetchImpl;
};
const okFor = (body, { shuffle = false, dims = DIMS } = {}) => {
  let data = body.input.map((text, index) => ({ index, embedding: Array.from({ length: dims }, (_, i) => (text.length % 7) + i * 1e-6) }));
  if (shuffle) data = data.reverse();
  return { status: 200, headers: { get: () => null }, json: async () => ({ data }) };
};
const status = (code, headers = {}, bodyText = "irrelevant") => ({
  status: code,
  headers: { get: (k) => headers[k.toLowerCase()] ?? null },
  json: async () => ({ error: { message: bodyText } }),
});
const noSleep = () => {
  const sleeps = [];
  const fn = async (ms) => void sleeps.push(ms);
  fn.sleeps = sleeps;
  return fn;
};
const svc = (fetchImpl, extra = {}) => createEmbeddingService({ apiKey: "sk-SECRETKEY", fetchImpl, sleep: noSleep(), ...extra });
const rejectsWith = async (promise, code, retryable) => {
  await assert.rejects(promise, (e) => {
    assert.ok(e instanceof EmbeddingError, `expected EmbeddingError, got ${e && e.name}: ${e && e.message}`);
    assert.equal(e.code, code);
    assert.equal(e.retryable, retryable);
    return true;
  });
};

test("1. embeddings are returned in input order, even if OpenAI answers out of order", async () => {
  const f = makeFetch([(b) => okFor(b, { shuffle: true })]);
  const out = await svc(f).embed(["a", "bb", "ccc"]);
  assert.equal(out.length, 3);
  assert.equal(out[0][0], 1); // length 1 % 7
  assert.equal(out[1][0], 2);
  assert.equal(out[2][0], 3);
  assert.ok(out.every((v) => v.length === DIMS));
});

test("2. the request uses the configured model and 1536 dimensions, and the key only in the header", async () => {
  const f = makeFetch([(b) => okFor(b)]);
  await svc(f).embed(["hello"]);
  const { body, init, url } = f.calls[0];
  assert.equal(url, "https://api.openai.com/v1/embeddings");
  assert.equal(body.model, "text-embedding-3-small");
  assert.equal(body.dimensions, 1536);
  assert.equal(body.encoding_format, "float");
  assert.deepEqual(body.input, ["hello"]);
  assert.equal(init.headers.Authorization, "Bearer sk-SECRETKEY");
  assert.ok(!init.body.includes("sk-SECRETKEY"), "the key is not in the body");
});

test("3. big lists are split into batches (150 texts, batch 64 -> 64 + 64 + 22)", async () => {
  const f = makeFetch([(b) => okFor(b)]);
  const texts = Array.from({ length: 150 }, (_, i) => `text number ${i}`);
  const out = await svc(f, { batchSize: 64 }).embed(texts);
  assert.deepEqual(f.calls.map((c) => c.body.input.length), [64, 64, 22]);
  assert.equal(out.length, 150);
});

test("4. identical texts are sent only once (no wasted API calls) and still returned in the right places", async () => {
  const f = makeFetch([(b) => okFor(b)]);
  const out = await svc(f).embed(["same", "other text", "same", "same"]);
  assert.deepEqual(f.calls[0].body.input, ["same", "other text"]);
  assert.equal(out.length, 4);
  assert.equal(out[0], out[2]);
  assert.equal(out[0], out[3]);
  assert.notEqual(out[0][0], out[1][0]);
});

test("5. INVALID DIMENSIONS: a vector of the wrong size is refused, not retried, and not retryable", async () => {
  const f = makeFetch([(b) => okFor(b, { dims: 1000 })]);
  await rejectsWith(svc(f).embed(["x"]), "WRONG_DIMENSIONS", false);
  assert.equal(f.calls.length, 1, "no point asking again");
});

test("5b. wrong number of vectors / duplicate index / missing vector / non-number are all refused", async () => {
  const bad = {
    "too few": (b) => ({ status: 200, headers: { get: () => null }, json: async () => ({ data: [{ index: 0, embedding: vec() }] }) }),
    "duplicate index": (b) => ({ status: 200, headers: { get: () => null }, json: async () => ({ data: b.input.map(() => ({ index: 0, embedding: vec() })) }) }),
    "index out of range": (b) => ({ status: 200, headers: { get: () => null }, json: async () => ({ data: b.input.map((_, i) => ({ index: i + 5, embedding: vec() })) }) }),
    "no data": () => ({ status: 200, headers: { get: () => null }, json: async () => ({}) }),
    "embedding not an array": (b) => ({ status: 200, headers: { get: () => null }, json: async () => ({ data: b.input.map((_, i) => ({ index: i, embedding: "nope" })) }) }),
    "string inside a vector": (b) => ({ status: 200, headers: { get: () => null }, json: async () => ({ data: b.input.map((_, i) => ({ index: i, embedding: vec().map((x, j) => (j === 3 ? "0.5" : x)) })) }) }),
    "null inside a vector": (b) => ({ status: 200, headers: { get: () => null }, json: async () => ({ data: b.input.map((_, i) => ({ index: i, embedding: vec().map((x, j) => (j === 3 ? null : x)) })) }) }),
    "answer is not JSON": () => ({ status: 200, headers: { get: () => null }, json: async () => { throw new Error("bad json"); } }),
  };
  for (const [why, step] of Object.entries(bad)) {
    const f = makeFetch([step]);
    await rejectsWith(svc(f).embed(["one", "two"]), "BAD_RESPONSE", true).catch((e) => {
      e.message = `${why}: ${e.message}`;
      throw e;
    });
  }
});

test("6. OPENAI API FAILURE: a rate limit (429) is retried and then succeeds; Retry-After is respected", async () => {
  const sleep = noSleep();
  const f = makeFetch([status(429, { "retry-after": "3" }), (b) => okFor(b)]);
  const s = createEmbeddingService({ apiKey: "k", fetchImpl: f, sleep });
  const out = await s.embed(["x"]);
  assert.equal(out.length, 1);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(sleep.sleeps, [3000]);
});

test("6b. a rate limit that never ends gives up after maxAttempts with a retryable error", async () => {
  const f = makeFetch([status(429)]);
  await rejectsWith(svc(f, { maxAttempts: 3 }).embed(["x"]), "RATE_LIMITED", true);
  assert.equal(f.calls.length, 3);
});

test("6c. backoff grows (1s, 2s, ...) and is capped", async () => {
  const sleep = noSleep();
  const f = makeFetch([status(500)]);
  const s = createEmbeddingService({ apiKey: "k", fetchImpl: f, sleep, maxAttempts: 5, maxBackoffMs: 3000 });
  await rejectsWith(s.embed(["x"]), "SERVER_ERROR", true);
  assert.deepEqual(sleep.sleeps, [1000, 2000, 3000, 3000]);
});

test("6d. a server error (500) is retried and then succeeds", async () => {
  const f = makeFetch([status(500), status(503), (b) => okFor(b)]);
  const out = await svc(f).embed(["x"]);
  assert.equal(out.length, 1);
  assert.equal(f.calls.length, 3);
});

test("6e. a bad request (400) is permanent: one call, not retryable", async () => {
  const f = makeFetch([status(400)]);
  await rejectsWith(svc(f).embed(["x"]), "BAD_REQUEST", false);
  assert.equal(f.calls.length, 1);
});

test("6f. a refused key (401) is a setup problem: not retried now, but retryable later (the document is not blamed)", async () => {
  const f = makeFetch([status(401)]);
  await rejectsWith(svc(f).embed(["x"]), "AUTH_FAILED", true);
  assert.equal(f.calls.length, 1);
});

test("6g. a network failure is retried then reported as retryable", async () => {
  const f = makeFetch([() => { throw new Error("ECONNRESET secret-host"); }]);
  await rejectsWith(svc(f, { maxAttempts: 2 }).embed(["x"]), "NETWORK", true);
  assert.equal(f.calls.length, 2);
});

test("6h. a request that takes too long is aborted and reported as a retryable timeout", async () => {
  const hang = (b, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted"))));
  const f = makeFetch([hang]);
  await rejectsWith(svc(f, { timeoutMs: 20, maxAttempts: 2 }).embed(["x"]), "TIMEOUT", true);
  assert.equal(f.calls.length, 2);
});

test("7. stopping (abort signal): before the call nothing is sent; during a call it is cancelled", async () => {
  const f = makeFetch([(b) => okFor(b)]);
  const pre = new AbortController();
  pre.abort();
  await rejectsWith(svc(f).embed(["x"], { signal: pre.signal }), "ABORTED", true);
  assert.equal(f.calls.length, 0);

  const hang = (b, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted"))));
  const f2 = makeFetch([hang]);
  const during = new AbortController();
  const p = svc(f2).embed(["x"], { signal: during.signal });
  setTimeout(() => during.abort(), 10);
  await rejectsWith(p, "ABORTED", true);
});

test("8. no API key: refused before any network call", async () => {
  const f = makeFetch([(b) => okFor(b)]);
  const s = createEmbeddingService({ apiKey: "", fetchImpl: f, sleep: noSleep() });
  await rejectsWith(s.embed(["x"]), "NO_API_KEY", false);
  assert.equal(f.calls.length, 0);
});

test("9. errors never contain the API key, the document text or what OpenAI echoed back", async () => {
  const echo = status(400, {}, "Invalid input: PATIENT SECRET TEXT sk-SECRETKEY");
  for (const step of [echo, status(500, {}, "PATIENT SECRET TEXT"), () => { throw new Error("PATIENT SECRET TEXT sk-SECRETKEY"); }]) {
    const f = makeFetch([step]);
    try {
      await svc(f, { maxAttempts: 1 }).embed(["PATIENT SECRET TEXT"]);
      assert.fail("should have thrown");
    } catch (e) {
      const all = `${e.message} ${e.stack} ${JSON.stringify(e)} ${e.code}`;
      assert.ok(!all.includes("SECRET"), `leak in: ${all}`);
      assert.ok(!all.includes("sk-"), "key leaked");
    }
  }
});

test("10. bad input is refused before any call", async () => {
  const f = makeFetch([(b) => okFor(b)]);
  const s = svc(f);
  await assert.rejects(s.embed([]), TypeError);
  await assert.rejects(s.embed("text"), TypeError);
  await assert.rejects(s.embed(["ok", "   "]), TypeError);
  await assert.rejects(s.embed(["ok", 5]), TypeError);
  assert.equal(f.calls.length, 0);
});

test("11. configuration: env defaults (model, 1536), overrides, and bad option values", () => {
  const a = createEmbeddingServiceFromEnv({ OPENAI_API_KEY: "k" });
  assert.equal(a.model, "text-embedding-3-small");
  assert.equal(a.dimensions, 1536);
  const b = createEmbeddingServiceFromEnv({ OPENAI_API_KEY: "k", EMBEDDING_MODEL: "m", EMBEDDING_DIMENSIONS: "256" });
  assert.equal(b.model, "m");
  assert.equal(b.dimensions, 256);
  assert.throws(() => createEmbeddingService({ apiKey: "k", dimensions: 0, fetchImpl: () => {} }), TypeError);
  assert.throws(() => createEmbeddingService({ apiKey: "k", batchSize: 0, fetchImpl: () => {} }), TypeError);
  assert.throws(() => createEmbeddingService({ apiKey: "k", batchSize: 5000, fetchImpl: () => {} }), TypeError);
});

test("12. OpenRouter works with the same service: only the address and the model name change", async () => {
  const calls = [];
  const orFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body, auth: init.headers.Authorization });
    return okFor(body);
  };
  const direct = createEmbeddingService({ apiKey: "sk-or-KEY", model: "openai/text-embedding-3-small", url: "https://openrouter.ai/api/v1/embeddings", fetchImpl: orFetch });
  await direct.embed(["hello"]);
  assert.equal(calls[0].url, "https://openrouter.ai/api/v1/embeddings");
  assert.equal(calls[0].body.model, "openai/text-embedding-3-small");
  assert.equal(calls[0].body.dimensions, 1536);
  assert.equal(calls[0].auth, "Bearer sk-or-KEY");

  // and the address really comes from EMBEDDING_API_URL
  const seen = [];
  const saved = globalThis.fetch;
  globalThis.fetch = async (url, init) => (seen.push(url), okFor(JSON.parse(init.body)));
  try {
    const env = { OPENAI_API_KEY: "k", EMBEDDING_MODEL: "openai/text-embedding-3-small", EMBEDDING_API_URL: "https://openrouter.ai/api/v1/embeddings" };
    await createEmbeddingServiceFromEnv(env).embed(["x"]);
    await createEmbeddingServiceFromEnv({ OPENAI_API_KEY: "k" }).embed(["x"]);
  } finally {
    globalThis.fetch = saved;
  }
  assert.deepEqual(seen, ["https://openrouter.ai/api/v1/embeddings", "https://api.openai.com/v1/embeddings"]);
});