import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  requestProbe as defaultRequestProbe,
  probeAppId as defaultProbeAppId,
} from './rpc.mjs';
import { getInstalledCliVersion } from './cli-version.mjs';

const KiB = 1024;
const MiB = 1024 ** 2;
const GiB = 1024 ** 3;
const WASM_PAGE_BYTES = 64 * KiB;
const cliVersion = getInstalledCliVersion();

async function writeJsonAtomic(filePath, data) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    await writeFile(tmpPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
    await rename(tmpPath, filePath);
  } catch (error) {
    await unlink(tmpPath).catch(() => {});
    throw error;
  }
}

function allocationFailure(result) {
  if (result.ok) return false;
  if (/binary:allocate:.*(?:RangeError|allocation|length)/i.test(result.error ?? '')) return true;
  if (/Terminated: Memory limit exceeded/i.test(result.error ?? '')) return true;
  const messages = (result.logs ?? []).map(entry => entry.m ?? entry.M ?? '');
  return result.error === 'Terminated: Memory limit exceeded' &&
    messages.some(message => message.startsWith('binary:allocate '));
}

function isCpuTimerFailure(res) {
  if (!res || (res.ok && res.value?.ok !== false)) return false;
  return /CPU timer exceeded/i.test(`${res.error ?? ''} ${res.value?.error?.message ?? ''}`);
}

function isMemoryFailure(res) {
  if (!res || (res.ok && res.value?.ok !== false)) return false;
  if (isCpuTimerFailure(res)) return false;
  const text = `${res.error ?? ''} ${res.value?.error?.name ?? ''} ${res.value?.error?.message ?? ''}`;
  return /Memory limit exceeded|RangeError|out of memory|OOM|could not allocate|allocation|memory/i.test(text);
}

function summarizeFailure(res) {
  if (!res) return null;
  if (res.ok && res.value?.error) return res.value.error;
  if (res.ok) return null;
  return {
    message: res.error ?? 'Unknown error',
    type: res.errorType ?? null,
    httpStatus: res.httpStatus ?? null,
    serverMs: res.serverMs ?? null,
    parameters: res.parameters ?? null,
  };
}

export async function discoverBuffers({
  reportsDir = 'reports',
  requestProbe = defaultRequestProbe,
  probeAppId = defaultProbeAppId,
  log = (line) => console.log(line),
  granularityBytes = 64 * KiB,
} = {}) {
  const boundaryOutput = path.join(reportsDir, 'buffer-boundary.json');
  const limitsOutput = path.join(reportsDir, 'buffer-limits.json');
  let history;
  try {
    history = JSON.parse(await readFile(boundaryOutput, 'utf8'));
    if (!Array.isArray(history)) history = [];
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    history = [];
  }

  const recordRun = async (input, opts = {}) => {
    const res = await requestProbe(input, opts);
    history.push(res);
    await writeJsonAtomic(boundaryOutput, history);
    log(JSON.stringify({
      kind: input.kind,
      bytes: input.bytes ?? (input.pages ? input.pages * WASM_PAGE_BYTES : undefined),
      pages: input.pages,
      touch: input.touch,
      strideBytes: input.strideBytes,
      mode: input.mode,
      runtime: opts.runtime ?? 'sdk',
      ok: Boolean(res.ok && (res.value?.ok !== false)),
      serverMs: res.serverMs ?? null,
      error: res.ok ? (res.value?.error?.message ?? null) : res.error,
    }));
    return res;
  };

  async function probeArrayBufferTouch(touch) {
    const primaryBrackets = [64 * MiB, 127 * MiB, 128 * MiB, 256 * MiB, 512 * MiB, GiB];
    let low = 0;
    let high = null;
    let highError = null;
    let lastPassResult = null;

    for (const bytes of primaryBrackets) {
      const input = { kind: 'binary', bytes, touch };
      if (touch === 'edges') input.settle = false;
      const res = await recordRun(input);
      if (res.ok) {
        low = bytes;
        lastPassResult = res;
      } else {
        high = bytes;
        highError = summarizeFailure(res);
        break;
      }
    }

    // If even 64 MiB failed, descend to bracket a passing lower bound.
    if (low === 0 && high !== null) {
      for (const bytes of [32 * MiB, 16 * MiB, 4 * MiB, MiB]) {
        const input = { kind: 'binary', bytes, touch };
        const res = await recordRun(input);
        if (res.ok) {
          low = bytes;
          lastPassResult = res;
          break;
        }
        high = bytes;
        highError = summarizeFailure(res);
      }
    }

    // If 1 GiB passed, continue ascending toward 8 GiB.
    if (high === null && low >= GiB) {
      const upperBrackets = touch === 'fill'
        ? [2 * GiB, 4 * GiB, 6 * GiB, 8 * GiB]
        : [2 * GiB, 4 * GiB, 8 * GiB, 8 * GiB + 1];
      for (const bytes of upperBrackets) {
        const input = { kind: 'binary', bytes, touch };
        const res = await recordRun(input);
        if (res.ok) {
          low = bytes;
          lastPassResult = res;
        } else {
          high = bytes;
          highError = summarizeFailure(res);
          break;
        }
      }
    }

    if (low > 0 && high !== null) {
      while (high - low > granularityBytes) {
        const mid = low + Math.floor((high - low) / 2);
        const alignedMid = granularityBytes >= 4096
          ? Math.max(low + 1, Math.floor(mid / 4096) * 4096)
          : mid;
        const candidate = alignedMid >= high ? mid : alignedMid;
        const res = await recordRun({ kind: 'binary', bytes: candidate, touch });
        if (res.ok) {
          low = candidate;
          lastPassResult = res;
        } else {
          high = candidate;
          highError = summarizeFailure(res);
        }
      }
    }

    // Confirm boundary with 1 MiB chunking and minimal (no-SDK) runtime.
    let chunkedAtLow = null;
    let chunkedAtHigh = null;
    let minimalAtLow = null;
    let minimalAtHigh = null;
    if (low > 0) {
      const cLow = await recordRun({ kind: 'binary', bytes: low, chunkBytes: MiB, touch });
      chunkedAtLow = { bytes: low, ok: cLow.ok, serverMs: cLow.serverMs ?? null, error: summarizeFailure(cLow) };
      const mLow = await recordRun({ kind: 'binary', bytes: low, touch }, { runtime: 'minimal' });
      minimalAtLow = { bytes: low, ok: mLow.ok, serverMs: mLow.serverMs ?? null, error: summarizeFailure(mLow) };
    }
    if (high !== null) {
      const cHigh = await recordRun({ kind: 'binary', bytes: high, chunkBytes: MiB, touch });
      chunkedAtHigh = { bytes: high, ok: cHigh.ok, serverMs: cHigh.serverMs ?? null, error: summarizeFailure(cHigh) };
      const mHigh = await recordRun({ kind: 'binary', bytes: high, touch }, { runtime: 'minimal' });
      minimalAtHigh = { bytes: high, ok: mHigh.ok, serverMs: mHigh.serverMs ?? null, error: summarizeFailure(mHigh) };
    }

    return {
      touch,
      granularityBytes,
      largestPassingBytes: low > 0 ? low : null,
      smallestFailingBytes: high,
      limitConfirmed: high !== null,
      lastPassingServerMs: lastPassResult?.serverMs ?? null,
      error: highError,
      chunked1MiB: { atLow: chunkedAtLow, atHigh: chunkedAtHigh },
      minimalRuntime: { atLow: minimalAtLow, atHigh: minimalAtHigh },
    };
  }

  async function probeWasmMemory() {
    const pageBrackets = [16, 256, 1024, 2032, 2048, 4096, 16384, 32768, 65536];
    let lowPages = 0;
    let highPages = null;
    let highError = null;
    let available = true;

    for (const pages of pageBrackets) {
      const res = await recordRun({ kind: 'wasm-memory', pages, mode: 'initial', touch: 'edges' });
      if (res.ok && res.value?.available === false) {
        available = false;
        highError = summarizeFailure(res);
        break;
      }
      if (res.ok && res.value?.ok) {
        lowPages = pages;
      } else {
        highPages = pages;
        highError = summarizeFailure(res);
        break;
      }
    }

    if (available && lowPages === 0 && highPages !== null && highPages > 1) {
      const r1 = await recordRun({ kind: 'wasm-memory', pages: 1, mode: 'initial', touch: 'edges' });
      if (r1.ok && r1.value?.ok) lowPages = 1;
      else {
        highPages = 1;
        highError = summarizeFailure(r1);
      }
    }

    if (available && lowPages > 0 && highPages !== null) {
      while (highPages - lowPages > 1) {
        const mid = lowPages + Math.floor((highPages - lowPages) / 2);
        const res = await recordRun({ kind: 'wasm-memory', pages: mid, mode: 'initial', touch: 'edges' });
        if (res.ok && res.value?.ok) {
          lowPages = mid;
        } else {
          highPages = mid;
          highError = summarizeFailure(res);
        }
      }
    }

    async function probeWasmPhysicalCommit(maxPages) {
      const strideBytes = 4096;
      const commitBrackets = [1024, 2048, 3072, 4096, 8192, 16384, 32768, 65536].filter(p => p <= maxPages);
      if (commitBrackets.length === 0 || commitBrackets[commitBrackets.length - 1] < maxPages) {
        commitBrackets.push(maxPages);
      }
      let cLow = 0;
      let cHigh = null;
      let cError = null;
      let stoppedByCpuTimer = false;
      let memoryFailure = false;
      let lastCommitPass = null;
      const commitRuns = [];

      for (const pages of commitBrackets) {
        const res = await recordRun({
          kind: 'wasm-memory',
          pages,
          mode: 'initial',
          touch: 'pages',
          strideBytes,
        });
        const pass = Boolean(res.ok && res.value?.ok);
        const cpuFail = !pass && isCpuTimerFailure(res);
        const memFail = !pass && isMemoryFailure(res);
        commitRuns.push({
          pages,
          bytes: pages * WASM_PAGE_BYTES,
          ok: pass,
          cpuTimerExceeded: cpuFail,
          memoryFailure: memFail,
          verifiedPages: res.value?.verifiedPages ?? 0,
          serverMs: res.serverMs ?? null,
          error: summarizeFailure(res),
        });
        if (pass) {
          cLow = pages;
          lastCommitPass = res;
        } else {
          cHigh = pages;
          cError = summarizeFailure(res);
          stoppedByCpuTimer = cpuFail;
          memoryFailure = memFail;
          break;
        }
      }

      // If even the first bracket failed due to memory, descend to bracket a passing lower bound.
      if (cLow === 0 && cHigh !== null && memoryFailure && !stoppedByCpuTimer) {
        for (const pages of [512, 256, 64, 16, 1]) {
          if (pages >= cHigh) continue;
          const res = await recordRun({
            kind: 'wasm-memory',
            pages,
            mode: 'initial',
            touch: 'pages',
            strideBytes,
          });
          const pass = Boolean(res.ok && res.value?.ok);
          const cpuFail = !pass && isCpuTimerFailure(res);
          const memFail = !pass && isMemoryFailure(res);
          commitRuns.push({
            pages,
            bytes: pages * WASM_PAGE_BYTES,
            ok: pass,
            cpuTimerExceeded: cpuFail,
            memoryFailure: memFail,
            verifiedPages: res.value?.verifiedPages ?? 0,
            serverMs: res.serverMs ?? null,
            error: summarizeFailure(res),
          });
          if (pass) {
            cLow = pages;
            lastCommitPass = res;
            break;
          }
          cHigh = pages;
          cError = summarizeFailure(res);
          if (cpuFail) {
            stoppedByCpuTimer = true;
            memoryFailure = false;
            break;
          }
          memoryFailure = memFail;
          if (!memFail) break;
        }
      }

      // Binary search to 1-page (64 KiB) granularity on confirmed memory failure (skip if CPU timer stopped us).
      if (cLow > 0 && cHigh !== null && memoryFailure && !stoppedByCpuTimer) {
        while (cHigh - cLow > 1) {
          const mid = cLow + Math.floor((cHigh - cLow) / 2);
          const res = await recordRun({
            kind: 'wasm-memory',
            pages: mid,
            mode: 'initial',
            touch: 'pages',
            strideBytes,
          });
          if (res.ok && res.value?.ok) {
            cLow = mid;
            lastCommitPass = res;
          } else if (isCpuTimerFailure(res)) {
            stoppedByCpuTimer = true;
            memoryFailure = false;
            cHigh = mid;
            cError = summarizeFailure(res);
            break;
          } else if (isMemoryFailure(res)) {
            cHigh = mid;
            cError = summarizeFailure(res);
          } else {
            memoryFailure = false;
            cHigh = mid;
            cError = summarizeFailure(res);
            break;
          }
        }
      }

      return {
        strideBytes,
        largestPassingPages: cLow > 0 ? cLow : null,
        largestPassingBytes: cLow > 0 ? cLow * WASM_PAGE_BYTES : null,
        smallestFailingPages: cHigh,
        smallestFailingBytes: cHigh !== null ? cHigh * WASM_PAGE_BYTES : null,
        limitConfirmed: Boolean(cHigh !== null && memoryFailure && !stoppedByCpuTimer),
        stoppedByCpuTimer,
        failureClass: stoppedByCpuTimer
          ? 'cpu_timer_exceeded'
          : (memoryFailure ? 'memory_limit' : (cHigh !== null ? 'other_error' : null)),
        lastPassingServerMs: lastCommitPass?.serverMs ?? null,
        error: cError,
        runs: commitRuns,
      };
    }

    const physicalCommit = (available && lowPages > 0)
      ? await probeWasmPhysicalCommit(lowPages)
      : null;

    let fillAtLow = null;
    let fillAtHigh = null;
    let growAtLow = null;
    let growAtHigh = null;
    if (available && lowPages > 0) {
      const fillLowPages = physicalCommit
        ? (physicalCommit.largestPassingPages !== null ? Math.min(physicalCommit.largestPassingPages, 4096) : null)
        : Math.min(lowPages, 4096);
      if (fillLowPages !== null && fillLowPages > 0) {
        const fl = await recordRun({ kind: 'wasm-memory', pages: fillLowPages, mode: 'initial', touch: 'fill' });
        fillAtLow = {
          pages: fillLowPages,
          bytes: fillLowPages * WASM_PAGE_BYTES,
          ok: Boolean(fl.ok && fl.value?.ok),
          verifiedPages: fl.value?.verifiedPages ?? 0,
          serverMs: fl.serverMs ?? null,
          error: summarizeFailure(fl),
        };
      }
      const gl = await recordRun({ kind: 'wasm-memory', pages: lowPages, mode: 'grow', touch: 'edges' });
      growAtLow = {
        pages: lowPages,
        bytes: lowPages * WASM_PAGE_BYTES,
        ok: Boolean(gl.ok && gl.value?.ok),
        serverMs: gl.serverMs ?? null,
        error: summarizeFailure(gl),
      };
    }
    const fillHighPages = physicalCommit?.limitConfirmed
      ? physicalCommit.smallestFailingPages
      : highPages;
    if (available && fillHighPages !== null && fillHighPages <= 4096) {
      const fh = await recordRun({ kind: 'wasm-memory', pages: fillHighPages, mode: 'initial', touch: 'fill' });
      fillAtHigh = {
        pages: fillHighPages,
        bytes: fillHighPages * WASM_PAGE_BYTES,
        ok: Boolean(fh.ok && fh.value?.ok),
        verifiedPages: fh.value?.verifiedPages ?? 0,
        serverMs: fh.serverMs ?? null,
        error: summarizeFailure(fh),
      };
    }
    if (available && highPages !== null) {
      const gh = await recordRun({ kind: 'wasm-memory', pages: highPages, mode: 'grow', touch: 'edges' });
      growAtHigh = {
        pages: highPages,
        bytes: highPages * WASM_PAGE_BYTES,
        ok: Boolean(gh.ok && gh.value?.ok),
        serverMs: gh.serverMs ?? null,
        error: summarizeFailure(gh),
      };
    }

    return {
      available,
      pageBytes: WASM_PAGE_BYTES,
      largestPassingPages: lowPages > 0 ? lowPages : null,
      largestPassingBytes: lowPages > 0 ? lowPages * WASM_PAGE_BYTES : null,
      smallestFailingPages: highPages,
      smallestFailingBytes: highPages !== null ? highPages * WASM_PAGE_BYTES : null,
      limitConfirmed: highPages !== null,
      error: highError,
      physicalCommit,
      fillAtLow,
      fillAtHigh,
      growAtLow,
      growAtHigh,
    };
  }

  const appId = await probeAppId();
  const edges = await probeArrayBufferTouch('edges');
  const fill = await probeArrayBufferTouch('fill');
  const wasmMemory = await probeWasmMemory();

  const report = {
    cliVersion,
    measuredAt: new Date().toISOString(),
    appId,
    arrayBuffer: { edges, fill },
    wasmMemory,
  };
  await writeJsonAtomic(limitsOutput, report);
  log(JSON.stringify(report));
  return report;
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    const selfPath = realpathSync(fileURLToPath(import.meta.url));
    const entryPath = realpathSync(process.argv[1]);
    if (process.platform === 'win32') return selfPath.toLowerCase() === entryPath.toLowerCase();
    return selfPath === entryPath;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const phase = process.argv[2] || 'discover';
  if (phase === 'discover') {
    await discoverBuffers();
  } else {
    const runtime = phase === 'minimal' ? 'minimal' : 'sdk';
    const output = 'reports/buffer-boundary.json';
    let history;
    try { history = JSON.parse(await readFile(output, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; history = []; }

    async function run(bytes, touch, chunkBytes, trial, fullView = false) {
      const input = { kind: 'binary', bytes, touch };
      if (touch === 'edges') input.settle = true;
      if (chunkBytes !== undefined) input.chunkBytes = chunkBytes;
      if (fullView) input.fullView = true;
      const result = await defaultRequestProbe(input, { runtime });
      if (trial !== undefined) result.experimentTrial = trial;
      history.push(result);
      await writeJsonAtomic(output, history);
      console.log(JSON.stringify({ bytes, touch, chunkBytes, ok: result.ok, serverMs: result.serverMs,
        value: result.value, error: result.error, logs: result.logs }));
      if (result.ok) {
        assert.equal(result.value.totalBytes, bytes);
        assert.equal(result.value.count, Math.ceil(bytes / (chunkBytes ?? bytes)));
      }
      return result;
    }

    if (phase === 'survey') {
      for (const bytes of [GiB, 1.5 * GiB, 2 * GiB, 3 * GiB, 4 * GiB]) {
        const result = await run(bytes, 'fill');
        if (!result.ok) break;
      }
    } else if (phase === 'reserve') {
      for (const bytes of [4, 8, 16, 32, 64].map(value => value * GiB)) {
        const result = await run(bytes, 'edges');
        if (!result.ok) break;
      }
    } else if (phase === 'single' || phase === 'minimal') {
      const bytes = Number(process.argv[3]);
      const touch = process.argv[4] || 'edges';
      const chunkBytes = process.argv[5] === undefined ? undefined : Number(process.argv[5]);
      await run(bytes, touch, chunkBytes);
    } else if (phase === 'boundary') {
      let low = Number(process.argv[3]);
      let high = Number(process.argv[4]);
      const touch = process.argv[5] || 'edges';
      assert.ok(Number.isSafeInteger(low) && Number.isSafeInteger(high) && low < high);
      assert.ok((await run(low, touch)).ok, 'Lower endpoint is not reproducibly successful');
      const failed = await run(high, touch);
      assert.ok(allocationFailure(failed),
        'Upper endpoint is not a confirmed ArrayBuffer allocation failure');
      while (high - low > 1) {
        const bytes = low + Math.floor((high - low) / 2);
        const result = await run(bytes, touch);
        if (result.ok) low = bytes;
        else {
          assert.ok(allocationFailure(result),
            'Different failure: cannot treat it as the same byte-length boundary');
          high = bytes;
        }
      }
      await writeJsonAtomic('reports/buffer-candidate.json', {
        largestSuccessfulBytes: low, smallestRejectedBytes: high, touch, confirmed: false,
      });
      for (let trial = 1; trial <= 3; trial++) {
        assert.ok((await run(low, touch, undefined, trial)).ok);
        const result = await run(high, touch, undefined, trial);
        assert.ok(allocationFailure(result));
      }
      console.log(JSON.stringify({ largestSuccessfulBytes: low, smallestRejectedBytes: high, touch }));
      await writeJsonAtomic('reports/buffer-candidate.json', {
        largestSuccessfulBytes: low, smallestRejectedBytes: high, touch, confirmed: true,
      });
    } else if (phase === 'verify-limit') {
      const bytes = Number(process.argv[3]);
      assert.ok(Number.isSafeInteger(bytes) && bytes > 0 && bytes <= 8 * GiB);
      for (const chunkBytes of [bytes, 64 * 1024 * 1024]) {
        const filled = await run(bytes, 'fill', chunkBytes, undefined, true);
        assert.ok(filled.ok, 'Full write/read at the candidate limit failed');
        assert.equal(filled.value.verifiedPages, Math.ceil(bytes / 4096));
        for (let trial = 1; trial <= 3; trial++) {
          assert.ok((await run(bytes, 'edges', chunkBytes, trial, true)).ok);
          const rejected = await run(bytes + 1, 'edges', chunkBytes === bytes ? bytes + 1 : chunkBytes, trial, true);
          assert.ok(allocationFailure(rejected), 'Candidate limit + 1 byte was not consistently rejected');
        }
      }
      console.log(JSON.stringify({ verifiedLimitBytes: bytes, rejectedBytes: bytes + 1,
        layouts: ['single', '64 MiB chunks'], fullWriteAndRead: true, boundaryTrialsPerLayout: 3 }));
    } else {
      throw new Error('Expected discover, survey, reserve, single, minimal, boundary or verify-limit');
    }
  }
}
