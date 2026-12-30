import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { discoverBuffers } from '../experiments/buffer-limit.mjs';

const source = await readFile(new URL('../experiments/runtime.js', import.meta.url), 'utf8');
const workerSource = await readFile(new URL('../experiments/probe-worker.js', import.meta.url), 'utf8');

function isV8ArrayIndexKey(key) {
  if (typeof key !== 'string' || key.length === 0 || key.length > 10) return false;
  if (key === '0') return true;
  if (key[0] < '1' || key[0] > '9') return false;
  for (let i = 1; i < key.length; i++) {
    if (key[i] < '0' || key[i] > '9') return false;
  }
  return Number(key) <= 4_294_967_294;
}

function assertNoNumericObjectKeys(value, label = 'probe result', path = '$') {
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertNoNumericObjectKeys(value[i], label, `${path}[${i}]`);
    }
    return;
  }
  for (const key of Object.keys(value)) {
    assert.equal(
      isV8ArrayIndexKey(key),
      false,
      `${label} contains numeric V8 array-index object key "${key}" at ${path}.${key}`,
    );
    assertNoNumericObjectKeys(value[key], label, `${path}.${key}`);
  }
}

function assertJsonSerializable(value, label = 'probe result') {
  let json;
  assert.doesNotThrow(() => {
    json = JSON.stringify(value);
  }, `${label} must be strictly JSON-serializable`);
  assert.equal(typeof json, 'string', `${label} must serialize to a JSON string`);
  const parsed = JSON.parse(json);
  assertNoNumericObjectKeys(parsed, label);
  return parsed;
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

  const burst = assertJsonSerializable(await run({ kind: 'fetch-probe', action: 'burst', url: 'https://example.com/get', count: 6, concurrency: 3, budgetMs: 1_800 }), 'fetch burst');
  assert.equal(burst.ok, true);
  assert.equal(burst.succeeded, 6);
  assert.deepEqual(burst.httpStatusCounts, { http_200: 6 });

  // Reject non-https URL on single/burst
  await assert.rejects(() => run({ kind: 'fetch-probe', action: 'single', url: 'http://example.com/get' }));
});

test('assertNoNumericObjectKeys rejects plain-object numeric keys and runtime toJsonSafe preserves arrays while rewriting numeric object keys', async () => {
  assert.throws(
    () => assertJsonSerializable({ nested: { '200': 5 } }, 'bad numeric key'),
    /numeric V8 array-index object key "200"/,
  );
  assert.doesNotThrow(() => assertJsonSerializable({ items: [1, { ok: [2, 3], '4294967295': 'uint32-max', '01': 'leading-zero', http_200: 1 }] }, 'valid arrays and non-index keys'));

  const prefix = '__tg_probe_123456abcdef:';
  const weirdKv = {
    async set() {
      const err = makeSdkError('KvError', 'LIMIT_EXCEEDED', 'Numeric key error', {
        0: 'zero',
        200: 'two-hundred',
        4294967294: 'max-index',
        4294967295: 'not-array-index',
        list: ['a', { 1: 'inside-array' }],
      });
      err['7'] = { 42: 'raw-numeric' };
      throw err;
    },
  };
  const run = await probeWithSdk({
    db: {},
    kv: weirdKv,
    tasks: { async enqueue() {} },
  });

  const errRes = await run({ kind: 'kv', action: 'key-size', prefix, length: 64 });
  const parsedErr = assertJsonSerializable(errRes, 'numeric-key SDK error');
  assert.equal(parsedErr.error.parameters.k_0, 'zero');
  assert.equal(parsedErr.error.parameters.k_200, 'two-hundred');
  assert.equal(parsedErr.error.parameters.k_4294967294, 'max-index');
  assert.equal(parsedErr.error.parameters['4294967295'], 'not-array-index');
  assert.ok(Array.isArray(parsedErr.error.parameters.list), 'arrays inside toJsonSafe must remain arrays');
  assert.deepEqual(parsedErr.error.parameters.list, ['a', { k_1: 'inside-array' }]);
  assert.deepEqual(parsedErr.error.raw.k_7, { k_42: 'raw-numeric' });

  const ctxRes = await run(
    { kind: 'tasks', action: 'context' },
    { task: { name: 'capacityProbe', items: [10, 20], map: { 0: 'first', 200: 'ok' } } },
  );
  const parsedCtx = assertJsonSerializable(ctxRes, 'tasks context numeric keys');
  assert.deepEqual(parsedCtx.ctxTask.items, [10, 20]);
  assert.deepEqual(parsedCtx.ctxTask.map, { k_0: 'first', k_200: 'ok' });
});

test('runtime wasm-memory touch:pages commits OS pages with configurable strideBytes and validates stride alignment', async () => {
  const run = await probe();

  const defaultStride = await run({ kind: 'wasm-memory', pages: 4, mode: 'initial', touch: 'pages' });
  assertJsonSerializable(defaultStride, 'wasm-memory pages 4KiB');
  assert.equal(defaultStride.ok, true);
  assert.equal(defaultStride.strideBytes, 4096);
  assert.equal(defaultStride.actualByteLength, 4 * 65_536);
  assert.equal(defaultStride.verifiedPages, 64);
  assert.equal(defaultStride.committedBytes, 64 * 4096);

  const coarseStride = await run({ kind: 'wasm-memory', pages: 4, mode: 'initial', touch: 'pages', strideBytes: 16_384 });
  assertJsonSerializable(coarseStride, 'wasm-memory pages 16KiB');
  assert.equal(coarseStride.ok, true);
  assert.equal(coarseStride.strideBytes, 16_384);
  assert.equal(coarseStride.verifiedPages, 16);
  assert.equal(coarseStride.committedBytes, 16 * 4096);

  await assert.rejects(() => run({ kind: 'wasm-memory', pages: 1, touch: 'pages', strideBytes: 4097 }), /multiple of 4096/);
  await assert.rejects(() => run({ kind: 'wasm-memory', pages: 1, touch: 'pages', strideBytes: 2048 }));
  await assert.rejects(() => run({ kind: 'wasm-memory', pages: 1, touch: 'invalid' }));
});

test('runtime tasks-deployed covers kv-get, enqueue-one, enqueue-payload-size, enqueue-burst, and safety guards', async () => {
  const prefix = '__tg_probe_fedcba987654:';
  const kvCalls = [];
  const kvData = new Map([
    [`${prefix}r1`, { status: 'completed', map: { 200: 'ok' }, items: [1, 2] }],
    [`${prefix}r2`, { status: 'running', slice: 3 }],
  ]);
  let rateLimitKv = false;
  const mockKv = {
    async get(key, opts) {
      kvCalls.push({ method: 'get', key, opts: opts === undefined ? undefined : JSON.parse(JSON.stringify(opts)) });
      if (rateLimitKv) throw makeSdkError('KvError', 'RATE_LIMITED', 'Slow down', { retry_after: 4 });
      return kvData.has(key) ? kvData.get(key) : null;
    },
    async getMany(keys, opts) {
      kvCalls.push({ method: 'getMany', keys: [...keys], opts: opts === undefined ? undefined : JSON.parse(JSON.stringify(opts)) });
      if (rateLimitKv) throw makeSdkError('KvError', 'RATE_LIMITED', 'Slow down', { retry_after: 4 });
      return keys.map(k => (kvData.has(k) ? kvData.get(k) : null));
    },
  };

  const enqueued = [];
  let burstLimit = Infinity;
  let maxPayloadBytes = 65_536;
  const mockTasks = {
    async enqueue(name, payload, opts) {
      if (enqueued.length >= burstLimit) {
        throw makeSdkError('TaskError', 'LIMIT_EXCEEDED', 'Too many enqueues', { limit: 'enqueues_per_run' });
      }
      const bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
      if (bytes > maxPayloadBytes) {
        throw makeSdkError('TaskError', 'LIMIT_EXCEEDED', 'Payload too large', { limit: 'payload_size' });
      }
      if (opts?.delay !== undefined && opts.delay > 86_400) {
        throw makeSdkError('TaskError', 'LIMIT_EXCEEDED', 'Delay over 24h', { limit: 'delay' });
      }
      enqueued.push({
        name,
        payload: JSON.parse(JSON.stringify(payload)),
        opts: opts === undefined ? undefined : JSON.parse(JSON.stringify(opts)),
      });
    },
  };
  const run = await probeWithSdk({ db: {}, kv: mockKv, tasks: mockTasks });

  // Safety guards reject before touching SDK
  await assert.rejects(() => run({ kind: 'tasks-deployed', action: 'enqueue-one', taskName: 'notProbeWorker' }));
  await assert.rejects(() => run({ kind: 'tasks-deployed', action: 'enqueue-one', payload: [1, 2] }));
  await assert.rejects(() => run({ kind: 'tasks-deployed', action: 'enqueue-one', payload: { prefix: 'bad:' } }));
  await assert.rejects(() => run({ kind: 'tasks-deployed', action: 'kv-get', prefix: 'bad:', keys: ['r1'] }));
  await assert.rejects(() => run({ kind: 'tasks-deployed', action: 'kv-get', prefix, keys: ['../bad'] }));
  await assert.rejects(() => run({ kind: 'tasks-deployed', action: 'enqueue-burst', mode: 'bogus' }));
  assert.equal(enqueued.length, 0);
  assert.equal(kvCalls.length, 0);

  // kv-get single consistent, single eventual, multi consistent, and RATE_LIMITED
  const g1 = assertJsonSerializable(await run({ kind: 'tasks-deployed', action: 'kv-get', prefix, keys: ['r1'] }), 'kv-get single');
  assert.equal(g1.ok, true);
  assert.deepEqual(g1.values, [{ status: 'completed', map: { k_200: 'ok' }, items: [1, 2] }]);
  assert.deepEqual(kvCalls[0], { method: 'get', key: `${prefix}r1`, opts: { consistent: true } });

  const g1Ev = assertJsonSerializable(await run({ kind: 'tasks-deployed', action: 'kv-get', prefix, keys: ['r1'], consistent: false }), 'kv-get eventual');
  assert.equal(g1Ev.ok, true);
  assert.equal(kvCalls[1].opts, undefined);

  const g2 = assertJsonSerializable(await run({ kind: 'tasks-deployed', action: 'kv-get', prefix, keys: ['r1', 'r2', 'missing'] }), 'kv-get many');
  assert.equal(g2.ok, true);
  assert.equal(g2.values.length, 3);
  assert.equal(g2.values[2], null);
  assert.deepEqual(kvCalls[2].opts, { consistent: true });

  rateLimitKv = true;
  const gRl = assertJsonSerializable(await run({ kind: 'tasks-deployed', action: 'kv-get', prefix, keys: ['r1'] }), 'kv-get ratelimited');
  assert.equal(gRl.ok, false);
  assert.equal(gRl.rateLimited, true);
  assert.equal(gRl.retryAfter, 4);
  rateLimitKv = false;

  // enqueue-one with delay, at, and error capture
  const e1 = assertJsonSerializable(await run({
    kind: 'tasks-deployed',
    action: 'enqueue-one',
    payload: { action: 'smoke', prefix, resultKey: 'smoke_1' },
    delay: 5,
  }), 'enqueue-one delay');
  assert.equal(e1.ok, true);
  assert.equal(enqueued[0].name, 'probeWorker');
  assert.deepEqual(enqueued[0].opts, { delay: 5 });

  const eOver = assertJsonSerializable(await run({ kind: 'tasks-deployed', action: 'enqueue-one', delay: 86_401 }), 'enqueue-one over 24h');
  assert.equal(eOver.ok, false);
  assert.equal(eOver.error.type, 'LIMIT_EXCEEDED');

  // enqueue-payload-size exact byte math
  const pOk = assertJsonSerializable(await run({ kind: 'tasks-deployed', action: 'enqueue-payload-size', jsonBytes: 128 }), 'enqueue-payload-size ok');
  assert.equal(pOk.ok, true);
  assert.equal(pOk.actualJsonBytes, 128);
  const pFail = assertJsonSerializable(await run({ kind: 'tasks-deployed', action: 'enqueue-payload-size', jsonBytes: 70_000 }), 'enqueue-payload-size fail');
  assert.equal(pFail.ok, false);
  assert.equal(pFail.error.type, 'LIMIT_EXCEEDED');

  // enqueue-burst sequential hitting per-run cap at 10
  enqueued.length = 0;
  burstLimit = 10;
  const bSeq = assertJsonSerializable(await run({ kind: 'tasks-deployed', action: 'enqueue-burst', count: 15, mode: 'sequential' }), 'enqueue-burst sequential');
  assert.equal(bSeq.ok, false);
  assert.equal(bSeq.succeeded, 10);
  assert.equal(bSeq.firstFailedAt, 11);
  assert.equal(bSeq.error.type, 'LIMIT_EXCEEDED');

  // enqueue-burst parallel with concurrencyBatch
  enqueued.length = 0;
  burstLimit = 3;
  const bPar = assertJsonSerializable(await run({
    kind: 'tasks-deployed',
    action: 'enqueue-burst',
    count: 5,
    mode: 'parallel',
    concurrencyBatch: { prefix, slotStart: 10, targetMs: 500 },
  }), 'enqueue-burst parallel');
  assert.equal(bPar.ok, false);
  assert.equal(bPar.succeeded, 3);
  assert.equal(bPar.failed, 2);
  assert.equal(enqueued[0].payload.action, 'concurrency-slot');
  assert.equal(enqueued[0].payload.slot, 10);
  assert.equal(enqueued[0].payload.resultKey, 'conc_10');
});

async function loadProbeWorker(exportsObj, { nowFn } = {}) {
  const ctxGlobals = nowFn ? { __now: nowFn } : {};
  const context = vm.createContext(ctxGlobals);
  if (nowFn) vm.runInContext('Date.now = __now;', context);
  const names = Object.keys(exportsObj);
  const sdk = new vm.SyntheticModule(names, function () {
    for (const name of names) this.setExport(name, exportsObj[name]);
  }, { context });
  const module = new vm.SourceTextModule(workerSource, { context });
  await module.link((name) => {
    assert.equal(name, 'sdk', `probe-worker.js must be 100% self-contained (unexpected import: ${name})`);
    return sdk;
  });
  await module.evaluate();
  return module.namespace.default;
}

test('probe-worker.js is self-contained in node:vm and covers noop, smoke, cpu-slices cap, cpu-sync, wall-clock, memory, ipc, and concurrency-slot', async () => {
  const prefix = '__tg_probe_112233abcdef:';
  let fakeNow = 1_700_000_000_000;
  const kvWrites = [];
  const kvStore = new Map();
  const mockKv = {
    async set(key, value, opts) {
      const stored = assertJsonSerializable(value, `worker kv.set(${key})`);
      kvWrites.push({ key, value: stored, opts: opts === undefined ? undefined : JSON.parse(JSON.stringify(opts)) });
      kvStore.set(key, stored);
      return true;
    },
    async getMany(keys) {
      return keys.map(k => (kvStore.has(k) ? kvStore.get(k) : null));
    },
  };
  let cacheTicks = 0;
  const mockCache = {
    async get() {
      cacheTicks++;
      fakeNow += 500;
      return null;
    },
  };
  let dbCalls = 0;
  const mockDb = {
    async get() {
      dbCalls++;
      fakeNow += 500;
      return { ok: 1 };
    },
    async all(sql, params) {
      dbCalls++;
      if (sql.includes('randomblob')) {
        return Array.from({ length: params[':rows'] }, (_, i) => ({
          n: i + 1,
          payload: new Uint8Array(params[':sz']),
        }));
      }
      return [];
    },
  };
  const fetchCalls = [];
  const mockFetch = async (url) => {
    fetchCalls.push(url);
    if (url.startsWith('https://bad.example')) {
      return { status: 503, ok: false, async text() { return 'unavailable'; } };
    }
    if (url.startsWith('https://throw.example')) {
      throw new Error('ECONNRESET');
    }
    const m = url.match(/\/delay\/(\d+)$/);
    const sec = m ? Number(m[1]) : 1;
    fakeNow += sec * 1000;
    return { status: 200, ok: true, async text() { return 'ok'; } };
  };

  const worker = await loadProbeWorker(
    { kv: mockKv, cache: mockCache, db: mockDb, fetch: mockFetch },
    { nowFn: () => fakeNow },
  );

  // noop variants do not touch KV
  await worker({ noop: true });
  await worker({ action: 'noop' });
  await worker(null);
  await worker([]);
  assert.equal(kvWrites.length, 0);

  // validation guards
  await assert.rejects(() => worker({ action: 'smoke', prefix: 'bad:', resultKey: 'x' }));
  await assert.rejects(() => worker({ action: 'smoke', prefix, resultKey: '../bad' }));
  await assert.rejects(() => worker({ action: 'unknown', prefix, resultKey: 'x' }));
  assert.equal(kvWrites.length, 0);

  // smoke + numeric key sanitization + array preservation in ctx.task
  await worker(
    { action: 'smoke', prefix, resultKey: 'smoke_1' },
    { task: { name: 'probeWorker', enqueued_at: 100, tags: ['a', 'b'], codes: { 200: 'ok' } } },
  );
  const smokeRes = kvStore.get(`${prefix}smoke_1`);
  assert.equal(smokeRes.status, 'completed');
  assert.equal(smokeRes.action, 'smoke');
  assert.equal(smokeRes.elapsedMs, 500);
  assert.deepEqual(smokeRes.ctxTask.tags, ['a', 'b']);
  assert.deepEqual(smokeRes.ctxTask.codes, { k_200: 'ok' });

  // cpu-slices enforces elapsed-time cap (stoppedByCap: true, stopReason: 'max-seconds')
  kvWrites.length = 0;
  await worker({
    action: 'cpu-slices',
    prefix,
    resultKey: 'cpu_s1',
    sliceIterations: 1_000,
    maxSlices: 50,
    maxSeconds: 1,
  });
  const cpuFinal = kvStore.get(`${prefix}cpu_s1`);
  assert.equal(cpuFinal.status, 'completed');
  assert.equal(cpuFinal.stoppedByCap, true);
  assert.equal(cpuFinal.stopReason, 'max-seconds');
  assert.equal(cpuFinal.slice, 2); // 2 ticks * 500ms = 1000ms >= 1s
  assert.equal(kvWrites[0].value.status, 'started');
  assert.equal(kvWrites[1].value.status, 'running');
  assert.equal(kvWrites[2].value.status, 'completed');

  // cpu-slices max-slices cap when elapsedMs stays below maxSeconds
  await worker({
    action: 'cpu-slices',
    prefix,
    resultKey: 'cpu_s2',
    sliceIterations: 1_000,
    maxSlices: 1,
    maxSeconds: 60,
  });
  const cpuMaxSlices = kvStore.get(`${prefix}cpu_s2`);
  assert.equal(cpuMaxSlices.status, 'completed');
  assert.equal(cpuMaxSlices.stoppedByCap, true);
  assert.equal(cpuMaxSlices.stopReason, 'max-slices');

  // cpu-sync
  await worker({ action: 'cpu-sync', prefix, resultKey: 'cpu_sync', iterations: 10_000 });
  const cpuSync = kvStore.get(`${prefix}cpu_sync`);
  assert.equal(cpuSync.status, 'completed');
  assert.equal(cpuSync.iterations, 10_000);
  assert.ok(Number.isInteger(cpuSync.checksum));

  // wall-clock: fails over from bad host -> good host, records modeUsed + calls in every heartbeat
  kvWrites.length = 0;
  fetchCalls.length = 0;
  await worker({
    action: 'wall-clock',
    prefix,
    resultKey: 'wc_fetch',
    targetSeconds: 2,
    delayHosts: ['https://bad.example', 'https://good.example'],
  });
  assert.ok(kvWrites.length >= 3);
  for (const w of kvWrites) {
    assert.ok('modeUsed' in w.value, 'wall-clock heartbeat must record modeUsed');
    assert.ok(Number.isInteger(w.value.calls), 'wall-clock heartbeat must record calls');
  }
  const wcFetch = kvStore.get(`${prefix}wc_fetch`);
  assert.equal(wcFetch.status, 'completed');
  assert.equal(wcFetch.modeUsed, 'fetch-delay');
  assert.equal(wcFetch.host, 'https://good.example');
  assert.match(wcFetch.fallbackReason, /HTTP 503/);
  assert.equal(wcFetch.calls, 3); // 1 failed bad.example + 2 good.example delays
  assert.equal(wcFetch.stoppedByCap, true);

  // wall-clock: all fetch hosts fail -> falls back to sdk-io and records modeUsed + calls
  kvWrites.length = 0;
  await worker({
    action: 'wall-clock',
    prefix,
    resultKey: 'wc_fallback',
    targetSeconds: 2,
    delayHosts: ['https://throw.example'],
  });
  const wcFallback = kvStore.get(`${prefix}wc_fallback`);
  assert.equal(wcFallback.status, 'completed');
  assert.equal(wcFallback.modeUsed, 'sdk-io');
  assert.equal(wcFallback.host, null);
  assert.match(wcFallback.fallbackReason, /ECONNRESET/);
  assert.ok(wcFallback.calls >= 3);

  // wall-clock: frozen clock terminates cleanly via clock-frozen guard instead of hanging
  const frozenWorker = await loadProbeWorker(
    { kv: mockKv, db: { async get() { return { ok: 1 }; } } },
    { nowFn: () => 1_700_000_000_000 },
  );
  await frozenWorker({
    action: 'wall-clock',
    prefix,
    resultKey: 'wc_frozen',
    targetSeconds: 10,
    forceMode: 'sdk-io',
  });
  const wcFrozen = kvStore.get(`${prefix}wc_frozen`);
  assert.equal(wcFrozen.status, 'completed');
  assert.equal(wcFrozen.modeUsed, 'sdk-io');
  assert.equal(wcFrozen.stoppedByCap, true);
  assert.equal(wcFrozen.stopReason, 'clock-frozen');

  // memory: heap and arrayBuffer
  await worker({ action: 'memory', prefix, resultKey: 'mem_heap', memKind: 'heap', mib: 1 });
  assert.equal(kvStore.get(`${prefix}mem_heap`).status, 'completed');
  assert.ok(kvStore.get(`${prefix}mem_heap`).verifiedPages > 0);

  await worker({ action: 'memory', prefix, resultKey: 'mem_ab', memKind: 'arrayBuffer', mib: 1 });
  const memAb = kvStore.get(`${prefix}mem_ab`);
  assert.equal(memAb.status, 'completed');
  assert.equal(memAb.verifiedPages, 256);
  assert.equal(memAb.checksum, 0xa5 * 2);

  // ipc: db-all and kv-get-many
  await worker({ action: 'ipc', prefix, resultKey: 'ipc_db', ipcKind: 'db-all', count: 3, cellBytes: 1024 });
  const ipcDb = kvStore.get(`${prefix}ipc_db`);
  assert.equal(ipcDb.status, 'completed');
  assert.equal(ipcDb.ok, true);
  assert.equal(ipcDb.returned, 3);
  assert.equal(ipcDb.totalBytes, 3072);

  kvStore.set(`${prefix}p_0`, 'aaaa');
  kvStore.set(`${prefix}p_1`, 'bbbb');
  await worker({ action: 'ipc', prefix, resultKey: 'ipc_kv', ipcKind: 'kv-get-many', count: 2, keyPrefix: 'p_' });
  const ipcKv = kvStore.get(`${prefix}ipc_kv`);
  assert.equal(ipcKv.status, 'completed');
  assert.equal(ipcKv.ok, true);
  assert.equal(ipcKv.returned, 2);
  assert.equal(ipcKv.totalBytes, 12); // JSON.stringify('aaaa').length === 6 each

  // ipc error capture path
  const errWorker = await loadProbeWorker(
    { kv: mockKv, db: { async all() { throw makeSdkError('DbError', 'LIMIT_EXCEEDED', 'IPC too large', { 0: 'bad' }); } } },
    { nowFn: () => fakeNow },
  );
  await errWorker({ action: 'ipc', prefix, resultKey: 'ipc_err', ipcKind: 'db-all', count: 2, cellBytes: 1024 });
  const ipcErr = kvStore.get(`${prefix}ipc_err`);
  assert.equal(ipcErr.status, 'error');
  assert.equal(ipcErr.ok, false);
  assert.equal(ipcErr.error.parameters.k_0, 'bad');

  // concurrency-slot
  await worker({ action: 'concurrency-slot', prefix, resultKey: 'conc_0', slot: 0, targetMs: 1_000 });
  const conc = kvStore.get(`${prefix}conc_0`);
  assert.equal(conc.status, 'completed');
  assert.equal(conc.slot, 0);
  assert.ok(conc.calls >= 2);
  assert.ok(conc.elapsedMs >= 1_000);
});

test('buffer-limit discoverBuffers probes Wasm 4 KiB physicalCommit, separates CPU timer from memory limit, and bounds fill <= 4096 pages', async () => {
  const okRpc = (value, extra = {}) => ({ ok: true, httpStatus: 200, serverMs: 25, value, error: null, ...extra });
  const errRpc = (error, extra = {}) => ({ ok: false, httpStatus: 400, serverMs: 50, value: null, error, errorType: 'CODE_RUN_FAILED', ...extra });

  // Case A: Virtual reservation reaches 4 GiB (65536 pages), physicalCommit hits memory limit at 2033 pages -> binary searches to 2032/2033 + fill confirmation
  {
    const dir = await mkdtemp(join(tmpdir(), 'tg-buf-wasm-mem-'));
    const wasmCalls = [];
    try {
      const report = await discoverBuffers({
        reportsDir: dir,
        probeAppId: async () => 'app1',
        log: () => {},
        granularityBytes: 1024 * 1024,
        requestProbe: async (input) => {
          if (input.kind === 'binary') {
            return input.bytes <= 64 * 1024 * 1024
              ? okRpc({ totalBytes: input.bytes, count: 1 })
              : errRpc('Terminated: Memory limit exceeded');
          }
          if (input.kind === 'wasm-memory') {
            wasmCalls.push(input);
            if (input.touch === 'edges') {
              return okRpc({ ok: true, available: true, actualByteLength: input.pages * 65_536, verifiedPages: 0 });
            }
            // Both touch: 'pages' and touch: 'fill' fail above 2032 pages with Memory limit exceeded
            return input.pages <= 2032
              ? okRpc({ ok: true, available: true, actualByteLength: input.pages * 65_536, verifiedPages: input.pages * 16 })
              : errRpc('Terminated: Memory limit exceeded');
          }
          throw new Error(`Unexpected input: ${JSON.stringify(input)}`);
        },
      });

      const saved = JSON.parse(await readFile(join(dir, 'buffer-limits.json'), 'utf8'));
      assert.equal(saved.wasmMemory.largestPassingPages, 65536);
      assert.equal(saved.wasmMemory.smallestFailingPages, null);
      assert.equal(saved.wasmMemory.physicalCommit.strideBytes, 4096);
      assert.equal(saved.wasmMemory.physicalCommit.largestPassingPages, 2032);
      assert.equal(saved.wasmMemory.physicalCommit.smallestFailingPages, 2033);
      assert.equal(saved.wasmMemory.physicalCommit.limitConfirmed, true);
      assert.equal(saved.wasmMemory.physicalCommit.stoppedByCpuTimer, false);
      assert.equal(saved.wasmMemory.physicalCommit.failureClass, 'memory_limit');
      assert.equal(saved.wasmMemory.fillAtLow.pages, 2032);
      assert.equal(saved.wasmMemory.fillAtLow.ok, true);
      assert.equal(saved.wasmMemory.fillAtHigh.pages, 2033);
      assert.equal(saved.wasmMemory.fillAtHigh.ok, false);
      assert.ok(wasmCalls.some(c => c.touch === 'pages' && c.strideBytes === 4096));
      assert.deepEqual(report.wasmMemory.physicalCommit, saved.wasmMemory.physicalCommit);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  // Case B: physicalCommit hits CPU timer exceeded at 8192 pages -> stops without binary search, limitConfirmed: false, fill capped <= 4096
  {
    const dir = await mkdtemp(join(tmpdir(), 'tg-buf-wasm-cpu-'));
    const commitPagesTested = [];
    try {
      const report = await discoverBuffers({
        reportsDir: dir,
        probeAppId: async () => 'app1',
        log: () => {},
        granularityBytes: 1024 * 1024,
        requestProbe: async (input) => {
          if (input.kind === 'binary') {
            return input.bytes <= 64 * 1024 * 1024
              ? okRpc({ totalBytes: input.bytes, count: 1 })
              : errRpc('Terminated: Memory limit exceeded');
          }
          if (input.kind === 'wasm-memory') {
            if (input.touch === 'edges') {
              return okRpc({ ok: true, available: true, actualByteLength: input.pages * 65_536, verifiedPages: 0 });
            }
            if (input.touch === 'pages') {
              commitPagesTested.push(input.pages);
              if (input.pages >= 8192) return errRpc('Terminated: CPU timer exceeded', { serverMs: 1005 });
              return okRpc({ ok: true, available: true, actualByteLength: input.pages * 65_536, verifiedPages: input.pages * 16 });
            }
            if (input.touch === 'fill') {
              assert.ok(input.pages <= 4096, `fill confirmation must stay <= 4096 pages, got ${input.pages}`);
              return okRpc({ ok: true, available: true, actualByteLength: input.pages * 65_536, verifiedPages: input.pages * 16 });
            }
          }
          throw new Error(`Unexpected input: ${JSON.stringify(input)}`);
        },
      });

      assert.equal(report.wasmMemory.physicalCommit.largestPassingPages, 4096);
      assert.equal(report.wasmMemory.physicalCommit.smallestFailingPages, 8192);
      assert.equal(report.wasmMemory.physicalCommit.limitConfirmed, false);
      assert.equal(report.wasmMemory.physicalCommit.stoppedByCpuTimer, true);
      assert.equal(report.wasmMemory.physicalCommit.failureClass, 'cpu_timer_exceeded');
      assert.deepEqual(commitPagesTested, [1024, 2048, 3072, 4096, 8192]);
      assert.equal(report.wasmMemory.fillAtLow.pages, 4096);
      assert.equal(report.wasmMemory.fillAtLow.ok, true);
      assert.equal(report.wasmMemory.fillAtHigh, null);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  // Case C: physicalCommit fails below 1024 pages (at 501) -> descends [512, 256] and binary searches to exact 500/501
  {
    const dir = await mkdtemp(join(tmpdir(), 'tg-buf-wasm-low-'));
    try {
      const report = await discoverBuffers({
        reportsDir: dir,
        probeAppId: async () => 'app1',
        log: () => {},
        granularityBytes: 1024 * 1024,
        requestProbe: async (input) => {
          if (input.kind === 'binary') {
            return input.bytes <= 32 * 1024 * 1024
              ? okRpc({ totalBytes: input.bytes, count: 1 })
              : errRpc('Terminated: Memory limit exceeded');
          }
          if (input.kind === 'wasm-memory') {
            if (input.touch === 'edges') {
              return okRpc({ ok: true, available: true, actualByteLength: input.pages * 65_536, verifiedPages: 0 });
            }
            return input.pages <= 500
              ? okRpc({ ok: true, available: true, actualByteLength: input.pages * 65_536, verifiedPages: input.pages * 16 })
              : errRpc('Terminated: Memory limit exceeded');
          }
          throw new Error(`Unexpected input: ${JSON.stringify(input)}`);
        },
      });
      assert.equal(report.wasmMemory.physicalCommit.largestPassingPages, 500);
      assert.equal(report.wasmMemory.physicalCommit.smallestFailingPages, 501);
      assert.equal(report.wasmMemory.physicalCommit.limitConfirmed, true);
      assert.equal(report.wasmMemory.fillAtLow.pages, 500);
      assert.equal(report.wasmMemory.fillAtHigh.pages, 501);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});
