import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const source = await readFile(new URL('../experiments/runtime.js', import.meta.url), 'utf8');

function assertJsonSerializable(value, label = 'probe result') {
  let json;
  assert.doesNotThrow(() => {
    json = JSON.stringify(value);
  }, `${label} must be strictly JSON-serializable`);
  assert.equal(typeof json, 'string', `${label} must serialize to a JSON string`);
  return JSON.parse(json);
}

async function probe(db = {}) {
  const context = vm.createContext({});
  const sdk = new vm.SyntheticModule(['db'], function () { this.setExport('db', db); }, { context });
  const module = new vm.SourceTextModule(source, { context });
  await module.link((name) => {
    assert.equal(name, 'sdk');
    return sdk;
  });
  await module.evaluate();
  return module.namespace.default;
}

test('CPU workload retains its checksum in a sandbox without Node globals', async () => {
  const run = await probe();
  const meta = await run({ kind: 'metadata' });
  assertJsonSerializable(meta, 'metadata');
  const result = await run({ kind: 'cpu', iterations: 1_000_000 });
  assertJsonSerializable(result, 'cpu');
  assert.equal(result.checksum, 868636661);
  assert.equal(result.iterations, 1_000_000);
});

test('buffer and heap probes fill and verify all requested blocks', async () => {
  const run = await probe();
  const buffer = await run({ kind: 'buffer', mib: 2 });
  const heap = await run({ kind: 'heap', mib: 2 });
  assertJsonSerializable(buffer, 'buffer');
  assertJsonSerializable(heap, 'heap');
  assert.equal(buffer.elements, 2 * 1024 * 1024);
  assert.equal(buffer.checksum, 6);
  assert.equal(heap.elements, 2 * 1024 * 1024 / 8);
  assert.equal(heap.checksum, 4);
});

test('byte-granular buffer checks cover a partial last block and distinguish reservation from filling', async () => {
  const run = await probe();
  const filled = await run({ kind: 'binary', bytes: 8193, chunkBytes: 4096, touch: 'fill' });
  assertJsonSerializable(filled, 'binary fill');
  assert.equal(filled.totalBytes, 8193);
  assert.equal(filled.count, 3);
  assert.equal(filled.verifiedPages, 3);
  assert.equal(filled.checksum, 12);
  const reserved = await run({ kind: 'binary', bytes: 8193, touch: 'edges' });
  assertJsonSerializable(reserved, 'binary edges');
  assert.equal(reserved.count, 1);
  assert.equal(reserved.verifiedPages, 0);
  assert.equal(reserved.checksum, 2);
  await assert.rejects(() => run({ kind: 'binary', bytes: 0, touch: 'fill' }));
  await assert.rejects(() => run({ kind: 'binary', bytes: 8 * 1024 ** 3 + 1, touch: 'fill' }));
  await assert.rejects(() => run({ kind: 'binary', bytes: 8193, touch: 'edges', fullView: 'yes' }));
  const viewed = await run({ kind: 'binary', bytes: 8193, touch: 'edges', fullView: true });
  assertJsonSerializable(viewed, 'binary fullView');
  assert.equal(viewed.fullView, true);
});

test('buffer settling keeps a bounded CPU workload and a verifiable result', async () => {
  const run = await probe();
  const result = await run({ kind: 'binary', bytes: 1, touch: 'edges', settle: true });
  assertJsonSerializable(result, 'binary settle');
  assert.equal(result.settleChecksum, 1293436906);
  assert.equal(result.totalBytes, 1);
  assert.equal(result.verifiedPages, 0);
});

test('minimal buffer runtime needs no SDK and verifies an incomplete final page', async () => {
  const minimalSource = await readFile(new URL('../experiments/buffer-isolated.js', import.meta.url), 'utf8');
  const module = new vm.SourceTextModule(minimalSource, { context: vm.createContext({}) });
  await module.link(() => { throw new Error('Minimal runtime must not import an SDK'); });
  await module.evaluate();
  const result = module.namespace.default({ bytes: 4097, touch: 'fill' });
  assert.equal(result.totalBytes, 4097);
  assert.equal(result.verifiedPages, 2);
  assert.equal(result.checksum, 1293436906);
  assert.throws(() => module.namespace.default({ bytes: 0, touch: 'fill' }));
  assert.throws(() => module.namespace.default({ bytes: 8 * 1024 ** 3 + 1, touch: 'fill' }));
});

test('unbounded workloads and unsafe table names are rejected before any SQL', async () => {
  let sqlCalls = 0;
  const run = await probe({ run() { sqlCalls++; } });
  for (const input of [
    null,
    { kind: 'cpu', iterations: -1 },
    { kind: 'cpu', iterations: 30_000_000_001 },
    { kind: 'buffer', mib: 1025 },
    { kind: 'heap', mib: 1.5 },
    { kind: 'storage', action: 'drop', table: 'users' },
    { kind: 'storage', action: 'drop', table: '__tg_probe_123456789abc;DROP TABLE users' },
    { kind: 'storage', action: 'fill', table: '__tg_probe_123456789abc', mib: 9 },
    { kind: 'storage', action: 'fill', table: '__tg_probe_123456789abc', blocks: 129 },
    { kind: 'sql', query: 'toString' },
  ]) await assert.rejects(() => run(input));
  assert.equal(sqlCalls, 0);
});

test('storage writes and cleanup address only the named probe table', async () => {
  const statements = [];
  const run = await probe({
    async run(sql, bindings) { statements.push({ sql, bindings }); },
    async get(sql) {
      assert.ok(sql.includes('"__tg_probe_123456789abc"'));
      return { rows: 16, payloadBytes: 1048576 };
    },
  });
  const input = { kind: 'storage', table: '__tg_probe_123456789abc' };
  assertJsonSerializable(await run({ ...input, action: 'create' }), 'storage create');
  const result = await run({ ...input, action: 'fill', mib: 1 });
  assertJsonSerializable(result, 'storage fill');
  assertJsonSerializable(await run({ ...input, action: 'drop' }), 'storage drop');
  assert.equal(result.payloadBytes, 1048576);
  assert.equal(statements[1].bindings[':chunks'], 16);
  assert.match(statements[0].sql, /^CREATE TABLE "__tg_probe_123456789abc" /);
  assert.equal(statements[2].sql, 'DROP TABLE IF EXISTS "__tg_probe_123456789abc"');
});

test('compaction refuses a database containing user tables', async () => {
  let writes = 0;
  const run = await probe({
    async all() { return [{ name: 'users' }]; },
    async run() { writes++; },
  });
  await assert.rejects(() => run({ kind: 'compact-empty-db' }), /empty database/);
  assert.equal(writes, 0);
});

test('the write/read health check drops its own table if reading fails', async () => {
  const statements = [];
  const run = await probe({
    async run(sql) { statements.push(sql); },
    async get() { throw new Error('Read failed'); },
  });
  await assert.rejects(() => run({ kind: 'storage', action: 'check', table: '__tg_probe_123456789abc' }), /Read failed/);
  assert.equal(statements.length, 3);
  assert.equal(statements[2], 'DROP TABLE "__tg_probe_123456789abc"');
});

async function probeWithSdk(exportsObj) {
  const context = vm.createContext({});
  const names = Object.keys(exportsObj);
  const sdk = new vm.SyntheticModule(names, function () {
    for (const name of names) this.setExport(name, exportsObj[name]);
  }, { context });
  const module = new vm.SourceTextModule(source, { context });
  await module.link((name) => {
    assert.equal(name, 'sdk');
    return sdk;
  });
  await module.evaluate();
  return module.namespace.default;
}

function makeSdkError(name, type, description, parameters = {}) {
  const err = new Error(description);
  err.name = name;
  err.type = type;
  err.description = description;
  err.parameters = parameters;
  return err;
}

function createMemoryStore({
  errorName = 'KvError',
  maxKeyLen = 128,
  maxValueUtf8Bytes = 65_536,
  maxTtl = 2_592_000,
  maxGetMany = 100,
  maxStorageBytes = Infinity,
  entriesPageByteCap = Infinity,
  rateLimitAfter = Infinity,
  sharedRateLimitBucket = true,
} = {}) {
  const map = new Map();
  let usedBytes = 0;
  let rateCalls = 0;
  const modeCalls = { consistent: 0, list: 0, entries: 0 };

  const keyBytes = (k) => Buffer.byteLength(k, 'utf8');
  const valBytes = (v) => Buffer.byteLength(typeof v === 'bigint' ? v.toString() : JSON.stringify(v), 'utf8');

  const checkRate = (mode) => {
    rateCalls++;
    modeCalls[mode]++;
    const count = sharedRateLimitBucket ? rateCalls : modeCalls[mode];
    if (count > rateLimitAfter) {
      throw makeSdkError(errorName, 'RATE_LIMITED', 'Too many requests', { retry_after: 5 });
    }
  };

  return {
    map,
    async get(key, opts = {}) {
      if (opts.consistent) checkRate('consistent');
      return map.has(key) ? map.get(key) : null;
    },
    async getMany(keys) {
      if (keys.length > maxGetMany) {
        throw makeSdkError(errorName, 'LIMIT_EXCEEDED', 'Too many keys', { limit: 'keys_per_get' });
      }
      return keys.map(k => (map.has(k) ? map.get(k) : null));
    },
    async set(key, value, opts = {}) {
      if (key.length > maxKeyLen) {
        throw makeSdkError(errorName, 'LIMIT_EXCEEDED', 'Key too long', { limit: 'key_size' });
      }
      if (opts.ttl !== undefined && (opts.ttl < 1 || opts.ttl > maxTtl)) {
        throw makeSdkError(errorName, 'LIMIT_EXCEEDED', 'TTL out of range', { limit: 'ttl' });
      }
      const nextSize = keyBytes(key) + valBytes(value);
      if (valBytes(value) > maxValueUtf8Bytes) {
        throw makeSdkError(errorName, 'LIMIT_EXCEEDED', 'Value too large', { limit: 'value_size' });
      }
      const prevSize = map.has(key) ? (keyBytes(key) + valBytes(map.get(key))) : 0;
      const delta = nextSize - prevSize;
      if (delta > 0 && usedBytes + delta > maxStorageBytes) {
        throw makeSdkError(errorName, 'LIMIT_EXCEEDED', 'KV storage full', { limit: 'kv_storage' });
      }
      map.set(key, value);
      usedBytes += delta;
      return true;
    },
    async add(key, value, opts = {}) {
      if (map.has(key)) return false;
      return this.set(key, value, opts);
    },
    async replace(key, value, opts = {}) {
      if (!map.has(key)) return false;
      return this.set(key, value, opts);
    },
    async delete(key) {
      if (!map.has(key)) return false;
      const prevSize = keyBytes(key) + valBytes(map.get(key));
      map.delete(key);
      usedBytes -= prevSize;
      return true;
    },
    async incr(key, delta = 1, opts = {}) {
      if (!map.has(key)) {
        if (opts.create === false) return null;
        await this.set(key, delta, opts);
        return delta;
      }
      const next = map.get(key) + delta;
      await this.set(key, next);
      return next;
    },
    async decr(key, delta = 1) {
      return this.incr(key, -delta, { create: false });
    },
    async compareAndSwap(key, expected, value, opts = {}) {
      const current = map.has(key) ? map.get(key) : null;
      if (current !== expected) return { ok: false, value: current };
      await this.set(key, value, opts);
      return { ok: true, value };
    },
    async list({ prefix = '', limit = 100 } = {}) {
      checkRate('list');
      if (limit > 1000) throw makeSdkError(errorName, 'LIMIT_EXCEEDED', 'List limit exceeded', { limit: 'list_limit' });
      const all = [...map.keys()].filter(k => k.startsWith(prefix)).sort();
      const slice = all.slice(0, limit);
      return { keys: slice, cursor: all.length > slice.length ? 'next' : null };
    },
    async entries({ prefix = '', limit = 100 } = {}) {
      checkRate('entries');
      if (limit > 100) throw makeSdkError(errorName, 'LIMIT_EXCEEDED', 'Entries limit exceeded', { limit: 'entries_limit' });
      const all = [...map.keys()].filter(k => k.startsWith(prefix)).sort();
      const entries = [];
      let bytes = 0;
      let truncated = false;
      for (const k of all.slice(0, limit)) {
        const v = map.get(k);
        const entryBytes = keyBytes(k) + valBytes(v);
        if (entries.length > 0 && bytes + entryBytes > entriesPageByteCap) {
          truncated = true;
          break;
        }
        entries.push([k, v]);
        bytes += entryBytes;
      }
      return { entries, cursor: (truncated || all.length > entries.length) ? 'next' : null };
    },
  };
}

test('cache and kv reject invalid prefixes before any SDK call', async () => {
  let calls = 0;
  const untouched = {
    get() { calls++; },
    set() { calls++; },
    delete() { calls++; },
    getMany() { calls++; },
  };
  const run = await probeWithSdk({ db: {}, cache: untouched, kv: untouched });
  for (const input of [
    { kind: 'cache', action: 'key-size', prefix: 'user:', length: 32 },
    { kind: 'cache', action: 'fill', prefix: '__tg_probe_short:', startIndex: 0, count: 1, jsonBytes: 64 },
    { kind: 'kv', action: 'cleanup-prefix', prefix: '' },
    { kind: 'kv', action: 'delete-range', prefix: '__tg_probe_123456789abc:', keyPrefix: 'bad_', startIndex: 0, count: 1 },
  ]) await assert.rejects(() => run(input));
  assert.equal(calls, 0);
});

test('cache probe verifies ASCII/UTF-8 value boundaries, ops, canary, getMany payload, and eviction', async () => {
  const cache = createMemoryStore({ errorName: 'CacheError', maxValueUtf8Bytes: 1024 });
  const run = await probeWithSdk({ db: {}, cache });
  const prefix = '__tg_probe_abcdef012345:';

  const k128 = await run({ kind: 'cache', action: 'key-size', prefix, length: 128 });
  const k129 = await run({ kind: 'cache', action: 'key-size', prefix, length: 129 });
  assertJsonSerializable(k128, 'cache key-size 128');
  assertJsonSerializable(k129, 'cache key-size 129');
  assert.equal(k128.ok, true);
  assert.equal(k129.ok, false);
  assert.equal(k129.error.type, 'LIMIT_EXCEEDED');
  assert.equal(k129.error.parameters.limit, 'key_size');
  assert.equal(cache.map.size, 0);

  const asciiOk = await run({ kind: 'cache', action: 'value-size', prefix, jsonBytes: 1024, encoding: 'ascii' });
  const utf8Ok = await run({ kind: 'cache', action: 'value-size', prefix, jsonBytes: 1024, encoding: 'utf8' });
  const utf8Fail = await run({ kind: 'cache', action: 'value-size', prefix, jsonBytes: 1025, encoding: 'utf8' });
  assertJsonSerializable(asciiOk, 'cache value-size ascii');
  assertJsonSerializable(utf8Ok, 'cache value-size utf8');
  assertJsonSerializable(utf8Fail, 'cache value-size utf8 fail');
  assert.equal(asciiOk.ok, true);
  assert.equal(utf8Ok.ok, true);
  assert.equal(utf8Ok.utf8JsonBytes, 1024);
  assert.ok(utf8Ok.utf16JsonLength < 500);
  assert.equal(utf8Fail.ok, false);
  assert.equal(utf8Fail.error.parameters.limit, 'value_size');
  assert.equal(cache.map.size, 0);

  const ttlOk = await run({ kind: 'cache', action: 'ttl', prefix, ttl: 2_592_000 });
  const ttlFail = await run({ kind: 'cache', action: 'ttl', prefix, ttl: 2_592_001 });
  assertJsonSerializable(ttlOk, 'cache ttl ok');
  assertJsonSerializable(ttlFail, 'cache ttl fail');
  assert.equal(ttlOk.ok, true);
  assert.equal(ttlFail.ok, false);

  const gmCountOk = await run({ kind: 'cache', action: 'get-many', prefix, count: 100 });
  const gmCountFail = await run({ kind: 'cache', action: 'get-many', prefix, count: 101 });
  assertJsonSerializable(gmCountOk, 'cache get-many 100');
  assertJsonSerializable(gmCountFail, 'cache get-many 101');
  assert.equal(gmCountOk.ok, true);
  assert.equal(gmCountFail.ok, false);

  const ops = await run({ kind: 'cache', action: 'ops', prefix });
  assertJsonSerializable(ops, 'cache ops');
  assert.equal(ops.ok, true);
  assert.equal(ops.results.bigInt, true);
  assert.equal(cache.map.size, 0);

  assertJsonSerializable(await run({ kind: 'cache', action: 'canary-write', prefix, nonce: 'xyz', ttl: 300 }), 'cache canary-write');
  const read = await run({ kind: 'cache', action: 'canary-read', prefix, nonce: 'xyz' });
  assertJsonSerializable(read, 'cache canary-read');
  assert.equal(read.hit, true);
  assert.equal(read.matches, true);
  assertJsonSerializable(await run({ kind: 'cache', action: 'canary-delete', prefix }), 'cache canary-delete');

  const filled = await run({ kind: 'cache', action: 'fill', prefix, startIndex: 0, count: 4, jsonBytes: 256, ttl: 300 });
  assertJsonSerializable(filled, 'cache fill');
  assert.equal(filled.written, 4);
  assert.equal(filled.valueJsonBytesWritten, 1024);

  const gm = await run({ kind: 'cache', action: 'get-many-payload', prefix, startIndex: 0, count: 4 });
  assertJsonSerializable(gm, 'cache get-many-payload');
  assert.equal(gm.ok, true);
  assert.equal(gm.hits, 4);
  assert.equal(gm.totalValueJsonBytes, 1024);

  // Simulate eviction of key 0
  cache.map.delete(`${prefix}b_0`);
  const ev = await run({ kind: 'cache', action: 'probe-eviction', prefix, indices: [0, 1, 2, 3] });
  assertJsonSerializable(ev, 'cache probe-eviction');
  assert.equal(ev.evicted, 1);
  assert.equal(ev.firstEvictedIndex, 0);

  const cleaned = await run({ kind: 'cache', action: 'cleanup', prefix, startIndex: 0, count: 4 });
  assertJsonSerializable(cleaned, 'cache cleanup');
  assert.equal(cleaned.deleted, 3);
  assert.equal(cache.map.size, 0);
});

test('kv probe measures entries page cap, kv_storage accounting, overwrite-full, cleanup, and cross-bucket ratelimits', async () => {
  const prefix = '__tg_probe_0123456789ab:';

  // Verify ops, list-limit, and entries-limit on an unthrottled store first
  const boundaryKv = createMemoryStore({ errorName: 'KvError' });
  const runBoundary = await probeWithSdk({ db: {}, kv: boundaryKv });
  const kvOps = await runBoundary({ kind: 'kv', action: 'ops', prefix });
  assertJsonSerializable(kvOps, 'kv ops');
  assert.equal(kvOps.ok, true);
  assert.equal(kvOps.results.bigInt, true);
  assert.equal(boundaryKv.map.size, 0);

  const listOk = await runBoundary({ kind: 'kv', action: 'list-limit', prefix, limit: 1000 });
  const listFail = await runBoundary({ kind: 'kv', action: 'list-limit', prefix, limit: 1001 });
  assertJsonSerializable(listOk, 'kv list-limit 1000');
  assertJsonSerializable(listFail, 'kv list-limit 1001');
  assert.equal(listOk.ok, true);
  assert.equal(listFail.ok, false);

  const entOk = await runBoundary({ kind: 'kv', action: 'entries-limit', prefix, limit: 100 });
  const entFail = await runBoundary({ kind: 'kv', action: 'entries-limit', prefix, limit: 101 });
  assertJsonSerializable(entOk, 'kv entries-limit 100');
  assertJsonSerializable(entFail, 'kv entries-limit 101');
  assert.equal(entOk.ok, true);
  assert.equal(entFail.ok, false);

  // Exact storage capacity fits 1 sentinel (~47 B) + 4 keys of 1024 B (~1052 B each) = ~4255 B
  const kv = createMemoryStore({
    errorName: 'KvError',
    maxValueUtf8Bytes: 2048,
    maxStorageBytes: 4300,
    entriesPageByteCap: 2200,
    rateLimitAfter: 3,
    sharedRateLimitBucket: true,
  });
  const run = await probeWithSdk({ db: {}, kv });

  const sentinel = await run({ kind: 'kv', action: 'sentinel-write', prefix, ttl: 3600 });
  assertJsonSerializable(sentinel, 'kv sentinel-write');
  assert.equal(sentinel.ok, true);

  const fill = await run({ kind: 'kv', action: 'fill', prefix, startIndex: 0, count: 6, jsonBytes: 1024, ttl: 3600 });
  assertJsonSerializable(fill, 'kv fill');
  assert.equal(fill.written, 4);
  assert.equal(fill.storageFull, true);
  assert.equal(fill.error.parameters.limit, 'kv_storage');
  assert.equal(fill.valueJsonBytesWritten, 4096);
  assert.ok(fill.keyBytesWritten > 0);

  const ep = await run({ kind: 'kv', action: 'entries-page-probe', prefix, limit: 100 });
  assertJsonSerializable(ep, 'kv entries-page-probe');
  assert.equal(ep.ok, true);
  assert.equal(ep.hasCursor, true);
  assert.ok(ep.returnedEntries < 5);
  assert.ok(ep.returnedTotalBytes <= 2200);

  const ow = await run({ kind: 'kv', action: 'overwrite-full', prefix, valueBytes: 1024, ttl: 3600 });
  assertJsonSerializable(ow, 'kv overwrite-full');
  assert.equal(ow.sameSize.ok, true);
  assert.equal(ow.largerSize.ok, false);
  assert.equal(ow.largerSize.error.parameters.limit, 'kv_storage');
  assert.equal(ow.smallerSize.ok, true);

  const delRange = await run({ kind: 'kv', action: 'delete-range', prefix, keyPrefix: 's_', startIndex: 0, count: 4, extraSuffixes: ['s_small'] });
  assertJsonSerializable(delRange, 'kv delete-range');
  const cleanPrefix = await run({ kind: 'kv', action: 'cleanup-prefix', prefix, limit: 100 });
  assertJsonSerializable(cleanPrefix, 'kv cleanup-prefix');
  const empty = await run({ kind: 'kv', action: 'verify-empty', prefix });
  assertJsonSerializable(empty, 'kv verify-empty');
  assert.equal(empty.empty, true);
  assert.equal(kv.map.size, 0);

  // Rate limit + cross-bucket check with a fresh store
  const rlKv = createMemoryStore({ errorName: 'KvError', rateLimitAfter: 2, sharedRateLimitBucket: true });
  const runRl = await probeWithSdk({ db: {}, kv: rlKv });
  assertJsonSerializable(await runRl({ kind: 'kv', action: 'rl-setup', prefix, ttl: 120 }), 'kv rl-setup');
  const rl = await runRl({ kind: 'kv', action: 'ratelimit', prefix, mode: 'consistent', attempts: 10, budgetMs: 1_800 });
  assertJsonSerializable(rl, 'kv ratelimit');
  assert.equal(rl.succeeded, 2);
  assert.equal(rl.rateLimited, true);
  assert.equal(rl.retryAfter, 5);
  assert.equal(rl.crossBucket.list.rateLimited, true);
  assert.equal(rl.crossBucket.entries.rateLimited, true);
  await assert.rejects(() => runRl({ kind: 'kv', action: 'ratelimit', prefix, mode: 'consistent', attempts: 10, budgetMs: 15_000 }));
  assertJsonSerializable(await runRl({ kind: 'kv', action: 'rl-teardown', prefix }), 'kv rl-teardown');
  assert.equal(rlKv.map.size, 0);

  // Internal wall-clock budget stops ratelimit loop cleanly without hanging
  let fakeNow = 1000;
  const slowKv = {
    async get() { fakeNow += 60; return { rl: 1 }; },
    async list() { return { keys: [], cursor: null }; },
    async entries() { return { entries: [], cursor: null }; },
  };
  const ctxWithClock = vm.createContext({ __now: () => fakeNow });
  vm.runInContext('Date.now = __now;', ctxWithClock);
  const sdkMod = new vm.SyntheticModule(['db', 'kv'], function () {
    this.setExport('db', {});
    this.setExport('kv', slowKv);
  }, { context: ctxWithClock });
  const mod = new vm.SourceTextModule(source, { context: ctxWithClock });
  await mod.link(() => sdkMod);
  await mod.evaluate();
  const budgetRes = await mod.namespace.default({
    kind: 'kv',
    action: 'ratelimit',
    prefix,
    mode: 'consistent',
    attempts: 50,
    budgetMs: 100,
  });
  assertJsonSerializable(budgetRes, 'kv ratelimit time-budget');
  assert.equal(budgetRes.stoppedByTimeBudget, true);
  assert.equal(budgetRes.rateLimited, false);
  assert.equal(budgetRes.succeeded, 2);
});

test('tasks probe rejects unsafe task names, echoes ctx.task, and captures validation and payload errors', async () => {
  let enqueueCalls = 0;
  class MockTaskError extends Error {
    constructor(type, description) {
      super(description);
      this.name = 'TaskError';
      this.type = type;
      this.description = description;
      this.parameters = {};
    }
  }
  const tasks = {
    async enqueue(name, input, opts) {
      enqueueCalls++;
      if (input === null || typeof input !== 'object' || Array.isArray(input)) {
        throw new TypeError('input must be a JSON object');
      }
      if (opts?.delay !== undefined && opts?.at !== undefined) {
        throw new TypeError('delay and at are mutually exclusive');
      }
      if (opts?.delay !== undefined && opts.delay < 0) {
        throw new TypeError('delay must be non-negative');
      }
      if (opts?.at !== undefined && opts.at > 1e11) {
        throw new MockTaskError('AT_MILLISECONDS', 'at must be unix seconds');
      }
      if (opts?.delay !== undefined && opts.delay > 86_400) {
        throw new MockTaskError('LIMIT_EXCEEDED', 'delay exceeds 24h');
      }
      if (JSON.stringify(input).length > 65_536) {
        throw new MockTaskError('LIMIT_EXCEEDED', 'payload too large');
      }
      throw new MockTaskError('TASK_NOT_FOUND', `task ${name} not deployed`);
    },
  };
  const run = await probeWithSdk({ db: {}, tasks, TaskError: MockTaskError });

  await assert.rejects(() => run({ kind: 'tasks', action: 'validation', fakeTaskName: 'sendReminder' }));
  assert.equal(enqueueCalls, 0);

  const ctxRes = await run({ kind: 'tasks', action: 'context' }, { task: { name: 'capacityProbe', enqueued_at: 100 } });
  const ctxParsed = assertJsonSerializable(ctxRes, 'tasks context');
  assert.deepEqual(ctxParsed.ctxTask, { name: 'capacityProbe', enqueued_at: 100 });
  assert.equal(ctxParsed.enqueueAvailable, true);
  assert.equal(ctxParsed.hasTaskError, true);

  const valRes = await run({ kind: 'tasks', action: 'validation', fakeTaskName: '__tg_probe_nonexistent_abcdef012345' });
  assertJsonSerializable(valRes, 'tasks validation');
  assert.equal(valRes.checks.nullInput.error.name, 'TypeError');
  assert.equal(valRes.checks.atMilliseconds.error.type, 'AT_MILLISECONDS');
  assert.equal(valRes.checks.delayOver24h.error.type, 'LIMIT_EXCEEDED');
  assert.equal(valRes.checks.validNonexistent.error.type, 'TASK_NOT_FOUND');

  const smallPay = await run({ kind: 'tasks', action: 'payload-size', fakeTaskName: '__tg_probe_nonexistent_abcdef012345', jsonBytes: 64 });
  const bigPay = await run({ kind: 'tasks', action: 'payload-size', fakeTaskName: '__tg_probe_nonexistent_abcdef012345', jsonBytes: 70_000 });
  assertJsonSerializable(smallPay, 'tasks payload-size small');
  assertJsonSerializable(bigPay, 'tasks payload-size big');
  assert.equal(smallPay.error.type, 'TASK_NOT_FOUND');
  assert.equal(bigPay.error.type, 'LIMIT_EXCEEDED');
});

test('runtime sanitizes BigInt, circular refs, shared DAG refs, undefined cursors, and unexpected SDK error properties', async () => {
  const prefix = '__tg_probe_deadbeef1234:';
  const sharedLeaf = { tag: 'shared', limitBytes: 9007199254740993n };
  const circularParams = {
    a: sharedLeaf,
    b: sharedLeaf,
    retry_after: 12n,
  };
  circularParams.self = circularParams;

  const weirdKv = {
    async set() {
      const err = makeSdkError('KvError', 'LIMIT_EXCEEDED', 'Custom BigInt error', circularParams);
      err.code = 429n;
      err.extraInfo = { nested: sharedLeaf, ignored: undefined };
      throw err;
    },
    async delete() {
      return undefined;
    },
    async list() {
      return { keys: [`${prefix}s_0`], cursor: undefined };
    },
    async entries() {
      return { entries: [[`${prefix}s_0`, 10n ** 18n]], cursor: undefined };
    },
    async getMany() {
      return [10n ** 18n];
    },
  };
  const run = await probeWithSdk({
    db: {},
    kv: weirdKv,
    cache: { async delete() { return undefined; } },
    tasks: { async enqueue() {} },
  });

  const errRes = await run({ kind: 'kv', action: 'key-size', prefix, length: 64 });
  const errParsed = assertJsonSerializable(errRes, 'BigInt & circular SDK error');
  assert.equal(errParsed.ok, false);
  assert.equal(errParsed.error.code, '429');
  assert.equal(errParsed.error.parameters.retry_after, '12');
  assert.equal(errParsed.error.parameters.self, '[Circular]');
  // Shared non-circular DAG nodes must NOT be marked [Circular]
  assert.deepEqual(errParsed.error.parameters.a, { tag: 'shared', limitBytes: '9007199254740993' });
  assert.deepEqual(errParsed.error.parameters.b, { tag: 'shared', limitBytes: '9007199254740993' });
  assert.deepEqual(errParsed.error.raw.extraInfo.nested, { tag: 'shared', limitBytes: '9007199254740993' });

  const listRes = await run({ kind: 'kv', action: 'list-limit', prefix, limit: 10 });
  assertJsonSerializable(listRes, 'kv list undefined cursor');
  assert.equal(listRes.hasCursor, false);

  const epRes = await run({ kind: 'kv', action: 'entries-page-probe', prefix, limit: 10 });
  assertJsonSerializable(epRes, 'kv entries BigInt value + undefined cursor');
  assert.equal(epRes.hasCursor, false);
  assert.equal(epRes.returnedValueJsonBytes, 19);

  const gmRes = await run({ kind: 'kv', action: 'get-many-payload', prefix, startIndex: 0, count: 1 });
  assertJsonSerializable(gmRes, 'kv get-many-payload BigInt value');
  assert.equal(gmRes.totalValueJsonBytes, 19);

  const cleanRes = await run({ kind: 'kv', action: 'cleanup-prefix', prefix, limit: 10 });
  const cleanParsed = assertJsonSerializable(cleanRes, 'kv cleanup-prefix undefined cursor');
  assert.equal(cleanParsed.cursor, null);

  const rlTeardown = await run({ kind: 'kv', action: 'rl-teardown', prefix });
  const rlTeardownParsed = assertJsonSerializable(rlTeardown, 'kv rl-teardown undefined delete');
  assert.equal(rlTeardownParsed.deleted, false);

  const canaryDel = await run({ kind: 'cache', action: 'canary-delete', prefix });
  const canaryDelParsed = assertJsonSerializable(canaryDel, 'cache canary-delete undefined delete');
  assert.equal(canaryDelParsed.deleted, false);

  const ctxBig = await run(
    { kind: 'tasks', action: 'context' },
    { task: { name: 'capacityProbe', enqueued_at: 1700000000n, meta: sharedLeaf, alias: sharedLeaf } },
  );
  const ctxBigParsed = assertJsonSerializable(ctxBig, 'tasks context BigInt & DAG');
  assert.equal(ctxBigParsed.ctxTask.enqueued_at, '1700000000');
  assert.deepEqual(ctxBigParsed.ctxTask.meta, { tag: 'shared', limitBytes: '9007199254740993' });
  assert.deepEqual(ctxBigParsed.ctxTask.alias, { tag: 'shared', limitBytes: '9007199254740993' });
});

test('runtime clockFrozenAcrossAwait guard stops ratelimit, op-limit, and safe wall-clock cleanly when Date.now() stays frozen', async () => {
  const prefix = '__tg_probe_112233445566:';
  const frozenNow = () => 1700000000000;
  let kvCalls = 0;
  let cacheCalls = 0;
  const mockKv = {
    async get() { kvCalls++; return { ok: 1 }; },
    async set() { kvCalls++; return true; },
    async delete() { return true; },
    async list() { kvCalls++; return { keys: [], cursor: null }; },
    async entries() { kvCalls++; return { entries: [], cursor: null }; },
  };
  const mockCache = {
    async get() { cacheCalls++; return null; },
    async set() { cacheCalls++; return true; },
    async delete() { return true; },
  };
  const ctx = vm.createContext({ __now: frozenNow });
  vm.runInContext('Date.now = __now;', ctx);
  const sdkMod = new vm.SyntheticModule(['db', 'kv', 'cache'], function () {
    this.setExport('db', {});
    this.setExport('kv', mockKv);
    this.setExport('cache', mockCache);
  }, { context: ctx });
  const mod = new vm.SourceTextModule(source, { context: ctx });
  await mod.link(() => sdkMod);
  await mod.evaluate();
  const run = mod.namespace.default;

  const rl = await run({ kind: 'kv', action: 'ratelimit', prefix, mode: 'consistent', attempts: 500, budgetMs: 1_800, frozenCapCalls: 80 });
  assertJsonSerializable(rl, 'frozen ratelimit');
  assert.equal(rl.clockFrozenAcrossAwait, true);
  assert.equal(rl.stoppedByFrozenClock, true);
  assert.equal(rl.succeeded, 80);

  const op = await run({ kind: 'kv', action: 'op-limit', prefix, op: 'get', maxOps: 500, concurrency: 10, budgetMs: 1_800, frozenCapCalls: 70 });
  assertJsonSerializable(op, 'frozen op-limit');
  assert.equal(op.clockFrozenAcrossAwait, true);
  assert.equal(op.stoppedByFrozenClock, true);
  assert.equal(op.succeeded, 70);

  const wcSafe = await run({ kind: 'wall-clock', mode: 'sdk-io', op: 'cache-get', prefix, targetMs: 1_500, maxCalls: 1000, allowFrozenToWallLimit: false, frozenCapCalls: 60 });
  assertJsonSerializable(wcSafe, 'frozen wall-clock safe');
  assert.equal(wcSafe.clockFrozenAcrossAwait, true);
  assert.equal(wcSafe.stoppedReason, 'clock-frozen-cap');
  assert.equal(wcSafe.calls, 60);

  const wcCeiling = await run({ kind: 'wall-clock', mode: 'sdk-io', op: 'cache-get', prefix, targetMs: 5_000, maxCalls: 120, allowFrozenToWallLimit: true, frozenCapCalls: 60 });
  assertJsonSerializable(wcCeiling, 'frozen wall-clock ceiling');
  assert.equal(wcCeiling.stoppedReason, 'max-calls');
  assert.equal(wcCeiling.calls, 120);
  assert.ok(kvCalls > 0 && cacheCalls > 0);
});

test('runtime get-many-var, entries subPrefix, wasm-memory, and op-limit verify boundaries and clean up scratch keys', async () => {
  const prefix = '__tg_probe_aabbccddeeff:';
  const kv = createMemoryStore({ errorName: 'KvError' });
  const cache = createMemoryStore({ errorName: 'CacheError' });
  const run = await probeWithSdk({ db: {}, kv, cache });

  await run({ kind: 'kv', action: 'fill', prefix, keyPrefix: 's_', startIndex: 0, count: 4, jsonBytes: 128, ttl: 600 });
  await run({ kind: 'kv', action: 'fill', prefix, keyPrefix: 'e_', startIndex: 0, count: 3, jsonBytes: 64, ttl: 600 });

  const epSub = await run({ kind: 'kv', action: 'entries-page-probe', prefix, subPrefix: 'e_', limit: 100 });
  assertJsonSerializable(epSub, 'entries subPrefix e_');
  assert.equal(epSub.ok, true);
  assert.equal(epSub.returnedEntries, 3);
  assert.equal(epSub.subPrefix, 'e_');

  const gmv = await run({
    kind: 'kv',
    action: 'get-many-var',
    prefix,
    baseKeyPrefix: 's_',
    baseCount: 4,
    varSuffix: 'p_var',
    varJsonBytes: 256,
    ttl: 600,
  });
  assertJsonSerializable(gmv, 'get-many-var');
  assert.equal(gmv.ok, true);
  assert.equal(gmv.requestedKeys, 5);
  assert.equal(gmv.hits, 5);
  assert.equal(gmv.totalValueJsonBytes, 4 * 128 + 256);

  const opCache = await run({ kind: 'cache', action: 'op-limit', prefix, op: 'set', maxOps: 30, concurrency: 5, budgetMs: 1_800 });
  assertJsonSerializable(opCache, 'cache op-limit');
  assert.equal(opCache.ok, true);
  assert.equal(opCache.succeeded, 30);
  assert.equal(cache.map.size, 0, 'op-limit must delete its scratch key in finally');

  const wasmInit = await run({ kind: 'wasm-memory', pages: 4, mode: 'initial', touch: 'fill' });
  assertJsonSerializable(wasmInit, 'wasm-memory initial fill');
  assert.equal(wasmInit.ok, true);
  assert.equal(wasmInit.actualByteLength, 4 * 65_536);
  assert.equal(wasmInit.verifiedPages, 64);

  const wasmGrow = await run({ kind: 'wasm-memory', pages: 4, mode: 'grow', touch: 'edges' });
  assertJsonSerializable(wasmGrow, 'wasm-memory grow edges');
  assert.equal(wasmGrow.ok, true);
  assert.equal(wasmGrow.actualByteLength, 4 * 65_536);
});

test('runtime sql-accounting handles DDL fallback on oversized row errors and sql-limits verifies variables, all-rows, all-bytes, and cell sizes', async () => {
  const statements = [];
  const mockDb = {
    async all(sql, params) {
      statements.push({ method: 'all', sql, params });
      if (sql.includes('sqlite_schema')) {
        return [
          { name: 'small_tbl', type: 'table', sql: 'CREATE TABLE small_tbl (id INTEGER PRIMARY KEY, body TEXT)' },
          { name: 'huge_row_tbl', type: 'table', sql: 'CREATE TABLE "huge_row_tbl" ("id" INTEGER, "blob_col" BLOB, PRIMARY KEY ("id"))' },
          { name: 'idx_small', type: 'index', sql: 'CREATE INDEX idx_small ON small_tbl(id)' },
          { name: '__tg_probe_123456789abc', type: 'table', sql: 'CREATE TABLE "__tg_probe_123456789abc" (id INTEGER, payload BLOB)' },
        ];
      }
      if (sql.includes('SELECT n FROM r')) {
        return Array.from({ length: params[':rows'] }, (_, i) => ({ n: i + 1 }));
      }
      if (sql.includes('randomblob(:sz)')) {
        const isText = sql.includes('hex(');
        return Array.from({ length: params[':rows'] }, (_, i) => ({
          n: i + 1,
          payload: isText ? 'a'.repeat(params[':sz'] * 2) : new Uint8Array(params[':sz']),
        }));
      }
      return [];
    },
    async get(sql, params) {
      statements.push({ method: 'get', sql, params });
      if (sql === 'SELECT count(*) AS rows FROM "small_tbl"') return { rows: 2 };
      if (sql === 'SELECT * FROM "small_tbl" LIMIT 1') return { id: 1, body: 'hi' };
      if (sql.includes('FROM "small_tbl"') && sql.includes('dataBytes')) return { dataBytes: 120 };
      if (sql === 'SELECT count(*) AS rows FROM "huge_row_tbl"') return { rows: 1 };
      if (sql === 'SELECT * FROM "huge_row_tbl" LIMIT 1') throw new Error('Row too big for IPC');
      if (sql.includes('FROM "huge_row_tbl"') && sql.includes('dataBytes')) return { dataBytes: 3_000_000 };
      if (sql.startsWith('SELECT 1 AS ok WHERE 0 IN')) {
        if (Object.keys(params).length > 999) throw new Error('too many SQL variables');
        return null;
      }
      if (sql.includes('SELECT length(randomblob(:sz))')) return { len: params[':sz'] };
      if (sql.includes('SELECT length(hex(randomblob(:sz)))')) return { len: params[':sz'] * 2 };
      if (sql.includes('SELECT length(payload) AS len')) return { len: 4096, colType: 'blob' };
      return null;
    },
    async run(sql, params) {
      statements.push({ method: 'run', sql, params });
      return { rowsAffected: 1 };
    },
  };
  const run = await probeWithSdk({ db: mockDb });

  const acct = assertJsonSerializable(await run({ kind: 'sql-accounting', budgetMs: 1_800 }), 'sql-accounting');
  assert.equal(acct.tableCount, 2);
  assert.equal(acct.indexCount, 1);
  assert.deepEqual(acct.probeTables, ['__tg_probe_123456789abc']);
  assert.equal(acct.totalRows, 3);
  assert.equal(acct.totalApproxDataBytes, 3_000_120);
  assert.equal(acct.tables.find(t => t.name === 'huge_row_tbl').columnSource, 'ddl-fallback');

  const vOk = await run({ kind: 'sql-limits', action: 'variables', count: 500 });
  const vFail = await run({ kind: 'sql-limits', action: 'variables', count: 1000 });
  assertJsonSerializable(vOk, 'sql variables ok');
  assertJsonSerializable(vFail, 'sql variables fail');
  assert.equal(vOk.ok, true);
  assert.equal(vFail.ok, false);
  assert.match(vFail.error.message, /too many SQL variables/);

  const ar = await run({ kind: 'sql-limits', action: 'all-rows', rows: 25 });
  assertJsonSerializable(ar, 'sql all-rows');
  assert.equal(ar.rowsReturned, 25);

  const ab = await run({ kind: 'sql-limits', action: 'all-bytes', mode: 'blob', rows: 4, cellBytes: 1024 });
  assertJsonSerializable(ab, 'sql all-bytes blob');
  assert.equal(ab.totalPayloadBytes, 4096);

  const ce = await run({ kind: 'sql-limits', action: 'cell-size-expr', type: 'text', bytes: 2048 });
  assertJsonSerializable(ce, 'sql cell-size-expr');
  assert.equal(ce.ok, true);
  assert.equal(ce.measuredBytes, 2048);

  const ct = await run({ kind: 'sql-limits', action: 'cell-size-table', table: '__tg_probe_123456789abc', type: 'blob', bytes: 4096 });
  assertJsonSerializable(ct, 'sql cell-size-table');
  assert.equal(ct.ok, true);
  const lastRun = statements.filter(s => s.method === 'run').pop();
  assert.equal(lastRun.sql, 'DELETE FROM "__tg_probe_123456789abc"');
});

test('runtime sandbox actions (noop, echo-size, return-size, console-probe, fetch-probe) enforce validation and separate platform vs HTTP errors', async () => {
  const logged = [];
  const mockFetch = async (url, opts = {}) => {
    if (url.startsWith('http://127.0.0.1') || url.startsWith('http://169.254.169.254')) {
      throw new Error('Private IP blocked');
    }
    if (url.includes('/too-many')) {
      throw new Error('Too many redirects');
    }
    if (url.includes('/post-413')) {
      return { status: 413, ok: false, url, async text() { return 'Payload Too Large'; } };
    }
    return { status: 200, ok: true, url, async text() { return `ok:${opts.method ?? 'GET'}`; } };
  };
  const ctx = vm.createContext({
    console: { log: (...args) => logged.push(args.join(' ')) },
  });
  const sdkMod = new vm.SyntheticModule(['db', 'fetch'], function () {
    this.setExport('db', {});
    this.setExport('fetch', mockFetch);
  }, { context: ctx });
  const mod = new vm.SourceTextModule(source, { context: ctx });
  await mod.link(() => sdkMod);
  await mod.evaluate();
  const run = mod.namespace.default;

  assertJsonSerializable(await run({ kind: 'noop' }), 'noop');
  const echo = await run({ kind: 'echo-size', payload: 'hello' });
  assertJsonSerializable(echo, 'echo-size');
  assert.equal(echo.payloadUtf8Bytes, 5);

  const ret = await run({ kind: 'return-size', bytes: 64 });
  assertJsonSerializable(ret, 'return-size');
  assert.equal(Buffer.byteLength(JSON.stringify(ret), 'utf8'), 64);

  const cl = await run({ kind: 'console-probe', mode: 'entry-count', count: 3 });
  assertJsonSerializable(cl, 'console-probe');
  assert.equal(logged.length, 3);

  const fOk = await run({ kind: 'fetch-probe', action: 'single', url: 'https://example.com/get', method: 'GET' });
  assertJsonSerializable(fOk, 'fetch single ok');
  assert.equal(fOk.ok, true);
  assert.equal(fOk.platformRejection, false);

  const f413 = await run({ kind: 'fetch-probe', action: 'single', url: 'https://example.com/post-413', method: 'POST', bodyBytes: 128 });
  assertJsonSerializable(f413, 'fetch single 413');
  assert.equal(f413.ok, false);
  assert.equal(f413.httpStatus, 413);
  assert.equal(f413.platformRejection, false);

  const fRej = await run({ kind: 'fetch-probe', action: 'single', url: 'https://example.com/too-many', method: 'GET' });
  assertJsonSerializable(fRej, 'fetch single platform error');
  assert.equal(fRej.ok, false);
  assert.equal(fRej.platformRejection, true);

  const ssrf = await run({ kind: 'fetch-probe', action: 'ssrf-check' });
  assertJsonSerializable(ssrf, 'fetch ssrf-check');
  assert.equal(ssrf.results.every(r => r.blocked), true);

  const burst = await run({ kind: 'fetch-probe', action: 'burst', url: 'https://example.com/get', count: 6, concurrency: 3, budgetMs: 1_800 });
  assertJsonSerializable(burst, 'fetch burst');
  assert.equal(burst.ok, true);
  assert.equal(burst.succeeded, 6);

  // Reject non-https URL on single/burst
  await assert.rejects(() => run({ kind: 'fetch-probe', action: 'single', url: 'http://example.com/get' }));
});
