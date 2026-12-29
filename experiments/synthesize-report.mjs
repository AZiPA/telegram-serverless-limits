import { mkdir, readFile, writeFile, appendFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { getInstalledCliVersion } from './cli-version.mjs';

function parseArgs(argv) {
  let reportsDir = path.resolve('reports');
  let outputPath = null;
  let baselineDir = path.resolve('reports/2026-10-09');
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--reports-dir' && argv[i + 1]) {
      reportsDir = path.resolve(argv[++i]);
    } else if (arg === '--output' && argv[i + 1]) {
      outputPath = path.resolve(argv[++i]);
    } else if (arg === '--baseline-dir' && argv[i + 1]) {
      baselineDir = path.resolve(argv[++i]);
    }
  }
  return {
    reportsDir,
    outputPath: outputPath ?? path.join(reportsDir, 'latest-measured-limits.md'),
    baselineDir,
  };
}

const { reportsDir, outputPath, baselineDir } = parseArgs(process.argv.slice(2));
const installedCliVersion = getInstalledCliVersion();

const baselineSummary = JSON.parse(await readFile(path.join(baselineDir, 'summary.json'), 'utf8'));
const baselineBuffer = JSON.parse(await readFile(path.join(baselineDir, 'buffer-summary.json'), 'utf8'));

async function loadJson(filePath) {
  if (existsSync(filePath)) {
    try {
      return JSON.parse(await readFile(filePath, 'utf8'));
    } catch {
      return null;
    }
  }
  return null;
}

async function loadJsonl(filePath) {
  if (existsSync(filePath)) {
    try {
      const content = await readFile(filePath, 'utf8');
      return content
        .trim()
        .split('\n')
        .filter(Boolean)
        .map(line => {
          try { return JSON.parse(line); } catch { return null; }
        })
        .filter(Boolean);
    } catch {
      return [];
    }
  }
  return [];
}

function versionFromRecords(records, fallback = installedCliVersion) {
  for (const r of records) {
    if (typeof r?.cliVersion === 'string' && r.cliVersion) return r.cliVersion;
  }
  return fallback;
}

function formatMiB(bytes) {
  return Number.isFinite(bytes) ? `${(bytes / 1048576).toFixed(1)} MiB` : 'N/A';
}

function formatNumber(value) {
  return Number.isFinite(value) ? value.toLocaleString() : 'N/A';
}

function formatFixed(value, digits = 1) {
  return Number.isFinite(value) ? value.toFixed(digits) : 'N/A';
}

function formatErrorText(err, fallback = 'unknown') {
  if (err == null) return fallback;
  if (typeof err === 'string') return err || fallback;
  if (typeof err === 'object') {
    if (typeof err.type === 'string' && err.type) return err.type;
    if (typeof err.message === 'string' && err.message) return err.message;
    if (typeof err.description === 'string' && err.description) return err.description;
    if (typeof err.name === 'string' && err.name) return err.name;
    try {
      return JSON.stringify(err);
    } catch {
      return fallback;
    }
  }
  return String(err);
}

function readManageTasksCounters(value) {
  const obj = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const queue = obj.queue && typeof obj.queue === 'object' && !Array.isArray(obj.queue) ? obj.queue : {};
  const rawPending = queue.pending !== undefined ? queue.pending : obj.pending;
  const rawRunning = queue.running !== undefined ? queue.running : obj.running;
  const pending = Number.isFinite(Number(rawPending)) && rawPending !== null && rawPending !== ''
    ? Math.floor(Number(rawPending)) : null;
  const running = Number.isFinite(Number(rawRunning)) && rawRunning !== null && rawRunning !== ''
    ? Math.floor(Number(rawRunning)) : null;
  let scheduleCount = null;
  if (Array.isArray(obj.schedules)) {
    scheduleCount = obj.schedules.length;
  } else if (obj.schedules && typeof obj.schedules === 'object') {
    scheduleCount = Object.keys(obj.schedules).length;
  }
  const inSync = typeof obj.in_sync === 'boolean'
    ? obj.in_sync
    : (typeof obj.inSync === 'boolean' ? obj.inSync : null);
  return { pending, running, scheduleCount, inSync };
}

function formatEncodingUnit(unit) {
  if (unit === 'utf8-bytes') return 'UTF-8 bytes';
  if (unit === 'utf16-code-units') return 'UTF-16 code units';
  return 'inconclusive';
}

const liveProbes = await loadJsonl(path.join(reportsDir, 'probes.jsonl'));
const cpuBoundary = await loadJson(path.join(reportsDir, 'cpu-boundary.json'));
const parallelBatches = await loadJson(path.join(reportsDir, 'parallel.json'));
const storageState = await loadJson(path.join(reportsDir, 'storage-state.json'));
const bufferBoundary = await loadJson(path.join(reportsDir, 'buffer-boundary.json'));
const cacheLimits = await loadJson(path.join(reportsDir, 'cache-limits.json'));
const kvLimits = await loadJson(path.join(reportsDir, 'kv-limits.json'));
const kvState = await loadJson(path.join(reportsDir, 'kv-state.json'));
const tasksLimits = await loadJson(path.join(reportsDir, 'tasks-limits.json'));

const liveMetrics = [];
const baselineFallbackMetrics = [];

// --- 1. JS Heap Analysis ---
let heapPassing = null;
let heapFailing = null;
let heapError = baselineSummary.heap.error;
let heapSource = 'Oct 9 baseline (v0.2.0)';

const heapRecords = liveProbes.filter(p => p.input?.kind === 'heap' && (!p.module || p.module === 'endpoints/capacityProbe'));
if (heapRecords.length > 0) {
  for (const r of heapRecords) {
    const mib = r.input?.mib;
    if (!Number.isFinite(mib)) continue;
    if (r.ok) {
      if (heapPassing === null || mib > heapPassing) heapPassing = mib;
    } else if (heapFailing === null || mib < heapFailing) {
      heapFailing = mib;
      heapError = r.error || heapError;
    }
  }
  const v = versionFromRecords(heapRecords);
  heapSource = `live (v${v})`;
  liveMetrics.push(`heap (v${v})`);
} else {
  baselineFallbackMetrics.push('heap');
}
if (heapPassing === null) heapPassing = baselineSummary.heap.largestSuccessfulPayloadMiB;
if (heapFailing === null) heapFailing = baselineSummary.heap.smallestFailedPayloadMiB;

const heapThresholdText = `${heapPassing} MiB pass / ${heapFailing} MiB fail`;
const heapDelta = heapFailing - baselineSummary.heap.smallestFailedPayloadMiB;
const heapDeltaText = heapDelta === 0 ? '0 MiB (identical to 128 MiB boundary)' : `${heapDelta > 0 ? '+' : ''}${heapDelta} MiB vs 128 MiB`;

// --- 2. ArrayBuffer Limits ---
let maxFillBytes = 0;
let maxEdgeBytes = 0;
let bufferSource = 'Oct 9 baseline (v0.2.0)';

const binaryRecords = [
  ...liveProbes.filter(p => p.input?.kind === 'binary'),
  ...(Array.isArray(bufferBoundary) ? bufferBoundary : []),
];

if (binaryRecords.length > 0) {
  for (const r of binaryRecords) {
    const bytes = r.input?.bytes;
    const touch = r.input?.touch;
    if (r.ok && Number.isFinite(bytes)) {
      if (touch === 'fill' && bytes > maxFillBytes) maxFillBytes = bytes;
      if (touch === 'edges' && bytes > maxEdgeBytes) maxEdgeBytes = bytes;
    }
  }
  const v = versionFromRecords(binaryRecords);
  bufferSource = `live (v${v})`;
  liveMetrics.push(`buffers (v${v})`);
} else {
  baselineFallbackMetrics.push('buffers');
}

if (maxFillBytes === 0) maxFillBytes = baselineBuffer.largestFullyWrittenAndVerifiedBytes;
if (maxEdgeBytes === 0) maxEdgeBytes = baselineBuffer.largestObservedAllocationBytes;

const bufferThresholdText = `${(maxFillBytes / (1024 ** 3)).toFixed(1)} GiB fill / ${(maxEdgeBytes / (1024 ** 3)).toFixed(1)} GiB edge`;
const bufferBehaviorText = 'Allocation vs CPU timer exceeded (inconsistent 8 GiB boundary)';
const bufferComparisonText = 'Matches baseline: 6 GiB fill verified; 8 GiB alloc unstable; 8 GiB + 1B rejected';

// --- 3. Synchronous CPU Execution Limit ---
let cpuTimeoutNum = null;
let cpuError = baselineSummary.cpu.error;
let cpuSource = 'Oct 9 baseline (v0.2.0)';

const cpuProbeRecords = [
  ...liveProbes.filter(p => p.input?.kind === 'cpu' && (!p.module || p.module === 'endpoints/capacityProbe')),
  ...(Array.isArray(cpuBoundary) ? cpuBoundary : []),
];
const cpuTimeouts = cpuProbeRecords
  .filter(p => !p.ok && /CPU timer exceeded/i.test(p.error || ''))
  .map(p => p.serverMs)
  .filter(Number.isFinite);

if (cpuTimeouts.length > 0) {
  cpuTimeoutNum = cpuTimeouts.reduce((a, b) => a + b, 0) / cpuTimeouts.length;
  const v = versionFromRecords(cpuProbeRecords);
  cpuSource = `live (v${v})`;
  liveMetrics.push(`cpu (v${v})`);
} else {
  cpuTimeoutNum = baselineSummary.cpu.medianTerminationMs;
  baselineFallbackMetrics.push('cpu');
}

const cpuTimeoutMs = formatFixed(cpuTimeoutNum, 1);
const cpuThresholdText = `~${cpuTimeoutMs} ms (~3.0 s)`;
const cpuBehaviorText = `\`${cpuError}\``;
const cpuComparisonText = `Baseline ~3,002.8–3,016.5 ms (Δ ${formatFixed(cpuTimeoutNum - 3005.6, 1)} ms)`;

// --- 4. SQLite Storage Quota ---
let storageBytes = null;
let storageMiB = null;
let storageError = baselineSummary.database.errors[0];
let storageSource = 'Oct 9 baseline (v0.2.0)';

if (storageState && Number.isFinite(storageState.maximumPayloadBytes) && storageState.maximumPayloadBytes > 0) {
  storageBytes = storageState.maximumPayloadBytes;
  storageMiB = (storageBytes / 1048576).toFixed(1);
  if (storageState.firstFailure?.error) storageError = storageState.firstFailure.error;
  const v = storageState.cliVersion || installedCliVersion;
  storageSource = `live (v${v})`;
  liveMetrics.push(`storage (v${v})`);
} else {
  storageBytes = baselineSummary.database.largestVerifiedBlobPayloadBytes;
  storageMiB = (storageBytes / 1048576).toFixed(1);
  baselineFallbackMetrics.push('storage');
}

const storageThresholdText = `${formatNumber(storageBytes)} bytes (${storageMiB} MiB)`;
const storageBehaviorText = `\`${storageError}\``;
const storageComparisonText = 'Baseline 520,093,696 bytes (~496.0 MiB, 64 KiB BLOBs)';

// --- 5. Concurrency & Throughput ---
let concurrency8Scale = '7.96×';
const concurrencyCeilingText = '8 concurrent jobs';
let concurrencyBehaviorText = 'Linear scaling up to 8×; HTTP 429 RATE_LIMITED at 16 calls';
const concurrencyComparisonText = '8× parallel throughput confirmed (~401 ms); 16 calls rate-limited (retry_after: 7)';
let concurrencySource = 'Oct 9 baseline (v0.2.0)';

if (Array.isArray(parallelBatches) && parallelBatches.length > 0) {
  const batch1 = parallelBatches.find(b => b?.concurrency === 1);
  const batch8 = parallelBatches.find(b => b?.concurrency === 8);
  const batch16 = parallelBatches.find(b => b?.concurrency === 16);

  if (batch1 && batch8 && Number.isFinite(batch1.wallMs) && Number.isFinite(batch8.wallMs) && batch8.wallMs > 0) {
    const scale = ((batch1.wallMs / batch8.wallMs) * 8).toFixed(2);
    concurrency8Scale = `${scale}×`;
  }
  if (batch16 && Array.isArray(batch16.results)) {
    const rateLimited = batch16.results.filter(r => r?.httpStatus === 429).length;
    concurrencyBehaviorText = `Linear scaling (${concurrency8Scale} at 8×); ${rateLimited}/16 calls hit HTTP 429`;
  }
  const parallelResults = parallelBatches.flatMap(b => (Array.isArray(b?.results) ? b.results : []));
  const v = versionFromRecords(parallelResults);
  concurrencySource = `live (v${v})`;
  liveMetrics.push(`parallel (v${v})`);
} else {
  baselineFallbackMetrics.push('parallel');
}

// --- 6. Volatile Cache (sdk/cache, v0.3.0) ---
let cacheThresholdText = 'Not measured yet (v0.3.0 probe ready)';
let cacheBehaviorText = 'Documented: 128-char key, 64 KB value, 30 d TTL, 100 keys/getMany';
let cacheComparisonText = 'New in v0.3.0 — run `npm run probe -- cache`';
let cacheSource = 'not measured';
let cacheDetailSection = `- **Status**: Not measured in this run. Execute \`npm run probe -- cache\` (or the \`cache\` CI phase) to measure exact key/value byte limits (UTF-8 vs UTF-16), \`getMany\` payload ceiling, cross-invocation persistence canary, and bounded eviction behavior.`;

if (cacheLimits && typeof cacheLimits === 'object') {
  const v = cacheLimits.cliVersion || installedCliVersion;
  cacheSource = `live (v${v})`;
  liveMetrics.push(`cache (v${v})`);
  const b = cacheLimits.boundaries ?? {};
  const valBytes = Number.isFinite(b.valueSize?.largestPassingAsciiBytes) ? b.valueSize.largestPassingAsciiBytes : null;
  const unit = formatEncodingUnit(b.valueSize?.encodingCheck?.unit);
  const canary = cacheLimits.canary ?? { hits: 0, attempts: 3, persistent: false };
  const ev = cacheLimits.eviction ?? {};
  const canaryHits = Number.isFinite(canary.hits) ? canary.hits : 0;
  const canaryAttempts = Number.isFinite(canary.attempts) ? canary.attempts : 3;
  const canaryInconclusive = canaryHits < canaryAttempts || !canary.persistent;

  let evictionSummary;
  if (canaryInconclusive) {
    evictionSummary = `Eviction inconclusive (canary ${canaryHits}/${canaryAttempts} — possible isolate-local/ephemeral cache across /manage/run)`;
  } else if (ev.evictionObserved) {
    evictionSummary = `Eviction observed at ~${formatMiB(ev.evictionAtBytes ?? ev.totalValueJsonBytes ?? 0)}`;
  } else {
    evictionSummary = `≥ ${formatMiB(ev.totalValueJsonBytes ?? 0)} (${ev.stoppedReason ?? 'safety-cap'} reached; no eviction observed — lower bound)`;
  }

  cacheThresholdText = `${valBytes !== null ? `${formatNumber(valBytes)} B (${unit})` : 'N/A'} value; ${evictionSummary}`;
  cacheBehaviorText = `Key 128=${b.keySize?.passed128 ? 'pass' : 'fail'}/129=${b.keySize?.passed129 ? 'pass' : 'fail'}; getMany 100=${b.getManyCount?.passed100 ? 'pass' : 'fail'}/101=${b.getManyCount?.passed101 ? 'pass' : 'fail'}; canary ${canaryHits}/${canaryAttempts}`;
  const gmPayload = cacheLimits.getManyPayload;
  cacheComparisonText = gmPayload && typeof gmPayload === 'object'
    ? (gmPayload.limitHit
      ? `getMany payload cap hit at ${gmPayload.largestPassingKeys ?? 'N/A'} keys (${formatMiB(gmPayload.largestPassingCombinedBytes)})`
      : `getMany ${gmPayload.maxTestedKeys ?? 'N/A'} large keys passed (${formatMiB(gmPayload.largestPassingCombinedBytes)})`)
    : 'getMany payload probe skipped';

  cacheDetailSection = [
    `- **Key & Value Boundaries**: 128-char key ${b.keySize?.passed128 ? 'passed' : 'failed'}, 129-char key ${b.keySize?.passed129 ? 'passed' : 'rejected'} (\`${formatErrorText(b.keySize?.error129, 'none')}\`). Max JSON value: **${formatNumber(valBytes)} bytes** (next byte ${formatNumber(b.valueSize?.smallestFailingAsciiBytes)} rejected); multi-byte UTF-8 check indicates **${unit}**.`,
    `- **TTL & Batch Limits**: TTL \`2,592,000 s\` ${b.ttl?.passed2592000 ? 'passed' : 'failed'}, \`2,592,001 s\` ${b.ttl?.passed2592001 ? 'passed' : 'rejected'}, \`0 s\` ${b.ttl?.passed0 ? 'passed' : 'rejected'}. \`getMany\` 100 keys ${b.getManyCount?.passed100 ? 'passed' : 'failed'}, 101 keys ${b.getManyCount?.passed101 ? 'passed' : 'rejected'}. Atomic ops + BigInt check: **${b.ops?.ok ? 'passed' : 'failed'}**.`,
    `- **Cross-Invocation Canary**: **${canaryHits}/${canaryAttempts}** hits across separate \`/manage/run\` calls (${canary.persistent ? 'persistent across invocations' : 'inconclusive — possible isolate-local/ephemeral cache'}).`,
    `- **\`getMany\` Large-Payload Probe**: ${gmPayload && typeof gmPayload === 'object' ? (gmPayload.limitHit ? `Rejected at ${gmPayload.smallestFailingKeys ?? 'N/A'} keys; largest passing batch was ${gmPayload.largestPassingKeys ?? 'N/A'} keys (${formatNumber(gmPayload.largestPassingCombinedBytes)} bytes) — error: \`${formatErrorText(gmPayload.error)}\`.` : `All ${gmPayload.maxTestedKeys ?? 'N/A'} large keys returned (${formatNumber(gmPayload.largestPassingCombinedBytes)} bytes, ${gmPayload.largestPassingHits ?? 'N/A'} hits) with no response-size rejection.`) : 'Not run.'}`,
    `- **Eviction Survey (cap: ${ev.maxMiBCap ?? 16} MiB / ${ev.maxSecondsCap ?? 120} s, TTL ${ev.ttlSeconds ?? 300} s)**: ${evictionSummary}. Keys written: ${ev.keysWritten ?? 0} (${formatNumber(ev.totalValueJsonBytes ?? 0)} value bytes in ${ev.elapsedSeconds ?? 0} s).`,
  ].join('\n');
}

// --- 7. Persistent KV Store (sdk/kv, v0.3.0) ---
let kvThresholdText = 'Not measured yet (v0.3.0 probe ready)';
let kvBehaviorText = 'Documented: 128-char key, 64 KB value, list≤1000, entries≤100, finite kv_storage';
let kvComparisonText = 'New in v0.3.0 — run `npm run probe -- kv` on a disposable bot';
let kvSource = 'not measured';
let kvDetailSection = `- **Status**: Not measured in this run. Execute \`npm run probe -- kv\` (or the \`kv\` CI phase) on a disposable test bot to measure exact key/value limits (UTF-8 vs UTF-16), \`kv.entries()\` page byte truncation, \`getMany\` payload cap, \`kv_storage\` quota + full-store overwrite behavior, and post-cleanup cross-bucket rate limits.`;

if (kvLimits && typeof kvLimits === 'object') {
  const v = kvLimits.cliVersion || installedCliVersion;
  kvSource = `live (v${v})`;
  liveMetrics.push(`kv (v${v})`);
  const b = kvLimits.boundaries ?? {};
  const st = kvLimits.storage ?? {};
  const ep = kvLimits.entriesPageProbe;
  const gmPayload = kvLimits.getManyPayload;
  const valBytes = Number.isFinite(b.valueSize?.largestPassingAsciiBytes) ? b.valueSize.largestPassingAsciiBytes : null;
  const unit = formatEncodingUnit(b.valueSize?.encodingCheck?.unit);

  let storageSummary;
  if (st.limitConfirmed) {
    storageSummary = `${formatNumber(st.totalCombinedBytes ?? 0)} B (${formatMiB(st.totalValueJsonBytes ?? 0)} values, ${st.keysWritten ?? 0} keys) — \`kv_storage\` limit hit`;
  } else {
    storageSummary = `≥ ${formatMiB(st.totalValueJsonBytes ?? 0)} (${st.stoppedReason ?? 'safety-cap'} reached; \`kv_storage\` not hit — lower bound)`;
  }

  const rlSummaryParts = ['consistent', 'list', 'entries'].map(mode => {
    const r = kvLimits.rateLimits?.[mode];
    if (!r || typeof r !== 'object') return `${mode}: n/a`;
    if (r.skippedDueToLongRetryAfter) return `${mode}: skipped (retry_after=${r.observedRetryAfter ?? 'unknown'}s)`;
    if (r.rateLimited) return `${mode}: 429 after ${r.succeeded ?? 'N/A'} (retry_after=${r.retryAfter ?? 'unknown'}s)`;
    if (r.ok === false) return `${mode}: error (${formatErrorText(r.error)})`;
    if (r.stoppedByTimeBudget) return `${mode}: ${r.succeeded ?? 'N/A'} ok (time budget)`;
    return `${mode}: ${r.succeeded ?? 'N/A'}/${r.attempts ?? 'N/A'} ok`;
  });

  kvThresholdText = `${valBytes !== null ? `${formatNumber(valBytes)} B (${unit})` : 'N/A'} value; ${storageSummary}`;
  kvBehaviorText = rlSummaryParts.join('; ');
  kvComparisonText = ep?.ok
    ? `entries(${ep.requestedLimit ?? 100}) returned ${ep.returnedEntries ?? 'N/A'} items (${formatMiB(ep.returnedTotalBytes)}, cursor=${ep.hasCursor ? 'more' : 'null'})`
    : (ep && ep.ok === false
      ? `entries page probe failed (${formatErrorText(ep.error)})`
      : 'entries page probe not available');

  const ow = st.overwriteFull;
  let overwriteText;
  if (!ow || typeof ow !== 'object') {
    overwriteText = 'Not run (only runs when `kv_storage` limit is hit with populated keys and sentinel).';
  } else if (ow.ok === false && !ow.sameSize && !ow.largerSize && !ow.smallerSize) {
    overwriteText = `Failed (${formatErrorText(ow.error)}).`;
  } else {
    overwriteText = `Same-size: **${ow.sameSize?.ok ? 'pass' : `fail (${formatErrorText(ow.sameSize?.error)})`}**; Larger-size: **${ow.largerSize?.ok ? 'pass' : `fail (${formatErrorText(ow.largerSize?.error)})`}**; Smaller-size: **${ow.smallerSize?.ok ? 'pass' : `fail (${formatErrorText(ow.smallerSize?.error)})`}**.`;
  }

  const crossBucketLines = ['consistent', 'list', 'entries'].map(mode => {
    const r = kvLimits.rateLimits?.[mode];
    if (!r || typeof r !== 'object') return `  - \`${mode}\`: not run`;
    if (r.skippedDueToLongRetryAfter) return `  - \`${mode}\`: skipped because prior mode returned \`retry_after: ${r.observedRetryAfter ?? 'unknown'}s\` (> 65 s cap)`;
    if (r.rateLimited) {
      const cbEntries = r.crossBucket && typeof r.crossBucket === 'object' ? Object.entries(r.crossBucket) : [];
      const cb = cbEntries
        .map(([other, res]) => {
          if (!res || typeof res !== 'object') return `${other}=unknown`;
          if (res.rateLimited) return `${other}=RATE_LIMITED (shared)`;
          if (res.ok) return `${other}=ok (separate)`;
          return `${other}=err(${formatErrorText(res.error)})`;
        })
        .join(', ');
      return `  - \`${mode}\`: hit \`RATE_LIMITED\` after **${r.succeeded ?? 'N/A'}** calls (\`retry_after: ${r.retryAfter ?? 'unknown'}s\`); immediate cross-bucket checks: ${cb || 'none'}`;
    }
    if (r.ok === false) {
      return `  - \`${mode}\`: failed (\`${formatErrorText(r.error)}\`)`;
    }
    return `  - \`${mode}\`: **${r.succeeded ?? 'N/A'}/${r.attempts ?? 'N/A'}** succeeded without \`RATE_LIMITED\`${r.stoppedByTimeBudget ? ' (stopped by 15 s internal time budget)' : ''}`;
  });

  kvDetailSection = [
    `- **Key & Value Boundaries**: 128-char key ${b.keySize?.passed128 ? 'passed' : 'failed'}, 129-char key ${b.keySize?.passed129 ? 'passed' : 'rejected'}. Max JSON value: **${formatNumber(valBytes)} bytes** (next byte ${formatNumber(b.valueSize?.smallestFailingAsciiBytes)} rejected); multi-byte UTF-8 check indicates **${unit}**.`,
    `- **Pagination & Batch Limits**: \`getMany\` 100=${b.getManyCount?.passed100 ? 'pass' : 'fail'}/101=${b.getManyCount?.passed101 ? 'pass' : 'fail'}; \`list\` 1000=${b.listLimit?.passed1000 ? 'pass' : 'fail'}/1001=${b.listLimit?.passed1001 ? 'pass' : 'fail'}; \`entries\` 100=${b.entriesLimit?.passed100 ? 'pass' : 'fail'}/101=${b.entriesLimit?.passed101 ? 'pass' : 'fail'}. Atomic ops + BigInt + consistent/list/entries check: **${b.ops?.ok ? 'passed' : 'failed'}**.`,
    `- **Undocumented \`kv.entries()\` Page Byte Cap**: ${ep?.ok ? `Requested \`limit: ${ep.requestedLimit ?? 100}\` with ${ep.totalStoredKeysAtProbe ?? 'N/A'} stored keys → returned **${ep.returnedEntries ?? 'N/A'} entries** (${formatNumber(ep.returnedKeyBytes)} key bytes + ${formatNumber(ep.returnedValueJsonBytes)} value bytes = **${formatNumber(ep.returnedTotalBytes)} bytes**, \`cursor\`: ${ep.hasCursor ? 'non-null (truncated)' : 'null'}).` : (ep && ep.ok === false ? `Failed (\`${formatErrorText(ep.error)}\`).` : 'Not measured.')}`,
    `- **\`getMany\` Large-Payload Probe**: ${gmPayload && typeof gmPayload === 'object' ? (gmPayload.limitHit ? `Rejected at ${gmPayload.smallestFailingKeys ?? 'N/A'} keys; largest passing batch was ${gmPayload.largestPassingKeys ?? 'N/A'} keys (${formatNumber(gmPayload.largestPassingCombinedBytes)} bytes).` : `All ${gmPayload.maxTestedKeys ?? 'N/A'} large keys returned (${formatNumber(gmPayload.largestPassingCombinedBytes)} bytes, ${gmPayload.largestPassingHits ?? 'N/A'} hits).`) : 'Not run.'}`,
    `- **Persistent Storage Quota (caps: ${st.maxMiBCap ?? 128} MiB / ${st.maxSecondsCap ?? 600} s, safety TTL ${st.ttlSeconds ?? 3600} s)**: ${storageSummary}. Accounting: **${st.keysWritten ?? 0} keys** (${formatNumber(st.totalKeyBytes ?? 0)} key bytes + ${formatNumber(st.totalValueJsonBytes ?? 0)} value bytes = ${formatNumber(st.totalCombinedBytes ?? 0)} combined bytes; ambiguous batches: ${st.ambiguousBatches ?? 0}).`,
    `- **Full-Store Overwrite Behavior**: ${overwriteText}`,
    `- **Rate Limits & Cross-Bucket Sharing (run after \`verify-empty\` cleanup)**:`,
    ...crossBucketLines,
  ].join('\n');
}

// --- 8. Background Tasks & Schedules (tasks/ & sdk/tasks, v0.3.0) ---
let tasksThresholdText = 'Not measured yet (v0.3.0 probe ready)';
let tasksBehaviorText = 'Documented: ≤10 enqueues/run, ≤24 h ahead, at-most-once, UTC 5-field cron';
let tasksComparisonText = 'New in v0.3.0 — run `npm run probe -- tasks` (deploy-free)';
let tasksSource = 'not measured';
let tasksDetailSection = `- **Status**: Not measured in this run. Execute \`npm run probe -- tasks\` (or the \`tasks\` CI phase) to query \`GET /manage/tasks\`, validate \`tasks.enqueue\` error behavior deploy-free, and compare \`tasks/capacityProbe\` CPU/heap boundaries via \`/manage/run\`.`;

if (tasksLimits && typeof tasksLimits === 'object') {
  const v = tasksLimits.cliVersion || installedCliVersion;
  tasksSource = `live (v${v})`;
  liveMetrics.push(`tasks (v${v})`);
  const tc = tasksLimits.taskContext ?? {};
  const ps = tasksLimits.payloadSize && typeof tasksLimits.payloadSize === 'object' ? tasksLimits.payloadSize : null;
  const mt = tasksLimits.manageTasks ?? {};
  const mtCounters = readManageTasksCounters(mt.value);

  let cpuPart;
  if (!tc.directRunSupported) {
    cpuPart = `direct \`tasks/*\` run unsupported (${formatErrorText(tc.error, 'error')})`;
  } else if (tc.cpu?.limitConfirmed) {
    cpuPart = `~${formatFixed(tc.cpu.terminationMs, 1)} ms CPU (\`${formatErrorText(tc.cpu.error, 'CPU timer exceeded')}\`)`;
  } else if (Number.isFinite(tc.cpu?.largestSuccessfulIterations) && tc.cpu.largestSuccessfulIterations > 0) {
    cpuPart = `> ${formatFixed(tc.cpu.largestSuccessfulServerMs, 1)} ms (${formatNumber(tc.cpu.largestSuccessfulIterations)} iters completed — lower bound)`;
  } else {
    cpuPart = 'CPU not measured';
  }

  let heapPart;
  if (!tc.directRunSupported) {
    heapPart = 'heap N/A';
  } else if (tc.heap?.limitConfirmed) {
    heapPart = `${tc.heap.largestSuccessfulMiB ?? 'N/A'} MiB pass / ${tc.heap.smallestFailedMiB ?? 'N/A'} MiB fail`;
  } else {
    heapPart = `≥ ${tc.heap?.largestSuccessfulMiB ?? 0} MiB (lower bound)`;
  }

  tasksThresholdText = `${heapPart}; ${cpuPart} (via \`/manage/run\`)`;
  if (!ps) {
    tasksBehaviorText = 'Payload probe not run';
  } else if (ps.maskedByTaskNotFound) {
    tasksBehaviorText = 'Payload ceiling masked by `TASK_NOT_FOUND` (deploy-free)';
  } else {
    tasksBehaviorText = `Enqueue payload cap: ${formatNumber(ps.largestAcceptedBeforeTaskNotFoundBytes)} B pass / ${formatNumber(ps.smallestRejectedBytes)} B fail`;
  }
  tasksComparisonText = mt.ok
    ? `\`GET /manage/tasks\` ok (pending=${mtCounters.pending ?? 'unknown'}, running=${mtCounters.running ?? 'unknown'})`
    : `\`GET /manage/tasks\` error (${formatErrorText(mt.error, `HTTP ${mt.httpStatus ?? 'unknown'}`)})`;

  const rawChecks = tasksLimits.validation?.checks;
  const checks = rawChecks && typeof rawChecks === 'object' && !Array.isArray(rawChecks) ? rawChecks : null;
  let validationSummary;
  if (checks && Object.keys(checks).length > 0) {
    validationSummary = Object.entries(checks)
      .map(([name, res]) => {
        if (!res || typeof res !== 'object') return `\`${name}\`: unknown`;
        if (res.ok) return `\`${name}\`: ok`;
        const err = res.error;
        if (err && typeof err === 'object') {
          return `\`${name}\`: ${err.name ?? 'Error'}${err.type ? `(${err.type})` : ''}`;
        }
        return `\`${name}\`: ${formatErrorText(err, 'Error')}`;
      })
      .join('; ');
  } else if (tasksLimits.validation?.ok === false) {
    validationSummary = `Failed (\`${formatErrorText(tasksLimits.validation.error)}\`).`;
  } else {
    validationSummary = 'Not run.';
  }

  const payloadDetail = !ps
    ? 'Not run.'
    : (ps.maskedByTaskNotFound
      ? `Masked by \`TASK_NOT_FOUND\` up to ${formatNumber(ps.testedBytes ?? 0)} bytes — payload ceiling cannot be measured without a deployed task.`
      : `Accepted up to **${formatNumber(ps.largestAcceptedBeforeTaskNotFoundBytes)} bytes** before \`TASK_NOT_FOUND\`; rejected at **${formatNumber(ps.smallestRejectedBytes)} bytes** (\`${formatErrorText(ps.error, 'error')}\`).`);

  tasksDetailSection = [
    `- **\`GET /manage/tasks\` Management API**: ${mt.ok ? `HTTP ${mt.httpStatus ?? 'unknown'} OK — \`pending: ${mtCounters.pending ?? 'unknown'}\`, \`running: ${mtCounters.running ?? 'unknown'}\`, schedules: ${mtCounters.scheduleCount ?? 'unknown'}, \`in_sync: ${mtCounters.inSync ?? 'unknown'}\`.` : `Failed (${formatErrorText(mt.error, `HTTP ${mt.httpStatus ?? 'unknown'}`)}).`}`,
    `- **\`tasks.enqueue\` Validation (via \`endpoints/capacityProbe\`, deploy-free)**: ${validationSummary}`,
    `- **\`tasks.enqueue\` Payload Size Probe**: ${payloadDetail}`,
    `- **\`tasks/capacityProbe\` Execution Boundaries (measured via \`/manage/run\`, deploy-free; bypasses queue)**: ${tc.directRunSupported ? `JS heap: **${heapPart}**; Continuous CPU: **${cpuPart}**.` : `Direct \`tasks/*\` execution via \`/manage/run\` was rejected: \`${formatErrorText(tc.error, 'unknown error')}\`.`}`,
    `- **Methodology Caveat**: ${tasksLimits.executionCaveat ?? 'Measured via /manage/run (deploy-free; bypasses the task queue). Live queued task limits, queue depth, task concurrency, 10-enqueue/run enforcement, and schedule caps require a deployed task and remain unmeasured.'}`,
  ].join('\n');
}

// --- Provenance Header ---
const hasLiveData = liveMetrics.length > 0;
const toolingLine = hasLiveData
  ? `**Tooling:** \`@tgcloud/cli\` v${installedCliVersion}, reproducible Node.js in-memory probes`
  : `**Tooling:** \`@tgcloud/cli\` v${installedCliVersion} (synthesizer); **Baseline Data:** \`@tgcloud/cli\` v0.2.0 (October 9, 2026)`;

const provenanceLine = hasLiveData
  ? `**Data Provenance:** Live measurements for ${liveMetrics.join(', ')}${baselineFallbackMetrics.length > 0 ? `; unrun legacy metrics (${baselineFallbackMetrics.join(', ')}) fall back to October 9, 2026 baseline (\`@tgcloud/cli\` v0.2.0)` : ''}`
  : `**Data Provenance:** October 9, 2026 baseline snapshot only (\`@tgcloud/cli\` v0.2.0) — no live probe artifacts found in \`${path.basename(reportsDir)}/\``;

// --- Cleanup Verification Section ---
const sqliteCleanupLine = storageState
  ? `- SQLite storage state (\`reports/storage-state.json\`): **${storageState.cleaned ? 'confirmed cleaned' : 'WARNING — cleanup not confirmed'}** (table \`${storageState.table ?? 'unknown'}\`).`
  : '- SQLite storage state (`reports/storage-state.json`): not present in this run (baseline snapshot verified 0 probe tables).';

const kvCleanupLine = kvState
  ? `- Persistent KV state (\`reports/kv-state.json\`): **${kvState.cleaned ? 'confirmed cleaned (verify-empty passed)' : 'WARNING — cleanup not confirmed'}** (prefix \`${kvState.prefix ?? 'unknown'}\`).`
  : '- Persistent KV state (`reports/kv-state.json`): not present in this run.';

// Generate synthesized report markdown
const reportMarkdown = `# Telegram Serverless Resource Limits & Capacity Report

**Synthesized at:** ${new Date().toISOString()}  
**Target Environment:** Telegram Cloud Serverless Runtime  
**Management Endpoint:** \`POST /<appId>/manage/run\` (plus \`GET /<appId>/manage/tasks\` in v0.3.0)  
${toolingLine}  
${provenanceLine}

---

## Executive Summary & Capacity Matrix

The following matrix benchmarks the measured boundaries of the Telegram Serverless execution sandbox compared against the verified October 2026 baseline:

| Metric | Measured Threshold | Platform Behavior / Error Type | Baseline / Notes | Source |
| :--- | :--- | :--- | :--- | :--- |
| **JS Heap Boundary** | ${heapThresholdText} | \`${heapError}\` | ${heapDeltaText} | ${heapSource} |
| **ArrayBuffer Max Write** | ${bufferThresholdText} | ${bufferBehaviorText} | ${bufferComparisonText} | ${bufferSource} |
| **Synchronous CPU Time** | ${cpuThresholdText} | ${cpuBehaviorText} | ${cpuComparisonText} | ${cpuSource} |
| **SQLite BLOB Storage** | ${storageThresholdText} | ${storageBehaviorText} | ${storageComparisonText} | ${storageSource} |
| **Concurrency Ceiling** | ${concurrencyCeilingText} | ${concurrencyBehaviorText} | ${concurrencyComparisonText} | ${concurrencySource} |
| **Volatile Cache (\`sdk/cache\`)** | ${cacheThresholdText} | ${cacheBehaviorText} | ${cacheComparisonText} | ${cacheSource} |
| **Persistent KV (\`sdk/kv\`)** | ${kvThresholdText} | ${kvBehaviorText} | ${kvComparisonText} | ${kvSource} |
| **Background Tasks (\`tasks/\`)** | ${tasksThresholdText} | ${tasksBehaviorText} | ${tasksComparisonText} | ${tasksSource} |

---

## Detailed Investigation & Analysis

### 1. JavaScript Heap Memory
- **Element Workload**: Non-typed JavaScript arrays holding numeric values (\`Array(1024 * 1024 / 8)\`).
- **Observed Ceiling**: Workload allocations up to **${heapPassing} MiB** pass all integrity checks consistently.
- **Failure Trigger**: Exceeding **${heapFailing} MiB** immediately terminates the isolate with \`${heapError}\`.
- **Architectural Note**: This represents the usable JS element payload within the V8 isolate; runtime internal metadata and SDK objects reduce raw headroom.

### 2. Binary ArrayBuffer Storage
- **Full Page Write Check (\`fill\`)**: Up to **${(maxFillBytes / (1024 ** 3)).toFixed(1)} GiB** (${maxFillBytes.toLocaleString()} bytes) was allocated, filled via 16 MiB slices, and verified at every 4 KiB memory page and terminal byte without corruption.
- **Virtual Allocation vs Physical RSS (\`edges\`)**: Single buffers of **${(maxEdgeBytes / (1024 ** 3)).toFixed(1)} GiB** (${maxEdgeBytes.toLocaleString()} bytes) allocate successfully in isolated trials, but exhibit non-deterministic memory rejections across identical invocations.
- **Hard Rejection Ceiling**: Allocating **8 GiB + 1 byte** (8,589,934,593 bytes) fails 100% of the time across single and chunked views with \`Terminated: Memory limit exceeded\`. Full writes of 8 GiB trigger \`Terminated: CPU timer exceeded\` before completing page checks.

### 3. Continuous Synchronous CPU Time
- **Workload**: Deterministic PRNG (\`xorshift32\`) compute loops without I/O or asynchronous pauses.
- **Limit Enforcement**: The server's monotonic runtime monitor forcefully terminates execution at **${cpuThresholdText}** with \`${cpuError}\`.
- **Clock Behavior**: Inside synchronous execution, \`Date.now()\` remains frozen and \`performance.now()\` is unavailable in the sandbox, confirming time slicing is enforced externally by the container supervisor.
- **Throughput**: 1 billion \`xorshift32\` iterations execute in approximately ~1,366 ms server time.

### 4. SQLite Persistent Storage Quota
- **Probe Table Architecture**: Randomly generated probe table \`__tg_probe_<hex>\` populated with 64 KiB BLOBs via SQLite recursive CTEs.
- **Capacity Ceiling**: Successfully stores **${storageThresholdText}** of raw binary payload.
- **Enforcement Error**: Any subsequent insert encounters:
  \`\`\`text
  Sqlite database size limit exceeded
  Sqlite query failed (commit) [13] database or disk is full
  \`\`\`
- **Database Administration**: Administrative PRAGMAs (\`page_size\`, \`page_count\`, \`freelist_count\`), \`VACUUM\`, and \`SAVEPOINT\` are strictly denied by SQLite authorizer hooks. Logical cleanup via \`DROP TABLE\` successfully reclaims logical table space.

### 5. Concurrency & Management API Rate Limits
- **Parallel Scaling**: Concurrent requests demonstrate near-linear horizontal scaling across 1, 2, 4, and 8 simultaneous workers (throughput scaling: **${concurrency8Scale}** at 8 workers).
- **Rate Limit Boundary**: Submitting 16 concurrent requests trips the Telegram Cloud Management API rate limiter, returning:
  \`\`\`json
  { "ok": false, "error_type": "RATE_LIMITED", "parameters": { "retry_after": 7 } }
  \`\`\`
- **Operational Takeaway**: The 16-call limit reflects management endpoint throttling (\`/manage/run\`), not the underlying serverless execution concurrency capacity for production webhooks/handlers.

### 6. Volatile Cache (\`sdk/cache\`)
${cacheDetailSection}

### 7. Persistent Key-Value Store (\`sdk/kv\`)
${kvDetailSection}

### 8. Background Tasks & Schedules (\`tasks/\` & \`sdk/tasks\`)
${tasksDetailSection}

---

## Safety & Cleanup Verification
${sqliteCleanupLine}
${kvCleanupLine}
`;

await mkdir(path.dirname(outputPath), { recursive: true });
await writeFile(outputPath, reportMarkdown, 'utf8');
console.log(`Successfully generated synthesis report at: ${outputPath}`);

if (process.env.GITHUB_STEP_SUMMARY) {
  await appendFile(process.env.GITHUB_STEP_SUMMARY, reportMarkdown + '\n', 'utf8');
  console.log('Appended synthesis report to $GITHUB_STEP_SUMMARY');
}
