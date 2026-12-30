import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { runPhase } from '../experiments/run.mjs';
import { discoverBuffers } from '../experiments/buffer-limit.mjs';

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
          if (input.action === 'fill' && (input.keyPrefix === 'e_' || input.keyPrefix === 'p_')) {
            return okRpc({
              ok: false,
              written: 0,
              keyBytesWritten: 0,
              valueJsonBytesWritten: 0,
              storageFull: true,
              error: { name: 'KvError', type: 'LIMIT_EXCEEDED', parameters: { limit: 'kv_storage' } },
            });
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
            return okRpc({ ok: true, mode: input.mode, attempts: input.attempts, succeeded: input.attempts, rateLimited: false, retryAfter: null, stoppedByTimeBudget: false, crossBucket: null, error: null });
          }
          if (input.action === 'op-limit') {
            return okRpc({ ok: true, op: input.op, attempted: 100, succeeded: 100, rateLimited: false, limitExceeded: false, stoppedByTimeBudget: false, stoppedByFrozenClock: false, error: null });
          }
          throw new Error(`Unexpected action: ${input.action}`);
        },
      });

      const sIdx = trace.indexOf('sentinel-write');
      const epIdx = trace.indexOf('entries-page-probe', sIdx);
      const gmIdx = trace.indexOf('get-many-payload', sIdx);
      const owIdx = trace.indexOf('overwrite-full', sIdx);
      const delIdx = trace.indexOf('delete-range', owIdx);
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
            if (input.keyPrefix === 'e_' || input.keyPrefix === 'p_') {
              return okRpc({ ok: false, written: 0, keyBytesWritten: 0, valueJsonBytesWritten: 0, storageFull: true, error: { type: 'LIMIT_EXCEEDED', parameters: { limit: 'kv_storage' } } });
            }
            return okRpc({ ok: false, written: input.keyPrefix === 's_' ? 5 : 0, keyBytesWritten: 100, valueJsonBytesWritten: 327_680, storageFull: true, error: { type: 'LIMIT_EXCEEDED', parameters: { limit: 'kv_storage' } } });
          }
          if (input.action === 'entries-page-probe') return okRpc({ ok: true, requestedLimit: input.limit, returnedEntries: 5, returnedKeyBytes: 100, returnedValueJsonBytes: 327_680, returnedTotalBytes: 327_780, hasCursor: false });
          if (input.action === 'get-many-payload') return okRpc({ ok: true, hits: 5, totalKeyBytes: 100, totalValueJsonBytes: 327_680, totalCombinedBytes: 327_780 });
          if (input.action === 'delete-range') return okRpc({ ok: true, deleted: input.count });
          if (input.action === 'cleanup-prefix') return okRpc({ ok: true, found: 0, deleted: 0, cursor: null, rateLimited: false });
          if (input.action === 'verify-empty') return okRpc({ ok: true, empty: true, remaining: 0, sample: [], rateLimited: false });
          if (input.action === 'rl-setup' || input.action === 'rl-teardown') return okRpc({ ok: true, deleted: true });
          if (input.action === 'ratelimit') return okRpc({ ok: true, mode: input.mode, attempts: input.attempts, succeeded: input.attempts, rateLimited: false, retryAfter: null, stoppedByTimeBudget: false, crossBucket: null, error: null });
          if (input.action === 'op-limit') return okRpc({ ok: true, op: input.op, attempted: 100, succeeded: 100, rateLimited: false, limitExceeded: false, error: null });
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
          if (input.action === 'ratelimit') return okRpc({ ok: true, mode: input.mode, attempts: input.attempts, succeeded: input.attempts, rateLimited: false, retryAfter: null, stoppedByTimeBudget: false, crossBucket: null, error: null });
          if (input.action === 'op-limit') return okRpc({ ok: true, op: input.op, attempted: 100, succeeded: 100, rateLimited: false, limitExceeded: false, error: null });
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
              if (input.keyPrefix === 'e_' || input.keyPrefix === 'p_') {
                return okRpc({ ok: false, written: 0, keyBytesWritten: 0, valueJsonBytesWritten: 0, storageFull: true, error: { type: 'LIMIT_EXCEEDED', parameters: { limit: 'kv_storage' } } });
              }
              fillCalls++;
              if (fillCalls === 1) {
                stateExistedBeforeFirstFill = existsSync(stateFile);
                const s = JSON.parse(await readFile(stateFile, 'utf8'));
                assert.equal(s.highWaterMainKeys, 64);
                assert.equal(s.keysWritten, 0);
                return okRpc({ ok: true, written: 64, keyBytesWritten: 64 * 28, valueJsonBytesWritten: 64 * 65_536, storageFull: false, error: null });
              }
              throw new Error('Simulated mid-fill network drop');
            }
            if (input.action === 'delete-range') {
              if (input.keyPrefix === 's_' && input.count > 0) {
                deleteCounts.push(input.count);
                // Force adaptive halving: fail first batch (size 128 -> capped at 250) with Wall timer exceeded!
                if (deleteCounts.length === 1) {
                  return errRpc('Terminated: Wall timer exceeded', { httpStatus: 400 });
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
      // 128 speculative high-water keys -> tried 128 (failed, halved batch cap 250->100), then 100, then 28
      assert.deepEqual(deleteCounts, [128, 100, 28]);
      assert.deepEqual(sweepLimits, [100, 50]);
      const finalState = JSON.parse(await readFile(stateFile, 'utf8'));
      assert.equal(finalState.cleaned, true);
      assert.equal(finalState.keysWritten, 64);
      assert.equal(finalState.highWaterMainKeys, 128);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  // Part B: standalone kv-cleanup recovers uncleaned state file with adaptive delete-range halving from 250
  {
    const dir = await mkdtemp(join(tmpdir(), 'tg-run-kv-recover-'));
    const stateFile = join(dir, 'kv-state.json');
    await writeFile(stateFile, JSON.stringify({
      prefix: '__tg_probe_abcdef012345:',
      appId: 'app1',
      sentinelCreated: true,
      keysWritten: 260,
      highWaterMainKeys: 300,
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
      // 300 keys: 250 fails (502) -> halves to 100, then 100, 100, 100
      assert.deepEqual(deleteCounts, [250, 100, 100, 100]);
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
        env: { TGCLOUD_KV_MAX_MIB: '1', TGCLOUD_KV_MAX_SECONDS: '10', TGCLOUD_KV_RL_MAX_CALLS: '100' },
        requestProbe: async (input) => {
          trace.push(input.mode ? `${input.action}:${input.mode}` : input.action);
          const common = handleCommonBoundaries(input);
          if (common) return common;
          if (input.action === 'sentinel-write') return okRpc({ ok: true, keyBytes: 31, valueJsonBytes: 16 });
          if (input.action === 'fill') {
            if (input.keyPrefix === 'e_' || input.keyPrefix === 'p_') {
              return okRpc({ ok: false, written: 0, keyBytesWritten: 0, valueJsonBytesWritten: 0, storageFull: true, error: { type: 'LIMIT_EXCEEDED', parameters: { limit: 'kv_storage' } } });
            }
            return okRpc({ ok: true, written: 16, keyBytesWritten: 448, valueJsonBytesWritten: 16 * 65_536, storageFull: false, error: null });
          }
          if (input.action === 'entries-page-probe') return okRpc({ ok: true, requestedLimit: input.limit, returnedEntries: input.limit, returnedKeyBytes: 448, returnedValueJsonBytes: 1_048_576, returnedTotalBytes: 1_049_024, hasCursor: false });
          if (input.action === 'get-many-payload') return okRpc({ ok: true, hits: 16, totalKeyBytes: 448, totalValueJsonBytes: 1_048_576, totalCombinedBytes: 1_049_024 });
          if (input.action === 'delete-range') return okRpc({ ok: true, deleted: input.count || 1 });
          if (input.action === 'cleanup-prefix') return okRpc({ ok: true, found: 0, deleted: 0, cursor: null, rateLimited: false });
          if (input.action === 'verify-empty') return okRpc({ ok: true, empty: true, remaining: 0, sample: [], rateLimited: false });
          if (input.action === 'rl-setup') return okRpc({ ok: true, key: `${input.prefix}rl`, ttl: 120 });
          if (input.action === 'rl-teardown') return okRpc({ ok: true, deleted: true });
          if (input.action === 'ratelimit') {
            assert.ok(input.budgetMs <= 1_800, 'ratelimit budgetMs must stay <= 1800ms');
            if (input.mode === 'consistent') {
              return okRpc({ ok: true, mode: 'consistent', attempts: input.attempts, succeeded: input.attempts, rateLimited: false, retryAfter: null, stoppedByTimeBudget: true, crossBucket: null, error: null });
            }
            if (input.mode === 'list') {
              return okRpc({ ok: true, mode: 'list', attempts: input.attempts, succeeded: 15, rateLimited: true, retryAfter: 120, stoppedByTimeBudget: false, crossBucket: { consistent: { ok: false, rateLimited: true } }, error: { type: 'RATE_LIMITED' } });
            }
            throw new Error('entries ratelimit should have been skipped due to >65s retryAfter');
          }
          if (input.action === 'op-limit') {
            return okRpc({ ok: true, op: input.op, attempted: 100, succeeded: 100, rateLimited: false, limitExceeded: false, error: null });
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
        env: { TGCLOUD_KV_MAX_MIB: '1', TGCLOUD_KV_MAX_SECONDS: '10', TGCLOUD_KV_RL_MAX_CALLS: '100' },
        requestProbe: async (input) => {
          const common = handleCommonBoundaries(input);
          if (common) return common;
          if (input.action === 'sentinel-write') return okRpc({ ok: true, keyBytes: 31, valueJsonBytes: 16 });
          if (input.action === 'fill') {
            if (input.keyPrefix === 'e_' || input.keyPrefix === 'p_') {
              return okRpc({ ok: false, written: 0, keyBytesWritten: 0, valueJsonBytesWritten: 0, storageFull: true, error: { type: 'LIMIT_EXCEEDED', parameters: { limit: 'kv_storage' } } });
            }
            return okRpc({ ok: true, written: 16, keyBytesWritten: 448, valueJsonBytesWritten: 16 * 65_536, storageFull: false, error: null });
          }
          if (input.action === 'entries-page-probe') return okRpc({ ok: true, requestedLimit: input.limit, returnedEntries: input.limit, returnedKeyBytes: 448, returnedValueJsonBytes: 1_048_576, returnedTotalBytes: 1_049_024, hasCursor: false });
          if (input.action === 'get-many-payload') return okRpc({ ok: true, hits: 16, totalKeyBytes: 448, totalValueJsonBytes: 1_048_576, totalCombinedBytes: 1_049_024 });
          if (input.action === 'delete-range') return okRpc({ ok: true, deleted: input.count || 1 });
          if (input.action === 'cleanup-prefix') return okRpc({ ok: true, found: 0, deleted: 0, cursor: null, rateLimited: false });
          if (input.action === 'verify-empty') return okRpc({ ok: true, empty: true, remaining: 0, sample: [], rateLimited: false });
          if (input.action === 'rl-setup' || input.action === 'rl-teardown') return okRpc({ ok: true, deleted: true });
          if (input.action === 'ratelimit') {
            if (input.mode === 'consistent') {
              return okRpc({ ok: true, mode: 'consistent', attempts: input.attempts, succeeded: 10, rateLimited: true, retryAfter: 10, stoppedByTimeBudget: false, crossBucket: {}, error: { type: 'RATE_LIMITED' } });
            }
            if (input.mode === 'list') {
              // Null retryAfter must NOT coerce via Number(null) === 0 into a 1000ms sleep!
              return okRpc({ ok: true, mode: 'list', attempts: input.attempts, succeeded: 8, rateLimited: true, retryAfter: null, stoppedByTimeBudget: false, crossBucket: {}, error: { type: 'RATE_LIMITED' } });
            }
            return okRpc({ ok: true, mode: 'entries', attempts: input.attempts, succeeded: input.attempts, rateLimited: false, retryAfter: null, stoppedByTimeBudget: false, crossBucket: null, error: null });
          }
          if (input.action === 'op-limit') {
            return okRpc({ ok: true, op: input.op, attempted: 100, succeeded: 100, rateLimited: false, limitExceeded: false, error: null });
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

test('4. Cache phase handles canary < 3/3, TGCLOUD_CACHE_MAX_SECONDS time cap, 65537 bracket + fallback, 64/250 batching, and isolated elapsedSeconds', async () => {
  // Sub-case A: 64 KiB boundary hits [1024, 16384, 65536, 65537] directly, eviction.elapsedSeconds excludes post-fill work
  {
    const dir = await mkdtemp(join(tmpdir(), 'tg-run-cache-'));
    let fakeClockMs = 0;
    let canaryReadCount = 0;
    let cleanupCalled = false;
    let cleanedExtras = null;
    const asciiValueSizesTested = [];
    const mainFillCounts = [];
    try {
      const report = await runPhase('cache', {
        reportsDir: dir,
        probeAppId: async () => 'app1',
        printProbe: () => {},
        log: () => {},
        now: () => fakeClockMs,
        env: { TGCLOUD_CACHE_MAX_MIB: '16', TGCLOUD_CACHE_MAX_SECONDS: '15' },
        requestProbe: async (input) => {
          if (input.action === 'value-size' && input.encoding === 'ascii') {
            asciiValueSizesTested.push(input.jsonBytes);
            fakeClockMs += 1_000;
          }
          const common = handleCommonBoundaries(input);
          if (common) return common;
          if (input.action === 'canary-write') { fakeClockMs += 2_000; return okRpc({ ok: true }); }
          if (input.action === 'canary-read') {
            canaryReadCount++;
            return okRpc({ ok: true, hit: canaryReadCount === 1, matches: canaryReadCount === 1 });
          }
          if (input.action === 'canary-delete') return okRpc({ ok: true, deleted: true });
          if (input.action === 'fill') {
            if (input.keyPrefix === 'p_') {
              fakeClockMs += 10_000;
              return okRpc({ ok: true, written: input.count, keyBytesWritten: input.count * 28, valueJsonBytesWritten: input.count * input.jsonBytes, storageFull: false, error: null });
            }
            mainFillCounts.push(input.count);
            // Advance fake clock 16s on first fill so next loop hits 15s TGCLOUD_CACHE_MAX_SECONDS cap
            fakeClockMs += 16_000;
            return okRpc({ ok: true, written: input.count, keyBytesWritten: input.count * 28, valueJsonBytesWritten: input.count * 65_536, storageFull: false, error: null });
          }
          if (input.action === 'get-many-payload') {
            fakeClockMs += 12_000;
            return okRpc({ ok: true, requestedKeys: input.count, hits: input.count, totalKeyBytes: input.count * 28, totalValueJsonBytes: input.count * 65_536, totalCombinedBytes: input.count * 65_564 });
          }
          if (input.action === 'op-limit') {
            fakeClockMs += 15_000;
            return okRpc({ ok: true, op: input.op, attempted: 100, succeeded: 100, rateLimited: false, limitExceeded: false, error: null });
          }
          if (input.action === 'delete-range') {
            cleanupCalled = true;
            fakeClockMs += 20_000;
            if (input.extraSuffixes) cleanedExtras = input.extraSuffixes;
            return okRpc({ ok: true, deleted: input.count || 1 });
          }
          throw new Error(`Unexpected cache action: ${input.action}`);
        },
      });

      assert.deepEqual(asciiValueSizesTested, [1024, 16_384, 65_536, 65_537]);
      assert.deepEqual(mainFillCounts, [64]);
      assert.equal(report.canary.hits, 1);
      assert.equal(report.canary.matches, 1);
      assert.equal(report.canary.persistent, false);
      assert.equal(report.eviction.inconclusiveDueToCanary, true);
      assert.equal(report.eviction.limitConfirmed, false);
      assert.equal(report.eviction.stoppedReason, 'time-cap');
      assert.equal(report.eviction.maxSecondsCap, 15);
      // eviction.elapsedSeconds captures ONLY the eviction while loop (16s), excluding boundaries, canary, getManyPayload, cleanup, ipcByteVsCount, opLimits
      assert.equal(report.eviction.elapsedSeconds, 16);
      assert.ok(report.totalPhaseElapsedSeconds > 100, `Expected totalPhaseElapsedSeconds > 100, got ${report.totalPhaseElapsedSeconds}`);
      assert.equal(report.getManyPayload.largestPassingKeys, 64);
      assert.equal(cleanupCalled, true);
      assert.deepEqual(cleanedExtras, ['canary']);

      const saved = JSON.parse(await readFile(join(dir, 'cache-limits.json'), 'utf8'));
      assert.equal(saved.eviction.stoppedReason, 'time-cap');
      assert.equal(saved.eviction.elapsedSeconds, 16);
      assert.equal(saved.totalPhaseElapsedSeconds, report.totalPhaseElapsedSeconds);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  // Sub-case B: value-size binary-search fallback resolves non-64 KiB boundary (e.g., 32,768 bytes)
  {
    const dir = await mkdtemp(join(tmpdir(), 'tg-run-cache-valfallback-'));
    try {
      const report = await runPhase('cache', {
        reportsDir: dir,
        probeAppId: async () => 'app1',
        printProbe: () => {},
        log: () => {},
        env: { TGCLOUD_CACHE_MAX_MIB: '1', TGCLOUD_CACHE_MAX_SECONDS: '30' },
        requestProbe: async (input) => {
          if (input.action === 'value-size') {
            return input.jsonBytes <= 32_768
              ? okRpc({ ok: true, verified: true, error: null })
              : okRpc({ ok: false, verified: false, error: { name: 'CacheError', type: 'LIMIT_EXCEEDED', parameters: { limit: 'value_size' } } });
          }
          const common = handleCommonBoundaries(input);
          if (common) return common;
          if (input.action === 'canary-write' || input.action === 'canary-delete') return okRpc({ ok: true, deleted: true });
          if (input.action === 'canary-read') return okRpc({ ok: true, hit: true, matches: true });
          if (input.action === 'fill') return okRpc({ ok: true, written: input.count, keyBytesWritten: input.count * 28, valueJsonBytesWritten: input.count * input.jsonBytes, storageFull: false, error: null });
          if (input.action === 'get-many-payload') return okRpc({ ok: true, requestedKeys: input.count, hits: input.count, totalKeyBytes: 100, totalValueJsonBytes: input.count * 32_768, totalCombinedBytes: input.count * 32_768 + 100 });
          if (input.action === 'op-limit') return okRpc({ ok: true, op: input.op, attempted: 100, succeeded: 100, rateLimited: false, limitExceeded: false, error: null });
          if (input.action === 'delete-range') return okRpc({ ok: true, deleted: input.count || 1 });
          throw new Error(`Unexpected cache action: ${input.action}`);
        },
      });
      assert.equal(report.boundaries.valueSize.largestPassingAsciiBytes, 32_768);
      assert.equal(report.boundaries.valueSize.smallestFailingAsciiBytes, 32_769);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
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
          if (input.kind === 'wall-clock') {
            if (input.mode === 'sdk-io' && input.allowFrozenToWallLimit) {
              return errRpc('Terminated: Wall timer exceeded', { httpStatus: 400, errorType: 'CODE_RUN_FAILED' });
            }
            if (input.mode === 'sdk-io') {
              return okRpc({ ok: true, calls: 200, clockAdvanced: true, clockFrozenAcrossAwait: false, stoppedReason: 'time-budget' }, { serverMs: 1502 });
            }
            return errRpc('Upstream unavailable', { httpStatus: 502 });
          }
          throw new Error(`Unexpected tasks probe: ${JSON.stringify(input)}`);
        },
      });

      const validationCall = calls.find(c => c.input.action === 'validation');
      assert.equal(validationCall.opts.moduleName, undefined, 'validation must run on default endpoints/capacityProbe');

      const cpuCalls = calls.filter(c => c.input.kind === 'cpu');
      assert.equal(cpuCalls.length, 8);
      assert.ok(cpuCalls.every(c => c.opts.moduleName === 'tasks/capacityProbe' && c.opts.timeoutMs === 120_000));
      assert.equal(report.taskContext.wallClock.limitConfirmed, true);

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

  // Case C: none of the 3 state files exist -> fails
  {
    const dir = await mkdtemp(join(tmpdir(), 'tg-run-clean-none-'));
    try {
      await assert.rejects(
        () => runPhase('cleanup', { reportsDir: dir, probeAppId: async () => 'app1' }),
        /No storage-state\.json, kv-state\.json, or deployed-state\.json/,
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

  // Case E: combined 3-state cleanup cleans all valid uncleaned states even when another state file is malformed JSON (and rethrows parse error)
  {
    const dir = await mkdtemp(join(tmpdir(), 'tg-run-clean-3state-'));
    const backupDir = await mkdtemp(join(tmpdir(), 'tg-run-clean-backup-'));
    const storagePath = join(dir, 'storage-state.json');
    const kvPath = join(dir, 'kv-state.json');
    const deployedPath = join(dir, 'deployed-state.json');
    try {
      // Produce a real uncleaned deployed-state.json via runPhase('deployed') failing both deploy and initial cleanup
      const cloud = {
        revision: 1,
        canonical_modules: { 'handlers/message': 'export default () => {};' },
        static: null,
        schedules: {},
      };
      await assert.rejects(
        () => runPhase('deployed', {
          reportsDir: dir,
          tempDir: backupDir,
          env: { TGCLOUD_ALLOW_DEPLOY: '1' },
          probeAppId: async () => 'app1',
          printProbe: () => {},
          log: () => {},
          sleep: async () => {},
          requestGetState: async () => okRpc({ ...cloud, canonical_modules: { ...cloud.canonical_modules } }),
          requestBatchDeploy: async () => errRpc('Simulated outage during deploy and restore', { httpStatus: 503 }),
          requestProbe: async () => okRpc({ ok: true, found: 0, deleted: 0, cursor: null, empty: true, remaining: 0, sample: [], rateLimited: false }),
        }),
        /Failed to deploy tasks\/probeWorker/,
      );
      assert.equal(JSON.parse(await readFile(deployedPath, 'utf8')).cleaned, false);

      // Write malformed storage-state.json alongside valid uncleaned kv-state.json and deployed-state.json
      await writeFile(storagePath, '{corrupted-json');
      await writeFile(kvPath, JSON.stringify({ appId: 'app1', prefix: '__tg_probe_123456789abc:', keysWritten: 2, cleaned: false }));

      let restoredDeployed = false;
      await assert.rejects(
        () => runPhase('cleanup', {
          reportsDir: dir,
          tempDir: backupDir,
          probeAppId: async () => 'app1',
          printProbe: () => {},
          log: () => {},
          sleep: async () => {},
          requestGetState: async () => okRpc({ ...cloud, canonical_modules: { ...cloud.canonical_modules } }),
          requestBatchDeploy: async (payload) => {
            restoredDeployed = true;
            cloud.revision++;
            if (payload.manifest) {
              const next = {};
              for (const name of payload.manifest) {
                next[name] = payload.changed_sources?.[name] ?? cloud.canonical_modules[name] ?? '';
              }
              cloud.canonical_modules = next;
            }
            if (payload.schedules !== undefined) cloud.schedules = payload.schedules;
            if (payload.static !== undefined) cloud.static = payload.static;
            return okRpc({ revision: cloud.revision });
          },
          requestProbe: async (input) => {
            if (input.action === 'delete-range') return okRpc({ ok: true, deleted: input.count || 0 });
            if (input.action === 'cleanup-prefix') return okRpc({ ok: true, found: 0, deleted: 0, cursor: null, rateLimited: false });
            if (input.action === 'verify-empty') return okRpc({ ok: true, empty: true, remaining: 0, sample: [], rateLimited: false });
            throw new Error(`Unexpected cleanup probe: ${JSON.stringify(input)}`);
          },
        }),
        /Malformed JSON/,
      );

      // Both valid uncleaned files must have been cleaned BEFORE the parse error was rethrown
      assert.equal(JSON.parse(await readFile(kvPath, 'utf8')).cleaned, true);
      assert.equal(JSON.parse(await readFile(deployedPath, 'utf8')).cleaned, true);
      assert.equal(restoredDeployed, true);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await rm(backupDir, { recursive: true, force: true });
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

test('8. CI workflow inline ESM cleanup guards (all 3 states), inputs, and step ordering', async () => {
  const workflowText = await readFile(new URL('../.github/workflows/measure-limits.yml', import.meta.url), 'utf8');
  const matches = [...workflowText.matchAll(/node --input-type=module -e "([^"]+)"/g)].map(m => m[1]);
  assert.equal(matches.length, 3, 'Expected three inline ESM cleanup checks in measure-limits.yml');
  assert.match(workflowText, /timeout-minutes:\s*60/);
  assert.match(workflowText, /npm run probe -- storage-cleanup/);
  assert.match(workflowText, /npm run probe -- kv-cleanup/);
  assert.match(workflowText, /npm run probe -- deployed-cleanup/);
  assert.equal(/storage-cleanup.*\|\|\s*true|kv-cleanup.*\|\|\s*true|deployed-cleanup.*\|\|\s*true/.test(workflowText), false);

  // Workflow dispatch options, boolean include_deployed, consistent inputs.* expressions, and TGCLOUD_ALLOW_DEPLOY
  assert.match(workflowText, /- deployed\b/);
  assert.match(workflowText, /- manage-ratelimit\b/);
  assert.match(workflowText, /include_deployed:\s*\r?\n(?:[ \t]+.*\r?\n)*?[ \t]+default:\s*false\b/);
  assert.match(workflowText, /include_deployed:\s*\r?\n(?:[ \t]+.*\r?\n)*?[ \t]+type:\s*boolean\b/);
  assert.match(workflowText, /inputs\.phase == 'deployed' \|\| \(inputs\.phase == 'all' && inputs\.include_deployed == true\)/);
  assert.match(workflowText, /TGCLOUD_ALLOW_DEPLOY:\s*'1'/);
  assert.equal(/github\.event\.inputs\./.test(workflowText), false, 'All step conditions should consistently use inputs.*');

  // Step ordering: manage-ratelimit must be strictly AFTER sandbox and deployed, and BEFORE cleanup post-steps
  const sandboxIdx = workflowText.indexOf('npm run probe -- sandbox');
  const deployedIdx = workflowText.indexOf('npm run probe -- deployed\n') >= 0
    ? workflowText.indexOf('npm run probe -- deployed\n')
    : workflowText.indexOf('npm run probe -- deployed\r\n');
  const rlIdx = workflowText.indexOf('npm run probe -- manage-ratelimit');
  const sqlitePostIdx = workflowText.indexOf('Ensure SQLite Storage Cleanup Post-Step');
  const kvPostIdx = workflowText.indexOf('Ensure KV Storage Cleanup Post-Step');
  const deployedPostIdx = workflowText.indexOf('Ensure Deployed Probes Cleanup Post-Step');
  assert.ok(
    sandboxIdx > 0 && deployedIdx > sandboxIdx && rlIdx > deployedIdx &&
    sqlitePostIdx > rlIdx && kvPostIdx > sqlitePostIdx && deployedPostIdx > kvPostIdx,
    'Expected step order: sandbox -> deployed -> manage-ratelimit -> SQLite/KV/Deployed cleanup post-steps',
  );

  const dir = await mkdtemp(join(tmpdir(), 'tg-ci-cleanup-'));
  try {
    const reportsSubdir = join(dir, 'reports');
    for (const [idx, label] of [[0, 'storage-state.json'], [1, 'kv-state.json'], [2, 'deployed-state.json']]) {
      const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', matches[idx]], { cwd: dir });
      assert.equal(stdout.trim(), 'no', `Missing ${label} (ENOENT) must report no`);
    }

    await import('node:fs/promises').then(fs => fs.mkdir(reportsSubdir, { recursive: true }));
    for (const [snippet, filename] of [
      [matches[0], 'storage-state.json'],
      [matches[1], 'kv-state.json'],
      [matches[2], 'deployed-state.json'],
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

test('9. Cache eviction piggybacks evictionCheckIndex on fill (never batch 1), advances cadence, preserves freshness, and uses 64/250 batching', async () => {
  // Sub-case A: 4 MiB (64-key) LRU cache detected via piggybacked evictionCheckIndex on batch 2 + untouched binary search
  {
    const dir = await mkdtemp(join(tmpdir(), 'tg-run-cache-lru-'));
    const checkedIndices = [];
    const piggybackedIndices = [];
    const standaloneEvictionIndices = [];
    const fillBatches = [];
    const deleteCounts = [];
    const actionsOrder = [];
    let tailStartIndex = null;
    // Simulate a 4 MiB (64-key) LRU cache: when keysWritten > 64, keys < (keysWritten - 64) are evicted.
    let writtenCount = 0;
    try {
      const report = await runPhase('cache', {
        reportsDir: dir,
        probeAppId: async () => 'app1',
        printProbe: () => {},
        log: () => {},
        env: { TGCLOUD_CACHE_MAX_MIB: '8', TGCLOUD_CACHE_MAX_SECONDS: '60' },
        requestProbe: async (input) => {
          actionsOrder.push(input.action);
          const common = handleCommonBoundaries(input);
          if (common) return common;
          if (input.action === 'canary-write' || input.action === 'canary-delete') return okRpc({ ok: true, deleted: true });
          if (input.action === 'canary-read') return okRpc({ ok: true, hit: true, matches: true });
          if (input.action === 'fill') {
            if (input.keyPrefix === 'b_') {
              fillBatches.push({ startIndex: input.startIndex, count: input.count, evictionCheckIndex: input.evictionCheckIndex });
              writtenCount += input.count;
              let evictionCheck;
              if (input.evictionCheckIndex !== undefined) {
                piggybackedIndices.push(input.evictionCheckIndex);
                checkedIndices.push(input.evictionCheckIndex);
                const oldestLive = Math.max(0, writtenCount - 64);
                const evicted = input.evictionCheckIndex < oldestLive;
                evictionCheck = {
                  index: input.evictionCheckIndex,
                  checked: 1,
                  present: evicted ? 0 : 1,
                  evicted: evicted ? 1 : 0,
                  firstEvictedIndex: evicted ? input.evictionCheckIndex : null,
                };
              }
              return okRpc({
                ok: true,
                written: input.count,
                keyBytesWritten: input.count * 28,
                valueJsonBytesWritten: input.count * input.jsonBytes,
                storageFull: false,
                ...(evictionCheck ? { evictionCheck } : {}),
                error: null,
              });
            }
            return okRpc({ ok: true, written: input.count, keyBytesWritten: input.count * 28, valueJsonBytesWritten: input.count * input.jsonBytes, storageFull: false, error: null });
          }
          if (input.action === 'probe-eviction') {
            for (const idx of input.indices) {
              standaloneEvictionIndices.push(idx);
              checkedIndices.push(idx);
            }
            const oldestLive = Math.max(0, writtenCount - 64);
            const evictedIndices = input.indices.filter(idx => idx < oldestLive);
            return okRpc({
              ok: true,
              checked: input.indices.length,
              present: input.indices.length - evictedIndices.length,
              evicted: evictedIndices.length,
              firstEvictedIndex: evictedIndices.length ? evictedIndices[0] : null,
            });
          }
          if (input.action === 'get-many-payload') {
            if (input.keyPrefix === 'b_') tailStartIndex = input.startIndex;
            return okRpc({ ok: true, requestedKeys: input.count, hits: input.count, totalKeyBytes: 100, totalValueJsonBytes: input.count * 65536, totalCombinedBytes: input.count * 65536 + 100 });
          }
          if (input.action === 'op-limit') {
            return okRpc({ ok: true, op: input.op, attempted: 200, succeeded: 200, rateLimited: false, limitExceeded: false, error: null });
          }
          if (input.action === 'delete-range') {
            if (input.keyPrefix === 'b_' && input.count > 0) deleteCounts.push(input.count);
            return okRpc({ ok: true, deleted: input.count || 1 });
          }
          throw new Error(`Unexpected action: ${input.action}`);
        },
      });

      // Batch 1 must NOT piggyback evictionCheckIndex; Batch 2 piggybacks index 0 (from earlier batch)
      assert.equal(fillBatches.length, 2);
      assert.equal(fillBatches[0].count, 64);
      assert.equal(fillBatches[0].evictionCheckIndex, undefined);
      assert.equal(fillBatches[1].count, 64);
      assert.equal(fillBatches[1].evictionCheckIndex, 0);
      assert.deepEqual(piggybackedIndices, [0]);
      assert.ok(standaloneEvictionIndices.every(idx => idx > 0), 'probe-eviction must only run for post-detection binary search');
      // 128 keys deleted in 1 call (within 250 batch size)
      assert.deepEqual(deleteCounts, [128]);
      // Strict freshness: NO index was ever checked twice across piggybacked checks or binary search!
      assert.equal(new Set(checkedIndices).size, checkedIndices.length, `Duplicate indices checked: ${checkedIndices.join(',')}`);
      assert.equal(report.eviction.checkedFreshOnly, true);
      assert.equal(report.eviction.evictionObserved, true);
      assert.equal(report.eviction.limitConfirmed, true);
      assert.equal(report.eviction.checkpointsRun, 1);
      // Exact surviving capacity = (128 - 64) * 65536 = 4 MiB!
      assert.equal(report.eviction.estimatedCapacityBytes, 64 * 65_536);
      assert.equal(report.eviction.evictionFrontier.survivingKeys, 64);
      // get-many-payload on b_ ran AFTER eviction (tail keys 28..127)
      const lastEvIdx = actionsOrder.lastIndexOf('probe-eviction');
      const firstGmIdx = actionsOrder.indexOf('get-many-payload');
      assert.ok(firstGmIdx > lastEvIdx, 'get-many-payload must run after eviction survey');
      assert.equal(tailStartIndex, 28);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  // Sub-case B: non-evicting 16 MiB survey advances nextCheckBytes past each 4 MiB batch without standalone probe-eviction calls
  {
    const dir = await mkdtemp(join(tmpdir(), 'tg-run-cache-cadence-'));
    const piggybackedIndices = [];
    let standaloneProbeEvictionCalls = 0;
    try {
      const report = await runPhase('cache', {
        reportsDir: dir,
        probeAppId: async () => 'app1',
        printProbe: () => {},
        log: () => {},
        env: { TGCLOUD_CACHE_MAX_MIB: '16', TGCLOUD_CACHE_MAX_SECONDS: '60' },
        requestProbe: async (input) => {
          const common = handleCommonBoundaries(input);
          if (common) return common;
          if (input.action === 'canary-write' || input.action === 'canary-delete') return okRpc({ ok: true, deleted: true });
          if (input.action === 'canary-read') return okRpc({ ok: true, hit: true, matches: true });
          if (input.action === 'fill') {
            let evictionCheck;
            if (input.keyPrefix === 'b_' && input.evictionCheckIndex !== undefined) {
              piggybackedIndices.push(input.evictionCheckIndex);
              evictionCheck = { index: input.evictionCheckIndex, checked: 1, present: 1, evicted: 0, firstEvictedIndex: null };
            }
            return okRpc({
              ok: true,
              written: input.count,
              keyBytesWritten: input.count * 28,
              valueJsonBytesWritten: input.count * input.jsonBytes,
              storageFull: false,
              ...(evictionCheck ? { evictionCheck } : {}),
              error: null,
            });
          }
          if (input.action === 'probe-eviction') {
            standaloneProbeEvictionCalls++;
            return okRpc({ ok: true, checked: 1, present: 1, evicted: 0, firstEvictedIndex: null });
          }
          if (input.action === 'get-many-payload') return okRpc({ ok: true, requestedKeys: input.count, hits: input.count, totalKeyBytes: 100, totalValueJsonBytes: input.count * 65536, totalCombinedBytes: input.count * 65536 + 100 });
          if (input.action === 'op-limit') return okRpc({ ok: true, op: input.op, attempted: 100, succeeded: 100, rateLimited: false, limitExceeded: false, error: null });
          if (input.action === 'delete-range') return okRpc({ ok: true, deleted: input.count || 1 });
          throw new Error(`Unexpected action: ${input.action}`);
        },
      });
      assert.equal(standaloneProbeEvictionCalls, 0);
      assert.deepEqual(piggybackedIndices, [0, 1, 2]);
      assert.equal(report.eviction.checkpointsRun, 3);
      assert.equal(report.eviction.stoppedReason, 'size-cap');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test('10. KV runs 100x16KiB entries probe with RATE_LIMITED retry, 64x32KiB IPC check, get-many-var exact byte search, 64/250 batching, and Phase-3-only elapsedSeconds', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tg-run-kv-full-'));
  const sleeps = [];
  let entriesSmallRetries = 0;
  let rlConsistentCalls = 0;
  let fakeClockMs = 0;
  const mainFillCounts = [];
  const mainDeleteCounts = [];
  try {
    const report = await runPhase('kv', {
      reportsDir: dir,
      probeAppId: async () => 'app1',
      printProbe: () => {},
      log: () => {},
      sleep: async (ms) => { sleeps.push(ms); },
      now: () => fakeClockMs,
      env: { TGCLOUD_KV_MAX_MIB: '8', TGCLOUD_KV_MAX_SECONDS: '30', TGCLOUD_KV_RL_MAX_CALLS: '1000', TGCLOUD_KV_RL_MAX_SECONDS: '15' },
      requestProbe: async (input) => {
        const common = handleCommonBoundaries(input);
        if (common) {
          if (input.action === 'key-size' && input.length === 128) fakeClockMs += 5_000;
          return common;
        }
        if (input.action === 'sentinel-write') {
          fakeClockMs += 1_000;
          return okRpc({ ok: true, keyBytes: 31, valueJsonBytes: 16 });
        }
        if (input.action === 'fill') {
          if (input.keyPrefix === 'e_') fakeClockMs += 2_000;
          else if (input.keyPrefix === 'p_') fakeClockMs += 3_000;
          else if (input.keyPrefix === 's_') {
            mainFillCounts.push(input.count);
            fakeClockMs += 3_000;
          }
          return okRpc({ ok: true, written: input.count, keyBytesWritten: input.count * 28, valueJsonBytesWritten: input.count * input.jsonBytes, storageFull: false, error: null });
        }
        if (input.action === 'entries-page-probe') {
          if (input.subPrefix === 'e_' && entriesSmallRetries === 0) {
            entriesSmallRetries++;
            return okRpc({ ok: false, rateLimited: true, retryAfter: 1, error: { type: 'RATE_LIMITED', parameters: { retry_after: 1 } } });
          }
          if (input.subPrefix === 'e_') {
            return okRpc({ ok: true, requestedLimit: 100, returnedEntries: 64, returnedKeyBytes: 1792, returnedValueJsonBytes: 64 * 16_384, returnedTotalBytes: 64 * 16_384 + 1792, hasCursor: true, rateLimited: false });
          }
          if (input.limit >= 32) {
            return errRpc('Terminated: Wall timer exceeded', { httpStatus: 400, errorType: 'CODE_RUN_FAILED' });
          }
          return okRpc({ ok: true, requestedLimit: input.limit, returnedEntries: input.limit, returnedKeyBytes: input.limit * 28, returnedValueJsonBytes: input.limit * 65_536, returnedTotalBytes: input.limit * 65_564, hasCursor: true, rateLimited: false });
        }
        if (input.action === 'get-many-payload') {
          const valSize = input.keyPrefix === 'p_' ? 32_768 : 65_536;
          if (input.count * valSize >= 2 * 1024 * 1024) {
            return errRpc('Terminated: Wall timer exceeded', { httpStatus: 400, errorType: 'CODE_RUN_FAILED' });
          }
          return okRpc({ ok: true, requestedKeys: input.count, hits: input.count, totalKeyBytes: input.count * 28, totalValueJsonBytes: input.count * valSize, totalCombinedBytes: input.count * (valSize + 28) });
        }
        if (input.action === 'get-many-var') {
          const total = 31 * 65_536 + input.varJsonBytes;
          if (total >= 2_090_000) {
            return errRpc('Terminated: Wall timer exceeded', { httpStatus: 400, errorType: 'CODE_RUN_FAILED' });
          }
          return okRpc({ ok: true, requestedKeys: 32, hits: 32, totalKeyBytes: 900, totalValueJsonBytes: total, totalCombinedBytes: total + 900 });
        }
        if (input.action === 'delete-range') {
          if (input.keyPrefix === 's_' && input.count > 0) {
            mainDeleteCounts.push(input.count);
            fakeClockMs += 20_000;
          }
          return okRpc({ ok: true, deleted: input.count || 1 });
        }
        if (input.action === 'cleanup-prefix') return okRpc({ ok: true, found: 0, deleted: 0, cursor: null, rateLimited: false });
        if (input.action === 'verify-empty') return okRpc({ ok: true, empty: true, remaining: 0, sample: [], rateLimited: false });
        if (input.action === 'rl-setup' || input.action === 'rl-teardown') return okRpc({ ok: true, deleted: true });
        if (input.action === 'ratelimit') {
          fakeClockMs += 5_000;
          if (input.mode === 'consistent') {
            rlConsistentCalls++;
            if (rlConsistentCalls === 1) {
              return okRpc({ ok: true, mode: 'consistent', attempts: input.attempts, succeeded: 500, rateLimited: false, retryAfter: null, stoppedByTimeBudget: false, crossBucket: null, error: null });
            }
            return okRpc({ ok: true, mode: 'consistent', attempts: input.attempts, succeeded: 120, rateLimited: true, retryAfter: 2, stoppedByTimeBudget: false, crossBucket: { list: { ok: true, rateLimited: false } }, error: { type: 'RATE_LIMITED' } });
          }
          if (input.mode === 'list') {
            return okRpc({ ok: true, mode: 'list', attempts: input.attempts, succeeded: input.attempts, rateLimited: false, retryAfter: null, stoppedByTimeBudget: false, crossBucket: null, error: null });
          }
          return okRpc({ ok: true, mode: 'entries', attempts: input.attempts, succeeded: 2, rateLimited: true, retryAfter: 1, stoppedByTimeBudget: false, crossBucket: { consistent: { ok: true, rateLimited: false }, list: { ok: true, rateLimited: false } }, error: { type: 'RATE_LIMITED' } });
        }
        if (input.action === 'op-limit') {
          fakeClockMs += 10_000;
          return okRpc({ ok: true, op: input.op, attempted: 500, succeeded: 500, rateLimited: false, limitExceeded: false, error: null });
        }
        throw new Error(`Unexpected action: ${input.action}`);
      },
    });

    assert.deepEqual(mainFillCounts, [64, 64]);
    assert.deepEqual(mainDeleteCounts, [128]);
    // Phase 3 elapsedSeconds = 1s (sentinel) + 3s + 3s (2 main fills) = 7s (excludes Phase 1/2, cleanup, rateLimits, opLimits!)
    assert.equal(report.storage.elapsedSeconds, 7);
    assert.ok(report.totalPhaseElapsedSeconds > 70, `Expected totalPhaseElapsedSeconds > 70, got ${report.totalPhaseElapsedSeconds}`);
    assert.equal(report.entriesSmallValueProbe.returnedEntries, 64);
    assert.equal(report.entriesSmallValueProbe.truncated, true);
    assert.equal(report.entriesLimitSweep.largestPassingLimit, 31);
    assert.equal(report.entriesLimitSweep.smallestFailingLimit, 32);
    assert.equal(report.ipcByteVsCount.largestPassingKeys, 63);
    assert.equal(report.ipcByteVsCount.smallestFailingKeys, 64);
    assert.equal(report.getManyExactBytes.limitHit, true);
    assert.ok(report.getManyExactBytes.largestPassingValueBytes < 2_090_000);
    assert.equal(report.rateLimits.consistent.invocations, 2);
    assert.equal(report.rateLimits.consistent.succeeded, 620);
    assert.equal(report.rateLimits.consistent.rateLimited, true);
    assert.equal(report.rateLimits.list.succeeded, 1000);
    assert.ok(sleeps.includes(2000), 'Must sleep after entries RATE_LIMITED');
    assert.ok(sleeps.includes(3000), 'Must sleep after consistent retryAfter=2');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('11. Parallel phase is CPU-only while standalone manage-ratelimit runs noop concurrent bursts, rapid waves fallback, and cooldown', async () => {
  // Sub-case A: parallel runs ONLY CPU batches (no noop, no manage-ratelimit.json, no sleep)
  {
    const dir = await mkdtemp(join(tmpdir(), 'tg-run-parallel-only-'));
    const sleeps = [];
    const kinds = new Set();
    try {
      const batches = await runPhase('parallel', {
        reportsDir: dir,
        probeAppId: async () => 'app1',
        printProbe: () => {},
        log: () => {},
        sleep: async (ms) => { sleeps.push(ms); },
        requestProbe: async (input) => {
          kinds.add(input.kind);
          if (input.kind === 'cpu') {
            if (input.concurrency === 16 && input.job === 6) {
              return errRpc('Script execution failed', { httpStatus: 400, errorType: 'CODE_RUN_FAILED' });
            }
            return okRpc({ iterations: 250_000_000, checksum: 2259342271 }, { serverMs: 370 });
          }
          throw new Error(`parallel must only send cpu probes, got: ${JSON.stringify(input)}`);
        },
      });

      assert.deepEqual([...kinds], ['cpu']);
      assert.deepEqual(sleeps, []);
      assert.equal(existsSync(join(dir, 'manage-ratelimit.json')), false);
      assert.ok(Array.isArray(batches));
      const parallelJson = JSON.parse(await readFile(join(dir, 'parallel.json'), 'utf8'));
      const batch16 = parallelJson.find(b => b.concurrency === 16);
      assert.ok(batch16, 'parallel.json must record concurrency 16 batch');
      assert.equal(batch16.results.filter(r => !r.ok).length, 1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  // Sub-case B: standalone manage-ratelimit triggers 429 during concurrent trials + sleeps cooldown
  {
    const dir = await mkdtemp(join(tmpdir(), 'tg-run-manage-rl-'));
    const sleeps = [];
    try {
      const report = await runPhase('manage-ratelimit', {
        reportsDir: dir,
        probeAppId: async () => 'app1',
        printProbe: () => {},
        log: () => {},
        sleep: async (ms) => { sleeps.push(ms); },
        requestProbe: async (input) => {
          assert.equal(input.kind, 'noop');
          if (input.concurrency === 32 && input.job >= 20) {
            return {
              ok: false,
              httpStatus: 429,
              error: 'Too many requests',
              errorType: 'RATE_LIMITED',
              parameters: { retry_after: 4 },
            };
          }
          return okRpc({ ok: true }, { serverMs: 5 });
        },
      });

      assert.equal(report.rateLimited, true);
      assert.equal(report.firstRateLimitConcurrency, 32);
      assert.equal(report.retryAfter, 4);
      assert.equal(report.rapidWaves, null);
      assert.deepEqual(sleeps, [5000]);
      assert.equal(existsSync(join(dir, 'parallel.json')), false);
      const saved = JSON.parse(await readFile(join(dir, 'manage-ratelimit.json'), 'utf8'));
      assert.equal(saved.firstRateLimitConcurrency, 32);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  // Sub-case C: standalone manage-ratelimit escalates to rapid waves of 16 when concurrent bursts up to 64 pass
  {
    const dir = await mkdtemp(join(tmpdir(), 'tg-run-manage-rl-waves-'));
    const sleeps = [];
    try {
      const report = await runPhase('manage-ratelimit', {
        reportsDir: dir,
        probeAppId: async () => 'app1',
        printProbe: () => {},
        log: () => {},
        sleep: async (ms) => { sleeps.push(ms); },
        requestProbe: async (input) => {
          assert.equal(input.kind, 'noop');
          if (input.phase === 'manage-ratelimit-wave' && input.wave === 2 && input.job === 15) {
            return {
              ok: false,
              httpStatus: 429,
              error: 'Too many requests',
              errorType: 'RATE_LIMITED',
              parameters: { retry_after: 2 },
            };
          }
          return okRpc({ ok: true }, { serverMs: 2 });
        },
      });

      assert.equal(report.rateLimited, true);
      assert.equal(report.firstRateLimitConcurrency, null);
      assert.equal(report.concurrentTrials.length, 6);
      assert.equal(report.rapidWaves.wavesRun, 2);
      assert.equal(report.rapidWaves.http429Count, 1);
      assert.deepEqual(sleeps, [3000]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test('12. Storage & sqlite phases run pre-probe accounting, early-stop SQLite boundary sweeps, and 1-row allRows binary search', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tg-run-sqlite-'));
  const calls = [];
  try {
    const state = await runPhase('storage', {
      reportsDir: dir,
      probeAppId: async () => 'app1',
      printProbe: () => {},
      log: () => {},
      requestProbe: async (input) => {
        calls.push(input);
        if (input.kind === 'sql-accounting') {
          return okRpc({ ok: true, tableCount: 2, indexCount: 1, totalRows: 5, totalApproxDataBytes: 512, allExact: true, tables: [] });
        }
        if (input.kind === 'sql-limits' && input.action === 'variables') {
          return input.count <= 999
            ? okRpc({ ok: true, count: input.count })
            : okRpc({ ok: false, count: input.count, error: { message: 'too many SQL variables' } });
        }
        if (input.kind === 'sql-limits' && input.action === 'all-bytes') {
          return input.rows <= 31
            ? okRpc({ ok: true, rowsReturned: input.rows, totalPayloadBytes: input.rows * input.cellBytes })
            : errRpc('Terminated: Wall timer exceeded', { httpStatus: 400, errorType: 'CODE_RUN_FAILED' });
        }
        if (input.kind === 'sql-limits' && input.action === 'all-rows') {
          return input.rows <= 25_000
            ? okRpc({ ok: true, rowsReturned: input.rows })
            : errRpc('Terminated: CPU timer exceeded', { httpStatus: 400, errorType: 'CODE_RUN_FAILED' });
        }
        if (input.kind === 'sql-limits' && (input.action === 'cell-size-expr' || input.action === 'cell-size-table')) {
          return input.bytes <= 16 * 1024 * 1024
            ? okRpc({ ok: true, measuredBytes: input.bytes })
            : okRpc({ ok: false, error: { message: 'string or blob too big' } });
        }
        if (input.kind === 'storage' && input.action === 'create') return okRpc({ created: input.table });
        if (input.kind === 'storage' && input.action === 'fill') {
          return errRpc('Sqlite query failed (commit) [13] database or disk is full', { httpStatus: 400 });
        }
        if (input.kind === 'storage' && input.action === 'status') return okRpc({ rows: 16, payloadBytes: 1048576 });
        if (input.kind === 'storage' && input.action === 'drop') return okRpc({ dropped: input.table });
        if (input.kind === 'sql' && input.query === 'tables') return okRpc([]);
        throw new Error(`Unexpected storage input: ${JSON.stringify(input)}`);
      },
    });

    assert.equal(state.cleaned, true);
    assert.equal(state.preExistingDb.totalApproxDataBytes, 512);
    const sqliteReport = JSON.parse(await readFile(join(dir, 'sqlite-limits.json'), 'utf8'));
    assert.equal(sqliteReport.variables.largestPassingCount, 999);
    assert.equal(sqliteReport.variables.smallestFailingCount, 1000);
    assert.equal(sqliteReport.allBytes.largestPassingRows, 31);
    assert.equal(sqliteReport.allBytes.smallestFailingRows, 32);
    assert.equal(sqliteReport.allBytes.wallTimerExceeded, true);
    // Exact 1-row precision on allRows
    assert.equal(sqliteReport.allRows.largestPassingRows, 25_000);
    assert.equal(sqliteReport.allRows.smallestFailingRows, 25_001);
    assert.equal(sqliteReport.cellSizeTable.blob.largestPassingBytes, 16 * 1024 * 1024);
    // Early-stop check: all-bytes must NOT have tested 64 or 128 rows after failing at 32!
    const allBytesRowsTested = calls.filter(c => c.kind === 'sql-limits' && c.action === 'all-bytes' && c.mode === 'blob').map(c => c.rows);
    assert.equal(allBytesRowsTested.includes(64), false);
    assert.equal(allBytesRowsTested.includes(128), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('13. Sandbox phase and buffer-limit discover separate Wall timer from fetch rejections and discover exact ArrayBuffer & Wasm ceilings', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tg-run-sandbox-'));
  try {
    const sandbox = await runPhase('sandbox', {
      reportsDir: dir,
      probeAppId: async () => 'app1',
      printProbe: () => {},
      log: () => {},
      requestProbe: async (input, opts = {}) => {
        if (input.kind === 'wall-clock' && input.mode === 'sdk-io') {
          if (input.allowFrozenToWallLimit) {
            return errRpc('Terminated: Wall timer exceeded', { httpStatus: 400, errorType: 'CODE_RUN_FAILED' });
          }
          return okRpc({ ok: true, calls: 400, clockAdvanced: true, clockFrozenAcrossAwait: false, stoppedReason: 'time-budget' }, { serverMs: 1510 });
        }
        if (input.kind === 'wall-clock' && input.mode === 'fetch-delay') {
          if (input.url.endsWith('/delay/2')) return okRpc({ ok: true, status: 200, elapsedMs: 2010, clockAdvanced: true }, { serverMs: 2015 });
          return errRpc('Terminated: Wall timer exceeded', { httpStatus: 400, errorType: 'CODE_RUN_FAILED' });
        }
        if (input.kind === 'echo-size') {
          return input.payload.length <= 1_048_576
            ? okRpc({ ok: true, payloadChars: input.payload.length })
            : errRpc('Payload too large', { httpStatus: 413 });
        }
        if (opts.customSource) {
          return opts.customSource.length <= 524_288
            ? okRpc({ ok: true })
            : errRpc('Source too large', { httpStatus: 413 });
        }
        if (input.kind === 'return-size') {
          return input.bytes <= 2_097_152
            ? okRpc({ d: 'ok' })
            : errRpc('Terminated: Wall timer exceeded', { httpStatus: 400, errorType: 'CODE_RUN_FAILED' });
        }
        if (input.kind === 'console-probe') {
          if (input.mode === 'single-line') {
            const truncated = input.chars > 4096;
            return okRpc({ ok: true }, {
              logStats: { count: 1, truncatedCount: truncated ? 1 : 0, totalChars: Math.min(input.chars, 4096), totalUtf8Bytes: Math.min(input.chars, 4096), firstEntry: { truncated, chars: Math.min(input.chars, 4096) } },
            });
          }
          if (input.mode === 'entry-count') {
            const cap = Math.min(input.count, 500);
            return okRpc({ ok: true }, { logStats: { count: cap, truncatedCount: 0, totalChars: cap * 4, totalUtf8Bytes: cap * 4 } });
          }
          return okRpc({ ok: true }, { logStats: { count: input.count, truncatedCount: 0, totalChars: input.count * input.lineChars, totalUtf8Bytes: input.count * input.lineChars } });
        }
        if (input.kind === 'fetch-probe' && input.action === 'ssrf-check') {
          return okRpc({ ok: true, results: [{ url: 'http://127.0.0.1/', blocked: true, error: { message: 'Blocked' } }] });
        }
        if (input.kind === 'fetch-probe' && input.action === 'single') {
          if (input.url.includes('/redirect/21')) {
            return okRpc({ ok: false, platformRejection: true, httpStatus: null, error: { message: 'Too many redirects' } });
          }
          if (input.method === 'POST' && input.bodyBytes >= 2 * 1024 * 1024) {
            return okRpc({ ok: false, platformRejection: false, httpStatus: 413, error: null });
          }
          return okRpc({ ok: true, platformRejection: false, httpStatus: 200 });
        }
        if (input.kind === 'fetch-probe' && input.action === 'burst') {
          if (input.count >= 50) {
            return errRpc('Terminated: Wall timer exceeded', { httpStatus: 400, errorType: 'CODE_RUN_FAILED' });
          }
          return okRpc({ ok: true, attempted: input.count, succeeded: input.count, platformErrorCount: 0, httpStatusCounts: { '200': input.count } });
        }
        throw new Error(`Unexpected sandbox input: ${JSON.stringify(input)}`);
      },
    });

    assert.equal(sandbox.wallClock.limitConfirmed, true);
    assert.equal(sandbox.manageRunPayloads.argsSize.limitConfirmed, true);
    assert.equal(sandbox.manageRunPayloads.sourcesSize.limitConfirmed, true);
    assert.equal(sandbox.manageRunPayloads.returnSize.wallTimerExceeded, true);
    assert.equal(sandbox.consoleLogs.singleLine.truncatedAtChars, 4096);
    assert.equal(sandbox.consoleLogs.entryCount.maxCapturedEntries, 500);
    assert.equal(sandbox.outboundFetch.redirects.largestPassingHops, 20);
    assert.equal(sandbox.outboundFetch.redirects.failOutcomeClass, 'platform_rejection');
    assert.equal(sandbox.outboundFetch.burst.largestCleanBurst, 20);
    assert.equal(sandbox.outboundFetch.burst.failOutcomeClass, 'wall_timer_exceeded');
    assert.equal(sandbox.outboundFetch.requestBody.failOutcomeClass, 'upstream_http_error');
    assert.equal(sandbox.outboundFetch.requestBody.failHttpStatus, 413);

    // Also test buffer-limit.mjs discoverBuffers()
    const bufReport = await discoverBuffers({
      reportsDir: dir,
      probeAppId: async () => 'app1',
      log: () => {},
      requestProbe: async (input) => {
        if (input.kind === 'binary') {
          return input.bytes <= 127 * 1024 * 1024
            ? okRpc({ totalBytes: input.bytes, count: 1 })
            : errRpc('Terminated: Memory limit exceeded', { httpStatus: 400, errorType: 'CODE_RUN_FAILED' });
        }
        if (input.kind === 'wasm-memory') {
          return input.pages <= 2032
            ? okRpc({ ok: true, available: true, actualByteLength: input.pages * 65_536, verifiedPages: input.pages * 16 })
            : errRpc('Terminated: Memory limit exceeded', { httpStatus: 400, errorType: 'CODE_RUN_FAILED' });
        }
        throw new Error(`Unexpected buffer discover input: ${JSON.stringify(input)}`);
      },
    });
    assert.equal(bufReport.arrayBuffer.edges.largestPassingBytes, 127 * 1024 * 1024);
    assert.equal(bufReport.arrayBuffer.fill.largestPassingBytes, 127 * 1024 * 1024);
    assert.equal(bufReport.wasmMemory.largestPassingPages, 2032);
    assert.equal(bufReport.wasmMemory.smallestFailingPages, 2033);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('14. Sandbox outboundFetch.requestBody escalates to 50 MiB, binary-searches platform_rejection at 1 MiB, and classifies memory_limit_exceeded', async () => {
  const MiB = 1024 * 1024;
  function makeBaseSandboxHandler(onPost) {
    return async (input, opts = {}) => {
      if (input.kind === 'wall-clock' && input.mode === 'sdk-io') {
        return input.allowFrozenToWallLimit
          ? errRpc('Terminated: Wall timer exceeded', { httpStatus: 400, errorType: 'CODE_RUN_FAILED' })
          : okRpc({ ok: true, calls: 200, clockAdvanced: true, clockFrozenAcrossAwait: false, stoppedReason: 'time-budget' }, { serverMs: 1505 });
      }
      if (input.kind === 'wall-clock' && input.mode === 'fetch-delay') {
        return errRpc('Upstream skipped', { httpStatus: 502 });
      }
      if (input.kind === 'echo-size') return okRpc({ ok: true });
      if (opts.customSource) return okRpc({ ok: true });
      if (input.kind === 'return-size') return okRpc({ d: 'ok' });
      if (input.kind === 'console-probe') {
        return okRpc({ ok: true }, { logStats: { count: 1, truncatedCount: 0, totalChars: 10, totalUtf8Bytes: 10, firstEntry: { truncated: false, chars: 10 } } });
      }
      if (input.kind === 'fetch-probe' && input.action === 'ssrf-check') return okRpc({ ok: true, results: [] });
      if (input.kind === 'fetch-probe' && input.action === 'burst') return okRpc({ ok: true, attempted: input.count, succeeded: input.count, platformErrorCount: 0, httpStatusCounts: { '200': input.count } });
      if (input.kind === 'fetch-probe' && input.action === 'single') {
        if (input.method === 'POST') return onPost(input.bodyBytes);
        return okRpc({ ok: true, platformRejection: false, httpStatus: 200 });
      }
      throw new Error(`Unexpected sandbox input: ${JSON.stringify(input)}`);
    };
  }

  // Sub-case A: platform_rejection at 30 MiB triggers 1 MiB binary search resolving exact 25 MiB vs 26 MiB
  {
    const dir = await mkdtemp(join(tmpdir(), 'tg-run-fetch-plat-'));
    try {
      const report = await runPhase('sandbox', {
        reportsDir: dir,
        probeAppId: async () => 'app1',
        printProbe: () => {},
        log: () => {},
        requestProbe: makeBaseSandboxHandler((bodyBytes) =>
          bodyBytes <= 25 * MiB
            ? okRpc({ ok: true, platformRejection: false, httpStatus: 200 })
            : okRpc({ ok: false, platformRejection: true, httpStatus: null, error: { name: 'TypeError', message: 'Request body too large' } })),
      });
      const rb = report.outboundFetch.requestBody;
      assert.equal(rb.largestPassingBytes, 25 * MiB);
      assert.equal(rb.smallestFailingBytes, 26 * MiB);
      assert.equal(rb.failOutcomeClass, 'platform_rejection');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  // Sub-case B: full escalation up to 50 MiB passes all 10 steps
  {
    const dir = await mkdtemp(join(tmpdir(), 'tg-run-fetch-50m-'));
    try {
      const report = await runPhase('sandbox', {
        reportsDir: dir,
        probeAppId: async () => 'app1',
        printProbe: () => {},
        log: () => {},
        requestProbe: makeBaseSandboxHandler(() => okRpc({ ok: true, platformRejection: false, httpStatus: 200 })),
      });
      const rb = report.outboundFetch.requestBody;
      assert.equal(rb.largestPassingBytes, 50 * MiB);
      assert.equal(rb.smallestFailingBytes, null);
      assert.deepEqual(
        rb.runs.map(r => r.bodyBytes),
        [64 * 1024, 512 * 1024, MiB, 2 * MiB, 5 * MiB, 10 * MiB, 20 * MiB, 30 * MiB, 40 * MiB, 50 * MiB],
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  // Sub-case C: top-level isolate RAM OOM at 40 MiB -> memory_limit_exceeded (NOT platform_rejection, NO binary search)
  {
    const dir = await mkdtemp(join(tmpdir(), 'tg-run-fetch-oom-'));
    try {
      const report = await runPhase('sandbox', {
        reportsDir: dir,
        probeAppId: async () => 'app1',
        printProbe: () => {},
        log: () => {},
        requestProbe: makeBaseSandboxHandler((bodyBytes) =>
          bodyBytes < 40 * MiB
            ? okRpc({ ok: true, platformRejection: false, httpStatus: 200 })
            : errRpc('Terminated: Memory limit exceeded', { httpStatus: 400, errorType: 'CODE_RUN_FAILED' })),
      });
      const rb = report.outboundFetch.requestBody;
      assert.equal(rb.largestPassingBytes, 30 * MiB);
      assert.equal(rb.smallestFailingBytes, 40 * MiB);
      assert.equal(rb.failOutcomeClass, 'memory_limit_exceeded');
      assert.equal(rb.runs.length, 9, 'memory_limit_exceeded must not run binary search');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  // Sub-case D: in-isolate caught RangeError Array buffer allocation failed -> also memory_limit_exceeded
  {
    const dir = await mkdtemp(join(tmpdir(), 'tg-run-fetch-inner-oom-'));
    try {
      const report = await runPhase('sandbox', {
        reportsDir: dir,
        probeAppId: async () => 'app1',
        printProbe: () => {},
        log: () => {},
        requestProbe: makeBaseSandboxHandler((bodyBytes) =>
          bodyBytes < 20 * MiB
            ? okRpc({ ok: true, platformRejection: false, httpStatus: 200 })
            : okRpc({ ok: false, platformRejection: true, httpStatus: null, error: { name: 'RangeError', message: 'Array buffer allocation failed' } })),
      });
      const rb = report.outboundFetch.requestBody;
      assert.equal(rb.largestPassingBytes, 10 * MiB);
      assert.equal(rb.smallestFailingBytes, 20 * MiB);
      assert.equal(rb.failOutcomeClass, 'memory_limit_exceeded');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test('15. Phase 2 deployed and deployed-cleanup delegation forward injected options, preserve Date.now() default, and fail loudly on invalid state', async () => {
  // Sub-case A: TGCLOUD_ALLOW_DEPLOY=1 gate blocks before any RPC calls
  {
    const dir = await mkdtemp(join(tmpdir(), 'tg-run-dep-gate-'));
    let rpcCalled = false;
    try {
      await assert.rejects(
        () => runPhase('deployed', {
          reportsDir: dir,
          env: {},
          probeAppId: async () => { rpcCalled = true; return 'app1'; },
          requestGetState: async () => { rpcCalled = true; return okRpc({}); },
        }),
        /TGCLOUD_ALLOW_DEPLOY=1/,
      );
      assert.equal(rpcCalled, false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  // Sub-case B: deployed forwards tempDir & RPCs, preserves Date.now() default (not 1970 performance.now()), and cleans up in finally
  {
    const dir = await mkdtemp(join(tmpdir(), 'tg-run-dep-fwd-'));
    const backupDir = await mkdtemp(join(tmpdir(), 'tg-run-dep-tmp-'));
    let getStateCalls = 0;
    let deployCalls = 0;
    const logs = [];
    try {
      const cloud = {
        revision: 7,
        canonical_modules: { 'handlers/message': 'export default () => {};' },
        static: null,
        schedules: {},
      };
      await assert.rejects(
        () => runPhase('deployed', {
          reportsDir: dir,
          tempDir: backupDir,
          env: { TGCLOUD_ALLOW_DEPLOY: '1' },
          probeAppId: async () => 'app1',
          printProbe: () => {},
          log: (m) => logs.push(m),
          sleep: async () => {},
          requestGetState: async () => {
            getStateCalls++;
            return okRpc({ ...cloud, canonical_modules: { ...cloud.canonical_modules } });
          },
          requestBatchDeploy: async () => {
            deployCalls++;
            if (deployCalls === 1) return errRpc('Simulated deploy reject', { httpStatus: 400 });
            cloud.revision++;
            return okRpc({ revision: cloud.revision });
          },
          requestProbe: async () => okRpc({ ok: true, found: 0, deleted: 0, cursor: null, empty: true, remaining: 0, sample: [], rateLimited: false }),
        }),
        /Failed to deploy tasks\/probeWorker/,
      );

      assert.ok(getStateCalls >= 1);
      assert.ok(deployCalls >= 1);
      const state = JSON.parse(await readFile(join(dir, 'deployed-state.json'), 'utf8'));
      assert.equal(state.cleaned, true);
      assert.ok(state.backupPath && state.backupPath.startsWith(backupDir), `Expected backup inside injected tempDir, got ${state.backupPath}`);
      // Verify Date.now() default was preserved (not 1970-01-01 from performance.now())
      const year = new Date(state.startedAt).getUTCFullYear();
      assert.ok(year >= 2025, `Expected real epoch year >= 2025 in deployed-state.json, got ${state.startedAt}`);
      assert.ok(logs.some(line => line.includes('tasks/probeWorker')));
    } finally {
      await rm(dir, { recursive: true, force: true });
      await rm(backupDir, { recursive: true, force: true });
    }
  }

  // Sub-case C: deployed-cleanup succeeds cleanly when missing, recovers uncleaned state, forwards explicit now, and THROWS on malformed JSON
  {
    const dir = await mkdtemp(join(tmpdir(), 'tg-run-dep-clean-'));
    const backupDir = await mkdtemp(join(tmpdir(), 'tg-run-dep-clean-tmp-'));
    try {
      const missingRes = await runPhase('deployed-cleanup', {
        reportsDir: dir,
        probeAppId: async () => 'app1',
        log: () => {},
      });
      assert.equal(missingRes.cleaned, true);
      assert.equal(missingRes.reason, 'no-state-file');

      // Create an uncleaned deployed-state.json using explicit injected now() and verify deployed-cleanup recovers it
      const fixedEpochMs = Date.UTC(2026, 9, 15, 12, 0, 0);
      const cloud = {
        revision: 2,
        canonical_modules: { 'handlers/message': 'export default () => {};' },
        static: null,
        schedules: {},
      };
      await assert.rejects(
        () => runPhase('deployed', {
          reportsDir: dir,
          tempDir: backupDir,
          env: { TGCLOUD_ALLOW_DEPLOY: '1' },
          now: () => fixedEpochMs,
          probeAppId: async () => 'app1',
          printProbe: () => {},
          log: () => {},
          sleep: async () => {},
          requestGetState: async () => okRpc({ ...cloud, canonical_modules: { ...cloud.canonical_modules } }),
          requestBatchDeploy: async () => errRpc('Simulated outage', { httpStatus: 503 }),
          requestProbe: async () => okRpc({ ok: true, found: 0, deleted: 0, cursor: null, empty: true, remaining: 0, sample: [], rateLimited: false }),
        }),
        /Failed to deploy tasks\/probeWorker/,
      );
      const uncleanedState = JSON.parse(await readFile(join(dir, 'deployed-state.json'), 'utf8'));
      assert.equal(uncleanedState.cleaned, false);
      assert.equal(uncleanedState.startedAt, '2026-10-15T12:00:00.000Z');

      // Recover via standalone deployed-cleanup
      const recoverRes = await runPhase('deployed-cleanup', {
        reportsDir: dir,
        tempDir: backupDir,
        now: () => fixedEpochMs + 5_000,
        probeAppId: async () => 'app1',
        log: () => {},
        sleep: async () => {},
        requestGetState: async () => okRpc({ ...cloud, canonical_modules: { ...cloud.canonical_modules } }),
        requestBatchDeploy: async () => okRpc({ revision: 3 }),
        requestProbe: async () => okRpc({ ok: true, found: 0, deleted: 0, cursor: null, empty: true, remaining: 0, sample: [], rateLimited: false }),
      });
      assert.equal(recoverRes.cleaned, true);
      assert.equal(JSON.parse(await readFile(join(dir, 'deployed-state.json'), 'utf8')).cleaned, true);

      // Combined cleanup with ONLY deployed-state.json present (already cleaned -> succeeds without throwing)
      const combinedOnlyDeployed = await runPhase('cleanup', {
        reportsDir: dir,
        probeAppId: async () => 'app1',
        log: () => {},
      });
      assert.equal(combinedOnlyDeployed.storageState, null);
      assert.equal(combinedOnlyDeployed.kvState, null);
      assert.equal(combinedOnlyDeployed.deployedState.cleaned, true);

      // Malformed JSON must throw loudly
      await writeFile(join(dir, 'deployed-state.json'), '{not-valid-json');
      await assert.rejects(
        () => runPhase('deployed-cleanup', {
          reportsDir: dir,
          probeAppId: async () => 'app1',
          log: () => {},
        }),
        /Unexpected|JSON|Malformed|not confirmed/i,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
      await rm(backupDir, { recursive: true, force: true });
    }
  }
});
