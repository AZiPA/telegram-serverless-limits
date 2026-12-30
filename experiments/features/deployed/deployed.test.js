import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import os from 'node:os';

import { runDeployedPhase, cleanupDeployedPhase } from './index.mjs';
import { runQueuedTaskProbe, runQueuedTasksGroup } from './queued-tasks.mjs';
import { computeMaxConcurrentOverlap, runEnqueueLimitsGroup } from './enqueue-limits.mjs';
import { runSchedulesGroup } from './schedules.mjs';
import { runBundleStaticGroup } from './bundle-static.mjs';
import { cleanupDeployed } from './cleanup.mjs';
import { deployedStatePath, deployedLimitsPath, snapshotAndInitState } from './state.mjs';

async function withTempDirs(fn) {
  const root = await mkdtemp(join(os.tmpdir(), 'tg-deployed-test-'));
  const reportsDir = join(root, 'reports');
  const tempDir = join(root, 'tmp');
  try {
    return await fn({ root, reportsDir, tempDir });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function createClock(startMs = 1_700_000_000_000) {
  let t = startMs;
  return {
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
    advance: (ms) => {
      t += ms;
    },
  };
}

/**
 * Stateful in-memory mock of Telegram Cloud /manage/* endpoints & KV.
 */
function createMockPlatform({
  initialModules = {},
  initialSchedules = {},
  initialStatic = null,
  inSync = true,
  initialPending = 0,
  limits = {},
  failStaticRestoreHash = null,
  onBatchDeploy = null,
  onPrepareStatic = null,
  onUploadStaticBlob = null,
} = {}) {
  let revision = 10;
  let modules = { ...initialModules };
  let schedules = { ...initialSchedules };
  let staticState = initialStatic ? { ...initialStatic } : null;
  const uploadedBlobs = new Map(); // hash -> sizeBytes
  const preparedBundles = new Map(); // bundleHash -> { manifest, totalBytes, fileCount }
  const kvStore = new Map();
  let bundleSeq = 0;

  const calls = {
    getState: [],
    batchDeploy: [],
    prepareStatic: [],
    uploadStaticBlob: [],
    tasksStatus: [],
    probe: [],
  };

  const requestGetState = async () => {
    calls.getState.push({});
    return {
      ok: true,
      httpStatus: 200,
      value: {
        revision,
        canonical_modules: { ...modules },
        schedules: { ...schedules },
        static: staticState ? { ...staticState } : null,
      },
    };
  };

  const requestBatchDeploy = async (payload = {}) => {
    calls.batchDeploy.push(structuredClone(payload));
    if (onBatchDeploy) {
      const override = await onBatchDeploy(payload, { modules, schedules, staticState });
      if (override !== undefined) return override;
    }

    // Validate schedules
    if (payload.schedules !== undefined) {
      const entries = Object.entries(payload.schedules);
      const maxSchedules = limits.maxSchedules ?? 50;
      if (entries.length > maxSchedules) {
        return {
          ok: false,
          httpStatus: 400,
          error: `Too many schedules (max ${maxSchedules})`,
          errorType: 'LIMIT_EXCEEDED',
        };
      }
      for (const [name, spec] of entries) {
        if (name.length > 64) {
          return {
            ok: false,
            httpStatus: 400,
            error: 'Schedule name exceeds 64 chars',
            errorType: 'INVALID_REQUEST',
          };
        }
        const inputBytes = Buffer.byteLength(JSON.stringify(spec.input ?? {}), 'utf8');
        const maxSchedInput = limits.maxScheduleInputBytes ?? 4096;
        if (inputBytes > maxSchedInput) {
          return {
            ok: false,
            httpStatus: 400,
            error: `Schedule input exceeds ${maxSchedInput} bytes`,
            errorType: 'LIMIT_EXCEEDED',
          };
        }
      }
    }

    // Validate modules
    if (payload.manifest !== undefined) {
      const nextModules = {};
      for (const name of payload.manifest) {
        const src = payload.changed_sources && name in payload.changed_sources
          ? payload.changed_sources[name]
          : modules[name];
        if (typeof src !== 'string') {
          return {
            ok: false,
            httpStatus: 400,
            error: `Missing source for module ${name}`,
            errorType: 'INVALID_REQUEST',
          };
        }
        const modBytes = Buffer.byteLength(src, 'utf8');
        if (modBytes > (limits.maxSingleModuleBytes ?? 1_048_576)) {
          return {
            ok: false,
            httpStatus: 400,
            error: `Module ${name} exceeds 1 MiB`,
            errorType: 'LIMIT_EXCEEDED',
          };
        }
        nextModules[name] = src;
      }
      const maxModules = limits.maxModules ?? 42;
      if (Object.keys(nextModules).length > maxModules) {
        return {
          ok: false,
          httpStatus: 400,
          error: `Too many modules (max ${maxModules})`,
          errorType: 'LIMIT_EXCEEDED',
        };
      }
      const totalBytes = Object.values(nextModules).reduce((s, c) => s + Buffer.byteLength(c, 'utf8'), 0);
      const maxBundleBytes = limits.maxBundleBytes ?? (3 * 1_048_576 + 327_680);
      if (totalBytes > maxBundleBytes) {
        return {
          ok: false,
          httpStatus: 400,
          error: `Bundle exceeds ${maxBundleBytes} bytes`,
          errorType: 'LIMIT_EXCEEDED',
        };
      }
      modules = nextModules;
    }

    // Validate static
    if (payload.static !== undefined) {
      if (payload.static?.hash === false) {
        staticState = null;
      } else if (typeof payload.static?.hash === 'string') {
        if (failStaticRestoreHash && payload.static.hash === failStaticRestoreHash) {
          return {
            ok: false,
            httpStatus: 400,
            error: 'STATIC_NOT_FOUND: previous static bundle expired',
            errorType: 'STATIC_NOT_FOUND',
          };
        }
        const prepared = preparedBundles.get(payload.static.hash);
        if (prepared && limits.deployRejectTotalBytes && prepared.totalBytes > limits.deployRejectTotalBytes) {
          return {
            ok: false,
            httpStatus: 400,
            error: 'Total static site exceeds deploy limit',
            errorType: 'LIMIT_EXCEEDED',
          };
        }
        staticState = { hash: payload.static.hash };
      }
    }

    if (payload.schedules !== undefined) {
      schedules = { ...payload.schedules };
    }

    revision++;
    return {
      ok: true,
      httpStatus: 200,
      value: {
        revision,
        canonical_modules: { ...modules },
        schedules: { ...schedules },
        static: staticState ? { ...staticState } : null,
      },
    };
  };

  const requestPrepareStatic = async (manifest, config = {}) => {
    calls.prepareStatic.push({ manifest: structuredClone(manifest), config });
    if (onPrepareStatic) {
      const override = await onPrepareStatic(manifest, config);
      if (override !== undefined) return override;
    }

    const entries = Object.values(manifest);
    const fileCount = entries.length;
    const totalBytes = entries.reduce((sum, e) => sum + (e?.size ?? 0), 0);
    const maxFileBytes = entries.reduce((m, e) => Math.max(m, e?.size ?? 0), 0);

    if (limits.prepareMaxFileBytes !== undefined && maxFileBytes > limits.prepareMaxFileBytes) {
      return {
        ok: false,
        httpStatus: 400,
        error: `Single static file exceeds ${limits.prepareMaxFileBytes} bytes`,
        errorType: 'LIMIT_EXCEEDED',
      };
    }
    if (limits.prepareMaxFiles !== undefined && fileCount > limits.prepareMaxFiles) {
      return {
        ok: false,
        httpStatus: 400,
        error: `Static file count exceeds ${limits.prepareMaxFiles}`,
        errorType: 'LIMIT_EXCEEDED',
      };
    }
    if (limits.prepareMaxTotalBytes !== undefined && totalBytes > limits.prepareMaxTotalBytes) {
      return {
        ok: false,
        httpStatus: 400,
        error: `Static total size exceeds ${limits.prepareMaxTotalBytes}`,
        errorType: 'LIMIT_EXCEEDED',
      };
    }

    const uniqueHashes = Array.from(new Set(entries.map((e) => e.hash)));
    const missing = uniqueHashes.filter((h) => !uploadedBlobs.has(h));
    const bundleHash = `bundle_${++bundleSeq}_${uniqueHashes.length}`;
    preparedBundles.set(bundleHash, { manifest, totalBytes, fileCount });

    return {
      ok: true,
      httpStatus: 200,
      value: {
        hash: bundleHash,
        missing,
        expires_at: 1_900_000_000,
      },
    };
  };

  const requestUploadStaticBlob = async (hash, bundle, bytes, opts = {}) => {
    const sizeBytes = bytes?.byteLength ?? 0;
    calls.uploadStaticBlob.push({ hash, bundle, sizeBytes, opts });
    if (onUploadStaticBlob) {
      const override = await onUploadStaticBlob(hash, bundle, bytes, opts);
      if (override !== undefined) return override;
    }
    if (limits.uploadMaxFileBytes !== undefined && sizeBytes > limits.uploadMaxFileBytes) {
      return {
        ok: false,
        httpStatus: 413,
        error: 'Payload Too Large',
        errorType: null,
      };
    }
    uploadedBlobs.set(hash, sizeBytes);
    return {
      ok: true,
      httpStatus: 200,
      value: { stored: true },
    };
  };

  const requestTasksStatus = async () => {
    calls.tasksStatus.push({});
    return {
      ok: true,
      httpStatus: 200,
      value: {
        in_sync: inSync,
        queue: { pending: initialPending, running: 0 },
        schedules: {},
      },
    };
  };

  const requestProbe = async (input, opts = {}) => {
    calls.probe.push({ input: structuredClone(input), opts });
    if (input.kind === 'kv') {
      if (input.action === 'fill') {
        for (let i = 0; i < input.count; i++) {
          kvStore.set(`${input.prefix}${input.keyPrefix}${input.startIndex + i}`, 'x'.repeat(32));
        }
        return { ok: true, httpStatus: 200, value: { ok: true, written: input.count } };
      }
      if (input.action === 'delete-range') {
        let deleted = 0;
        for (let i = 0; i < input.count; i++) {
          if (kvStore.delete(`${input.prefix}${input.keyPrefix}${input.startIndex + i}`)) deleted++;
        }
        return { ok: true, httpStatus: 200, value: { ok: true, deleted } };
      }
      if (input.action === 'cleanup-prefix') {
        const matching = Array.from(kvStore.keys()).filter((k) => k.startsWith(input.prefix)).slice(0, input.limit ?? 100);
        for (const k of matching) kvStore.delete(k);
        return { ok: true, httpStatus: 200, value: { ok: true, found: matching.length, deleted: matching.length } };
      }
      if (input.action === 'verify-empty') {
        const rem = Array.from(kvStore.keys()).filter((k) => k.startsWith(input.prefix));
        return { ok: true, httpStatus: 200, value: { ok: true, empty: rem.length === 0, remaining: rem.length } };
      }
    }
    if (input.kind === 'tasks-deployed') {
      if (input.action === 'kv-get') {
        const values = input.keys.map((k) => kvStore.get(`${input.prefix}${k}`) ?? null);
        return { ok: true, httpStatus: 200, value: { ok: true, values } };
      }
      if (input.action === 'enqueue-one') {
        if (input.delay !== undefined && input.delay > 86_400) {
          return {
            ok: true,
            httpStatus: 200,
            value: { ok: false, error: { name: 'TaskError', type: 'DELAY_TOO_LARGE', message: 'Max 24h' } },
          };
        }
        if (input.at !== undefined && input.at > Math.floor(1_700_000_000_000 / 1000) + 86_400) {
          return {
            ok: true,
            httpStatus: 200,
            value: { ok: false, error: { name: 'TaskError', type: 'AT_TOO_FAR', message: 'Max 24h' } },
          };
        }
        return { ok: true, httpStatus: 200, value: { ok: true, error: null } };
      }
      if (input.action === 'enqueue-payload-size') {
        const maxPayload = limits.maxTaskPayloadBytes ?? 65_536;
        if (input.jsonBytes > maxPayload) {
          return {
            ok: true,
            httpStatus: 200,
            value: {
              ok: false,
              jsonBytes: input.jsonBytes,
              actualJsonBytes: input.jsonBytes,
              error: { name: 'TaskError', type: 'INPUT_TOO_LARGE', message: 'Too large' },
            },
          };
        }
        return {
          ok: true,
          httpStatus: 200,
          value: { ok: true, jsonBytes: input.jsonBytes, actualJsonBytes: input.jsonBytes, error: null },
        };
      }
      if (input.action === 'enqueue-burst') {
        if (input.mode === 'sequential' && input.count > 10) {
          return {
            ok: true,
            httpStatus: 200,
            value: {
              ok: false,
              mode: 'sequential',
              requested: input.count,
              succeeded: 10,
              firstFailedAt: 11,
              error: { name: 'TaskError', type: 'ENQUEUE_LIMIT', message: 'Max 10 per run' },
            },
          };
        }
        if (input.mode === 'parallel' && input.count > 10) {
          return {
            ok: true,
            httpStatus: 200,
            value: {
              ok: false,
              mode: 'parallel',
              requested: input.count,
              succeeded: 10,
              failed: input.count - 10,
              error: { name: 'TaskError', type: 'ENQUEUE_LIMIT', message: 'Max 10 per run' },
            },
          };
        }
        return {
          ok: true,
          httpStatus: 200,
          value: { ok: true, mode: input.mode, requested: input.count, succeeded: input.count, failed: 0, firstFailedAt: null, error: null },
        };
      }
    }
    throw new Error(`Unhandled mock probe input: ${JSON.stringify(input)}`);
  };

  return {
    calls,
    kvStore,
    uploadedBlobs,
    getLiveState: () => ({ modules: { ...modules }, schedules: { ...schedules }, staticState }),
    deps: {
      probeAppId: async () => '123456',
      printProbe: () => {},
      log: () => {},
      requestGetState,
      requestBatchDeploy,
      requestPrepareStatic,
      requestUploadStaticBlob,
      requestTasksStatus,
      requestProbe,
    },
  };
}

test('1. TGCLOUD_ALLOW_DEPLOY=1 safety gate rejects immediately before any I/O or RPC', async () => {
  await withTempDirs(async ({ reportsDir, tempDir }) => {
    let called = false;
    const guard = async () => {
      called = true;
      return { ok: true };
    };

    await assert.rejects(
      () =>
        runDeployedPhase({
          reportsDir,
          tempDir,
          env: {},
          probeAppId: guard,
          requestGetState: guard,
          requestBatchDeploy: guard,
          requestTasksStatus: guard,
          requestProbe: guard,
          log: () => {},
        }),
      /TGCLOUD_ALLOW_DEPLOY=1/,
    );

    assert.equal(called, false, 'no RPC call should occur when gate rejects');
    await assert.rejects(() => stat(deployedStatePath(reportsDir)), /ENOENT/);
  });
});

test('2. in_sync: false cleanly skips Group A while Groups B(sync), C, and D still run and cleanup succeeds', async () => {
  await withTempDirs(async ({ reportsDir, tempDir }) => {
    const clock = createClock();
    const mock = createMockPlatform({
      inSync: false,
      initialPending: 3,
      limits: {
        maxSchedules: 12,
        maxScheduleInputBytes: 2048,
        maxModules: 20,
        maxBundleBytes: 1_048_576 + 131_072,
        prepareMaxFileBytes: 1_048_576,
        prepareMaxFiles: 60,
        prepareMaxTotalBytes: 4 * 1_048_576,
        maxTaskPayloadBytes: 32_768,
      },
    });

    const report = await runDeployedPhase({
      reportsDir,
      tempDir,
      env: {
        TGCLOUD_ALLOW_DEPLOY: '1',
        TGCLOUD_DEPLOYED_MAX_QUEUE_DEPTH: '20',
        TGCLOUD_DEPLOYED_MAX_SCHEDULES: '20',
        TGCLOUD_DEPLOYED_MAX_MODULES: '32',
        TGCLOUD_DEPLOYED_MAX_BUNDLE_MIB: '4',
        TGCLOUD_DEPLOYED_MAX_STATIC_FILE_MIB: '4',
        TGCLOUD_DEPLOYED_MAX_STATIC_FILES: '100',
        TGCLOUD_DEPLOYED_MAX_STATIC_TOTAL_MIB: '8',
      },
      ...mock.deps,
      sleep: clock.sleep,
      now: clock.now,
    });

    assert.equal(report.groups.queuedTasks.skipped, true);
    assert.equal(report.groups.queuedTasks.inSync, false);
    assert.equal(report.groups.queuedTasks.reason, 'tasks-not-in-sync');
    assert.match(report.groups.queuedTasks.note, /in_sync: false/);

    // Group B skipped concurrency cleanly without hanging, while enqueue probes ran.
    assert.equal(report.groups.enqueueLimits.concurrency.skipped, true);
    assert.equal(report.groups.enqueueLimits.perRunCap.confirmedCapAt10, true);
    assert.equal(report.groups.enqueueLimits.payloadBytes.maxPassedBytes, 32_768);
    assert.equal(report.groups.enqueueLimits.delayBoundary.maxDelaySecondsConfirmed, true);

    // Groups C and D still ran completely.
    assert.equal(report.groups.schedules.maxCount.maxPassedCount, 12);
    assert.equal(report.groups.schedules.maxInputBytes.maxPassedBytes, 2048);
    assert.equal(report.groups.schedules.nameLengthBoundary.confirmedBoundary64, true);
    assert.equal(report.groups.schedules.reset.ok, true);

    assert.equal(report.groups.bundleStatic.singleModuleCap.confirmed1MiBCap, true);
    assert.equal(report.groups.bundleStatic.maxModuleCount.maxPassedTotalModules, 20);
    assert.equal(report.groups.bundleStatic.staticFileCount.maxPassedFiles, 60);

    // Report written and state cleaned.
    assert.equal(report.cleanup.cleaned, true);
    const writtenLimits = JSON.parse(await readFile(deployedLimitsPath(reportsDir), 'utf8'));
    assert.equal(writtenLimits.appId, '123456');
    assert.equal(writtenLimits.groups.queuedTasks.skipped, true);

    const writtenState = JSON.parse(await readFile(deployedStatePath(reportsDir), 'utf8'));
    assert.equal(writtenState.cleaned, true);
  });
});

test('3. Race-free Group A poller does not falsely kill on poll-1 empty queue, handles clock-frozen, CPU cap/kill, memory descent, and IPC cleanup', async () => {
  // 3a: Direct race-free poller verification (poll 1 sees running=0, pending=0, KV=null)
  {
    const clock = createClock();
    const taskResponses = [
      { ok: true, value: { in_sync: true, queue: { pending: 0, running: 0 } } }, // poll 1: dispatch lag!
      { ok: true, value: { in_sync: true, queue: { pending: 0, running: 1 } } }, // poll 2: active
      { ok: true, value: { in_sync: true, queue: { pending: 0, running: 0 } } }, // poll 3: drain #1
      { ok: true, value: { in_sync: true, queue: { pending: 0, running: 0 } } }, // poll 4: drain #2 -> final KV read
    ];
    let statusIdx = 0;
    let kvReads = 0;

    const res = await runQueuedTaskProbe(
      { action: 'smoke' },
      {
        prefix: '__tg_probe_0123456789ab:',
        resultKey: 'smoke',
        baselinePending: 0,
        requestTasksStatus: async () => taskResponses[Math.min(statusIdx++, taskResponses.length - 1)],
        requestProbe: async (input) => {
          if (input.action === 'enqueue-one') return { ok: true, value: { ok: true } };
          if (input.action === 'kv-get') {
            assert.equal(input.consistent, true);
            kvReads++;
            // Poll 1 KV read sees null (still dispatching); drain #2 KV read sees completed.
            return {
              ok: true,
              value: {
                ok: true,
                values: [kvReads === 1 ? null : { status: 'completed', action: 'smoke', startedAt: clock.now() - 100, endedAt: clock.now(), elapsedMs: 100 }],
              },
            };
          }
          throw new Error('Unexpected action');
        },
        sleep: clock.sleep,
        now: clock.now,
        pollIntervalMs: 500,
        dispatchGraceMs: 9_000,
      },
    );

    assert.equal(res.ok, true);
    assert.equal(res.outcome, 'completed');
    assert.equal(res.polls, 4, 'must wait past poll 1 dispatch lag through active + 2 drained polls');
    assert.equal(kvReads, 2, 'should only read KV on poll 1 and on confirmed drain');
  }

  // 3b: Full Group A test: memory descent+binary search, CPU kill+sync confirm, wall clock-frozen, IPC 31 vs 32 + scratch cleanup
  {
    const clock = createClock();
    const prefix = '__tg_probe_abcdef012345:';
    const kv = new Map();
    const scratchOps = [];
    let currentTask = null;
    let pollStepForTask = 0;

    const requestTasksStatus = async () => {
      if (!currentTask) {
        return { ok: true, value: { in_sync: true, queue: { pending: 0, running: 0 } } };
      }
      pollStepForTask++;
      // IPC 32 hangs forever to verify bounded poll timeout
      if (currentTask.action === 'ipc' && currentTask.count === 32) {
        return { ok: true, value: { in_sync: true, queue: { pending: 0, running: 1 } } };
      }
      // Poll 1: dispatch lag (0, 0), Poll 2: active (running: 1), Poll 3+: drained (0, 0)
      if (pollStepForTask === 1) {
        return { ok: true, value: { in_sync: true, queue: { pending: 0, running: 0 } } };
      }
      if (pollStepForTask === 2) {
        return { ok: true, value: { in_sync: true, queue: { pending: 0, running: 1 } } };
      }
      return { ok: true, value: { in_sync: true, queue: { pending: 0, running: 0 } } };
    };

    const requestProbe = async (input) => {
      if (input.kind === 'kv') {
        scratchOps.push({ action: input.action, keyPrefix: input.keyPrefix, count: input.count });
        if (input.action === 'fill') {
          return { ok: true, value: { ok: true, written: input.count } };
        }
        if (input.action === 'delete-range') {
          return { ok: true, value: { ok: true, deleted: input.count } };
        }
      }

      if (input.kind === 'tasks-deployed' && input.action === 'enqueue-one') {
        currentTask = input.payload;
        pollStepForTask = 0;
        const fullKey = `${currentTask.prefix}${currentTask.resultKey}`;

        if (currentTask.action === 'smoke') {
          const enqSec = Math.floor(clock.now() / 1000);
          kv.set(fullKey, {
            status: 'completed',
            action: 'smoke',
            startedAt: enqSec * 1000 + 250,
            endedAt: enqSec * 1000 + 270,
            elapsedMs: 20,
            ctxTask: { name: 'probeWorker', enqueued_at: enqSec, run_at: enqSec },
          });
        } else if (currentTask.action === 'memory') {
          const limit = currentTask.memKind === 'heap' ? 127 : 50; // arrayBuffer forces descent below 126!
          if (currentTask.mib <= limit) {
            kv.set(fullKey, { status: 'completed', action: 'memory', memKind: currentTask.memKind, mib: currentTask.mib, verifiedPages: 100, elapsedMs: 50 });
          } else {
            kv.set(fullKey, { status: 'started', action: 'memory', memKind: currentTask.memKind, mib: currentTask.mib });
          }
        } else if (currentTask.action === 'cpu-slices') {
          // Killed after slice 10 (1B iterations, 10_000 ms)
          kv.set(fullKey, {
            status: 'running',
            action: 'cpu-slices',
            slice: 10,
            totalIterations: 1_000_000_000,
            elapsedMs: 10_000,
            stoppedByCap: false,
          });
        } else if (currentTask.action === 'cpu-sync') {
          if (currentTask.iterations <= 1_000_000_000) {
            kv.set(fullKey, { status: 'completed', action: 'cpu-sync', iterations: currentTask.iterations, elapsedMs: 7_000 });
          } else {
            kv.set(fullKey, { status: 'started', action: 'cpu-sync', iterations: currentTask.iterations });
          }
        } else if (currentTask.action === 'wall-clock') {
          // Frozen clock in queued task!
          kv.set(fullKey, {
            status: 'completed',
            action: 'wall-clock',
            modeUsed: 'sdk-io',
            calls: 15_000,
            heartbeats: 3,
            elapsedMs: 0,
            stopReason: 'clock-frozen',
            stoppedByCap: true,
          });
        } else if (currentTask.action === 'ipc') {
          if (currentTask.count === 31) {
            kv.set(fullKey, { status: 'completed', action: 'ipc', ipcKind: currentTask.ipcKind, count: 31, returned: 31, totalBytes: 31 * 65_536, ok: true, elapsedMs: 40 });
          } else {
            kv.set(fullKey, { status: 'started', action: 'ipc', ipcKind: currentTask.ipcKind, count: 32 });
          }
        }

        return { ok: true, value: { ok: true } };
      }

      if (input.kind === 'tasks-deployed' && input.action === 'kv-get') {
        assert.equal(input.consistent, true);
        // Simulate KV not visible yet on poll 1 (dispatch lag), visible after active.
        const values = input.keys.map((k) => (pollStepForTask <= 1 ? null : (kv.get(`${input.prefix}${k}`) ?? null)));
        return { ok: true, value: { ok: true, values } };
      }

      throw new Error(`Unexpected probe: ${JSON.stringify(input)}`);
    };

    const groupA = await runQueuedTasksGroup({
      prefix,
      requestProbe,
      requestTasksStatus,
      sleep: clock.sleep,
      now: clock.now,
      env: { TGCLOUD_DEPLOYED_MAX_CPU_SECONDS: '30', TGCLOUD_DEPLOYED_MAX_WALL_SECONDS: '60' },
      ipcTimeoutMs: 2_000,
    });

    assert.equal(groupA.skipped, false);
    assert.equal(groupA.smoke.ok, true);
    assert.equal(groupA.smoke.ctxDispatchLatencyMs, 250);

    // Memory heap (127 passed, 128 failed) & arrayBuffer (descent below 126 -> binary search -> 50 passed, 51 failed)
    assert.equal(groupA.memory.heap.maxPassedMib, 127);
    assert.equal(groupA.memory.heap.minFailedMib, 128);
    assert.equal(groupA.memory.arrayBuffer.maxPassedMib, 50);
    assert.equal(groupA.memory.arrayBuffer.minFailedMib, 51);
    assert.ok(groupA.memory.arrayBuffer.probes.some((p) => p.phase === 'descent'));

    // CPU slices killed + cpu-sync 0.7x pass / 1.4x fail confirmation
    assert.equal(groupA.cpu.slices.limitConfirmed, true);
    assert.equal(groupA.cpu.slices.lastCompletedSlice, 10);
    assert.equal(groupA.cpu.syncConfirmation.passProbe.iterations, 700_000_000);
    assert.equal(groupA.cpu.syncConfirmation.passProbe.ok, true);
    assert.equal(groupA.cpu.syncConfirmation.failProbe.iterations, 1_400_000_000);
    assert.equal(groupA.cpu.syncConfirmation.failProbe.ok, false);
    assert.equal(groupA.cpu.syncConfirmation.confirmedContinuousLimit, true);

    // Wall-clock frozen clock MUST set clockFrozenInQueuedTask: true & limitConfirmed: false
    assert.equal(groupA.wallClock.clockFrozenInQueuedTask, true);
    assert.equal(groupA.wallClock.limitConfirmed, false);
    assert.equal(groupA.wallClock.lowerBoundOnly, false);
    assert.equal(groupA.wallClock.modeUsed, 'sdk-io');
    assert.equal(groupA.wallClock.calls, 15_000);
    assert.equal(groupA.wallClock.windowMs.length, 2);

    // IPC 31 pass vs 32 bounded timeout + scratch KV cleanup in finally
    assert.equal(groupA.ipc.dbAll.at31.ok, true);
    assert.equal(groupA.ipc.dbAll.at32.ok, false);
    assert.equal(groupA.ipc.dbAll.at32.timedOut, true);
    assert.equal(groupA.ipc.kvGetMany.at31.ok, true);
    assert.equal(groupA.ipc.kvGetMany.at32.ok, false);
    assert.equal(groupA.ipc.kvGetMany.at32.timedOut, true);
    assert.equal(groupA.ipc.kvGetMany.scratchCleanup.ok, true);
    assert.deepEqual(scratchOps, [
      { action: 'fill', keyPrefix: 'p_', count: 32 },
      { action: 'delete-range', keyPrefix: 'p_', count: 32 },
    ]);
  }

  // 3c: cpu-slices hitting cap (stoppedByCap: true) reported as lower bound
  {
    const clock = createClock();
    const prefix = '__tg_probe_111122223333:';
    let lastPayload = null;
    const groupA = await runQueuedTasksGroup({
      prefix,
      sleep: clock.sleep,
      now: clock.now,
      env: { TGCLOUD_DEPLOYED_MAX_CPU_SECONDS: '65', TGCLOUD_DEPLOYED_MAX_WALL_SECONDS: '10' },
      ipcTimeoutMs: 1_000,
      requestTasksStatus: async () => ({ ok: true, value: { in_sync: true, queue: { pending: 0, running: 0 } } }),
      requestProbe: async (input) => {
        if (input.kind === 'kv') return { ok: true, value: { ok: true, written: input.count ?? 0, deleted: input.count ?? 0 } };
        if (input.action === 'enqueue-one') {
          lastPayload = input.payload;
          return { ok: true, value: { ok: true } };
        }
        if (input.action === 'kv-get') {
          if (lastPayload.action === 'cpu-slices') {
            return {
              ok: true,
              value: {
                ok: true,
                values: [{ status: 'completed', action: 'cpu-slices', slice: 200, totalIterations: 20_000_000_000, elapsedMs: 65_200, stoppedByCap: true, stopReason: 'max-seconds' }],
              },
            };
          }
          if (lastPayload.action === 'wall-clock') {
            return {
              ok: true,
              value: {
                ok: true,
                values: [{ status: 'completed', action: 'wall-clock', modeUsed: 'fetch-delay', calls: 10, heartbeats: 10, elapsedMs: 10_100, stoppedByCap: true, stopReason: 'target-seconds' }],
              },
            };
          }
          return {
            ok: true,
            value: { ok: true, values: [{ status: 'completed', ok: true, returned: lastPayload.count ?? 1, elapsedMs: 10 }] },
          };
        }
        throw new Error('unexpected');
      },
    });

    assert.equal(groupA.cpu.slices.stoppedByCap, true);
    assert.equal(groupA.cpu.slices.lowerBoundOnly, true);
    assert.equal(groupA.cpu.slices.limitConfirmed, false);
    assert.equal(groupA.cpu.slices.lowerBoundMs, 65_200);
    assert.equal(groupA.cpu.syncConfirmation.passProbe.ok, true);
    assert.equal(groupA.cpu.syncConfirmation.failProbe, null);
    assert.equal(groupA.cpu.syncConfirmation.reason, 'cpu-slices-hit-cap');
    assert.equal(groupA.wallClock.modeUsed, 'fetch-delay');
    assert.equal(groupA.wallClock.lowerBoundOnly, true);
    assert.equal(groupA.wallClock.clockFrozenInQueuedTask, false);
  }
});

test('4. Group B enforces delay-before-queue-depth ordering, sweep-line concurrency, delay:300, and 429 throttling flag', async () => {
  // 4a: Sweep-line concurrency unit checks
  assert.equal(computeMaxConcurrentOverlap([]), 0);
  assert.equal(
    computeMaxConcurrentOverlap([
      { startedAt: 100, endedAt: 200 },
      { startedAt: 200, endedAt: 300 },
    ]),
    1,
    'touching intervals [100,200) and [200,300) must not count as overlapping',
  );
  assert.equal(
    computeMaxConcurrentOverlap([
      { startedAt: 100, endedAt: 400 },
      { startedAt: 150, endedAt: 350 },
      { startedAt: 200, endedAt: 500 },
      { startedAt: 350, endedAt: 450 },
      { startedAt: 400, endedAt: 600 },
    ]),
    3,
  );
  assert.equal(
    computeMaxConcurrentOverlap([
      { startedAt: 500, endedAt: 500 },
    ]),
    1,
    'zero-duration interval must return 1 without negative dip',
  );

  // 4b: Full Group B ordering + sweep-line + TaskError queue-depth stop
  {
    const clock = createClock();
    const callOrder = [];
    let concPoll = 0;
    let pendingDepth = 2; // initial baselinePending

    // Build 20 intervals with exact peak overlap of 6
    const concSlotValues = Array.from({ length: 20 }, (_, i) => {
      const wave = Math.floor(i / 6);
      const start = 1_700_000_000_000 + wave * 2_000 + (i % 6) * 50;
      const end = start + 1_500;
      return { status: 'completed', action: 'concurrency-slot', slot: i, startedAt: start, endedAt: end, elapsedMs: 1_500, calls: 25 };
    });

    const requestTasksStatus = async () => {
      concPoll++;
      if (concPoll === 1) return { ok: true, value: { in_sync: true, queue: { pending: 14, running: 6 } } };
      if (concPoll === 2) return { ok: true, value: { in_sync: true, queue: { pending: 8, running: 5 } } };
      return { ok: true, value: { in_sync: true, queue: { pending: pendingDepth, running: 0 } } };
    };

    const requestProbe = async (input) => {
      if (input.action === 'enqueue-burst' && input.concurrencyBatch) {
        callOrder.push(`concurrency:${input.concurrencyBatch.slotStart}`);
        return { ok: true, value: { ok: true, mode: 'parallel', requested: 10, succeeded: 10, failed: 0, error: null } };
      }
      if (input.action === 'kv-get') {
        return { ok: true, value: { ok: true, values: concSlotValues } };
      }
      if (input.action === 'enqueue-burst' && input.delay === undefined) {
        callOrder.push(`per-run:${input.mode}`);
        if (input.mode === 'sequential') {
          return { ok: true, value: { ok: false, requested: 15, succeeded: 10, firstFailedAt: 11, error: { name: 'TaskError', type: 'TOO_MANY_ENQUEUES', message: 'Max 10' } } };
        }
        return { ok: true, value: { ok: false, requested: 12, succeeded: 10, failed: 2, error: { name: 'TaskError', type: 'TOO_MANY_ENQUEUES', message: 'Max 10' } } };
      }
      if (input.action === 'enqueue-payload-size') {
        callOrder.push('payload-size');
        const pass = input.jsonBytes <= 65_536;
        return {
          ok: true,
          value: { ok: pass, jsonBytes: input.jsonBytes, actualJsonBytes: input.jsonBytes, error: pass ? null : { name: 'TaskError', type: 'INPUT_TOO_LARGE' } },
        };
      }
      if (input.action === 'enqueue-one') {
        const tag = input.payload?.tag;
        callOrder.push(`delay-boundary:${tag}`);
        if (input.delay === 86_400) {
          pendingDepth += 1;
          return { ok: true, value: { ok: true, error: null } };
        }
        return { ok: true, value: { ok: false, error: { name: 'TaskError', type: 'DELAY_EXCEEDED' } } };
      }
      if (input.action === 'enqueue-burst' && input.delay !== undefined) {
        assert.equal(input.delay, 300, 'queue-depth must use delay: 300');
        callOrder.push(`queue-depth:${input.seqStart}`);
        if (input.seqStart >= 20) {
          pendingDepth += 4;
          return {
            ok: true,
            value: { ok: false, succeeded: 4, firstFailedAt: 5, error: { name: 'TaskError', type: 'QUEUE_FULL', message: 'Queue limit reached' } },
          };
        }
        pendingDepth += input.count;
        return { ok: true, value: { ok: true, succeeded: input.count, firstFailedAt: null, error: null } };
      }
      throw new Error(`Unexpected input: ${JSON.stringify(input)}`);
    };

    const groupB = await runEnqueueLimitsGroup({
      prefix: '__tg_probe_aaaabbbbcccc:',
      inSync: true,
      baselinePending: 2,
      requestProbe,
      requestTasksStatus,
      sleep: clock.sleep,
      now: clock.now,
      env: { TGCLOUD_DEPLOYED_MAX_QUEUE_DEPTH: '100' },
    });

    assert.equal(groupB.concurrency.enqueued, 20);
    assert.equal(groupB.concurrency.completed, 20);
    assert.equal(groupB.concurrency.maxObservedRunning, 6);
    assert.equal(groupB.concurrency.maxConcurrentOverlap, 6);
    assert.equal(groupB.concurrency.pollIntervalMs, 250);

    assert.equal(groupB.perRunCap.confirmedCapAt10, true);
    assert.equal(groupB.perRunCap.sequential.firstFailedAt, 11);
    assert.equal(groupB.perRunCap.sequential.error.type, 'TOO_MANY_ENQUEUES');
    assert.equal(groupB.perRunCap.parallel.succeeded, 10);

    assert.equal(groupB.payloadBytes.maxPassedBytes, 65_536);
    assert.equal(groupB.payloadBytes.minFailedBytes, 65_537);

    // Ordering assertion: delay: 86_400 MUST happen BEFORE first queue-depth call!
    const delay86400Idx = callOrder.indexOf('delay-boundary:delay-86400');
    const firstQueueDepthIdx = callOrder.findIndex((c) => c.startsWith('queue-depth:'));
    assert.ok(delay86400Idx >= 0 && firstQueueDepthIdx > delay86400Idx, `expected delay-86400 (${delay86400Idx}) before queue-depth (${firstQueueDepthIdx})`);

    assert.equal(groupB.delayBoundary.maxDelaySecondsConfirmed, true);
    assert.equal(groupB.delayBoundary.baselinePendingBefore, 2);
    assert.equal(groupB.delayBoundary.baselinePendingAfter, 3);

    assert.equal(groupB.queueDepth.delaySeconds, 300);
    assert.equal(groupB.queueDepth.baselinePendingBefore, 3);
    assert.equal(groupB.queueDepth.enqueuedInTest, 24);
    assert.equal(groupB.queueDepth.limitConfirmed, true);
    assert.equal(groupB.queueDepth.throttledByManageRun, false);
    assert.equal(groupB.queueDepth.firstTaskError.type, 'QUEUE_FULL');
    assert.equal(groupB.queueDepth.maxObservedPending, 27);
  }

  // 4c: queue-depth hitting HTTP 429 sets throttledByManageRun: true without misreporting queue limit
  {
    const clock = createClock();
    let depthBatches = 0;
    const groupB = await runEnqueueLimitsGroup({
      prefix: '__tg_probe_dddd11112222:',
      inSync: false, // skips concurrency quickly
      baselinePending: 0,
      sleep: clock.sleep,
      now: clock.now,
      env: { TGCLOUD_DEPLOYED_MAX_QUEUE_DEPTH: '100' },
      requestTasksStatus: async () => ({ ok: true, value: { in_sync: false, queue: { pending: depthBatches * 10, running: 0 } } }),
      requestProbe: async (input) => {
        if (input.action === 'enqueue-burst' && input.delay === 300) {
          depthBatches++;
          if (depthBatches === 3) {
            return { ok: false, httpStatus: 429, errorType: 'RATE_LIMITED', error: 'Too Many Requests', parameters: { retry_after: 30 } };
          }
          return { ok: true, value: { ok: true, succeeded: input.count, firstFailedAt: null, error: null } };
        }
        if (input.action === 'enqueue-burst') {
          return { ok: true, value: { ok: false, succeeded: 10, firstFailedAt: 11, failed: 2, error: { name: 'TaskError', type: 'ENQUEUE_LIMIT' } } };
        }
        if (input.action === 'enqueue-payload-size') {
          return { ok: true, value: { ok: input.jsonBytes <= 1024, jsonBytes: input.jsonBytes, actualJsonBytes: input.jsonBytes } };
        }
        if (input.action === 'enqueue-one') {
          return { ok: true, value: { ok: input.delay === 86_400, error: input.delay === 86_400 ? null : { name: 'TaskError', type: 'BAD_DELAY' } } };
        }
        throw new Error('unexpected');
      },
    });

    assert.equal(groupB.queueDepth.throttledByManageRun, true);
    assert.equal(groupB.queueDepth.stopReason, 'manage-run-429');
    assert.equal(groupB.queueDepth.limitConfirmed, false);
    assert.equal(groupB.queueDepth.lowerBoundOnly, true);
    assert.equal(groupB.queueDepth.enqueuedInTest, 20);
  }
});

test('5. Group C measures schedules count, input bytes, name length 64 vs 65, and resets {} in finally even on throw', async () => {
  // Normal run
  {
    const mock = createMockPlatform({
      limits: { maxSchedules: 23, maxScheduleInputBytes: 5_000 },
    });

    const groupC = await runSchedulesGroup({
      requestBatchDeploy: mock.deps.requestBatchDeploy,
      env: { TGCLOUD_DEPLOYED_MAX_SCHEDULES: '50' },
    });

    assert.equal(groupC.maxCount.maxPassedCount, 23);
    assert.equal(groupC.maxCount.minFailedCount, 24);
    assert.equal(groupC.maxInputBytes.maxPassedBytes, 5_000);
    assert.equal(groupC.maxInputBytes.minFailedBytes, 5_001);
    assert.equal(groupC.nameLengthBoundary.confirmedBoundary64, true);
    assert.equal(groupC.nameLengthBoundary.at64.ok, true);
    assert.equal(groupC.nameLengthBoundary.at65.ok, false);
    assert.equal(groupC.reset.ok, true);

    // Verify all schedules were created with enabled: false and last call reset to {}
    for (const call of mock.calls.batchDeploy.slice(0, -1)) {
      for (const spec of Object.values(call.schedules || {})) {
        assert.equal(spec.enabled, false);
      }
    }
    const lastCall = mock.calls.batchDeploy[mock.calls.batchDeploy.length - 1];
    assert.deepEqual(lastCall.schedules, {});
    assert.deepEqual(mock.getLiveState().schedules, {});
  }

  // Mid-group exception still triggers schedules: {} reset in finally
  {
    const seen = [];
    let count = 0;
    await assert.rejects(
      () =>
        runSchedulesGroup({
          env: { TGCLOUD_DEPLOYED_MAX_SCHEDULES: '10' },
          requestBatchDeploy: async (payload) => {
            seen.push(payload);
            count++;
            if (count === 2) throw new Error('Simulated network failure');
            return { ok: true, value: { schedules: payload.schedules } };
          },
        }),
      /Simulated network failure/,
    );
    assert.deepEqual(seen[seen.length - 1].schedules, {}, 'finally must reset schedules: {} on throw');
  }
});

test('6. Group D enforces incremental changed_sources, 120s upload timeout, prepare vs upload 413 stages, deduplicated file count, and chunk reuse across 4..64 MiB', async () => {
  // 6a: prepare-stage single-file rejection + deploy-stage total-site rejection + incremental changed_sources + chunk reuse
  {
    const mock = createMockPlatform({
      initialModules: { 'tasks/probeWorker': 'export default async function () {}' },
      limits: {
        maxSingleModuleBytes: 1_048_576,
        maxModules: 42,
        maxBundleBytes: 2 * 1_048_576 + 327_680 + 50, // base (~34B) + 2 MiB + 320 KiB passes, + 384 KiB fails
        prepareMaxFileBytes: 2 * 1_048_576 + 123, // exact 1-byte prepare ceiling!
        prepareMaxFiles: 75,
        deployRejectTotalBytes: 10 * 1_048_576, // 4 & 8 MiB pass, 16 MiB fails at deploy -> 64 KiB binary search -> 10 MiB!
      },
    });

    const groupD = await runBundleStaticGroup({
      baseModules: { 'tasks/probeWorker': 'export default async function () {}' },
      requestBatchDeploy: mock.deps.requestBatchDeploy,
      requestPrepareStatic: mock.deps.requestPrepareStatic,
      requestUploadStaticBlob: mock.deps.requestUploadStaticBlob,
      env: {
        TGCLOUD_DEPLOYED_MAX_MODULES: '64',
        TGCLOUD_DEPLOYED_MAX_BUNDLE_MIB: '8',
        TGCLOUD_DEPLOYED_MAX_STATIC_FILE_MIB: '8',
        TGCLOUD_DEPLOYED_MAX_STATIC_FILES: '120',
        TGCLOUD_DEPLOYED_MAX_STATIC_TOTAL_MIB: '32',
      },
    });

    // D1: single module 1 MiB vs 1 MiB + 1 B
    assert.equal(groupD.singleModuleCap.confirmed1MiBCap, true);
    assert.equal(groupD.singleModuleCap.at1MiB.ok, true);
    assert.equal(groupD.singleModuleCap.at1MiBPlus1.ok, false);

    // D2: module count incremental changed_sources verification
    assert.equal(groupD.maxModuleCount.maxPassedTotalModules, 42);
    assert.equal(groupD.maxModuleCount.minFailedTotalModules, 43);
    const mod16 = groupD.maxModuleCount.probes.find((p) => p.totalModules === 16);
    const mod32 = groupD.maxModuleCount.probes.find((p) => p.totalModules === 32);
    assert.equal(mod16.changedSourcesCount, 15, '16 total modules sends only 15 new probe modules');
    assert.equal(mod32.changedSourcesCount, 16, 'escalating 16 -> 32 sends ONLY 16 delta modules');

    // D3: bundle size incremental 1 MiB modules + 64 KiB refinement
    assert.equal(groupD.maxTotalBundleSize.maxPassedProbeBytes, 2 * 1_048_576 + 327_680);
    assert.equal(groupD.maxTotalBundleSize.minFailedProbeBytes, 2 * 1_048_576 + 393_216);
    for (const p of groupD.maxTotalBundleSize.probes) {
      assert.equal(p.changedSourcesCount, 1, 'each bundle escalation/refinement step sends only 1 delta module');
    }

    // D4: static single file rejected at prepare -> 1-byte exact refinement!
    assert.equal(groupD.staticSingleFileSize.rejectionStage, 'prepare');
    assert.equal(groupD.staticSingleFileSize.refinementGranularityBytes, 1);
    assert.equal(groupD.staticSingleFileSize.maxPassedBytes, 2 * 1_048_576 + 123);
    assert.equal(groupD.staticSingleFileSize.minFailedBytes, 2 * 1_048_576 + 124);

    // D5: static file count content-deduplicated (only 1 blob upload total!)
    assert.equal(groupD.staticFileCount.maxPassedFiles, 75);
    assert.equal(groupD.staticFileCount.minFailedFiles, 76);
    assert.equal(groupD.staticFileCount.totalBlobUploads, 1, 'content-deduplicated files must upload only 1 blob');

    // D6: static total site size chunk reuse across escalating manifests
    assert.equal(groupD.staticTotalSiteSize.rejectionStage, 'deploy');
    assert.equal(groupD.staticTotalSiteSize.maxPassedBytes, 10 * 1_048_576);
    const totalPrepCalls = mock.calls.prepareStatic.filter((c) => 'chunk_0000.txt' in c.manifest);
    assert.ok(totalPrepCalls.length >= 3);
    const manifest4 = totalPrepCalls[0].manifest;
    const manifest8 = totalPrepCalls[1].manifest;
    const manifest16 = totalPrepCalls[2].manifest;
    assert.equal(Object.keys(manifest4).length, 4);
    assert.equal(Object.keys(manifest8).length, 8);
    assert.equal(Object.keys(manifest16).length, 16);
    // Exact same filenames and hashes reused from 4 MiB into 8 MiB and 16 MiB!
    for (let i = 0; i < 4; i++) {
      const name = `chunk_${String(i).padStart(4, '0')}.txt`;
      assert.equal(manifest8[name].hash, manifest4[name].hash);
      assert.equal(manifest16[name].hash, manifest4[name].hash);
    }
    // Verify probe at 8 MiB only uploaded 4 NEW missing chunks (not 8!)
    const probe4 = groupD.staticTotalSiteSize.probes.find((p) => p.totalBytes === 4 * 1_048_576);
    const probe8 = groupD.staticTotalSiteSize.probes.find((p) => p.totalBytes === 8 * 1_048_576);
    assert.equal(probe4.uploadedCount, 4);
    assert.equal(probe8.uploadedCount, 4, '8 MiB must reuse the 4 already-uploaded chunks and only upload 4 missing chunks');

    // Every single requestUploadStaticBlob call passed timeoutMs: 120_000
    assert.ok(mock.calls.uploadStaticBlob.length > 0);
    for (const up of mock.calls.uploadStaticBlob) {
      assert.equal(up.opts.timeoutMs, 120_000);
    }

    // Group D finally reset probe modules & static: { hash: false }
    assert.equal(groupD.reset.ok, true);
    const finalDeploy = mock.calls.batchDeploy[mock.calls.batchDeploy.length - 1];
    assert.deepEqual(finalDeploy.static, { hash: false });
    assert.deepEqual(finalDeploy.manifest, ['tasks/probeWorker']);
  }

  // 6b: upload-stage HTTP 413 rejection triggers 64 KiB refinement & captures exact stage + status 413
  {
    const mock = createMockPlatform({
      initialModules: { 'tasks/probeWorker': 'export default async function () {}' },
      limits: {
        maxModules: 16,
        maxBundleBytes: 2 * 1_048_576,
        uploadMaxFileBytes: 2 * 1_048_576, // 2 MiB passes, 5 MiB fails at upload HTTP 413!
        prepareMaxFiles: 10,
        prepareMaxTotalBytes: 8 * 1_048_576,
      },
    });

    const groupD = await runBundleStaticGroup({
      baseModules: { 'tasks/probeWorker': 'export default async function () {}' },
      requestBatchDeploy: mock.deps.requestBatchDeploy,
      requestPrepareStatic: mock.deps.requestPrepareStatic,
      requestUploadStaticBlob: mock.deps.requestUploadStaticBlob,
      env: {
        TGCLOUD_DEPLOYED_MAX_MODULES: '16',
        TGCLOUD_DEPLOYED_MAX_BUNDLE_MIB: '2',
        TGCLOUD_DEPLOYED_MAX_STATIC_FILE_MIB: '8',
        TGCLOUD_DEPLOYED_MAX_STATIC_FILES: '10',
        TGCLOUD_DEPLOYED_MAX_STATIC_TOTAL_MIB: '8',
      },
    });

    assert.equal(groupD.staticSingleFileSize.rejectionStage, 'upload');
    assert.equal(groupD.staticSingleFileSize.firstFailError.httpStatus, 413);
    assert.equal(groupD.staticSingleFileSize.refinementGranularityBytes, 65_536);
    assert.equal(groupD.staticSingleFileSize.maxPassedBytes, 2 * 1_048_576);
    assert.equal(groupD.staticSingleFileSize.minFailedBytes, 2 * 1_048_576 + 65_536);
  }

  // 6c: Full 4..64 MiB static total-site escalation reuses earlier chunk hashes (64 total uploads, not 124)
  {
    const mock = createMockPlatform({
      initialModules: { 'tasks/probeWorker': 'export default async function () {}' },
      limits: {
        maxModules: 16,
        maxBundleBytes: 2 * 1_048_576,
        prepareMaxFileBytes: 2 * 1_048_576,
        prepareMaxFiles: 100,
      },
    });

    const groupD = await runBundleStaticGroup({
      baseModules: { 'tasks/probeWorker': 'export default async function () {}' },
      requestBatchDeploy: mock.deps.requestBatchDeploy,
      requestPrepareStatic: mock.deps.requestPrepareStatic,
      requestUploadStaticBlob: mock.deps.requestUploadStaticBlob,
      env: {
        TGCLOUD_DEPLOYED_MAX_MODULES: '16',
        TGCLOUD_DEPLOYED_MAX_BUNDLE_MIB: '1',
        TGCLOUD_DEPLOYED_MAX_STATIC_FILE_MIB: '2',
        TGCLOUD_DEPLOYED_MAX_STATIC_FILES: '100',
        TGCLOUD_DEPLOYED_MAX_STATIC_TOTAL_MIB: '64',
      },
    });

    assert.equal(groupD.staticTotalSiteSize.lowerBoundOnly, true);
    assert.equal(groupD.staticTotalSiteSize.maxPassedBytes, 64 * 1_048_576);
    assert.equal(
      groupD.staticTotalSiteSize.totalChunksUploaded,
      64,
      '4, 8, 16, 32, 64 MiB must reuse prior chunks and upload only 4+4+8+16+32 = 64 total chunks',
    );
    const uploadsByStep = groupD.staticTotalSiteSize.probes.map((p) => p.uploadedCount);
    assert.deepEqual(uploadsByStep, [4, 4, 8, 16, 32]);
  }
});

test('7. Crash recovery: mid-run failure restores temp backup with zero source code in reports/, static hash fallback warns cleanly, and standalone cleanup works with & without backup', async () => {
  const SECRET_USER_SOURCE = 'export default async function () { /* SECRET_USER_HANDLER_CODE_98765 */ }';
  const PRE_EXISTING_SCHEDULES = {
    daily_digest: { task: 'digest', cron: '0 6 * * *', input: { secretTag: 'USER_SCHED_SECRET_123' }, enabled: true },
  };

  // 7a: Mid-run failure triggers finally restore from temp backup; zero user source written inside reportsDir
  await withTempDirs(async ({ reportsDir, tempDir }) => {
    const clock = createClock();
    let deployCount = 0;
    const mock = createMockPlatform({
      initialModules: { 'handlers/message': SECRET_USER_SOURCE },
      initialSchedules: PRE_EXISTING_SCHEDULES,
      initialStatic: { hash: 'orig_static_hash_abc123' },
      inSync: false,
      onBatchDeploy: async (payload) => {
        deployCount++;
        // Let initial worker deploy succeed, then crash during Group C schedule deploy!
        if (deployCount === 2 && payload.schedules) {
          throw new Error('Simulated mid-run crash in Group C');
        }
        return undefined;
      },
    });

    await assert.rejects(
      () =>
        runDeployedPhase({
          reportsDir,
          tempDir,
          env: {
            TGCLOUD_ALLOW_DEPLOY: '1',
            TGCLOUD_DEPLOYED_MAX_QUEUE_DEPTH: '10',
          },
          ...mock.deps,
          sleep: clock.sleep,
          now: clock.now,
        }),
      /Simulated mid-run crash in Group C/,
    );

    // Server restored to exact pre-probe state!
    const live = mock.getLiveState();
    assert.deepEqual(live.modules, { 'handlers/message': SECRET_USER_SOURCE });
    assert.deepEqual(live.schedules, PRE_EXISTING_SCHEDULES);
    assert.deepEqual(live.staticState, { hash: 'orig_static_hash_abc123' });

    // State marked cleaned: true and temp backup deleted
    const state = JSON.parse(await readFile(deployedStatePath(reportsDir), 'utf8'));
    assert.equal(state.cleaned, true);
    assert.equal(state.hadPreExistingModules, true);
    assert.equal(state.hadPreExistingSchedules, true);
    assert.equal(state.hadPreExistingStatic, true);
    assert.equal(state.backupRemoved, true);
    await assert.rejects(() => stat(state.backupPath), /ENOENT/);

    // Assert ZERO pre-existing user source code or schedule payload exists anywhere inside reportsDir!
    const reportFiles = await readdir(reportsDir);
    assert.ok(reportFiles.length > 0);
    for (const file of reportFiles) {
      const content = await readFile(join(reportsDir, file), 'utf8');
      assert.equal(content.includes('SECRET_USER_HANDLER_CODE_98765'), false, `${file} must not contain user source code`);
      assert.equal(content.includes('USER_SCHED_SECRET_123'), false, `${file} must not contain user schedule payload`);
    }
  });

  // 7b: backup.static.hash restore failure falls back cleanly to static: { hash: false } with recorded warning
  await withTempDirs(async ({ reportsDir, tempDir }) => {
    const clock = createClock();
    const mock = createMockPlatform({
      initialModules: { 'handlers/message': SECRET_USER_SOURCE },
      initialSchedules: PRE_EXISTING_SCHEDULES,
      initialStatic: { hash: 'expired_static_hash_999' },
      failStaticRestoreHash: 'expired_static_hash_999',
    });

    const { state } = await snapshotAndInitState({
      appId: '123456',
      cliVersion: '0.3.0',
      requestGetState: mock.deps.requestGetState,
      reportsDir,
      tempDir,
      now: clock.now,
      env: { TGCLOUD_ALLOW_DEPLOY: '1' },
    });

    // Simulate probeWorker deployed & KV entry left behind
    await mock.deps.requestBatchDeploy({
      manifest: ['handlers/message', 'tasks/probeWorker'],
      changed_sources: { 'tasks/probeWorker': 'export default async () => {}' },
    });
    mock.kvStore.set(`${state.kvPrefix}leftover`, { status: 'started' });

    const res = await cleanupDeployed(state, {
      reportsDir,
      requestProbe: mock.deps.requestProbe,
      requestGetState: mock.deps.requestGetState,
      requestBatchDeploy: mock.deps.requestBatchDeploy,
      sleep: clock.sleep,
      now: clock.now,
    });

    assert.equal(res.ok, true);
    assert.equal(res.cleaned, true);
    assert.equal(res.staticFallbackUsed, true);
    assert.equal(res.staticRestoreError.errorType, 'STATIC_NOT_FOUND');
    assert.ok(res.warnings.some((w) => w.includes('expired_static_hash_999') && w.includes('hash: false')));
    assert.equal(res.backupRemoved, true);
    assert.equal(mock.kvStore.size, 0);
    assert.deepEqual(mock.getLiveState().modules, { 'handlers/message': SECRET_USER_SOURCE });
    assert.equal(mock.getLiveState().staticState, null);

    const savedState = JSON.parse(await readFile(deployedStatePath(reportsDir), 'utf8'));
    assert.equal(savedState.cleaned, true);
    assert.equal(savedState.staticFallbackUsed, true);
  });

  // 7c: Standalone cleanupDeployedPhase works BOTH with backup present AND with backup missing
  await withTempDirs(async ({ reportsDir, tempDir }) => {
    const clock = createClock();
    const mock = createMockPlatform({
      initialModules: { 'handlers/message': SECRET_USER_SOURCE },
      initialSchedules: PRE_EXISTING_SCHEDULES,
      initialStatic: { hash: 'restorable_hash_42' },
    });

    const { state } = await snapshotAndInitState({
      appId: '123456',
      cliVersion: '0.3.0',
      requestGetState: mock.deps.requestGetState,
      reportsDir,
      tempDir,
      now: clock.now,
      env: { TGCLOUD_ALLOW_DEPLOY: '1' },
    });

    await mock.deps.requestBatchDeploy({
      manifest: ['handlers/message', 'tasks/probeWorker', 'lib/__tg_probe_m_0'],
      changed_sources: {
        'tasks/probeWorker': 'export default async () => {}',
        'lib/__tg_probe_m_0': 'export const idx = 0;',
      },
      schedules: { probe_s_0: { task: 'probeWorker', cron: '0 0 1 1 *', enabled: false } },
    });
    mock.kvStore.set(`${state.kvPrefix}smoke`, { status: 'completed' });

    // Standalone cleanup WITH temp backup file present
    const resWithBackup = await cleanupDeployedPhase({
      reportsDir,
      tempDir,
      ...mock.deps,
      sleep: clock.sleep,
      now: clock.now,
    });

    assert.equal(resWithBackup.cleaned, true);
    assert.equal(resWithBackup.backupUsed, true);
    assert.deepEqual(mock.getLiveState().modules, { 'handlers/message': SECRET_USER_SOURCE });
    assert.deepEqual(mock.getLiveState().schedules, PRE_EXISTING_SCHEDULES);
    assert.deepEqual(mock.getLiveState().staticState, { hash: 'restorable_hash_42' });
    assert.equal(mock.kvStore.size, 0);

    // Calling again on already-cleaned state is a no-op
    const deployCallsBefore = mock.calls.batchDeploy.length;
    const idempotentRes = await cleanupDeployedPhase({
      reportsDir,
      tempDir,
      ...mock.deps,
      sleep: clock.sleep,
      now: clock.now,
    });
    assert.equal(idempotentRes.skipped, true);
    assert.equal(idempotentRes.reason, 'already-cleaned');
    assert.equal(mock.calls.batchDeploy.length, deployCallsBefore);
  });

  // Standalone cleanup WITHOUT temp backup file (e.g. fresh CI runner after crash)
  await withTempDirs(async ({ reportsDir, tempDir }) => {
    const clock = createClock();
    const mock = createMockPlatform({
      initialModules: { 'handlers/message': SECRET_USER_SOURCE },
      initialSchedules: {},
      initialStatic: null,
    });

    const { state } = await snapshotAndInitState({
      appId: '123456',
      cliVersion: '0.3.0',
      requestGetState: mock.deps.requestGetState,
      reportsDir,
      tempDir,
      now: clock.now,
      env: { TGCLOUD_ALLOW_DEPLOY: '1' },
    });

    // Simulate dirty server + lost temp backup file
    await mock.deps.requestBatchDeploy({
      manifest: ['handlers/message', 'tasks/probeWorker', 'lib/__tg_probe_b_0', 'lib/__tg_probe_single'],
      changed_sources: {
        'tasks/probeWorker': 'export default async () => {}',
        'lib/__tg_probe_b_0': 'export const b = 0;',
        'lib/__tg_probe_single': 'export const size = 10;',
      },
      schedules: { probe_s_0: { task: 'probeWorker', cron: '0 0 1 1 *', enabled: false } },
      static: { hash: 'probe_static_123' },
    });
    mock.kvStore.set(`${state.kvPrefix}p_0`, 'scratch');
    await rm(state.backupPath, { force: true });

    const resWithoutBackup = await cleanupDeployedPhase({
      reportsDir,
      tempDir,
      ...mock.deps,
      sleep: clock.sleep,
      now: clock.now,
    });

    assert.equal(resWithoutBackup.cleaned, true);
    assert.equal(resWithoutBackup.backupUsed, false);
    assert.ok(resWithoutBackup.warnings.length > 0);
    // Non-probe user module preserved; all probe modules stripped; schedules {} & static cleared; KV swept!
    assert.deepEqual(mock.getLiveState().modules, { 'handlers/message': SECRET_USER_SOURCE });
    assert.deepEqual(mock.getLiveState().schedules, {});
    assert.equal(mock.getLiveState().staticState, null);
    assert.equal(mock.kvStore.size, 0);

    const savedState = JSON.parse(await readFile(deployedStatePath(reportsDir), 'utf8'));
    assert.equal(savedState.cleaned, true);
  });
});
