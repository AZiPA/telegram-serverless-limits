import * as sdk from 'sdk';

function integer(value, minimum, maximum) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`Expected an integer between ${minimum} and ${maximum}`);
  }
  return value;
}

const ALLOWED_KEY_PREFIXES = ['b_', 's_', 'r_', 'p_', 'e_'];

function assertProbePrefix(prefix) {
  if (typeof prefix !== 'string' || !/^__tg_probe_[a-f0-9]{12}:$/.test(prefix)) {
    throw new Error('Invalid probe key prefix');
  }
  return prefix;
}

function assertProbeTableName(table) {
  if (typeof table !== 'string' || !/^__tg_probe_[a-f0-9]{12}$/.test(table)) {
    throw new Error('Invalid probe table name');
  }
  return table;
}

function assertHttpsUrl(url) {
  if (typeof url !== 'string' || !/^https:\/\/[^\s]{1,2000}$/.test(url)) {
    throw new Error('Expected a valid https:// URL');
  }
  return url;
}

function createClockGuard(
  startedAt,
  budgetMs,
  { frozenDetectCalls = 50, frozenCapCalls = 250, allowFrozenToWallLimit = false } = {},
) {
  let calls = 0;
  let clockAdvanced = false;
  let clockFrozenAcrossAwait = false;
  return {
    tick(increment = 1) {
      calls += increment;
      const now = Date.now();
      if (now > startedAt) {
        clockAdvanced = true;
      } else if (calls >= frozenDetectCalls) {
        clockFrozenAcrossAwait = true;
      }
    },
    shouldStop() {
      const now = Date.now();
      if (now > startedAt) {
        clockAdvanced = true;
        return now - startedAt >= budgetMs ? 'time-budget' : null;
      }
      if (!allowFrozenToWallLimit && clockFrozenAcrossAwait && calls >= frozenCapCalls) {
        return 'clock-frozen-cap';
      }
      return null;
    },
    state() {
      const endedAt = Date.now();
      if (endedAt > startedAt) clockAdvanced = true;
      return {
        endedAt,
        elapsedMs: endedAt - startedAt,
        clockAdvanced,
        clockFrozenAcrossAwait: !clockAdvanced && clockFrozenAcrossAwait,
      };
    },
  };
}

function parseColumnsFromCreateSql(createSql) {
  if (typeof createSql !== 'string') return [];
  const start = createSql.indexOf('(');
  const end = createSql.lastIndexOf(')');
  if (start === -1 || end <= start) return [];
  const body = createSql.slice(start + 1, end);
  const parts = [];
  let depth = 0;
  let quote = null;
  let current = '';
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (quote) {
      current += ch;
      if (ch === quote) {
        if (body[i + 1] === quote) {
          current += body[++i];
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      current += ch;
    } else if (ch === '[') {
      quote = ']';
      current += ch;
    } else if (ch === '(') {
      depth++;
      current += ch;
    } else if (ch === ')') {
      depth = Math.max(0, depth - 1);
      current += ch;
    } else if (ch === ',' && depth === 0) {
      parts.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());
  const cols = [];
  for (const part of parts) {
    if (/^(?:PRIMARY\s+KEY|UNIQUE|CHECK|FOREIGN\s+KEY|CONSTRAINT)\b/i.test(part)) continue;
    let match;
    if ((match = part.match(/^"((?:""|[^"])+)"/))) {
      cols.push(match[1].replace(/""/g, '"'));
    } else if ((match = part.match(/^`((?:``|[^`])+)`/))) {
      cols.push(match[1].replace(/``/g, '`'));
    } else if ((match = part.match(/^\[([^\]]+)\]/))) {
      cols.push(match[1]);
    } else if ((match = part.match(/^([A-Za-z_][A-Za-z0-9_$]*)/))) {
      cols.push(match[1]);
    }
  }
  return cols;
}

function assertFakeTaskName(name) {
  if (typeof name !== 'string' || !/^__tg_probe_nonexistent_[a-f0-9]{12}$/.test(name)) {
    throw new Error('Invalid probe task name');
  }
  return name;
}

function utf8ByteLength(str) {
  let bytes = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function buildJsonString(targetSize, encoding = 'ascii') {
  const contentUnits = targetSize - 2;
  if (encoding === 'ascii') return 'a'.repeat(contentUnits);
  if (encoding === 'utf8') {
    const euros = Math.floor(contentUnits / 3);
    const pad = contentUnits - euros * 3;
    return '\u20AC'.repeat(euros) + 'a'.repeat(pad);
  }
  if (encoding === 'utf16') {
    return '\u20AC'.repeat(contentUnits);
  }
  throw new Error('Unknown value encoding');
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

function safeObjectKey(key) {
  return isV8ArrayIndexKey(key) ? `k_${key}` : key;
}

function toJsonSafe(value, seen = new WeakSet(), depth = 0) {
  if (value === null) return null;
  const type = typeof value;
  if (type === 'boolean' || type === 'string') return value;
  if (type === 'number') return Number.isFinite(value) ? value : null;
  if (type === 'bigint') return value.toString();
  if (type === 'undefined' || type === 'function' || type === 'symbol') return undefined;
  if (depth > 20) return '[MaxDepth]';
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  try {
    // Arrays MUST be handled before plain-object key sanitization so arrays stay arrays.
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
        const outKey = safeObjectKey(key);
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
      const outKey = safeObjectKey(key);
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

function jsonByteLength(value) {
  if (typeof value === 'bigint') return utf8ByteLength(value.toString());
  const safe = toJsonSafe(value);
  const serialized = JSON.stringify(safe === undefined ? null : safe);
  return utf8ByteLength(serialized ?? 'null');
}

function serializeSdkError(error) {
  if (!error) return null;
  const serialized = {
    name: typeof error?.name === 'string' ? error.name : 'Error',
    message: String(error?.message ?? error),
    type: error?.type != null ? (toJsonSafe(error.type) ?? null) : null,
    description: error?.description != null ? (toJsonSafe(error.description) ?? null) : null,
    parameters: error?.parameters !== undefined ? (toJsonSafe(error.parameters) ?? null) : null,
  };
  if (error?.code !== undefined) {
    const safeCode = toJsonSafe(error.code);
    if (safeCode !== undefined) serialized.code = safeCode;
  }
  if (typeof error === 'object') {
    const raw = {};
    for (const key of Object.keys(error)) {
      if (['name', 'message', 'type', 'description', 'parameters', 'code'].includes(key)) continue;
      const outKey = safeObjectKey(key);
      try {
        const safe = toJsonSafe(error[key]);
        if (safe !== undefined) raw[outKey] = safe;
      } catch {
        raw[outKey] = '[Unreadable]';
      }
    }
    if (Object.keys(raw).length > 0) serialized.raw = raw;
  }
  return serialized;
}

async function runStoreProbe(store, kind, input, startedAt) {
  if (!store) throw new Error(`sdk.${kind} is not available in this runtime`);
  const prefix = assertProbePrefix(input.prefix);

  if (input.action === 'key-size') {
    const length = integer(input.length, prefix.length, 1024);
    const key = prefix + 'k'.repeat(length - prefix.length);
    let written = false;
    try {
      await store.set(key, 1, { ttl: 60 });
      written = true;
      return { startedAt, kind, action: 'key-size', length, ok: true, error: null };
    } catch (error) {
      return { startedAt, kind, action: 'key-size', length, ok: false, error: serializeSdkError(error) };
    } finally {
      if (written) {
        try { await store.delete(key); } catch {}
      }
    }
  }

  if (input.action === 'value-size') {
    const encoding = input.encoding ?? 'ascii';
    const jsonBytes = integer(input.jsonBytes, 2, 262_144);
    const value = buildJsonString(jsonBytes, encoding);
    const jsonText = JSON.stringify(value);
    const utf16JsonLength = jsonText.length;
    const utf8JsonBytes = utf8ByteLength(jsonText);
    const key = `${prefix}vsize`;
    let written = false;
    try {
      await store.set(key, value, { ttl: 60 });
      written = true;
      const got = await store.get(key);
      const verified = got === value;
      return {
        startedAt,
        kind,
        action: 'value-size',
        jsonBytes,
        encoding,
        utf16JsonLength,
        utf8JsonBytes,
        ok: verified,
        verified,
        error: verified ? null : serializeSdkError(new Error('Read-back value mismatch')),
      };
    } catch (error) {
      return {
        startedAt,
        kind,
        action: 'value-size',
        jsonBytes,
        encoding,
        utf16JsonLength,
        utf8JsonBytes,
        ok: false,
        verified: false,
        error: serializeSdkError(error),
      };
    } finally {
      if (written) {
        try { await store.delete(key); } catch {}
      }
    }
  }

  if (input.action === 'ttl') {
    const ttl = integer(input.ttl, 0, 10_000_000);
    const key = `${prefix}ttl`;
    let written = false;
    try {
      await store.set(key, 1, { ttl });
      written = true;
      return { startedAt, kind, action: 'ttl', ttl, ok: true, error: null };
    } catch (error) {
      return { startedAt, kind, action: 'ttl', ttl, ok: false, error: serializeSdkError(error) };
    } finally {
      if (written) {
        try { await store.delete(key); } catch {}
      }
    }
  }

  if (input.action === 'get-many') {
    const count = integer(input.count, 1, 500);
    const keys = Array.from({ length: count }, (_, i) => `${prefix}gm_${i}`);
    try {
      const values = await store.getMany(keys);
      return {
        startedAt,
        kind,
        action: 'get-many',
        count,
        returned: Array.isArray(values) ? values.length : null,
        ok: Array.isArray(values) && values.length === count,
        error: null,
      };
    } catch (error) {
      return { startedAt, kind, action: 'get-many', count, returned: null, ok: false, error: serializeSdkError(error) };
    }
  }

  if (input.action === 'ops') {
    const kVal = `${prefix}op_v`;
    const kAdd = `${prefix}op_a`;
    const kCnt = `${prefix}op_c`;
    const kBig = `${prefix}op_b`;
    const kMiss = `${prefix}op_missing`;
    const results = {};
    try {
      await store.set(kVal, { hello: 'world', n: 42 }, { ttl: 60 });
      const readVal = await store.get(kVal);
      results.setGet = readVal?.hello === 'world' && readVal?.n === 42;

      results.addExisting = (await store.add(kVal, 1, { ttl: 60 })) === false;
      results.addNew = (await store.add(kAdd, 'added', { ttl: 60 })) === true;
      results.replaceExisting = (await store.replace(kAdd, 'replaced', { ttl: 60 })) === true;
      results.replaceMissing = (await store.replace(kMiss, 'nope', { ttl: 60 })) === false;

      const c1 = await store.incr(kCnt, 1, { ttl: 60 });
      const c2 = await store.incr(kCnt, 5);
      const cMiss = await store.incr(kMiss, 1, { create: false });
      const d1 = await store.decr(kCnt, 1);
      const dMiss = await store.decr(kMiss, 1);
      results.counters = c1 === 1 && c2 === 6 && cMiss === null && d1 === 5 && dMiss === null;

      const casFail = await store.compareAndSwap(kAdd, 'wrong', 'next', { ttl: 60 });
      const casOk = await store.compareAndSwap(kAdd, 'replaced', 'swapped', { ttl: 60 });
      results.compareAndSwap = casFail?.ok === false && casFail?.value === 'replaced' && casOk?.ok === true;

      const bigVal = 10n ** 18n;
      await store.set(kBig, bigVal, { ttl: 60 });
      const gotBig = await store.get(kBig, { bigint: true });
      results.bigInt = gotBig === bigVal;

      if (kind === 'kv') {
        const consistent = await store.get(kVal, { consistent: true });
        results.consistentGet = consistent?.hello === 'world' && consistent?.n === 42;
        const listed = await store.list({ prefix, limit: 100 });
        results.listFound = Array.isArray(listed?.keys) && listed.keys.includes(kVal);
        const entries = await store.entries({ prefix, limit: 100 });
        results.entriesFound = Array.isArray(entries?.entries) && entries.entries.some(([k]) => k === kVal);
      }

      const del1 = await store.delete(kVal);
      const del2 = await store.delete(kVal);
      results.delete = del1 === true && del2 === false;

      const allPassed = Object.values(results).every(Boolean);
      return { startedAt, kind, action: 'ops', ok: allPassed, results, error: null };
    } catch (error) {
      return { startedAt, kind, action: 'ops', ok: false, results, error: serializeSdkError(error) };
    } finally {
      for (const k of [kVal, kAdd, kCnt, kBig]) {
        try { await store.delete(k); } catch {}
      }
    }
  }

  if (input.action === 'fill') {
    const startIndex = integer(input.startIndex, 0, 1_000_000);
    const count = integer(input.count, 1, 64);
    const jsonBytes = integer(input.jsonBytes, 16, 65_536);
    const keyPrefix = input.keyPrefix ?? (kind === 'cache' ? 'b_' : 's_');
    if (!ALLOWED_KEY_PREFIXES.includes(keyPrefix)) throw new Error('Invalid probe key sub-prefix');
    const ttl = input.ttl === undefined ? undefined : integer(input.ttl, 60, 2_592_000);
    const opts = ttl === undefined ? undefined : { ttl };
    const evictionCheckIndex = (kind === 'cache' && input.evictionCheckIndex !== undefined && input.evictionCheckIndex !== null)
      ? integer(input.evictionCheckIndex, 0, 1_000_000)
      : null;
    const value = buildJsonString(jsonBytes, 'ascii');
    let written = 0;
    let keyBytesWritten = 0;
    let valueJsonBytesWritten = 0;
    let error = null;
    let storageFull = false;
    for (let i = 0; i < count; i++) {
      const key = `${prefix}${keyPrefix}${startIndex + i}`;
      try {
        if (opts) await store.set(key, value, opts);
        else await store.set(key, value);
        written++;
        keyBytesWritten += utf8ByteLength(key);
        valueJsonBytesWritten += jsonBytes;
      } catch (err) {
        error = serializeSdkError(err);
        storageFull = kind === 'kv' && err?.type === 'LIMIT_EXCEEDED' && (
          err?.parameters?.limit === 'kv_storage' ||
          /kv_storage/i.test(String(err?.description ?? err?.message ?? ''))
        );
        break;
      }
    }
    let evictionCheck = null;
    if (error === null && evictionCheckIndex !== null) {
      const checkVal = await store.get(`${prefix}${keyPrefix}${evictionCheckIndex}`);
      const present = checkVal !== null && checkVal !== undefined;
      evictionCheck = {
        index: evictionCheckIndex,
        checked: 1,
        present: present ? 1 : 0,
        evicted: present ? 0 : 1,
        firstEvictedIndex: present ? null : evictionCheckIndex,
      };
    }
    return {
      startedAt,
      kind,
      action: 'fill',
      startIndex,
      count,
      keyPrefix,
      jsonBytes,
      written,
      keyBytesWritten,
      valueJsonBytesWritten,
      storageFull,
      ...(evictionCheck !== null ? { evictionCheck } : {}),
      ok: error === null,
      error,
    };
  }

  if (input.action === 'get-many-payload') {
    const startIndex = integer(input.startIndex ?? 0, 0, 1_000_000);
    const count = integer(input.count, 1, 100);
    const keyPrefix = input.keyPrefix ?? (kind === 'cache' ? 'b_' : 's_');
    if (!ALLOWED_KEY_PREFIXES.includes(keyPrefix)) throw new Error('Invalid probe key sub-prefix');
    const keys = Array.from({ length: count }, (_, i) => `${prefix}${keyPrefix}${startIndex + i}`);
    try {
      const values = await store.getMany(keys);
      if (!Array.isArray(values)) {
        throw new Error('getMany did not return an array');
      }
      let hits = 0;
      let totalValueJsonBytes = 0;
      let totalKeyBytes = 0;
      for (let i = 0; i < keys.length; i++) {
        if (values[i] !== null && values[i] !== undefined) {
          hits++;
          totalKeyBytes += utf8ByteLength(keys[i]);
          totalValueJsonBytes += jsonByteLength(values[i]);
        }
      }
      return {
        startedAt,
        kind,
        action: 'get-many-payload',
        requestedKeys: count,
        hits,
        totalKeyBytes,
        totalValueJsonBytes,
        totalCombinedBytes: totalKeyBytes + totalValueJsonBytes,
        ok: true,
        error: null,
      };
    } catch (error) {
      return {
        startedAt,
        kind,
        action: 'get-many-payload',
        requestedKeys: count,
        hits: 0,
        totalKeyBytes: 0,
        totalValueJsonBytes: 0,
        totalCombinedBytes: 0,
        ok: false,
        error: serializeSdkError(error),
      };
    }
  }

  if (input.action === 'get-many-var') {
    const baseKeyPrefix = input.baseKeyPrefix ?? (kind === 'cache' ? 'b_' : 's_');
    if (!ALLOWED_KEY_PREFIXES.includes(baseKeyPrefix)) throw new Error('Invalid probe key sub-prefix');
    const baseStartIndex = integer(input.baseStartIndex ?? 0, 0, 1_000_000);
    const baseCount = integer(input.baseCount ?? 31, 1, 99);
    const varSuffix = input.varSuffix ?? 'p_var';
    if (typeof varSuffix !== 'string' || !/^[A-Za-z0-9_.-]{1,32}$/.test(varSuffix)) {
      throw new Error('Invalid var key suffix');
    }
    const varJsonBytes = integer(input.varJsonBytes, 2, 65_536);
    const ttl = input.ttl === undefined ? undefined : integer(input.ttl, 60, 2_592_000);
    const opts = ttl === undefined ? undefined : { ttl };
    const varKey = `${prefix}${varSuffix}`;
    const varValue = buildJsonString(varJsonBytes, 'ascii');
    const keys = Array.from({ length: baseCount }, (_, i) => `${prefix}${baseKeyPrefix}${baseStartIndex + i}`);
    keys.push(varKey);
    try {
      if (opts) await store.set(varKey, varValue, opts);
      else await store.set(varKey, varValue);
      const values = await store.getMany(keys);
      if (!Array.isArray(values)) {
        throw new Error('getMany did not return an array');
      }
      let hits = 0;
      let totalValueJsonBytes = 0;
      let totalKeyBytes = 0;
      for (let i = 0; i < keys.length; i++) {
        if (values[i] !== null && values[i] !== undefined) {
          hits++;
          totalKeyBytes += utf8ByteLength(keys[i]);
          totalValueJsonBytes += jsonByteLength(values[i]);
        }
      }
      return {
        startedAt,
        kind,
        action: 'get-many-var',
        baseCount,
        varJsonBytes,
        requestedKeys: keys.length,
        hits,
        totalKeyBytes,
        totalValueJsonBytes,
        totalCombinedBytes: totalKeyBytes + totalValueJsonBytes,
        ok: true,
        error: null,
      };
    } catch (error) {
      return {
        startedAt,
        kind,
        action: 'get-many-var',
        baseCount,
        varJsonBytes,
        requestedKeys: keys.length,
        hits: 0,
        totalKeyBytes: 0,
        totalValueJsonBytes: 0,
        totalCombinedBytes: 0,
        ok: false,
        error: serializeSdkError(error),
      };
    }
  }

  if (input.action === 'op-limit') {
    const op = input.op ?? 'get';
    if (!['get', 'set'].includes(op)) throw new Error('Unknown op-limit operation');
    const maxOps = integer(input.maxOps ?? 2_000, 1, 5_000);
    const concurrency = integer(input.concurrency ?? 10, 1, 20);
    const budgetMs = integer(input.budgetMs ?? 1_800, 100, 2_200);
    const frozenCapCalls = integer(input.frozenCapCalls ?? 250, 10, 2_000);
    const ttl = integer(input.ttl ?? 60, 60, 2_592_000);
    const key = `${prefix}oplim`;
    const guard = createClockGuard(startedAt, budgetMs, { frozenDetectCalls: 50, frozenCapCalls });
    let attempted = 0;
    let succeeded = 0;
    let rateLimited = false;
    let limitExceeded = false;
    let retryAfter = null;
    let stopReason = null;
    let lastError = null;
    try {
      if (op === 'get') {
        await store.set(key, { ok: 1 }, { ttl });
      }
      while (attempted < maxOps) {
        stopReason = guard.shouldStop();
        if (stopReason) break;
        const batchSize = Math.min(concurrency, maxOps - attempted);
        const promises = [];
        for (let i = 0; i < batchSize; i++) {
          promises.push(op === 'get' ? store.get(key) : store.set(key, { n: attempted + i }, { ttl }));
        }
        const settled = await Promise.allSettled(promises);
        attempted += batchSize;
        guard.tick(batchSize);
        let batchFailed = false;
        for (const outcome of settled) {
          if (outcome.status === 'fulfilled') {
            succeeded++;
          } else if (!batchFailed) {
            batchFailed = true;
            const err = outcome.reason;
            lastError = serializeSdkError(err);
            rateLimited = err?.type === 'RATE_LIMITED';
            limitExceeded = err?.type === 'LIMIT_EXCEEDED';
            retryAfter = toJsonSafe(err?.parameters?.retry_after ?? null) ?? null;
          }
        }
        if (batchFailed) break;
      }
    } catch (error) {
      lastError = serializeSdkError(error);
      rateLimited = error?.type === 'RATE_LIMITED';
      limitExceeded = error?.type === 'LIMIT_EXCEEDED';
      retryAfter = toJsonSafe(error?.parameters?.retry_after ?? null) ?? null;
    } finally {
      try { await store.delete(key); } catch {}
    }
    return {
      startedAt,
      ...guard.state(),
      kind,
      action: 'op-limit',
      op,
      concurrency,
      maxOps,
      budgetMs,
      attempted,
      succeeded,
      rateLimited,
      limitExceeded,
      retryAfter,
      stoppedByTimeBudget: stopReason === 'time-budget',
      stoppedByFrozenClock: stopReason === 'clock-frozen-cap',
      ok: lastError === null,
      error: lastError,
    };
  }

  if (input.action === 'delete-range' || (kind === 'cache' && input.action === 'cleanup')) {
    const startIndex = integer(input.startIndex ?? 0, 0, 1_000_000);
    const count = integer(input.count ?? 0, 0, 250);
    const keyPrefix = input.keyPrefix ?? (kind === 'cache' ? 'b_' : 's_');
    if (!ALLOWED_KEY_PREFIXES.includes(keyPrefix)) throw new Error('Invalid probe key sub-prefix');
    const extraSuffixes = input.extraSuffixes ?? [];
    if (!Array.isArray(extraSuffixes) || extraSuffixes.length > 10) {
      throw new Error('extraSuffixes must be an array of at most 10 strings');
    }
    const keys = [];
    for (let i = 0; i < count; i++) keys.push(`${prefix}${keyPrefix}${startIndex + i}`);
    for (const suffix of extraSuffixes) {
      if (typeof suffix !== 'string' || !/^[A-Za-z0-9_.-]{1,32}$/.test(suffix)) {
        throw new Error('Invalid extra key suffix');
      }
      keys.push(`${prefix}${suffix}`);
    }
    let deleted = 0;
    const concurrency = 8;
    for (let i = 0; i < keys.length; i += concurrency) {
      const slice = keys.slice(i, i + concurrency);
      const results = await Promise.all(slice.map(key => store.delete(key)));
      for (const removed of results) {
        if (removed) deleted++;
      }
    }
    return { startedAt, kind, action: input.action, attempted: keys.length, deleted, ok: true };
  }

  if (kind === 'cache') {
    if (input.action === 'canary-write') {
      const ttl = integer(input.ttl ?? 300, 30, 3600);
      const nonce = String(input.nonce ?? 'canary');
      await store.set(`${prefix}canary`, { nonce }, { ttl });
      return { startedAt, kind, action: 'canary-write', nonce, ttl, ok: true };
    }
    if (input.action === 'canary-read') {
      const nonce = String(input.nonce ?? 'canary');
      const val = await store.get(`${prefix}canary`);
      return {
        startedAt,
        kind,
        action: 'canary-read',
        hit: val !== null,
        matches: val?.nonce === nonce,
        ok: true,
      };
    }
    if (input.action === 'canary-delete') {
      const deleted = Boolean(await store.delete(`${prefix}canary`));
      return { startedAt, kind, action: 'canary-delete', deleted, ok: true };
    }
    if (input.action === 'probe-eviction') {
      if (!Array.isArray(input.indices) || input.indices.length === 0 || input.indices.length > 100) {
        throw new Error('indices must be an array of 1 to 100 integers');
      }
      const indices = input.indices.map(idx => integer(idx, 0, 1_000_000));
      const keys = indices.map(idx => `${prefix}b_${idx}`);
      const values = await store.getMany(keys);
      let present = 0;
      let evicted = 0;
      let firstEvictedIndex = null;
      for (let i = 0; i < indices.length; i++) {
        if (values[i] !== null && values[i] !== undefined) {
          present++;
        } else {
          evicted++;
          if (firstEvictedIndex === null) firstEvictedIndex = indices[i];
        }
      }
      return { startedAt, kind, action: 'probe-eviction', checked: indices.length, present, evicted, firstEvictedIndex, ok: true };
    }
    throw new Error('Unknown cache action');
  }

  // KV-only actions
  if (input.action === 'list-limit') {
    const limit = integer(input.limit, 1, 2000);
    try {
      const res = await store.list({ prefix, limit });
      const keys = Array.isArray(res?.keys) ? res.keys : [];
      return {
        startedAt,
        kind,
        action: 'list-limit',
        limit,
        count: keys.length,
        hasCursor: res?.cursor != null,
        ok: true,
        error: null,
      };
    } catch (error) {
      return { startedAt, kind, action: 'list-limit', limit, count: null, hasCursor: null, ok: false, error: serializeSdkError(error) };
    }
  }

  if (input.action === 'entries-limit') {
    const limit = integer(input.limit, 1, 500);
    try {
      const res = await store.entries({ prefix, limit });
      const entries = Array.isArray(res?.entries) ? res.entries : [];
      return {
        startedAt,
        kind,
        action: 'entries-limit',
        limit,
        count: entries.length,
        hasCursor: res?.cursor != null,
        ok: true,
        error: null,
      };
    } catch (error) {
      return { startedAt, kind, action: 'entries-limit', limit, count: null, hasCursor: null, ok: false, error: serializeSdkError(error) };
    }
  }

  if (input.action === 'sentinel-write') {
    const ttl = input.ttl === undefined ? undefined : integer(input.ttl, 60, 2_592_000);
    const opts = ttl === undefined ? undefined : { ttl };
    const key = `${prefix}s_small`;
    const value = buildJsonString(16, 'ascii');
    try {
      if (opts) await store.set(key, value, opts);
      else await store.set(key, value);
      return {
        startedAt,
        kind,
        action: 'sentinel-write',
        key,
        keyBytes: utf8ByteLength(key),
        valueJsonBytes: 16,
        ok: true,
        error: null,
      };
    } catch (error) {
      return { startedAt, kind, action: 'sentinel-write', key, keyBytes: 0, valueJsonBytes: 0, ok: false, error: serializeSdkError(error) };
    }
  }

  if (input.action === 'entries-page-probe') {
    const limit = integer(input.limit ?? 100, 1, 100);
    const subPrefix = input.subPrefix ?? '';
    if (subPrefix !== '' && !ALLOWED_KEY_PREFIXES.includes(subPrefix)) {
      throw new Error('Invalid entries sub-prefix');
    }
    const scanPrefix = `${prefix}${subPrefix}`;
    try {
      const res = await store.entries({ prefix: scanPrefix, limit });
      const entries = Array.isArray(res?.entries) ? res.entries : [];
      let returnedKeyBytes = 0;
      let returnedValueJsonBytes = 0;
      for (const [k, v] of entries) {
        returnedKeyBytes += utf8ByteLength(String(k));
        returnedValueJsonBytes += jsonByteLength(v);
      }
      return {
        startedAt,
        kind,
        action: 'entries-page-probe',
        subPrefix: subPrefix || null,
        requestedLimit: limit,
        returnedEntries: entries.length,
        returnedKeyBytes,
        returnedValueJsonBytes,
        returnedTotalBytes: returnedKeyBytes + returnedValueJsonBytes,
        hasCursor: res?.cursor != null,
        rateLimited: false,
        retryAfter: null,
        ok: true,
        error: null,
      };
    } catch (error) {
      return {
        startedAt,
        kind,
        action: 'entries-page-probe',
        subPrefix: subPrefix || null,
        requestedLimit: limit,
        returnedEntries: 0,
        returnedKeyBytes: 0,
        returnedValueJsonBytes: 0,
        returnedTotalBytes: 0,
        hasCursor: null,
        rateLimited: error?.type === 'RATE_LIMITED',
        retryAfter: toJsonSafe(error?.parameters?.retry_after ?? null) ?? null,
        ok: false,
        error: serializeSdkError(error),
      };
    }
  }

  if (input.action === 'overwrite-full') {
    const valueBytes = integer(input.valueBytes, 32, 65_536);
    const ttl = input.ttl === undefined ? undefined : integer(input.ttl, 60, 2_592_000);
    const opts = ttl === undefined ? undefined : { ttl };
    const largeVal = buildJsonString(valueBytes, 'ascii');
    const smallVal = buildJsonString(16, 'ascii');
    const attempt = async (key, val) => {
      try {
        if (opts) await store.set(key, val, opts);
        else await store.set(key, val);
        return { ok: true, error: null };
      } catch (error) {
        return { ok: false, error: serializeSdkError(error) };
      }
    };
    // Strict order: same-size, then larger-size (before freeing space), then smaller-size.
    const sameSize = await attempt(`${prefix}s_0`, largeVal);
    const largerSize = await attempt(`${prefix}s_small`, largeVal);
    const smallerSize = await attempt(`${prefix}s_0`, smallVal);
    return { startedAt, kind, action: 'overwrite-full', valueBytes, sameSize, largerSize, smallerSize, ok: true };
  }

  if (input.action === 'cleanup-prefix') {
    const limit = integer(input.limit ?? 100, 1, 1000);
    let found = 0;
    let deleted = 0;
    try {
      const res = await store.list({ prefix, limit });
      const keys = Array.isArray(res?.keys) ? res.keys : [];
      found = keys.length;
      for (const key of keys) {
        if (!key.startsWith(prefix)) throw new Error('Refused to delete key outside probe prefix');
        if (await store.delete(key)) deleted++;
      }
      return {
        startedAt,
        kind,
        action: 'cleanup-prefix',
        found,
        deleted,
        cursor: res?.cursor ?? null,
        rateLimited: false,
        retryAfter: null,
        ok: true,
        error: null,
      };
    } catch (error) {
      return {
        startedAt,
        kind,
        action: 'cleanup-prefix',
        found,
        deleted,
        cursor: null,
        rateLimited: error?.type === 'RATE_LIMITED',
        retryAfter: toJsonSafe(error?.parameters?.retry_after ?? null) ?? null,
        ok: false,
        error: serializeSdkError(error),
      };
    }
  }

  if (input.action === 'verify-empty') {
    try {
      const res = await store.list({ prefix, limit: 10 });
      const keys = Array.isArray(res?.keys) ? res.keys : [];
      return {
        startedAt,
        kind,
        action: 'verify-empty',
        empty: keys.length === 0,
        remaining: keys.length,
        sample: keys.map(String),
        rateLimited: false,
        retryAfter: null,
        ok: true,
        error: null,
      };
    } catch (error) {
      return {
        startedAt,
        kind,
        action: 'verify-empty',
        empty: false,
        remaining: null,
        sample: [],
        rateLimited: error?.type === 'RATE_LIMITED',
        retryAfter: toJsonSafe(error?.parameters?.retry_after ?? null) ?? null,
        ok: false,
        error: serializeSdkError(error),
      };
    }
  }

  if (input.action === 'rl-setup') {
    const ttl = integer(input.ttl ?? 120, 30, 600);
    await store.set(`${prefix}rl`, { rl: 1 }, { ttl });
    return { startedAt, kind, action: 'rl-setup', key: `${prefix}rl`, ttl, ok: true };
  }

  if (input.action === 'rl-teardown') {
    const deleted = Boolean(await store.delete(`${prefix}rl`));
    return { startedAt, kind, action: 'rl-teardown', deleted, ok: true };
  }

  if (input.action === 'ratelimit') {
    const mode = input.mode;
    if (!['consistent', 'list', 'entries'].includes(mode)) throw new Error('Unknown ratelimit mode');
    const attempts = integer(input.attempts ?? 500, 1, 1_000);
    const budgetMs = integer(input.budgetMs ?? 1_800, 100, 2_200);
    const frozenCapCalls = integer(input.frozenCapCalls ?? 250, 10, 1_000);
    const guard = createClockGuard(startedAt, budgetMs, { frozenDetectCalls: 50, frozenCapCalls });
    const callMode = (m) => {
      if (m === 'consistent') return store.get(`${prefix}rl`, { consistent: true });
      if (m === 'list') return store.list({ prefix, limit: 1 });
      return store.entries({ prefix, limit: 1 });
    };
    let succeeded = 0;
    let rateLimited = false;
    let retryAfter = null;
    let stopReason = null;
    let crossBucket = null;
    let lastError = null;
    for (let i = 0; i < attempts; i++) {
      stopReason = guard.shouldStop();
      if (stopReason) break;
      try {
        await callMode(mode);
        succeeded++;
        guard.tick(1);
      } catch (error) {
        lastError = serializeSdkError(error);
        if (error?.type === 'RATE_LIMITED') {
          rateLimited = true;
          retryAfter = toJsonSafe(error?.parameters?.retry_after ?? null) ?? null;
          crossBucket = {};
          for (const other of ['consistent', 'list', 'entries']) {
            if (other === mode) continue;
            try {
              await callMode(other);
              crossBucket[other] = { ok: true, rateLimited: false, retryAfter: null, error: null };
            } catch (crossErr) {
              crossBucket[other] = {
                ok: false,
                rateLimited: crossErr?.type === 'RATE_LIMITED',
                retryAfter: toJsonSafe(crossErr?.parameters?.retry_after ?? null) ?? null,
                error: serializeSdkError(crossErr),
              };
            }
          }
        }
        break;
      }
    }
    return {
      startedAt,
      ...guard.state(),
      kind,
      action: 'ratelimit',
      mode,
      attempts,
      budgetMs,
      succeeded,
      rateLimited,
      retryAfter,
      stoppedByTimeBudget: stopReason === 'time-budget',
      stoppedByFrozenClock: stopReason === 'clock-frozen-cap',
      crossBucket,
      ok: true,
      error: lastError,
    };
  }

  throw new Error('Unknown kv action');
}

export default async function (input, ctx = {}) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Expected a probe input object');
  }
  const startedAt = Date.now();
  if (input.kind === 'metadata') {
    return {
      startedAt,
      globals: Object.getOwnPropertyNames(globalThis),
      sdkExports: Object.keys(sdk),
      hardwareConcurrency: globalThis.navigator?.hardwareConcurrency ?? null,
      performanceAvailable: typeof globalThis.performance,
    };
  }

  if (input.kind === 'cpu') {
    const iterations = integer(input.iterations, 1, 30_000_000_000);
    let checksum = integer(input.seed ?? 0x12345678, 1, 0xffffffff);
    for (let i = 0; i < iterations; i++) {
      checksum ^= checksum << 13;
      checksum ^= checksum >>> 17;
      checksum ^= checksum << 5;
    }
    return { startedAt, iterations, checksum: checksum >>> 0 };
  }

  if (input.kind === 'buffer' || input.kind === 'heap') {
    const mib = integer(input.mib, 1, input.kind === 'buffer' ? 1024 : 512);
    const blocks = [];
    for (let i = 0; i < mib; i++) {
      const block = input.kind === 'buffer'
        ? new Uint8Array(1024 * 1024)
        : new Array(1024 * 1024 / 8);
      block.fill(input.kind === 'buffer' ? i % 251 + 1 : i + 0.5);
      blocks.push(block);
    }
    let checksum = 0;
    for (let i = 0; i < blocks.length; i++) {
      const block = blocks[i];
      const expected = input.kind === 'buffer' ? i % 251 + 1 : i + 0.5;
      for (let offset = 0; offset < block.length; offset += 4096) {
        if (block[offset] !== expected) throw new Error('Memory verification failed');
      }
      if (block[block.length - 1] !== expected) throw new Error('Memory verification failed');
      checksum += block[0] + block[block.length - 1];
    }
    return {
      startedAt,
      kind: input.kind,
      mib,
      payloadBytes: mib * 1024 * 1024,
      elements: blocks.reduce((sum, block) => sum + block.length, 0),
      checksum,
    };
  }

  if (input.kind === 'binary') {
    if (!['edges', 'fill'].includes(input.touch)) throw new Error('Unknown buffer touch mode');
    if (input.fullView !== undefined && typeof input.fullView !== 'boolean') throw new Error('fullView must be boolean');
    const totalBytes = integer(input.bytes, 1, input.touch === 'fill' ? 8 * 1024 ** 3 : 64 * 1024 ** 3);
    const chunkBytes = integer(input.chunkBytes ?? totalBytes, 1, totalBytes);
    if (Math.ceil(totalBytes / chunkBytes) > 4096) throw new Error('Too many buffers');
    const buffers = [];
    let stage = 'allocate';
    try {
      console.log('binary:allocate', { totalBytes, chunkBytes, touch: input.touch });
      let allocatedBytes = 0;
      while (allocatedBytes < totalBytes) {
        const size = Math.min(chunkBytes, totalBytes - allocatedBytes);
        const buffer = new ArrayBuffer(size);
        if (buffer.byteLength !== size) throw new Error('Unexpected buffer length');
        buffers.push(buffer);
        allocatedBytes += size;
        if (chunkBytes < totalBytes && (input.traceBlocks || allocatedBytes % (1024 ** 3) === 0)) console.log('binary:block', allocatedBytes);
      }
      console.log('binary:allocated', allocatedBytes);
      if (input.fullView) {
        stage = 'whole-view';
        for (const buffer of buffers) {
          if (new Uint8Array(buffer).byteLength !== buffer.byteLength) throw new Error('Unexpected Uint8Array length');
        }
      }
      let settleChecksum = 0;
      if (input.settle) {
        stage = 'settle';
        settleChecksum = 0x12345678;
        for (let i = 0; i < 100_000_000; i++) {
          settleChecksum ^= settleChecksum << 13;
          settleChecksum ^= settleChecksum >>> 17;
          settleChecksum ^= settleChecksum << 5;
        }
        console.log('binary:settled', settleChecksum >>> 0);
      }
      stage = 'touch';
      for (let i = 0; i < buffers.length; i++) {
        const buffer = buffers[i];
        const value = i % 251 + 1;
        if (input.touch === 'fill') {
          for (let offset = 0; offset < buffer.byteLength; offset += 16 * 1024 * 1024) {
            new Uint8Array(buffer, offset, Math.min(16 * 1024 * 1024, buffer.byteLength - offset)).fill(value);
          }
        } else {
          new Uint8Array(buffer, 0, 1)[0] = value;
          new Uint8Array(buffer, buffer.byteLength - 1, 1)[0] = value;
        }
      }
      console.log('binary:touched', input.touch);
      stage = 'verify';
      let verifiedPages = 0;
      let checksum = 0;
      for (let i = 0; i < buffers.length; i++) {
        const buffer = buffers[i];
        const expected = i % 251 + 1;
        if (input.touch === 'fill') {
          for (let start = 0; start < buffer.byteLength; start += 16 * 1024 * 1024) {
            const view = new Uint8Array(buffer, start, Math.min(16 * 1024 * 1024, buffer.byteLength - start));
            for (let offset = 0; offset < view.length; offset += 4096) {
              if (view[offset] !== expected) throw new Error('Buffer data mismatch');
              verifiedPages++;
            }
          }
        }
        const first = new Uint8Array(buffer, 0, 1)[0];
        const last = new Uint8Array(buffer, buffer.byteLength - 1, 1)[0];
        if (first !== expected || last !== expected) throw new Error('Buffer edge mismatch');
        checksum += first + last;
      }
      return { startedAt, totalBytes, chunkBytes, count: buffers.length, touch: input.touch,
        fullView: Boolean(input.fullView), settleChecksum: settleChecksum >>> 0, verifiedPages, checksum };
    } catch (error) {
      throw new Error(`binary:${stage}: ${error.name}: ${error.message}`);
    }
  }

  if (input.kind === 'sql') {
    const queries = {
      tables: "SELECT name, type FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name",
      version: 'SELECT sqlite_version() AS version',
      health: 'SELECT 1 AS ok',
      blob: 'SELECT length(randomblob(16)) AS bytes',
      dbstat: 'SELECT sum(pgsize) AS bytes FROM dbstat',
    };
    if (!Object.hasOwn(queries, input.query)) throw new Error('Unknown read-only query');
    return toJsonSafe(await sdk.db.all(queries[input.query])) ?? [];
  }

  if (input.kind === 'compact-empty-db') {
    const tables = await sdk.db.all("SELECT name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'");
    if (tables.length !== 0) throw new Error('Compaction is restricted to an empty database');
    await sdk.db.run('VACUUM');
    return { compacted: true };
  }

  if (input.kind === 'transaction-check') {
    await sdk.db.run('SAVEPOINT capacity_check');
    try {
      return toJsonSafe(await sdk.db.get('SELECT 1 AS ok')) ?? null;
    } finally {
      await sdk.db.run('ROLLBACK TO capacity_check');
      await sdk.db.run('RELEASE capacity_check');
    }
  }

  if (input.kind === 'storage') {
    const table = assertProbeTableName(input.table);
    const name = `"${table}"`;
    if (input.action === 'check') {
      await sdk.db.run(`CREATE TABLE ${name} (id INTEGER PRIMARY KEY, payload BLOB NOT NULL)`);
      try {
        await sdk.db.run(`INSERT INTO ${name}(payload) VALUES(randomblob(1024))`);
        return toJsonSafe(await sdk.db.get(`SELECT count(*) AS rows, length(payload) AS bytes FROM ${name}`)) ?? null;
      } finally {
        await sdk.db.run(`DROP TABLE ${name}`);
      }
    }
    if (input.action === 'create') {
      await sdk.db.run(`CREATE TABLE ${name} (id INTEGER PRIMARY KEY, payload BLOB NOT NULL)`);
      return { created: input.table };
    }
    if (input.action === 'drop') {
      await sdk.db.run(`DROP TABLE IF EXISTS ${name}`);
      return { dropped: input.table };
    }
    if (input.action === 'fill') {
      const chunks = input.blocks === undefined
        ? integer(input.mib, 1, 8) * 16 : integer(input.blocks, 1, 128);
      await sdk.db.run(`WITH RECURSIVE chunks(n) AS (
        SELECT 1 UNION ALL SELECT n + 1 FROM chunks WHERE n < :chunks
      ) INSERT INTO ${name}(payload) SELECT randomblob(65536) FROM chunks`, { ':chunks': chunks });
    } else if (input.action !== 'status') {
      throw new Error('Unknown storage action');
    }
    return toJsonSafe(await sdk.db.get(`SELECT count(*) AS rows, coalesce(sum(length(payload)), 0) AS payloadBytes FROM ${name}`)) ?? null;
  }

  if (input.kind === 'cache') {
    return runStoreProbe(sdk.cache, 'cache', input, startedAt);
  }

  if (input.kind === 'kv') {
    return runStoreProbe(sdk.kv, 'kv', input, startedAt);
  }

  if (input.kind === 'tasks') {
    if (!sdk.tasks) throw new Error('sdk.tasks is not available in this runtime');
    if (input.action === 'context') {
      return {
        startedAt,
        kind: 'tasks',
        action: 'context',
        ctxTask: toJsonSafe(ctx?.task ?? null) ?? null,
        enqueueAvailable: typeof sdk.tasks?.enqueue === 'function',
        hasTaskError: typeof sdk.TaskError === 'function',
      };
    }
    if (input.action === 'validation') {
      const fakeTaskName = assertFakeTaskName(input.fakeTaskName);
      const tryEnqueue = async (name, payload, opts) => {
        try {
          if (opts === undefined) await sdk.tasks.enqueue(name, payload);
          else await sdk.tasks.enqueue(name, payload, opts);
          return { ok: true, error: null };
        } catch (error) {
          return { ok: false, error: serializeSdkError(error) };
        }
      };
      const checks = {
        nullInput: await tryEnqueue(fakeTaskName, null),
        arrayInput: await tryEnqueue(fakeTaskName, [1, 2]),
        stringInput: await tryEnqueue(fakeTaskName, 'hello'),
        bothDelayAndAt: await tryEnqueue(fakeTaskName, {}, { delay: 10, at: Math.floor(Date.now() / 1000) + 60 }),
        negativeDelay: await tryEnqueue(fakeTaskName, {}, { delay: -1 }),
        atMilliseconds: await tryEnqueue(fakeTaskName, {}, { at: Date.now() }),
        delayOver24h: await tryEnqueue(fakeTaskName, {}, { delay: 86_401 }),
        validNonexistent: await tryEnqueue(fakeTaskName, {}),
      };
      return { startedAt, kind: 'tasks', action: 'validation', fakeTaskName, checks };
    }
    if (input.action === 'payload-size') {
      const fakeTaskName = assertFakeTaskName(input.fakeTaskName);
      const jsonBytes = integer(input.jsonBytes, 16, 2_097_152);
      const payload = { d: 'a'.repeat(jsonBytes - 8) };
      try {
        await sdk.tasks.enqueue(fakeTaskName, payload);
        return { startedAt, kind: 'tasks', action: 'payload-size', fakeTaskName, jsonBytes, ok: true, error: null };
      } catch (error) {
        return { startedAt, kind: 'tasks', action: 'payload-size', fakeTaskName, jsonBytes, ok: false, error: serializeSdkError(error) };
      }
    }
    throw new Error('Unknown tasks action');
  }

  if (input.kind === 'noop') {
    return { startedAt, kind: 'noop', ok: true };
  }

  if (input.kind === 'echo-size') {
    if (typeof input.payload !== 'string') throw new Error('Expected payload string');
    return {
      startedAt,
      kind: 'echo-size',
      payloadChars: input.payload.length,
      payloadUtf8Bytes: utf8ByteLength(input.payload),
      ok: true,
    };
  }

  if (input.kind === 'return-size') {
    const bytes = integer(input.bytes, 16, 32 * 1024 * 1024);
    return { d: 'a'.repeat(bytes - 8) };
  }

  if (input.kind === 'console-probe') {
    const mode = input.mode;
    if (mode === 'single-line') {
      const chars = integer(input.chars, 1, 262_144);
      console.log('x'.repeat(chars));
      return { startedAt, kind: 'console-probe', mode, chars, ok: true };
    }
    if (mode === 'entry-count') {
      const count = integer(input.count, 1, 20_000);
      for (let i = 0; i < count; i++) console.log(i);
      return { startedAt, kind: 'console-probe', mode, count, ok: true };
    }
    if (mode === 'total-bytes') {
      const count = integer(input.count, 1, 5_000);
      const lineChars = integer(input.lineChars, 1, 16_384);
      const line = 'y'.repeat(lineChars);
      for (let i = 0; i < count; i++) console.log(line);
      return { startedAt, kind: 'console-probe', mode, count, lineChars, emittedChars: count * lineChars, ok: true };
    }
    throw new Error('Unknown console-probe mode');
  }

  if (input.kind === 'wasm-memory') {
    if (typeof globalThis.WebAssembly?.Memory !== 'function') {
      return { startedAt, kind: 'wasm-memory', available: false, ok: false, error: serializeSdkError(new Error('WebAssembly.Memory unavailable')) };
    }
    const pages = integer(input.pages, 1, 65_536);
    const mode = input.mode ?? 'initial';
    if (!['initial', 'grow'].includes(mode)) throw new Error('Unknown wasm-memory mode');
    const touch = input.touch ?? 'edges';
    if (!['none', 'edges', 'pages', 'fill'].includes(touch)) throw new Error('Unknown wasm-memory touch mode');
    const strideBytes = input.strideBytes === undefined ? 4096 : integer(input.strideBytes, 4096, 65_536);
    if (strideBytes % 4096 !== 0) throw new Error('strideBytes must be a multiple of 4096');
    const expectedBytes = pages * 65_536;
    try {
      let mem;
      if (mode === 'grow') {
        mem = new WebAssembly.Memory({ initial: 1 });
        if (pages > 1) mem.grow(pages - 1);
      } else {
        mem = new WebAssembly.Memory({ initial: pages });
      }
      const actualByteLength = mem.buffer.byteLength;
      if (actualByteLength !== expectedBytes) {
        throw new Error(`Unexpected Wasm memory byteLength: ${actualByteLength} !== ${expectedBytes}`);
      }
      let verifiedPages = 0;
      if (touch === 'edges') {
        const view = new Uint8Array(mem.buffer);
        view[0] = 0xa5;
        view[actualByteLength - 1] = 0x5a;
        if (view[0] !== 0xa5 || view[actualByteLength - 1] !== 0x5a) {
          throw new Error('Wasm memory edge verification failed');
        }
      } else if (touch === 'pages') {
        let pageIdx = 0;
        for (let offset = 0; offset < actualByteLength; offset += 16 * 1024 * 1024) {
          const chunkLen = Math.min(16 * 1024 * 1024, actualByteLength - offset);
          const view = new Uint8Array(mem.buffer, offset, chunkLen);
          for (let i = 0; i < view.length; i += strideBytes) {
            view[i] = (pageIdx % 251) + 1;
            pageIdx++;
          }
        }
        let checkIdx = 0;
        for (let offset = 0; offset < actualByteLength; offset += 16 * 1024 * 1024) {
          const chunkLen = Math.min(16 * 1024 * 1024, actualByteLength - offset);
          const view = new Uint8Array(mem.buffer, offset, chunkLen);
          for (let i = 0; i < view.length; i += strideBytes) {
            const expected = (checkIdx % 251) + 1;
            if (view[i] !== expected) throw new Error('Wasm memory page commit verification failed');
            checkIdx++;
            verifiedPages++;
          }
        }
      } else if (touch === 'fill') {
        for (let offset = 0; offset < actualByteLength; offset += 16 * 1024 * 1024) {
          const chunkLen = Math.min(16 * 1024 * 1024, actualByteLength - offset);
          const view = new Uint8Array(mem.buffer, offset, chunkLen);
          view.fill(0xa5);
          for (let i = 0; i < view.length; i += 4096) {
            if (view[i] !== 0xa5) throw new Error('Wasm memory page verification failed');
            verifiedPages++;
          }
        }
      }
      return {
        startedAt,
        kind: 'wasm-memory',
        available: true,
        pages,
        bytes: expectedBytes,
        mode,
        touch,
        ...(touch === 'pages' ? { strideBytes, committedBytes: verifiedPages * 4096 } : {}),
        actualByteLength,
        verifiedPages,
        ok: true,
        error: null,
      };
    } catch (error) {
      return {
        startedAt,
        kind: 'wasm-memory',
        available: true,
        pages,
        bytes: expectedBytes,
        mode,
        touch,
        ...(touch === 'pages' ? { strideBytes, committedBytes: 0 } : {}),
        actualByteLength: null,
        verifiedPages: 0,
        ok: false,
        error: serializeSdkError(error),
      };
    }
  }

  if (input.kind === 'wall-clock') {
    const mode = input.mode ?? 'sdk-io';
    if (mode === 'sdk-io') {
      const op = input.op ?? 'cache-get';
      if (!['cache-get', 'db-select'].includes(op)) throw new Error('Unknown wall-clock sdk-io op');
      const targetMs = integer(input.targetMs ?? 1_500, 100, 60_000);
      const maxCalls = integer(input.maxCalls ?? 25_000, 1, 50_000);
      const allowFrozenToWallLimit = Boolean(input.allowFrozenToWallLimit);
      const frozenCapCalls = integer(input.frozenCapCalls ?? 250, 10, 50_000);
      const missKey = op === 'cache-get' ? `${assertProbePrefix(input.prefix)}wall_miss` : null;
      const guard = createClockGuard(startedAt, targetMs, {
        frozenDetectCalls: 50,
        frozenCapCalls,
        allowFrozenToWallLimit,
      });
      let calls = 0;
      let stopReason = null;
      let lastError = null;
      try {
        while (calls < maxCalls) {
          stopReason = guard.shouldStop();
          if (stopReason) break;
          if (op === 'cache-get') {
            if (!sdk.cache) throw new Error('sdk.cache is not available');
            await sdk.cache.get(missKey);
          } else {
            await sdk.db.get('SELECT 1 AS ok');
          }
          calls++;
          guard.tick(1);
        }
        if (!stopReason) stopReason = 'max-calls';
      } catch (error) {
        stopReason = 'error';
        lastError = serializeSdkError(error);
      }
      return {
        startedAt,
        ...guard.state(),
        kind: 'wall-clock',
        mode,
        op,
        targetMs,
        maxCalls,
        calls,
        stoppedReason: stopReason,
        ok: lastError === null,
        error: lastError,
      };
    }
    if (mode === 'fetch-delay') {
      if (typeof sdk.fetch !== 'function') throw new Error('sdk.fetch is not available');
      const url = assertHttpsUrl(input.url);
      let status = null;
      let resOk = false;
      let bodyBytes = null;
      let platformError = null;
      try {
        const res = await sdk.fetch(url);
        status = res.status;
        resOk = Boolean(res.ok);
        const text = await res.text();
        bodyBytes = utf8ByteLength(text);
      } catch (error) {
        platformError = serializeSdkError(error);
      }
      const endedAt = Date.now();
      return {
        startedAt,
        endedAt,
        elapsedMs: endedAt - startedAt,
        clockAdvanced: endedAt > startedAt,
        kind: 'wall-clock',
        mode,
        url,
        status,
        resOk,
        bodyBytes,
        platformError,
        ok: platformError === null && resOk,
        error: platformError,
      };
    }
    throw new Error('Unknown wall-clock mode');
  }

  if (input.kind === 'sql-accounting') {
    const budgetMs = integer(input.budgetMs ?? 1_800, 100, 2_200);
    const frozenCapCalls = integer(input.frozenCapCalls ?? 150, 10, 500);
    const guard = createClockGuard(startedAt, budgetMs, { frozenDetectCalls: 10, frozenCapCalls });
    const schemaRows = await sdk.db.all(
      "SELECT name, type, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name",
    );
    guard.tick(1);
    const tables = [];
    const probeTables = [];
    let indexCount = 0;
    let totalRows = 0;
    let totalApproxDataBytes = 0;
    let allExact = true;
    let stopReason = null;

    for (const entry of Array.isArray(schemaRows) ? schemaRows : []) {
      if (entry?.type === 'index') {
        indexCount++;
        continue;
      }
      if (entry?.type !== 'table' || typeof entry?.name !== 'string') continue;
      if (/^__tg_probe_[a-f0-9]{12}$/.test(entry.name)) {
        probeTables.push(entry.name);
        continue;
      }
      stopReason = guard.shouldStop();
      if (stopReason) {
        allExact = false;
        break;
      }
      const quotedTable = `"${entry.name.replace(/"/g, '""')}"`;
      const tableInfo = {
        name: entry.name,
        rows: null,
        approxDataBytes: null,
        exact: false,
        columnSource: null,
        error: null,
      };
      try {
        const cntRow = await sdk.db.get(`SELECT count(*) AS rows FROM ${quotedTable}`);
        guard.tick(1);
        const rows = Number(cntRow?.rows ?? 0);
        tableInfo.rows = Number.isFinite(rows) ? rows : null;
        if (Number.isFinite(rows)) totalRows += rows;

        if (rows === 0) {
          tableInfo.approxDataBytes = 0;
          tableInfo.exact = true;
          tableInfo.columnSource = 'empty';
        } else if (Number.isFinite(rows)) {
          let cols = [];
          let sampleErr = null;
          try {
            const sample = await sdk.db.get(`SELECT * FROM ${quotedTable} LIMIT 1`);
            guard.tick(1);
            if (sample && typeof sample === 'object') {
              cols = Object.keys(sample);
              tableInfo.columnSource = 'sample';
            }
          } catch (err) {
            sampleErr = err;
            cols = parseColumnsFromCreateSql(entry.sql);
            if (cols.length > 0) tableInfo.columnSource = 'ddl-fallback';
          }

          if (cols.length === 0) {
            allExact = false;
            tableInfo.error = sampleErr
              ? serializeSdkError(sampleErr)
              : serializeSdkError(new Error('Could not discover table columns'));
          } else {
            const sumTerms = cols.map((col) => {
              const qCol = `"${col.replace(/"/g, '""')}"`;
              return `(CASE typeof(${qCol}) WHEN 'blob' THEN length(${qCol}) WHEN 'text' THEN length(cast(${qCol} AS BLOB)) WHEN 'integer' THEN 8 WHEN 'real' THEN 8 ELSE 0 END)`;
            });
            const rowExpr = sumTerms.join(' + ');
            if (rows <= 50_000) {
              const sumRow = await sdk.db.get(
                `SELECT coalesce(sum(${rowExpr}), 0) AS dataBytes FROM ${quotedTable}`,
              );
              guard.tick(1);
              const dataBytes = Number(sumRow?.dataBytes ?? 0);
              tableInfo.approxDataBytes = Number.isFinite(dataBytes) ? dataBytes : null;
              tableInfo.exact = Number.isFinite(dataBytes);
              if (Number.isFinite(dataBytes)) totalApproxDataBytes += dataBytes;
              else allExact = false;
            } else {
              const sampleSumRow = await sdk.db.get(
                `SELECT count(*) AS n, coalesce(sum(rowBytes), 0) AS dataBytes FROM (SELECT (${rowExpr}) AS rowBytes FROM ${quotedTable} LIMIT 1000)`,
              );
              guard.tick(1);
              const sampleN = Number(sampleSumRow?.n ?? 0);
              const sampleBytes = Number(sampleSumRow?.dataBytes ?? 0);
              if (sampleN > 0 && Number.isFinite(sampleBytes)) {
                const est = Math.round((sampleBytes / sampleN) * rows);
                tableInfo.approxDataBytes = est;
                totalApproxDataBytes += est;
              }
              tableInfo.exact = false;
              allExact = false;
            }
          }
        }
      } catch (error) {
        allExact = false;
        tableInfo.error = serializeSdkError(error);
      }
      tables.push(tableInfo);
    }

    return {
      startedAt,
      ...guard.state(),
      kind: 'sql-accounting',
      tableCount: tables.length,
      indexCount,
      probeTables,
      totalRows,
      totalApproxDataBytes,
      allExact,
      stoppedByTimeBudget: stopReason === 'time-budget',
      stoppedByFrozenClock: stopReason === 'clock-frozen-cap',
      tables,
      ok: true,
    };
  }

  if (input.kind === 'sql-limits') {
    const action = input.action;
    if (action === 'variables') {
      const count = integer(input.count, 1, 100_000);
      const placeholders = new Array(count);
      const params = {};
      for (let i = 0; i < count; i++) {
        const key = `:p${i.toString(36)}`;
        placeholders[i] = key;
        params[key] = 1;
      }
      const query = `SELECT 1 AS ok WHERE 0 IN (${placeholders.join(',')})`;
      const sqlBytes = utf8ByteLength(query);
      try {
        await sdk.db.get(query, params);
        return { startedAt, kind: 'sql-limits', action, count, sqlBytes, ok: true, error: null };
      } catch (error) {
        return { startedAt, kind: 'sql-limits', action, count, sqlBytes, ok: false, error: serializeSdkError(error) };
      }
    }
    if (action === 'all-rows') {
      const rows = integer(input.rows, 1, 1_000_000);
      try {
        const result = await sdk.db.all(
          'WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r WHERE n < :rows) SELECT n FROM r',
          { ':rows': rows },
        );
        const returned = Array.isArray(result) ? result.length : null;
        return {
          startedAt,
          kind: 'sql-limits',
          action,
          rowsRequested: rows,
          rowsReturned: returned,
          ok: returned === rows,
          error: returned === rows ? null : serializeSdkError(new Error(`Returned ${returned} rows, expected ${rows}`)),
        };
      } catch (error) {
        return {
          startedAt,
          kind: 'sql-limits',
          action,
          rowsRequested: rows,
          rowsReturned: null,
          ok: false,
          error: serializeSdkError(error),
        };
      }
    }
    if (action === 'all-bytes') {
      const rows = integer(input.rows, 1, 4_096);
      const cellBytes = integer(input.cellBytes, 64, 16 * 1024 * 1024);
      const mode = input.mode ?? 'blob';
      if (!['blob', 'text'].includes(mode)) throw new Error('Unknown all-bytes mode');
      const expr = mode === 'blob'
        ? 'randomblob(:sz)'
        : 'hex(randomblob(:sz))';
      const bindSz = mode === 'blob' ? cellBytes : Math.max(1, Math.floor(cellBytes / 2));
      try {
        const result = await sdk.db.all(
          `WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r WHERE n < :rows) SELECT n, ${expr} AS payload FROM r`,
          { ':rows': rows, ':sz': bindSz },
        );
        let totalPayloadBytes = 0;
        const rowsReturned = Array.isArray(result) ? result.length : 0;
        for (const row of Array.isArray(result) ? result : []) {
          const p = row?.payload;
          if (ArrayBuffer.isView(p) || (p && typeof p === 'object' && Number.isFinite(p.byteLength))) {
            totalPayloadBytes += p.byteLength;
          } else if (typeof p === 'string') {
            totalPayloadBytes += utf8ByteLength(p);
          }
        }
        return {
          startedAt,
          kind: 'sql-limits',
          action,
          mode,
          rowsRequested: rows,
          rowsReturned,
          cellBytes: mode === 'blob' ? bindSz : bindSz * 2,
          totalPayloadBytes,
          ok: rowsReturned === rows,
          error: rowsReturned === rows ? null : serializeSdkError(new Error(`Returned ${rowsReturned} rows, expected ${rows}`)),
        };
      } catch (error) {
        return {
          startedAt,
          kind: 'sql-limits',
          action,
          mode,
          rowsRequested: rows,
          rowsReturned: 0,
          cellBytes,
          totalPayloadBytes: 0,
          ok: false,
          error: serializeSdkError(error),
        };
      }
    }
    if (action === 'cell-size-expr') {
      const bytes = integer(input.bytes, 1, 256 * 1024 * 1024);
      const type = input.type ?? 'blob';
      if (!['blob', 'text'].includes(type)) throw new Error('Unknown cell-size type');
      const bindSz = type === 'blob' ? bytes : Math.max(1, Math.floor(bytes / 2));
      const query = type === 'blob'
        ? 'SELECT length(randomblob(:sz)) AS len'
        : 'SELECT length(hex(randomblob(:sz))) AS len';
      try {
        const row = await sdk.db.get(query, { ':sz': bindSz });
        const len = Number(row?.len ?? 0);
        const expected = type === 'blob' ? bindSz : bindSz * 2;
        return {
          startedAt,
          kind: 'sql-limits',
          action,
          type,
          requestedBytes: expected,
          measuredBytes: len,
          ok: len === expected,
          error: len === expected ? null : serializeSdkError(new Error(`Measured ${len}, expected ${expected}`)),
        };
      } catch (error) {
        return {
          startedAt,
          kind: 'sql-limits',
          action,
          type,
          requestedBytes: bytes,
          measuredBytes: null,
          ok: false,
          error: serializeSdkError(error),
        };
      }
    }
    if (action === 'cell-size-table') {
      const table = assertProbeTableName(input.table);
      const name = `"${table}"`;
      const bytes = integer(input.bytes, 1, 128 * 1024 * 1024);
      const type = input.type ?? 'blob';
      if (!['blob', 'text'].includes(type)) throw new Error('Unknown cell-size type');
      const bindSz = type === 'blob' ? bytes : Math.max(1, Math.floor(bytes / 2));
      const expected = type === 'blob' ? bindSz : bindSz * 2;
      const expr = type === 'blob' ? 'randomblob(:sz)' : 'hex(randomblob(:sz))';
      try {
        await sdk.db.run(`DELETE FROM ${name}`);
        await sdk.db.run(`INSERT INTO ${name}(payload) VALUES(${expr})`, { ':sz': bindSz });
        const row = await sdk.db.get(`SELECT length(payload) AS len, typeof(payload) AS colType FROM ${name}`);
        const len = Number(row?.len ?? 0);
        return {
          startedAt,
          kind: 'sql-limits',
          action,
          type,
          requestedBytes: expected,
          measuredBytes: len,
          colType: row?.colType ?? null,
          ok: len === expected,
          error: len === expected ? null : serializeSdkError(new Error(`Measured ${len}, expected ${expected}`)),
        };
      } catch (error) {
        return {
          startedAt,
          kind: 'sql-limits',
          action,
          type,
          requestedBytes: expected,
          measuredBytes: null,
          colType: null,
          ok: false,
          error: serializeSdkError(error),
        };
      } finally {
        try { await sdk.db.run(`DELETE FROM ${name}`); } catch {}
      }
    }
    throw new Error('Unknown sql-limits action');
  }

  if (input.kind === 'fetch-probe') {
    if (typeof sdk.fetch !== 'function') throw new Error('sdk.fetch is not available');
    const action = input.action;
    if (action === 'single') {
      const url = assertHttpsUrl(input.url);
      const method = input.method ?? 'GET';
      if (!['GET', 'POST', 'HEAD'].includes(method)) throw new Error('Unsupported fetch-probe method');
      const bodyBytes = input.bodyBytes === undefined ? 0 : integer(input.bodyBytes, 0, 64 * 1024 * 1024);
      const readBody = input.readBody !== false;
      const opts = { method };
      if (method === 'POST' && bodyBytes > 0) {
        opts.body = new Uint8Array(bodyBytes).fill(0x61);
      }
      try {
        const res = await sdk.fetch(url, opts);
        let responseBytes = null;
        if (readBody && method !== 'HEAD') {
          const text = await res.text();
          responseBytes = utf8ByteLength(text);
        }
        const endedAt = Date.now();
        return {
          startedAt,
          endedAt,
          elapsedMs: endedAt - startedAt,
          clockAdvanced: endedAt > startedAt,
          kind: 'fetch-probe',
          action,
          url,
          finalUrl: typeof res.url === 'string' ? res.url : null,
          method,
          bodyBytes,
          httpStatus: res.status,
          resOk: Boolean(res.ok),
          responseBytes,
          platformRejection: false,
          ok: Boolean(res.ok),
          error: null,
        };
      } catch (error) {
        const endedAt = Date.now();
        return {
          startedAt,
          endedAt,
          elapsedMs: endedAt - startedAt,
          clockAdvanced: endedAt > startedAt,
          kind: 'fetch-probe',
          action,
          url,
          finalUrl: null,
          method,
          bodyBytes,
          httpStatus: null,
          resOk: false,
          responseBytes: null,
          platformRejection: true,
          ok: false,
          error: serializeSdkError(error),
        };
      }
    }
    if (action === 'ssrf-check') {
      const targets = ['http://127.0.0.1/', 'http://169.254.169.254/'];
      const results = [];
      for (const url of targets) {
        try {
          const res = await sdk.fetch(url);
          results.push({ url, blocked: false, httpStatus: res.status, error: null });
        } catch (error) {
          results.push({ url, blocked: true, httpStatus: null, error: serializeSdkError(error) });
        }
      }
      return { startedAt, kind: 'fetch-probe', action, results, ok: true };
    }
    if (action === 'burst') {
      const url = assertHttpsUrl(input.url);
      const count = integer(input.count ?? 20, 1, 200);
      const concurrency = integer(input.concurrency ?? 10, 1, 100);
      const budgetMs = integer(input.budgetMs ?? 1_800, 100, 2_200);
      const frozenCapCalls = integer(input.frozenCapCalls ?? 50, 5, 200);
      const guard = createClockGuard(startedAt, budgetMs, { frozenDetectCalls: 10, frozenCapCalls });
      let attempted = 0;
      let succeeded = 0;
      let platformErrorCount = 0;
      let firstPlatformError = null;
      const httpStatusCounts = {};
      let stopReason = null;

      while (attempted < count) {
        stopReason = guard.shouldStop();
        if (stopReason) break;
        const batchSize = Math.min(concurrency, count - attempted);
        const settled = await Promise.allSettled(
          Array.from({ length: batchSize }, async () => {
            const res = await sdk.fetch(url);
            try { await res.text(); } catch {}
            return res.status;
          }),
        );
        attempted += batchSize;
        guard.tick(batchSize);
        let sawPlatformError = false;
        for (const outcome of settled) {
          if (outcome.status === 'fulfilled') {
            const st = `http_${outcome.value}`;
            httpStatusCounts[st] = (httpStatusCounts[st] ?? 0) + 1;
            if (outcome.value >= 200 && outcome.value < 300) succeeded++;
          } else {
            platformErrorCount++;
            sawPlatformError = true;
            if (!firstPlatformError) firstPlatformError = serializeSdkError(outcome.reason);
          }
        }
        if (sawPlatformError) break;
      }

      return {
        startedAt,
        ...guard.state(),
        kind: 'fetch-probe',
        action,
        url,
        count,
        concurrency,
        budgetMs,
        attempted,
        succeeded,
        httpStatusCounts,
        platformErrorCount,
        firstPlatformError,
        stoppedByTimeBudget: stopReason === 'time-budget',
        stoppedByFrozenClock: stopReason === 'clock-frozen-cap',
        ok: platformErrorCount === 0,
        error: firstPlatformError,
      };
    }
    throw new Error('Unknown fetch-probe action');
  }

  if (input.kind === 'tasks-deployed') {
    const action = input.action;
    if (action === 'kv-get') {
      if (!sdk.kv) throw new Error('sdk.kv is not available in this runtime');
      const prefix = assertProbePrefix(input.prefix);
      if (!Array.isArray(input.keys) || input.keys.length === 0 || input.keys.length > 100) {
        throw new Error('keys must be an array of 1 to 100 suffixes');
      }
      const fullKeys = input.keys.map((suffix) => {
        if (typeof suffix !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(suffix)) {
          throw new Error('Invalid probe key suffix');
        }
        return `${prefix}${suffix}`;
      });
      const consistent = input.consistent !== false;
      try {
        let values;
        if (fullKeys.length === 1) {
          const single = consistent
            ? await sdk.kv.get(fullKeys[0], { consistent: true })
            : await sdk.kv.get(fullKeys[0]);
          values = [single];
        } else {
          values = consistent
            ? await sdk.kv.getMany(fullKeys, { consistent: true })
            : await sdk.kv.getMany(fullKeys);
        }
        return {
          startedAt,
          kind: 'tasks-deployed',
          action,
          values: toJsonSafe(Array.isArray(values) ? values : []),
          rateLimited: false,
          retryAfter: null,
          ok: true,
          error: null,
        };
      } catch (error) {
        return {
          startedAt,
          kind: 'tasks-deployed',
          action,
          values: [],
          rateLimited: error?.type === 'RATE_LIMITED',
          retryAfter: toJsonSafe(error?.parameters?.retry_after ?? null) ?? null,
          ok: false,
          error: serializeSdkError(error),
        };
      }
    }

    if (!sdk.tasks) throw new Error('sdk.tasks is not available in this runtime');
    const taskName = input.taskName ?? 'probeWorker';
    if (taskName !== 'probeWorker') {
      throw new Error('tasks-deployed probes may only enqueue probeWorker');
    }

    if (action === 'enqueue-one') {
      const payload = input.payload ?? { noop: true };
      if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new Error('payload must be a plain JSON object');
      }
      if (payload.prefix !== undefined) assertProbePrefix(payload.prefix);
      let opts;
      if (input.delay !== undefined) {
        opts = { delay: integer(input.delay, 0, 1_000_000) };
      } else if (input.at !== undefined) {
        opts = { at: integer(input.at, 0, 1e15) };
      }
      try {
        if (opts !== undefined) await sdk.tasks.enqueue(taskName, payload, opts);
        else await sdk.tasks.enqueue(taskName, payload);
        return {
          startedAt,
          endedAt: Date.now(),
          kind: 'tasks-deployed',
          action,
          taskName,
          ok: true,
          error: null,
        };
      } catch (error) {
        return {
          startedAt,
          endedAt: Date.now(),
          kind: 'tasks-deployed',
          action,
          taskName,
          ok: false,
          error: serializeSdkError(error),
        };
      }
    }

    if (action === 'enqueue-payload-size') {
      const jsonBytes = integer(input.jsonBytes, 24, 2_097_152);
      const overhead = utf8ByteLength(JSON.stringify({ noop: true, d: '' }));
      const payload = { noop: true, d: 'a'.repeat(Math.max(0, jsonBytes - overhead)) };
      const actualJsonBytes = utf8ByteLength(JSON.stringify(payload));
      try {
        await sdk.tasks.enqueue(taskName, payload);
        return {
          startedAt,
          kind: 'tasks-deployed',
          action,
          taskName,
          jsonBytes,
          actualJsonBytes,
          ok: true,
          error: null,
        };
      } catch (error) {
        return {
          startedAt,
          kind: 'tasks-deployed',
          action,
          taskName,
          jsonBytes,
          actualJsonBytes,
          ok: false,
          error: serializeSdkError(error),
        };
      }
    }

    if (action === 'enqueue-burst') {
      const count = integer(input.count ?? 15, 1, 25);
      const mode = input.mode ?? 'sequential';
      if (!['sequential', 'parallel'].includes(mode)) throw new Error('Unknown enqueue-burst mode');
      const opts = input.delay !== undefined ? { delay: integer(input.delay, 0, 86_400) } : undefined;
      const concurrencyBatch = input.concurrencyBatch ?? null;
      const buildPayload = (i) => {
        if (concurrencyBatch) {
          const prefix = assertProbePrefix(concurrencyBatch.prefix);
          const slotStart = integer(concurrencyBatch.slotStart ?? 0, 0, 100);
          const slot = slotStart + i;
          return {
            action: 'concurrency-slot',
            prefix,
            resultKey: `conc_${slot}`,
            slot,
            targetMs: integer(concurrencyBatch.targetMs ?? 1_500, 100, 10_000),
          };
        }
        return { noop: true, seq: (input.seqStart ?? 0) + i };
      };

      if (mode === 'sequential') {
        let succeeded = 0;
        let firstFailedAt = null;
        let firstError = null;
        for (let i = 0; i < count; i++) {
          try {
            const payload = buildPayload(i);
            if (opts !== undefined) await sdk.tasks.enqueue(taskName, payload, opts);
            else await sdk.tasks.enqueue(taskName, payload);
            succeeded++;
          } catch (error) {
            firstFailedAt = i + 1;
            firstError = serializeSdkError(error);
            break;
          }
        }
        return {
          startedAt,
          endedAt: Date.now(),
          kind: 'tasks-deployed',
          action,
          taskName,
          mode,
          requested: count,
          succeeded,
          firstFailedAt,
          ok: firstError === null,
          error: firstError,
        };
      }

      const settled = await Promise.allSettled(
        Array.from({ length: count }, (_, i) => {
          const payload = buildPayload(i);
          return opts !== undefined
            ? sdk.tasks.enqueue(taskName, payload, opts)
            : sdk.tasks.enqueue(taskName, payload);
        }),
      );
      let succeeded = 0;
      let failed = 0;
      let firstError = null;
      for (const outcome of settled) {
        if (outcome.status === 'fulfilled') succeeded++;
        else {
          failed++;
          if (!firstError) firstError = serializeSdkError(outcome.reason);
        }
      }
      return {
        startedAt,
        endedAt: Date.now(),
        kind: 'tasks-deployed',
        action,
        taskName,
        mode,
        requested: count,
        succeeded,
        failed,
        ok: failed === 0,
        error: firstError,
      };
    }

    throw new Error('Unknown tasks-deployed action');
  }

  throw new Error('Unknown probe kind');
}
