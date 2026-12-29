import {
  requestProbe as defaultRequestProbe,
  requestTasksStatus as defaultRequestTasksStatus,
  printProbe as defaultPrintProbe,
  probeAppId as defaultProbeAppId,
} from './rpc.mjs';
import { getInstalledCliVersion } from './cli-version.mjs';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const cliVersion = getInstalledCliVersion();
const MAX_RETRY_SLEEP_SECONDS = 65;

function memoryFailure(result) {
  if (result.ok) return false;
  if (!/memory|heap|allocation|array.?buffer/i.test(`${result.errorType} ${result.error}`)) {
    throw new Error(`Failure is not a confirmed memory boundary: ${result.error}`);
  }
  return true;
}

function storageFull(result) {
  return /Sqlite database size limit exceeded|\[13\] database or disk is full/.test(result.error ?? '');
}

function shouldHalveBatch(result) {
  if (result.ok) return false;
  const text = `${result.errorType ?? ''} ${result.error ?? ''}`;
  if (/CPU timer exceeded/i.test(text)) return true;
  if (/TimeoutError|AbortError|timed out|fetch failed|ETIMEDOUT|ECONNRESET/i.test(text)) return true;
  if (Number.isFinite(result.httpStatus) && result.httpStatus >= 500) return true;
  if (result.httpStatus === 413 || /payload|too large|body.*limit/i.test(text)) return true;
  return false;
}

function okValue(res) {
  return res && res.ok === true && res.value !== undefined ? res.value : null;
}

function extractProbeError(res) {
  if (!res) return null;
  if (res.ok && res.value?.error) return res.value.error;
  if (!res.ok) {
    return {
      message: res.error ?? 'Unknown probe error',
      type: res.errorType ?? null,
      code: res.errorCode ?? null,
      httpStatus: res.httpStatus ?? null,
      parameters: res.parameters ?? null,
      ...(res.value !== undefined ? { rawValue: res.value } : {}),
      ...(res.rawResponse !== undefined ? { rawResponse: res.rawResponse } : {}),
      ...(res.rawEnvelope !== undefined ? { rawEnvelope: res.rawEnvelope } : {}),
    };
  }
  return null;
}

function parseRetryAfterSeconds(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function clampedRetrySleepSeconds(value, fallbackSeconds = 5) {
  const parsed = parseRetryAfterSeconds(value);
  const seconds = parsed === null ? fallbackSeconds : parsed;
  return Math.min(Math.ceil(seconds) + 1, MAX_RETRY_SLEEP_SECONDS);
}

async function readJsonIfExists(filePath) {
  try {
    return JSON.parse(await readFile(filePath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function writeJson(filePath, data) {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    await writeFile(tmpPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
    await rename(tmpPath, filePath);
  } catch (error) {
    await unlink(tmpPath).catch(() => {});
    throw error;
  }
}

export async function runPhase(
  phase = 'metadata',
  {
    args = [],
    reportsDir = 'reports',
    requestProbe = defaultRequestProbe,
    requestTasksStatus = defaultRequestTasksStatus,
    probeAppId = defaultProbeAppId,
    printProbe = defaultPrintProbe,
    log = (line) => console.log(line),
    sleep = (ms) => delay(ms),
    now = () => performance.now(),
    env = process.env,
  } = {},
) {
  const storageStatePath = path.join(reportsDir, 'storage-state.json');
  const kvStatePath = path.join(reportsDir, 'kv-state.json');
  const reportPath = (filename) => path.join(reportsDir, filename);

  async function cleanupStorage(state) {
    assert.equal(state.appId, await probeAppId(), 'Storage probe belongs to another bot');
    const dropped = await requestProbe({ kind: 'storage', action: 'drop', table: state.table });
    printProbe(dropped);
    const tables = await requestProbe({ kind: 'sql', query: 'tables' });
    printProbe(tables);
    state.cleaned = Boolean(
      dropped.ok &&
      tables.ok &&
      Array.isArray(tables.value) &&
      !tables.value.some(row => row?.name === state.table),
    );
    await writeJson(storageStatePath, state);
    assert.ok(state.cleaned, 'Probe table cleanup was not confirmed');
  }

  async function deleteRangeAdaptive(kind, prefix, keyPrefix, totalKeys, extraSuffixes = []) {
    const batchSizes = [50, 25, 10, 5, 1];
    let sizeIdx = 0;
    let cursor = 0;
    let totalDeleted = 0;

    while (cursor < totalKeys) {
      const count = Math.min(batchSizes[sizeIdx], totalKeys - cursor);
      const res = await requestProbe({
        kind,
        action: 'delete-range',
        prefix,
        keyPrefix,
        startIndex: cursor,
        count,
      });
      printProbe(res);
      if (res.ok && res.value?.ok) {
        totalDeleted += res.value.deleted ?? 0;
        cursor += count;
      } else if (shouldHalveBatch(res) && sizeIdx < batchSizes.length - 1) {
        sizeIdx++;
      } else {
        throw new Error(
          `Failed deleting ${kind} ${keyPrefix} range at ${cursor}: ` +
          `${res.value?.error?.message ?? res.error ?? 'unknown error'}`,
        );
      }
    }

    if (extraSuffixes.length > 0) {
      const extraRes = await requestProbe({
        kind,
        action: 'delete-range',
        prefix,
        keyPrefix,
        startIndex: 0,
        count: 0,
        extraSuffixes,
      });
      printProbe(extraRes);
      if (extraRes.ok && extraRes.value?.ok) {
        totalDeleted += extraRes.value.deleted ?? 0;
      }
    }

    return totalDeleted;
  }

  async function cleanupKv(state) {
    assert.equal(state.appId, await probeAppId(), 'KV probe belongs to another bot');
    const mainCount = Math.max(state.keysWritten ?? 0, state.highWaterMainKeys ?? 0);
    const refinedCount = Math.max(state.refinedKeysWritten ?? 0, state.highWaterRefinedKeys ?? 0);

    if (mainCount > 0 || state.sentinelCreated) {
      await deleteRangeAdaptive(
        'kv',
        state.prefix,
        's_',
        mainCount,
        state.sentinelCreated ? ['s_small'] : [],
      );
    }
    if (refinedCount > 0) {
      await deleteRangeAdaptive('kv', state.prefix, 'r_', refinedCount);
    }

    // Sweep any remaining keys under the probe prefix (e.g. from ambiguous batches).
    const sweepLimits = [100, 50, 25, 10, 5, 1];
    let sweepLimitIdx = 0;
    for (let sweep = 0; sweep < 50; sweep++) {
      const res = await requestProbe({
        kind: 'kv',
        action: 'cleanup-prefix',
        prefix: state.prefix,
        limit: sweepLimits[sweepLimitIdx],
      });
      printProbe(res);
      if (res.ok && res.value?.rateLimited) {
        const waitSec = clampedRetrySleepSeconds(res.value.retryAfter, 5);
        await sleep(waitSec * 1000);
        continue;
      }
      if (shouldHalveBatch(res) && sweepLimitIdx < sweepLimits.length - 1) {
        sweepLimitIdx++;
        continue;
      }
      if (!res.ok || !res.value?.ok) {
        throw new Error(`KV prefix sweep failed: ${res.value?.error?.message ?? res.error ?? 'unknown error'}`);
      }
      if (res.value.found === 0 || res.value.cursor == null) break;
    }

    let verified = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      const res = await requestProbe({ kind: 'kv', action: 'verify-empty', prefix: state.prefix });
      printProbe(res);
      if (res.ok && res.value?.rateLimited) {
        const waitSec = clampedRetrySleepSeconds(res.value.retryAfter, 5);
        await sleep(waitSec * 1000);
        continue;
      }
      verified = res;
      break;
    }

    state.cleaned = Boolean(verified?.ok && verified.value?.ok && verified.value?.empty === true);
    state.cleanedAt = state.cleaned ? new Date().toISOString() : null;
    await writeJson(kvStatePath, state);
    assert.ok(state.cleaned, 'KV probe key cleanup was not confirmed empty');
  }

  async function probeStoreBoundaries(kind, prefix) {
    // 1. Key length boundary
    const key128 = await requestProbe({ kind, action: 'key-size', prefix, length: 128 });
    printProbe(key128);
    const key129 = await requestProbe({ kind, action: 'key-size', prefix, length: 129 });
    printProbe(key129);
    const keySize = {
      passed128: Boolean(key128.ok && key128.value?.ok),
      passed129: Boolean(key129.ok && key129.value?.ok),
      error129: extractProbeError(key129),
    };

    // 2. Value size ASCII binary search + multi-byte UTF-8 vs UTF-16 test
    let low = 0;
    let high = null;
    let highError = null;
    for (const jsonBytes of [1024, 16_384, 64_000, 65_536, 131_072]) {
      const res = await requestProbe({ kind, action: 'value-size', prefix, jsonBytes, encoding: 'ascii' });
      printProbe(res);
      if (res.ok && res.value?.ok) {
        low = jsonBytes;
      } else {
        high = jsonBytes;
        highError = extractProbeError(res);
        break;
      }
    }
    if (low > 0 && high !== null) {
      while (high - low > 1) {
        const mid = low + Math.floor((high - low) / 2);
        const res = await requestProbe({ kind, action: 'value-size', prefix, jsonBytes: mid, encoding: 'ascii' });
        printProbe(res);
        if (res.ok && res.value?.ok) {
          low = mid;
        } else {
          high = mid;
          highError = extractProbeError(res);
        }
      }
    }

    let encodingCheck = null;
    if (low >= 16 && high !== null) {
      const utf8AtMax = await requestProbe({ kind, action: 'value-size', prefix, jsonBytes: low, encoding: 'utf8' });
      printProbe(utf8AtMax);
      const utf8OverMax = await requestProbe({ kind, action: 'value-size', prefix, jsonBytes: low + 1, encoding: 'utf8' });
      printProbe(utf8OverMax);

      let unit = 'inconclusive';
      let utf16AtMax = null;
      let utf16OverMax = null;
      if (utf8AtMax.ok && utf8AtMax.value?.ok && utf8OverMax.ok && !utf8OverMax.value?.ok) {
        unit = 'utf8-bytes';
      } else if (utf8OverMax.ok && utf8OverMax.value?.ok) {
        utf16AtMax = await requestProbe({ kind, action: 'value-size', prefix, jsonBytes: low, encoding: 'utf16' });
        printProbe(utf16AtMax);
        utf16OverMax = await requestProbe({ kind, action: 'value-size', prefix, jsonBytes: low + 1, encoding: 'utf16' });
        printProbe(utf16OverMax);
        if (utf16AtMax.ok && utf16AtMax.value?.ok && utf16OverMax.ok && !utf16OverMax.value?.ok) {
          unit = 'utf16-code-units';
        }
      }
      encodingCheck = {
        unit,
        utf8AtMax: okValue(utf8AtMax) ?? { ok: false, error: extractProbeError(utf8AtMax) },
        utf8OverMax: okValue(utf8OverMax) ?? { ok: false, error: extractProbeError(utf8OverMax) },
        utf16AtMax: utf16AtMax ? (okValue(utf16AtMax) ?? { ok: false, error: extractProbeError(utf16AtMax) }) : null,
        utf16OverMax: utf16OverMax ? (okValue(utf16OverMax) ?? { ok: false, error: extractProbeError(utf16OverMax) }) : null,
      };
    }

    // 3. TTL boundary
    const ttl0 = await requestProbe({ kind, action: 'ttl', prefix, ttl: 0 });
    printProbe(ttl0);
    const ttlMax = await requestProbe({ kind, action: 'ttl', prefix, ttl: 2_592_000 });
    printProbe(ttlMax);
    const ttlOver = await requestProbe({ kind, action: 'ttl', prefix, ttl: 2_592_001 });
    printProbe(ttlOver);

    // 4. getMany key-count boundary
    const gm100 = await requestProbe({ kind, action: 'get-many', prefix, count: 100 });
    printProbe(gm100);
    const gm101 = await requestProbe({ kind, action: 'get-many', prefix, count: 101 });
    printProbe(gm101);

    // 5. Functional ops verification
    const ops = await requestProbe({ kind, action: 'ops', prefix });
    printProbe(ops);

    return {
      keySize,
      valueSize: {
        largestPassingAsciiBytes: low,
        smallestFailingAsciiBytes: high,
        errorAtFailure: highError,
        encodingCheck,
      },
      ttl: {
        passed0: Boolean(ttl0.ok && ttl0.value?.ok),
        error0: extractProbeError(ttl0),
        passed2592000: Boolean(ttlMax.ok && ttlMax.value?.ok),
        passed2592001: Boolean(ttlOver.ok && ttlOver.value?.ok),
        error2592001: extractProbeError(ttlOver),
      },
      getManyCount: {
        passed100: Boolean(gm100.ok && gm100.value?.ok),
        passed101: Boolean(gm101.ok && gm101.value?.ok),
        error101: extractProbeError(gm101),
      },
      ops: okValue(ops) ?? { ok: false, error: extractProbeError(ops) },
    };
  }

  async function probeGetManyPayload(kind, prefix, keyPrefix, availableKeys) {
    const maxCount = Math.min(100, availableKeys);
    if (maxCount <= 0) return null;
    const full = await requestProbe({ kind, action: 'get-many-payload', prefix, keyPrefix, startIndex: 0, count: maxCount });
    printProbe(full);
    if (full.ok && full.value?.ok) {
      return {
        limitHit: false,
        maxTestedKeys: maxCount,
        largestPassingKeys: maxCount,
        largestPassingHits: full.value.hits ?? 0,
        largestPassingCombinedBytes: full.value.totalCombinedBytes ?? 0,
        largestPassingValueBytes: full.value.totalValueJsonBytes ?? 0,
        smallestFailingKeys: null,
        error: null,
      };
    }
    let low = 0;
    let high = maxCount;
    let best = null;
    let lastError = extractProbeError(full);
    while (high - low > 1) {
      const mid = low + Math.floor((high - low) / 2);
      const res = await requestProbe({ kind, action: 'get-many-payload', prefix, keyPrefix, startIndex: 0, count: mid });
      printProbe(res);
      if (res.ok && res.value?.ok) {
        low = mid;
        best = res.value;
      } else {
        high = mid;
        lastError = extractProbeError(res);
      }
    }
    return {
      limitHit: true,
      maxTestedKeys: maxCount,
      largestPassingKeys: low,
      largestPassingHits: best?.hits ?? 0,
      largestPassingCombinedBytes: best?.totalCombinedBytes ?? 0,
      largestPassingValueBytes: best?.totalValueJsonBytes ?? 0,
      smallestFailingKeys: high,
      error: lastError,
    };
  }

  if (phase === 'metadata') {
    printProbe(await requestProbe({ kind: 'metadata' }));
    printProbe(await requestProbe({ kind: 'sql', query: 'tables' }));
    printProbe(await requestProbe({ kind: 'transaction-check' }));
    return;
  }

  if (phase === 'single') {
    if (!args[0]) throw new Error('Pass a JSON probe input');
    const result = await requestProbe(JSON.parse(args[0]));
    printProbe(result);
    return result;
  }

  if (phase === 'memory') {
    const summaries = [];
    for (const kind of ['buffer', 'heap']) {
      let low = 0;
      let high = null;
      for (const mib of [4, 8, 16, 32, 64, 128, 256, 512, 1024]) {
        if (kind === 'heap' && mib > 512) break;
        const result = await requestProbe({ kind, mib });
        printProbe(result);
        if (memoryFailure(result)) { high = mib; break; }
        low = mib;
      }
      if (high !== null) {
        while (high - low > 1) {
          const mib = Math.floor((high + low) / 2);
          const result = await requestProbe({ kind, mib });
          printProbe(result);
          if (memoryFailure(result)) high = mib;
          else low = mib;
        }
      }
      const summary = { kind, largestSuccessfulMiB: low, smallestFailedMiB: high };
      summaries.push(summary);
      log(JSON.stringify(summary));
    }
    return summaries;
  }

  if (phase === 'cpu') {
    const results = [];
    for (const iterations of [10_000_000, 100_000_000, 500_000_000, 1_000_000_000,
      2_000_000_000, 4_000_000_000, 8_000_000_000, 16_000_000_000, 30_000_000_000]) {
      const result = await requestProbe({ kind: 'cpu', iterations, phase: 'boundary' });
      printProbe(result);
      results.push(result);
      await writeJson(reportPath('cpu-boundary.json'), results);
      if (!result.ok) break;
      assert.equal(result.value?.iterations, iterations);
    }
    return results;
  }

  if (phase === 'parallel') {
    const batches = [];
    for (const concurrency of [1, 2, 4, 8, 16]) {
      for (let trial = 1; trial <= 3; trial++) {
        const started = now();
        const results = await Promise.all(Array.from({ length: concurrency }, (_, job) =>
          requestProbe({ kind: 'cpu', iterations: 250_000_000, phase: 'parallel', concurrency, trial, job },
            { retryRateLimit: false })));
        const batch = { concurrency, trial, wallMs: now() - started, results };
        batches.push(batch);
        await writeJson(reportPath('parallel.json'), batches);
        log(JSON.stringify({ concurrency, trial, wallMs: batch.wallMs,
          serverMs: results.map(result => result.serverMs), errors: results.filter(result => !result.ok) }));
        assert.ok(results.every(result => result.ok), 'A concurrent invocation failed');
        assert.ok(results.every(result => result.value?.checksum === results[0].value?.checksum));
      }
    }
    return batches;
  }

  if (phase === 'confirm') {
    for (let trial = 1; trial <= 3; trial++) {
      for (const mib of [127, 128]) printProbe(await requestProbe({ kind: 'heap', mib, trial }));
      for (const iterations of [1_000_000_000, 4_000_000_000]) {
        printProbe(await requestProbe({ kind: 'cpu', iterations, phase: 'confirm', trial }));
      }
    }
    return;
  }

  if (phase === 'storage-cleanup') {
    const storageState = await readJsonIfExists(storageStatePath);
    if (!storageState) throw new Error(`No storage state file found at ${storageStatePath}`);
    await cleanupStorage(storageState);
    return storageState;
  }

  if (phase === 'kv-cleanup') {
    const kvState = await readJsonIfExists(kvStatePath);
    if (!kvState) throw new Error(`No KV state file found at ${kvStatePath}`);
    await cleanupKv(kvState);
    return kvState;
  }

  if (phase === 'cleanup') {
    const storageState = await readJsonIfExists(storageStatePath);
    const kvState = await readJsonIfExists(kvStatePath);
    if (!storageState && !kvState) {
      throw new Error('No storage-state.json or kv-state.json found to clean up');
    }
    const errors = [];
    if (storageState && !storageState.cleaned) {
      try {
        await cleanupStorage(storageState);
      } catch (error) {
        errors.push(error);
      }
    }
    if (kvState && !kvState.cleaned) {
      try {
        await cleanupKv(kvState);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, errors.map(e => e.message).join('; '));
    return { storageState, kvState };
  }

  if (phase === 'storage') {
    await mkdir(reportsDir, { recursive: true });
    const previous = await readJsonIfExists(storageStatePath);
    if (previous && !previous.cleaned) throw new Error('Unfinished storage probe; clean its recorded table first');
    const state = {
      table: '__tg_probe_' + randomBytes(6).toString('hex'),
      appId: await probeAppId(),
      cliVersion,
      created: false,
      cleaned: false,
    };
    await writeJson(storageStatePath, state);
    const input = { kind: 'storage', table: state.table };
    const created = await requestProbe({ ...input, action: 'create' });
    printProbe(created);
    if (!created.ok) throw new Error('Could not create the probe table');
    state.created = true;
    state.appId = created.appId ?? state.appId;
    await writeJson(storageStatePath, state);
    let storedMiB = 0;
    try {
      storageGrowth: for (const targetMiB of [1, 4, 16, 32, 64, 128, 256, 512]) {
        while (storedMiB < targetMiB) {
          const mib = Math.min(8, targetMiB - storedMiB);
          const result = await requestProbe({ ...input, action: 'fill', mib });
          printProbe(result);
          if (!result.ok) {
            state.firstFailure = result;
            await writeJson(storageStatePath, state);
            if (!storageFull(result)) {
              throw new Error(`Storage failed for another reason: ${result.error}`);
            }
            const status = await requestProbe({ ...input, action: 'status' });
            printProbe(status);
            assert.ok(status.ok, 'Could not inspect data after a rejected insert');
            state.maximumPayloadBytes = status.value.payloadBytes;
            for (const blocks of [16, 1]) {
              for (let step = 0; step < 16; step++) {
                const refined = await requestProbe({ ...input, action: 'fill', blocks });
                printProbe(refined);
                if (!refined.ok) {
                  if (!storageFull(refined)) {
                    throw new Error(`Storage refinement failed: ${refined.error}`);
                  }
                  state.smallestRejectedAppendBytes = blocks * 65536;
                  break;
                }
                assert.ok(refined.value.payloadBytes > state.maximumPayloadBytes);
                state.maximumPayloadBytes = refined.value.payloadBytes;
              }
            }
            state.storedMiB = state.maximumPayloadBytes / 1048576;
            const finalStatus = await requestProbe({ ...input, action: 'status' });
            printProbe(finalStatus);
            assert.ok(finalStatus.ok);
            assert.equal(finalStatus.value.payloadBytes, state.maximumPayloadBytes);
            log(JSON.stringify({ maximumPayloadBytes: state.maximumPayloadBytes,
              smallestRejectedAppendBytes: state.smallestRejectedAppendBytes }));
            break storageGrowth;
          }
          storedMiB += mib;
          assert.equal(result.value.payloadBytes, storedMiB * 1024 * 1024);
          assert.equal(result.value.rows, storedMiB * 16);
          state.storedMiB = storedMiB;
          await writeJson(storageStatePath, state);
        }
        log(JSON.stringify({ storageVerifiedMiB: storedMiB }));
      }
    } finally {
      await cleanupStorage(state);
    }
    return state;
  }

  if (phase === 'cache') {
    const appId = await probeAppId();
    const prefix = `__tg_probe_${randomBytes(6).toString('hex')}:`;
    const boundaries = await probeStoreBoundaries('cache', prefix);

    // Cross-invocation persistence canary before eviction survey
    const nonce = randomBytes(6).toString('hex');
    const ttlSeconds = 300;
    const canaryWrite = await requestProbe({ kind: 'cache', action: 'canary-write', prefix, nonce, ttl: ttlSeconds });
    printProbe(canaryWrite);
    let canaryHits = 0;
    let canaryMatches = 0;
    for (let i = 0; i < 3; i++) {
      const read = await requestProbe({ kind: 'cache', action: 'canary-read', prefix, nonce });
      printProbe(read);
      if (read.ok && read.value?.hit) canaryHits++;
      if (read.ok && read.value?.matches) canaryMatches++;
    }
    const canaryDelete = await requestProbe({ kind: 'cache', action: 'canary-delete', prefix });
    printProbe(canaryDelete);
    const canaryWriteOk = Boolean(canaryWrite.ok && canaryWrite.value?.ok);
    const canary = {
      attempts: 3,
      writeOk: canaryWriteOk,
      hits: canaryHits,
      matches: canaryMatches,
      persistent: Boolean(canaryWriteOk && canaryMatches === 3),
    };

    // Bounded eviction survey & getMany total response payload cap
    const maxMiB = Math.max(1, Number(env.TGCLOUD_CACHE_MAX_MIB) || 16);
    const maxSeconds = Math.min(
      Math.max(10, Number(env.TGCLOUD_CACHE_MAX_SECONDS) || 120),
      Math.floor(ttlSeconds / 2) - 1,
    );
    const valueBytes = Math.max(16, Math.min(boundaries.valueSize.largestPassingAsciiBytes || 65_536, 65_536));
    const targetBytes = maxMiB * 1024 * 1024;
    let keysWritten = 0;
    let highWaterKeys = 0;
    let totalKeyBytes = 0;
    let totalValueJsonBytes = 0;
    let keysPerCall = 16;
    let nextCheckBytes = 1024 * 1024;
    let getManyPayload = null;
    let evictionObserved = false;
    let evictionAtBytes = null;
    let evictionSample = null;
    let stoppedReason = null;
    let surveyError = null;
    const surveyStart = now();

    try {
      while (totalValueJsonBytes < targetBytes) {
        if ((now() - surveyStart) / 1000 >= maxSeconds) {
          stoppedReason = 'time-cap';
          break;
        }
        // Track speculative upper bound before RPC so mid-flight throws still get cleaned up.
        highWaterKeys = Math.max(highWaterKeys, keysWritten + keysPerCall);
        const res = await requestProbe({
          kind: 'cache',
          action: 'fill',
          prefix,
          keyPrefix: 'b_',
          startIndex: keysWritten,
          count: keysPerCall,
          jsonBytes: valueBytes,
          ttl: ttlSeconds,
        });
        printProbe(res);
        if (shouldHalveBatch(res)) {
          if (keysPerCall > 1) {
            keysPerCall = Math.max(1, Math.floor(keysPerCall / 2));
            continue;
          }
          stoppedReason = 'error';
          surveyError = extractProbeError(res);
          break;
        }
        const fillVal = okValue(res);
        if (!fillVal || !fillVal.ok) {
          const partial = fillVal?.written ?? 0;
          keysWritten += partial;
          highWaterKeys = Math.max(highWaterKeys, keysWritten);
          totalKeyBytes += fillVal?.keyBytesWritten ?? 0;
          totalValueJsonBytes += fillVal?.valueJsonBytesWritten ?? 0;
          stoppedReason = 'error';
          surveyError = extractProbeError(res);
          break;
        }
        keysWritten += fillVal.written ?? 0;
        highWaterKeys = Math.max(highWaterKeys, keysWritten);
        totalKeyBytes += fillVal.keyBytesWritten ?? 0;
        totalValueJsonBytes += fillVal.valueJsonBytesWritten ?? 0;

        if (keysWritten >= 100 && !getManyPayload) {
          getManyPayload = await probeGetManyPayload('cache', prefix, 'b_', keysWritten);
        }

        if (totalValueJsonBytes >= nextCheckBytes) {
          nextCheckBytes += 1024 * 1024;
          const sampleIndices = [...new Set([0, 1, 2, 3, Math.floor(keysWritten / 4), Math.floor(keysWritten / 2)])]
            .filter(idx => idx < keysWritten);
          const ev = await requestProbe({ kind: 'cache', action: 'probe-eviction', prefix, indices: sampleIndices });
          printProbe(ev);
          if (ev.ok && ev.value?.evicted > 0) {
            evictionObserved = true;
            evictionAtBytes = totalValueJsonBytes;
            evictionSample = ev.value;
            stoppedReason = 'eviction';
            break;
          }
        }
      }

      if (!getManyPayload && keysWritten > 0) {
        getManyPayload = await probeGetManyPayload('cache', prefix, 'b_', keysWritten);
      }
      if (!stoppedReason) stoppedReason = 'size-cap';
    } finally {
      if (highWaterKeys > 0) {
        await deleteRangeAdaptive('cache', prefix, 'b_', highWaterKeys, ['canary']);
      }
    }

    const report = {
      cliVersion,
      measuredAt: new Date().toISOString(),
      appId,
      prefix,
      boundaries,
      canary,
      getManyPayload,
      eviction: {
        limitConfirmed: Boolean(evictionObserved && canary.persistent),
        evictionObserved,
        inconclusiveDueToCanary: !canary.persistent,
        stoppedReason,
        maxMiBCap: maxMiB,
        maxSecondsCap: maxSeconds,
        ttlSeconds,
        elapsedSeconds: Number(((now() - surveyStart) / 1000).toFixed(2)),
        keysWritten,
        totalKeyBytes,
        totalValueJsonBytes,
        totalCombinedBytes: totalKeyBytes + totalValueJsonBytes,
        evictionAtBytes,
        evictionSample,
        error: surveyError,
      },
    };
    await writeJson(reportPath('cache-limits.json'), report);
    log(JSON.stringify(report));
    return report;
  }

  if (phase === 'kv') {
    await mkdir(reportsDir, { recursive: true });
    const previous = await readJsonIfExists(kvStatePath);
    if (previous && !previous.cleaned) {
      throw new Error('Unfinished KV probe; clean its recorded prefix first via: npm run probe -- kv-cleanup');
    }
    const appId = await probeAppId();
    const prefix = `__tg_probe_${randomBytes(6).toString('hex')}:`;
    const boundaries = await probeStoreBoundaries('kv', prefix);

    // KV-specific list & entries count limits
    const list1000 = await requestProbe({ kind: 'kv', action: 'list-limit', prefix, limit: 1000 });
    printProbe(list1000);
    const list1001 = await requestProbe({ kind: 'kv', action: 'list-limit', prefix, limit: 1001 });
    printProbe(list1001);
    const entries100 = await requestProbe({ kind: 'kv', action: 'entries-limit', prefix, limit: 100 });
    printProbe(entries100);
    const entries101 = await requestProbe({ kind: 'kv', action: 'entries-limit', prefix, limit: 101 });
    printProbe(entries101);
    boundaries.listLimit = {
      passed1000: Boolean(list1000.ok && list1000.value?.ok),
      passed1001: Boolean(list1001.ok && list1001.value?.ok),
      error1001: extractProbeError(list1001),
    };
    boundaries.entriesLimit = {
      passed100: Boolean(entries100.ok && entries100.value?.ok),
      passed101: Boolean(entries101.ok && entries101.value?.ok),
      error101: extractProbeError(entries101),
    };

    // Write-ahead crash recovery state BEFORE sentinel or first fill batch
    const ttlSeconds = 3600;
    const maxMiB = Math.max(1, Number(env.TGCLOUD_KV_MAX_MIB) || 128);
    const maxSeconds = Math.min(
      Math.max(10, Number(env.TGCLOUD_KV_MAX_SECONDS) || 600),
      Math.floor(ttlSeconds / 2) - 1,
    );
    // Floor at 32 bytes to satisfy both fill (>= 16) and overwrite-full (>= 32) in runtime.js.
    const valueBytes = Math.max(32, Math.min(boundaries.valueSize.largestPassingAsciiBytes || 65_536, 65_536));
    const targetBytes = maxMiB * 1024 * 1024;
    const state = {
      prefix,
      appId,
      cliVersion,
      startedAt: new Date().toISOString(),
      ttlSeconds,
      sentinelCreated: false,
      keysWritten: 0,
      highWaterMainKeys: 0,
      refinedKeysWritten: 0,
      highWaterRefinedKeys: 0,
      totalKeyBytes: 0,
      totalValueJsonBytes: 0,
      ambiguousBatches: 0,
      cleaned: false,
    };
    await writeJson(kvStatePath, state);

    let keysPerCall = 16;
    let pageAndGetManyProbed = false;
    let entriesPageProbe = null;
    let getManyPayload = null;
    let overwriteFull = null;
    let stoppedReason = null;
    let limitConfirmed = false;
    let firstFailure = null;
    const fillStart = now();

    try {
      const sentinel = await requestProbe({ kind: 'kv', action: 'sentinel-write', prefix, ttl: ttlSeconds });
      printProbe(sentinel);
      if (sentinel.ok && sentinel.value?.ok) {
        state.sentinelCreated = true;
        state.totalKeyBytes += sentinel.value.keyBytes ?? 0;
        state.totalValueJsonBytes += sentinel.value.valueJsonBytes ?? 0;
        await writeJson(kvStatePath, state);
      }

      while (state.totalValueJsonBytes < targetBytes) {
        if ((now() - fillStart) / 1000 >= maxSeconds) {
          stoppedReason = 'time-cap';
          break;
        }
        // Record speculative high-water mark before RPC for crash/throw cleanup only;
        // confirmed accounting (keysWritten, totalKeyBytes, totalValueJsonBytes) updates only on confirmed results.
        state.highWaterMainKeys = Math.max(state.highWaterMainKeys, state.keysWritten + keysPerCall);
        await writeJson(kvStatePath, state);

        const res = await requestProbe({
          kind: 'kv',
          action: 'fill',
          prefix,
          keyPrefix: 's_',
          startIndex: state.keysWritten,
          count: keysPerCall,
          jsonBytes: valueBytes,
          ttl: ttlSeconds,
        });
        printProbe(res);
        if (shouldHalveBatch(res)) {
          state.ambiguousBatches++;
          await writeJson(kvStatePath, state);
          if (keysPerCall > 1) {
            keysPerCall = Math.max(1, Math.floor(keysPerCall / 2));
            continue;
          }
          stoppedReason = 'error';
          firstFailure = extractProbeError(res);
          break;
        }

        const fillVal = okValue(res);
        const written = fillVal?.written ?? 0;
        state.keysWritten += written;
        state.highWaterMainKeys = Math.max(state.highWaterMainKeys, state.keysWritten);
        state.totalKeyBytes += fillVal?.keyBytesWritten ?? 0;
        state.totalValueJsonBytes += fillVal?.valueJsonBytesWritten ?? 0;
        await writeJson(kvStatePath, state);

        if (fillVal?.storageFull) {
          stoppedReason = 'kv_storage';
          limitConfirmed = true;
          firstFailure = fillVal.error ?? extractProbeError(res);

          // Refine boundary with 1 KiB keys
          for (let step = 0; step < 16; step++) {
            if ((now() - fillStart) / 1000 >= maxSeconds) break;
            state.highWaterRefinedKeys = Math.max(state.highWaterRefinedKeys, state.refinedKeysWritten + 4);
            await writeJson(kvStatePath, state);

            const ref = await requestProbe({
              kind: 'kv',
              action: 'fill',
              prefix,
              keyPrefix: 'r_',
              startIndex: state.refinedKeysWritten,
              count: 4,
              jsonBytes: 1024,
              ttl: ttlSeconds,
            });
            printProbe(ref);
            const refVal = okValue(ref);
            const refWritten = refVal?.written ?? 0;
            state.refinedKeysWritten += refWritten;
            state.highWaterRefinedKeys = Math.max(state.highWaterRefinedKeys, state.refinedKeysWritten);
            state.totalKeyBytes += refVal?.keyBytesWritten ?? 0;
            state.totalValueJsonBytes += refVal?.valueJsonBytesWritten ?? 0;
            await writeJson(kvStatePath, state);
            if (!refVal || !refVal.ok) break;
          }
          break;
        }

        if (!fillVal || !fillVal.ok) {
          stoppedReason = 'error';
          firstFailure = extractProbeError(res);
          break;
        }

        if (state.keysWritten >= 100 && !pageAndGetManyProbed) {
          const ep = await requestProbe({ kind: 'kv', action: 'entries-page-probe', prefix, limit: 100 });
          printProbe(ep);
          const epVal = okValue(ep);
          entriesPageProbe = epVal
            ? { ...epVal, totalStoredKeysAtProbe: state.keysWritten + (state.sentinelCreated ? 1 : 0) }
            : { ok: false, error: extractProbeError(ep) };
          getManyPayload = await probeGetManyPayload('kv', prefix, 's_', state.keysWritten);
          pageAndGetManyProbed = true;
        }
      }

      if (!stoppedReason) stoppedReason = 'size-cap';

      // Ensure entries-page-probe and get-many-payload run even if kv_storage hit before 100 keys
      if (!pageAndGetManyProbed && state.keysWritten > 0) {
        const ep = await requestProbe({ kind: 'kv', action: 'entries-page-probe', prefix, limit: 100 });
        printProbe(ep);
        const epVal = okValue(ep);
        entriesPageProbe = epVal
          ? {
            ...epVal,
            totalStoredKeysAtProbe: state.keysWritten + state.refinedKeysWritten + (state.sentinelCreated ? 1 : 0),
          }
          : { ok: false, error: extractProbeError(ep) };
        getManyPayload = await probeGetManyPayload('kv', prefix, 's_', state.keysWritten);
        pageAndGetManyProbed = true;
      }

      // Full-store overwrite test while KV is at capacity (guarded on populated keys + sentinel)
      if (stoppedReason === 'kv_storage' && state.keysWritten > 0 && state.sentinelCreated) {
        const ow = await requestProbe({ kind: 'kv', action: 'overwrite-full', prefix, valueBytes, ttl: ttlSeconds });
        printProbe(ow);
        overwriteFull = okValue(ow) ?? { ok: false, error: extractProbeError(ow) };
      }
    } finally {
      await cleanupKv(state);
    }

    // Rate-limit & cross-bucket tests run strictly AFTER cleanup & verify-empty
    const rateLimits = {};
    const rlSetup = await requestProbe({ kind: 'kv', action: 'rl-setup', prefix, ttl: 120 });
    printProbe(rlSetup);
    let skipReasonRetryAfter = null;
    try {
      const modes = ['consistent', 'list', 'entries'];
      for (let i = 0; i < modes.length; i++) {
        const mode = modes[i];
        if (skipReasonRetryAfter !== null) {
          rateLimits[mode] = { skippedDueToLongRetryAfter: true, observedRetryAfter: skipReasonRetryAfter };
          continue;
        }
        const res = await requestProbe({ kind: 'kv', action: 'ratelimit', prefix, mode, attempts: 100, budgetMs: 15_000 });
        printProbe(res);
        const rlVal = okValue(res);
        rateLimits[mode] = rlVal ?? { ok: false, error: extractProbeError(res) };

        if (i < modes.length - 1 && rlVal?.rateLimited) {
          const ra = parseRetryAfterSeconds(rlVal.retryAfter);
          if (ra !== null) {
            const sleepSec = Math.ceil(ra) + 1;
            if (sleepSec > MAX_RETRY_SLEEP_SECONDS) {
              skipReasonRetryAfter = ra;
            } else {
              log(JSON.stringify({ waitingForKvRateLimitResetSeconds: sleepSec, afterMode: mode }));
              await sleep(sleepSec * 1000);
            }
          }
        }
      }
    } finally {
      const rlTeardown = await requestProbe({ kind: 'kv', action: 'rl-teardown', prefix });
      printProbe(rlTeardown);
    }

    const totalKeysStored = state.keysWritten + state.refinedKeysWritten + (state.sentinelCreated ? 1 : 0);
    const report = {
      cliVersion,
      measuredAt: new Date().toISOString(),
      appId,
      prefix,
      boundaries,
      entriesPageProbe,
      getManyPayload,
      storage: {
        limitConfirmed,
        stoppedReason,
        maxMiBCap: maxMiB,
        maxSecondsCap: maxSeconds,
        ttlSeconds,
        elapsedSeconds: Number(((now() - fillStart) / 1000).toFixed(2)),
        valueBytesUsed: valueBytes,
        keysWritten: totalKeysStored,
        mainKeysWritten: state.keysWritten,
        refinedKeysWritten: state.refinedKeysWritten,
        sentinelCreated: state.sentinelCreated,
        totalKeyBytes: state.totalKeyBytes,
        totalValueJsonBytes: state.totalValueJsonBytes,
        totalCombinedBytes: state.totalKeyBytes + state.totalValueJsonBytes,
        ambiguousBatches: state.ambiguousBatches,
        firstFailure,
        overwriteFull,
        cleaned: state.cleaned,
      },
      rateLimits,
    };
    await writeJson(reportPath('kv-limits.json'), report);
    log(JSON.stringify(report));
    return report;
  }

  if (phase === 'tasks') {
    const appId = await probeAppId();
    const manageTasks = await requestTasksStatus();
    printProbe(manageTasks);

    // 1. Run tasks.enqueue validation probes via endpoints/capacityProbe (independent of tasks/* /manage/run support)
    const fakeTaskName = `__tg_probe_nonexistent_${randomBytes(6).toString('hex')}`;
    const validationRes = await requestProbe({ kind: 'tasks', action: 'validation', fakeTaskName });
    printProbe(validationRes);

    // 2. Payload size probe against fakeTaskName — binary-search only if a size error triggers BEFORE TASK_NOT_FOUND
    const maxPayloadTest = 1_048_576;
    const largePayloadRes = await requestProbe({ kind: 'tasks', action: 'payload-size', fakeTaskName, jsonBytes: maxPayloadTest });
    printProbe(largePayloadRes);

    let payloadSize;
    const largeVal = okValue(largePayloadRes);
    const errType = largeVal?.error?.type ?? largePayloadRes.errorType;
    if (errType === 'TASK_NOT_FOUND') {
      payloadSize = {
        maskedByTaskNotFound: true,
        testedBytes: maxPayloadTest,
        error: extractProbeError(largePayloadRes),
        note: 'TASK_NOT_FOUND short-circuited validation before payload size; cannot measure payload ceiling deploy-free.',
      };
    } else {
      // Size or validation error fired before TASK_NOT_FOUND — binary-search exact boundary!
      const isTaskNotFound = (r) => r.ok && r.value?.error?.type === 'TASK_NOT_FOUND';
      let low = 0;
      let high = maxPayloadTest;
      let sizeError = extractProbeError(largePayloadRes);
      for (const candidate of [1024, 16_384, 65_536, 262_144]) {
        const r = await requestProbe({ kind: 'tasks', action: 'payload-size', fakeTaskName, jsonBytes: candidate });
        printProbe(r);
        if (isTaskNotFound(r)) low = candidate;
        else {
          high = candidate;
          sizeError = extractProbeError(r);
          break;
        }
      }
      if (low > 0) {
        while (high - low > 1) {
          const mid = low + Math.floor((high - low) / 2);
          const r = await requestProbe({ kind: 'tasks', action: 'payload-size', fakeTaskName, jsonBytes: mid });
          printProbe(r);
          if (isTaskNotFound(r)) low = mid;
          else {
            high = mid;
            sizeError = extractProbeError(r);
          }
        }
      }
      payloadSize = {
        maskedByTaskNotFound: false,
        largestAcceptedBeforeTaskNotFoundBytes: low,
        smallestRejectedBytes: high,
        error: sizeError,
      };
    }

    // 3. Independently test tasks/capacityProbe via /manage/run (bypasses queue; deploy-free)
    const nowSec = Math.floor(Date.now() / 1000);
    const taskRunOpts = {
      moduleName: 'tasks/capacityProbe',
      ctx: { task: { name: 'capacityProbe', enqueued_at: nowSec, run_at: nowSec } },
    };
    const contextRes = await requestProbe({ kind: 'tasks', action: 'context' }, taskRunOpts);
    printProbe(contextRes);

    const taskContext = {
      executionMode: '/manage/run (deploy-free; bypasses task queue)',
      directRunSupported: Boolean(contextRes.ok),
      context: okValue(contextRes),
      error: contextRes.ok ? null : contextRes.error,
      errorDetails: contextRes.ok ? null : extractProbeError(contextRes),
      heap: null,
      cpu: null,
    };

    if (contextRes.ok) {
      // Targeted JS heap comparison under tasks/capacityProbe
      let heapLow = 0;
      let heapHigh = null;
      let heapError = null;
      try {
        const probe127 = await requestProbe({ kind: 'heap', mib: 127 }, taskRunOpts);
        printProbe(probe127);
        if (probe127.ok) {
          heapLow = 127;
          for (const mib of [128, 256, 512]) {
            const r = await requestProbe({ kind: 'heap', mib }, taskRunOpts);
            printProbe(r);
            if (memoryFailure(r)) {
              heapHigh = mib;
              heapError = r.error;
              break;
            }
            heapLow = mib;
          }
        } else if (memoryFailure(probe127)) {
          heapHigh = 127;
          heapError = probe127.error;
          for (const mib of [4, 16, 32, 64]) {
            const r = await requestProbe({ kind: 'heap', mib }, taskRunOpts);
            printProbe(r);
            if (memoryFailure(r)) {
              heapHigh = mib;
              heapError = r.error;
              break;
            }
            heapLow = mib;
          }
        }
        if (heapHigh !== null) {
          while (heapHigh - heapLow > 1) {
            const mid = Math.floor((heapHigh + heapLow) / 2);
            const r = await requestProbe({ kind: 'heap', mib: mid }, taskRunOpts);
            printProbe(r);
            if (memoryFailure(r)) {
              heapHigh = mid;
              heapError = r.error;
            } else {
              heapLow = mid;
            }
          }
        }
      } catch (error) {
        heapError = error.message;
      }
      taskContext.heap = {
        largestSuccessfulMiB: heapLow,
        smallestFailedMiB: heapHigh,
        limitConfirmed: heapHigh !== null,
        error: heapError,
      };

      // CPU boundary under tasks/capacityProbe with higher 120s RPC timeout
      const cpuSteps = [1_000_000_000, 2_000_000_000, 4_000_000_000, 8_000_000_000, 16_000_000_000, 30_000_000_000];
      const cpuResults = [];
      let cpuLimitConfirmed = false;
      let cpuTerminationMs = null;
      let cpuFailedIterations = null;
      let cpuError = null;
      let largestSuccessfulIterations = 0;
      let largestSuccessfulServerMs = null;

      for (const iterations of cpuSteps) {
        const r = await requestProbe(
          { kind: 'cpu', iterations, phase: 'tasks-boundary' },
          { ...taskRunOpts, timeoutMs: 120_000 },
        );
        printProbe(r);
        cpuResults.push({
          iterations,
          ok: r.ok,
          serverMs: r.serverMs ?? null,
          roundTripMs: r.roundTripMs ?? null,
          error: r.error ?? null,
          errorType: r.errorType ?? null,
          httpStatus: r.httpStatus ?? null,
        });
        if (!r.ok) {
          cpuLimitConfirmed = /CPU timer exceeded/i.test(r.error || '');
          cpuTerminationMs = r.serverMs ?? null;
          cpuFailedIterations = iterations;
          cpuError = r.error ?? null;
          break;
        }
        largestSuccessfulIterations = iterations;
        largestSuccessfulServerMs = r.serverMs ?? null;
      }
      taskContext.cpu = {
        limitConfirmed: cpuLimitConfirmed,
        terminationMs: cpuTerminationMs,
        failedIterations: cpuFailedIterations,
        largestSuccessfulIterations,
        largestSuccessfulServerMs,
        error: cpuError,
        runs: cpuResults,
      };
    }

    const report = {
      cliVersion,
      measuredAt: new Date().toISOString(),
      appId,
      executionCaveat:
        'tasks/capacityProbe CPU and heap limits are measured via /manage/run (deploy-free; bypasses the task queue). ' +
        'Live queued task execution limits, queue depth, task concurrency, 10-enqueue/run enforcement, and schedule caps require a deployed task and remain unmeasured.',
      manageTasks: {
        ok: manageTasks.ok,
        httpStatus: manageTasks.httpStatus ?? null,
        value: manageTasks.value ?? null,
        error: manageTasks.error ?? null,
        errorType: manageTasks.errorType ?? null,
        errorCode: manageTasks.errorCode ?? null,
        parameters: manageTasks.parameters ?? null,
        ...(manageTasks.rawResponse !== undefined ? { rawResponse: manageTasks.rawResponse } : {}),
        ...(manageTasks.rawEnvelope !== undefined ? { rawEnvelope: manageTasks.rawEnvelope } : {}),
      },
      validation: okValue(validationRes) ?? { ok: false, error: extractProbeError(validationRes) },
      payloadSize,
      taskContext,
    };
    await writeJson(reportPath('tasks-limits.json'), report);
    log(JSON.stringify(report));
    return report;
  }

  throw new Error(
    'Expected metadata, single, memory, cpu, parallel, confirm, storage, storage-cleanup, cache, kv, kv-cleanup, tasks or cleanup',
  );
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    const selfPath = realpathSync(fileURLToPath(import.meta.url));
    const entryPath = realpathSync(process.argv[1]);
    if (process.platform === 'win32') {
      return selfPath.toLowerCase() === entryPath.toLowerCase();
    }
    return selfPath === entryPath;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  await runPhase(process.argv[2] || 'metadata', { args: process.argv.slice(3) });
}
