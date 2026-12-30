import {
  requestProbe as defaultRequestProbe,
  requestTasksStatus as defaultRequestTasksStatus,
  requestGetState as defaultRequestGetState,
  requestBatchDeploy as defaultRequestBatchDeploy,
  requestPrepareStatic as defaultRequestPrepareStatic,
  requestUploadStaticBlob as defaultRequestUploadStaticBlob,
  printProbe as defaultPrintProbe,
  probeAppId as defaultProbeAppId,
} from './rpc.mjs';
import { runDeployedPhase, cleanupDeployedPhase } from './features/deployed/index.mjs';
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
  if (/(?:CPU|Wall) timer exceeded/i.test(text)) return true;
  if (/TimeoutError|AbortError|timed out|fetch failed|ETIMEDOUT|ECONNRESET/i.test(text)) return true;
  if (Number.isFinite(result.httpStatus) && result.httpStatus >= 500) return true;
  if (result.httpStatus === 413 || /payload|too large|body.*limit/i.test(text)) return true;
  return false;
}

function isWallTimerError(result) {
  if (!result || result.ok) return false;
  return /Wall timer exceeded/i.test(`${result.error ?? ''} ${result.rawEnvelope?.description ?? ''}`);
}

function isMemoryLimitError(result) {
  if (!result) return false;
  const topText = `${result.errorType ?? ''} ${result.error ?? ''} ${result.rawEnvelope?.description ?? ''}`;
  if (!result.ok && /memory\s+limit|out\s+of\s+memory|heap\s+limit|array\s*buffer\s+allocation/i.test(topText)) {
    return true;
  }
  const valErr = result.value?.error;
  if (valErr) {
    const innerText = `${valErr.name ?? ''} ${valErr.message ?? ''}`;
    if (/memory\s+limit|out\s+of\s+memory|heap\s+limit|array\s*buffer\s+allocation|invalid\s+string\s+length/i.test(innerText)) {
      return true;
    }
  }
  return false;
}

function classifyFetchOutcome(res) {
  if (!res) return 'error';
  if (isWallTimerError(res)) return 'wall_timer_exceeded';
  if (isMemoryLimitError(res)) return 'memory_limit_exceeded';
  if (!res.ok) return 'platform_rejection';
  const val = res.value;
  if (!val) return 'error';
  if (val.platformRejection || (val.platformErrorCount ?? 0) > 0) return 'platform_rejection';
  if (val.ok === true) return 'ok';
  if (Number.isFinite(val.httpStatus) && (val.httpStatus < 200 || val.httpStatus >= 300)) {
    return 'upstream_http_error';
  }
  return 'error';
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

async function readStateFileForCleanup(filePath) {
  try {
    const raw = await readFile(filePath, 'utf8');
    try {
      const data = JSON.parse(raw);
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        return {
          exists: true,
          data: null,
          parseError: new Error(`Invalid state object in ${filePath}`),
        };
      }
      return { exists: true, data, parseError: null };
    } catch (error) {
      return {
        exists: true,
        data: null,
        parseError: new Error(`Malformed JSON in ${filePath}: ${error.message}`),
      };
    }
  } catch (error) {
    if (error.code === 'ENOENT') return { exists: false, data: null, parseError: null };
    return { exists: true, data: null, parseError: error };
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
    tempDir,
    requestProbe = defaultRequestProbe,
    requestTasksStatus = defaultRequestTasksStatus,
    requestGetState = defaultRequestGetState,
    requestBatchDeploy = defaultRequestBatchDeploy,
    requestPrepareStatic = defaultRequestPrepareStatic,
    requestUploadStaticBlob = defaultRequestUploadStaticBlob,
    probeAppId = defaultProbeAppId,
    printProbe = defaultPrintProbe,
    log = (line) => console.log(line),
    sleep = (ms) => delay(ms),
    now: injectedNow,
    env = process.env,
    ...extraOptions
  } = {},
) {
  const now = injectedNow ?? (() => performance.now());
  const storageStatePath = path.join(reportsDir, 'storage-state.json');
  const kvStatePath = path.join(reportsDir, 'kv-state.json');
  const deployedStatePath = path.join(reportsDir, 'deployed-state.json');
  const reportPath = (filename) => path.join(reportsDir, filename);
  const deployedOptions = {
    ...extraOptions,
    reportsDir,
    ...(tempDir !== undefined ? { tempDir } : {}),
    requestProbe,
    requestTasksStatus,
    requestGetState,
    requestBatchDeploy,
    requestPrepareStatic,
    requestUploadStaticBlob,
    probeAppId,
    printProbe,
    log,
    sleep,
    ...(injectedNow !== undefined ? { now: injectedNow } : {}),
    env,
  };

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
    const batchSizes = [250, 100, 50, 25, 10, 5, 1];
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
    const entriesCount = state.highWaterEntriesKeys ?? 0;
    const payloadCount = state.highWaterPayloadKeys ?? 0;
    const extraSuffixes = [];
    if (state.sentinelCreated) extraSuffixes.push('s_small');
    if (state.varKeyCreated) extraSuffixes.push('p_var');

    if (mainCount > 0 || extraSuffixes.length > 0) {
      await deleteRangeAdaptive(
        'kv',
        state.prefix,
        's_',
        mainCount,
        extraSuffixes,
      );
    }
    if (refinedCount > 0) {
      await deleteRangeAdaptive('kv', state.prefix, 'r_', refinedCount);
    }
    if (entriesCount > 0) {
      await deleteRangeAdaptive('kv', state.prefix, 'e_', entriesCount);
    }
    if (payloadCount > 0) {
      await deleteRangeAdaptive('kv', state.prefix, 'p_', payloadCount);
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

  async function requestEntriesProbeWithRetry(input, maxRetries = 3) {
    let lastRes = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const res = await requestProbe(input);
      printProbe(res);
      lastRes = res;
      if (res.ok && res.value?.rateLimited && attempt < maxRetries) {
        const waitSec = clampedRetrySleepSeconds(res.value.retryAfter, 2);
        await sleep(waitSec * 1000);
        continue;
      }
      return res;
    }
    return lastRes;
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
    for (const jsonBytes of [1024, 16_384, 65_536, 65_537, 131_072]) {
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

  async function probeGetManyPayload(kind, prefix, keyPrefix, availableKeys, { startIndex = 0 } = {}) {
    const maxCount = Math.min(100, availableKeys);
    if (maxCount <= 0) return null;
    const full = await requestProbe({ kind, action: 'get-many-payload', prefix, keyPrefix, startIndex, count: maxCount });
    printProbe(full);
    if (full.ok && full.value?.ok) {
      return {
        limitHit: false,
        maxTestedKeys: maxCount,
        startIndex,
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
      const res = await requestProbe({ kind, action: 'get-many-payload', prefix, keyPrefix, startIndex, count: mid });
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
      startIndex,
      largestPassingKeys: low,
      largestPassingHits: best?.hits ?? 0,
      largestPassingCombinedBytes: best?.totalCombinedBytes ?? 0,
      largestPassingValueBytes: best?.totalValueJsonBytes ?? 0,
      smallestFailingKeys: high,
      error: lastError,
    };
  }

  async function probeIpcByteVsCount(kind, prefix, ttlSeconds, { onHighWater = null } = {}) {
    const targetKeys = 64;
    const valueBytes = 32_768;
    let written = 0;
    let highWater = 0;
    let fillError = null;
    let storageFullEarly = false;

    try {
      let keysPerCall = 16;
      while (written < targetKeys) {
        const count = Math.min(keysPerCall, targetKeys - written);
        highWater = Math.max(highWater, written + count);
        if (onHighWater) await onHighWater(highWater);
        const res = await requestProbe({
          kind,
          action: 'fill',
          prefix,
          keyPrefix: 'p_',
          startIndex: written,
          count,
          jsonBytes: valueBytes,
          ttl: ttlSeconds,
        });
        printProbe(res);
        if (shouldHalveBatch(res)) {
          if (keysPerCall > 1) {
            keysPerCall = Math.max(1, Math.floor(keysPerCall / 2));
            continue;
          }
          fillError = extractProbeError(res);
          break;
        }
        const fillVal = okValue(res);
        written += fillVal?.written ?? 0;
        if (fillVal?.storageFull) {
          storageFullEarly = true;
          fillError = fillVal.error ?? extractProbeError(res);
          break;
        }
        if (!fillVal || !fillVal.ok) {
          fillError = extractProbeError(res);
          break;
        }
      }

      if (written < 32) {
        return {
          skipped: true,
          reason: storageFullEarly ? 'kv_storage_full_early' : 'insufficient_keys_written',
          valueBytes,
          targetKeys,
          keysWritten: written,
          error: fillError,
        };
      }

      const payloadResult = await probeGetManyPayload(kind, prefix, 'p_', written, { startIndex: 0 });
      return {
        skipped: false,
        valueBytes,
        targetKeys,
        keysWritten: written,
        ...(payloadResult ?? {}),
      };
    } finally {
      if (highWater > 0) {
        await deleteRangeAdaptive(kind, prefix, 'p_', highWater);
      }
    }
  }

  async function probeGetManyExactBytes(kind, prefix, baseKeyPrefix, baseStartIndex, baseCount, ttlSeconds) {
    let low = 0;
    let high = 65_536;
    let best = null;
    let lastError = null;
    try {
      const minRes = await requestProbe({
        kind,
        action: 'get-many-var',
        prefix,
        baseKeyPrefix,
        baseStartIndex,
        baseCount,
        varSuffix: 'p_var',
        varJsonBytes: 16,
        ttl: ttlSeconds,
      });
      printProbe(minRes);
      if (minRes.ok && minRes.value?.ok) {
        low = 16;
        best = minRes.value;
      } else {
        return {
          baseCount,
          baseKeyPrefix,
          limitHit: true,
          largestPassingVarBytes: 0,
          smallestFailingVarBytes: 16,
          largestPassingCombinedBytes: null,
          largestPassingValueBytes: null,
          error: extractProbeError(minRes),
        };
      }

      const maxRes = await requestProbe({
        kind,
        action: 'get-many-var',
        prefix,
        baseKeyPrefix,
        baseStartIndex,
        baseCount,
        varSuffix: 'p_var',
        varJsonBytes: 65_536,
        ttl: ttlSeconds,
      });
      printProbe(maxRes);
      if (maxRes.ok && maxRes.value?.ok) {
        return {
          baseCount,
          baseKeyPrefix,
          limitHit: false,
          largestPassingVarBytes: 65_536,
          smallestFailingVarBytes: null,
          largestPassingCombinedBytes: maxRes.value.totalCombinedBytes ?? null,
          largestPassingValueBytes: maxRes.value.totalValueJsonBytes ?? null,
          error: null,
        };
      }
      lastError = extractProbeError(maxRes);

      while (high - low > 64) {
        const mid = low + Math.floor((high - low) / 2);
        const res = await requestProbe({
          kind,
          action: 'get-many-var',
          prefix,
          baseKeyPrefix,
          baseStartIndex,
          baseCount,
          varSuffix: 'p_var',
          varJsonBytes: mid,
          ttl: ttlSeconds,
        });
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
        baseCount,
        baseKeyPrefix,
        limitHit: true,
        granularityBytes: 64,
        largestPassingVarBytes: low,
        smallestFailingVarBytes: high,
        largestPassingCombinedBytes: best?.totalCombinedBytes ?? null,
        largestPassingValueBytes: best?.totalValueJsonBytes ?? null,
        error: lastError,
      };
    } finally {
      const cleanup = await requestProbe({
        kind,
        action: 'delete-range',
        prefix,
        keyPrefix: baseKeyPrefix,
        startIndex: 0,
        count: 0,
        extraSuffixes: ['p_var'],
      });
      printProbe(cleanup);
    }
  }

  async function probeWallClock({ moduleName = 'endpoints/capacityProbe', ctx = {}, timeoutMs = 45_000, escalateBeyond5s = false } = {}) {
    const prefix = `__tg_probe_${randomBytes(6).toString('hex')}:`;
    const runOpts = { moduleName, ctx, timeoutMs };

    let chosenOp = 'cache-get';
    let passCheck = await requestProbe(
      { kind: 'wall-clock', mode: 'sdk-io', op: chosenOp, prefix, targetMs: 1_500, maxCalls: 5_000, allowFrozenToWallLimit: false, frozenCapCalls: 250 },
      runOpts,
    );
    printProbe(passCheck);
    if (!passCheck.ok || passCheck.value?.ok === false) {
      chosenOp = 'db-select';
      passCheck = await requestProbe(
        { kind: 'wall-clock', mode: 'sdk-io', op: chosenOp, targetMs: 1_500, maxCalls: 5_000, allowFrozenToWallLimit: false, frozenCapCalls: 250 },
        runOpts,
      );
      printProbe(passCheck);
    }

    const ceilingSteps = escalateBeyond5s ? [5_000, 15_000, 35_000] : [5_000];
    let ceilingRes = null;
    let wallLimitConfirmed = false;
    let wallTerminationMs = null;
    let largestPassingServerMs = passCheck.ok ? (passCheck.serverMs ?? null) : null;

    for (const targetMs of ceilingSteps) {
      const res = await requestProbe(
        {
          kind: 'wall-clock',
          mode: 'sdk-io',
          op: chosenOp,
          ...(chosenOp === 'cache-get' ? { prefix } : {}),
          targetMs,
          maxCalls: 40_000,
          allowFrozenToWallLimit: true,
        },
        runOpts,
      );
      printProbe(res);
      ceilingRes = res;
      if (isWallTimerError(res)) {
        wallLimitConfirmed = true;
        wallTerminationMs = res.serverMs ?? null;
        break;
      }
      if (!res.ok) break;
      if (Number.isFinite(res.serverMs) && (largestPassingServerMs === null || res.serverMs > largestPassingServerMs)) {
        largestPassingServerMs = res.serverMs;
      }
    }

    // Optional complementary zero-CPU fetch-delay check (degrades gracefully if upstream hosts are unreachable).
    const delayBases = [
      env.TGCLOUD_FETCH_BASE_URL ? String(env.TGCLOUD_FETCH_BASE_URL).replace(/\/+$/, '') : null,
      'https://httpbun.com',
      'https://postman-echo.com',
      'https://httpbin.org',
    ].filter((u) => typeof u === 'string' && u.startsWith('https://'));

    let fetchDelay = { attempted: true, host: null, pass2s: null, ceiling5s: null, wallLimitConfirmed: false, terminationMs: null };
    for (const base of delayBases) {
      const r2 = await requestProbe(
        { kind: 'wall-clock', mode: 'fetch-delay', url: `${base}/delay/2` },
        runOpts,
      );
      printProbe(r2);
      if (r2.ok && r2.value?.ok) {
        fetchDelay.host = base;
        fetchDelay.pass2s = {
          ok: true,
          status: r2.value.status,
          serverMs: r2.serverMs ?? null,
          elapsedMs: r2.value.elapsedMs ?? null,
          clockAdvanced: r2.value.clockAdvanced ?? null,
        };
        const r5 = await requestProbe(
          { kind: 'wall-clock', mode: 'fetch-delay', url: `${base}/delay/5` },
          runOpts,
        );
        printProbe(r5);
        const hitWall = isWallTimerError(r5);
        fetchDelay.ceiling5s = {
          ok: Boolean(r5.ok && r5.value?.ok),
          wallTimerExceeded: hitWall,
          status: r5.value?.status ?? null,
          serverMs: r5.serverMs ?? null,
          error: extractProbeError(r5),
        };
        fetchDelay.wallLimitConfirmed = hitWall;
        fetchDelay.terminationMs = hitWall ? (r5.serverMs ?? null) : null;
        break;
      }
      // If even delay/2 hit Wall timer (< 2s limit?!), capture it immediately!
      if (isWallTimerError(r2)) {
        fetchDelay.host = base;
        fetchDelay.pass2s = {
          ok: false,
          wallTimerExceeded: true,
          serverMs: r2.serverMs ?? null,
          error: extractProbeError(r2),
        };
        fetchDelay.wallLimitConfirmed = true;
        fetchDelay.terminationMs = r2.serverMs ?? null;
        break;
      }
    }

    return {
      module: moduleName,
      limitConfirmed: wallLimitConfirmed || fetchDelay.wallLimitConfirmed,
      terminationMs: wallTerminationMs ?? fetchDelay.terminationMs,
      largestPassingServerMs,
      sdkIo: {
        op: chosenOp,
        passCheck: {
          ok: Boolean(passCheck.ok && passCheck.value?.ok),
          serverMs: passCheck.serverMs ?? null,
          calls: passCheck.value?.calls ?? null,
          clockAdvanced: passCheck.value?.clockAdvanced ?? null,
          clockFrozenAcrossAwait: passCheck.value?.clockFrozenAcrossAwait ?? null,
          stoppedReason: passCheck.value?.stoppedReason ?? null,
          error: extractProbeError(passCheck),
        },
        ceilingCheck: ceilingRes
          ? {
            ok: Boolean(ceilingRes.ok && ceilingRes.value?.ok),
            wallTimerExceeded: wallLimitConfirmed,
            serverMs: ceilingRes.serverMs ?? null,
            calls: ceilingRes.value?.calls ?? null,
            clockAdvanced: ceilingRes.value?.clockAdvanced ?? null,
            clockFrozenAcrossAwait: ceilingRes.value?.clockFrozenAcrossAwait ?? null,
            error: extractProbeError(ceilingRes),
          }
          : null,
      },
      fetchDelay,
    };
  }

  async function runSqliteReadonlyProbes() {
    // 1. Pre-existing non-probe table accounting
    const accountingRes = await requestProbe({ kind: 'sql-accounting', budgetMs: 1_800 });
    printProbe(accountingRes);
    const accounting = okValue(accountingRes) ?? { ok: false, error: extractProbeError(accountingRes) };

    // 2. SQLITE_MAX_VARIABLE_NUMBER (early-stop + exact binary search)
    let varLow = 0;
    let varHigh = null;
    let varError = null;
    for (const count of [100, 999, 1000, 5000, 32766, 32767, 65536]) {
      const r = await requestProbe({ kind: 'sql-limits', action: 'variables', count });
      printProbe(r);
      if (r.ok && r.value?.ok) {
        varLow = count;
      } else {
        varHigh = count;
        varError = extractProbeError(r);
        break;
      }
    }
    if (varLow > 0 && varHigh !== null) {
      while (varHigh - varLow > 1) {
        const mid = varLow + Math.floor((varHigh - varLow) / 2);
        const r = await requestProbe({ kind: 'sql-limits', action: 'variables', count: mid });
        printProbe(r);
        if (r.ok && r.value?.ok) varLow = mid;
        else {
          varHigh = mid;
          varError = extractProbeError(r);
        }
      }
    }
    const variables = {
      largestPassingCount: varLow > 0 ? varLow : null,
      smallestFailingCount: varHigh,
      limitConfirmed: varHigh !== null,
      error: varError,
    };

    // 3. db.all() max bytes IPC probe (64 KiB randomblob rows; early-stop + binary search)
    const cellBytes = 65_536;
    let allBytesLow = 0;
    let allBytesHigh = null;
    let allBytesBest = null;
    let allBytesError = null;
    for (const rows of [16, 30, 31, 32, 33, 64, 128]) {
      const r = await requestProbe({ kind: 'sql-limits', action: 'all-bytes', mode: 'blob', rows, cellBytes });
      printProbe(r);
      if (r.ok && r.value?.ok) {
        allBytesLow = rows;
        allBytesBest = r.value;
      } else {
        allBytesHigh = rows;
        allBytesError = extractProbeError(r);
        break;
      }
    }
    if (allBytesLow > 0 && allBytesHigh !== null) {
      while (allBytesHigh - allBytesLow > 1) {
        const mid = allBytesLow + Math.floor((allBytesHigh - allBytesLow) / 2);
        const r = await requestProbe({ kind: 'sql-limits', action: 'all-bytes', mode: 'blob', rows: mid, cellBytes });
        printProbe(r);
        if (r.ok && r.value?.ok) {
          allBytesLow = mid;
          allBytesBest = r.value;
        } else {
          allBytesHigh = mid;
          allBytesError = extractProbeError(r);
        }
      }
    }
    // Cross-check TEXT mode at the discovered BLOB boundary (or 31 vs 32)
    let textCheck = null;
    const checkPassRows = allBytesLow > 0 ? allBytesLow : 31;
    const checkFailRows = allBytesHigh ?? 32;
    const tPass = await requestProbe({ kind: 'sql-limits', action: 'all-bytes', mode: 'text', rows: checkPassRows, cellBytes });
    printProbe(tPass);
    const tFail = await requestProbe({ kind: 'sql-limits', action: 'all-bytes', mode: 'text', rows: checkFailRows, cellBytes });
    printProbe(tFail);
    textCheck = {
      atRows: checkPassRows,
      passOk: Boolean(tPass.ok && tPass.value?.ok),
      passBytes: tPass.value?.totalPayloadBytes ?? null,
      atFailRows: checkFailRows,
      failOk: Boolean(tFail.ok && tFail.value?.ok),
      failError: extractProbeError(tFail),
    };
    const allBytes = {
      cellBytes,
      largestPassingRows: allBytesLow > 0 ? allBytesLow : null,
      largestPassingBytes: allBytesBest?.totalPayloadBytes ?? null,
      smallestFailingRows: allBytesHigh,
      smallestFailingApproxBytes: allBytesHigh !== null ? allBytesHigh * cellBytes : null,
      limitConfirmed: allBytesHigh !== null,
      wallTimerExceeded: allBytesError ? /Wall timer exceeded/i.test(allBytesError.message ?? '') : false,
      error: allBytesError,
      textCheck,
    };

    // 4. db.all() max tiny rows (early-stop + 1-row binary search)
    let rowLow = 0;
    let rowHigh = null;
    let rowError = null;
    for (const rows of [1_000, 10_000, 50_000, 100_000, 250_000]) {
      const r = await requestProbe({ kind: 'sql-limits', action: 'all-rows', rows });
      printProbe(r);
      if (r.ok && r.value?.ok) {
        rowLow = rows;
      } else {
        rowHigh = rows;
        rowError = extractProbeError(r);
        break;
      }
    }
    if (rowLow > 0 && rowHigh !== null) {
      while (rowHigh - rowLow > 1) {
        const mid = rowLow + Math.floor((rowHigh - rowLow) / 2);
        const r = await requestProbe({ kind: 'sql-limits', action: 'all-rows', rows: mid });
        printProbe(r);
        if (r.ok && r.value?.ok) rowLow = mid;
        else {
          rowHigh = mid;
          rowError = extractProbeError(r);
        }
      }
    }
    const allRows = {
      largestPassingRows: rowLow > 0 ? rowLow : null,
      smallestFailingRows: rowHigh,
      limitConfirmed: rowHigh !== null,
      error: rowError,
    };

    // 5. In-memory expression cell size (BLOB and TEXT; early-stop + 1 MiB binary search)
    const MiB = 1024 * 1024;
    const cellSizeExpr = {};
    for (const type of ['blob', 'text']) {
      let low = 0;
      let high = null;
      let err = null;
      for (const mib of [1, 4, 16, 32, 64, 100, 128]) {
        const bytes = mib * MiB;
        const r = await requestProbe({ kind: 'sql-limits', action: 'cell-size-expr', type, bytes });
        printProbe(r);
        if (r.ok && r.value?.ok) {
          low = bytes;
        } else {
          high = bytes;
          err = extractProbeError(r);
          break;
        }
      }
      if (low > 0 && high !== null) {
        while (high - low > MiB) {
          const midMiB = Math.floor((low + high) / (2 * MiB));
          const mid = Math.max(low + MiB, midMiB * MiB);
          if (mid >= high) break;
          const r = await requestProbe({ kind: 'sql-limits', action: 'cell-size-expr', type, bytes: mid });
          printProbe(r);
          if (r.ok && r.value?.ok) low = mid;
          else {
            high = mid;
            err = extractProbeError(r);
          }
        }
      }
      cellSizeExpr[type] = {
        largestPassingBytes: low > 0 ? low : null,
        smallestFailingBytes: high,
        limitConfirmed: high !== null,
        error: err,
      };
    }

    return { accounting, variables, allBytes, allRows, cellSizeExpr };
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
      let concurrencyHadFailure = false;
      for (let trial = 1; trial <= 3; trial++) {
        const started = now();
        const results = await Promise.all(Array.from({ length: concurrency }, (_, job) =>
          requestProbe({ kind: 'cpu', iterations: 250_000_000, phase: 'parallel', concurrency, trial, job },
            { retryRateLimit: false })));
        const batch = { concurrency, trial, wallMs: now() - started, results };
        batches.push(batch);
        await writeJson(reportPath('parallel.json'), batches);
        const failures = results.filter(result => !result.ok);
        log(JSON.stringify({
          concurrency,
          trial,
          wallMs: batch.wallMs,
          serverMs: results.map(result => result.serverMs),
          okCount: results.length - failures.length,
          http429Count: failures.filter(r => r.httpStatus === 429).length,
          non429FailureCount: failures.filter(r => r.httpStatus !== 429).length,
          errors: failures,
        }));
        if (failures.length > 0) {
          concurrencyHadFailure = true;
          break;
        }
        assert.ok(results.every(result => result.value?.checksum === results[0].value?.checksum));
      }
      if (concurrencyHadFailure) {
        // Stop escalating CPU-heavy concurrency once failures or 429 occur.
        break;
      }
    }
    return batches;
  }

  if (phase === 'manage-ratelimit') {
    const appId = await probeAppId();
    // Lightweight noop Management API /manage/run HTTP 429 rate-limit burst (isolated from 3s CPU starvation)
    const concurrentLevels = [8, 16, 24, 32, 48, 64];
    const concurrentTrials = [];
    let rateLimited = false;
    let firstRateLimitLevel = null;
    let maxObservedRetryAfter = null;
    let first429Error = null;
    let totalNoopSent = 0;
    let totalNoopSucceeded = 0;

    for (const concurrency of concurrentLevels) {
      const started = now();
      const results = await Promise.all(Array.from({ length: concurrency }, (_, job) =>
        requestProbe({ kind: 'noop', phase: 'manage-ratelimit', concurrency, job }, { retryRateLimit: false })));
      const wallMs = now() - started;
      const okCount = results.filter(r => r.ok).length;
      const rlResults = results.filter(r => r.httpStatus === 429 || r.errorType === 'RATE_LIMITED');
      const otherFailures = results.filter(r => !r.ok && r.httpStatus !== 429 && r.errorType !== 'RATE_LIMITED');
      const retryAfters = rlResults
        .map(r => parseRetryAfterSeconds(r.parameters?.retry_after))
        .filter(v => v !== null);
      totalNoopSent += concurrency;
      totalNoopSucceeded += okCount;
      concurrentTrials.push({
        concurrency,
        wallMs,
        okCount,
        http429Count: rlResults.length,
        retryAfterValues: retryAfters,
        otherFailureCount: otherFailures.length,
        otherFailureSample: otherFailures[0] ? extractProbeError(otherFailures[0]) : null,
      });
      if (rlResults.length > 0) {
        rateLimited = true;
        firstRateLimitLevel = concurrency;
        first429Error = extractProbeError(rlResults[0]);
        if (retryAfters.length > 0) {
          const levelMax = Math.max(...retryAfters);
          maxObservedRetryAfter = maxObservedRetryAfter === null ? levelMax : Math.max(maxObservedRetryAfter, levelMax);
        }
        break;
      }
    }

    // If concurrent bursts up to 64 didn't hit 429, send rapid waves of 16 noop calls (capped at 200 total or 10s).
    let rapidWaves = null;
    if (!rateLimited) {
      const waveStart = now();
      let waveCount = 0;
      let waveSent = 0;
      let waveOk = 0;
      let wave429 = 0;
      let waveOtherErrors = 0;
      const waveRetryAfters = [];
      while (waveSent < 200 && (now() - waveStart) / 1000 < 10) {
        waveCount++;
        const batchSize = Math.min(16, 200 - waveSent);
        const results = await Promise.all(Array.from({ length: batchSize }, (_, job) =>
          requestProbe({ kind: 'noop', phase: 'manage-ratelimit-wave', wave: waveCount, job }, { retryRateLimit: false })));
        waveSent += batchSize;
        totalNoopSent += batchSize;
        const okCount = results.filter(r => r.ok).length;
        waveOk += okCount;
        totalNoopSucceeded += okCount;
        const rlResults = results.filter(r => r.httpStatus === 429 || r.errorType === 'RATE_LIMITED');
        const otherFailures = results.filter(r => !r.ok && r.httpStatus !== 429 && r.errorType !== 'RATE_LIMITED');
        wave429 += rlResults.length;
        waveOtherErrors += otherFailures.length;
        if (rlResults.length > 0) {
          rateLimited = true;
          first429Error = extractProbeError(rlResults[0]);
          const ras = rlResults
            .map(r => parseRetryAfterSeconds(r.parameters?.retry_after))
            .filter(v => v !== null);
          waveRetryAfters.push(...ras);
          if (ras.length > 0) {
            const m = Math.max(...ras);
            maxObservedRetryAfter = maxObservedRetryAfter === null ? m : Math.max(maxObservedRetryAfter, m);
          }
          break;
        }
      }
      rapidWaves = {
        wavesRun: waveCount,
        sent: waveSent,
        okCount: waveOk,
        http429Count: wave429,
        otherFailureCount: waveOtherErrors,
        retryAfterValues: waveRetryAfters,
        elapsedSeconds: Number(((now() - waveStart) / 1000).toFixed(2)),
      };
    }

    const manageRateLimitReport = {
      cliVersion,
      measuredAt: new Date().toISOString(),
      appId,
      rateLimited,
      firstRateLimitConcurrency: firstRateLimitLevel,
      retryAfter: maxObservedRetryAfter,
      totalNoopSent,
      totalNoopSucceeded,
      first429Error,
      concurrentTrials,
      rapidWaves,
    };
    await writeJson(reportPath('manage-ratelimit.json'), manageRateLimitReport);
    log(JSON.stringify(manageRateLimitReport));

    // Cooldown after triggering 429 so subsequent CI steps do not inherit a throttled token.
    if (rateLimited) {
      const waitSec = clampedRetrySleepSeconds(maxObservedRetryAfter, 5);
      log(JSON.stringify({ waitingForManageRateLimitCooldownSeconds: waitSec }));
      await sleep(waitSec * 1000);
    }
    return manageRateLimitReport;
  }

  if (phase === 'sqlite') {
    const appId = await probeAppId();
    const readonly = await runSqliteReadonlyProbes();
    const report = {
      cliVersion,
      measuredAt: new Date().toISOString(),
      appId,
      mode: 'readonly',
      ...readonly,
      cellSizeTable: null,
      quota: null,
    };
    await writeJson(reportPath('sqlite-limits.json'), report);
    log(JSON.stringify(report));
    return report;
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

  if (phase === 'deployed') {
    return runDeployedPhase(deployedOptions);
  }

  if (phase === 'deployed-cleanup') {
    const result = await cleanupDeployedPhase(deployedOptions);
    if (!result || result.ok === false || result.cleaned !== true) {
      throw new Error(result?.error ?? `Deployed probe cleanup was not confirmed (${result?.reason ?? 'unknown'})`);
    }
    return result;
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
    const storageRead = await readStateFileForCleanup(storageStatePath);
    const kvRead = await readStateFileForCleanup(kvStatePath);
    const deployedRead = await readStateFileForCleanup(deployedStatePath);
    if (!storageRead.exists && !kvRead.exists && !deployedRead.exists) {
      throw new Error('No storage-state.json, kv-state.json, or deployed-state.json found to clean up');
    }
    const errors = [];
    if (storageRead.parseError) {
      errors.push(storageRead.parseError);
    } else if (storageRead.data && !storageRead.data.cleaned) {
      try {
        await cleanupStorage(storageRead.data);
      } catch (error) {
        errors.push(error);
      }
    }
    if (kvRead.parseError) {
      errors.push(kvRead.parseError);
    } else if (kvRead.data && !kvRead.data.cleaned) {
      try {
        await cleanupKv(kvRead.data);
      } catch (error) {
        errors.push(error);
      }
    }
    let deployedState = deployedRead.data;
    if (deployedRead.parseError) {
      errors.push(deployedRead.parseError);
    } else if (deployedRead.data && !deployedRead.data.cleaned) {
      try {
        const result = await cleanupDeployedPhase(deployedOptions);
        if (!result || result.ok === false || result.cleaned !== true) {
          throw new Error(result?.error ?? `Deployed probe cleanup was not confirmed (${result?.reason ?? 'unknown'})`);
        }
        deployedState = (await readJsonIfExists(deployedStatePath)) ?? { ...deployedRead.data, cleaned: true };
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, errors.map(e => e.message).join('; '));
    return {
      storageState: storageRead.data,
      kvState: kvRead.data,
      deployedState,
    };
  }

  if (phase === 'storage') {
    await mkdir(reportsDir, { recursive: true });
    const previous = await readJsonIfExists(storageStatePath);
    if (previous && !previous.cleaned) throw new Error('Unfinished storage probe; clean its recorded table first');
    const appId = await probeAppId();
    const sqliteReadonly = await runSqliteReadonlyProbes();

    const state = {
      table: '__tg_probe_' + randomBytes(6).toString('hex'),
      appId,
      cliVersion,
      preExistingDb: sqliteReadonly.accounting,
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
    const cellSizeTable = {};
    try {
      // Single-cell stored BLOB & TEXT ceiling using the write-ahead tracked probe table (early-stop + 1 MiB binary search)
      const MiB = 1024 * 1024;
      for (const type of ['blob', 'text']) {
        let low = 0;
        let high = null;
        let err = null;
        for (const mib of [1, 4, 16, 32, 64]) {
          const bytes = mib * MiB;
          const r = await requestProbe({ kind: 'sql-limits', action: 'cell-size-table', table: state.table, type, bytes });
          printProbe(r);
          if (r.ok && r.value?.ok) {
            low = bytes;
          } else {
            high = bytes;
            err = extractProbeError(r);
            break;
          }
        }
        if (low > 0 && high !== null) {
          while (high - low > MiB) {
            const midMiB = Math.floor((low + high) / (2 * MiB));
            const mid = Math.max(low + MiB, midMiB * MiB);
            if (mid >= high) break;
            const r = await requestProbe({ kind: 'sql-limits', action: 'cell-size-table', table: state.table, type, bytes: mid });
            printProbe(r);
            if (r.ok && r.value?.ok) low = mid;
            else {
              high = mid;
              err = extractProbeError(r);
            }
          }
        }
        cellSizeTable[type] = {
          largestPassingBytes: low > 0 ? low : null,
          smallestFailingBytes: high,
          limitConfirmed: high !== null,
          error: err,
        };
      }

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

    const sqliteReport = {
      cliVersion,
      measuredAt: new Date().toISOString(),
      appId: state.appId,
      mode: 'full',
      ...sqliteReadonly,
      cellSizeTable,
      quota: {
        maximumPayloadBytes: state.maximumPayloadBytes ?? null,
        storedMiB: state.storedMiB ?? null,
        smallestRejectedAppendBytes: state.smallestRejectedAppendBytes ?? null,
        firstFailure: state.firstFailure ? extractProbeError(state.firstFailure) : null,
        cleaned: state.cleaned,
      },
    };
    await writeJson(reportPath('sqlite-limits.json'), sqliteReport);
    log(JSON.stringify(sqliteReport));
    return state;
  }

  if (phase === 'cache') {
    const phaseStart = now();
    const appId = await probeAppId();
    const prefix = `__tg_probe_${randomBytes(6).toString('hex')}:`;
    const boundaries = await probeStoreBoundaries('cache', prefix);

    // Cross-invocation persistence canary before eviction survey
    const nonce = randomBytes(6).toString('hex');
    const ttlSeconds = 900;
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

    // Bounded LRU-unbiased eviction survey: each checkpoint checks a fresh, previously untouched early index.
    const maxMiB = Math.max(1, Number(env.TGCLOUD_CACHE_MAX_MIB) || 128);
    const maxSeconds = Math.min(
      Math.max(10, Number(env.TGCLOUD_CACHE_MAX_SECONDS) || 240),
      Math.floor(ttlSeconds / 2) - 1,
    );
    const valueBytes = Math.max(16, Math.min(boundaries.valueSize.largestPassingAsciiBytes || 65_536, 65_536));
    const targetBytes = maxMiB * 1024 * 1024;
    let keysWritten = 0;
    let highWaterKeys = 0;
    let totalKeyBytes = 0;
    let totalValueJsonBytes = 0;
    let keysPerCall = 64;
    let nextCheckBytes = 1024 * 1024;
    let nextUntouchedIdx = 0;
    let checkpointsRun = 0;
    let getManyPayload = null;
    let ipcByteVsCount = null;
    let evictionObserved = false;
    let evictionAtBytes = null;
    let evictionSample = null;
    let evictionFrontier = null;
    let estimatedCapacityBytes = null;
    let stoppedReason = null;
    let surveyError = null;
    let evictionElapsedSeconds = null;
    const surveyStart = now();

    try {
      while (totalValueJsonBytes < targetBytes) {
        if ((now() - surveyStart) / 1000 >= maxSeconds) {
          stoppedReason = 'time-cap';
          break;
        }
        const remainingKeys = Math.max(1, Math.ceil((targetBytes - totalValueJsonBytes) / valueBytes));
        const batchCount = Math.min(keysPerCall, remainingKeys);
        const projectedBytes = totalValueJsonBytes + batchCount * valueBytes;
        const shouldCheckEviction =
          keysWritten > 0 &&
          nextUntouchedIdx < keysWritten &&
          projectedBytes >= nextCheckBytes;
        const evictionCheckIndex = shouldCheckEviction ? nextUntouchedIdx : undefined;

        highWaterKeys = Math.max(highWaterKeys, keysWritten + batchCount);
        const res = await requestProbe({
          kind: 'cache',
          action: 'fill',
          prefix,
          keyPrefix: 'b_',
          startIndex: keysWritten,
          count: batchCount,
          jsonBytes: valueBytes,
          ttl: ttlSeconds,
          ...(evictionCheckIndex !== undefined ? { evictionCheckIndex } : {}),
        });
        printProbe(res);
        if (shouldHalveBatch(res)) {
          if (evictionCheckIndex !== undefined) {
            nextUntouchedIdx = evictionCheckIndex + 1;
          }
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

        if (evictionCheckIndex !== undefined) {
          const stepBytes = totalValueJsonBytes >= 16 * 1024 * 1024 ? 2 * 1024 * 1024 : 1024 * 1024;
          while (nextCheckBytes <= totalValueJsonBytes) {
            nextCheckBytes += stepBytes;
          }
          nextUntouchedIdx = evictionCheckIndex + 1;
          checkpointsRun++;
          const evCheck = fillVal.evictionCheck ?? null;
          if (evCheck && evCheck.evicted > 0) {
            evictionObserved = true;
            evictionAtBytes = totalValueJsonBytes;
            evictionSample = evCheck;
            stoppedReason = 'eviction';

            // Binary-search untouched indices (strictly > evictionCheckIndex) to find the exact surviving LRU frontier.
            let evictedHigh = evictionCheckIndex;
            let survivingLow = keysWritten;
            const latestIdx = keysWritten - 1;
            if (latestIdx > evictedHigh) {
              const latestCheck = await requestProbe({ kind: 'cache', action: 'probe-eviction', prefix, indices: [latestIdx] });
              printProbe(latestCheck);
              if (latestCheck.ok && latestCheck.value?.present === 1) {
                survivingLow = latestIdx;
                while (survivingLow - evictedHigh > 1) {
                  const mid = evictedHigh + Math.floor((survivingLow - evictedHigh) / 2);
                  const midCheck = await requestProbe({ kind: 'cache', action: 'probe-eviction', prefix, indices: [mid] });
                  printProbe(midCheck);
                  if (midCheck.ok && midCheck.value?.present === 1) {
                    survivingLow = mid;
                  } else {
                    evictedHigh = mid;
                  }
                }
              }
            }
            const oldestSurvivingIndex = survivingLow < keysWritten ? survivingLow : null;
            estimatedCapacityBytes = oldestSurvivingIndex !== null
              ? (keysWritten - oldestSurvivingIndex) * valueBytes
              : 0;
            evictionFrontier = {
              firstEvictedIndex: evictionCheckIndex,
              newestEvictedIndex: evictedHigh,
              oldestSurvivingIndex,
              survivingKeys: oldestSurvivingIndex !== null ? keysWritten - oldestSurvivingIndex : 0,
              estimatedCapacityBytes,
            };
            break;
          }
        }
      }

      if (!stoppedReason) stoppedReason = 'size-cap';
      evictionElapsedSeconds = Number(((now() - surveyStart) / 1000).toFixed(2));

      // Run getManyPayload AFTER eviction survey on the hot tail so early LRU canaries are never refreshed during fill.
      if (keysWritten > 0) {
        const tailCount = Math.min(100, keysWritten);
        const tailStart = Math.max(0, keysWritten - tailCount);
        getManyPayload = await probeGetManyPayload('cache', prefix, 'b_', tailCount, { startIndex: tailStart });
      }
    } finally {
      if (highWaterKeys > 0) {
        await deleteRangeAdaptive('cache', prefix, 'b_', highWaterKeys, ['canary']);
      }
    }

    // Disambiguate 2 MiB byte threshold vs 31-key count using 64 x 32 KiB keys (cleaned up in finally).
    ipcByteVsCount = await probeIpcByteVsCount('cache', prefix, ttlSeconds);

    // Check whether plain cache.get / cache.set enforce a per-run operation cap or rate limit.
    const opLimits = {};
    for (const op of ['get', 'set']) {
      const opRes = await requestProbe({
        kind: 'cache',
        action: 'op-limit',
        prefix,
        op,
        maxOps: 2_000,
        concurrency: 10,
        budgetMs: 1_800,
        ttl: 60,
      });
      printProbe(opRes);
      opLimits[op] = okValue(opRes) ?? { ok: false, error: extractProbeError(opRes) };
    }

    const report = {
      cliVersion,
      measuredAt: new Date().toISOString(),
      appId,
      prefix,
      totalPhaseElapsedSeconds: Number(((now() - phaseStart) / 1000).toFixed(2)),
      boundaries,
      canary,
      getManyPayload,
      ipcByteVsCount,
      opLimits,
      eviction: {
        limitConfirmed: Boolean(evictionObserved && canary.persistent),
        evictionObserved,
        inconclusiveDueToCanary: !canary.persistent,
        checkedFreshOnly: true,
        checkpointsRun,
        stoppedReason,
        maxMiBCap: maxMiB,
        maxSecondsCap: maxSeconds,
        ttlSeconds,
        elapsedSeconds: evictionElapsedSeconds,
        keysWritten,
        totalKeyBytes,
        totalValueJsonBytes,
        totalCombinedBytes: totalKeyBytes + totalValueJsonBytes,
        evictionAtBytes,
        estimatedCapacityBytes,
        evictionFrontier,
        evictionSample,
        error: surveyError,
      },
    };
    await writeJson(reportPath('cache-limits.json'), report);
    log(JSON.stringify(report));
    return report;
  }

  if (phase === 'kv') {
    const phaseStart = now();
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

    // Write-ahead crash recovery state BEFORE any write (e_, p_, sentinel, s_, r_, p_var)
    const ttlSeconds = 3600;
    const maxMiB = Math.max(1, Number(env.TGCLOUD_KV_MAX_MIB) || 128);
    const maxSeconds = Math.min(
      Math.max(10, Number(env.TGCLOUD_KV_MAX_SECONDS) || 600),
      Math.floor(ttlSeconds / 2) - 1,
    );
    const valueBytes = Math.max(32, Math.min(boundaries.valueSize.largestPassingAsciiBytes || 65_536, 65_536));
    const targetBytes = maxMiB * 1024 * 1024;
    const state = {
      prefix,
      appId,
      cliVersion,
      startedAt: new Date().toISOString(),
      ttlSeconds,
      sentinelCreated: false,
      varKeyCreated: false,
      highWaterEntriesKeys: 0,
      highWaterPayloadKeys: 0,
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

    let keysPerCall = 64;
    let pageAndGetManyProbed = false;
    let entriesSmallValueProbe = null;
    let entriesPageProbe = null;
    let entriesLimitSweep = null;
    let getManyPayload = null;
    let getManyExactBytes = null;
    let ipcByteVsCount = null;
    let overwriteFull = null;
    let stoppedReason = null;
    let limitConfirmed = false;
    let firstFailure = null;
    let storageElapsedSeconds = null;

    async function probeEntriesOnLargeKeys(availableKeys) {
      const steps = [10, 20, 31, 32].filter(l => l <= Math.min(100, availableKeys));
      if (steps.length === 0) steps.push(Math.min(100, availableKeys));
      const runs = [];
      let lowPass = 0;
      let highFail = null;
      let bestVal = null;
      let failErr = null;
      let truncatedObserved = false;

      for (const lim of steps) {
        const ep = await requestEntriesProbeWithRetry({
          kind: 'kv',
          action: 'entries-page-probe',
          prefix,
          subPrefix: 's_',
          limit: lim,
        });
        const epVal = okValue(ep);
        runs.push({
          limit: lim,
          ok: Boolean(ep.ok && epVal?.ok),
          returnedEntries: epVal?.returnedEntries ?? null,
          returnedTotalBytes: epVal?.returnedTotalBytes ?? null,
          hasCursor: epVal?.hasCursor ?? null,
          serverMs: ep.serverMs ?? null,
          error: extractProbeError(ep),
        });
        if (ep.ok && epVal?.ok) {
          lowPass = lim;
          bestVal = epVal;
          if (epVal.returnedEntries < lim && epVal.hasCursor) {
            truncatedObserved = true;
            break;
          }
        } else {
          highFail = lim;
          failErr = extractProbeError(ep);
          break;
        }
      }

      if (!truncatedObserved && lowPass > 0 && highFail !== null) {
        while (highFail - lowPass > 1) {
          const mid = lowPass + Math.floor((highFail - lowPass) / 2);
          const ep = await requestEntriesProbeWithRetry({
            kind: 'kv',
            action: 'entries-page-probe',
            prefix,
            subPrefix: 's_',
            limit: mid,
          });
          const epVal = okValue(ep);
          runs.push({
            limit: mid,
            ok: Boolean(ep.ok && epVal?.ok),
            returnedEntries: epVal?.returnedEntries ?? null,
            returnedTotalBytes: epVal?.returnedTotalBytes ?? null,
            hasCursor: epVal?.hasCursor ?? null,
            serverMs: ep.serverMs ?? null,
            error: extractProbeError(ep),
          });
          if (ep.ok && epVal?.ok) {
            lowPass = mid;
            bestVal = epVal;
            if (epVal.returnedEntries < mid && epVal.hasCursor) {
              truncatedObserved = true;
              break;
            }
          } else {
            highFail = mid;
            failErr = extractProbeError(ep);
          }
        }
      }

      return {
        totalStoredKeysAtProbe: availableKeys,
        truncatedObserved,
        largestPassingLimit: lowPass > 0 ? lowPass : null,
        smallestFailingLimit: highFail,
        largestPassingReturnedEntries: bestVal?.returnedEntries ?? null,
        largestPassingTotalBytes: bestVal?.returnedTotalBytes ?? null,
        hasCursorAtLargestPass: bestVal?.hasCursor ?? null,
        error: failErr,
        runs,
      };
    }

    try {
      // Phase 1 (before 64 MiB fill): Small-value kv.entries() page cap probe (100 x 16 KiB = ~1.6 MiB < 2 MiB IPC)
      {
        const eValueBytes = Math.min(16_384, valueBytes);
        const eTarget = 100;
        let eWritten = 0;
        let eHighWater = 0;
        let eBatch = 16;
        let eError = null;
        try {
          while (eWritten < eTarget) {
            const count = Math.min(eBatch, eTarget - eWritten);
            eHighWater = Math.max(eHighWater, eWritten + count);
            state.highWaterEntriesKeys = Math.max(state.highWaterEntriesKeys, eHighWater);
            await writeJson(kvStatePath, state);
            const res = await requestProbe({
              kind: 'kv',
              action: 'fill',
              prefix,
              keyPrefix: 'e_',
              startIndex: eWritten,
              count,
              jsonBytes: eValueBytes,
              ttl: ttlSeconds,
            });
            printProbe(res);
            if (shouldHalveBatch(res)) {
              if (eBatch > 1) {
                eBatch = Math.max(1, Math.floor(eBatch / 2));
                continue;
              }
              eError = extractProbeError(res);
              break;
            }
            const fv = okValue(res);
            eWritten += fv?.written ?? 0;
            if (!fv || !fv.ok) {
              eError = fv?.error ?? extractProbeError(res);
              break;
            }
          }
          if (eWritten > 0) {
            const epSmall = await requestEntriesProbeWithRetry({
              kind: 'kv',
              action: 'entries-page-probe',
              prefix,
              subPrefix: 'e_',
              limit: 100,
            });
            const epVal = okValue(epSmall);
            entriesSmallValueProbe = epVal
              ? {
                ...epVal,
                valueBytesEach: eValueBytes,
                totalStoredKeysAtProbe: eWritten,
                truncated: epVal.returnedEntries < Math.min(100, eWritten) && epVal.hasCursor === true,
              }
              : {
                ok: false,
                valueBytesEach: eValueBytes,
                totalStoredKeysAtProbe: eWritten,
                error: extractProbeError(epSmall),
              };
          } else {
            entriesSmallValueProbe = { ok: false, skipped: true, valueBytesEach: eValueBytes, error: eError };
          }
        } finally {
          if (eHighWater > 0) {
            await deleteRangeAdaptive('kv', prefix, 'e_', eHighWater);
            state.highWaterEntriesKeys = 0;
            await writeJson(kvStatePath, state);
          }
        }
      }

      // Phase 2 (before 64 MiB fill, write-ahead crash-safe): 64 x 32 KiB byte-vs-count IPC disambiguation
      ipcByteVsCount = await probeIpcByteVsCount('kv', prefix, ttlSeconds, {
        onHighWater: async (hw) => {
          state.highWaterPayloadKeys = Math.max(state.highWaterPayloadKeys, hw);
          await writeJson(kvStatePath, state);
        },
      });
      state.highWaterPayloadKeys = 0;
      await writeJson(kvStatePath, state);

      // Phase 3: Main 64 MiB quota fill + large-value entries sweep + exact 2 MiB get-many-var binary search
      const fillStart = now();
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
        const remainingKeys = Math.max(1, Math.ceil((targetBytes - state.totalValueJsonBytes) / valueBytes));
        const batchCount = Math.min(keysPerCall, remainingKeys);
        state.highWaterMainKeys = Math.max(state.highWaterMainKeys, state.keysWritten + batchCount);
        await writeJson(kvStatePath, state);

        const res = await requestProbe({
          kind: 'kv',
          action: 'fill',
          prefix,
          keyPrefix: 's_',
          startIndex: state.keysWritten,
          count: batchCount,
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

        // Run entries sweep, getManyPayload, and get-many-var well before hitting 64 MiB quota
        if (state.keysWritten >= 100 && !pageAndGetManyProbed) {
          entriesLimitSweep = await probeEntriesOnLargeKeys(state.keysWritten);
          entriesPageProbe = entriesLimitSweep.largestPassingLimit
            ? {
              ok: true,
              requestedLimit: entriesLimitSweep.largestPassingLimit,
              returnedEntries: entriesLimitSweep.largestPassingReturnedEntries,
              returnedTotalBytes: entriesLimitSweep.largestPassingTotalBytes,
              hasCursor: entriesLimitSweep.hasCursorAtLargestPass,
              totalStoredKeysAtProbe: state.keysWritten,
              smallestFailingLimit: entriesLimitSweep.smallestFailingLimit,
              errorAtNextLimit: entriesLimitSweep.error,
            }
            : { ok: false, error: entriesLimitSweep.error };
          getManyPayload = await probeGetManyPayload('kv', prefix, 's_', state.keysWritten);
          if (getManyPayload?.limitHit && state.keysWritten >= 31 && getManyPayload.largestPassingKeys === 31) {
            state.varKeyCreated = true;
            await writeJson(kvStatePath, state);
            getManyExactBytes = await probeGetManyExactBytes('kv', prefix, 's_', 0, 31, ttlSeconds);
            state.varKeyCreated = false;
            await writeJson(kvStatePath, state);
          }
          pageAndGetManyProbed = true;
        }
      }

      if (!stoppedReason) stoppedReason = 'size-cap';
      storageElapsedSeconds = Number(((now() - fillStart) / 1000).toFixed(2));

      // Ensure entries-page-probe and get-many-payload run even if kv_storage hit before 100 keys
      if (!pageAndGetManyProbed && state.keysWritten > 0) {
        entriesLimitSweep = await probeEntriesOnLargeKeys(state.keysWritten);
        entriesPageProbe = entriesLimitSweep.largestPassingLimit
          ? {
            ok: true,
            requestedLimit: entriesLimitSweep.largestPassingLimit,
            returnedEntries: entriesLimitSweep.largestPassingReturnedEntries,
            returnedTotalBytes: entriesLimitSweep.largestPassingTotalBytes,
            hasCursor: entriesLimitSweep.hasCursorAtLargestPass,
            totalStoredKeysAtProbe: state.keysWritten,
            smallestFailingLimit: entriesLimitSweep.smallestFailingLimit,
            errorAtNextLimit: entriesLimitSweep.error,
          }
          : { ok: false, error: entriesLimitSweep.error };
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

    // Multi-invocation rate-limit & cross-bucket tests + plain op-limit checks run strictly AFTER cleanup & verify-empty
    const rateLimits = {};
    const opLimits = {};
    const maxRlCalls = Math.max(100, Number(env.TGCLOUD_KV_RL_MAX_CALLS) || 2_000);
    const maxRlSeconds = Math.max(5, Number(env.TGCLOUD_KV_RL_MAX_SECONDS) || 15);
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
        const modeStart = now();
        let attemptsPerCall = 500;
        let invocations = 0;
        let totalSucceeded = 0;
        let rateLimited = false;
        let retryAfter = null;
        let crossBucket = null;
        let stoppedByTimeBudget = false;
        let stoppedByFrozenClock = false;
        let clockFrozenAcrossAwait = false;
        let lastError = null;
        let modeStoppedReason = null;

        while (totalSucceeded < maxRlCalls && (now() - modeStart) / 1000 < maxRlSeconds) {
          const remaining = maxRlCalls - totalSucceeded;
          const reqAttempts = Math.min(attemptsPerCall, remaining);
          const res = await requestProbe({
            kind: 'kv',
            action: 'ratelimit',
            prefix,
            mode,
            attempts: reqAttempts,
            budgetMs: 1_800,
          });
          printProbe(res);
          invocations++;
          if (isWallTimerError(res) && attemptsPerCall > 50) {
            attemptsPerCall = Math.max(50, Math.floor(attemptsPerCall / 2));
            continue;
          }
          const rlVal = okValue(res);
          if (!rlVal || rlVal.ok === false) {
            lastError = extractProbeError(res);
            modeStoppedReason = 'error';
            break;
          }
          totalSucceeded += rlVal.succeeded ?? 0;
          if (rlVal.stoppedByTimeBudget) stoppedByTimeBudget = true;
          if (rlVal.stoppedByFrozenClock) stoppedByFrozenClock = true;
          if (rlVal.clockFrozenAcrossAwait) clockFrozenAcrossAwait = true;
          if (rlVal.rateLimited) {
            rateLimited = true;
            retryAfter = rlVal.retryAfter ?? null;
            crossBucket = rlVal.crossBucket ?? null;
            lastError = rlVal.error ?? null;
            modeStoppedReason = 'rate_limited';
            break;
          }
          if (rlVal.error) {
            lastError = rlVal.error;
            modeStoppedReason = 'error';
            break;
          }
          if ((rlVal.succeeded ?? 0) === 0) {
            modeStoppedReason = 'no_progress';
            break;
          }
        }
        if (!modeStoppedReason) {
          modeStoppedReason = totalSucceeded >= maxRlCalls ? 'call-cap' : 'time-cap';
        }
        rateLimits[mode] = {
          mode,
          invocations,
          attempts: maxRlCalls,
          succeeded: totalSucceeded,
          budgetMs: 1_800,
          elapsedSeconds: Number(((now() - modeStart) / 1000).toFixed(2)),
          rateLimited,
          retryAfter,
          crossBucket,
          stoppedByTimeBudget,
          stoppedByFrozenClock,
          clockFrozenAcrossAwait,
          stoppedReason: modeStoppedReason,
          ok: modeStoppedReason !== 'error',
          error: lastError,
        };

        if (i < modes.length - 1 && rateLimited) {
          const ra = parseRetryAfterSeconds(retryAfter);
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

      // Check plain kv.get / kv.set for any per-run op cap or rate limit
      for (const op of ['get', 'set']) {
        const opRes = await requestProbe({
          kind: 'kv',
          action: 'op-limit',
          prefix,
          op,
          maxOps: 2_000,
          concurrency: 10,
          budgetMs: 1_800,
          ttl: 60,
        });
        printProbe(opRes);
        opLimits[op] = okValue(opRes) ?? { ok: false, error: extractProbeError(opRes) };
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
      totalPhaseElapsedSeconds: Number(((now() - phaseStart) / 1000).toFixed(2)),
      boundaries,
      entriesSmallValueProbe,
      entriesPageProbe,
      entriesLimitSweep,
      getManyPayload,
      getManyExactBytes,
      ipcByteVsCount,
      storage: {
        limitConfirmed,
        stoppedReason,
        maxMiBCap: maxMiB,
        maxSecondsCap: maxSeconds,
        ttlSeconds,
        elapsedSeconds: storageElapsedSeconds,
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
      opLimits,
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

      // CPU boundary under tasks/capacityProbe with higher 120s RPC timeout (includes passing steps before 1s cap)
      const cpuSteps = [100_000_000, 500_000_000, 1_000_000_000, 2_000_000_000, 4_000_000_000, 8_000_000_000, 16_000_000_000, 30_000_000_000];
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

      // Explicit Wall-Clock Timer probe on tasks/capacityProbe (via /manage/run)
      taskContext.wallClock = await probeWallClock({
        moduleName: 'tasks/capacityProbe',
        ctx: taskRunOpts.ctx,
        timeoutMs: 45_000,
        escalateBeyond5s: true,
      });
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

  if (phase === 'sandbox') {
    const appId = await probeAppId();
    const KiB = 1024;
    const MiB = 1024 * 1024;

    // 1. Explicit Wall-Clock Timer on endpoints/capacityProbe (sdk-io primary + optional fetch-delay)
    const wallClock = await probeWallClock({
      moduleName: 'endpoints/capacityProbe',
      timeoutMs: 30_000,
      escalateBeyond5s: false,
    });

    // Helper for ascending + 1 KiB binary search of /manage/run payload sizes (with compact logging)
    async function probeSizeBoundary(testFn, sizes = [64 * KiB, 256 * KiB, 512 * KiB, MiB, 2 * MiB, 4 * MiB, 8 * MiB, 16 * MiB]) {
      let low = 0;
      let high = null;
      let failError = null;
      let failHttpStatus = null;
      let failWallTimer = false;
      for (const bytes of sizes) {
        const res = await testFn(bytes);
        printProbe(res);
        if (res.ok && res.value?.ok !== false) {
          low = bytes;
        } else {
          high = bytes;
          failError = extractProbeError(res);
          failHttpStatus = res.httpStatus ?? null;
          failWallTimer = isWallTimerError(res);
          break;
        }
      }
      if (low > 0 && high !== null) {
        while (high - low > KiB) {
          const mid = low + Math.floor((high - low) / 2);
          const aligned = Math.max(low + 1, Math.floor(mid / KiB) * KiB);
          const candidate = aligned >= high ? mid : aligned;
          const res = await testFn(candidate);
          printProbe(res);
          if (res.ok && res.value?.ok !== false) {
            low = candidate;
          } else {
            high = candidate;
            failError = extractProbeError(res);
            failHttpStatus = res.httpStatus ?? null;
            failWallTimer = isWallTimerError(res);
          }
        }
      }
      return {
        largestPassingBytes: low > 0 ? low : null,
        smallestFailingBytes: high,
        limitConfirmed: high !== null,
        granularityBytes: KiB,
        failHttpStatus,
        wallTimerExceeded: failWallTimer,
        error: failError,
      };
    }

    // 2. /manage/run request args JSON size, module sources JS size, and return JSON payload size
    const argsSize = await probeSizeBoundary((bytes) =>
      requestProbe(
        { kind: 'echo-size', payload: 'a'.repeat(Math.max(1, bytes - 36)) },
        { redactLargePayloads: true },
      ));

    const sourceHeader = 'export default function () { return { ok: true }; }\n// ';
    const sourcesSize = await probeSizeBoundary((bytes) => {
      const padLen = Math.max(1, bytes - sourceHeader.length);
      return requestProbe(
        { kind: 'noop' },
        { customSource: sourceHeader + 'x'.repeat(padLen), redactLargePayloads: true },
      );
    });

    const returnSize = await probeSizeBoundary((bytes) =>
      requestProbe(
        { kind: 'return-size', bytes },
        { redactLargePayloads: true },
      ));

    // 3. console.log capture limits (single-line M truncation, entry count cap, total captured bytes cap)
    const singleLineRuns = [];
    let singleLineTruncatedAtChars = null;
    let singleLineMaxCapturedChars = null;
    for (const chars of [1024, 4096, 16_384, 65_536]) {
      const res = await requestProbe(
        { kind: 'console-probe', mode: 'single-line', chars },
        { redactLargePayloads: true },
      );
      printProbe(res);
      const first = res.logStats?.firstEntry ?? null;
      singleLineRuns.push({
        emittedChars: chars,
        ok: res.ok,
        capturedChars: first?.chars ?? null,
        truncated: first?.truncated ?? null,
        error: extractProbeError(res),
      });
      if (first?.truncated && singleLineTruncatedAtChars === null) {
        singleLineTruncatedAtChars = first.chars;
      }
      if (Number.isFinite(first?.chars)) {
        singleLineMaxCapturedChars = Math.max(singleLineMaxCapturedChars ?? 0, first.chars);
      }
      if (first?.truncated || !res.ok) break;
    }

    const entryCountRuns = [];
    let maxCapturedEntries = null;
    let entryCapObserved = false;
    for (const count of [100, 500, 1_000, 5_000, 10_000]) {
      const res = await requestProbe(
        { kind: 'console-probe', mode: 'entry-count', count },
        { redactLargePayloads: true },
      );
      printProbe(res);
      const captured = res.logStats?.count ?? null;
      entryCountRuns.push({
        emitted: count,
        ok: res.ok,
        captured,
        serverMs: res.serverMs ?? null,
        error: extractProbeError(res),
      });
      if (Number.isFinite(captured)) {
        maxCapturedEntries = Math.max(maxCapturedEntries ?? 0, captured);
        if (captured < count) {
          entryCapObserved = true;
          break;
        }
      }
      if (!res.ok) break;
    }

    const safeLineChars = Math.min(1024, Math.max(64, (singleLineTruncatedAtChars ?? 1024) - 32));
    const totalBytesRuns = [];
    let maxCapturedLogBytes = null;
    let totalBytesCapObserved = false;
    for (const count of [64, 256, 1_024, 2_048]) {
      const res = await requestProbe(
        { kind: 'console-probe', mode: 'total-bytes', count, lineChars: safeLineChars },
        { redactLargePayloads: true },
      );
      printProbe(res);
      const capturedEntries = res.logStats?.count ?? null;
      const capturedBytes = res.logStats?.totalUtf8Bytes ?? null;
      const truncatedEntries = res.logStats?.truncatedCount ?? 0;
      totalBytesRuns.push({
        emittedEntries: count,
        lineChars: safeLineChars,
        emittedBytes: count * safeLineChars,
        ok: res.ok,
        capturedEntries,
        capturedBytes,
        truncatedEntries,
        error: extractProbeError(res),
      });
      if (Number.isFinite(capturedBytes)) {
        maxCapturedLogBytes = Math.max(maxCapturedLogBytes ?? 0, capturedBytes);
      }
      if (!res.ok || (Number.isFinite(capturedEntries) && capturedEntries < count) || truncatedEntries > 0) {
        totalBytesCapObserved = true;
        break;
      }
    }

    const consoleLogs = {
      singleLine: {
        truncated: singleLineTruncatedAtChars !== null,
        truncatedAtChars: singleLineTruncatedAtChars,
        maxCapturedChars: singleLineMaxCapturedChars,
        runs: singleLineRuns,
      },
      entryCount: {
        capObserved: entryCapObserved,
        maxCapturedEntries,
        runs: entryCountRuns,
      },
      totalBytes: {
        capObserved: totalBytesCapObserved,
        lineCharsUsed: safeLineChars,
        maxCapturedBytes: maxCapturedLogBytes,
        runs: totalBytesRuns,
      },
    };

    // 4. Outbound fetch practical limits (strictly separating wall_timer_exceeded, platform_rejection, upstream_http_error)
    const candidateBases = [
      env.TGCLOUD_FETCH_BASE_URL ? String(env.TGCLOUD_FETCH_BASE_URL).replace(/\/+$/, '') : null,
      'https://httpbun.com',
      'https://postman-echo.com',
      'https://httpbin.org',
    ].filter((u) => typeof u === 'string' && u.startsWith('https://'));

    let activeBase = null;
    const connectivityChecks = [];
    for (const base of candidateBases) {
      const res = await requestProbe({ kind: 'fetch-probe', action: 'single', url: `${base}/get`, method: 'GET' });
      printProbe(res);
      const outcomeClass = classifyFetchOutcome(res);
      connectivityChecks.push({
        base,
        outcomeClass,
        httpStatus: res.value?.httpStatus ?? null,
        serverMs: res.serverMs ?? null,
        error: extractProbeError(res),
      });
      if (outcomeClass === 'ok') {
        activeBase = base;
        break;
      }
    }

    const ssrfRes = await requestProbe({ kind: 'fetch-probe', action: 'ssrf-check' });
    printProbe(ssrfRes);
    const ssrf = okValue(ssrfRes) ?? { ok: false, error: extractProbeError(ssrfRes) };

    const redirects = { tested: false, host: null, largestPassingHops: null, smallestFailingHops: null, failOutcomeClass: null, error: null, runs: [] };
    const redirectCandidates = activeBase
      ? [activeBase, ...candidateBases.filter(b => b !== activeBase)]
      : candidateBases;
    let redirectBase = null;
    for (const base of redirectCandidates) {
      const r1 = await requestProbe({ kind: 'fetch-probe', action: 'single', url: `${base}/redirect/1`, method: 'GET' });
      printProbe(r1);
      if (classifyFetchOutcome(r1) === 'ok') {
        redirectBase = base;
        redirects.tested = true;
        redirects.host = base;
        redirects.largestPassingHops = 1;
        redirects.runs.push({ hops: 1, outcomeClass: 'ok', httpStatus: r1.value?.httpStatus ?? null, serverMs: r1.serverMs ?? null });
        break;
      }
    }
    if (redirectBase) {
      for (const hops of [5, 10, 19, 20, 21, 25]) {
        const r = await requestProbe({ kind: 'fetch-probe', action: 'single', url: `${redirectBase}/redirect/${hops}`, method: 'GET' });
        printProbe(r);
        const outcomeClass = classifyFetchOutcome(r);
        redirects.runs.push({
          hops,
          outcomeClass,
          httpStatus: r.value?.httpStatus ?? null,
          serverMs: r.serverMs ?? null,
          error: extractProbeError(r),
        });
        if (outcomeClass === 'ok') {
          redirects.largestPassingHops = hops;
        } else {
          redirects.smallestFailingHops = hops;
          redirects.failOutcomeClass = outcomeClass;
          redirects.error = extractProbeError(r);
          break;
        }
      }
    }

    const burstTarget = activeBase ? `${activeBase}/status/200` : 'https://example.com/';
    const burstRuns = [];
    let largestCleanBurst = null;
    let burstFailOutcome = null;
    for (const count of [10, 20, 50, 100]) {
      const r = await requestProbe({
        kind: 'fetch-probe',
        action: 'burst',
        url: burstTarget,
        count,
        concurrency: Math.min(count, 25),
        budgetMs: 1_800,
      });
      printProbe(r);
      const outcomeClass = classifyFetchOutcome(r);
      const val = okValue(r);
      burstRuns.push({
        requested: count,
        outcomeClass,
        attempted: val?.attempted ?? null,
        succeeded: val?.succeeded ?? null,
        httpStatusCounts: val?.httpStatusCounts ?? null,
        platformErrorCount: val?.platformErrorCount ?? null,
        stoppedByTimeBudget: val?.stoppedByTimeBudget ?? null,
        stoppedByFrozenClock: val?.stoppedByFrozenClock ?? null,
        clockFrozenAcrossAwait: val?.clockFrozenAcrossAwait ?? null,
        serverMs: r.serverMs ?? null,
        error: extractProbeError(r),
      });
      if (outcomeClass === 'ok' && val?.attempted === count && val?.succeeded === count) {
        largestCleanBurst = count;
      } else if (outcomeClass !== 'ok') {
        burstFailOutcome = outcomeClass;
        break;
      } else if (val?.stoppedByTimeBudget || val?.stoppedByFrozenClock) {
        break;
      }
    }

    const requestBody = {
      tested: Boolean(activeBase),
      host: activeBase,
      largestPassingBytes: null,
      smallestFailingBytes: null,
      failOutcomeClass: null,
      failHttpStatus: null,
      error: null,
      runs: [],
    };
    if (activeBase) {
      for (const bodyBytes of [
        64 * KiB,
        512 * KiB,
        MiB,
        2 * MiB,
        5 * MiB,
        10 * MiB,
        20 * MiB,
        30 * MiB,
        40 * MiB,
        50 * MiB,
      ]) {
        const r = await requestProbe({
          kind: 'fetch-probe',
          action: 'single',
          url: `${activeBase}/post`,
          method: 'POST',
          bodyBytes,
          readBody: false,
        });
        printProbe(r);
        const outcomeClass = classifyFetchOutcome(r);
        requestBody.runs.push({
          bodyBytes,
          outcomeClass,
          httpStatus: r.value?.httpStatus ?? null,
          serverMs: r.serverMs ?? null,
          error: extractProbeError(r),
        });
        if (outcomeClass === 'ok') {
          requestBody.largestPassingBytes = bodyBytes;
        } else {
          requestBody.smallestFailingBytes = bodyBytes;
          requestBody.failOutcomeClass = outcomeClass;
          requestBody.failHttpStatus = r.value?.httpStatus ?? null;
          requestBody.error = extractProbeError(r);
          break;
        }
      }

      if (
        requestBody.failOutcomeClass === 'platform_rejection' &&
        requestBody.largestPassingBytes !== null &&
        requestBody.smallestFailingBytes !== null
      ) {
        let low = requestBody.largestPassingBytes;
        let high = requestBody.smallestFailingBytes;
        while (high - low > MiB) {
          const midMiB = Math.floor((low + high) / (2 * MiB));
          const mid = Math.max(low + MiB, midMiB * MiB);
          if (mid >= high) break;
          const r = await requestProbe({
            kind: 'fetch-probe',
            action: 'single',
            url: `${activeBase}/post`,
            method: 'POST',
            bodyBytes: mid,
            readBody: false,
          });
          printProbe(r);
          const outcomeClass = classifyFetchOutcome(r);
          requestBody.runs.push({
            bodyBytes: mid,
            outcomeClass,
            httpStatus: r.value?.httpStatus ?? null,
            serverMs: r.serverMs ?? null,
            error: extractProbeError(r),
          });
          if (outcomeClass === 'ok') {
            low = mid;
            requestBody.largestPassingBytes = mid;
          } else {
            high = mid;
            requestBody.smallestFailingBytes = mid;
            requestBody.failOutcomeClass = outcomeClass;
            requestBody.failHttpStatus = r.value?.httpStatus ?? null;
            requestBody.error = extractProbeError(r);
            if (outcomeClass !== 'platform_rejection') break;
          }
        }
      }
    }

    const report = {
      cliVersion,
      measuredAt: new Date().toISOString(),
      appId,
      wallClock,
      manageRunPayloads: {
        argsSize,
        sourcesSize,
        returnSize,
      },
      consoleLogs,
      outboundFetch: {
        activeBase,
        connectivityChecks,
        ssrf,
        redirects,
        burst: {
          target: burstTarget,
          largestCleanBurst,
          failOutcomeClass: burstFailOutcome,
          runs: burstRuns,
        },
        requestBody,
      },
    };
    await writeJson(reportPath('sandbox-limits.json'), report);
    log(JSON.stringify(report));
    return report;
  }

  throw new Error(
    'Expected metadata, single, memory, cpu, parallel, manage-ratelimit, confirm, sqlite, storage, storage-cleanup, cache, kv, kv-cleanup, tasks, sandbox, deployed, deployed-cleanup or cleanup',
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
