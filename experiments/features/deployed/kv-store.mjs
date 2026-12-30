export function extractRpcError(record) {
  if (!record || typeof record !== 'object') {
    return {
      httpStatus: null,
      error: 'Missing RPC response record',
      errorType: null,
      errorCode: null,
      parameters: null,
    };
  }
  return {
    httpStatus: record.httpStatus ?? null,
    error: record.error ?? null,
    errorType: record.errorType ?? null,
    errorCode: record.errorCode ?? null,
    parameters: record.parameters ?? null,
  };
}

export function extractInnerError(record) {
  if (!record?.ok) return extractRpcError(record);
  const err = record.value?.error;
  if (!err || typeof err !== 'object') return null;
  return {
    name: err.name ?? 'Error',
    message: err.message ?? null,
    type: err.type ?? null,
    description: err.description ?? null,
    parameters: err.parameters ?? null,
  };
}

function rateLimitWaitMs(retryAfter) {
  const sec = Number.isFinite(Number(retryAfter)) && Number(retryAfter) >= 0 ? Number(retryAfter) : 1;
  return Math.min(Math.ceil(sec) + 1, 65) * 1000;
}

export async function kvGetConsistent(
  requestProbe,
  prefix,
  keys,
  { sleep = (ms) => new Promise((r) => setTimeout(r, ms)), maxRateLimitRetries = 3 } = {},
) {
  let attempt = 0;
  while (true) {
    const rec = await requestProbe({
      kind: 'tasks-deployed',
      action: 'kv-get',
      prefix,
      keys,
      consistent: true,
    });
    if (rec?.ok && rec.value?.ok) {
      return {
        ok: true,
        values: Array.isArray(rec.value.values) ? rec.value.values : [],
        record: rec,
        error: null,
      };
    }
    if (rec?.ok && rec.value?.rateLimited === true && attempt < maxRateLimitRetries) {
      attempt++;
      await sleep(rateLimitWaitMs(rec.value.retryAfter));
      continue;
    }
    return {
      ok: false,
      values: [],
      record: rec,
      error: extractInnerError(rec),
    };
  }
}

export async function kvFillScratch(
  requestProbe,
  prefix,
  { keyPrefix = 'p_', startIndex = 0, count = 32, jsonBytes = 65_536, ttl = 300 } = {},
) {
  const rec = await requestProbe({
    kind: 'kv',
    action: 'fill',
    prefix,
    keyPrefix,
    startIndex,
    count,
    jsonBytes,
    ttl,
  });
  return {
    ok: Boolean(rec?.ok && rec.value?.ok && rec.value.written === count),
    written: rec?.value?.written ?? 0,
    storageFull: rec?.value?.storageFull === true,
    error: extractInnerError(rec),
    record: rec,
  };
}

export async function kvDeleteScratchRange(
  requestProbe,
  prefix,
  { keyPrefix = 'p_', startIndex = 0, count = 32 } = {},
) {
  const rec = await requestProbe({
    kind: 'kv',
    action: 'delete-range',
    prefix,
    keyPrefix,
    startIndex,
    count,
  });
  return {
    ok: Boolean(rec?.ok && rec.value?.ok),
    deleted: rec?.value?.deleted ?? 0,
    error: extractInnerError(rec),
    record: rec,
  };
}

export async function kvSweepPrefix(
  requestProbe,
  prefix,
  { sleep = (ms) => new Promise((r) => setTimeout(r, ms)), maxPasses = 50, initialLimit = 100 } = {},
) {
  let limit = initialLimit;
  let passes = 0;
  let totalFound = 0;
  let totalDeleted = 0;
  let lastError = null;
  let rateLimitRetries = 0;

  while (passes < maxPasses) {
    passes++;
    const rec = await requestProbe({
      kind: 'kv',
      action: 'cleanup-prefix',
      prefix,
      limit,
    });
    if (rec?.ok && rec.value?.ok) {
      const found = Number.isFinite(rec.value.found) ? rec.value.found : 0;
      const deleted = Number.isFinite(rec.value.deleted) ? rec.value.deleted : 0;
      totalFound += found;
      totalDeleted += deleted;
      if (found === 0) {
        lastError = null;
        break;
      }
      continue;
    }
    if (rec?.ok && rec.value?.rateLimited === true && rateLimitRetries < 5) {
      rateLimitRetries++;
      passes--;
      await sleep(rateLimitWaitMs(rec.value.retryAfter));
      continue;
    }
    lastError = extractInnerError(rec);
    if (limit > 10) {
      limit = Math.max(10, Math.floor(limit / 2));
      continue;
    }
    break;
  }

  let verifyRec = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    verifyRec = await requestProbe({
      kind: 'kv',
      action: 'verify-empty',
      prefix,
    });
    if (verifyRec?.ok && verifyRec.value?.ok) break;
    if (verifyRec?.ok && verifyRec.value?.rateLimited === true && attempt < 3) {
      await sleep(rateLimitWaitMs(verifyRec.value.retryAfter));
      continue;
    }
    break;
  }

  const verifyOk = Boolean(verifyRec?.ok && verifyRec.value?.ok);
  const empty = verifyOk && verifyRec.value.empty === true;
  const remaining = verifyOk ? (verifyRec.value.remaining ?? 0) : null;

  return {
    ok: empty && lastError === null,
    passes,
    totalFound,
    totalDeleted,
    empty,
    remaining,
    error: lastError ?? (verifyOk ? null : extractInnerError(verifyRec)),
  };
}
