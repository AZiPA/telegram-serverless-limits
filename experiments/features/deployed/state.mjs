import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import os from 'node:os';

export const DEPLOYED_STATE_FILENAME = 'deployed-state.json';
export const DEPLOYED_LIMITS_FILENAME = 'deployed-limits.json';

export function assertDeployAllowed(env = process.env) {
  if (env?.TGCLOUD_ALLOW_DEPLOY !== '1') {
    throw new Error(
      'Deployed probes are disabled by default because they modify live bot modules, schedules, and static hosting. ' +
      'Set TGCLOUD_ALLOW_DEPLOY=1 to explicitly allow deploying probeWorker to the target bot.',
    );
  }
}

export function parseEnvInt(env, name, fallback, min, max) {
  const raw = env?.[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const parsed = Number.parseInt(String(raw).trim(), 10);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`Invalid ${name}=${raw}; expected integer between ${min} and ${max}`);
  }
  return parsed;
}

export function generateProbePrefix() {
  return `__tg_probe_${randomBytes(6).toString('hex')}:`;
}

export async function writeJsonAtomic(filePath, value, { mode } = {}) {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const text = JSON.stringify(value, null, 2) + '\n';
  try {
    await writeFile(tmpPath, text, mode !== undefined ? { encoding: 'utf8', mode } : { encoding: 'utf8' });
    await rename(tmpPath, filePath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

export async function readJsonFile(filePath) {
  try {
    const raw = await readFile(filePath, 'utf8');
    return { exists: true, data: JSON.parse(raw), error: null };
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { exists: false, data: null, error: null };
    }
    return { exists: true, data: null, error: err };
  }
}

export function deployedStatePath(reportsDir = 'reports') {
  return join(reportsDir, DEPLOYED_STATE_FILENAME);
}

export function deployedLimitsPath(reportsDir = 'reports') {
  return join(reportsDir, DEPLOYED_LIMITS_FILENAME);
}

export function isProbeModuleName(name) {
  return name === 'tasks/probeWorker' || (typeof name === 'string' && name.startsWith('lib/__tg_probe_'));
}

export async function snapshotAndInitState({
  appId,
  cliVersion,
  requestGetState,
  reportsDir = 'reports',
  tempDir = os.tmpdir(),
  now = () => Date.now(),
  env = process.env,
}) {
  assertDeployAllowed(env);

  const getRec = await requestGetState();
  if (!getRec?.ok || !getRec.value || typeof getRec.value !== 'object') {
    const detail = getRec?.error ?? `HTTP ${getRec?.httpStatus ?? 'unknown'}`;
    throw new Error(`Failed to snapshot pre-existing server state via GET /manage/get: ${detail}`);
  }

  const live = getRec.value;
  const canonicalModules =
    live.canonical_modules && typeof live.canonical_modules === 'object' && !Array.isArray(live.canonical_modules)
      ? { ...live.canonical_modules }
      : {};
  const schedules =
    live.schedules && typeof live.schedules === 'object' && !Array.isArray(live.schedules)
      ? { ...live.schedules }
      : {};
  const staticHash =
    live.static && typeof live.static === 'object' && typeof live.static.hash === 'string' && live.static.hash.length > 0
      ? live.static.hash
      : null;

  const safeAppId = String(appId ?? 'unknown').replace(/[^A-Za-z0-9_-]/g, '_');
  const hex = randomBytes(6).toString('hex');
  const backupPath = join(tempDir, `tg-deployed-backup-${safeAppId}-${hex}.json`);
  const kvPrefix = generateProbePrefix();
  const capturedAt = new Date(now()).toISOString();

  const backup = {
    schemaVersion: 1,
    capturedAt,
    appId: String(appId),
    revision: live.revision ?? null,
    canonical_modules: canonicalModules,
    schedules,
    static: staticHash ? { hash: staticHash } : null,
  };

  // Pre-existing source code and schedule payloads are written ONLY to the isolated temp backup.
  await writeJsonAtomic(backupPath, backup, { mode: 0o600 });

  const state = {
    schemaVersion: 1,
    cleaned: false,
    startedAt: capturedAt,
    appId: String(appId),
    kvPrefix,
    backupPath,
    hadPreExistingModules: Object.keys(canonicalModules).length > 0,
    hadPreExistingSchedules: Object.keys(schedules).length > 0,
    hadPreExistingStatic: staticHash !== null,
    initialRevision: live.revision ?? null,
    cliVersion: cliVersion ?? 'unknown',
  };

  // Atomic write-ahead state inside reports/ contains metadata only — never user source code.
  await writeJsonAtomic(deployedStatePath(reportsDir), state);

  return { state, backup };
}
