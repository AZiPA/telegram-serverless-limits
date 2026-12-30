import { parseEnvInt } from './state.mjs';
import {
  extractInnerError,
  extractRpcError,
  kvDeleteScratchRange,
  kvFillScratch,
  kvGetConsistent,
} from './kv-store.mjs';
import { binarySearchMax, bracketRange } from './binary-search.mjs';

const MEMORY_BRACKETS_MIB = [126, 127, 128, 256, 512];
const MEMORY_DESCENT_MIB = [64, 32, 16, 8, 4, 2, 1];
const IPC_CELL_BYTES = 65_536;
const DEFAULT_DISPATCH_GRACE_MS = 9_000;
const DEFAULT_IPC_TIMEOUT_MS = 25_000;

function kvProgressFingerprint(kv) {
  if (!kv || typeof kv !== 'object') return null;
  return JSON.stringify([
    kv.status ?? null,
    kv.slice ?? null,
    kv.heartbeats ?? null,
    kv.calls ?? null,
    kv.lastAt ?? null,
    kv.elapsedMs ?? null,
  ]);
}

function readQueueCounters(tasksRec) {
  if (!tasksRec?.ok || !tasksRec.value || typeof tasksRec.value !== 'object') {
    return { ok: false, inSync: null, pending: null, running: null };
  }
  const v = tasksRec.value;
  const q = v.queue && typeof v.queue === 'object' ? v.queue : {};
  return {
    ok: true,
    inSync: typeof v.in_sync === 'boolean' ? v.in_sync : null,
    pending: Number.isFinite(Number(q.pending)) ? Math.max(0, Math.floor(Number(q.pending))) : 0,
    running: Number.isFinite(Number(q.running)) ? Math.max(0, Math.floor(Number(q.running))) : 0,
  };
}

/**
 * Enqueue one `tasks/probeWorker` task and poll for completion/kill without
 * racing against initial dispatch lag or burning `/manage/run` tokens.
 */
export async function runQueuedTaskProbe(
  payload,
  {
    prefix,
    resultKey,
    baselinePending = 0,
    requestProbe,
    requestTasksStatus,
    sleep,
    now,
    pollIntervalMs = 500,
    dispatchGraceMs = DEFAULT_DISPATCH_GRACE_MS,
    maxWaitMs = 60_000,
    kvIdleCheckIntervalMs = 2_000,
    kvActiveCheckIntervalMs = 5_000,
  },
) {
  const enqueuedAt = now();
  const enqueueRec = await requestProbe({
    kind: 'tasks-deployed',
    action: 'enqueue-one',
    taskName: 'probeWorker',
    payload: { ...payload, prefix, resultKey },
  });

  if (!enqueueRec?.ok || !enqueueRec.value?.ok) {
    return {
      ok: false,
      outcome: 'enqueue-failed',
      timedOut: false,
      observedActive: false,
      kv: null,
      lastKv: null,
      enqueueError: extractInnerError(enqueueRec),
      enqueuedAt,
      completedAt: now(),
      driverElapsedMs: Math.max(0, now() - enqueuedAt),
      driverObservedDrainMs: null,
      polls: 0,
    };
  }

  let observedActive = false;
  let consecutiveDrained = 0;
  let firstActiveAt = null;
  let firstDrainedAt = null;
  let lastKv = null;
  let lastKvFingerprint = null;
  let lastKvCheckMs = -Infinity;
  let pollCount = 0;
  let simulatedMs = 0;

  while (true) {
    pollCount++;
    const tasksRec = await requestTasksStatus();
    const counters = readQueueCounters(tasksRec);
    const effectiveElapsedMs = Math.max(Math.max(0, now() - enqueuedAt), simulatedMs);

    const queueActive = counters.ok && (counters.running > 0 || counters.pending > baselinePending);
    const queueDrained = counters.ok && counters.running === 0 && counters.pending <= baselinePending;

    if (queueActive) {
      observedActive = true;
      if (firstActiveAt === null) firstActiveAt = now();
      consecutiveDrained = 0;
      firstDrainedAt = null;
    } else if (queueDrained && observedActive) {
      if (consecutiveDrained === 0) firstDrainedAt = now();
      consecutiveDrained++;
    }

    const drainConfirmed = observedActive && consecutiveDrained >= 2;
    const graceExpired = !observedActive && queueDrained && effectiveElapsedMs >= dispatchGraceMs;
    const hardTimeout = effectiveElapsedMs >= maxWaitMs;
    const shouldCheckKv =
      (pollCount === 1 && queueDrained) ||
      drainConfirmed ||
      graceExpired ||
      hardTimeout ||
      (!observedActive && effectiveElapsedMs - lastKvCheckMs >= kvIdleCheckIntervalMs) ||
      (observedActive && effectiveElapsedMs - lastKvCheckMs >= kvActiveCheckIntervalMs);

    if (shouldCheckKv) {
      lastKvCheckMs = effectiveElapsedMs;
      const kvRes = await kvGetConsistent(requestProbe, prefix, [resultKey], { sleep });
      const val = kvRes.ok && kvRes.values.length > 0 ? kvRes.values[0] : null;
      if (val && typeof val === 'object') {
        const hadPriorKv = lastKvFingerprint !== null;
        const fp = kvProgressFingerprint(val);
        const progressed = fp !== lastKvFingerprint;
        lastKv = val;
        lastKvFingerprint = fp;

        if (val.status === 'completed') {
          const completedAt = now();
          return {
            ok: true,
            outcome: 'completed',
            timedOut: false,
            observedActive: true,
            kv: val,
            lastKv: val,
            enqueueError: null,
            enqueuedAt,
            firstActiveAt,
            completedAt,
            driverElapsedMs: Math.max(0, completedAt - enqueuedAt),
            driverObservedDrainMs: Math.max(0, (firstDrainedAt ?? completedAt) - enqueuedAt),
            polls: pollCount,
          };
        }

        if (val.status === 'error') {
          const completedAt = now();
          return {
            ok: false,
            outcome: 'error',
            timedOut: false,
            observedActive: true,
            kv: val,
            lastKv: val,
            enqueueError: null,
            enqueuedAt,
            firstActiveAt,
            completedAt,
            driverElapsedMs: Math.max(0, completedAt - enqueuedAt),
            driverObservedDrainMs: Math.max(0, (firstDrainedAt ?? completedAt) - enqueuedAt),
            polls: pollCount,
          };
        }

        if (val.status === 'started' || val.status === 'running') {
          if (!observedActive) {
            observedActive = true;
            if (firstActiveAt === null) firstActiveAt = now();
            consecutiveDrained = 0;
            firstDrainedAt = null;
          } else if (hadPriorKv && progressed && drainConfirmed) {
            // Worker is still actively heartbeating despite stale queue gauge.
            consecutiveDrained = 0;
            firstDrainedAt = null;
          }
        }
      }
    }

    if (observedActive && consecutiveDrained >= 2) {
      const completedAt = now();
      return {
        ok: false,
        outcome: 'killed',
        timedOut: false,
        observedActive: true,
        kv: null,
        lastKv,
        enqueueError: null,
        enqueuedAt,
        firstActiveAt,
        completedAt,
        driverElapsedMs: Math.max(0, completedAt - enqueuedAt),
        driverObservedDrainMs: Math.max(0, (firstDrainedAt ?? completedAt) - enqueuedAt),
        polls: pollCount,
      };
    }

    if (!observedActive && queueDrained && effectiveElapsedMs >= dispatchGraceMs) {
      const completedAt = now();
      return {
        ok: false,
        outcome: 'killed-before-start',
        timedOut: false,
        observedActive: false,
        graceWindowExpired: true,
        kv: null,
        lastKv,
        enqueueError: null,
        enqueuedAt,
        firstActiveAt: null,
        completedAt,
        driverElapsedMs: Math.max(0, completedAt - enqueuedAt),
        driverObservedDrainMs: Math.max(0, completedAt - enqueuedAt),
        polls: pollCount,
      };
    }

    if (effectiveElapsedMs >= maxWaitMs) {
      const completedAt = now();
      return {
        ok: false,
        outcome: 'timeout',
        timedOut: true,
        observedActive,
        kv: null,
        lastKv,
        enqueueError: null,
        enqueuedAt,
        firstActiveAt,
        completedAt,
        driverElapsedMs: Math.max(0, completedAt - enqueuedAt),
        driverObservedDrainMs: Math.max(0, (firstDrainedAt ?? completedAt) - enqueuedAt),
        polls: pollCount,
      };
    }

    await sleep(pollIntervalMs);
    simulatedMs += pollIntervalMs;
  }
}

async function measureMemoryKind(memKind, shared) {
  const shortTag = memKind === 'heap' ? 'h' : 'ab';
  let seq = 0;

  const testMib = async (mib) => {
    seq++;
    const res = await runQueuedTaskProbe(
      { action: 'memory', memKind, mib },
      {
        ...shared,
        resultKey: `mem_${shortTag}_${mib}_${seq}`,
        pollIntervalMs: shared.shortPollIntervalMs,
        maxWaitMs: 60_000,
      },
    );
    return {
      ok: res.outcome === 'completed',
      mib,
      outcome: res.outcome,
      verifiedPages: res.kv?.verifiedPages ?? null,
      elapsedMs: res.kv?.elapsedMs ?? null,
      driverElapsedMs: res.driverElapsedMs,
      lastStatus: res.lastKv?.status ?? null,
    };
  };

  const bracket = await bracketRange({
    brackets: MEMORY_BRACKETS_MIB,
    descentValues: MEMORY_DESCENT_MIB,
    testValue: testMib,
  });

  const refined = await binarySearchMax({
    lowPass: bracket.lowPass,
    highFail: bracket.highFail,
    step: 1,
    testValue: testMib,
    probes: bracket.probes,
  });

  return {
    memKind,
    maxPassedMib: refined.lowPass,
    minFailedMib: refined.highFail,
    lowerBoundOnly: refined.highFail === null && refined.lowPass !== null,
    capMib: MEMORY_BRACKETS_MIB[MEMORY_BRACKETS_MIB.length - 1],
    probes: refined.probes,
  };
}

async function measureCpu(shared, maxCpuSeconds) {
  const sliceIterations = 100_000_000;
  const maxSlices = 600;
  const slicesRes = await runQueuedTaskProbe(
    {
      action: 'cpu-slices',
      sliceIterations,
      maxSlices,
      maxSeconds: maxCpuSeconds,
    },
    {
      ...shared,
      resultKey: 'cpu_slices',
      pollIntervalMs: shared.longPollIntervalMs,
      maxWaitMs: (maxCpuSeconds + 45) * 1000,
    },
  );

  const kv = slicesRes.kv ?? slicesRes.lastKv;
  const stoppedByCap = slicesRes.outcome === 'completed' && kv?.stoppedByCap === true;
  const killed = slicesRes.outcome === 'killed' || slicesRes.outcome === 'killed-before-start';
  const lastCompletedSlice = kv?.slice ?? 0;
  const lastCompletedIterations = kv?.totalIterations ?? 0;
  const lastCompletedElapsedMs = kv?.elapsedMs ?? null;

  const slicesSummary = {
    outcome: slicesRes.outcome,
    maxCpuSecondsCap: maxCpuSeconds,
    sliceIterations,
    stoppedByCap,
    stopReason: kv?.stopReason ?? null,
    limitConfirmed: killed,
    lowerBoundOnly: stoppedByCap,
    lowerBoundMs: stoppedByCap ? lastCompletedElapsedMs : null,
    lastCompletedSlice,
    lastCompletedIterations,
    lastCompletedElapsedMs,
    driverObservedDrainMs: slicesRes.driverObservedDrainMs,
    windowMs: killed ? [lastCompletedElapsedMs, slicesRes.driverObservedDrainMs] : null,
    timedOut: slicesRes.timedOut,
  };

  let syncConfirmation = {
    skipped: true,
    reason: 'no-reference-iterations',
    referenceIterations: null,
    passProbe: null,
    failProbe: null,
    confirmedContinuousLimit: false,
  };

  const refIterations = lastCompletedIterations > 0
    ? lastCompletedIterations
    : (killed ? sliceIterations : 0);

  if (refIterations > 0 && (killed || stoppedByCap)) {
    const passIterations = Math.max(1_000, Math.min(100_000_000_000, Math.round(refIterations * 0.7)));
    const passRes = await runQueuedTaskProbe(
      { action: 'cpu-sync', iterations: passIterations },
      {
        ...shared,
        resultKey: 'cpu_sync_pass',
        pollIntervalMs: shared.longPollIntervalMs,
        maxWaitMs: (maxCpuSeconds + 45) * 1000,
      },
    );
    const passProbe = {
      factor: 0.7,
      iterations: passIterations,
      ok: passRes.outcome === 'completed',
      outcome: passRes.outcome,
      elapsedMs: passRes.kv?.elapsedMs ?? null,
      driverObservedDrainMs: passRes.driverObservedDrainMs,
    };

    let failProbe = null;
    let skippedFailReason = null;
    if (stoppedByCap) {
      skippedFailReason = 'cpu-slices-hit-cap';
    } else {
      const failIterations = Math.max(1_000, Math.min(100_000_000_000, Math.round(refIterations * 1.4)));
      const failRes = await runQueuedTaskProbe(
        { action: 'cpu-sync', iterations: failIterations },
        {
          ...shared,
          resultKey: 'cpu_sync_fail',
          pollIntervalMs: shared.longPollIntervalMs,
          maxWaitMs: (maxCpuSeconds + 45) * 1000,
        },
      );
      failProbe = {
        factor: 1.4,
        iterations: failIterations,
        ok: failRes.outcome === 'completed',
        outcome: failRes.outcome,
        elapsedMs: failRes.kv?.elapsedMs ?? null,
        driverObservedDrainMs: failRes.driverObservedDrainMs,
      };
    }

    syncConfirmation = {
      skipped: false,
      reason: skippedFailReason,
      referenceIterations: refIterations,
      passProbe,
      failProbe,
      confirmedContinuousLimit: Boolean(passProbe.ok && failProbe && !failProbe.ok),
    };
  }

  return {
    slices: slicesSummary,
    syncConfirmation,
  };
}

async function measureWallClock(shared, maxWallSeconds) {
  const res = await runQueuedTaskProbe(
    { action: 'wall-clock', targetSeconds: maxWallSeconds },
    {
      ...shared,
      resultKey: 'wall_clock',
      pollIntervalMs: shared.longPollIntervalMs,
      maxWaitMs: (maxWallSeconds + 45) * 1000,
    },
  );

  const kv = res.kv ?? res.lastKv;
  const stopReason = kv?.stopReason ?? null;
  const clockFrozenInQueuedTask = stopReason === 'clock-frozen';
  const stoppedByCap =
    !clockFrozenInQueuedTask &&
    res.outcome === 'completed' &&
    (kv?.stoppedByCap === true || stopReason === 'target-seconds');
  const killed = !clockFrozenInQueuedTask && (res.outcome === 'killed' || res.outcome === 'killed-before-start');
  const lastHeartbeatElapsedMs = kv?.elapsedMs ?? null;
  const driverObservedDrainMs = res.driverObservedDrainMs;

  return {
    outcome: res.outcome,
    targetSecondsCap: maxWallSeconds,
    modeUsed: kv?.modeUsed ?? null,
    host: kv?.host ?? null,
    fallbackReason: kv?.fallbackReason ?? null,
    calls: kv?.calls ?? 0,
    heartbeats: kv?.heartbeats ?? 0,
    stopReason,
    clockFrozenInQueuedTask,
    limitConfirmed: killed,
    lowerBoundOnly: stoppedByCap,
    lowerBoundMs: stoppedByCap ? lastHeartbeatElapsedMs : null,
    lastHeartbeatElapsedMs,
    driverObservedDrainMs,
    windowMs: [lastHeartbeatElapsedMs, driverObservedDrainMs],
    timedOut: res.timedOut,
    ...(clockFrozenInQueuedTask
      ? {
          note:
            'Date.now() stayed frozen across async I/O inside queued task; worker exited cleanly with stopReason=clock-frozen rather than hitting a wall-clock ceiling.',
        }
      : {}),
  };
}

async function measureIpc(shared, ipcTimeoutMs) {
  const runIpcOne = async (ipcKind, count, resultKey, extra = {}) => {
    const res = await runQueuedTaskProbe(
      { action: 'ipc', ipcKind, count, cellBytes: IPC_CELL_BYTES, ...extra },
      {
        ...shared,
        resultKey,
        pollIntervalMs: shared.shortPollIntervalMs,
        maxWaitMs: ipcTimeoutMs,
      },
    );
    const kv = res.kv ?? res.lastKv;
    return {
      ipcKind,
      count,
      cellBytes: IPC_CELL_BYTES,
      ok: res.outcome === 'completed' && kv?.ok === true,
      outcome: res.outcome,
      timedOut: res.timedOut,
      returned: kv?.returned ?? null,
      totalBytes: kv?.totalBytes ?? null,
      elapsedMs: kv?.elapsedMs ?? null,
      driverElapsedMs: res.driverElapsedMs,
      error: kv?.error ?? res.enqueueError ?? null,
    };
  };

  const dbAll31 = await runIpcOne('db-all', 31, 'ipc_db_31');
  const dbAll32 = await runIpcOne('db-all', 32, 'ipc_db_32');

  let kvGetMany31 = null;
  let kvGetMany32 = null;
  let kvSeed = null;
  let kvScratchCleanup = null;

  try {
    kvSeed = await kvFillScratch(shared.requestProbe, shared.prefix, {
      keyPrefix: 'p_',
      startIndex: 0,
      count: 32,
      jsonBytes: IPC_CELL_BYTES,
      ttl: 300,
    });
    if (kvSeed.ok) {
      kvGetMany31 = await runIpcOne('kv-get-many', 31, 'ipc_kv_31', { keyPrefix: 'p_' });
      kvGetMany32 = await runIpcOne('kv-get-many', 32, 'ipc_kv_32', { keyPrefix: 'p_' });
    }
  } finally {
    try {
      kvScratchCleanup = await kvDeleteScratchRange(shared.requestProbe, shared.prefix, {
        keyPrefix: 'p_',
        startIndex: 0,
        count: 32,
      });
    } catch (err) {
      kvScratchCleanup = { ok: false, deleted: 0, error: { message: err?.message ?? String(err) } };
    }
  }

  return {
    cellBytes: IPC_CELL_BYTES,
    pollTimeoutMs: ipcTimeoutMs,
    dbAll: {
      at31: dbAll31,
      at32: dbAll32,
      twoMiBBoundaryObserved: dbAll31.ok && !dbAll32.ok,
    },
    kvGetMany: {
      seeded: Boolean(kvSeed?.ok),
      seedWritten: kvSeed?.written ?? 0,
      seedError: kvSeed?.ok ? null : (kvSeed?.error ?? null),
      at31: kvGetMany31,
      at32: kvGetMany32,
      twoMiBBoundaryObserved: Boolean(kvGetMany31?.ok && kvGetMany32 && !kvGetMany32.ok),
      scratchCleanup: kvScratchCleanup
        ? { ok: kvScratchCleanup.ok, deleted: kvScratchCleanup.deleted, error: kvScratchCleanup.error }
        : null,
    },
  };
}

export async function runQueuedTasksGroup({
  prefix,
  requestProbe,
  requestTasksStatus,
  sleep,
  now,
  env = process.env,
  log = () => {},
  shortPollIntervalMs = 500,
  longPollIntervalMs = 1_000,
  dispatchGraceMs = DEFAULT_DISPATCH_GRACE_MS,
  ipcTimeoutMs = DEFAULT_IPC_TIMEOUT_MS,
}) {
  const statusRec = await requestTasksStatus();
  const initialCounters = readQueueCounters(statusRec);

  if (!initialCounters.ok) {
    return {
      skipped: true,
      inSync: null,
      reason: 'manage-tasks-failed',
      note: 'GET /manage/tasks failed; skipping Group A real queued task probes without hanging.',
      baselinePending: 0,
      baselineRunning: 0,
      tasksStatusError: extractRpcError(statusRec),
    };
  }

  if (initialCounters.inSync === false) {
    log('[deployed:A] GET /manage/tasks reported in_sync: false — skipping Group A cleanly.');
    return {
      skipped: true,
      inSync: false,
      reason: 'tasks-not-in-sync',
      note:
        'GET /manage/tasks reported in_sync: false (another environment executes queued tasks for this bot); ' +
        'skipping Group A without hanging. Run `npx tgcloud tasks sync` to hand task execution to this environment.',
      baselinePending: initialCounters.pending,
      baselineRunning: initialCounters.running,
    };
  }

  const maxCpuSeconds = parseEnvInt(env, 'TGCLOUD_DEPLOYED_MAX_CPU_SECONDS', 65, 1, 300);
  const maxWallSeconds = parseEnvInt(env, 'TGCLOUD_DEPLOYED_MAX_WALL_SECONDS', 120, 1, 300);

  const shared = {
    prefix,
    baselinePending: initialCounters.pending,
    requestProbe,
    requestTasksStatus,
    sleep,
    now,
    shortPollIntervalMs,
    longPollIntervalMs,
    dispatchGraceMs,
  };

  log('[deployed:A] Running smoke probe inside deployed tasks/probeWorker...');
  const smokeRes = await runQueuedTaskProbe(
    { action: 'smoke' },
    {
      ...shared,
      resultKey: 'smoke',
      pollIntervalMs: shortPollIntervalMs,
      maxWaitMs: 30_000,
    },
  );

  const smokeKv = smokeRes.kv;
  const ctxEnqueuedAtSec = smokeKv?.ctxTask?.enqueued_at;
  const ctxDispatchLatencyMs =
    smokeKv?.startedAt != null && Number.isFinite(ctxEnqueuedAtSec)
      ? smokeKv.startedAt - ctxEnqueuedAtSec * 1000
      : null;

  const smoke = {
    ok: smokeRes.outcome === 'completed',
    outcome: smokeRes.outcome,
    driverElapsedMs: smokeRes.driverElapsedMs,
    workerElapsedMs: smokeKv?.elapsedMs ?? null,
    ctxDispatchLatencyMs,
    ctxTask: smokeKv?.ctxTask ?? null,
    enqueueError: smokeRes.enqueueError,
  };

  if (smokeRes.outcome === 'enqueue-failed') {
    return {
      skipped: false,
      inSync: initialCounters.inSync,
      baselinePending: initialCounters.pending,
      baselineRunning: initialCounters.running,
      smoke,
      abortedReason: 'smoke-enqueue-failed',
      memory: null,
      cpu: null,
      wallClock: null,
      ipc: null,
    };
  }

  log('[deployed:A] Measuring queued task memory (heap & arrayBuffer)...');
  const heap = await measureMemoryKind('heap', shared);
  const arrayBuffer = await measureMemoryKind('arrayBuffer', shared);

  log(`[deployed:A] Measuring queued task CPU (cap ${maxCpuSeconds}s)...`);
  const cpu = await measureCpu(shared, maxCpuSeconds);

  log(`[deployed:A] Measuring queued task wall-clock (cap ${maxWallSeconds}s)...`);
  const wallClock = await measureWallClock(shared, maxWallSeconds);

  log('[deployed:A] Measuring queued task IPC (db.all & kv.getMany 31 vs 32 x 64 KiB)...');
  const ipc = await measureIpc(shared, ipcTimeoutMs);

  return {
    skipped: false,
    inSync: initialCounters.inSync,
    baselinePending: initialCounters.pending,
    baselineRunning: initialCounters.running,
    smoke,
    memory: { heap, arrayBuffer },
    cpu,
    wallClock,
    ipc,
  };
}
