import * as sdk from 'sdk';

const KV_TTL_SECONDS = 3600;
const ALLOWED_KEY_PREFIXES = ['p_', 's_', 'b_'];

function integer(value, minimum, maximum) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`Expected an integer between ${minimum} and ${maximum}`);
  }
  return value;
}

function assertProbePrefix(prefix) {
  if (typeof prefix !== 'string' || !/^__tg_probe_[a-f0-9]{12}:$/.test(prefix)) {
    throw new Error('Invalid probe key prefix');
  }
  return prefix;
}

function assertResultKey(key) {
  if (typeof key !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(key)) {
    throw new Error('Invalid probe result key');
  }
  return key;
}

function isV8ArrayIndexKey(key) {
  if (typeof key !== 'string' || key.length === 0 || key.length > 10) return false;
  if (key === '0') return true;
  if (key[0] < '1' || key[0] > '9') return false;
  for (let i = 1; i < key.length; i++) {
    if (key[i] < '0' || key[i] > '9') return false;
  }
  return Number(key) <= 4_294_967_294;
}

function toJsonSafe(value, seen = new WeakSet(), depth = 0) {
  if (value === null) return null;
  const type = typeof value;
  if (type === 'boolean' || type === 'string') return value;
  if (type === 'number') return Number.isFinite(value) ? value : null;
  if (type === 'bigint') return value.toString();
  if (type === 'undefined' || type === 'function' || type === 'symbol') return undefined;
  if (depth > 12) return '[MaxDepth]';
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => {
        const safe = toJsonSafe(item, seen, depth + 1);
        return safe === undefined ? null : safe;
      });
    }
    if (value instanceof Error) {
      const errObj = {
        name: typeof value.name === 'string' ? value.name : 'Error',
        message: String(value.message ?? value),
      };
      for (const key of Object.keys(value)) {
        if (key === 'name' || key === 'message') continue;
        const outKey = isV8ArrayIndexKey(key) ? `k_${key}` : key;
        try {
          const safe = toJsonSafe(value[key], seen, depth + 1);
          if (safe !== undefined) errObj[outKey] = safe;
        } catch {
          errObj[outKey] = '[Unreadable]';
        }
      }
      return errObj;
    }
    const out = {};
    for (const key of Object.keys(value)) {
      const outKey = isV8ArrayIndexKey(key) ? `k_${key}` : key;
      try {
        const safe = toJsonSafe(value[key], seen, depth + 1);
        if (safe !== undefined) out[outKey] = safe;
      } catch {
        out[outKey] = '[Unreadable]';
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function serializeError(error) {
  if (!error) return null;
  return {
    name: typeof error?.name === 'string' ? error.name : 'Error',
    message: String(error?.message ?? error),
    type: error?.type != null ? (toJsonSafe(error.type) ?? null) : null,
    description: error?.description != null ? (toJsonSafe(error.description) ?? null) : null,
    parameters: error?.parameters !== undefined ? (toJsonSafe(error.parameters) ?? null) : null,
  };
}

async function refreshClock(prefix) {
  try {
    if (sdk.cache && typeof sdk.cache.get === 'function') {
      await sdk.cache.get(`${prefix}clock_tick`);
    } else if (sdk.db && typeof sdk.db.get === 'function') {
      await sdk.db.get('SELECT 1 AS ok');
    }
  } catch {}
  return Date.now();
}

async function writeResult(fullKey, value) {
  await sdk.kv.set(fullKey, toJsonSafe(value), { ttl: KV_TTL_SECONDS });
}

export default async function (input = {}, ctx = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return;
  if (input.noop === true || input.action === 'noop') return;

  const prefix = assertProbePrefix(input.prefix);
  const resultKey = assertResultKey(input.resultKey);
  const fullKey = `${prefix}${resultKey}`;
  const startedAt = Date.now();
  const ctxTask = toJsonSafe(ctx?.task ?? null) ?? null;

  if (input.action === 'smoke') {
    const endedAt = await refreshClock(prefix);
    await writeResult(fullKey, {
      status: 'completed',
      action: 'smoke',
      startedAt,
      endedAt,
      elapsedMs: endedAt - startedAt,
      ctxTask,
    });
    return;
  }

  if (input.action === 'cpu-slices') {
    const sliceIterations = integer(input.sliceIterations ?? 100_000_000, 1_000, 2_000_000_000);
    const maxSlices = integer(input.maxSlices ?? 600, 1, 2_000);
    const maxSeconds = integer(input.maxSeconds ?? 65, 1, 300);
    let checksum = 0x12345678;

    await writeResult(fullKey, {
      status: 'started',
      action: 'cpu-slices',
      slice: 0,
      totalIterations: 0,
      sliceIterations,
      maxSeconds,
      startedAt,
      lastAt: startedAt,
      elapsedMs: 0,
      stoppedByCap: false,
      ctxTask,
    });

    let completedSlices = 0;
    let lastAt = startedAt;
    for (let slice = 1; slice <= maxSlices; slice++) {
      for (let i = 0; i < sliceIterations; i++) {
        checksum ^= checksum << 13;
        checksum ^= checksum >>> 17;
        checksum ^= checksum << 5;
      }
      completedSlices = slice;
      lastAt = await refreshClock(prefix);
      const elapsedMs = lastAt - startedAt;
      const reachedCap = elapsedMs >= maxSeconds * 1000;
      await writeResult(fullKey, {
        status: reachedCap ? 'completed' : 'running',
        action: 'cpu-slices',
        slice,
        totalIterations: slice * sliceIterations,
        sliceIterations,
        maxSeconds,
        checksum: checksum >>> 0,
        startedAt,
        lastAt,
        ...(reachedCap ? { endedAt: lastAt, stopReason: 'max-seconds' } : {}),
        elapsedMs,
        stoppedByCap: reachedCap,
        ctxTask,
      });
      if (reachedCap) return;
    }

    await writeResult(fullKey, {
      status: 'completed',
      action: 'cpu-slices',
      slice: completedSlices,
      totalIterations: completedSlices * sliceIterations,
      sliceIterations,
      maxSeconds,
      checksum: checksum >>> 0,
      startedAt,
      endedAt: lastAt,
      lastAt,
      elapsedMs: lastAt - startedAt,
      stoppedByCap: true,
      stopReason: 'max-slices',
      ctxTask,
    });
    return;
  }

  if (input.action === 'cpu-sync') {
    const iterations = integer(input.iterations, 1, 100_000_000_000);
    await writeResult(fullKey, {
      status: 'started',
      action: 'cpu-sync',
      iterations,
      startedAt,
      ctxTask,
    });

    let checksum = 0x12345678;
    for (let i = 0; i < iterations; i++) {
      checksum ^= checksum << 13;
      checksum ^= checksum >>> 17;
      checksum ^= checksum << 5;
    }
    const endedAt = await refreshClock(prefix);
    await writeResult(fullKey, {
      status: 'completed',
      action: 'cpu-sync',
      iterations,
      checksum: checksum >>> 0,
      startedAt,
      endedAt,
      elapsedMs: endedAt - startedAt,
      ctxTask,
    });
    return;
  }

  if (input.action === 'wall-clock') {
    const targetSeconds = integer(input.targetSeconds ?? 120, 1, 300);
    const forceMode = input.forceMode ?? 'auto';
    if (!['auto', 'sdk-io'].includes(forceMode)) throw new Error('Invalid wall-clock forceMode');
    const rawHosts = Array.isArray(input.delayHosts)
      ? input.delayHosts
      : ['https://httpbun.com', 'https://postman-echo.com', 'https://httpbin.org'];
    const delayHosts = rawHosts
      .filter((u) => typeof u === 'string' && /^https:\/\/[^\s]{1,200}$/.test(u))
      .map((u) => u.replace(/\/+$/, ''));

    let hostIdx = forceMode === 'sdk-io' || typeof sdk.fetch !== 'function' ? delayHosts.length : 0;
    let modeUsed = hostIdx < delayHosts.length ? 'fetch-delay' : 'sdk-io';
    let activeHost = hostIdx < delayHosts.length ? delayHosts[hostIdx] : null;
    let fallbackReason = forceMode === 'sdk-io' ? 'forced-sdk-io' : null;
    let calls = 0;
    let heartbeats = 0;

    await writeResult(fullKey, {
      status: 'started',
      action: 'wall-clock',
      targetSeconds,
      modeUsed,
      host: activeHost,
      fallbackReason,
      calls: 0,
      heartbeats: 0,
      startedAt,
      lastAt: startedAt,
      elapsedMs: 0,
      stoppedByCap: false,
      ctxTask,
    });

    while (true) {
      const nowBefore = Date.now();
      const elapsedSec = (nowBefore - startedAt) / 1000;
      if (elapsedSec >= targetSeconds) break;

      if (hostIdx < delayHosts.length) {
        const remainingSec = targetSeconds - elapsedSec;
        const desiredStep = elapsedSec < 10 ? 1 : (elapsedSec < 60 ? 2 : 5);
        const stepSec = Math.max(1, Math.min(desiredStep, Math.ceil(remainingSec)));
        const host = delayHosts[hostIdx];
        let stepOk = false;
        try {
          const res = await sdk.fetch(`${host}/delay/${stepSec}`);
          calls++;
          if (res.ok) {
            try { await res.text(); } catch {}
            stepOk = true;
            modeUsed = 'fetch-delay';
            activeHost = host;
          } else {
            fallbackReason = `HTTP ${res.status} from ${host}`;
            hostIdx++;
          }
        } catch (err) {
          calls++;
          fallbackReason = String(err?.message ?? err);
          hostIdx++;
        }
        if (!stepOk) {
          if (hostIdx < delayHosts.length) {
            activeHost = delayHosts[hostIdx];
            continue;
          }
          modeUsed = 'sdk-io';
          activeHost = null;
        }
      }

      if (hostIdx >= delayHosts.length) {
        modeUsed = 'sdk-io';
        activeHost = null;
        const stepStart = Date.now();
        let stepCalls = 0;
        while (stepCalls < 5_000) {
          if (sdk.cache && typeof sdk.cache.get === 'function') {
            await sdk.cache.get(`${prefix}wall_miss`);
          } else {
            await sdk.db.get('SELECT 1 AS ok');
          }
          calls++;
          stepCalls++;
          if (Date.now() - stepStart >= 1_000) break;
        }
      }

      heartbeats++;
      const lastAt = Date.now();
      const elapsedMs = lastAt - startedAt;
      const clockFrozen = elapsedMs === 0 && heartbeats >= 3;
      const reachedCap = elapsedMs >= targetSeconds * 1000 || clockFrozen;
      await writeResult(fullKey, {
        status: reachedCap ? 'completed' : 'running',
        action: 'wall-clock',
        targetSeconds,
        modeUsed,
        host: activeHost,
        fallbackReason,
        calls,
        heartbeats,
        startedAt,
        lastAt,
        ...(reachedCap ? { endedAt: lastAt, stopReason: clockFrozen ? 'clock-frozen' : 'target-seconds' } : {}),
        elapsedMs,
        stoppedByCap: reachedCap,
        ctxTask,
      });
      if (reachedCap) return;
    }

    const endedAt = Date.now();
    await writeResult(fullKey, {
      status: 'completed',
      action: 'wall-clock',
      targetSeconds,
      modeUsed,
      host: activeHost,
      fallbackReason,
      calls,
      heartbeats,
      startedAt,
      endedAt,
      lastAt: endedAt,
      elapsedMs: endedAt - startedAt,
      stoppedByCap: true,
      ctxTask,
    });
    return;
  }

  if (input.action === 'memory') {
    const memKind = input.memKind;
    if (!['heap', 'arrayBuffer'].includes(memKind)) throw new Error('Invalid memory kind');
    const mib = integer(input.mib, 1, 1024);

    await writeResult(fullKey, {
      status: 'started',
      action: 'memory',
      memKind,
      mib,
      startedAt,
      ctxTask,
    });

    let verifiedPages = 0;
    let checksum = 0;
    if (memKind === 'heap') {
      const blocks = [];
      for (let i = 0; i < mib; i++) {
        const block = new Array((1024 * 1024) / 8);
        block.fill(i + 0.5);
        blocks.push(block);
      }
      for (let i = 0; i < blocks.length; i++) {
        const block = blocks[i];
        const expected = i + 0.5;
        for (let offset = 0; offset < block.length; offset += 4096) {
          if (block[offset] !== expected) throw new Error('Heap verification failed');
          verifiedPages++;
        }
        if (block[block.length - 1] !== expected) throw new Error('Heap edge verification failed');
        checksum += block[0] + block[block.length - 1];
      }
    } else {
      const bytes = mib * 1024 * 1024;
      const buffer = new ArrayBuffer(bytes);
      for (let offset = 0; offset < bytes; offset += 16 * 1024 * 1024) {
        const len = Math.min(16 * 1024 * 1024, bytes - offset);
        new Uint8Array(buffer, offset, len).fill(0xa5);
      }
      for (let offset = 0; offset < bytes; offset += 16 * 1024 * 1024) {
        const len = Math.min(16 * 1024 * 1024, bytes - offset);
        const view = new Uint8Array(buffer, offset, len);
        for (let i = 0; i < view.length; i += 4096) {
          if (view[i] !== 0xa5) throw new Error('ArrayBuffer verification failed');
          verifiedPages++;
        }
      }
      checksum = new Uint8Array(buffer, 0, 1)[0] + new Uint8Array(buffer, bytes - 1, 1)[0];
    }

    const endedAt = await refreshClock(prefix);
    await writeResult(fullKey, {
      status: 'completed',
      action: 'memory',
      memKind,
      mib,
      verifiedPages,
      checksum,
      startedAt,
      endedAt,
      elapsedMs: endedAt - startedAt,
      ctxTask,
    });
    return;
  }

  if (input.action === 'ipc') {
    const ipcKind = input.ipcKind;
    if (!['db-all', 'kv-get-many'].includes(ipcKind)) throw new Error('Invalid ipcKind');
    const count = integer(input.count, 1, 100);
    const cellBytes = integer(input.cellBytes ?? 65_536, 64, 262_144);
    const keyPrefix = input.keyPrefix ?? 'p_';
    if (!ALLOWED_KEY_PREFIXES.includes(keyPrefix)) throw new Error('Invalid ipc keyPrefix');

    await writeResult(fullKey, {
      status: 'started',
      action: 'ipc',
      ipcKind,
      count,
      startedAt,
      ctxTask,
    });

    try {
      let returned = 0;
      let totalBytes = 0;
      if (ipcKind === 'db-all') {
        const rows = await sdk.db.all(
          'WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r WHERE n < :rows) SELECT n, randomblob(:sz) AS payload FROM r',
          { ':rows': count, ':sz': cellBytes },
        );
        returned = Array.isArray(rows) ? rows.length : 0;
        for (const row of Array.isArray(rows) ? rows : []) {
          const p = row?.payload;
          if (p && Number.isFinite(p.byteLength)) totalBytes += p.byteLength;
        }
      } else {
        const keys = Array.from({ length: count }, (_, i) => `${prefix}${keyPrefix}${i}`);
        const values = await sdk.kv.getMany(keys);
        for (const v of Array.isArray(values) ? values : []) {
          if (v !== null && v !== undefined) {
            returned++;
            totalBytes += JSON.stringify(v).length;
          }
        }
      }
      const endedAt = await refreshClock(prefix);
      await writeResult(fullKey, {
        status: 'completed',
        action: 'ipc',
        ipcKind,
        count,
        returned,
        totalBytes,
        ok: returned === count,
        startedAt,
        endedAt,
        elapsedMs: endedAt - startedAt,
        ctxTask,
      });
    } catch (error) {
      const endedAt = Date.now();
      await writeResult(fullKey, {
        status: 'error',
        action: 'ipc',
        ipcKind,
        count,
        ok: false,
        error: serializeError(error),
        startedAt,
        endedAt,
        elapsedMs: endedAt - startedAt,
        ctxTask,
      });
    }
    return;
  }

  if (input.action === 'concurrency-slot') {
    const slot = integer(input.slot, 0, 200);
    const targetMs = integer(input.targetMs ?? 1_500, 100, 10_000);
    const slotStartedAt = Date.now();
    let calls = 0;
    while (calls < 20_000) {
      if (sdk.cache && typeof sdk.cache.get === 'function') {
        await sdk.cache.get(`${prefix}conc_miss_${slot}`);
      } else {
        await sdk.db.get('SELECT 1 AS ok');
      }
      calls++;
      if (Date.now() - slotStartedAt >= targetMs) break;
    }
    const endedAt = Date.now();
    await writeResult(fullKey, {
      status: 'completed',
      action: 'concurrency-slot',
      slot,
      targetMs,
      calls,
      startedAt: slotStartedAt,
      endedAt,
      elapsedMs: endedAt - slotStartedAt,
      ctxTask,
    });
    return;
  }

  throw new Error('Unknown probeWorker action');
}
