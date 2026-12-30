import { parseEnvInt } from './state.mjs';
import { extractInnerError, extractRpcError, kvGetConsistent } from './kv-store.mjs';
import { binarySearchMax, bracketRange } from './binary-search.mjs';

const PAYLOAD_BRACKETS_BYTES = [1024, 16_384, 65_536, 262_144, 524_288, 1_048_576, 2_097_152];
const PAYLOAD_DESCENT_BYTES = [512, 256, 128, 64, 32, 24];
const CONCURRENCY_SLOTS = 20;
const CONCURRENCY_POLL_MS = 250;
const QUEUE_DEPTH_DELAY_SECONDS = 300;

/**
 * Exact sweep-line peak overlap across task execution intervals `{ startedAt, endedAt }`.
 * Half-open `[start, end)` semantics for positive-duration intervals (touching endpoints
 * do not overlap), while zero-duration intervals `[t, t]` count as instantaneous point
 * events so they contribute >= 1 without producing negative overlap.
 */
export function computeMaxConcurrentOverlap(intervals) {
  if (!Array.isArray(intervals) || intervals.length === 0) return 0;
  const events = [];
  for (const item of intervals) {
    if (!item || typeof item !== 'object') continue;
    const s = Number(item.startedAt);
    const e = Number(item.endedAt);
    if (!Number.isFinite(s) || !Number.isFinite(e) || e < s) continue;
    if (e > s) {
      events.push({ time: s, priority: 1, delta: 1 });
      events.push({ time: e, priority: 0, delta: -1 });
    } else {
      events.push({ time: s, priority: 2, delta: 1 });
      events.push({ time: s, priority: 3, delta: -1 });
    }
  }
  if (events.length === 0) return 0;
  events.sort((a, b) => (a.time !== b.time ? a.time - b.time : a.priority - b.priority));

  let current = 0;
  let maxOverlap = 0;
  for (const ev of events) {
    current += ev.delta;
    if (current > maxOverlap) maxOverlap = current;
  }
  return maxOverlap;
}

function readQueueGauge(tasksRec) {
  if (!tasksRec?.ok || !tasksRec.value || typeof tasksRec.value !== 'object') {
    return { ok: false, pending: null, running: null };
  }
  const q = tasksRec.value.queue && typeof tasksRec.value.queue === 'object' ? tasksRec.value.queue : {};
  return {
    ok: true,
    pending: Number.isFinite(Number(q.pending)) ? Math.max(0, Math.floor(Number(q.pending))) : 0,
    running: Number.isFinite(Number(q.running)) ? Math.max(0, Math.floor(Number(q.running))) : 0,
  };
}

async function measureConcurrency({
  prefix,
  inSync,
  baselinePending,
  requestProbe,
  requestTasksStatus,
  sleep,
  now,
  pollIntervalMs = CONCURRENCY_POLL_MS,
  dispatchGraceMs = 9_000,
  maxWaitMs = 45_000,
}) {
  if (inSync === false) {
    return {
      skipped: true,
      reason: 'tasks-not-in-sync',
      note: 'GET /manage/tasks reported in_sync: false; skipping queued task concurrency measurement.',
    };
  }

  const startedAt = now();
  const [batch1, batch2] = await Promise.all([
    requestProbe({
      kind: 'tasks-deployed',
      action: 'enqueue-burst',
      taskName: 'probeWorker',
      mode: 'parallel',
      count: 10,
      concurrencyBatch: { prefix, slotStart: 0, targetMs: 1_500 },
    }),
    requestProbe({
      kind: 'tasks-deployed',
      action: 'enqueue-burst',
      taskName: 'probeWorker',
      mode: 'parallel',
      count: 10,
      concurrencyBatch: { prefix, slotStart: 10, targetMs: 1_500 },
    }),
  ]);

  const enqueuedCount =
    (batch1?.ok && Number.isFinite(batch1.value?.succeeded) ? batch1.value.succeeded : 0) +
    (batch2?.ok && Number.isFinite(batch2.value?.succeeded) ? batch2.value.succeeded : 0);

  if (enqueuedCount === 0) {
    return {
      skipped: false,
      requested: CONCURRENCY_SLOTS,
      enqueued: 0,
      completed: 0,
      maxObservedRunning: 0,
      maxObservedPending: 0,
      maxConcurrentOverlap: 0,
      enqueueErrors: [extractInnerError(batch1), extractInnerError(batch2)].filter(Boolean),
    };
  }

  const slotKeys = Array.from({ length: CONCURRENCY_SLOTS }, (_, i) => `conc_${i}`);
  let maxObservedRunning = 0;
  let maxObservedPending = 0;
  let observedActive = false;
  let consecutiveDrained = 0;
  let simulatedMs = 0;
  let lastKvCheckMs = -Infinity;
  let latestSlotValues = [];
  let pollCount = 0;

  while (true) {
    pollCount++;
    const tasksRec = await requestTasksStatus();
    const gauge = readQueueGauge(tasksRec);
    const effectiveElapsedMs = Math.max(Math.max(0, now() - startedAt), simulatedMs);

    if (gauge.ok) {
      if (gauge.running > maxObservedRunning) maxObservedRunning = gauge.running;
      if (gauge.pending > maxObservedPending) maxObservedPending = gauge.pending;
    }

    const queueActive = gauge.ok && (gauge.running > 0 || gauge.pending > baselinePending);
    const queueDrained = gauge.ok && gauge.running === 0 && gauge.pending <= baselinePending;

    if (queueActive) {
      observedActive = true;
      consecutiveDrained = 0;
    } else if (queueDrained && observedActive) {
      consecutiveDrained++;
    }

    const drainConfirmed = observedActive && consecutiveDrained >= 2;
    const graceExpired = !observedActive && queueDrained && effectiveElapsedMs >= dispatchGraceMs;
    const timedOut = effectiveElapsedMs >= maxWaitMs;
    const shouldCheckKv =
      drainConfirmed ||
      graceExpired ||
      timedOut ||
      (pollCount === 1 && queueDrained) ||
      effectiveElapsedMs - lastKvCheckMs >= 2_000;

    if (shouldCheckKv) {
      lastKvCheckMs = effectiveElapsedMs;
      const kvRes = await kvGetConsistent(requestProbe, prefix, slotKeys, { sleep });
      if (kvRes.ok) {
        latestSlotValues = kvRes.values;
        const doneCount = latestSlotValues.filter((v) => v && v.status === 'completed').length;
        if (doneCount >= enqueuedCount) break;
        if (doneCount > 0) observedActive = true;
      }
    }

    if (drainConfirmed || graceExpired || timedOut) break;

    await sleep(pollIntervalMs);
    simulatedMs += pollIntervalMs;
  }

  const intervals = [];
  let clockFrozenIntervals = 0;
  for (const val of latestSlotValues) {
    if (!val || val.status !== 'completed') continue;
    const s = Number(val.startedAt);
    const e = Number(val.endedAt);
    if (Number.isFinite(s) && Number.isFinite(e) && e >= s) {
      if (e === s) clockFrozenIntervals++;
      intervals.push({
        slot: val.slot,
        startedAt: s,
        endedAt: e,
        elapsedMs: val.elapsedMs ?? (e - s),
        calls: val.calls ?? null,
      });
    }
  }

  return {
    skipped: false,
    requested: CONCURRENCY_SLOTS,
    enqueued: enqueuedCount,
    completed: intervals.length,
    maxObservedRunning,
    maxObservedPending,
    maxConcurrentOverlap: computeMaxConcurrentOverlap(intervals),
    clockFrozenIntervals,
    polls: pollCount,
    pollIntervalMs,
    intervals,
  };
}

async function measurePerRunCap({ requestProbe }) {
  const seqRec = await requestProbe({
    kind: 'tasks-deployed',
    action: 'enqueue-burst',
    taskName: 'probeWorker',
    mode: 'sequential',
    count: 15,
    seqStart: 0,
  });

  const parRec = await requestProbe({
    kind: 'tasks-deployed',
    action: 'enqueue-burst',
    taskName: 'probeWorker',
    mode: 'parallel',
    count: 12,
    seqStart: 100,
  });

  const seq = {
    ok: Boolean(seqRec?.ok && seqRec.value?.ok),
    requested: 15,
    succeeded: seqRec?.ok ? (seqRec.value?.succeeded ?? 0) : 0,
    firstFailedAt: seqRec?.ok ? (seqRec.value?.firstFailedAt ?? null) : null,
    error: extractInnerError(seqRec),
  };

  const par = {
    ok: Boolean(parRec?.ok && parRec.value?.ok),
    requested: 12,
    succeeded: parRec?.ok ? (parRec.value?.succeeded ?? 0) : 0,
    failed: parRec?.ok ? (parRec.value?.failed ?? 0) : 12,
    error: extractInnerError(parRec),
  };

  return {
    sequential: seq,
    parallel: par,
    perRunCap: seq.firstFailedAt !== null ? seq.succeeded : null,
    confirmedCapAt10: seq.succeeded === 10 && seq.firstFailedAt === 11,
  };
}

async function measurePayloadBytes({ requestProbe }) {
  const testBytes = async (jsonBytes) => {
    const rec = await requestProbe({
      kind: 'tasks-deployed',
      action: 'enqueue-payload-size',
      taskName: 'probeWorker',
      jsonBytes,
    });
    const ok = Boolean(rec?.ok && rec.value?.ok);
    return {
      ok,
      jsonBytes,
      actualJsonBytes: rec?.ok ? (rec.value?.actualJsonBytes ?? jsonBytes) : jsonBytes,
      error: ok ? null : extractInnerError(rec),
    };
  };

  const bracket = await bracketRange({
    brackets: PAYLOAD_BRACKETS_BYTES,
    descentValues: PAYLOAD_DESCENT_BYTES,
    testValue: testBytes,
  });

  const refined = await binarySearchMax({
    lowPass: bracket.lowPass,
    highFail: bracket.highFail,
    step: 1,
    testValue: testBytes,
    probes: bracket.probes,
  });

  return {
    maxPassedBytes: refined.lowPass,
    minFailedBytes: refined.highFail,
    lowerBoundOnly: refined.highFail === null && refined.lowPass !== null,
    firstFailError: bracket.firstFail?.error ?? null,
    boundaryFailError: refined.boundaryFail?.error ?? bracket.firstFail?.error ?? null,
    probes: refined.probes,
  };
}

async function measureDelayBoundary({ requestProbe, now, baselinePending }) {
  let updatedBaseline = baselinePending;

  const delay86401Rec = await requestProbe({
    kind: 'tasks-deployed',
    action: 'enqueue-one',
    taskName: 'probeWorker',
    payload: { noop: true, tag: 'delay-86401' },
    delay: 86_401,
  });
  const delay86401Ok = Boolean(delay86401Rec?.ok && delay86401Rec.value?.ok);
  if (delay86401Ok) updatedBaseline++;

  const nowSec = Math.floor(now() / 1000);
  const targetAt = nowSec + 86_405;
  const at86405Rec = await requestProbe({
    kind: 'tasks-deployed',
    action: 'enqueue-one',
    taskName: 'probeWorker',
    payload: { noop: true, tag: 'at-86405' },
    at: targetAt,
  });
  const at86405Ok = Boolean(at86405Rec?.ok && at86405Rec.value?.ok);
  if (at86405Ok) updatedBaseline++;

  const delay86400Rec = await requestProbe({
    kind: 'tasks-deployed',
    action: 'enqueue-one',
    taskName: 'probeWorker',
    payload: { noop: true, tag: 'delay-86400' },
    delay: 86_400,
  });
  const delay86400Ok = Boolean(delay86400Rec?.ok && delay86400Rec.value?.ok);
  if (delay86400Ok) updatedBaseline++;

  return {
    delay86401: {
      delaySeconds: 86_401,
      ok: delay86401Ok,
      error: delay86401Ok ? null : extractInnerError(delay86401Rec),
    },
    atPlus86405: {
      atUnixSeconds: targetAt,
      offsetSeconds: 86_405,
      ok: at86405Ok,
      error: at86405Ok ? null : extractInnerError(at86405Rec),
    },
    delay86400: {
      delaySeconds: 86_400,
      ok: delay86400Ok,
      error: delay86400Ok ? null : extractInnerError(delay86400Rec),
    },
    maxDelaySecondsConfirmed: delay86400Ok && !delay86401Ok && !at86405Ok,
    baselinePendingBefore: baselinePending,
    baselinePendingAfter: updatedBaseline,
  };
}

async function measureQueueDepth({
  requestProbe,
  requestTasksStatus,
  baselinePending,
  maxQueueDepth,
}) {
  const initialGauge = readQueueGauge(await requestTasksStatus());
  const startingPending = initialGauge.ok ? initialGauge.pending : baselinePending;
  let maxObservedPending = startingPending;
  let finalPending = startingPending;

  let enqueuedInTest = 0;
  let batchesAttempted = 0;
  let limitConfirmed = false;
  let throttledByManageRun = false;
  let stopReason = 'cap-reached';
  let firstTaskError = null;
  let rpcError = null;

  while (enqueuedInTest < maxQueueDepth) {
    const batchSize = Math.min(10, maxQueueDepth - enqueuedInTest);
    batchesAttempted++;
    const rec = await requestProbe(
      {
        kind: 'tasks-deployed',
        action: 'enqueue-burst',
        taskName: 'probeWorker',
        mode: 'sequential',
        count: batchSize,
        delay: QUEUE_DEPTH_DELAY_SECONDS,
        seqStart: enqueuedInTest,
      },
      { retryRateLimit: false },
    );

    if (Number.isFinite(rec?.rateLimitedRetries) && rec.rateLimitedRetries > 0) {
      throttledByManageRun = true;
    }

    if (!rec?.ok) {
      rpcError = extractRpcError(rec);
      if (rec?.httpStatus === 429 || rec?.errorType === 'RATE_LIMITED') {
        throttledByManageRun = true;
        stopReason = 'manage-run-429';
      } else {
        stopReason = 'rpc-error';
      }
      break;
    }

    const succeeded = Number.isFinite(rec.value?.succeeded) ? rec.value.succeeded : 0;
    enqueuedInTest += succeeded;

    if (!rec.value?.ok || rec.value?.error) {
      limitConfirmed = true;
      stopReason = 'task-error';
      firstTaskError = extractInnerError(rec);
      break;
    }

    if (batchesAttempted % 5 === 0) {
      const gauge = readQueueGauge(await requestTasksStatus());
      if (gauge.ok) {
        if (gauge.pending > maxObservedPending) maxObservedPending = gauge.pending;
        finalPending = gauge.pending;
      }
    }
  }

  const endGauge = readQueueGauge(await requestTasksStatus());
  if (endGauge.ok) {
    if (endGauge.pending > maxObservedPending) maxObservedPending = endGauge.pending;
    finalPending = endGauge.pending;
  }

  return {
    delaySeconds: QUEUE_DEPTH_DELAY_SECONDS,
    maxDepthCap: maxQueueDepth,
    baselinePendingBefore: baselinePending,
    startingPending,
    enqueuedInTest,
    maxObservedPending,
    finalPending,
    batchesAttempted,
    limitConfirmed,
    lowerBoundOnly: !limitConfirmed,
    throttledByManageRun,
    stopReason,
    firstTaskError,
    rpcError,
  };
}

export async function runEnqueueLimitsGroup({
  prefix,
  inSync = true,
  baselinePending = 0,
  requestProbe,
  requestTasksStatus,
  sleep,
  now,
  env = process.env,
  log = () => {},
  concurrencyPollIntervalMs = CONCURRENCY_POLL_MS,
}) {
  const maxQueueDepth = parseEnvInt(env, 'TGCLOUD_DEPLOYED_MAX_QUEUE_DEPTH', 500, 10, 50_000);

  log('[deployed:B] Measuring queued task concurrency (20 simultaneous slots)...');
  const concurrency = await measureConcurrency({
    prefix,
    inSync,
    baselinePending,
    requestProbe,
    requestTasksStatus,
    sleep,
    now,
    pollIntervalMs: concurrencyPollIntervalMs,
  });

  log('[deployed:B] Measuring per-run enqueue cap (sequential 1..15 & parallel 12)...');
  const perRunCap = await measurePerRunCap({ requestProbe });

  log('[deployed:B] Measuring exact task input JSON payload byte cap...');
  const payloadBytes = await measurePayloadBytes({ requestProbe });

  // MUST run BEFORE queue-depth so queue saturation cannot trigger a false failure on delay: 86_400.
  log('[deployed:B] Measuring exact 24 h delay boundary (before queue-depth)...');
  const delayBoundary = await measureDelayBoundary({
    requestProbe,
    now,
    baselinePending,
  });

  // MUST run LAST in Group B.
  log(`[deployed:B] Measuring bounded pending queue depth (delay 300s, cap ${maxQueueDepth})...`);
  const queueDepth = await measureQueueDepth({
    requestProbe,
    requestTasksStatus,
    baselinePending: delayBoundary.baselinePendingAfter,
    maxQueueDepth,
  });

  return {
    concurrency,
    perRunCap,
    payloadBytes,
    delayBoundary,
    queueDepth,
  };
}
