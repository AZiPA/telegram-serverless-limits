import { mkdir, readFile, writeFile, appendFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { getInstalledCliVersion } from './cli-version.mjs';

const KiB = 1024;
const MiB = 1024 ** 2;
const GiB = 1024 ** 3;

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
  return Number.isFinite(bytes) ? `${(bytes / MiB).toFixed(1)} MiB` : 'N/A';
}

function formatBytesHuman(bytes) {
  if (!Number.isFinite(bytes)) return 'N/A';
  if (bytes >= GiB) {
    if (bytes === 8 * GiB + 1) return '8 GiB + 1 B';
    const gib = bytes / GiB;
    return `${Number.isInteger(gib) ? gib.toFixed(1) : gib.toFixed(2)} GiB`;
  }
  if (bytes >= MiB) return `${(bytes / MiB).toFixed(1)} MiB`;
  if (bytes >= KiB) return `${(bytes / KiB).toFixed(1)} KiB`;
  return `${bytes.toLocaleString()} B`;
}

function normalizeHumanBytes(str) {
  return String(str)
    .replace(/(\.\d*?[1-9])0+(?=\s)/, '$1')
    .replace(/\.0+(?=\s)/, '');
}

function formatBytePair(passBytes, failBytes, { passFallback = 'N/A', failFallback = 'N/A' } = {}) {
  const passFinite = Number.isFinite(passBytes);
  const failFinite = Number.isFinite(failBytes);
  if (!passFinite || !failFinite) {
    return {
      pass: passFinite ? formatBytesHuman(passBytes) : passFallback,
      fail: failFinite ? formatBytesHuman(failBytes) : failFallback,
      promoted: false,
      unit: null,
    };
  }

  const hPass = formatBytesHuman(passBytes);
  const hFail = formatBytesHuman(failBytes);
  if (passBytes === failBytes || normalizeHumanBytes(hPass) !== normalizeHumanBytes(hFail)) {
    return { pass: hPass, fail: hFail, promoted: false, unit: null };
  }

  if (passBytes >= GiB && failBytes >= GiB && passBytes % MiB === 0 && failBytes % MiB === 0) {
    return {
      pass: `${formatNumber(passBytes / MiB)} MiB`,
      fail: `${formatNumber(failBytes / MiB)} MiB`,
      promoted: true,
      unit: 'MiB',
    };
  }
  if (passBytes % KiB === 0 && failBytes % KiB === 0) {
    return {
      pass: `${formatNumber(passBytes / KiB)} KiB`,
      fail: `${formatNumber(failBytes / KiB)} KiB`,
      promoted: true,
      unit: 'KiB',
    };
  }
  return {
    pass: `${formatNumber(passBytes)} B`,
    fail: `${formatNumber(failBytes)} B`,
    promoted: true,
    unit: 'B',
  };
}

function isExactBytesLabel(label) {
  return typeof label === 'string' && /^[\d,]+ B$/.test(label);
}

function formatDetailBytes(bytes, label) {
  if (!Number.isFinite(bytes)) return `**${label}**`;
  if (isExactBytesLabel(label)) return `**${label}**`;
  return `**${label}** (${formatNumber(bytes)} bytes)`;
}

function formatBytesInline(bytes, label) {
  if (!Number.isFinite(bytes)) return String(label);
  if (isExactBytesLabel(label)) return label;
  return `${label}, ${formatNumber(bytes)} bytes`;
}

function formatStrideLabel(strideBytes) {
  const bytes = Number.isFinite(strideBytes) && strideBytes > 0 ? strideBytes : 4096;
  if (bytes % MiB === 0) return `${formatNumber(bytes / MiB)} MiB`;
  if (bytes % KiB === 0) return `${formatNumber(bytes / KiB)} KiB`;
  return `${formatNumber(bytes)} B`;
}

function formatHttpStatusCounts(counts) {
  if (!counts || typeof counts !== 'object' || Array.isArray(counts)) return '';
  const parts = [];
  for (const [rawKey, rawVal] of Object.entries(counts)) {
    const count = Number(rawVal);
    if (!Number.isFinite(count)) continue;
    const key = String(rawKey).trim();
    if (!key) continue;
    const httpMatch = /^http_(\d+)$/i.exec(key);
    let label;
    if (httpMatch) {
      label = `HTTP ${httpMatch[1]}`;
    } else if (/^\d+$/.test(key)) {
      label = `HTTP ${key}`;
    } else {
      label = key.replace(/_/g, ' ');
    }
    parts.push(`${label}: ${formatNumber(count)}`);
  }
  return parts.join(', ');
}

function formatMsOrSec(ms) {
  if (!Number.isFinite(ms)) return 'N/A';
  if (ms >= 1000) return `${formatFixed(ms / 1000, 1)} s`;
  return `${formatFixed(ms, 1)} ms`;
}

function formatMsWindow(lowMs, highMs) {
  const hasLow = Number.isFinite(lowMs);
  const hasHigh = Number.isFinite(highMs);
  if (hasLow && hasHigh) return `~${formatMsOrSec(lowMs)}–${formatMsOrSec(highMs)}`;
  if (hasHigh) return `≤ ${formatMsOrSec(highMs)}`;
  if (hasLow) return `≥ ${formatMsOrSec(lowMs)}`;
  return 'N/A';
}

function dedupeProbeRecords(records) {
  const seen = new Set();
  const out = [];
  for (const r of records) {
    if (!r || typeof r !== 'object') continue;
    const key = r.at
      ? `${r.at}|${r.module ?? ''}|${JSON.stringify(r.input ?? null)}`
      : null;
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    out.push(r);
  }
  return out;
}

function formatNumber(value) {
  return Number.isFinite(value) ? value.toLocaleString() : 'N/A';
}

function formatFixed(value, digits = 1) {
  return Number.isFinite(value) ? value.toFixed(digits) : 'N/A';
}

function median(values) {
  const nums = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (nums.length === 0) return null;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 === 0 ? (nums[mid - 1] + nums[mid]) / 2 : nums[mid];
}

function formatErrorText(err, fallback = 'unknown') {
  if (err == null) return fallback;
  if (typeof err === 'string') return err || fallback;
  if (typeof err === 'object') {
    if (err.error && typeof err.error === 'object' && !err.type && !err.errorType && !err.message && !err.description) {
      return formatErrorText(err.error, fallback);
    }
    const type = (typeof err.type === 'string' && err.type)
      ? err.type
      : ((typeof err.errorType === 'string' && err.errorType) ? err.errorType : null);
    const rawDesc = typeof err.description === 'string' && err.description ? err.description : null;
    const rawMsg = typeof err.message === 'string' && err.message ? err.message : null;
    const rawErr = typeof err.error === 'string' && err.error ? err.error : null;
    const name = typeof err.name === 'string' && err.name ? err.name : null;
    const httpFallback = Number.isFinite(err.httpStatus) ? `HTTP ${err.httpStatus}` : null;
    const detail = rawDesc ?? rawMsg ?? rawErr ?? httpFallback;
    const timeSec = Number.isFinite(err.parameters?.time)
      ? err.parameters.time
      : (Number.isFinite(err.serverMs) ? err.serverMs / 1000 : null);
    const timeSuffix = timeSec !== null ? ` (${timeSec.toFixed(3)} s)` : '';

    let base = null;
    if (type && detail && detail !== type) {
      base = detail.includes(`[${type}]`) ? detail : `${type}: ${detail}`;
    } else {
      base = type ?? detail ?? name;
    }
    if (base) return `${base}${timeSuffix}`;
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

function formatOpLimitSummary(opLimits) {
  if (!opLimits || typeof opLimits !== 'object') return null;
  const parts = ['get', 'set'].map((op) => {
    const r = opLimits[op];
    if (!r || typeof r !== 'object') return `\`${op}\`: n/a`;
    if (r.rateLimited) return `\`${op}\`: RATE_LIMITED after ${formatNumber(r.succeeded)} (retry_after=${r.retryAfter ?? 'unknown'}s)`;
    if (r.limitExceeded) return `\`${op}\`: LIMIT_EXCEEDED after ${formatNumber(r.succeeded)} (\`${formatErrorText(r.error)}\`)`;
    if (r.ok === false) return `\`${op}\`: failed after ${formatNumber(r.succeeded)} (\`${formatErrorText(r.error)}\`)`;
    const note = r.stoppedByFrozenClock
      ? 'frozen-clock safety cap'
      : (r.stoppedByTimeBudget ? `${formatFixed((r.budgetMs ?? 1800) / 1000, 1)} s budget` : 'max ops reached');
    return `\`${op}\`: ${formatNumber(r.succeeded)}/${formatNumber(r.attempted)} ok (${note})`;
  });
  return parts.join('; ');
}

function formatSizeBoundary(b, label = 'bytes') {
  if (!b || typeof b !== 'object') return 'not measured';
  if (b.limitConfirmed) {
    const hasPass = Number.isFinite(b.largestPassingBytes);
    const hasFail = Number.isFinite(b.smallestFailingBytes);
    const pair = formatBytePair(
      hasPass ? b.largestPassingBytes : 0,
      hasFail ? b.smallestFailingBytes : null,
      { passFallback: '0 B', failFallback: 'N/A' },
    );
    const passText = formatDetailBytes(hasPass ? b.largestPassingBytes : 0, pair.pass);
    const failText = formatDetailBytes(hasFail ? b.smallestFailingBytes : null, pair.fail);
    const reason = b.wallTimerExceeded
      ? 'Wall timer exceeded'
      : (b.error ? formatErrorText(b.error) : `HTTP ${b.failHttpStatus ?? 'error'}`);
    return `${passText} pass / ${failText} fail (\`${reason}\`)`;
  }
  if (Number.isFinite(b.largestPassingBytes)) {
    const human = formatBytesHuman(b.largestPassingBytes);
    return `≥ ${formatDetailBytes(b.largestPassingBytes, human)} (no ${label} cap hit at tested maximum)`;
  }
  return 'N/A';
}

const liveProbes = await loadJsonl(path.join(reportsDir, 'probes.jsonl'));
const cpuBoundary = await loadJson(path.join(reportsDir, 'cpu-boundary.json'));
const parallelBatches = await loadJson(path.join(reportsDir, 'parallel.json'));
const manageRateLimit = await loadJson(path.join(reportsDir, 'manage-ratelimit.json'));
const storageState = await loadJson(path.join(reportsDir, 'storage-state.json'));
const sqliteLimits = await loadJson(path.join(reportsDir, 'sqlite-limits.json'));
const bufferBoundary = await loadJson(path.join(reportsDir, 'buffer-boundary.json'));
const bufferLimits = await loadJson(path.join(reportsDir, 'buffer-limits.json'));
const cacheLimits = await loadJson(path.join(reportsDir, 'cache-limits.json'));
const kvLimits = await loadJson(path.join(reportsDir, 'kv-limits.json'));
const kvState = await loadJson(path.join(reportsDir, 'kv-state.json'));
const tasksLimits = await loadJson(path.join(reportsDir, 'tasks-limits.json'));
const sandboxLimits = await loadJson(path.join(reportsDir, 'sandbox-limits.json'));
const deployedLimits = await loadJson(path.join(reportsDir, 'deployed-limits.json'));
const deployedState = await loadJson(path.join(reportsDir, 'deployed-state.json'));

const DEPLOYED_PROBE_KINDS = new Set([
  'tasks-deployed',
  'manage-deploy',
  'manage-static-prepare',
  'manage-static-blob',
  'manage-get',
]);
const DEPLOYED_ENDPOINTS = new Set([
  '/manage/deploy',
  '/manage/static/prepare',
  '/manage/static/blob',
  '/manage/get',
]);
const deployedPrefixes = new Set(
  [deployedLimits?.prefix, deployedState?.kvPrefix].filter(p => typeof p === 'string' && p.length > 0),
);

function isDeployedProbeRecord(r) {
  if (!r || typeof r !== 'object') return false;
  if (r.phase === 'deployed') return true;
  if (typeof r.module === 'string' && r.module === 'tasks/probeWorker') return true;
  if (
    typeof r.endpoint === 'string' &&
    (DEPLOYED_ENDPOINTS.has(r.endpoint) || r.endpoint.startsWith('/manage/static'))
  ) {
    return true;
  }
  const kind = r.input?.kind;
  if (typeof kind === 'string' && DEPLOYED_PROBE_KINDS.has(kind)) return true;
  const prefix = r.input?.prefix;
  if (typeof prefix === 'string' && deployedPrefixes.has(prefix)) return true;
  return false;
}

const deployFreeProbes = liveProbes.filter(r => !isDeployedProbeRecord(r));

const liveMetrics = [];
const baselineFallbackMetrics = [];

// --- 1. JS Heap Analysis ---
let heapPassing = null;
let heapFailing = null;
let heapError = baselineSummary.heap.error;
let heapSource = 'Oct 9 baseline (v0.2.0)';

const heapRecords = deployFreeProbes.filter(p => p.input?.kind === 'heap' && (!p.module || p.module === 'endpoints/capacityProbe'));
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

// --- 2. Binary ArrayBuffer & WebAssembly.Memory Limits ---
const chunkBufferRecords = deployFreeProbes.filter(p => p.input?.kind === 'buffer' && (!p.module || p.module === 'endpoints/capacityProbe'));
const binaryRecords = dedupeProbeRecords([
  ...deployFreeProbes.filter(p => p.input?.kind === 'binary'),
  ...(Array.isArray(bufferBoundary) ? bufferBoundary : []),
]);
const wasmRecords = deployFreeProbes.filter(p => p.input?.kind === 'wasm-memory');

let chunkPassMiB = null;
let chunkFailMiB = null;
let chunkError = null;
for (const r of chunkBufferRecords) {
  const mib = r.input?.mib;
  if (!Number.isFinite(mib)) continue;
  if (r.ok) {
    if (chunkPassMiB === null || mib > chunkPassMiB) chunkPassMiB = mib;
  } else if (chunkFailMiB === null || mib < chunkFailMiB) {
    chunkFailMiB = mib;
    chunkError = r.error || chunkError;
  }
}

const hasLiveBufferData = Boolean(
  (bufferLimits && typeof bufferLimits === 'object') ||
  binaryRecords.length > 0 ||
  chunkBufferRecords.length > 0 ||
  wasmRecords.length > 0,
);

let bufferSource = 'Oct 9 baseline (v0.2.0)';
let bufferThresholdText;
let bufferBehaviorText;
let bufferComparisonText;
let bufferDetailSection;

if (hasLiveBufferData) {
  const v = bufferLimits?.cliVersion || versionFromRecords([...binaryRecords, ...chunkBufferRecords, ...wasmRecords]);
  bufferSource = `live (v${v})`;
  liveMetrics.push(`buffers (v${v})`);

  if (bufferLimits && typeof bufferLimits === 'object') {
    const fill = bufferLimits.arrayBuffer?.fill ?? {};
    const edges = bufferLimits.arrayBuffer?.edges ?? {};
    const wasm = bufferLimits.wasmMemory ?? {};
    const fillPair = formatBytePair(fill.largestPassingBytes, fill.smallestFailingBytes);
    const edgePair = formatBytePair(edges.largestPassingBytes, edges.smallestFailingBytes);
    const wasmPair = formatBytePair(wasm.largestPassingBytes, wasm.smallestFailingBytes);
    const pc = wasm.physicalCommit && typeof wasm.physicalCommit === 'object' ? wasm.physicalCommit : null;

    let wasmText;
    if (wasm.available === false) {
      wasmText = 'Wasm unavailable';
    } else if (pc) {
      const virtualText = wasm.limitConfirmed
        ? `Wasm ${formatNumber(wasm.largestPassingPages)} pages (${wasmPair.pass}) reserve pass / ${formatNumber(wasm.smallestFailingPages)} fail`
        : `Wasm ≥ ${formatNumber(wasm.largestPassingPages)} pages (${formatBytesHuman(wasm.largestPassingBytes)}) reserve`;
      let commitText;
      if (pc.limitConfirmed) {
        const pcPair = formatBytePair(pc.largestPassingBytes, pc.smallestFailingBytes);
        commitText = `commit ${formatNumber(pc.largestPassingPages)} pages (${pcPair.pass}) pass / ${formatNumber(pc.smallestFailingPages)} (${pcPair.fail}) fail`;
      } else if (pc.stoppedByCpuTimer || pc.failureClass === 'cpu_timer_exceeded') {
        commitText = `commit ≥ ${formatNumber(pc.largestPassingPages)} pages (${formatBytesHuman(pc.largestPassingBytes)}, stopped by CPU timer at ${formatNumber(pc.smallestFailingPages)} pages)`;
      } else if (Number.isFinite(pc.smallestFailingPages)) {
        commitText = `commit ≥ ${formatNumber(pc.largestPassingPages)} pages (${formatBytesHuman(pc.largestPassingBytes)}, ${pc.failureClass ?? 'error'} at ${formatNumber(pc.smallestFailingPages)} pages)`;
      } else if (Number.isFinite(pc.largestPassingPages)) {
        commitText = `commit ≥ ${formatNumber(pc.largestPassingPages)} pages (${formatBytesHuman(pc.largestPassingBytes)})`;
      } else {
        commitText = `commit 0 passing (${pc.failureClass ?? 'error'})`;
      }
      wasmText = `${virtualText}; ${commitText}`;
    } else {
      wasmText = wasm.limitConfirmed
        ? `Wasm ${formatNumber(wasm.largestPassingPages)} pages (${wasmPair.pass}) pass / ${formatNumber(wasm.smallestFailingPages)} fail`
        : `Wasm ≥ ${formatNumber(wasm.largestPassingPages)} pages (${formatBytesHuman(wasm.largestPassingBytes)})`;
    }

    const abSummary = fillPair.fail === edgePair.fail
      ? `${fillPair.pass} fill / ${edgePair.pass} edge pass (${fillPair.fail} fail)`
      : `fill ${fillPair.pass} pass / ${fillPair.fail} fail; edge ${edgePair.pass} pass / ${edgePair.fail} fail`;
    bufferThresholdText = `${abSummary}; ${wasmText}`;
    const errText = formatErrorText(fill.error ?? edges.error ?? pc?.error ?? wasm.error, 'Memory limit exceeded');
    bufferBehaviorText = `\`${errText}\``;
    bufferComparisonText = 'Oct 9 baseline was 6.0 GiB fill / 8.0 GiB edge';

    const lines = [
      `- **Full Page Write Check (\`ArrayBuffer\` \`fill\`)**: Largest passing allocation ${formatDetailBytes(fill.largestPassingBytes, fillPair.pass)}; smallest failing ${formatDetailBytes(fill.smallestFailingBytes, fillPair.fail)} — error: \`${formatErrorText(fill.error, 'none')}\`.`,
      `- **Virtual Reservation Check (\`ArrayBuffer\` \`edges\`)**: Largest passing allocation ${formatDetailBytes(edges.largestPassingBytes, edgePair.pass)}; smallest failing ${formatDetailBytes(edges.smallestFailingBytes, edgePair.fail)} — error: \`${formatErrorText(edges.error, 'none')}\`.`,
    ];
    if (fill.chunked1MiB?.atLow || fill.minimalRuntime?.atLow) {
      lines.push(
        `- **Layout & SDK Overhead Cross-Check (\`fill\`)**: 1 MiB chunked at low=${fill.chunked1MiB?.atLow?.ok ? 'pass' : 'fail'}/high=${fill.chunked1MiB?.atHigh?.ok ? 'pass' : 'fail'}; minimal no-SDK runtime at low=${fill.minimalRuntime?.atLow?.ok ? 'pass' : 'fail'}/high=${fill.minimalRuntime?.atHigh?.ok ? 'pass' : 'fail'}.`,
      );
    }
    if (chunkPassMiB !== null || chunkFailMiB !== null) {
      lines.push(
        `- **Chunked \`Uint8Array\` (` + '`kind: buffer`' + `)**: **${chunkPassMiB ?? 'N/A'} MiB** pass / **${chunkFailMiB ?? 'N/A'} MiB** fail (\`${chunkError ?? 'Terminated: Memory limit exceeded'}\`).`,
      );
    }
    if (wasm && typeof wasm === 'object') {
      if (wasm.available === false) {
        lines.push('- **`WebAssembly.Memory` (64 KiB pages)**: Unavailable in sandbox.');
      } else {
        const formatBoundedCheck = (label, check) => {
          if (!check || typeof check !== 'object') return `${label}=not run`;
          const pagesNote = Number.isFinite(check.pages) ? ` (${formatNumber(check.pages)} pages)` : '';
          return `${label}${pagesNote}=${check.ok ? 'pass' : `fail${check.error ? ` (\`${formatErrorText(check.error)}\`)` : ''}`}`;
        };
        const virtualSpan = wasm.limitConfirmed
          ? `Largest passing **${formatNumber(wasm.largestPassingPages)} pages** (${formatBytesInline(wasm.largestPassingBytes, wasmPair.pass)}), smallest failing **${formatNumber(wasm.smallestFailingPages)} pages** (${formatBytesInline(wasm.smallestFailingBytes, wasmPair.fail)}) — error: \`${formatErrorText(wasm.error, 'none')}\``
          : `Passed up to **${formatNumber(wasm.largestPassingPages)} pages** (${formatBytesInline(wasm.largestPassingBytes, formatBytesHuman(wasm.largestPassingBytes))}) with no virtual reservation failure`;
        if (pc) {
          const growSummary = `${formatBoundedCheck('`grow()` at max', wasm.growAtLow)}; ${formatBoundedCheck('`grow()` at fail', wasm.growAtHigh)}`;
          lines.push(
            `- **\`WebAssembly.Memory\` Virtual Reservation (64 KiB pages, \`edges\` / \`grow\`)**: ${virtualSpan}. ${growSummary}.`,
          );
          const strideLabel = formatStrideLabel(pc.strideBytes);
          let commitDesc;
          if (pc.limitConfirmed) {
            const pcPair = formatBytePair(pc.largestPassingBytes, pc.smallestFailingBytes);
            commitDesc = `Confirmed physical RAM commit ceiling (\`${pc.failureClass ?? 'memory_limit'}\`): **${formatNumber(pc.largestPassingPages)} pages** (${formatBytesInline(pc.largestPassingBytes, pcPair.pass)}) pass / **${formatNumber(pc.smallestFailingPages)} pages** (${formatBytesInline(pc.smallestFailingBytes, pcPair.fail)}) fail — error: \`${formatErrorText(pc.error, 'none')}\`.`;
          } else if (pc.stoppedByCpuTimer || pc.failureClass === 'cpu_timer_exceeded') {
            const msNote = Number.isFinite(pc.lastPassingServerMs) ? `, ${formatFixed(pc.lastPassingServerMs, 1)} ms` : '';
            commitDesc = `Lower bound only (stopped by CPU timer — \`${pc.failureClass ?? 'cpu_timer_exceeded'}\`, NOT a confirmed memory limit): committed **${formatNumber(pc.largestPassingPages)} pages** (${formatBytesInline(pc.largestPassingBytes, formatBytesHuman(pc.largestPassingBytes))}${msNote}); stopped at **${formatNumber(pc.smallestFailingPages)} pages** (${formatBytesInline(pc.smallestFailingBytes, formatBytesHuman(pc.smallestFailingBytes))}) with \`${formatErrorText(pc.error, 'CPU timer exceeded')}\`.`;
          } else if (Number.isFinite(pc.smallestFailingPages)) {
            commitDesc = `Lower bound (\`${pc.failureClass ?? 'other_error'}\`): committed **${formatNumber(pc.largestPassingPages)} pages** (${formatBytesInline(pc.largestPassingBytes, formatBytesHuman(pc.largestPassingBytes))}); failed at **${formatNumber(pc.smallestFailingPages)} pages** (${formatBytesInline(pc.smallestFailingBytes, formatBytesHuman(pc.smallestFailingBytes))}) with \`${formatErrorText(pc.error, 'unknown')}\`.`;
          } else if (Number.isFinite(pc.largestPassingPages)) {
            commitDesc = `Committed all **${formatNumber(pc.largestPassingPages)} pages** (${formatBytesInline(pc.largestPassingBytes, formatBytesHuman(pc.largestPassingBytes))}) without hitting a memory or CPU limit.`;
          } else {
            commitDesc = `0 passing pages (failed at **${formatNumber(pc.smallestFailingPages)} pages**, \`${pc.failureClass ?? 'error'}\`: \`${formatErrorText(pc.error, 'unknown')}\`).`;
          }
          const fillChecks = [
            wasm.fillAtLow ? formatBoundedCheck('`fillAtLow`', wasm.fillAtLow) : '`fillAtLow`=skipped',
            wasm.fillAtHigh ? formatBoundedCheck('`fillAtHigh`', wasm.fillAtHigh) : '`fillAtHigh`=skipped (> 4,096 pages or unconfirmed)',
          ].join('; ');
          lines.push(
            `- **\`WebAssembly.Memory\` Physical RAM Commit (${strideLabel}-stride page touch, distinct from virtual reservation)**: ${commitDesc} Bounded fill cross-checks: ${fillChecks}.`,
          );
        } else {
          lines.push(
            `- **\`WebAssembly.Memory\` (64 KiB pages)**: ${virtualSpan}. Fill at max=${wasm.fillAtLow?.ok ? 'pass' : 'fail'}, \`grow()\` at max=${wasm.growAtLow?.ok ? 'pass' : 'fail'}/fail=${wasm.growAtHigh?.ok ? 'pass' : 'fail'}.`,
          );
        }
      }
    }
    lines.push('- **Baseline Delta**: Oct 9 early-access baseline permitted 6.0 GiB fill / 8.0 GiB unstable edge allocation; external binary buffers now enforce the measured ceiling above.');
    bufferDetailSection = lines.join('\n');
  } else {
    // Live binary/buffer records present without buffer-limits.json (never copy Oct 9 6–8 GiB baseline values!)
    let maxFillBytes = 0;
    let minFailedFillBytes = null;
    let maxEdgeBytes = 0;
    let minFailedEdgeBytes = null;
    let minFailedAnyBytes = null;
    let maxFailedAnyBytes = null;
    let maxFailServerMs = null;
    const binaryErrors = new Set();

    for (const r of binaryRecords) {
      const bytes = r.input?.bytes;
      const touch = r.input?.touch;
      if (!Number.isFinite(bytes)) continue;
      if (r.ok) {
        if (touch === 'fill' && bytes > maxFillBytes) maxFillBytes = bytes;
        if (touch === 'edges' && bytes > maxEdgeBytes) maxEdgeBytes = bytes;
      } else {
        if (r.error) binaryErrors.add(r.error);
        if (Number.isFinite(r.serverMs)) {
          maxFailServerMs = maxFailServerMs === null ? r.serverMs : Math.max(maxFailServerMs, r.serverMs);
        }
        if (minFailedAnyBytes === null || bytes < minFailedAnyBytes) minFailedAnyBytes = bytes;
        if (maxFailedAnyBytes === null || bytes > maxFailedAnyBytes) maxFailedAnyBytes = bytes;
        if (touch === 'fill' && (minFailedFillBytes === null || bytes < minFailedFillBytes)) minFailedFillBytes = bytes;
        if (touch === 'edges' && (minFailedEdgeBytes === null || bytes < minFailedEdgeBytes)) minFailedEdgeBytes = bytes;
      }
    }

    const primaryErr = [...binaryErrors][0] ?? chunkError ?? 'Terminated: Memory limit exceeded';
    if (maxFillBytes > 0 || maxEdgeBytes > 0) {
      const fillLabel = maxFillBytes > 0 ? `${formatBytesHuman(maxFillBytes)} fill` : `0 fill (failed ≥ ${formatBytesHuman(minFailedFillBytes)})`;
      const edgeLabel = maxEdgeBytes > 0 ? `${formatBytesHuman(maxEdgeBytes)} edge` : `0 edge (failed ≥ ${formatBytesHuman(minFailedEdgeBytes)})`;
      bufferThresholdText = `${fillLabel} / ${edgeLabel}`;
      bufferBehaviorText = `\`${primaryErr}\``;
      bufferComparisonText = 'Oct 9 baseline was 6.0 GiB fill / 8.0 GiB edge';
    } else if (chunkPassMiB !== null) {
      const failedRange = minFailedAnyBytes !== null
        ? `; tested ArrayBuffers (${formatBytesHuman(minFailedAnyBytes)}–${formatBytesHuman(maxFailedAnyBytes)}) all failed`
        : '';
      bufferThresholdText = `${chunkPassMiB} MiB pass / ${chunkFailMiB ?? 'N/A'} MiB fail (1 MiB Uint8Array chunks)${failedRange}`;
      bufferBehaviorText = `\`${primaryErr}\`${maxFailServerMs !== null ? ` (< ${Math.ceil(maxFailServerMs)} ms)` : ''}`;
      bufferComparisonText = 'Baseline was 6.0 GiB fill / 8.0 GiB edge — large ArrayBuffers now rejected immediately';
    } else {
      bufferThresholdText = `0 passing (all tested ≥ ${formatBytesHuman(minFailedAnyBytes)} failed)`;
      bufferBehaviorText = `\`${primaryErr}\`${maxFailServerMs !== null ? ` (< ${Math.ceil(maxFailServerMs)} ms)` : ''}`;
      bufferComparisonText = 'Baseline was 6.0 GiB fill / 8.0 GiB edge — run `node experiments/buffer-limit.mjs discover`';
    }

    const detailLines = [];
    if (chunkPassMiB !== null || chunkFailMiB !== null) {
      detailLines.push(
        `- **Chunked \`Uint8Array\` Allocation (\`kind: buffer\`)**: Passed up to **${chunkPassMiB ?? 'N/A'} MiB** (${formatNumber(chunkPassMiB * MiB)} bytes) and failed at **${chunkFailMiB ?? 'N/A'} MiB** with \`${chunkError ?? 'Terminated: Memory limit exceeded'}\`.`,
      );
    }
    if (binaryRecords.length > 0) {
      if (maxFillBytes > 0 || maxEdgeBytes > 0) {
        detailLines.push(
          `- **Single \`ArrayBuffer\` Probes (\`kind: binary\`)**: Largest passing \`fill\`: **${maxFillBytes > 0 ? formatBytesHuman(maxFillBytes) : 'none'}**; largest passing \`edges\`: **${maxEdgeBytes > 0 ? formatBytesHuman(maxEdgeBytes) : 'none'}**; smallest rejected: **${formatBytesHuman(minFailedAnyBytes)}** (\`${primaryErr}\`).`,
        );
      } else {
        detailLines.push(
          `- **Large \`ArrayBuffer\` Probes (\`kind: binary\`)**: **0/${binaryRecords.length} passed** — every tested size from **${formatBytesHuman(minFailedAnyBytes)}** to **${formatBytesHuman(maxFailedAnyBytes)}** failed immediately${maxFailServerMs !== null ? ` (in ≤ ${formatFixed(maxFailServerMs, 1)} ms server time)` : ''} with \`${primaryErr}\`.`,
        );
      }
    }
    detailLines.push(
      '- **Baseline Comparison**: October 9, 2026 baseline allowed 6.0 GiB full writes and unstable 8.0 GiB reservations. Live results confirm external `ArrayBuffer` allocations no longer bypass the ~128 MiB isolate memory boundary (run `node experiments/buffer-limit.mjs discover` for 64 KiB-granular `ArrayBuffer` + `WebAssembly.Memory` ceilings).',
    );
    bufferDetailSection = detailLines.join('\n');
  }
} else {
  baselineFallbackMetrics.push('buffers');
  const maxFillBytes = baselineBuffer.largestFullyWrittenAndVerifiedBytes;
  const maxEdgeBytes = baselineBuffer.largestObservedAllocationBytes;
  bufferThresholdText = `${(maxFillBytes / GiB).toFixed(1)} GiB fill / ${(maxEdgeBytes / GiB).toFixed(1)} GiB edge`;
  bufferBehaviorText = 'Allocation vs CPU timer exceeded (inconsistent 8 GiB boundary)';
  bufferComparisonText = 'Matches baseline: 6 GiB fill verified; 8 GiB alloc unstable; 8 GiB + 1B rejected';
  bufferDetailSection = [
    `- **Full Page Write Check (\`fill\`)**: Up to **${(maxFillBytes / GiB).toFixed(1)} GiB** (${maxFillBytes.toLocaleString()} bytes) was allocated, filled via 16 MiB slices, and verified at every 4 KiB memory page and terminal byte without corruption.`,
    `- **Virtual Allocation vs Physical RSS (\`edges\`)**: Single buffers of **${(maxEdgeBytes / GiB).toFixed(1)} GiB** (${maxEdgeBytes.toLocaleString()} bytes) allocate successfully in isolated trials, but exhibit non-deterministic memory rejections across identical invocations.`,
    '- **Hard Rejection Ceiling**: Allocating **8 GiB + 1 byte** (8,589,934,593 bytes) fails 100% of the time across single and chunked views with `Terminated: Memory limit exceeded`. Full writes of 8 GiB trigger `Terminated: CPU timer exceeded` before completing page checks.',
  ].join('\n');
}

// --- 3. Synchronous CPU Execution & Wall-Clock Timer ---
let cpuTimeoutNum = null;
let cpuError = baselineSummary.cpu.error;
let cpuSource = 'Oct 9 baseline (v0.2.0)';
let hasLiveCpu = false;

const cpuProbeRecords = dedupeProbeRecords([
  ...deployFreeProbes.filter(p => p.input?.kind === 'cpu' && (!p.module || p.module === 'endpoints/capacityProbe')),
  ...(Array.isArray(cpuBoundary) ? cpuBoundary : []),
]);
const cpuTimeoutRecords = cpuProbeRecords.filter(p => !p.ok && /CPU timer exceeded/i.test(p.error || '') && Number.isFinite(p.serverMs));

if (cpuTimeoutRecords.length > 0) {
  hasLiveCpu = true;
  cpuTimeoutNum = cpuTimeoutRecords.reduce((sum, r) => sum + r.serverMs, 0) / cpuTimeoutRecords.length;
  cpuError = cpuTimeoutRecords[0].error || cpuError;
  const v = versionFromRecords(cpuProbeRecords);
  cpuSource = `live (v${v})`;
  liveMetrics.push(`cpu (v${v})`);
} else {
  cpuTimeoutNum = baselineSummary.cpu.medianTerminationMs;
  baselineFallbackMetrics.push('cpu');
}

const cpuTimeoutMs = formatFixed(cpuTimeoutNum, 1);
const cpuTimeoutSec = formatFixed(cpuTimeoutNum / 1000, 1);
const cpuThresholdText = `~${cpuTimeoutMs} ms (~${cpuTimeoutSec} s)`;
const cpuBehaviorText = `\`${cpuError}\``;
const cpuDelta = cpuTimeoutNum - baselineSummary.cpu.medianTerminationMs;
const cpuComparisonText = `Baseline ~3,002.8–3,016.5 ms (Δ ${cpuDelta > 0 ? '+' : ''}${formatFixed(cpuDelta, 1)} ms)`;

let cpuThroughputLine;
if (hasLiveCpu) {
  const passingCpu = cpuProbeRecords.filter(
    p => p.ok && Number.isFinite(p.input?.iterations) && Number.isFinite(p.serverMs) && p.serverMs > 0,
  );
  const boundaryPassing = passingCpu.filter(p => p.input?.phase === 'boundary');
  const pool = boundaryPassing.length > 0 ? boundaryPassing : passingCpu;
  if (pool.length > 0) {
    const maxIters = Math.max(...pool.map(p => p.input.iterations));
    const atMax = pool.filter(p => p.input.iterations === maxIters);
    const medMs = median(atMax.map(p => p.serverMs));
    const millionItersPerSec = (maxIters / medMs) / 1000;
    const msPerBillion = Math.round((1_000_000_000 / maxIters) * medMs);
    cpuThroughputLine = `- **Throughput (live)**: Largest passing run executed **${formatNumber(maxIters)}** \`xorshift32\` iterations in **${formatFixed(medMs, 1)} ms** server time (~${formatFixed(millionItersPerSec, 1)}M iters/s; extrapolated ~${formatNumber(msPerBillion)} ms per 1B iterations).`;
  } else {
    cpuThroughputLine = '- **Throughput (live)**: No passing CPU probe runs recorded in this run.';
  }
} else {
  cpuThroughputLine = `- **Throughput (baseline)**: 1 billion \`xorshift32\` iterations execute in approximately ~${formatNumber(Math.round(baselineSummary.cpu.billionIterationsMedianMs))} ms server time.`;
}

// Wall-Clock Timer synthesis (explicit sandbox probe, tasks probe, or incidental live observations)
const incidentalWallProbes = deployFreeProbes.filter(
  p => !p.ok && /Wall timer exceeded/i.test(p.error || '') && Number.isFinite(p.serverMs) && (!p.module || p.module === 'endpoints/capacityProbe'),
);
let wallThresholdText = 'Not measured explicitly';
let wallBehaviorText = 'Run `npm run probe -- sandbox` (and `tasks`) to measure';
let wallComparisonText = 'Not measured in Oct 9 baseline';
let wallSource = 'not measured';
let wallDetailLine = '- **Wall-Clock Timer**: Not measured explicitly in this run (execute `npm run probe -- sandbox` for async I/O & zero-CPU wall-clock verification).';

if (sandboxLimits?.wallClock && typeof sandboxLimits.wallClock === 'object') {
  const wc = sandboxLimits.wallClock;
  const v = sandboxLimits.cliVersion || installedCliVersion;
  wallSource = `live (v${v})`;
  if (wc.limitConfirmed && Number.isFinite(wc.terminationMs)) {
    wallThresholdText = `~${formatFixed(wc.terminationMs, 1)} ms (~${formatFixed(wc.terminationMs / 1000, 1)} s)`;
    wallBehaviorText = '`Terminated: Wall timer exceeded`';
  } else {
    wallThresholdText = Number.isFinite(wc.largestPassingServerMs)
      ? `> ${formatFixed(wc.largestPassingServerMs, 1)} ms (lower bound)`
      : 'Inconclusive';
    wallBehaviorText = wc.sdkIo?.ceilingCheck?.error ? `\`${formatErrorText(wc.sdkIo.ceilingCheck.error)}\`` : 'No wall-timer termination observed';
  }
  const fd = wc.fetchDelay;
  const clockNote = wc.sdkIo?.passCheck?.clockFrozenAcrossAwait
    ? 'Date.now() frozen across await'
    : (wc.sdkIo?.passCheck?.clockAdvanced ? 'Date.now() advances across await' : 'clock advancement unknown');
  wallComparisonText = `SDK I/O (${wc.sdkIo?.op ?? 'cache-get'}): ${clockNote}` +
    (fd?.host ? `; fetch-delay (${fd.host}): ${fd.wallLimitConfirmed ? `~${formatFixed(fd.terminationMs, 1)} ms` : 'no termination'}` : '');
  wallDetailLine = `- **Wall-Clock Timer (explicit async I/O probe)**: ` +
    `Endpoints \`sdk-io\` (\`${wc.sdkIo?.op ?? 'cache-get'}\`) ` +
    `pass check=${wc.sdkIo?.passCheck?.ok ? `${formatFixed(wc.sdkIo.passCheck.serverMs, 1)} ms (${formatNumber(wc.sdkIo.passCheck.calls)} calls)` : `failed (${formatErrorText(wc.sdkIo?.passCheck?.error)})`}, ` +
    `ceiling=${wc.sdkIo?.ceilingCheck?.wallTimerExceeded ? `\`Terminated: Wall timer exceeded\` at **~${formatFixed(wc.sdkIo.ceilingCheck.serverMs, 1)} ms**` : (wc.sdkIo?.ceilingCheck?.ok ? `passed at ${formatFixed(wc.sdkIo.ceilingCheck.serverMs, 1)} ms` : `failed (${formatErrorText(wc.sdkIo?.ceilingCheck?.error)})`)} ` +
    `(${clockNote}).` +
    (fd?.host
      ? ` Zero-CPU \`fetch-delay\` (\`${fd.host}\`): 2 s=${fd.pass2s?.ok ? `pass (${formatFixed(fd.pass2s.serverMs, 1)} ms)` : `fail (${formatErrorText(fd.pass2s?.error)})`}, 5 s=${fd.ceiling5s?.wallTimerExceeded ? `\`Terminated: Wall timer exceeded\` at **~${formatFixed(fd.ceiling5s.serverMs, 1)} ms**` : (fd.ceiling5s ? `status=${fd.ceiling5s.status ?? 'err'} (${formatErrorText(fd.ceiling5s.error, 'ok')})` : 'not run')}.`
      : '');
} else if (incidentalWallProbes.length > 0) {
  const medWall = median(incidentalWallProbes.map(p => p.serverMs));
  const v = versionFromRecords(incidentalWallProbes);
  wallThresholdText = `~${formatFixed(medWall, 1)} ms (~${formatFixed(medWall / 1000, 1)} s)`;
  wallBehaviorText = '`Terminated: Wall timer exceeded`';
  wallComparisonText = `Observed across ${incidentalWallProbes.length} stalled IPC probes; run \`sandbox\` for dedicated async test`;
  wallSource = `observed (v${v})`;
  wallDetailLine = `- **Wall-Clock Timer (observed via stalled IPC probes)**: **${incidentalWallProbes.length}** invocations terminated with \`Terminated: Wall timer exceeded\` at median **~${formatFixed(medWall, 1)} ms (~${formatFixed(medWall / 1000, 1)} s)** (run \`npm run probe -- sandbox\` for an explicit async I/O verification).`;
}

// --- 4. SQLite Storage Quota & Undocumented SQLite Boundaries ---
let storageBytes = null;
let storageMiB = null;
let storageError = baselineSummary.database.errors[0];
let storageSource = 'Oct 9 baseline (v0.2.0)';
let hasLiveStorage = false;

if (storageState && Number.isFinite(storageState.maximumPayloadBytes) && storageState.maximumPayloadBytes > 0) {
  hasLiveStorage = true;
  storageBytes = storageState.maximumPayloadBytes;
  storageMiB = (storageBytes / MiB).toFixed(1);
  if (storageState.firstFailure?.error) storageError = storageState.firstFailure.error;
  const v = storageState.cliVersion || installedCliVersion;
  storageSource = `live (v${v})`;
  liveMetrics.push(`storage (v${v})`);
} else if (sqliteLimits && typeof sqliteLimits === 'object') {
  const v = sqliteLimits.cliVersion || installedCliVersion;
  storageBytes = sqliteLimits.quota?.maximumPayloadBytes ?? baselineSummary.database.largestVerifiedBlobPayloadBytes;
  storageMiB = (storageBytes / MiB).toFixed(1);
  if (sqliteLimits.quota?.maximumPayloadBytes) {
    hasLiveStorage = true;
    storageSource = `live (v${v})`;
    liveMetrics.push(`storage (v${v})`);
  } else {
    storageSource = `Oct 9 baseline (v0.2.0) + live sqlite (v${v})`;
    liveMetrics.push(`sqlite (v${v})`);
    baselineFallbackMetrics.push('storage');
  }
} else {
  storageBytes = baselineSummary.database.largestVerifiedBlobPayloadBytes;
  storageMiB = (storageBytes / MiB).toFixed(1);
  baselineFallbackMetrics.push('storage');
}

const storageThresholdText = `${formatNumber(storageBytes)} bytes (${storageMiB} MiB)`;
const storageBehaviorText = `\`${storageError}\``;
const storageComparisonText = 'Baseline 520,093,696 bytes (~496.0 MiB, 64 KiB BLOBs)';

const preExistingDb = storageState?.preExistingDb ?? sqliteLimits?.accounting ?? null;
const sqliteExtraLines = [];
if (preExistingDb && typeof preExistingDb === 'object') {
  if (preExistingDb.ok === false) {
    sqliteExtraLines.push(`- **Pre-Existing DB Accounting**: Failed (\`${formatErrorText(preExistingDb.error)}\`).`);
  } else {
    const approxBytes = preExistingDb.totalApproxDataBytes ?? 0;
    const negligibleNote = approxBytes < MiB
      ? `negligible (< 1 MiB — confirms ~${Math.round((storageBytes + approxBytes) / MiB)} MiB total quota, consistent with a 128 MiB SQLite cap)`
      : `non-trivial (${formatBytesHuman(approxBytes)} existing user data)`;
    sqliteExtraLines.push(
      `- **Pre-Existing Non-Probe DB Accounting**: **${preExistingDb.tableCount ?? 0} tables**, **${preExistingDb.indexCount ?? 0} indexes**, **${formatNumber(preExistingDb.totalRows ?? 0)} rows**, ~**${formatBytesHuman(approxBytes)}** (${formatNumber(approxBytes)} bytes; ${preExistingDb.allExact ? 'exact' : 'partially estimated'}) — ${negligibleNote}.`,
    );
  }
}
if (sqliteLimits && typeof sqliteLimits === 'object') {
  const vars = sqliteLimits.variables;
  if (vars) {
    sqliteExtraLines.push(
      `- **\`SQLITE_MAX_VARIABLE_NUMBER\`**: ${vars.limitConfirmed ? `**${formatNumber(vars.largestPassingCount)}** bind params pass / **${formatNumber(vars.smallestFailingCount)}** fail (\`${formatErrorText(vars.error)}\`)` : `≥ **${formatNumber(vars.largestPassingCount)}** bind params (no error at max tested)`}.`,
    );
  }
  const ab = sqliteLimits.allBytes;
  if (ab) {
    const textNote = ab.textCheck
      ? ` TEXT cross-check: ${ab.textCheck.atRows} rows=${ab.textCheck.passOk ? 'pass' : 'fail'}, ${ab.textCheck.atFailRows} rows=${ab.textCheck.failOk ? 'pass' : `fail (${formatErrorText(ab.textCheck.failError)})`}.`
      : '';
    sqliteExtraLines.push(
      `- **\`db.all()\` Max Payload IPC**: ${ab.limitConfirmed ? `**${formatNumber(ab.largestPassingRows)} rows** (${formatBytesHuman(ab.largestPassingBytes)}, ${formatNumber(ab.largestPassingBytes)} bytes) pass / **${formatNumber(ab.smallestFailingRows)} rows** (~${formatBytesHuman(ab.smallestFailingApproxBytes)}) fail — \`${formatErrorText(ab.error)}\`.` : `≥ **${formatNumber(ab.largestPassingRows)} rows** (${formatBytesHuman(ab.largestPassingBytes)}) passed.`}${textNote}`,
    );
  }
  const ar = sqliteLimits.allRows;
  if (ar) {
    sqliteExtraLines.push(
      `- **\`db.all()\` Max Row Count**: ${ar.limitConfirmed ? `**${formatNumber(ar.largestPassingRows)}** rows pass / **${formatNumber(ar.smallestFailingRows)}** fail (\`${formatErrorText(ar.error)}\`).` : `≥ **${formatNumber(ar.largestPassingRows)}** rows passed.`}`,
    );
  }
  const ce = sqliteLimits.cellSizeExpr;
  if (ce) {
    sqliteExtraLines.push(
      `- **Max Single SQLite Cell (in-memory expression)**: BLOB ${formatSizeBoundary(ce.blob, 'BLOB')}; TEXT ${formatSizeBoundary(ce.text, 'TEXT')}.`,
    );
  }
  const ct = sqliteLimits.cellSizeTable;
  if (ct) {
    sqliteExtraLines.push(
      `- **Max Single SQLite Cell (stored in table)**: BLOB ${formatSizeBoundary(ct.blob, 'BLOB')}; TEXT ${formatSizeBoundary(ct.text, 'TEXT')}.`,
    );
  }
}

// --- 5. Concurrency & Management API Rate Limits ---
let concurrency8Scale = '7.96×';
let concurrencyCeilingText = '8 concurrent jobs';
let concurrencyBehaviorText = 'Linear scaling up to 8×; HTTP 429 RATE_LIMITED at 16 calls';
let concurrencyComparisonText = '8× parallel throughput confirmed (~401 ms); 16 calls rate-limited (retry_after: 7)';
let concurrencySource = 'Oct 9 baseline (v0.2.0)';
let concurrencyDetailSection = [
  '- **Parallel Scaling (baseline)**: Concurrent requests demonstrate near-linear horizontal scaling across 1, 2, 4, and 8 simultaneous workers (throughput scaling: **7.96×** at 8 workers, median ~401.0 ms).',
  '- **Rate Limit Boundary (baseline)**: Submitting 16 concurrent requests tripped the Management API rate limiter (`11/16` HTTP 429), returning:',
  '  ```json',
  '  { "ok": false, "error_type": "RATE_LIMITED", "parameters": { "retry_after": 7 } }',
  '  ```',
  '- **Operational Takeaway**: The 16-call limit reflects management endpoint throttling (`/manage/run`), not the underlying serverless execution concurrency capacity for production webhooks/handlers.',
].join('\n');

const hasLiveParallel = (Array.isArray(parallelBatches) && parallelBatches.length > 0) || Boolean(manageRateLimit);
if (hasLiveParallel) {
  const parallelResults = Array.isArray(parallelBatches)
    ? parallelBatches.flatMap(b => (Array.isArray(b?.results) ? b.results : []))
    : [];
  const v = manageRateLimit?.cliVersion || versionFromRecords(parallelResults);
  concurrencySource = `live (v${v})`;
  liveMetrics.push(`parallel (v${v})`);

  const levelsMap = new Map();
  for (const batch of Array.isArray(parallelBatches) ? parallelBatches : []) {
    if (!Number.isFinite(batch?.concurrency)) continue;
    const list = levelsMap.get(batch.concurrency) ?? [];
    list.push(batch);
    levelsMap.set(batch.concurrency, list);
  }

  const sortedLevels = [...levelsMap.keys()].sort((a, b) => a - b);
  const levelSummaries = [];
  let c1MedianWall = null;

  for (const c of sortedLevels) {
    const batchesForC = levelsMap.get(c);
    const cleanBatches = batchesForC.filter(b => Array.isArray(b.results) && b.results.every(r => r?.ok));
    const wallPool = (cleanBatches.length > 0 ? cleanBatches : batchesForC).map(b => b.wallMs).filter(Number.isFinite);
    const medWall = median(wallPool);
    if (c === 1) c1MedianWall = medWall;

    const allRes = batchesForC.flatMap(b => (Array.isArray(b.results) ? b.results : []));
    const rlRes = allRes.filter(r => r?.httpStatus === 429 || r?.errorType === 'RATE_LIMITED');
    const non429Res = allRes.filter(r => r && !r.ok && r.httpStatus !== 429 && r.errorType !== 'RATE_LIMITED');
    const retryAfters = [...new Set(
      rlRes.map(r => r.parameters?.retry_after).filter(x => x !== null && x !== undefined),
    )];
    const scaling = (c1MedianWall && medWall && medWall > 0) ? ((c1MedianWall / medWall) * c) : null;
    levelSummaries.push({
      concurrency: c,
      trials: batchesForC.length,
      cleanTrials: cleanBatches.length,
      totalCalls: allRes.length,
      okCalls: allRes.filter(r => r?.ok).length,
      medianWallMs: medWall,
      scaling,
      http429Count: rlRes.length,
      retryAfters,
      non429Failures: non429Res,
    });
  }

  const cleanLevels = levelSummaries.filter(s => s.cleanTrials > 0 && s.http429Count === 0 && s.non429Failures.length === 0);
  const highestClean = cleanLevels.length > 0 ? cleanLevels[cleanLevels.length - 1] : null;
  const level8 = levelSummaries.find(s => s.concurrency === 8);
  const highestLevel = levelSummaries.length > 0 ? levelSummaries[levelSummaries.length - 1] : null;

  if (level8 && Number.isFinite(level8.scaling)) {
    concurrency8Scale = `${level8.scaling.toFixed(2)}×`;
  } else if (highestClean && Number.isFinite(highestClean.scaling)) {
    concurrency8Scale = `${highestClean.scaling.toFixed(2)}×`;
  }

  concurrencyCeilingText = highestClean
    ? `${highestClean.concurrency} concurrent CPU jobs`
    : (highestLevel
      ? `0 clean at ${highestLevel.concurrency}×`
      : (manageRateLimit?.rateLimited
        ? `/manage/run 429 at ${manageRateLimit.firstRateLimitConcurrency ?? 'wave'}× (noop)`
        : 'noop /manage/run burst (no 429)'));

  const behaviorParts = [];
  if (level8 && Number.isFinite(level8.scaling)) {
    behaviorParts.push(`Median scaling ${concurrency8Scale} at 8× (median ${formatFixed(level8.medianWallMs, 1)} ms)`);
  }
  if (highestLevel && highestLevel !== highestClean) {
    let failPart = `at ${highestLevel.concurrency}×: ${highestLevel.http429Count}/${highestLevel.totalCalls} HTTP 429`;
    if (highestLevel.retryAfters.length > 0) {
      failPart += ` (retry_after: ${highestLevel.retryAfters.join(', ')}s)`;
    }
    if (highestLevel.non429Failures.length > 0) {
      const first = highestLevel.non429Failures[0];
      const jobLabel = first.input?.job !== undefined ? `job ${first.input.job}: ` : '';
      const errObj = { type: first.errorType, message: first.error, parameters: first.parameters, serverMs: first.serverMs };
      failPart += `; ${highestLevel.non429Failures.length}/${highestLevel.totalCalls} failed (${jobLabel}${formatErrorText(errObj)})`;
    }
    behaviorParts.push(failPart);
  }
  if (manageRateLimit && typeof manageRateLimit === 'object') {
    behaviorParts.push(
      manageRateLimit.rateLimited
        ? `noop /manage/run 429 at ${manageRateLimit.firstRateLimitConcurrency ?? 'wave'} (${manageRateLimit.totalNoopSucceeded}/${manageRateLimit.totalNoopSent} ok, retry_after=${manageRateLimit.retryAfter ?? 'unknown'}s)`
        : `noop /manage/run: ${manageRateLimit.totalNoopSucceeded}/${manageRateLimit.totalNoopSent} ok (no 429)`,
    );
  }
  concurrencyBehaviorText = behaviorParts.join('; ') || 'Measured live';
  concurrencyComparisonText = 'Oct 9 baseline: 7.96× at 8× (~401 ms); 11/16 HTTP 429 (retry_after: 7)';

  const sectionLines = [];
  if (levelSummaries.length > 0) {
    sectionLines.push('- **CPU Parallel Scaling Summary (250M `xorshift32` iterations per job)**:');
    sectionLines.push('');
    sectionLines.push('  | Concurrency | Trials (Clean/Total) | Median Wall Time | Throughput Scaling (vs 1×) | HTTP 429 | Non-429 Failures |');
    sectionLines.push('  | :--- | :--- | :--- | :--- | :--- | :--- |');
    for (const s of levelSummaries) {
      const rlText = s.http429Count > 0
        ? `${s.http429Count}/${s.totalCalls}${s.retryAfters.length ? ` (retry_after: ${s.retryAfters.join(', ')}s)` : ''}`
        : `0/${s.totalCalls}`;
      const non429Text = s.non429Failures.length > 0
        ? `${s.non429Failures.length}/${s.totalCalls}`
        : `0/${s.totalCalls}`;
      sectionLines.push(
        `  | ${s.concurrency}× | ${s.cleanTrials}/${s.trials} | ${formatFixed(s.medianWallMs, 1)} ms | ${s.scaling ? `${s.scaling.toFixed(2)}×` : 'N/A'} | ${rlText} | ${non429Text} |`,
      );
    }
    sectionLines.push('');

    const allNon429 = levelSummaries.flatMap(s => s.non429Failures.map(r => ({ concurrency: s.concurrency, r })));
    if (allNon429.length > 0) {
      const details = allNon429.slice(0, 5).map(({ concurrency, r }) => {
        const jobTag = r.input?.job !== undefined ? `job ${r.input.job}` : 'job';
        const errObj = { type: r.errorType, message: r.error, parameters: r.parameters, serverMs: r.serverMs };
        return `\`${concurrency}× ${jobTag}\`: \`${formatErrorText(errObj)}\``;
      });
      sectionLines.push(`- **Execution Failures Observed**: ${details.join('; ')}${allNon429.length > 5 ? ` (+${allNon429.length - 5} more)` : ''}.`);
    } else {
      sectionLines.push('- **Execution Failures Observed**: None across all CPU parallel trials.');
    }

    const total429 = levelSummaries.reduce((sum, s) => sum + s.http429Count, 0);
    if (total429 > 0) {
      const allRa = [...new Set(levelSummaries.flatMap(s => s.retryAfters))];
      sectionLines.push(`- **CPU-Batch HTTP 429 Throttling**: **${total429}** requests returned \`RATE_LIMITED\`${allRa.length ? ` (\`retry_after: ${allRa.join(', ')}s\`)` : ''}.`);
    } else {
      sectionLines.push('- **CPU-Batch HTTP 429 Throttling**: **0** requests hit HTTP 429 across the CPU concurrency batches.');
    }
  }

  if (manageRateLimit && typeof manageRateLimit === 'object') {
    const trialsSummary = Array.isArray(manageRateLimit.concurrentTrials)
      ? manageRateLimit.concurrentTrials.map(t => `${t.concurrency}×: ${t.okCount}/${t.concurrency} ok${t.http429Count ? `, ${t.http429Count}×429` : ''}${t.otherFailureCount ? `, ${t.otherFailureCount} err` : ''}`).join('; ')
      : '';
    sectionLines.push(
      `- **Lightweight \`noop\` Management API \`/manage/run\` Rate-Limit Burst**: ` +
      (manageRateLimit.rateLimited
        ? `Hit HTTP 429 (\`${formatErrorText(manageRateLimit.first429Error, 'RATE_LIMITED')}\`, \`retry_after: ${manageRateLimit.retryAfter ?? 'unknown'}s\`) after ${manageRateLimit.totalNoopSucceeded}/${manageRateLimit.totalNoopSent} calls` +
          (manageRateLimit.firstRateLimitConcurrency ? ` (at ${manageRateLimit.firstRateLimitConcurrency}× concurrent)` : ' (during rapid 16-call waves)') + '.'
        : `Completed **${manageRateLimit.totalNoopSucceeded}/${manageRateLimit.totalNoopSent}** lightweight calls without hitting HTTP 429.`) +
      (trialsSummary ? ` Concurrent steps: ${trialsSummary}.` : '') +
      (manageRateLimit.rapidWaves ? ` Rapid waves: ${manageRateLimit.rapidWaves.okCount}/${manageRateLimit.rapidWaves.sent} ok in ${manageRateLimit.rapidWaves.elapsedSeconds} s (${manageRateLimit.rapidWaves.http429Count}×429).` : ''),
    );
  }

  sectionLines.push('- **Operational Takeaway**: These measurements reflect the Management API (`/manage/run`) and worker queuing behavior under load; compare against the October 9 baseline (`7.96×` at 8×, `11/16` HTTP 429 at 16×).');
  concurrencyDetailSection = sectionLines.join('\n');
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
    const capBytes = Number.isFinite(ev.estimatedCapacityBytes)
      ? ev.estimatedCapacityBytes
      : (ev.evictionAtBytes ?? ev.totalValueJsonBytes ?? 0);
    evictionSummary = `Eviction observed — surviving capacity ~${formatMiB(capBytes)}`;
  } else {
    evictionSummary = `≥ ${formatMiB(ev.totalValueJsonBytes ?? 0)} (${ev.stoppedReason ?? 'safety-cap'} reached; no eviction observed — lower bound)`;
  }

  cacheThresholdText = `${valBytes !== null ? `${formatNumber(valBytes)} B (${unit})` : 'N/A'} value; ${evictionSummary}`;
  cacheBehaviorText = `Key 128=${b.keySize?.passed128 ? 'pass' : 'fail'}/129=${b.keySize?.passed129 ? 'pass' : 'fail'}; getMany 100=${b.getManyCount?.passed100 ? 'pass' : 'fail'}/101=${b.getManyCount?.passed101 ? 'pass' : 'fail'}; canary ${canaryHits}/${canaryAttempts}`;
  const gmPayload = cacheLimits.getManyPayload;
  cacheComparisonText = gmPayload && typeof gmPayload === 'object'
    ? (gmPayload.limitHit
      ? `getMany payload cap hit at ${gmPayload.largestPassingKeys ?? 'N/A'} keys (${formatMiB(gmPayload.largestPassingCombinedBytes)} — ${formatErrorText(gmPayload.error)})`
      : `getMany ${gmPayload.maxTestedKeys ?? 'N/A'} large keys passed (${formatMiB(gmPayload.largestPassingCombinedBytes)})`)
    : 'getMany payload probe skipped';

  const frontierNote = ev.evictionFrontier
    ? ` Frontier (untouched binary search): newest evicted idx=${ev.evictionFrontier.newestEvictedIndex}, oldest surviving idx=${ev.evictionFrontier.oldestSurvivingIndex ?? 'none'} (${formatNumber(ev.evictionFrontier.survivingKeys)} surviving keys ≈ **${formatMiB(ev.evictionFrontier.estimatedCapacityBytes)}**).`
    : '';
  const evElapsedText = `${ev.elapsedSeconds ?? 0} s${Number.isFinite(cacheLimits.totalPhaseElapsedSeconds) ? `; total phase elapsed: ${cacheLimits.totalPhaseElapsedSeconds} s` : ''}`;
  const cacheLines = [
    `- **Key & Value Boundaries**: 128-char key ${b.keySize?.passed128 ? 'passed' : 'failed'}, 129-char key ${b.keySize?.passed129 ? 'passed' : 'rejected'} (\`${formatErrorText(b.keySize?.error129, 'none')}\`). Max JSON value: **${formatNumber(valBytes)} bytes** (next byte ${formatNumber(b.valueSize?.smallestFailingAsciiBytes)} rejected); multi-byte UTF-8 check indicates **${unit}**.`,
    `- **TTL & Batch Limits**: TTL \`2,592,000 s\` ${b.ttl?.passed2592000 ? 'passed' : 'failed'}, \`2,592,001 s\` ${b.ttl?.passed2592001 ? 'passed' : 'rejected'}, \`0 s\` ${b.ttl?.passed0 ? 'passed' : 'rejected'}. \`getMany\` 100 keys ${b.getManyCount?.passed100 ? 'passed' : 'failed'}, 101 keys ${b.getManyCount?.passed101 ? 'passed' : 'rejected'}. Atomic ops + BigInt check: **${b.ops?.ok ? 'passed' : 'failed'}**.`,
    `- **Cross-Invocation Canary**: **${canaryHits}/${canaryAttempts}** hits across separate \`/manage/run\` calls (${canary.persistent ? 'persistent across invocations' : 'inconclusive — possible isolate-local/ephemeral cache'}).`,
    `- **\`getMany\` Large-Payload Probe**: ${gmPayload && typeof gmPayload === 'object' ? (gmPayload.limitHit ? `Rejected at ${gmPayload.smallestFailingKeys ?? 'N/A'} keys; largest passing batch was ${gmPayload.largestPassingKeys ?? 'N/A'} keys (${formatNumber(gmPayload.largestPassingCombinedBytes)} bytes) — error: \`${formatErrorText(gmPayload.error)}\`.` : `All ${gmPayload.maxTestedKeys ?? 'N/A'} large keys returned (${formatNumber(gmPayload.largestPassingCombinedBytes)} bytes, ${gmPayload.largestPassingHits ?? 'N/A'} hits) with no response-size rejection.`) : 'Not run.'}`,
    `- **Eviction Survey (cap: ${ev.maxMiBCap ?? 128} MiB / ${ev.maxSecondsCap ?? 240} s, TTL ${ev.ttlSeconds ?? 900} s${ev.checkedFreshOnly ? ', untouched indices only' : ''})**: ${evictionSummary}. Keys written: ${ev.keysWritten ?? 0} (${formatNumber(ev.totalValueJsonBytes ?? 0)} value bytes in ${evElapsedText}).${frontierNote}`,
  ];
  const ipcCache = cacheLimits.ipcByteVsCount;
  if (ipcCache && typeof ipcCache === 'object' && !ipcCache.skipped) {
    cacheLines.push(
      `- **IPC Byte vs Key-Count Check (64 × 32 KiB)**: ${ipcCache.limitHit ? `Hit cap at ${ipcCache.smallestFailingKeys ?? 'N/A'} keys; largest passing **${ipcCache.largestPassingKeys ?? 'N/A'} keys** (${formatNumber(ipcCache.largestPassingCombinedBytes)} bytes) — error: \`${formatErrorText(ipcCache.error)}\`.` : `All ${ipcCache.largestPassingKeys ?? 'N/A'} × 32 KiB keys returned (${formatNumber(ipcCache.largestPassingCombinedBytes)} bytes).`}`,
    );
  }
  const cacheOpsText = formatOpLimitSummary(cacheLimits.opLimits);
  if (cacheOpsText) {
    cacheLines.push(`- **Normal Operation Limits (\`cache.get\` / \`cache.set\`)**: ${cacheOpsText}.`);
  }
  cacheDetailSection = cacheLines.join('\n');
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
  const epSmall = kvLimits.entriesSmallValueProbe;
  const gmPayload = kvLimits.getManyPayload;
  const gmExact = kvLimits.getManyExactBytes;
  const ipcKv = kvLimits.ipcByteVsCount;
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
    if (r.rateLimited) return `${mode}: 429 after ${formatNumber(r.succeeded)} (retry_after=${r.retryAfter ?? 'unknown'}s)`;
    if (r.ok === false) return `${mode}: error (${formatErrorText(r.error)})`;
    if (r.stoppedByFrozenClock) return `${mode}: ${formatNumber(r.succeeded)} ok (frozen-clock cap)`;
    if (r.stoppedByTimeBudget) return `${mode}: ${formatNumber(r.succeeded)} ok (time budget)`;
    return `${mode}: ${formatNumber(r.succeeded)}/${formatNumber(r.attempts)} ok`;
  });

  kvThresholdText = `${valBytes !== null ? `${formatNumber(valBytes)} B (${unit})` : 'N/A'} value; ${storageSummary}`;
  kvBehaviorText = rlSummaryParts.join('; ');
  if (epSmall?.ok) {
    kvComparisonText = `entries(100×${formatBytesHuman(epSmall.valueBytesEach ?? 16384)}): ${epSmall.returnedEntries} items (${formatMiB(epSmall.returnedTotalBytes)}, cursor=${epSmall.hasCursor ? 'more' : 'null'})`;
  } else if (ep?.ok) {
    kvComparisonText = `entries(${ep.requestedLimit ?? 100}) returned ${ep.returnedEntries ?? 'N/A'} items (${formatMiB(ep.returnedTotalBytes)}, cursor=${ep.hasCursor ? 'more' : 'null'})`;
  } else if (ep && ep.ok === false) {
    kvComparisonText = `entries page probe failed (${formatErrorText(ep.error)})`;
  } else {
    kvComparisonText = 'entries page probe not available';
  }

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
    const invNote = Number.isFinite(r.invocations) ? ` across ${r.invocations} invocation(s)` : '';
    const frozenNote = r.clockFrozenAcrossAwait ? ' [clock frozen across await]' : '';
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
      return `  - \`${mode}\`: hit \`RATE_LIMITED\` after **${formatNumber(r.succeeded)}** calls${invNote} (\`retry_after: ${r.retryAfter ?? 'unknown'}s\`); immediate cross-bucket checks: ${cb || 'none'}${frozenNote}`;
    }
    if (r.ok === false) {
      return `  - \`${mode}\`: failed (\`${formatErrorText(r.error)}\`)${frozenNote}`;
    }
    const budgetSec = Number.isFinite(r.budgetMs) ? `${formatFixed(r.budgetMs / 1000, 1)} s` : 'internal';
    const stopTag = r.stoppedReason === 'time-cap'
      ? ` (stopped by ${r.elapsedSeconds ?? '15'} s outer time cap)`
      : (r.stoppedByFrozenClock
        ? ' (stopped by frozen-clock safety cap)'
        : (r.stoppedByTimeBudget ? ` (stopped by ${budgetSec} internal time budget)` : ''));
    return `  - \`${mode}\`: **${formatNumber(r.succeeded)}/${formatNumber(r.attempts)}** succeeded${invNote} without \`RATE_LIMITED\`${stopTag}${frozenNote}`;
  });

  const kvLines = [
    `- **Key & Value Boundaries**: 128-char key ${b.keySize?.passed128 ? 'passed' : 'failed'}, 129-char key ${b.keySize?.passed129 ? 'passed' : 'rejected'}. Max JSON value: **${formatNumber(valBytes)} bytes** (next byte ${formatNumber(b.valueSize?.smallestFailingAsciiBytes)} rejected); multi-byte UTF-8 check indicates **${unit}**.`,
    `- **Pagination & Batch Limits**: \`getMany\` 100=${b.getManyCount?.passed100 ? 'pass' : 'fail'}/101=${b.getManyCount?.passed101 ? 'pass' : 'fail'}; \`list\` 1000=${b.listLimit?.passed1000 ? 'pass' : 'fail'}/1001=${b.listLimit?.passed1001 ? 'pass' : 'fail'}; \`entries\` 100=${b.entriesLimit?.passed100 ? 'pass' : 'fail'}/101=${b.entriesLimit?.passed101 ? 'pass' : 'fail'}. Atomic ops + BigInt + consistent/list/entries check: **${b.ops?.ok ? 'passed' : 'failed'}**.`,
  ];

  if (epSmall && typeof epSmall === 'object' && !epSmall.skipped) {
    kvLines.push(
      `- **\`kv.entries()\` Small-Value Page Probe (100 × ${formatBytesHuman(epSmall.valueBytesEach ?? 16384)}, below 2 MiB IPC)**: ${epSmall.ok ? `Requested \`limit: 100\` with ${epSmall.totalStoredKeysAtProbe} stored keys → returned **${epSmall.returnedEntries} entries** (${formatNumber(epSmall.returnedTotalBytes)} bytes, \`cursor\`: ${epSmall.hasCursor ? 'non-null (truncated)' : 'null'}).` : `Failed (\`${formatErrorText(epSmall.error)}\`).`}`,
    );
  }
  kvLines.push(
    `- **Undocumented \`kv.entries()\` Large-Value Page Cap (64 KiB keys)**: ${ep?.ok ? `Requested \`limit: ${ep.requestedLimit ?? 100}\` with ${ep.totalStoredKeysAtProbe ?? 'N/A'} stored keys → returned **${ep.returnedEntries ?? 'N/A'} entries** (${formatNumber(ep.returnedTotalBytes)} bytes, \`cursor\`: ${ep.hasCursor ? 'non-null (truncated)' : 'null'})${ep.smallestFailingLimit ? `; failed at \`limit: ${ep.smallestFailingLimit}\` (\`${formatErrorText(ep.errorAtNextLimit)}\`)` : ''}.` : (ep && ep.ok === false ? `Failed (\`${formatErrorText(ep.error)}\`).` : 'Not measured.')}`,
  );
  kvLines.push(
    `- **\`getMany\` Large-Payload Probe**: ${gmPayload && typeof gmPayload === 'object' ? (gmPayload.limitHit ? `Rejected at ${gmPayload.smallestFailingKeys ?? 'N/A'} keys; largest passing batch was ${gmPayload.largestPassingKeys ?? 'N/A'} keys (${formatNumber(gmPayload.largestPassingCombinedBytes)} bytes) — error: \`${formatErrorText(gmPayload.error)}\`.` : `All ${gmPayload.maxTestedKeys ?? 'N/A'} large keys returned (${formatNumber(gmPayload.largestPassingCombinedBytes)} bytes, ${gmPayload.largestPassingHits ?? 'N/A'} hits).`) : 'Not run.'}`,
  );
  if (gmExact && typeof gmExact === 'object') {
    kvLines.push(
      `- **\`getMany\` Exact 2 MiB Byte Threshold (${gmExact.baseCount} × 64 KiB + variable 32nd key)**: ${gmExact.limitHit ? `Passed up to **${formatNumber(gmExact.largestPassingCombinedBytes)} combined bytes** (${formatNumber(gmExact.largestPassingValueBytes)} value bytes; 32nd key ${formatNumber(gmExact.largestPassingVarBytes)} B pass / ${formatNumber(gmExact.smallestFailingVarBytes)} B fail) — error: \`${formatErrorText(gmExact.error)}\`.` : `Passed up to ${formatNumber(gmExact.largestPassingCombinedBytes)} combined bytes with no hang.`}`,
    );
  }
  if (ipcKv && typeof ipcKv === 'object' && !ipcKv.skipped) {
    kvLines.push(
      `- **IPC Byte vs Key-Count Check (64 × 32 KiB)**: ${ipcKv.limitHit ? `Hit cap at ${ipcKv.smallestFailingKeys ?? 'N/A'} keys; largest passing **${ipcKv.largestPassingKeys ?? 'N/A'} keys** (${formatNumber(ipcKv.largestPassingCombinedBytes)} bytes) — error: \`${formatErrorText(ipcKv.error)}\`.` : `All ${ipcKv.largestPassingKeys ?? 'N/A'} × 32 KiB keys returned (${formatNumber(ipcKv.largestPassingCombinedBytes)} bytes).`}`,
    );
  }
  const kvTimingParts = [];
  if (Number.isFinite(st.elapsedSeconds)) kvTimingParts.push(`fill elapsed: ${st.elapsedSeconds} s`);
  if (Number.isFinite(kvLimits.totalPhaseElapsedSeconds)) kvTimingParts.push(`total phase elapsed: ${kvLimits.totalPhaseElapsedSeconds} s`);
  const kvTimingNote = kvTimingParts.length > 0 ? `; ${kvTimingParts.join(', ')}` : '';
  kvLines.push(
    `- **Persistent Storage Quota (caps: ${st.maxMiBCap ?? 128} MiB / ${st.maxSecondsCap ?? 600} s, safety TTL ${st.ttlSeconds ?? 3600} s)**: ${storageSummary}. Accounting: **${st.keysWritten ?? 0} keys** (${formatNumber(st.totalKeyBytes ?? 0)} key bytes + ${formatNumber(st.totalValueJsonBytes ?? 0)} value bytes = ${formatNumber(st.totalCombinedBytes ?? 0)} combined bytes; ambiguous batches: ${st.ambiguousBatches ?? 0}${kvTimingNote}).`,
    `- **Full-Store Overwrite Behavior**: ${overwriteText}`,
    `- **Rate Limits & Cross-Bucket Sharing (run after \`verify-empty\` cleanup)**:`,
    ...crossBucketLines,
  );
  const kvOpsText = formatOpLimitSummary(kvLimits.opLimits);
  if (kvOpsText) {
    kvLines.push(`- **Normal Operation Limits (\`kv.get\` / \`kv.set\`)**: ${kvOpsText}.`);
  }
  kvDetailSection = kvLines.join('\n');
}

// --- 8. Background Tasks & Schedules (tasks/ & sdk/tasks, v0.3.0) ---
let tasksThresholdText = 'Not measured yet (v0.3.0 probe ready)';
let tasksBehaviorText = 'Documented: ≤10 enqueues/run, ≤24 h ahead, at-most-once, UTC 5-field cron';
let tasksComparisonText = 'New in v0.3.0 — run `npm run probe -- tasks` (deploy-free)';
let tasksSource = 'not measured';
let tasksDetailSection = `- **Status**: Not measured in this run. Execute \`npm run probe -- tasks\` (or the \`tasks\` CI phase) to query \`GET /manage/tasks\`, validate \`tasks.enqueue\` error behavior deploy-free, and compare \`tasks/capacityProbe\` CPU/heap/wall-clock boundaries via \`/manage/run\`.`;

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
    const tSec = Number.isFinite(tc.cpu.terminationMs) ? ` (~${formatFixed(tc.cpu.terminationMs / 1000, 1)} s)` : '';
    cpuPart = `~${formatFixed(tc.cpu.terminationMs, 1)} ms${tSec} CPU (\`${formatErrorText(tc.cpu.error, 'CPU timer exceeded')}\`)`;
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

  let taskWallPart = '';
  if (tc.directRunSupported && tc.wallClock && typeof tc.wallClock === 'object') {
    if (tc.wallClock.limitConfirmed && Number.isFinite(tc.wallClock.terminationMs)) {
      taskWallPart = `; ~${formatFixed(tc.wallClock.terminationMs, 1)} ms (~${formatFixed(tc.wallClock.terminationMs / 1000, 1)} s) Wall`;
    } else if (Number.isFinite(tc.wallClock.largestPassingServerMs)) {
      taskWallPart = `; > ${formatFixed(tc.wallClock.largestPassingServerMs, 1)} ms Wall (lower bound)`;
    }
  }

  tasksThresholdText = `${heapPart}; ${cpuPart}${taskWallPart} (via \`/manage/run\`)`;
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
    `- **\`tasks/capacityProbe\` Execution Boundaries (measured via \`/manage/run\`, deploy-free; bypasses queue)**: ${tc.directRunSupported ? `JS heap: **${heapPart}**; Continuous CPU: **${cpuPart}**${taskWallPart ? `; Wall-Clock: **${taskWallPart.replace(/^;\s*/, '')}**` : ''}.` : `Direct \`tasks/*\` execution via \`/manage/run\` was rejected: \`${formatErrorText(tc.error, 'unknown error')}\`.`}`,
    `- **Methodology Caveat**: ${tasksLimits.executionCaveat ?? 'Measured via /manage/run (deploy-free; bypasses the task queue). Live queued task limits, queue depth, task concurrency, 10-enqueue/run enforcement, and schedule caps require a deployed task and remain unmeasured.'}`,
  ].join('\n');
}

// --- 9. Sandbox, /manage/run, Logging & Outbound fetch Limits ---
let sandboxThresholdText = 'Not measured yet (v0.3.0 probe ready)';
let sandboxBehaviorText = 'Run `npm run probe -- sandbox` (deploy-free)';
let sandboxComparisonText = 'Args/sources/return caps, console.log caps, outbound fetch limits';
let sandboxSource = 'not measured';
let sandboxDetailSection = '- **Status**: Not measured in this run. Execute `npm run probe -- sandbox` (or the `sandbox` CI phase) to measure `/manage/run` payload ceilings, `console.log` capture caps, Wall-Clock Timer, and outbound `fetch` behavior.';

if (sandboxLimits && typeof sandboxLimits === 'object') {
  const v = sandboxLimits.cliVersion || installedCliVersion;
  sandboxSource = `live (v${v})`;
  liveMetrics.push(`sandbox (v${v})`);
  const mp = sandboxLimits.manageRunPayloads ?? {};
  const cl = sandboxLimits.consoleLogs ?? {};
  const of = sandboxLimits.outboundFetch ?? {};

  const compactSize = (b) => {
    if (!b || typeof b !== 'object') return 'n/a';
    if (b.limitConfirmed) {
      const pair = formatBytePair(
        Number.isFinite(b.largestPassingBytes) ? b.largestPassingBytes : 0,
        b.smallestFailingBytes,
        { passFallback: '0 B', failFallback: 'N/A' },
      );
      return `${pair.pass} pass/${pair.fail} fail`;
    }
    return `≥ ${formatBytesHuman(b.largestPassingBytes)}`;
  };
  sandboxThresholdText = `args ${compactSize(mp.argsSize)}; sources ${compactSize(mp.sourcesSize)}; return ${compactSize(mp.returnSize)}`;
  sandboxBehaviorText = `console.log: line=${cl.singleLine?.truncated ? `${formatNumber(cl.singleLine.truncatedAtChars)} chars (M)` : `≥${formatNumber(cl.singleLine?.maxCapturedChars)}`}, entries=${cl.entryCount?.capObserved ? formatNumber(cl.entryCount.maxCapturedEntries) : `≥${formatNumber(cl.entryCount?.maxCapturedEntries)}`}, bytes=${cl.totalBytes?.capObserved ? formatBytesHuman(cl.totalBytes.maxCapturedBytes) : `≥${formatBytesHuman(cl.totalBytes?.maxCapturedBytes)}`}`;

  const rbPair = of.requestBody?.tested && Number.isFinite(of.requestBody.smallestFailingBytes)
    ? formatBytePair(of.requestBody.largestPassingBytes, of.requestBody.smallestFailingBytes)
    : null;
  const fetchSummaryParts = [];
  if (of.redirects?.tested) {
    fetchSummaryParts.push(
      of.redirects.smallestFailingHops
        ? `redirects: ${of.redirects.largestPassingHops} pass / ${of.redirects.smallestFailingHops} ${of.redirects.failOutcomeClass}`
        : `redirects ≥ ${of.redirects.largestPassingHops}`,
    );
  }
  if (of.burst) {
    fetchSummaryParts.push(`burst clean: ${of.burst.largestCleanBurst ?? 0}${of.burst.failOutcomeClass ? ` (${of.burst.failOutcomeClass})` : ''}`);
  }
  if (of.requestBody?.tested) {
    if (of.requestBody.smallestFailingBytes) {
      if (of.requestBody.failOutcomeClass === 'memory_limit_exceeded') {
        fetchSummaryParts.push(`POST body ≥ ${rbPair.pass} (isolate OOM at ${rbPair.fail} — lower bound)`);
      } else {
        fetchSummaryParts.push(`POST body: ${rbPair.pass} pass (${of.requestBody.failOutcomeClass})`);
      }
    } else {
      fetchSummaryParts.push(`POST body ≥ ${formatBytesHuman(of.requestBody.largestPassingBytes)}`);
    }
  }
  sandboxComparisonText = fetchSummaryParts.join('; ') || 'Outbound fetch probes unavailable';

  const ssrfItems = Array.isArray(of.ssrf?.results)
    ? of.ssrf.results.map(item => `\`${item.url}\`: ${item.blocked ? `blocked (\`${formatErrorText(item.error)}\`)` : `HTTP ${item.httpStatus}`}`).join('; ')
    : (of.ssrf?.error ? `failed (\`${formatErrorText(of.ssrf.error)}\`)` : 'not run');

  const bodyDetail = !of.requestBody?.tested
    ? 'Not run (no reachable HTTPS echo target).'
    : (of.requestBody.smallestFailingBytes
      ? `Passed up to ${formatDetailBytes(of.requestBody.largestPassingBytes, rbPair.pass)}; stopped at ${formatDetailBytes(of.requestBody.smallestFailingBytes, rbPair.fail)} — classified as **\`${of.requestBody.failOutcomeClass}\`**` +
        (of.requestBody.failOutcomeClass === 'upstream_http_error'
          ? ` (remote HTTP ${of.requestBody.failHttpStatus} — lower bound for Telegram platform)`
          : (of.requestBody.failOutcomeClass === 'wall_timer_exceeded'
            ? ` (isolate 3 s Wall Timer hit during upload — NOT a \`fetch\` size cap)`
            : (of.requestBody.failOutcomeClass === 'memory_limit_exceeded'
              ? ` (isolate RAM OOM lower bound — isolate hit its memory limit allocating/buffering the request body, NOT a \`sdk.fetch\` body size cap; \`${formatErrorText(of.requestBody.error, 'Memory limit exceeded')}\`)`
              : ` (\`${formatErrorText(of.requestBody.error)}\`)`))) + '.'
      : `Passed up to ${formatDetailBytes(of.requestBody.largestPassingBytes, formatBytesHuman(of.requestBody.largestPassingBytes))} with no rejection.`);

  const redirectDetail = !of.redirects?.tested
    ? 'Not run (no reachable `/redirect/{n}` target).'
    : (of.redirects.smallestFailingHops
      ? `Passed **${of.redirects.largestPassingHops}** hops; failed at **${of.redirects.smallestFailingHops}** hops — classified as **\`${of.redirects.failOutcomeClass}\`** (\`${formatErrorText(of.redirects.error)}\`).`
      : `Passed up to **${of.redirects.largestPassingHops}** hops on \`${of.redirects.host}\`.`);

  const burstDetail = of.burst && Array.isArray(of.burst.runs) && of.burst.runs.length > 0
    ? of.burst.runs.map(r => {
        const statusSummary = formatHttpStatusCounts(r.httpStatusCounts);
        const extras = [
          `\`${r.outcomeClass}\``,
          ...(statusSummary ? [statusSummary] : []),
          ...(Number.isFinite(r.platformErrorCount) && r.platformErrorCount > 0
            ? [`platform errors: ${formatNumber(r.platformErrorCount)}`]
            : []),
          ...(r.stoppedByTimeBudget ? ['time-budget'] : []),
          ...(r.stoppedByFrozenClock ? ['frozen-clock'] : []),
        ];
        return `${r.requested} reqs → ${r.succeeded ?? 0}/${r.attempted ?? 0} ok (${extras.join(', ')})`;
      }).join('; ')
    : 'Not run.';

  sandboxDetailSection = [
    `- **\`/manage/run\` Request \`args\` JSON Size**: ${formatSizeBoundary(mp.argsSize, 'args')}.`,
    `- **\`/manage/run\` Request \`sources\` JS Size**: ${formatSizeBoundary(mp.sourcesSize, 'sources')}.`,
    `- **\`/manage/run\` Return JSON Payload Size**: ${formatSizeBoundary(mp.returnSize, 'return')}.`,
    `- **\`console.log\` Capture Limits**: Single-line: ${cl.singleLine?.truncated ? `truncated via \`M\` wire key at **${formatNumber(cl.singleLine.truncatedAtChars)} chars**` : `no truncation up to **${formatNumber(cl.singleLine?.maxCapturedChars)} chars**`}; Entry count: ${cl.entryCount?.capObserved ? `capped at **${formatNumber(cl.entryCount.maxCapturedEntries)} entries**` : `≥ **${formatNumber(cl.entryCount?.maxCapturedEntries)} entries**`}; Total captured bytes: ${cl.totalBytes?.capObserved ? `capped at **${formatBytesHuman(cl.totalBytes.maxCapturedBytes)}** (${formatNumber(cl.totalBytes.maxCapturedBytes)} bytes)` : `≥ **${formatBytesHuman(cl.totalBytes?.maxCapturedBytes)}**`}.`,
    `- **Outbound \`fetch\` Connectivity & SSRF**: Active test target: ${of.activeBase ? `\`${of.activeBase}\`` : 'none reachable'}. Private/loopback targets: ${ssrfItems}.`,
    `- **Outbound \`fetch\` Redirects**: ${redirectDetail}`,
    `- **Outbound \`fetch\` Concurrent Subrequest Burst (\`${of.burst?.target ?? 'n/a'}\`)**: ${burstDetail}`,
    `- **Outbound \`fetch\` Request Body Size**: ${bodyDetail}`,
  ].join('\n');
}

// --- 10. Deployed Platform Limits (Phase 2) ---
function formatDeployedByteLimit(obj, {
  passKey = 'maxPassedBytes',
  failKey = 'minFailedBytes',
  capBytesKey = null,
  stageKey = null,
} = {}) {
  if (!obj || typeof obj !== 'object') {
    return { compact: 'n/a', detail: 'Not measured' };
  }
  if (obj.skipped === true) {
    return {
      compact: 'skipped',
      detail: `Skipped (\`${obj.reason ?? 'skipped'}\`${obj.note ? ` — ${obj.note}` : ''})`,
    };
  }
  const pass = obj[passKey];
  const fail = obj[failKey];
  const hasPass = Number.isFinite(pass);
  const hasFail = Number.isFinite(fail);
  const stage = stageKey && typeof obj[stageKey] === 'string' && obj[stageKey] ? obj[stageKey] : null;
  const stageCompact = stage ? ` [${stage}]` : '';
  const stageDetail = stage ? ` at \`${stage}\` stage` : '';
  const errObj = obj.boundaryFailError ?? obj.firstFailError ?? obj.error ?? null;
  const errDetail = errObj ? ` (\`${formatErrorText(errObj)}\`)` : '';

  if (hasPass && hasFail) {
    const pair = formatBytePair(pass, fail);
    return {
      compact: `${pair.pass} pass / ${pair.fail} fail${stageCompact}`,
      detail: `${formatDetailBytes(pass, pair.pass)} pass / ${formatDetailBytes(fail, pair.fail)} fail${stageDetail}${errDetail}`,
    };
  }
  if (hasPass) {
    const hPass = formatBytesHuman(pass);
    const capNote = capBytesKey && Number.isFinite(obj[capBytesKey])
      ? ` (cap ${formatBytesHuman(obj[capBytesKey])} — lower bound)`
      : (obj.lowerBoundOnly ? ' (lower bound)' : '');
    return {
      compact: `≥ ${hPass}`,
      detail: `≥ ${formatDetailBytes(pass, hPass)}${capNote}`,
    };
  }
  if (hasFail) {
    const hFail = formatBytesHuman(fail);
    return {
      compact: `0 pass / ${hFail} fail${stageCompact}`,
      detail: `0 pass / ${formatDetailBytes(fail, hFail)} fail${stageDetail}${errDetail}`,
    };
  }
  return {
    compact: 'n/a',
    detail: errObj ? `Failed (\`${formatErrorText(errObj)}\`)` : 'Inconclusive',
  };
}

function formatDeployedCountLimit(obj, {
  passKey,
  failKey,
  capKey = 'cap',
  noun = 'items',
  stageKey = null,
} = {}) {
  if (!obj || typeof obj !== 'object') {
    return { compact: 'n/a', detail: 'Not measured' };
  }
  if (obj.skipped === true) {
    return {
      compact: 'skipped',
      detail: `Skipped (\`${obj.reason ?? 'skipped'}\`${obj.note ? ` — ${obj.note}` : ''})`,
    };
  }
  const pass = obj[passKey];
  const fail = obj[failKey];
  const hasPass = Number.isFinite(pass);
  const hasFail = Number.isFinite(fail);
  const stage = stageKey && typeof obj[stageKey] === 'string' && obj[stageKey] ? obj[stageKey] : null;
  const stageCompact = stage ? ` [${stage}]` : '';
  const stageDetail = stage ? ` at \`${stage}\` stage` : '';
  const errObj = obj.boundaryFailError ?? obj.firstFailError ?? obj.error ?? null;
  const errDetail = errObj ? ` (\`${formatErrorText(errObj)}\`)` : '';

  if (hasPass && hasFail) {
    return {
      compact: `${formatNumber(pass)} pass / ${formatNumber(fail)} fail${stageCompact}`,
      detail: `**${formatNumber(pass)}** ${noun} pass / **${formatNumber(fail)}** fail${stageDetail}${errDetail}`,
    };
  }
  if (hasPass) {
    const capNote = Number.isFinite(obj[capKey])
      ? ` (cap ${formatNumber(obj[capKey])} — lower bound)`
      : (obj.lowerBoundOnly ? ' (lower bound)' : '');
    return {
      compact: `≥ ${formatNumber(pass)} ${noun}`,
      detail: `≥ **${formatNumber(pass)}** ${noun}${capNote}`,
    };
  }
  if (hasFail) {
    return {
      compact: `0 pass / ${formatNumber(fail)} fail${stageCompact}`,
      detail: `0 pass / **${formatNumber(fail)}** ${noun} fail${stageDetail}${errDetail}`,
    };
  }
  return {
    compact: 'n/a',
    detail: errObj ? `Failed (\`${formatErrorText(errObj)}\`)` : 'Inconclusive',
  };
}

function formatQueuedMib(m) {
  if (!m || typeof m !== 'object') return { compact: 'n/a', detail: 'Not measured' };
  const hasPass = Number.isFinite(m.maxPassedMib);
  const hasFail = Number.isFinite(m.minFailedMib);
  if (hasPass && hasFail) {
    return {
      compact: `${formatNumber(m.maxPassedMib)}/${formatNumber(m.minFailedMib)} MiB`,
      detail: `**${formatNumber(m.maxPassedMib)} MiB** pass / **${formatNumber(m.minFailedMib)} MiB** fail`,
    };
  }
  if (hasPass) {
    const capNote = Number.isFinite(m.capMib) ? ` (cap ${formatNumber(m.capMib)} MiB — lower bound)` : ' (lower bound)';
    return {
      compact: `≥ ${formatNumber(m.maxPassedMib)} MiB`,
      detail: `≥ **${formatNumber(m.maxPassedMib)} MiB**${capNote}`,
    };
  }
  if (hasFail) {
    return {
      compact: `0/${formatNumber(m.minFailedMib)} MiB`,
      detail: `0 pass / **${formatNumber(m.minFailedMib)} MiB** fail`,
    };
  }
  return { compact: 'n/a', detail: 'Inconclusive' };
}

let deployedQueuedThresholdText = 'Not measured in this run';
let deployedQueuedBehaviorText = 'Run `TGCLOUD_ALLOW_DEPLOY=1 npm run probe -- deployed` (opt-in)';
let deployedQueuedNotesText = 'Real queued `tasks/probeWorker` CPU, wall-clock, memory, IPC & concurrency';
let deployedQueuedSource = 'not measured';

let deployedEnqueueThresholdText = 'Not measured in this run';
let deployedEnqueueBehaviorText = 'Run `TGCLOUD_ALLOW_DEPLOY=1 npm run probe -- deployed` (opt-in)';
let deployedEnqueueNotesText = 'Payload cap, per-run cap, 24 h delay, queue depth & cron schedule limits';
let deployedEnqueueSource = 'not measured';

let deployedBundleThresholdText = 'Not measured in this run';
let deployedBundleBehaviorText = 'Run `TGCLOUD_ALLOW_DEPLOY=1 npm run probe -- deployed` (opt-in)';
let deployedBundleNotesText = 'JS module/bundle limits and Mini App static site limits';
let deployedBundleSource = 'not measured';

let deployedDetailSection = '- **Status**: Not measured in this run. Execute `TGCLOUD_ALLOW_DEPLOY=1 npm run probe -- deployed` (or the opt-in `deployed` CI phase) on a disposable test bot to measure live queued `tasks/` worker limits, `tasks.enqueue` caps, cron schedules, and deploy bundle / Mini App static hosting boundaries.';

if (deployedLimits && typeof deployedLimits === 'object') {
  const v = deployedLimits.cliVersion || installedCliVersion;
  const deployedLiveSource = `live (v${v})`;
  deployedQueuedSource = deployedLiveSource;
  deployedEnqueueSource = deployedLiveSource;
  deployedBundleSource = deployedLiveSource;
  liveMetrics.push(`deployed (v${v})`);

  const groups = deployedLimits.groups && typeof deployedLimits.groups === 'object' ? deployedLimits.groups : {};
  const qt = groups.queuedTasks && typeof groups.queuedTasks === 'object' ? groups.queuedTasks : null;
  const el = groups.enqueueLimits && typeof groups.enqueueLimits === 'object' ? groups.enqueueLimits : null;
  const sc = groups.schedules && typeof groups.schedules === 'object' ? groups.schedules : null;
  const bs = groups.bundleStatic && typeof groups.bundleStatic === 'object' ? groups.bundleStatic : null;

  const section10Lines = [];

  // --- Group A: Queued Tasks + Concurrency Overlap ---
  const conc = el?.concurrency && typeof el.concurrency === 'object' ? el.concurrency : null;
  let concCompact = 'concurrency n/a';
  let concDetail = 'Not measured.';
  if (conc) {
    if (conc.skipped) {
      concCompact = `concurrency skipped (${conc.reason ?? 'skipped'})`;
      concDetail = `Skipped (\`${conc.reason ?? 'skipped'}\`${conc.note ? ` — ${conc.note}` : ''}).`;
    } else if (conc.enqueued === 0 && Array.isArray(conc.enqueueErrors) && conc.enqueueErrors.length > 0) {
      concCompact = 'concurrency 0 enqueued';
      concDetail = `0/${formatNumber(conc.requested)} enqueued (\`${conc.enqueueErrors.map(e => formatErrorText(e)).join('; ')}\`).`;
    } else {
      concCompact = `overlap=${formatNumber(conc.maxConcurrentOverlap)} (max running=${formatNumber(conc.maxObservedRunning)})`;
      const frozenNote = Number.isFinite(conc.clockFrozenIntervals) && conc.clockFrozenIntervals > 0
        ? `; ${formatNumber(conc.clockFrozenIntervals)} interval(s) had frozen \`Date.now()\``
        : '';
      concDetail = `Requested **${formatNumber(conc.requested)}** simultaneous slots: **${formatNumber(conc.enqueued)}** enqueued, **${formatNumber(conc.completed)}** completed; peak sweep-line overlap **\`maxConcurrentOverlap\`: ${formatNumber(conc.maxConcurrentOverlap)}**, peak queue gauge \`running\`: **${formatNumber(conc.maxObservedRunning)}**${frozenNote}.`;
    }
  }

  section10Lines.push('#### Group A — Real Queued `tasks/` Worker (`tasks/probeWorker`)');
  if (!qt) {
    deployedQueuedThresholdText = 'Not measured';
    deployedQueuedBehaviorText = concCompact;
    deployedQueuedNotesText = 'Group A absent from deployed-limits.json';
    section10Lines.push('- **Status**: Group A data not present in `reports/deployed-limits.json`.');
  } else if (qt.skipped) {
    const reasonLabel = qt.inSync === false ? '`in_sync: false`' : `\`${qt.reason ?? 'skipped'}\``;
    deployedQueuedThresholdText = `Skipped (${reasonLabel})`;
    deployedQueuedBehaviorText = concCompact;
    deployedQueuedNotesText = qt.inSync === false
      ? 'Another environment executes queued tasks (`npx tgcloud tasks sync` required)'
      : (qt.tasksStatusError ? `GET /manage/tasks failed (${formatErrorText(qt.tasksStatusError)})` : (qt.note ?? 'Group A skipped'));
    section10Lines.push(
      `- **Status**: Skipped cleanly (${reasonLabel}${qt.tasksStatusError ? `: \`${formatErrorText(qt.tasksStatusError)}\`` : ''})${qt.note ? ` — ${qt.note}` : ''}.`,
    );
  } else if (qt.abortedReason) {
    const smokeErr = formatErrorText(qt.smoke?.enqueueError, qt.abortedReason);
    deployedQueuedThresholdText = `Aborted (\`${qt.abortedReason}\`)`;
    deployedQueuedBehaviorText = `Smoke failed (\`${smokeErr}\`); ${concCompact}`;
    deployedQueuedNotesText = 'Remaining Group A probes aborted after smoke failure';
    section10Lines.push(
      `- **Smoke Probe**: Failed (\`${qt.abortedReason}\`, error: \`${smokeErr}\`); remaining Group A probes were aborted.`,
    );
  } else {
    // Smoke
    const smoke = qt.smoke && typeof qt.smoke === 'object' ? qt.smoke : null;
    if (smoke) {
      const dispatchNote = Number.isFinite(smoke.ctxDispatchLatencyMs)
        ? `, dispatch latency ${formatMsOrSec(smoke.ctxDispatchLatencyMs)}`
        : '';
      section10Lines.push(
        `- **Smoke & Dispatch**: ${smoke.ok ? `Passed (driver ${formatMsOrSec(smoke.driverElapsedMs)}, worker ${formatMsOrSec(smoke.workerElapsedMs)}${dispatchNote}).` : `Outcome \`${smoke.outcome ?? 'failed'}\`${smoke.enqueueError ? ` (\`${formatErrorText(smoke.enqueueError)}\`)` : ''}.`}`,
      );
    }

    // Memory
    const qHeap = formatQueuedMib(qt.memory?.heap);
    const qAb = formatQueuedMib(qt.memory?.arrayBuffer);
    section10Lines.push(
      `- **Queued Worker Memory**: JS Heap ${qHeap.detail}; ArrayBuffer ${qAb.detail}.`,
    );

    // CPU
    const slices = qt.cpu?.slices && typeof qt.cpu.slices === 'object' ? qt.cpu.slices : null;
    const syncConf = qt.cpu?.syncConfirmation && typeof qt.cpu.syncConfirmation === 'object' ? qt.cpu.syncConfirmation : null;
    let qCpuCompact = 'CPU n/a';
    let qCpuDetail = 'Not measured.';
    if (slices) {
      if (slices.stoppedByCap || slices.lowerBoundOnly) {
        const lbMs = Number.isFinite(slices.lowerBoundMs) ? slices.lowerBoundMs : slices.lastCompletedElapsedMs;
        qCpuCompact = `CPU ≥ ${formatMsOrSec(lbMs)} (cap)`;
        qCpuDetail = `Lower bound only (\`stoppedByCap: true\`, safety cap ${formatNumber(slices.maxCpuSecondsCap)} s): completed **${formatNumber(slices.lastCompletedSlice)} slices** (${formatNumber(slices.lastCompletedIterations)} iters, **${formatMsOrSec(lbMs)}**).`;
      } else if (slices.limitConfirmed) {
        const win = formatMsWindow(slices.lastCompletedElapsedMs, slices.driverObservedDrainMs);
        qCpuCompact = `CPU ${win}`;
        qCpuDetail = `Confirmed termination (\`${slices.outcome ?? 'killed'}\`): window **${win}** (last completed slice #${formatNumber(slices.lastCompletedSlice)}, ${formatNumber(slices.lastCompletedIterations)} iters).`;
      } else {
        qCpuCompact = `CPU ${slices.outcome ?? 'n/a'}`;
        qCpuDetail = `Outcome \`${slices.outcome ?? 'unknown'}\`${slices.timedOut ? ' (timed out)' : ''}.`;
      }
      if (syncConf) {
        if (syncConf.skipped) {
          qCpuDetail += ` \`cpu-sync\` skipped (\`${syncConf.reason ?? 'skipped'}\`).`;
        } else {
          const p = syncConf.passProbe;
          const f = syncConf.failProbe;
          const passPart = p
            ? `0.7× (${formatNumber(p.iterations)} iters)=${p.ok ? `pass (${formatMsOrSec(p.elapsedMs)})` : `\`${p.outcome ?? 'fail'}\``}`
            : '0.7×=n/a';
          const failPart = f
            ? `1.4× (${formatNumber(f.iterations)} iters)=${f.ok ? `pass (${formatMsOrSec(f.elapsedMs)})` : `\`${f.outcome ?? 'fail'}\` (drain ${formatMsOrSec(f.driverObservedDrainMs)})`}`
            : `1.4×=skipped (\`${syncConf.reason ?? 'cap'}\`)`;
          qCpuDetail += ` \`cpu-sync\`: ${passPart}; ${failPart}${syncConf.confirmedContinuousLimit ? ' — continuous CPU ceiling confirmed' : ''}.`;
        }
      }
    }
    section10Lines.push(`- **Queued Worker CPU (\`cpu-slices\` / \`cpu-sync\`)**: ${qCpuDetail}`);

    // Wall-Clock
    const wc = qt.wallClock && typeof qt.wallClock === 'object' ? qt.wallClock : null;
    let qWallCompact = 'Wall n/a';
    let qWallDetail = 'Not measured.';
    let wallNotesTag = '';
    if (wc) {
      const mode = wc.modeUsed ?? 'unknown';
      const hostNote = wc.host ? ` via \`${wc.host}\`` : '';
      const fbNote = wc.fallbackReason ? `, fallback: \`${wc.fallbackReason}\`` : '';
      const sdkIoCaveat = wc.modeUsed === 'sdk-io'
        ? ' Caveat: `sdk-io` fallback mode performs repeated SDK calls, so termination could reflect CPU limits rather than a pure wall-clock ceiling.'
        : '';
      if (wc.clockFrozenInQueuedTask) {
        qWallCompact = `Wall clock-frozen (\`${mode}\`)`;
        wallNotesTag = '; `Date.now()` frozen in queued task';
        qWallDetail = `\`Date.now()\` remained frozen across async I/O inside the queued worker (\`stopReason: clock-frozen\`, mode \`${mode}\`${hostNote}${fbNote}, ${formatNumber(wc.calls)} calls) — wall-clock ceiling could not be timed by worker clock.${wc.note ? ` ${wc.note}` : ''}`;
      } else if (wc.limitConfirmed) {
        const win = formatMsWindow(wc.lastHeartbeatElapsedMs, wc.driverObservedDrainMs);
        qWallCompact = `Wall ${win} (\`${mode}\`)`;
        qWallDetail = `Confirmed termination (\`${wc.outcome ?? 'killed'}\`, mode \`${mode}\`${hostNote}${fbNote}): window **${win}** (${formatNumber(wc.heartbeats)} heartbeats, ${formatNumber(wc.calls)} calls).${sdkIoCaveat}`;
      } else if (wc.lowerBoundOnly) {
        const lbMs = Number.isFinite(wc.lowerBoundMs) ? wc.lowerBoundMs : wc.lastHeartbeatElapsedMs;
        qWallCompact = `Wall ≥ ${formatMsOrSec(lbMs)} (\`${mode}\`, cap)`;
        qWallDetail = `Lower bound only (reached ${formatNumber(wc.targetSecondsCap)} s cap, mode \`${mode}\`${hostNote}${fbNote}): **≥ ${formatMsOrSec(lbMs)}** (${formatNumber(wc.heartbeats)} heartbeats, ${formatNumber(wc.calls)} calls).${sdkIoCaveat}`;
      } else {
        qWallCompact = `Wall ${wc.outcome ?? 'n/a'} (\`${mode}\`)`;
        qWallDetail = `Outcome \`${wc.outcome ?? 'unknown'}\` (mode \`${mode}\`${hostNote}${fbNote}, ${formatNumber(wc.calls)} calls${wc.timedOut ? ', timed out' : ''}).${sdkIoCaveat}`;
      }
    }
    section10Lines.push(`- **Queued Worker Wall-Clock**: ${qWallDetail}`);

    // IPC
    const ipc = qt.ipc && typeof qt.ipc === 'object' ? qt.ipc : null;
    let ipcCompact = 'IPC n/a';
    let ipcDetail = 'Not measured.';
    if (ipc) {
      const fmtIpcSide = (label, side, requireSeed = false) => {
        if (!side || typeof side !== 'object') return { compact: `${label}: n/a`, detail: `\`${label}\`: not run` };
        if (requireSeed && side.seeded === false) {
          return {
            compact: `${label}: seed failed`,
            detail: `\`${label}\`: KV scratch seed failed (\`${formatErrorText(side.seedError)}\`)`,
          };
        }
        const s31 = side.at31?.ok ? 'pass' : (side.at31?.outcome ?? 'fail');
        const s32 = side.at32?.ok ? 'pass' : (side.at32?.outcome ?? 'fail');
        const bTag = side.twoMiBBoundaryObserved ? ' (2 MiB boundary confirmed)' : '';
        return {
          compact: `${label} 31=${s31}/32=${s32}`,
          detail: `\`${label}\` 31×64 KiB=${s31} / 32×64 KiB=${s32}${bTag}`,
        };
      };
      const dbSide = fmtIpcSide('db.all', ipc.dbAll, false);
      const kvSide = fmtIpcSide('kv.getMany', ipc.kvGetMany, true);
      ipcCompact = `${dbSide.compact}; ${kvSide.compact}`;
      ipcDetail = `${dbSide.detail}; ${kvSide.detail}.`;
    }
    section10Lines.push(`- **Queued Worker IPC (31 vs 32 × 64 KiB)**: ${ipcDetail}`);

    deployedQueuedThresholdText = `${qCpuCompact}; ${qWallCompact}; Heap ${qHeap.compact}; AB ${qAb.compact}`;
    deployedQueuedBehaviorText = `${ipcCompact}; ${concCompact}`;
    deployedQueuedNotesText = `Real queued worker (\`tasks/probeWorker\`)${smoke?.ok && Number.isFinite(smoke.ctxDispatchLatencyMs) ? `, dispatch ${formatMsOrSec(smoke.ctxDispatchLatencyMs)}` : ''}${wallNotesTag}`;
  }

  // --- Group B: tasks.enqueue & Concurrency ---
  section10Lines.push('');
  section10Lines.push('#### Group B — `tasks.enqueue` & Concurrency Limits');
  section10Lines.push(`- **Queued Task Concurrency (20 simultaneous slots)**: ${concDetail}`);

  const pr = el?.perRunCap && typeof el.perRunCap === 'object' ? el.perRunCap : null;
  let perRunCompact = 'per-run n/a';
  let perRunDetail = 'Not measured.';
  if (pr) {
    const seq = pr.sequential && typeof pr.sequential === 'object' ? pr.sequential : {};
    const par = pr.parallel && typeof pr.parallel === 'object' ? pr.parallel : {};
    if (pr.confirmedCapAt10) {
      perRunCompact = '10/run confirmed';
      perRunDetail = `Confirmed **10 enqueues/run** (sequential: 10 succeeded, 11th failed with \`${formatErrorText(seq.error)}\`; parallel 12: ${formatNumber(par.succeeded)} succeeded / ${formatNumber(par.failed)} failed).`;
    } else if (Number.isFinite(pr.perRunCap)) {
      perRunCompact = `${formatNumber(pr.perRunCap)}/run`;
      perRunDetail = `Capped at **${formatNumber(pr.perRunCap)}/run** (sequential first fail #${formatNumber(seq.firstFailedAt)}: \`${formatErrorText(seq.error)}\`; parallel ${formatNumber(par.requested)}: ${formatNumber(par.succeeded)} ok / ${formatNumber(par.failed)} failed).`;
    } else {
      perRunCompact = `≥ ${formatNumber(seq.succeeded)}/run`;
      perRunDetail = `Sequential ${formatNumber(seq.succeeded)}/${formatNumber(seq.requested)} ok; parallel ${formatNumber(par.succeeded)}/${formatNumber(par.requested)} ok${seq.error ? ` (\`${formatErrorText(seq.error)}\`)` : ''}.`;
    }
  }
  section10Lines.push(`- **Per-Run Enqueue Cap**: ${perRunDetail}`);

  const pb = formatDeployedByteLimit(el?.payloadBytes);
  section10Lines.push(`- **\`tasks.enqueue\` Payload JSON Size**: ${pb.detail}.`);

  const db = el?.delayBoundary && typeof el.delayBoundary === 'object' ? el.delayBoundary : null;
  let delayCompact = '24 h delay n/a';
  let delayDetail = 'Not measured.';
  if (db) {
    if (db.maxDelaySecondsConfirmed) {
      delayCompact = '86,400 s confirmed';
      delayDetail = `Confirmed **86,400 s (24 h)** ceiling: \`delay: 86,400\` passed; \`delay: 86,401\` rejected (\`${formatErrorText(db.delay86401?.error)}\`); \`at: now + 86,405 s\` rejected (\`${formatErrorText(db.atPlus86405?.error)}\`).`;
    } else {
      delayCompact = `86,400s=${db.delay86400?.ok ? 'ok' : 'fail'}/86,401s=${db.delay86401?.ok ? 'ok' : 'fail'}`;
      delayDetail = `\`delay: 86,400\`=${db.delay86400?.ok ? 'pass' : `fail (\`${formatErrorText(db.delay86400?.error)}\`)`}; \`delay: 86,401\`=${db.delay86401?.ok ? 'pass' : `rejected (\`${formatErrorText(db.delay86401?.error)}\`)`}; \`at + 86,405 s\`=${db.atPlus86405?.ok ? 'pass' : `rejected (\`${formatErrorText(db.atPlus86405?.error)}\`)`}.`;
    }
  }
  section10Lines.push(`- **24 h Delay / \`at\` Boundary**: ${delayDetail}`);

  const qd = el?.queueDepth && typeof el.queueDepth === 'object' ? el.queueDepth : null;
  let qdCompact = 'queue depth n/a';
  let qdDetail = 'Not measured.';
  if (qd) {
    const throttleCompact = qd.throttledByManageRun ? ' [throttledByManageRun]' : '';
    const throttleDetail = qd.throttledByManageRun
      ? ' **Note:** hit `/manage/run` HTTP 429 rate-limiting (`throttledByManageRun: true`), so this reflects driver throttling rather than a confirmed queue-depth cap.'
      : '';
    if (qd.limitConfirmed) {
      qdCompact = `queue depth ${formatNumber(qd.enqueuedInTest)} (peak ${formatNumber(qd.maxObservedPending)})${throttleCompact}`;
      qdDetail = `Confirmed cap after **${formatNumber(qd.enqueuedInTest)}** enqueued (peak pending **${formatNumber(qd.maxObservedPending)}**, final pending ${formatNumber(qd.finalPending)}, delay ${formatNumber(qd.delaySeconds)} s) — error: \`${formatErrorText(qd.firstTaskError)}\`.${throttleDetail}`;
    } else {
      qdCompact = `queue depth ≥ ${formatNumber(qd.enqueuedInTest)} (peak ${formatNumber(qd.maxObservedPending)})${throttleCompact}`;
      const rpcErrNote = qd.rpcError ? `, RPC error: \`${formatErrorText(qd.rpcError)}\`` : '';
      qdDetail = `Lower bound: **≥ ${formatNumber(qd.enqueuedInTest)}** enqueued (peak pending **${formatNumber(qd.maxObservedPending)}**, cap ${formatNumber(qd.maxDepthCap)}, stop: \`${qd.stopReason ?? 'cap-reached'}\`${rpcErrNote}).${throttleDetail}`;
    }
  }
  section10Lines.push(`- **Bounded Pending Queue Depth**: ${qdDetail}`);

  // --- Group C: Schedules ---
  section10Lines.push('');
  section10Lines.push('#### Group C — Cron Schedules (`tgcloud.jsonc` / `/manage/deploy`)');

  const schedCount = formatDeployedCountLimit(sc?.maxCount, {
    passKey: 'maxPassedCount',
    failKey: 'minFailedCount',
    noun: 'schedules',
  });
  const schedInput = formatDeployedByteLimit(sc?.maxInputBytes);
  const snb = sc?.nameLengthBoundary && typeof sc.nameLengthBoundary === 'object' ? sc.nameLengthBoundary : null;
  let schedNameCompact = 'name n/a';
  let schedNameDetail = 'Not measured.';
  if (snb) {
    if (snb.confirmedBoundary64) {
      schedNameCompact = '64 chars pass / 65 fail';
      schedNameDetail = `Confirmed **64-char** cap: 64 chars passed, 65 chars rejected (\`${formatErrorText(snb.at65?.error)}\`).`;
    } else {
      schedNameCompact = `64=${snb.at64?.ok ? 'ok' : 'fail'}/65=${snb.at65?.ok ? 'ok' : 'fail'}`;
      schedNameDetail = `64 chars=${snb.at64?.ok ? 'pass' : `fail (\`${formatErrorText(snb.at64?.error)}\`)`}; 65 chars=${snb.at65?.ok ? 'pass' : `rejected (\`${formatErrorText(snb.at65?.error)}\`)`}.`;
    }
  }
  section10Lines.push(`- **Max Schedule Count**: ${schedCount.detail}.`);
  section10Lines.push(`- **Max Schedule \`input\` JSON Size**: ${schedInput.detail}.`);
  section10Lines.push(`- **Schedule Name Length**: ${schedNameDetail}`);
  if (sc?.reset && sc.reset.ok === false) {
    section10Lines.push(`- **Schedule Reset Warning**: Failed to clear probe schedules (\`${formatErrorText(sc.reset.error)}\`).`);
  }

  deployedEnqueueThresholdText = `payload ${pb.compact}; ${perRunCompact}; ${delayCompact}; ${qdCompact}`;
  deployedEnqueueBehaviorText = `schedules: count ${schedCount.compact}; input ${schedInput.compact}; name ${schedNameCompact}`;
  deployedEnqueueNotesText = qd?.throttledByManageRun
    ? 'Queue depth lower bound stopped by `/manage/run` HTTP 429 (`throttledByManageRun`)'
    : 'Deployed `tasks.enqueue` & `POST /manage/deploy` schedule caps';

  // --- Group D: Deploy Bundle & Static Mini App ---
  section10Lines.push('');
  section10Lines.push('#### Group D — Deploy Bundle & Static Mini App Hosting');

  const sm = bs?.singleModuleCap && typeof bs.singleModuleCap === 'object' ? bs.singleModuleCap : null;
  let singleModCompact = '1-mod n/a';
  let singleModDetail = 'Not measured.';
  if (sm) {
    const b1 = Number.isFinite(sm.at1MiB?.bytes) ? sm.at1MiB.bytes : MiB;
    const b2 = Number.isFinite(sm.at1MiBPlus1?.bytes) ? sm.at1MiBPlus1.bytes : MiB + 1;
    const pair = formatBytePair(b1, b2);
    if (sm.confirmed1MiBCap) {
      singleModCompact = `${pair.pass} pass / ${pair.fail} fail`;
      singleModDetail = `Confirmed exact **1 MiB** cap: ${formatDetailBytes(b1, pair.pass)} passed / ${formatDetailBytes(b2, pair.fail)} rejected (\`${formatErrorText(sm.at1MiBPlus1?.error)}\`).`;
    } else {
      singleModCompact = `${pair.pass}=${sm.at1MiB?.ok ? 'ok' : 'fail'}/${pair.fail}=${sm.at1MiBPlus1?.ok ? 'ok' : 'fail'}`;
      singleModDetail = `${formatDetailBytes(b1, pair.pass)}=${sm.at1MiB?.ok ? 'pass' : `fail (\`${formatErrorText(sm.at1MiB?.error)}\`)`}; ${formatDetailBytes(b2, pair.fail)}=${sm.at1MiBPlus1?.ok ? 'pass' : `fail (\`${formatErrorText(sm.at1MiBPlus1?.error)}\`)`}.`;
    }
  }
  const modCount = formatDeployedCountLimit(bs?.maxModuleCount, {
    passKey: 'maxPassedTotalModules',
    failKey: 'minFailedTotalModules',
    noun: 'modules',
  });
  const totalBundle = formatDeployedByteLimit(bs?.maxTotalBundleSize, {
    passKey: 'maxPassedTotalBytes',
    failKey: 'minFailedTotalBytes',
  });
  const staticSingle = formatDeployedByteLimit(bs?.staticSingleFileSize, {
    passKey: 'maxPassedBytes',
    failKey: 'minFailedBytes',
    capBytesKey: 'capBytes',
    stageKey: 'rejectionStage',
  });
  const staticFiles = formatDeployedCountLimit(bs?.staticFileCount, {
    passKey: 'maxPassedFiles',
    failKey: 'minFailedFiles',
    noun: 'files',
    stageKey: 'rejectionStage',
  });
  const staticTotal = formatDeployedByteLimit(bs?.staticTotalSiteSize, {
    passKey: 'maxPassedBytes',
    failKey: 'minFailedBytes',
    capBytesKey: 'capBytes',
    stageKey: 'rejectionStage',
  });

  const bundleMeta = bs?.maxTotalBundleSize && typeof bs.maxTotalBundleSize === 'object'
    ? ` (base modules: ${formatBytesHuman(bs.maxTotalBundleSize.baseBytes ?? 0)}${Number.isFinite(bs.maxTotalBundleSize.refinementStepBytes) ? `, ${formatBytesHuman(bs.maxTotalBundleSize.refinementStepBytes)} step` : ''})`
    : '';
  const staticSingleMeta = Number.isFinite(bs?.staticSingleFileSize?.refinementGranularityBytes)
    ? ` (${formatStrideLabel(bs.staticSingleFileSize.refinementGranularityBytes)} granularity)`
    : '';
  const staticFilesMeta = Number.isFinite(bs?.staticFileCount?.totalBlobUploads)
    ? ` (${formatNumber(bs.staticFileCount.totalBlobUploads)} blob upload(s))`
    : '';
  const staticTotalMeta = bs?.staticTotalSiteSize && !bs.staticTotalSiteSize.skipped && Number.isFinite(bs.staticTotalSiteSize.chunkSizeBytes)
    ? ` (chunk size ${formatBytesHuman(bs.staticTotalSiteSize.chunkSizeBytes)})`
    : '';

  section10Lines.push(`- **Single JS Module Size Cap**: ${singleModDetail}`);
  section10Lines.push(`- **Max JS Module Count**: ${modCount.detail}.`);
  section10Lines.push(`- **Max Total JS Bundle Size**: ${totalBundle.detail}${bundleMeta}.`);
  section10Lines.push(`- **Static Mini App Single-File Size**: ${staticSingle.detail}${staticSingleMeta}.`);
  section10Lines.push(`- **Static Mini App File Count**: ${staticFiles.detail}${staticFilesMeta}.`);
  section10Lines.push(`- **Static Mini App Total Site Size**: ${staticTotal.detail}${staticTotalMeta}.`);
  if (bs?.reset && bs.reset.ok === false) {
    section10Lines.push(`- **Bundle/Static Reset Warning**: Failed to reset probe modules/static (\`${formatErrorText(bs.reset.error)}\`).`);
  }

  deployedBundleThresholdText = `1-mod ${singleModCompact}; mods ${modCount.compact}; bundle ${totalBundle.compact}`;
  deployedBundleBehaviorText = `static file ${staticSingle.compact}; count ${staticFiles.compact}; site ${staticTotal.compact}`;
  deployedBundleNotesText = 'Stages `[prepare|upload|deploy]` mark where static limits reject';

  deployedDetailSection = section10Lines.join('\n');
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

let deployedCleanupLine;
if (deployedState && typeof deployedState === 'object') {
  const statusText = deployedState.cleaned ? 'confirmed cleaned' : 'WARNING — cleanup not confirmed';
  const detailParts = [`prefix \`${deployedState.kvPrefix ?? 'unknown'}\``];
  const ver = deployedState.verification && typeof deployedState.verification === 'object' ? deployedState.verification : null;
  if (ver) {
    const rem = Array.isArray(ver.remainingProbeModules) ? ver.remainingProbeModules.length : null;
    detailParts.push(
      rem !== null
        ? `${rem} probe module(s) remaining`
        : `verification=${ver.ok ? 'ok' : `failed (${formatErrorText(ver.error)})`}`,
    );
  }
  if (typeof deployedState.backupUsed === 'boolean') {
    detailParts.push(`backup ${deployedState.backupUsed ? 'restored' : 'not used'}`);
  }
  if (typeof deployedState.backupRemoved === 'boolean') {
    detailParts.push(`temp backup ${deployedState.backupRemoved ? 'removed' : 'retained'}`);
  }
  if (deployedState.staticFallbackUsed) {
    detailParts.push('WARNING: static restore fallback (`static: { hash: false }`) used');
  }
  const warnList = Array.isArray(deployedState.warnings)
    ? deployedState.warnings.filter(Boolean).map(w => formatErrorText(w))
    : [];
  const errList = Array.isArray(deployedState.cleanupErrors)
    ? deployedState.cleanupErrors.filter(Boolean).map(e => `${e && typeof e === 'object' && e.step ? `${e.step}: ` : ''}${formatErrorText(e)}`)
    : [];
  const suffixParts = [];
  if (warnList.length > 0) suffixParts.push(`Warnings: ${warnList.join('; ')}`);
  if (errList.length > 0) suffixParts.push(`Errors: ${errList.join('; ')}`);
  deployedCleanupLine = `- Deployed Phase 2 state (\`reports/deployed-state.json\`): **${statusText}** (${detailParts.join('; ')}).${suffixParts.length > 0 ? ` ${suffixParts.join(' ')}` : ''}`;
} else if (deployedLimits?.cleanup && typeof deployedLimits.cleanup === 'object') {
  const cl = deployedLimits.cleanup;
  const statusText = cl.cleaned ? 'confirmed cleaned' : 'WARNING — cleanup not confirmed';
  const extra = [];
  if (cl.staticFallbackUsed) extra.push('WARNING: static restore fallback (`static: { hash: false }`) used');
  const warnList = Array.isArray(cl.warnings) ? cl.warnings.filter(Boolean).map(w => formatErrorText(w)) : [];
  if (warnList.length > 0) extra.push(`Warnings: ${warnList.join('; ')}`);
  deployedCleanupLine = `- Deployed Phase 2 state (\`reports/deployed-state.json\`): file not present; \`deployed-limits.json\` reports **${statusText}**${extra.length > 0 ? ` (${extra.join('; ')})` : ''}.`;
} else {
  deployedCleanupLine = '- Deployed Phase 2 state (`reports/deployed-state.json`): not present in this run.';
}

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
| **ArrayBuffer & Wasm Memory** | ${bufferThresholdText} | ${bufferBehaviorText} | ${bufferComparisonText} | ${bufferSource} |
| **Synchronous CPU Time** | ${cpuThresholdText} | ${cpuBehaviorText} | ${cpuComparisonText} | ${cpuSource} |
| **Wall-Clock Timer** | ${wallThresholdText} | ${wallBehaviorText} | ${wallComparisonText} | ${wallSource} |
| **SQLite BLOB Storage** | ${storageThresholdText} | ${storageBehaviorText} | ${storageComparisonText} | ${storageSource} |
| **Concurrency Ceiling** | ${concurrencyCeilingText} | ${concurrencyBehaviorText} | ${concurrencyComparisonText} | ${concurrencySource} |
| **Volatile Cache (\`sdk/cache\`)** | ${cacheThresholdText} | ${cacheBehaviorText} | ${cacheComparisonText} | ${cacheSource} |
| **Persistent KV (\`sdk/kv\`)** | ${kvThresholdText} | ${kvBehaviorText} | ${kvComparisonText} | ${kvSource} |
| **Background Tasks (\`tasks/\`)** | ${tasksThresholdText} | ${tasksBehaviorText} | ${tasksComparisonText} | ${tasksSource} |
| **Sandbox & \`/manage/run\`** | ${sandboxThresholdText} | ${sandboxBehaviorText} | ${sandboxComparisonText} | ${sandboxSource} |
| **Queued Tasks (Deployed \`tasks/\`)** | ${deployedQueuedThresholdText} | ${deployedQueuedBehaviorText} | ${deployedQueuedNotesText} | ${deployedQueuedSource} |
| **\`tasks.enqueue\` & Schedules (Deployed)** | ${deployedEnqueueThresholdText} | ${deployedEnqueueBehaviorText} | ${deployedEnqueueNotesText} | ${deployedEnqueueSource} |
| **Deploy Bundle & Static Mini App** | ${deployedBundleThresholdText} | ${deployedBundleBehaviorText} | ${deployedBundleNotesText} | ${deployedBundleSource} |

---

## Detailed Investigation & Analysis

### 1. JavaScript Heap Memory
- **Element Workload**: Non-typed JavaScript arrays holding numeric values (\`Array(1024 * 1024 / 8)\`).
- **Observed Ceiling**: Workload allocations up to **${heapPassing} MiB** pass all integrity checks consistently.
- **Failure Trigger**: Exceeding **${heapFailing} MiB** immediately terminates the isolate with \`${heapError}\`.
- **Architectural Note**: This represents the usable JS element payload within the V8 isolate; runtime internal metadata and SDK objects reduce raw headroom.

### 2. Binary ArrayBuffer & WebAssembly Memory
${bufferDetailSection}

### 3. Continuous Synchronous CPU Time & Wall-Clock Timer
- **Workload**: Deterministic PRNG (\`xorshift32\`) compute loops without I/O or asynchronous pauses.
- **CPU Limit Enforcement**: The server's monotonic runtime monitor forcefully terminates execution at **${cpuThresholdText}** with \`${cpuError}\`.
- **Clock Behavior**: Inside synchronous execution, \`Date.now()\` remains frozen and \`performance.now()\` is unavailable in the sandbox, confirming time slicing is enforced externally by the container supervisor.
${cpuThroughputLine}
${wallDetailLine}

### 4. SQLite Persistent Storage Quota & Boundaries
- **Probe Table Architecture**: Randomly generated probe table \`__tg_probe_<hex>\` populated with 64 KiB BLOBs via SQLite recursive CTEs.
- **Capacity Ceiling**: Successfully stores **${storageThresholdText}** of raw binary payload.
- **Enforcement Error**: Any subsequent insert encounters:
  \`\`\`text
  ${storageError}
  \`\`\`
- **Database Administration**: Administrative PRAGMAs (\`page_size\`, \`page_count\`, \`freelist_count\`), \`VACUUM\`, and \`SAVEPOINT\` are strictly denied by SQLite authorizer hooks. Logical cleanup via \`DROP TABLE\` successfully reclaims logical table space.
${sqliteExtraLines.length > 0 ? sqliteExtraLines.join('\n') : ''}

### 5. Concurrency & Management API Rate Limits
${concurrencyDetailSection}

### 6. Volatile Cache (\`sdk/cache\`)
${cacheDetailSection}

### 7. Persistent Key-Value Store (\`sdk/kv\`)
${kvDetailSection}

### 8. Background Tasks & Schedules (\`tasks/\` & \`sdk/tasks\`)
${tasksDetailSection}

### 9. Sandbox, \`/manage/run\`, Logging & Outbound \`fetch\` Limits
${sandboxDetailSection}

### 10. Deployed Platform Limits (Phase 2)
${deployedDetailSection}

---

## Safety & Cleanup Verification
${sqliteCleanupLine}
${kvCleanupLine}
${deployedCleanupLine}
`;

await mkdir(path.dirname(outputPath), { recursive: true });
await writeFile(outputPath, reportMarkdown, 'utf8');
console.log(`Successfully generated synthesis report at: ${outputPath}`);

if (process.env.GITHUB_STEP_SUMMARY) {
  await appendFile(process.env.GITHUB_STEP_SUMMARY, reportMarkdown + '\n', 'utf8');
  console.log('Appended synthesis report to $GITHUB_STEP_SUMMARY');
}
