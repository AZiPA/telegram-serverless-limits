import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import * as rpc from '../../rpc.mjs';
import { getInstalledCliVersion } from '../../cli-version.mjs';
import {
  assertDeployAllowed,
  deployedLimitsPath,
  deployedStatePath,
  readJsonFile,
  snapshotAndInitState,
  writeJsonAtomic,
} from './state.mjs';
import { runQueuedTasksGroup } from './queued-tasks.mjs';
import { runEnqueueLimitsGroup } from './enqueue-limits.mjs';
import { runSchedulesGroup } from './schedules.mjs';
import { runBundleStaticGroup } from './bundle-static.mjs';
import { cleanupDeployed } from './cleanup.mjs';

const DEFAULT_WORKER_SOURCE_PATH = fileURLToPath(new URL('../../probe-worker.js', import.meta.url));

function resolveDeps(options = {}) {
  return {
    reportsDir: options.reportsDir ?? 'reports',
    tempDir: options.tempDir ?? os.tmpdir(),
    requestProbe: options.requestProbe ?? rpc.requestProbe,
    requestTasksStatus: options.requestTasksStatus ?? rpc.requestTasksStatus,
    requestGetState: options.requestGetState ?? rpc.requestGetState,
    requestBatchDeploy: options.requestBatchDeploy ?? rpc.requestBatchDeploy,
    requestPrepareStatic: options.requestPrepareStatic ?? rpc.requestPrepareStatic,
    requestUploadStaticBlob: options.requestUploadStaticBlob ?? rpc.requestUploadStaticBlob,
    probeAppId: options.probeAppId ?? rpc.probeAppId,
    printProbe: options.printProbe ?? rpc.printProbe,
    log: options.log ?? ((msg) => console.log(msg)),
    sleep: options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
    now: options.now ?? (() => Date.now()),
    env: options.env ?? process.env,
    workerSourcePath: options.workerSourcePath ?? DEFAULT_WORKER_SOURCE_PATH,
    cliVersion: options.cliVersion ?? getInstalledCliVersion(),
    shortPollIntervalMs: options.shortPollIntervalMs,
    longPollIntervalMs: options.longPollIntervalMs,
    dispatchGraceMs: options.dispatchGraceMs,
    ipcTimeoutMs: options.ipcTimeoutMs,
    concurrencyPollIntervalMs: options.concurrencyPollIntervalMs,
    uploadTimeoutMs: options.uploadTimeoutMs,
  };
}

export async function runDeployedPhase(options = {}) {
  const deps = resolveDeps(options);

  // Enforce safety gate immediately before any file or network access.
  assertDeployAllowed(deps.env);

  const workerSource = await readFile(deps.workerSourcePath, 'utf8');
  const appId = await deps.probeAppId();

  const { state, backup } = await snapshotAndInitState({
    appId,
    cliVersion: deps.cliVersion,
    requestGetState: deps.requestGetState,
    reportsDir: deps.reportsDir,
    tempDir: deps.tempDir,
    now: deps.now,
    env: deps.env,
  });

  const baseModules = {
    ...(backup.canonical_modules || {}),
    'tasks/probeWorker': workerSource,
  };

  let groupA = null;
  let groupB = null;
  let groupC = null;
  let groupD = null;
  let cleanupResult = null;
  let runError = null;

  try {
    deps.log('[deployed] Deploying tasks/probeWorker (preserving pre-existing modules)...');
    const workerDeploy = await deps.requestBatchDeploy({
      manifest: Object.keys(baseModules),
      changed_sources: { 'tasks/probeWorker': workerSource },
    });
    if (!workerDeploy?.ok) {
      throw new Error(
        `Failed to deploy tasks/probeWorker: ${workerDeploy?.error ?? `HTTP ${workerDeploy?.httpStatus ?? 'unknown'}`}`,
      );
    }

    groupA = await runQueuedTasksGroup({
      prefix: state.kvPrefix,
      requestProbe: deps.requestProbe,
      requestTasksStatus: deps.requestTasksStatus,
      sleep: deps.sleep,
      now: deps.now,
      env: deps.env,
      log: deps.log,
      ...(deps.shortPollIntervalMs !== undefined ? { shortPollIntervalMs: deps.shortPollIntervalMs } : {}),
      ...(deps.longPollIntervalMs !== undefined ? { longPollIntervalMs: deps.longPollIntervalMs } : {}),
      ...(deps.dispatchGraceMs !== undefined ? { dispatchGraceMs: deps.dispatchGraceMs } : {}),
      ...(deps.ipcTimeoutMs !== undefined ? { ipcTimeoutMs: deps.ipcTimeoutMs } : {}),
    });

    groupB = await runEnqueueLimitsGroup({
      prefix: state.kvPrefix,
      inSync: groupA.inSync !== false,
      baselinePending: groupA.baselinePending ?? 0,
      requestProbe: deps.requestProbe,
      requestTasksStatus: deps.requestTasksStatus,
      sleep: deps.sleep,
      now: deps.now,
      env: deps.env,
      log: deps.log,
      ...(deps.concurrencyPollIntervalMs !== undefined
        ? { concurrencyPollIntervalMs: deps.concurrencyPollIntervalMs }
        : {}),
    });

    groupC = await runSchedulesGroup({
      requestBatchDeploy: deps.requestBatchDeploy,
      env: deps.env,
      log: deps.log,
    });

    groupD = await runBundleStaticGroup({
      baseModules,
      requestBatchDeploy: deps.requestBatchDeploy,
      requestPrepareStatic: deps.requestPrepareStatic,
      requestUploadStaticBlob: deps.requestUploadStaticBlob,
      env: deps.env,
      log: deps.log,
      ...(deps.uploadTimeoutMs !== undefined ? { uploadTimeoutMs: deps.uploadTimeoutMs } : {}),
    });
  } catch (err) {
    runError = err;
    throw err;
  } finally {
    try {
      cleanupResult = await cleanupDeployed(state, {
        reportsDir: deps.reportsDir,
        requestProbe: deps.requestProbe,
        requestGetState: deps.requestGetState,
        requestBatchDeploy: deps.requestBatchDeploy,
        sleep: deps.sleep,
        now: deps.now,
        log: deps.log,
      });
    } catch (cleanupErr) {
      deps.log(`[deployed:cleanup] Cleanup failed: ${cleanupErr?.message ?? String(cleanupErr)}`);
      if (!runError) throw cleanupErr;
      runError.cleanupError = cleanupErr;
    }
  }

  const report = {
    schemaVersion: 1,
    cliVersion: deps.cliVersion,
    measuredAt: new Date(deps.now()).toISOString(),
    appId: String(appId),
    prefix: state.kvPrefix,
    groups: {
      queuedTasks: groupA,
      enqueueLimits: groupB,
      schedules: groupC,
      bundleStatic: groupD,
    },
    cleanup: cleanupResult,
  };

  await writeJsonAtomic(deployedLimitsPath(deps.reportsDir), report);
  deps.printProbe({
    phase: 'deployed',
    appId: report.appId,
    cliVersion: report.cliVersion,
    measuredAt: report.measuredAt,
    cleaned: Boolean(cleanupResult?.cleaned),
  });

  return report;
}

export async function cleanupDeployedPhase(options = {}) {
  const deps = resolveDeps(options);
  const stateFile = deployedStatePath(deps.reportsDir);
  const read = await readJsonFile(stateFile);

  if (!read.exists) {
    return {
      ok: true,
      skipped: true,
      cleaned: true,
      reason: 'no-state-file',
    };
  }

  if (read.error || !read.data || typeof read.data !== 'object') {
    return {
      ok: false,
      skipped: false,
      cleaned: false,
      reason: 'invalid-state-file',
      error: read.error?.message ?? 'Malformed deployed-state.json',
    };
  }

  if (read.data.cleaned === true) {
    return {
      ok: true,
      skipped: true,
      cleaned: true,
      reason: 'already-cleaned',
    };
  }

  return cleanupDeployed(read.data, {
    reportsDir: deps.reportsDir,
    requestProbe: deps.requestProbe,
    requestGetState: deps.requestGetState,
    requestBatchDeploy: deps.requestBatchDeploy,
    sleep: deps.sleep,
    now: deps.now,
    log: deps.log,
  });
}
