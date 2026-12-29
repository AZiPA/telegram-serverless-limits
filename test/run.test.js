import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { runPhase } from '../experiments/run.mjs';

const execFileAsync = promisify(execFile);

function okRpc(value, extra = {}) {
  return {
    ok: true,
    httpStatus: 200,
    serverMs: 10,
    roundTripMs: 15,
    value,
    error: null,
    errorType: null,
    errorCode: null,
    parameters: null,
    ...extra,
  };
}

function errRpc(error, { httpStatus = 500, errorType = null, value = undefined } = {}) {
  return {
    ok: false,
    httpStatus,
    serverMs: 5,
    roundTripMs: 10,
    value,
    error,
    errorType,
    errorCode: null,
    parameters: null,
  };
}

function handleCommonBoundaries(input) {
  const { kind, action } = input;
  if (action === 'key-size') {
    return input.length <= 128
      ? okRpc({ ok: true, error: null })
      : okRpc({ ok: false, error: { name: 'KvError', type: 'LIMIT_EXCEEDED', parameters: { limit: 'key_size' } } });
  }
  if (action === 'value-size') {
    const pass = input.encoding === 'utf8' ? input.jsonBytes <= 65_536 : input.jsonBytes <= 65_536;
    return pass
      ? okRpc({ ok: true, verified: true, error: null })
      : okRpc({ ok: false, verified: false, error: { name: 'KvError', type: 'LIMIT_EXCEEDED', parameters: { limit: 'value_size' } } });
  }
  if (action === 'ttl') {
    const pass = input.ttl >= 1 && input.ttl <= 2_592_000;
    return pass
      ? okRpc({ ok: true, error: null })
      : okRpc({ ok: false, error: { name: 'KvError', type: 'LIMIT_EXCEEDED', parameters: { limit: 'ttl' } } });
  }
  if (action === 'get-many') {
    return input.count <= 100
      ? okRpc({ ok: true, returned: input.count, error: null })
      : okRpc({ ok: false, returned: null, error: { name: 'KvError', type: 'LIMIT_EXCEEDED', parameters: { limit: 'keys_per_get' } } });
  }
  if (action === 'ops') {
    return okRpc({ ok: true, results: { setGet: true, bigInt: true }, error: null });
  }
  if (kind === 'kv' && action === 'list-limit') {
    return input.limit <= 1000
      ? okRpc({ ok: true, count: 0, hasCursor: false, error: null })
      : okRpc({ ok: false, count: null, hasCursor: null, error: { name: 'KvError', type: 'LIMIT_EXCEEDED', parameters: { limit: 'list_limit' } } });
  }
  if (kind === 'kv' && action === 'entries-limit') {
    return input.limit <= 100
      ? okRpc({ ok: true, count: 0, hasCursor: false, error: null })
      : okRpc({ ok: false, count: null, hasCursor: null, error: { name: 'KvError', type: 'LIMIT_EXCEEDED', parameters: { limit: 'entries_limit' } } });
  }
  return null;
}

test('1. KV early kv_storage full (< 100 keys) runs entries-page-probe, get-many-payload, and guarded overwrite-full before cleanup', async () => {
  // Sub-case A: sentinel succeeds and 12 main keys (< 100) fill kv_storage
  {
    const dir = await mkdtemp(join(tmpdir(), 'tg-run-kv-early-'));
    const trace = [];
    try {
      const report = await runPhase('kv', {
        reportsDir: dir,
        probeAppId: async () => 'app1',
        printProbe: () => {},
        log: () => {},
        sleep: async () => {},
        requestProbe: async (input) => {
          trace.push(input.action);
          const common = handleCommonBoundaries(input);
          if (common) return common;
          if (input.action === 'sentinel-write') {
            return okRpc({ ok: true, keyBytes: 31, valueJsonBytes: 16, error: null });
          }
          if (input.action === 'fill' && input.keyPrefix === 's_') {
            return okRpc({
              ok: false,
              written: 12,
              keyBytesWritten: 12 * 28,
              valueJsonBytesWritten: 12 * 65_536,
              storageFull: true,
              error: { name: 'KvError', type: 'LIMIT_EXCEEDED', parameters: { limit: 'kv_storage' } },
            });
          }
          if (input.action === 'fill' && input.keyPrefix === 'r_') {
            return okRpc({
              ok: false,
              written: 2,
              keyBytesWritten: 56,
              valueJsonBytesWritten: 2048,
              storageFull: true,
              error: { name: 'KvError', type: 'LIMIT_EXCEEDED', parameters: { limit: 'kv_storage' } },
            });
          }
          if (input.action === 'entries-page-probe') {
            return okRpc({
              ok: true,
              requestedLimit: input.limit,
              returnedEntries: 10,
              returnedKeyBytes: 280,
              returnedValueJsonBytes: 655_360,
              returnedTotalBytes: 655_640,
              hasCursor: true,
              error: null,
            });
          }
          if (input.action === 'get-many-payload') {
            assert.equal(input.count, 12);
            return okRpc({
              ok: true,
              requestedKeys: 12,
              hits: 12,
              totalKeyBytes: 336,
              totalValueJsonBytes: 786_432,
              totalCombinedBytes: 786_768,
              error: null,
            });
          }
          if (input.action === 'overwrite-full') {
            return okRpc({
              ok: true,
              sameSize: { ok: true, error: null },
              largerSize: { ok: false, error: { type: 'LIMIT_EXCEEDED', parameters: { limit: 'kv_storage' } } },
              smallerSize: { ok: true, error: null },
            });
          }
          if (input.action === 'delete-range') {
            return okRpc({ ok: true, deleted: input.count || (input.extraSuffixes?.length ?? 0) });
          }
          if (input.action === 'cleanup-prefix') {
            return okRpc({ ok: true, found: 0, deleted: 0, cursor: null, rateLimited: false });
          }
          if (input.action === 'verify-empty') {
            return okRpc({ ok: true, empty: true, remaining: 0, sample: [], rateLimited: false });
          }
          if (input.action === 'rl-setup' || input.action === 'rl-teardown') {
            return okRpc({ ok: true, deleted: true });
          }
          if (input.action === 'ratelimit') {
            return okRpc({ ok: true, mode: input.mode, attempts: 100, succeeded: 100, rateLimited: false, retryAfter: null, stoppedByTimeBudget: false, crossBucket: null, error: null });
          }
          throw new Error(`Unexpected action: ${input.action}`);
        },
      });

      const epIdx = trace.indexOf('entries-page-probe');
      const gmIdx = trace.indexOf('get-many-payload');
      const owIdx = trace.indexOf('overwrite-full');
      const delIdx = trace.indexOf('delete-range');
      assert.ok(epIdx > 0 && gmIdx > epIdx && owIdx > gmIdx && delIdx > owIdx,
        `Expected entries-page-probe -> get-many-payload -> overwrite-full -> delete-range, got ${trace.join(' -> ')}`);

      // Confirmed counts only (not speculative high-water marks)
      assert.equal(report.storage.limitConfirmed, true);
      assert.equal(report.storage.mainKeysWritten, 12);
      assert.equal(report.storage.refinedKeysWritten, 2);
      assert.equal(report.storage.sentinelCreated, true);
      assert.equal(report.storage.keysWritten, 15);
      assert.equal(report.storage.totalValueJsonBytes, 16 + 12 * 65_536 + 2048);
      assert.equal(report.storage.cleaned, true);
      assert.equal(report.entriesPageProbe.returnedEntries, 10);
      assert.equal(report.getManyPayload.largestPassingKeys, 12);
      assert.equal(report.storage.overwriteFull.sameSize.ok, true);
      const savedState = JSON.parse(await readFile(join(dir, 'kv-state.json'), 'utf8'));
      assert.equal(savedState.cleaned, true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  // Sub-case B: sentinel-write fails -> overwrite-full must NOT run
  {
    const dir = await mkdtemp(join(tmpdir(), 'tg-run-kv-nosentinel-'));
    const actions = [];
    try {
      const report = await runPhase('kv', {
        reportsDir: dir,
        probeAppId: async () => 'app1',
        printProbe: () => {},
        log: () => {},
        sleep: async () => {},
        requestProbe: async (input) => {
          actions.push(input.action);
          const common = handleCommonBoundaries(input);
          if (common) return common;
          if (input.action === 'sentinel-write') {
            return okRpc({ ok: false, keyBytes: 0, valueJsonBytes: 0, error: { type: 'LIMIT_EXCEEDED', parameters: { limit: 'kv_storage' } } });
          }
          if (input.action === 'fill') {
            return okRpc({ ok: false, written: input.keyPrefix === 's_' ? 5 : 0, keyBytesWritten: 100, valueJsonBytesWritten: 327_680, storageFull: true, error: { type: 'LIMIT_EXCEEDED', parameters: { limit: 'kv_storage' } } });
          }
          if (input.action === 'entries-page-probe') return okRpc({ ok: true, requestedLimit: 100, returnedEntries: 5, returnedKeyBytes: 100, returnedValueJsonBytes: 327_680, returnedTotalBytes: 327_780, hasCursor: false });
          if (input.action === 'get-many-payload') return okRpc({ ok: true, hits: 5, totalKeyBytes: 100, totalValueJsonBytes: 327_680, totalCombinedBytes: 327_780 });
          if (input.action === 'delete-range') return okRpc({ ok: true, deleted: input.count });
          if (input.action === 'cleanup-prefix') return okRpc({ ok: true, found: 0, deleted: 0, cursor: null, rateLimited: false });
          if (input.action === 'verify-empty') return okRpc({ ok: true, empty: true, remaining: 0, sample: [], rateLimited: false });
          if (input.action === 'rl-setup' || input.action === 'rl-teardown') return okRpc({ ok: true, deleted: true });
          if (input.action === 'ratelimit') return okRpc({ ok: true, mode: input.mode, attempts: 100, succeeded: 100, rateLimited: false, retryAfter: null, stoppedByTimeBudget: false, crossBucket: null, error: null });
          throw new Error(`Unexpected action: ${input.action}`);
        },
      });
      assert.equal(actions.includes('overwrite-full'), false);
      assert.equal(report.storage.overwriteFull, null);
      assert.equal(report.storage.sentinelCreated, false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  // Sub-case C: 0 main keys written -> entries-page-probe, get-many-payload, and overwrite-full must NOT run
  {
    const dir = await mkdtemp(join(tmpdir(), 'tg-run-kv-zerokeys-'));
    const actions = [];
    try {
      const report = await runPhase('kv', {
        reportsDir: dir,
        probeAppId: async () => 'app1',
        printProbe: () => {},
        log: () => {},
        sleep: async () => {},
        requestProbe: async (input) => {
          actions.push(input.action);
          const common = handleCommonBoundaries(input);
          if (common) return common;
          if (input.action === 'sentinel-write') return okRpc({ ok: true, keyBytes: 31, valueJsonBytes: 16 });
          if (input.action === 'fill') return okRpc({ ok: false, written: 0, keyBytesWritten: 0, valueJsonBytesWritten: 0, storageFull: true, error: { type: 'LIMIT_EXCEEDED', parameters: { limit: 'kv_storage' } } });
          if (input.action === 'delete-range') return okRpc({ ok: true, deleted: 0 });
          if (input.action === 'cleanup-prefix') return okRpc({ ok: true, found: 0, deleted: 0, cursor: null, rateLimited: false });
          if (input.action === 'verify-empty') return okRpc({ ok: true, empty: true, remaining: 0, sample: [], rateLimited: false });
          if (input.action === 'rl-setup' || input.action === 'rl-teardown') return okRpc({ ok: true, deleted: true });
          if (input.action === 'ratelimit') return okRpc({ ok: true, mode: input.mode, attempts: 100, succeeded: 100, rateLimited: false, retryAfter: null, stoppedByTimeBudget: false, crossBucket: null, error: null });
          throw new Error(`Unexpected action: ${input.action}`);
        },
      });
      assert.equal(actions.includes('overwrite-full'), false);
      assert.equal(actions.includes('entries-page-probe'), false);
      assert.equal(actions.includes('get-many-payload'), false);
      assert.equal(report.storage.overwriteFull, null);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test('2. KV write-ahead state exists before first fill, cleans up in finally on mid-fill throw with adaptive halving, and recovers via kv-cleanup', async () => {
  // Part A: mid-fill throw triggers finally cleanup + adaptive delete-range & cleanup-prefix halving
  {
    const dir = await mkdtemp(join(tmpdir(), 'tg-run-kv-crash-'));
    const stateFile = join(dir, 'kv-state.json');
    let stateExistedBeforeSentinel = false;
    let stateExistedBeforeFirstFill = false;
    let fillCalls = 0;
    const deleteCounts = [];
    const sweepLimits = [];
    try {
      await assert.rejects(
        () => runPhase('kv', {
          reportsDir: dir,
          probeAppId: async () => 'app1',
          printProbe: () => {},
          log: () => {},
          sleep: async () => {},
          requestProbe: async (input) => {
            const common = handleCommonBoundaries(input);
            if (common) return common;
            if (input.action === 'sentinel-write') {
              stateExistedBeforeSentinel = existsSync(stateFile);
              if (stateExistedBeforeSentinel) {
                const s = JSON.parse(await readFile(stateFile, 'utf8'));
                assert.equal(s.cleaned, false);
                assert.equal(s.prefix, input.prefix);
              }
              return okRpc({ ok: true, keyBytes: 31, valueJsonBytes: 16 });
            }
            if (input.action === 'fill') {
              fillCalls++;
              if (fillCalls === 1) {
                stateExistedBeforeFirstFill = existsSync(stateFile);
                const s = JSON.parse(await readFile(stateFile, 'utf8'));
                assert.equal(s.highWaterMainKeys, 16);
                assert.equal(s.keysWritten, 0);
                return okRpc({ ok: true, written: 16, keyBytesWritten: 448, valueJsonBytesWritten: 16 * 65_536, storageFull: false, error: null });
              }
              throw new Error('Simulated mid-fill network drop');
            }
            if (input.action === 'delete-range') {
              if (input.count > 0) {
                deleteCounts.push(input.count);
                // Force adaptive halving: fail first batch (size 32 -> capped at 50) with CPU timeout
                if (deleteCounts.length === 1) {
                  return errRpc('Terminated: CPU timer exceeded', { httpStatus: 500 });
                }
              }
              return okRpc({ ok: true, deleted: input.count || 1 });
            }
            if (input.action === 'cleanup-prefix') {
              sweepLimits.push(input.limit);
              if (sweepLimits.length === 1) {
                return errRpc('Terminated: CPU timer exceeded', { httpStatus: 500 });
              }
              return okRpc({ ok: true, found: 0, deleted: 0, cursor: null, rateLimited: false });
            }
            if (input.action === 'verify-empty') {
              return okRpc({ ok: true, empty: true, remaining: 0, sample: [], rateLimited: false });
            }
            throw new Error(`Unexpected action: ${input.action}`);
          },
        }),
        /Simulated mid-fill network drop/,
      );

      assert.equal(stateExistedBeforeSentinel, true);
      assert.equal(stateExistedBeforeFirstFill, true);
      // 32 speculative high-water keys -> tried 32 (failed, halved batch cap 50->25), then 25, then 7
      assert.deepEqual(deleteCounts, [32, 25, 7]);
      assert.deepEqual(sweepLimits, [100, 50]);
      const finalState = JSON.parse(await readFile(stateFile, 'utf8'));
      assert.equal(finalState.cleaned, true);
      assert.equal(finalState.keysWritten, 16);
      assert.equal(finalState.highWaterMainKeys, 32);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  // Part B: standalone kv-cleanup recovers uncleaned state file with adaptive delete-range halving
  {
    const dir = await mkdtemp(join(tmpdir(), 'tg-run-kv-recover-'));
    const stateFile = join(dir, 'kv-state.json');
    await writeFile(stateFile, JSON.stringify({
      prefix: '__tg_probe_abcdef012345:',
      appId: 'app1',
      sentinelCreated: true,
      keysWritten: 60,
      highWaterMainKeys: 76,
      refinedKeysWritten: 0,
      highWaterRefinedKeys: 0,
      cleaned: false,
    }));
    const deleteCounts = [];
    try {
      await runPhase('kv-cleanup', {
        reportsDir: dir,
        probeAppId: async () => 'app1',
        printProbe: () => {},
        log: () => {},
        sleep: async () => {},
        requestProbe: async (input) => {
          if (input.action === 'delete-range') {
            if (input.count > 0) {
              deleteCounts.push(input.count);
              if (deleteCounts.length === 1) return errRpc('HTTP 502', { httpStatus: 502 });
            }
            return okRpc({ ok: true, deleted: input.count || 1 });
          }
          if (input.action === 'cleanup-prefix') {
            return okRpc({ ok: true, found: 0, deleted: 0, cursor: null, rateLimited: false });
          }
          if (input.action === 'verify-empty') {
            return okRpc({ ok: true, empty: true, remaining: 0, sample: [], rateLimited: false });
          }
          throw new Error(`Unexpected action: ${input.action}`);
        },
      });
      // 76 keys: 50 fails (502) -> halves to 25, then 25, 25, 25, 1
      assert.deepEqual(deleteCounts, [50, 25, 25, 25, 1]);
      const finalState = JSON.parse(await readFile(stateFile, 'utf8'));
      assert.equal(finalState.cleaned, true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test('3. KV post-cleanup ratelimit runs after verify-empty, manages rl key, handles time budget, retryAfter cap, and null retryAfter', async () => {
  // Sub-case A: verify ordering, stoppedByTimeBudget, normal retryAfter sleep, and >65s cap skip
  {
    const dir = await mkdtemp(join(tmpdir(), 'tg-run-kv-rl-'));
    const trace = [];
    const sleeps = [];
    try {
      const report = await runPhase('kv', {
        reportsDir: dir,
        probeAppId: async () => 'app1',
        printProbe: () => {},
        log: () => {},
        sleep: async (ms) => { sleeps.push(ms); },
        env: { TGCLOUD_KV_MAX_MIB: '1', TGCLOUD_KV_MAX_SECONDS: '10' },
        requestProbe: async (input) => {
          trace.push(input.mode ? `${input.action}:${input.mode}` : input.action);
          const common = handleCommonBoundaries(input);
          if (common) return common;
          if (input.action === 'sentinel-write') return okRpc({ ok: true, keyBytes: 31, valueJsonBytes: 16 });
          if (input.action === 'fill') return okRpc({ ok: true, written: 16, keyBytesWritten: 448, valueJsonBytesWritten: 16 * 65_536, storageFull: false, error: null });
          if (input.action === 'entries-page-probe') return okRpc({ ok: true, requestedLimit: 100, returnedEntries: 16, returnedKeyBytes: 448, returnedValueJsonBytes: 1_048_576, returnedTotalBytes: 1_049_024, hasCursor: false });
          if (input.action === 'get-many-payload') return okRpc({ ok: true, hits: 16, totalKeyBytes: 448, totalValueJsonBytes: 1_048_576, totalCombinedBytes: 1_049_024 });
          if (input.action === 'delete-range') return okRpc({ ok: true, deleted: input.count || 1 });
          if (input.action === 'cleanup-prefix') return okRpc({ ok: true, found: 0, deleted: 0, cursor: null, rateLimited: false });
          if (input.action === 'verify-empty') return okRpc({ ok: true, empty: true, remaining: 0, sample: [], rateLimited: false });
          if (input.action === 'rl-setup') return okRpc({ ok: true, key: `${input.prefix}rl`, ttl: 120 });
          if (input.action === 'rl-teardown') return okRpc({ ok: true, deleted: true });
          if (input.action === 'ratelimit') {
            if (input.mode === 'consistent') {
              return okRpc({ ok: true, mode: 'consistent', attempts: 100, succeeded: 42, rateLimited: false, retryAfter: null, stoppedByTimeBudget: true, crossBucket: null, error: null });
            }
            if (input.mode === 'list') {
              return okRpc({ ok: true, mode: 'list', attempts: 100, succeeded: 15, rateLimited: true, retryAfter: 120, stoppedByTimeBudget: false, crossBucket: { consistent: { ok: false, rateLimited: true } }, error: { type: 'RATE_LIMITED' } });
            }
            throw new Error('entries ratelimit should have been skipped due to >65s retryAfter');
          }
          throw new Error(`Unexpected action: ${input.action}`);
        },
      });

      const verifyIdx = trace.indexOf('verify-empty');
      const rlSetupIdx = trace.indexOf('rl-setup');
      const rlTeardownIdx = trace.indexOf('rl-teardown');
      assert.ok(verifyIdx > 0 && rlSetupIdx > verifyIdx && rlTeardownIdx > rlSetupIdx);
      assert.deepEqual(sleeps, []);
      assert.equal(report.rateLimits.consistent.stoppedByTimeBudget, true);
      assert.equal(report.rateLimits.list.rateLimited, true);
      assert.deepEqual(report.rateLimits.entries, {
        skippedDueToLongRetryAfter: true,
        observedRetryAfter: 120,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  // Sub-case B: bounded retryAfter sleeps (retryAfter + 1)s, while null retryAfter does NOT sleep
  {
    const dir = await mkdtemp(join(tmpdir(), 'tg-run-kv-rl-sleep-'));
    const sleeps = [];
    try {
      await runPhase('kv', {
        reportsDir: dir,
        probeAppId: async () => 'app1',
        printProbe: () => {},
        log: () => {},
        sleep: async (ms) => { sleeps.push(ms); },
        env: { TGCLOUD_KV_MAX_MIB: '1', TGCLOUD_KV_MAX_SECONDS: '10' },
        requestProbe: async (input) => {
          const common = handleCommonBoundaries(input);
          if (common) return common;
          if (input.action === 'sentinel-write') return okRpc({ ok: true, keyBytes: 31, valueJsonBytes: 16 });
          if (input.action === 'fill') return okRpc({ ok: true, written: 16, keyBytesWritten: 448, valueJsonBytesWritten: 16 * 65_536, storageFull: false, error: null });
          if (input.action === 'entries-page-probe') return okRpc({ ok: true, requestedLimit: 100, returnedEntries: 16, returnedKeyBytes: 448, returnedValueJsonBytes: 1_048_576, returnedTotalBytes: 1_049_024, hasCursor: false });
          if (input.action === 'get-many-payload') return okRpc({ ok: true, hits: 16, totalKeyBytes: 448, totalValueJsonBytes: 1_048_576, totalCombinedBytes: 1_049_024 });
          if (input.action === 'delete-range') return okRpc({ ok: true, deleted: input.count || 1 });
          if (input.action === 'cleanup-prefix') return okRpc({ ok: true, found: 0, deleted: 0, cursor: null, rateLimited: false });
          if (input.action === 'verify-empty') return okRpc({ ok: true, empty: true, remaining: 0, sample: [], rateLimited: false });
          if (input.action === 'rl-setup' || input.action === 'rl-teardown') return okRpc({ ok: true, deleted: true });
          if (input.action === 'ratelimit') {
            if (input.mode === 'consistent') {
              return okRpc({ ok: true, mode: 'consistent', attempts: 100, succeeded: 10, rateLimited: true, retryAfter: 10, stoppedByTimeBudget: false, crossBucket: {}, error: { type: 'RATE_LIMITED' } });
            }
            if (input.mode === 'list') {
              // Null retryAfter must NOT coerce via Number(null) === 0 into a 1000ms sleep!
              return okRpc({ ok: true, mode: 'list', attempts: 100, succeeded: 8, rateLimited: true, retryAfter: null, stoppedByTimeBudget: false, crossBucket: {}, error: { type: 'RATE_LIMITED' } });
            }
            return okRpc({ ok: true, mode: 'entries', attempts: 100, succeeded: 100, rateLimited: false, retryAfter: null, stoppedByTimeBudget: false, crossBucket: null, error: null });
          }
          throw new Error(`Unexpected action: ${input.action}`);
        },
      });
      assert.deepEqual(sleeps, [11_000]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test('4. Cache phase handles canary < 3/3, TGCLOUD_CACHE_MAX_SECONDS time cap, get-many-payload, lower-bound reporting, and finally cleanup', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tg-run-cache-'));
  let fakeClockMs = 0;
  let canaryReadCount = 0;
  let cleanupCalled = false;
  let cleanedExtras = null;
  try {
    const report = await runPhase('cache', {
      reportsDir: dir,
      probeAppId: async () => 'app1',
      printProbe: () => {},
      log: () => {},
      now: () => fakeClockMs,
      env: { TGCLOUD_CACHE_MAX_MIB: '16', TGCLOUD_CACHE_MAX_SECONDS: '15' },
      requestProbe: async (input) => {
        const common = handleCommonBoundaries(input);
        if (common) return common;
        if (input.action === 'canary-write') return okRpc({ ok: true });
        if (input.action === 'canary-read') {
          canaryReadCount++;
          // Only 1 of 3 reads hits -> non-persistent canary
          return okRpc({ ok: true, hit: canaryReadCount === 1, matches: canaryReadCount === 1 });
        }
        if (input.action === 'canary-delete') return okRpc({ ok: true, deleted: true });
        if (input.action === 'fill') {
          // Advance fake clock 16s on first fill so next loop hits 15s TGCLOUD_CACHE_MAX_SECONDS cap
          fakeClockMs += 16_000;
          return okRpc({ ok: true, written: 16, keyBytesWritten: 448, valueJsonBytesWritten: 16 * 65_536, storageFull: false, error: null });
        }
        if (input.action === 'probe-eviction') {
          return okRpc({ ok: true, checked: input.indices.length, present: input.indices.length, evicted: 0, firstEvictedIndex: null });
        }
        if (input.action === 'get-many-payload') {
          return okRpc({ ok: true, requestedKeys: 16, hits: 16, totalKeyBytes: 448, totalValueJsonBytes: 1_048_576, totalCombinedBytes: 1_049_024 });
        }
        if (input.action === 'delete-range') {
          cleanupCalled = true;
          if (input.extraSuffixes) cleanedExtras = input.extraSuffixes;
          return okRpc({ ok: true, deleted: input.count || 1 });
        }
        throw new Error(`Unexpected cache action: ${input.action}`);
      },
    });

    assert.equal(report.canary.hits, 1);
    assert.equal(report.canary.matches, 1);
    assert.equal(report.canary.persistent, false);
    assert.equal(report.eviction.inconclusiveDueToCanary, true);
    assert.equal(report.eviction.limitConfirmed, false);
    assert.equal(report.eviction.stoppedReason, 'time-cap');
    assert.equal(report.eviction.maxSecondsCap, 15);
    assert.equal(report.getManyPayload.largestPassingKeys, 16);
    assert.equal(cleanupCalled, true);
    assert.deepEqual(cleanedExtras, ['canary']);

    const saved = JSON.parse(await readFile(join(dir, 'cache-limits.json'), 'utf8'));
    assert.equal(saved.eviction.stoppedReason, 'time-cap');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('5. Tasks phase isolates endpoints validation, uses 120s CPU timeout, handles direct-run rejection, TASK_NOT_FOUND masking, and max-step lower bound', async () => {
  // Sub-case A: directRunSupported=true, TASK_NOT_FOUND-masked payload, max CPU step passes -> limitConfirmed=false
  {
    const dir = await mkdtemp(join(tmpdir(), 'tg-run-tasks-pass-'));
    const calls = [];
    try {
      const report = await runPhase('tasks', {
        reportsDir: dir,
        probeAppId: async () => 'app1',
        printProbe: () => {},
        log: () => {},
        requestTasksStatus: async () => okRpc({ queue: { pending: 1, running: 0 }, schedules: {}, in_sync: true }),
        requestProbe: async (input, opts = {}) => {
          calls.push({ input, opts });
          if (input.kind === 'tasks' && input.action === 'validation') {
            return okRpc({ kind: 'tasks', action: 'validation', checks: { validNonexistent: { ok: false, error: { name: 'TaskError', type: 'TASK_NOT_FOUND' } } } });
          }
          if (input.kind === 'tasks' && input.action === 'payload-size') {
            return okRpc({ ok: false, error: { name: 'TaskError', type: 'TASK_NOT_FOUND' } });
          }
          if (input.kind === 'tasks' && input.action === 'context') {
            return okRpc({ kind: 'tasks', action: 'context', ctxTask: opts.ctx?.task ?? null, enqueueAvailable: true, hasTaskError: true });
          }
          if (input.kind === 'heap') {
            return input.mib <= 127
              ? okRpc({ kind: 'heap', mib: input.mib })
              : errRpc('Terminated: Memory limit exceeded', { httpStatus: 400 });
          }
          if (input.kind === 'cpu') {
            return okRpc({ iterations: input.iterations, checksum: 123 }, { serverMs: input.iterations / 1e6 });
          }
          throw new Error(`Unexpected tasks probe: ${JSON.stringify(input)}`);
        },
      });

      const validationCall = calls.find(c => c.input.action === 'validation');
      assert.equal(validationCall.opts.moduleName, undefined, 'validation must run on default endpoints/capacityProbe');

      const cpuCalls = calls.filter(c => c.input.kind === 'cpu');
      assert.equal(cpuCalls.length, 6);
      assert.ok(cpuCalls.every(c => c.opts.moduleName === 'tasks/capacityProbe' && c.opts.timeoutMs === 120_000));

      assert.equal(report.payloadSize.maskedByTaskNotFound, true);
      assert.equal(report.taskContext.directRunSupported, true);
      assert.equal(report.taskContext.heap.largestSuccessfulMiB, 127);
      assert.equal(report.taskContext.heap.smallestFailedMiB, 128);
      assert.equal(report.taskContext.cpu.limitConfirmed, false);
      assert.equal(report.taskContext.cpu.largestSuccessfulIterations, 30_000_000_000);
      assert.deepEqual(report.manageTasks.value.queue, { pending: 1, running: 0 });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  // Sub-case B: /manage/run rejects tasks/* gracefully while validation & non-masked payload binary search still succeed
  {
    const dir = await mkdtemp(join(tmpdir(), 'tg-run-tasks-reject-'));
    try {
      const report = await runPhase('tasks', {
        reportsDir: dir,
        probeAppId: async () => 'app1',
        printProbe: () => {},
        log: () => {},
        requestTasksStatus: async () => errRpc('Not implemented', { httpStatus: 404, errorType: 'UNKNOWN_METHOD' }),
        requestProbe: async (input, opts = {}) => {
          if (opts.moduleName === 'tasks/capacityProbe') {
            return errRpc('tasks/* cannot be invoked directly', { httpStatus: 400, errorType: 'NOT_RUNNABLE' });
          }
          if (input.action === 'validation') {
            return okRpc({ kind: 'tasks', action: 'validation', checks: { nullInput: { ok: false, error: { name: 'TypeError' } } } });
          }
          if (input.action === 'payload-size') {
            return input.jsonBytes <= 65_536
              ? okRpc({ ok: false, error: { name: 'TaskError', type: 'TASK_NOT_FOUND' } })
              : okRpc({ ok: false, error: { name: 'TaskError', type: 'LIMIT_EXCEEDED', parameters: { limit: 'payload_size' } } });
          }
          throw new Error(`Unexpected call: ${JSON.stringify(input)}`);
        },
      });

      assert.equal(report.manageTasks.ok, false);
      assert.equal(report.manageTasks.errorType, 'UNKNOWN_METHOD');
      assert.equal(report.validation.checks.nullInput.error.name, 'TypeError');
      assert.equal(report.payloadSize.maskedByTaskNotFound, false);
      assert.equal(report.payloadSize.largestAcceptedBeforeTaskNotFoundBytes, 65_536);
      assert.equal(report.payloadSize.smallestRejectedBytes, 65_537);
      assert.equal(report.taskContext.directRunSupported, false);
      assert.equal(report.taskContext.heap, null);
      assert.equal(report.taskContext.cpu, null);
      assert.equal(report.taskContext.errorDetails.type, 'NOT_RUNNABLE');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test('6. Cleanup phase isolation works with storage-only, kv-only, neither, and independent storage-cleanup / kv-cleanup', async () => {
  // Case A: only storage-state.json exists
  {
    const dir = await mkdtemp(join(tmpdir(), 'tg-run-clean-sql-'));
    const storagePath = join(dir, 'storage-state.json');
    await writeFile(storagePath, JSON.stringify({ appId: 'app1', table: '__tg_probe_123456789abc', cleaned: false }));
    const kinds = [];
    try {
      await runPhase('cleanup', {
        reportsDir: dir,
        probeAppId: async () => 'app1',
        printProbe: () => {},
        requestProbe: async (input) => {
          kinds.push(input.kind);
          if (input.kind === 'storage' && input.action === 'drop') return okRpc({ dropped: input.table });
          if (input.kind === 'sql' && input.query === 'tables') return okRpc([]);
          throw new Error(`Unexpected probe: ${JSON.stringify(input)}`);
        },
      });
      assert.deepEqual(kinds, ['storage', 'sql']);
      assert.equal(JSON.parse(await readFile(storagePath, 'utf8')).cleaned, true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  // Case B: only kv-state.json exists
  {
    const dir = await mkdtemp(join(tmpdir(), 'tg-run-clean-kv-'));
    const kvPath = join(dir, 'kv-state.json');
    await writeFile(kvPath, JSON.stringify({ appId: 'app1', prefix: '__tg_probe_123456789abc:', keysWritten: 3, cleaned: false }));
    const kinds = [];
    try {
      await runPhase('cleanup', {
        reportsDir: dir,
        probeAppId: async () => 'app1',
        printProbe: () => {},
        requestProbe: async (input) => {
          kinds.push(input.kind);
          if (input.action === 'delete-range') return okRpc({ ok: true, deleted: 3 });
          if (input.action === 'cleanup-prefix') return okRpc({ ok: true, found: 0, deleted: 0, cursor: null, rateLimited: false });
          if (input.action === 'verify-empty') return okRpc({ ok: true, empty: true, remaining: 0, sample: [], rateLimited: false });
          throw new Error(`Unexpected probe: ${JSON.stringify(input)}`);
        },
      });
      assert.ok(kinds.every(k => k === 'kv'));
      assert.equal(JSON.parse(await readFile(kvPath, 'utf8')).cleaned, true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  // Case C: neither exists -> fails
  {
    const dir = await mkdtemp(join(tmpdir(), 'tg-run-clean-none-'));
    try {
      await assert.rejects(
        () => runPhase('cleanup', { reportsDir: dir, probeAppId: async () => 'app1' }),
        /No storage-state\.json or kv-state\.json/,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  // Case D: both exist uncleaned -> storage-cleanup and kv-cleanup stay completely isolated
  {
    const dir = await mkdtemp(join(tmpdir(), 'tg-run-clean-both-'));
    const storagePath = join(dir, 'storage-state.json');
    const kvPath = join(dir, 'kv-state.json');
    await writeFile(storagePath, JSON.stringify({ appId: 'app1', table: '__tg_probe_123456789abc', cleaned: false }));
    await writeFile(kvPath, JSON.stringify({ appId: 'app1', prefix: '__tg_probe_123456789abc:', keysWritten: 2, cleaned: false }));
    try {
      await runPhase('storage-cleanup', {
        reportsDir: dir,
        probeAppId: async () => 'app1',
        printProbe: () => {},
        requestProbe: async (input) => {
          assert.notEqual(input.kind, 'kv', 'storage-cleanup must not touch KV');
          if (input.kind === 'storage') return okRpc({ dropped: input.table });
          return okRpc([]);
        },
      });
      assert.equal(JSON.parse(await readFile(storagePath, 'utf8')).cleaned, true);
      assert.equal(JSON.parse(await readFile(kvPath, 'utf8')).cleaned, false);

      await runPhase('kv-cleanup', {
        reportsDir: dir,
        probeAppId: async () => 'app1',
        printProbe: () => {},
        requestProbe: async (input) => {
          assert.equal(input.kind, 'kv', 'kv-cleanup must only touch KV');
          if (input.action === 'delete-range') return okRpc({ ok: true, deleted: 2 });
          if (input.action === 'cleanup-prefix') return okRpc({ ok: true, found: 0, deleted: 0, cursor: null, rateLimited: false });
          return okRpc({ ok: true, empty: true, remaining: 0, sample: [], rateLimited: false });
        },
      });
      assert.equal(JSON.parse(await readFile(kvPath, 'utf8')).cleaned, true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test('7. run.mjs guards ok===false with truthy { __error } value and supports null-safe dynamic import via node -e', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tg-run-error-shape-'));
  try {
    const report = await runPhase('tasks', {
      reportsDir: dir,
      probeAppId: async () => 'app1',
      printProbe: () => {},
      log: () => {},
      requestTasksStatus: async () => okRpc({ queue: { pending: 0, running: 0 }, schedules: {}, in_sync: true }),
      requestProbe: async (input, opts = {}) => {
        if (input.action === 'validation') {
          return errRpc('Runtime exception', { httpStatus: 200, value: { __error: true, message: 'Runtime exception' } });
        }
        if (input.action === 'payload-size') {
          return okRpc({ ok: false, error: { name: 'TaskError', type: 'TASK_NOT_FOUND' } });
        }
        if (opts.moduleName === 'tasks/capacityProbe') {
          return errRpc('Module crashed', { httpStatus: 200, value: { __error: true, message: 'Module crashed' } });
        }
        throw new Error(`Unexpected input: ${JSON.stringify(input)}`);
      },
    });
    assert.equal(report.validation.ok, false);
    assert.equal(report.validation.error.message, 'Runtime exception');
    assert.deepEqual(report.validation.error.rawValue, { __error: true, message: 'Runtime exception' });
    assert.equal(report.taskContext.directRunSupported, false);
    assert.equal(report.taskContext.context, null);

    // Null-safe isMainModule() check via node -e (process.argv[1] is undefined)
    const runUrl = new URL('../experiments/run.mjs', import.meta.url).href;
    const { stdout } = await execFileAsync(process.execPath, [
      '--input-type=module',
      '-e',
      `const mod = await import(${JSON.stringify(runUrl)}); console.log(typeof mod.runPhase);`,
    ]);
    assert.equal(stdout.trim(), 'function');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('8. CI workflow inline ESM cleanup guards handle cleaned, uncleaned, malformed JSON, and missing (ENOENT) state files', async () => {
  const workflowText = await readFile(new URL('../.github/workflows/measure-limits.yml', import.meta.url), 'utf8');
  const matches = [...workflowText.matchAll(/node --input-type=module -e "([^"]+)"/g)].map(m => m[1]);
  assert.equal(matches.length, 2, 'Expected two inline ESM cleanup checks in measure-limits.yml');
  assert.match(workflowText, /timeout-minutes:\s*60/);
  assert.match(workflowText, /npm run probe -- storage-cleanup/);
  assert.match(workflowText, /npm run probe -- kv-cleanup/);
  assert.equal(/storage-cleanup.*\|\|\s*true|kv-cleanup.*\|\|\s*true/.test(workflowText), false);

  const dir = await mkdtemp(join(tmpdir(), 'tg-ci-cleanup-'));
  try {
    const reportsSubdir = join(dir, 'reports');
    await execFileAsync(process.execPath, ['--input-type=module', '-e', matches[0]], { cwd: dir }).then(({ stdout }) => {
      assert.equal(stdout.trim(), 'no', 'Missing storage-state.json (ENOENT) must report no');
    });
    await execFileAsync(process.execPath, ['--input-type=module', '-e', matches[1]], { cwd: dir }).then(({ stdout }) => {
      assert.equal(stdout.trim(), 'no', 'Missing kv-state.json (ENOENT) must report no');
    });

    await import('node:fs/promises').then(fs => fs.mkdir(reportsSubdir, { recursive: true }));
    for (const [snippet, filename] of [
      [matches[0], 'storage-state.json'],
      [matches[1], 'kv-state.json'],
    ]) {
      const target = join(reportsSubdir, filename);
      await writeFile(target, JSON.stringify({ cleaned: true }));
      assert.equal((await execFileAsync(process.execPath, ['--input-type=module', '-e', snippet], { cwd: dir })).stdout.trim(), 'no');

      await writeFile(target, JSON.stringify({ cleaned: false }));
      assert.equal((await execFileAsync(process.execPath, ['--input-type=module', '-e', snippet], { cwd: dir })).stdout.trim(), 'yes');

      await writeFile(target, '{truncated-json');
      assert.equal((await execFileAsync(process.execPath, ['--input-type=module', '-e', snippet], { cwd: dir })).stdout.trim(), 'yes');
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
