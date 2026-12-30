import { rm } from 'node:fs/promises';
import {
  deployedStatePath,
  isProbeModuleName,
  readJsonFile,
  writeJsonAtomic,
} from './state.mjs';
import { extractRpcError, kvSweepPrefix } from './kv-store.mjs';

export async function cleanupDeployed(
  state,
  {
    reportsDir = 'reports',
    requestProbe,
    requestGetState,
    requestBatchDeploy,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    now = () => Date.now(),
    log = () => {},
  },
) {
  const warnings = [];
  const errors = [];
  let backupUsed = false;
  let staticFallbackUsed = false;
  let staticRestoreError = null;
  let deployRestored = false;
  let backupRemoved = false;

  const backupRead = state?.backupPath
    ? await readJsonFile(state.backupPath)
    : { exists: false, data: null, error: null };
  const backup =
    backupRead.exists && !backupRead.error && backupRead.data && typeof backupRead.data === 'object'
      ? backupRead.data
      : null;

  if (backup) {
    backupUsed = true;
    const restoreModules =
      backup.canonical_modules && typeof backup.canonical_modules === 'object' && !Array.isArray(backup.canonical_modules)
        ? backup.canonical_modules
        : {};
    const restoreSchedules =
      backup.schedules && typeof backup.schedules === 'object' && !Array.isArray(backup.schedules)
        ? backup.schedules
        : {};
    const restoreStaticHash =
      backup.static && typeof backup.static === 'object' && typeof backup.static.hash === 'string' && backup.static.hash.length > 0
        ? backup.static.hash
        : null;
    const staticSection = restoreStaticHash ? { hash: restoreStaticHash } : { hash: false };

    log('[deployed:cleanup] Restoring pre-probe modules, schedules, and static state from temp backup...');
    let deployRec = await requestBatchDeploy({
      manifest: Object.keys(restoreModules),
      changed_sources: restoreModules,
      schedules: restoreSchedules,
      static: staticSection,
    });

    if (!deployRec?.ok && restoreStaticHash !== null) {
      staticFallbackUsed = true;
      staticRestoreError = extractRpcError(deployRec);
      const warnMsg =
        `Failed to restore pre-existing static hash (${restoreStaticHash}): ` +
        `${staticRestoreError.error ?? 'unknown error'}; falling back to static: { hash: false }.`;
      warnings.push(warnMsg);
      log(`[deployed:cleanup] Warning: ${warnMsg}`);

      deployRec = await requestBatchDeploy({
        manifest: Object.keys(restoreModules),
        changed_sources: restoreModules,
        schedules: restoreSchedules,
        static: { hash: false },
      });
    }

    if (deployRec?.ok) {
      deployRestored = true;
    } else {
      errors.push({ step: 'restore-deploy', ...extractRpcError(deployRec) });
    }
  } else {
    const missingReason = backupRead.error
      ? `unreadable (${backupRead.error.message})`
      : 'not found';
    const warnMsg =
      `Temp backup file (${state?.backupPath ?? 'unset'}) ${missingReason}; ` +
      'stripping probe modules while preserving other live modules and resetting schedules/static.';
    warnings.push(warnMsg);
    log(`[deployed:cleanup] Warning: ${warnMsg}`);

    const liveRec = await requestGetState();
    if (liveRec?.ok && liveRec.value && typeof liveRec.value === 'object') {
      const liveModules =
        liveRec.value.canonical_modules && typeof liveRec.value.canonical_modules === 'object'
          ? liveRec.value.canonical_modules
          : {};
      const keptModules = Object.keys(liveModules).filter((name) => !isProbeModuleName(name));
      const deployRec = await requestBatchDeploy({
        manifest: keptModules,
        changed_sources: {},
        schedules: {},
        static: { hash: false },
      });
      if (deployRec?.ok) {
        deployRestored = true;
      } else {
        errors.push({ step: 'fallback-strip-deploy', ...extractRpcError(deployRec) });
      }
    } else {
      errors.push({ step: 'fallback-get-state', ...extractRpcError(liveRec) });
      // Still attempt to clear schedules and static without touching unknown modules.
      const clearRec = await requestBatchDeploy({ schedules: {}, static: { hash: false } });
      if (!clearRec?.ok) {
        errors.push({ step: 'fallback-clear-schedules-static', ...extractRpcError(clearRec) });
      }
    }
  }

  let kvCleanup;
  if (typeof state?.kvPrefix === 'string' && state.kvPrefix.length > 0) {
    log(`[deployed:cleanup] Sweeping KV prefix ${state.kvPrefix}...`);
    kvCleanup = await kvSweepPrefix(requestProbe, state.kvPrefix, { sleep });
    if (!kvCleanup.ok) {
      errors.push({ step: 'kv-sweep', error: kvCleanup.error, remaining: kvCleanup.remaining });
    }
  } else {
    kvCleanup = {
      ok: true,
      skipped: true,
      passes: 0,
      totalFound: 0,
      totalDeleted: 0,
      empty: true,
      remaining: 0,
      error: null,
    };
  }

  log('[deployed:cleanup] Verifying server state via GET /manage/get...');
  const verifyRec = await requestGetState();
  let verification;
  if (verifyRec?.ok && verifyRec.value && typeof verifyRec.value === 'object') {
    const liveModules =
      verifyRec.value.canonical_modules && typeof verifyRec.value.canonical_modules === 'object'
        ? Object.keys(verifyRec.value.canonical_modules)
        : [];
    const remainingProbeModules = liveModules.filter(isProbeModuleName);
    const liveScheduleCount =
      verifyRec.value.schedules && typeof verifyRec.value.schedules === 'object'
        ? Object.keys(verifyRec.value.schedules).length
        : 0;
    const liveStaticHash = verifyRec.value.static?.hash ?? null;
    const ok = remainingProbeModules.length === 0;
    if (!ok) {
      errors.push({
        step: 'verify-get-state',
        error: `Probe modules still present after cleanup: ${remainingProbeModules.join(', ')}`,
      });
    }
    verification = {
      ok,
      revision: verifyRec.value.revision ?? null,
      liveModuleCount: liveModules.length,
      remainingProbeModules,
      liveScheduleCount,
      liveStaticHash,
    };
  } else {
    errors.push({ step: 'verify-get-state', ...extractRpcError(verifyRec) });
    verification = {
      ok: false,
      revision: null,
      liveModuleCount: null,
      remainingProbeModules: null,
      liveScheduleCount: null,
      liveStaticHash: null,
      error: extractRpcError(verifyRec),
    };
  }

  if (deployRestored && state?.backupPath) {
    try {
      await rm(state.backupPath, { force: true });
      backupRemoved = true;
    } catch (err) {
      warnings.push(`Failed to remove temp backup file ${state.backupPath}: ${err?.message ?? String(err)}`);
    }
  }

  const cleaned = Boolean(deployRestored && kvCleanup.ok && verification.ok);
  const nowIso = new Date(now()).toISOString();
  const nextState = {
    ...(state && typeof state === 'object' ? state : {}),
    cleaned,
    ...(cleaned ? { cleanedAt: nowIso } : { lastCleanupAttemptAt: nowIso }),
    backupUsed,
    staticFallbackUsed,
    backupRemoved,
    warnings,
    verification,
    ...(errors.length > 0 ? { cleanupErrors: errors } : {}),
  };

  await writeJsonAtomic(deployedStatePath(reportsDir), nextState);

  return {
    ok: cleaned,
    cleaned,
    backupUsed,
    staticFallbackUsed,
    staticRestoreError,
    deployRestored,
    kvCleanup,
    verification,
    backupRemoved,
    warnings,
    errors,
  };
}
