import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';

const execFileAsync = promisify(execFile);

test('synthesize-report isolates output, preserves Oct 9 baseline provenance, and honors GITHUB_STEP_SUMMARY', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tg-summary-baseline-'));
  const summaryFile = join(directory, 'step_summary.md');
  const outputFile = join(directory, 'report.md');

  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      ['experiments/synthesize-report.mjs', '--reports-dir', directory, '--output', outputFile],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          GITHUB_STEP_SUMMARY: summaryFile,
        },
      }
    );

    assert.match(stdout, /Successfully generated synthesis report/);
    assert.match(stdout, /Appended synthesis report to \$GITHUB_STEP_SUMMARY/);

    const content = await readFile(outputFile, 'utf8');
    const summaryContent = await readFile(summaryFile, 'utf8');
    assert.equal(summaryContent.trim(), content.trim());
    assert.match(content, /Telegram Serverless Resource Limits & Capacity Report/);
    assert.match(content, /`@tgcloud\/cli` v0\.3\.0 \(synthesizer\); \*\*Baseline Data:\*\* `@tgcloud\/cli` v0\.2\.0/);
    assert.match(content, /Oct 9 baseline \(v0\.2\.0\)/);
    assert.match(content, /JS Heap Boundary/);
    assert.match(content, /Volatile Cache \(`sdk\/cache`\)/);
    assert.match(content, /Persistent KV \(`sdk\/kv`\)/);
    assert.match(content, /Background Tasks \(`tasks\/`\)/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('synthesize-report renders live v0.3.0 cache, kv, and tasks artifacts with lower-bound and caveat annotations', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tg-summary-live-'));
  const outputFile = join(directory, 'latest-measured-limits.md');

  try {
    await writeFile(join(directory, 'cache-limits.json'), JSON.stringify({
      cliVersion: '0.3.0',
      boundaries: {
        keySize: { passed128: true, passed129: false, error129: { type: 'LIMIT_EXCEEDED' } },
        valueSize: { largestPassingAsciiBytes: 65536, smallestFailingAsciiBytes: 65537, encodingCheck: { unit: 'utf8-bytes' } },
        ttl: { passed0: false, passed2592000: true, passed2592001: false },
        getManyCount: { passed100: true, passed101: false },
        ops: { ok: true },
      },
      canary: { attempts: 3, hits: 1, matches: 1, persistent: false },
      getManyPayload: { limitHit: false, maxTestedKeys: 100, largestPassingKeys: 100, largestPassingHits: 100, largestPassingCombinedBytes: 6556400 },
      eviction: { limitConfirmed: false, evictionObserved: false, stoppedReason: 'size-cap', maxMiBCap: 16, maxSecondsCap: 120, ttlSeconds: 300, elapsedSeconds: 18.4, keysWritten: 256, totalValueJsonBytes: 16777216 },
    }));

    await writeFile(join(directory, 'kv-limits.json'), JSON.stringify({
      cliVersion: '0.3.0',
      boundaries: {
        keySize: { passed128: true, passed129: false },
        valueSize: { largestPassingAsciiBytes: 65536, smallestFailingAsciiBytes: 65537, encodingCheck: { unit: 'utf8-bytes' } },
        getManyCount: { passed100: true, passed101: false },
        listLimit: { passed1000: true, passed1001: false },
        entriesLimit: { passed100: true, passed101: false },
        ops: { ok: true },
      },
      entriesPageProbe: { ok: true, requestedLimit: 100, totalStoredKeysAtProbe: 120, returnedEntries: 16, returnedKeyBytes: 448, returnedValueJsonBytes: 1048576, returnedTotalBytes: 1049024, hasCursor: true },
      getManyPayload: { limitHit: false, maxTestedKeys: 100, largestPassingKeys: 100, largestPassingHits: 100, largestPassingCombinedBytes: 6556400 },
      storage: {
        limitConfirmed: false,
        stoppedReason: 'size-cap',
        maxMiBCap: 128,
        maxSecondsCap: 600,
        ttlSeconds: 3600,
        keysWritten: 2049,
        totalKeyBytes: 59421,
        totalValueJsonBytes: 134217744,
        totalCombinedBytes: 134277165,
        ambiguousBatches: 0,
        overwriteFull: null,
      },
      rateLimits: {
        consistent: { rateLimited: true, succeeded: 20, retryAfter: 5, crossBucket: { list: { rateLimited: true }, entries: { ok: true, rateLimited: false } } },
        list: { rateLimited: true, succeeded: 15, retryAfter: 120, crossBucket: { consistent: { rateLimited: true }, entries: { rateLimited: true } } },
        entries: { skippedDueToLongRetryAfter: true, observedRetryAfter: 120 },
      },
    }));

    await writeFile(join(directory, 'kv-state.json'), JSON.stringify({
      prefix: '__tg_probe_123456789abc:',
      cleaned: true,
    }));

    await writeFile(join(directory, 'tasks-limits.json'), JSON.stringify({
      cliVersion: '0.3.0',
      executionCaveat: 'tasks/capacityProbe CPU and heap limits are measured via /manage/run (deploy-free; bypasses the task queue).',
      manageTasks: { ok: true, httpStatus: 200, value: { pending: 0, running: 0, schedules: [], in_sync: true } },
      validation: { checks: { nullInput: { ok: false, error: { name: 'TypeError' } }, validNonexistent: { ok: false, error: { name: 'TaskError', type: 'TASK_NOT_FOUND' } } } },
      payloadSize: { maskedByTaskNotFound: true, testedBytes: 1048576 },
      taskContext: {
        directRunSupported: true,
        heap: { largestSuccessfulMiB: 127, smallestFailedMiB: 128, limitConfirmed: true },
        cpu: { limitConfirmed: false, largestSuccessfulIterations: 30000000000, largestSuccessfulServerMs: 41200.5 },
      },
    }));

    await execFileAsync(
      process.execPath,
      ['experiments/synthesize-report.mjs', '--reports-dir', directory, '--output', outputFile],
      { cwd: process.cwd() }
    );

    const content = await readFile(outputFile, 'utf8');
    assert.match(content, /\*\*Tooling:\*\* `@tgcloud\/cli` v0\.3\.0, reproducible Node\.js in-memory probes/);
    assert.match(content, /live \(v0\.3\.0\)/);
    assert.match(content, /UTF-8 bytes/);
    assert.match(content, /Eviction inconclusive \(canary 1\/3/);
    assert.match(content, /returned \*\*16 entries\*\*/);
    assert.match(content, /≥ 128\.0 MiB \(size-cap reached; `kv_storage` not hit — lower bound\)/);
    assert.match(content, /skipped because prior mode returned `retry_after: 120s`/);
    assert.match(content, /Masked by `TASK_NOT_FOUND`/);
    assert.match(content, /> 41200\.5 ms \(30,000,000,000 iters completed — lower bound\)/);
    assert.match(content, /bypasses the task queue/);
    assert.match(content, /confirmed cleaned \(verify-empty passed\)/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('synthesize-report handles single-phase runs cleanly with accurate per-row provenance', async () => {
  // 1. tasks-only phase (including tasks/capacityProbe entries in probes.jsonl that must NOT leak into endpoint Heap/CPU rows)
  {
    const dir = await mkdtemp(join(tmpdir(), 'tg-summary-tasks-only-'));
    const out = join(dir, 'report.md');
    try {
      await writeFile(join(dir, 'probes.jsonl'), [
        JSON.stringify({ cliVersion: '0.3.0', module: 'tasks/capacityProbe', input: { kind: 'heap', mib: 256 }, ok: true }),
        JSON.stringify({ cliVersion: '0.3.0', module: 'tasks/capacityProbe', input: { kind: 'cpu', iterations: 8e9 }, ok: false, serverMs: 12000, error: 'Terminated: CPU timer exceeded' }),
      ].join('\n') + '\n');
      await writeFile(join(dir, 'tasks-limits.json'), JSON.stringify({
        cliVersion: '0.3.0',
        manageTasks: {
          ok: true,
          httpStatus: 200,
          value: {
            queue: { pending: 4, running: 2 },
            schedules: { 'daily-digest': { task: 'digest', cron: '0 6 * * *', enabled: true } },
            in_sync: true,
          },
        },
        validation: { checks: { validNonexistent: { ok: false, error: { name: 'TaskError', type: 'TASK_NOT_FOUND' } } } },
        payloadSize: { maskedByTaskNotFound: true, testedBytes: 1048576 },
        taskContext: {
          directRunSupported: true,
          heap: { largestSuccessfulMiB: 255, smallestFailedMiB: 256, limitConfirmed: true },
          cpu: { limitConfirmed: true, terminationMs: 12000.4, error: 'Terminated: CPU timer exceeded' },
        },
      }));
      await execFileAsync(process.execPath, ['experiments/synthesize-report.mjs', '--reports-dir', dir, '--output', out]);
      const md = await readFile(out, 'utf8');
      // Endpoint Heap & CPU must remain Oct 9 baseline; cache/kv not measured; tasks live
      assert.match(md, /\*\*JS Heap Boundary\*\* \| 127 MiB pass \/ 128 MiB fail \|.*\| Oct 9 baseline \(v0\.2\.0\) \|/);
      assert.match(md, /\*\*Synchronous CPU Time\*\* \| ~3005\.6 ms.*\| Oct 9 baseline \(v0\.2\.0\) \|/);
      assert.match(md, /\*\*Volatile Cache \(`sdk\/cache`\)\*\* \|.*\| not measured \|/);
      assert.match(md, /\*\*Persistent KV \(`sdk\/kv`\)\*\* \|.*\| not measured \|/);
      assert.match(md, /\*\*Background Tasks \(`tasks\/`\)\*\* \| 255 MiB pass \/ 256 MiB fail; ~12000\.4 ms \(~12\.0 s\) CPU.*\| live \(v0\.3\.0\) \|/);
      // Live nested GET /manage/tasks queue counters & object schedules count
      assert.match(md, /pending=4, running=2/);
      assert.match(md, /`pending: 4`, `running: 2`, schedules: 1, `in_sync: true`/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  // 2. cache-only phase
  {
    const dir = await mkdtemp(join(tmpdir(), 'tg-summary-cache-only-'));
    const out = join(dir, 'report.md');
    try {
      await writeFile(join(dir, 'cache-limits.json'), JSON.stringify({
        cliVersion: '0.3.0',
        boundaries: {
          keySize: { passed128: true, passed129: false },
          valueSize: { largestPassingAsciiBytes: 65536, smallestFailingAsciiBytes: 65537, encodingCheck: { unit: 'utf8-bytes' } },
          ttl: { passed0: false, passed2592000: true, passed2592001: false },
          getManyCount: { passed100: true, passed101: false },
          ops: { ok: true },
        },
        canary: { attempts: 3, hits: 3, matches: 3, persistent: true },
        getManyPayload: { limitHit: false, maxTestedKeys: 100, largestPassingKeys: 100, largestPassingHits: 100, largestPassingCombinedBytes: 6556400 },
        eviction: { limitConfirmed: false, evictionObserved: false, stoppedReason: 'time-cap', maxMiBCap: 16, maxSecondsCap: 120, ttlSeconds: 300, elapsedSeconds: 120.1, keysWritten: 128, totalValueJsonBytes: 8388608 },
      }));
      await execFileAsync(process.execPath, ['experiments/synthesize-report.mjs', '--reports-dir', dir, '--output', out]);
      const md = await readFile(out, 'utf8');
      assert.match(md, /\*\*Volatile Cache \(`sdk\/cache`\)\*\* \|.*time-cap reached.*\| live \(v0\.3\.0\) \|/);
      assert.match(md, /\*\*Persistent KV \(`sdk\/kv`\)\*\* \|.*\| not measured \|/);
      assert.match(md, /\*\*Background Tasks \(`tasks\/`\)\*\* \|.*\| not measured \|/);
      assert.match(md, /Live measurements for cache \(v0\.3\.0\)/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  // 3. kv-only phase
  {
    const dir = await mkdtemp(join(tmpdir(), 'tg-summary-kv-only-'));
    const out = join(dir, 'report.md');
    try {
      await writeFile(join(dir, 'kv-limits.json'), JSON.stringify({
        cliVersion: '0.3.0',
        boundaries: {
          keySize: { passed128: true, passed129: false },
          valueSize: { largestPassingAsciiBytes: 65536, smallestFailingAsciiBytes: 65537, encodingCheck: { unit: 'utf8-bytes' } },
          getManyCount: { passed100: true, passed101: false },
          listLimit: { passed1000: true, passed1001: false },
          entriesLimit: { passed100: true, passed101: false },
          ops: { ok: true },
        },
        entriesPageProbe: { ok: true, requestedLimit: 100, totalStoredKeysAtProbe: 40, returnedEntries: 16, returnedKeyBytes: 448, returnedValueJsonBytes: 1048576, returnedTotalBytes: 1049024, hasCursor: true },
        getManyPayload: { limitHit: false, maxTestedKeys: 40, largestPassingKeys: 40, largestPassingHits: 40, largestPassingCombinedBytes: 2622560 },
        storage: { limitConfirmed: true, stoppedReason: 'kv_storage', keysWritten: 41, totalKeyBytes: 1189, totalValueJsonBytes: 2621456, totalCombinedBytes: 2622645, ambiguousBatches: 0 },
        rateLimits: { consistent: { ok: true, succeeded: 50, attempts: 100, stoppedByTimeBudget: true } },
      }));
      await execFileAsync(process.execPath, ['experiments/synthesize-report.mjs', '--reports-dir', dir, '--output', out]);
      const md = await readFile(out, 'utf8');
      assert.match(md, /\*\*Persistent KV \(`sdk\/kv`\)\*\* \|.*kv_storage.*\| live \(v0\.3\.0\) \|/);
      assert.match(md, /\*\*Volatile Cache \(`sdk\/cache`\)\*\* \|.*\| not measured \|/);
      assert.match(md, /\*\*Background Tasks \(`tasks\/`\)\*\* \|.*\| not measured \|/);
      assert.match(md, /Live measurements for kv \(v0\.3\.0\)/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test('synthesize-report survives unexpected or error-shaped live platform payloads without crashing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tg-summary-malformed-'));
  const out = join(dir, 'report.md');
  try {
    await writeFile(join(dir, 'cache-limits.json'), JSON.stringify({
      cliVersion: '0.3.0',
      boundaries: {},
      canary: { hits: null, attempts: null, persistent: false },
      getManyPayload: { limitHit: true, error: 'HTTP 502 Bad Gateway' },
      eviction: { totalValueJsonBytes: null },
    }));
    await writeFile(join(dir, 'kv-limits.json'), JSON.stringify({
      cliVersion: '0.3.0',
      boundaries: {},
      entriesPageProbe: { ok: false, error: { type: 'UNAVAILABLE', message: 'Store offline' } },
      getManyPayload: { limitHit: false },
      storage: {
        limitConfirmed: false,
        overwriteFull: { ok: false, error: { message: 'RPC timeout' } },
      },
      rateLimits: {
        consistent: { ok: false, error: { type: 'INVALID_JSON', message: 'HTTP 502' } },
        list: { rateLimited: true, succeeded: 5, retryAfter: null, crossBucket: { consistent: null, entries: { ok: false, error: 'boom' } } },
        entries: null,
      },
    }));
    await writeFile(join(dir, 'tasks-limits.json'), JSON.stringify({
      cliVersion: '0.3.0',
      manageTasks: { ok: true, httpStatus: 200, value: { completelyUnexpectedSchema: true } },
      validation: { ok: false, error: { type: 'INTERNAL', message: 'Endpoint exploded' } },
      payloadSize: null,
      taskContext: {
        directRunSupported: false,
        error: 'Tasks direct run disabled',
      },
    }));

    await execFileAsync(process.execPath, ['experiments/synthesize-report.mjs', '--reports-dir', dir, '--output', out]);
    const md = await readFile(out, 'utf8');
    assert.equal(md.includes('NaN'), false, 'Synthesized report must not contain NaN');
    assert.equal(md.includes('undefined/undefined'), false, 'Synthesized report must not contain undefined/undefined');
    assert.equal(md.includes('[object Object]'), false, 'Synthesized report must not contain [object Object]');
    assert.match(md, /consistent: error \(INVALID_JSON: HTTP 502\)/);
    assert.match(md, /Failed \(RPC timeout\)/);
    assert.match(md, /pending=unknown, running=unknown/);
    assert.match(md, /direct `tasks\/\*` run unsupported \(Tasks direct run disabled\)/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('synthesize-report fixes all Part A live v0.3.0 regressions (ArrayBuffer, 1.0s CPU, Concurrency Section 5, Wall timer root cause)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tg-summary-parta-'));
  const out = join(dir, 'report.md');
  try {
    await writeFile(join(dir, 'probes.jsonl'), [
      JSON.stringify({ cliVersion: '0.3.0', module: 'endpoints/capacityProbe', input: { kind: 'buffer', mib: 127 }, ok: true, serverMs: 76.5 }),
      JSON.stringify({ cliVersion: '0.3.0', module: 'endpoints/capacityProbe', input: { kind: 'buffer', mib: 128 }, ok: false, serverMs: 34.8, error: 'Terminated: Memory limit exceeded', errorType: 'CODE_RUN_FAILED' }),
      JSON.stringify({ cliVersion: '0.3.0', module: 'endpoints/capacityProbe', input: { kind: 'binary', bytes: 1073741824, touch: 'fill' }, ok: false, serverMs: 8.85, error: 'Terminated: Memory limit exceeded', errorType: 'CODE_RUN_FAILED' }),
      JSON.stringify({ cliVersion: '0.3.0', module: 'endpoints/capacityProbe', input: { kind: 'binary', bytes: 8589934592, touch: 'edges' }, ok: false, serverMs: 7.47, error: 'Terminated: Memory limit exceeded', errorType: 'CODE_RUN_FAILED' }),
      JSON.stringify({ cliVersion: '0.3.0', module: 'endpoints/capacityProbe', input: { kind: 'cpu', iterations: 500_000_000, phase: 'boundary' }, ok: true, serverMs: 749.7 }),
      JSON.stringify({ cliVersion: '0.3.0', module: 'endpoints/capacityProbe', input: { kind: 'cpu', iterations: 1_000_000_000, phase: 'boundary' }, ok: false, serverMs: 1003.7, error: 'Terminated: CPU timer exceeded', errorType: 'CODE_RUN_FAILED' }),
    ].join('\n') + '\n');

    await writeFile(join(dir, 'parallel.json'), JSON.stringify([
      { concurrency: 1, trial: 1, wallMs: 968.7, results: [{ ok: true, httpStatus: 200, serverMs: 370.7, cliVersion: '0.3.0' }] },
      { concurrency: 1, trial: 2, wallMs: 591.0, results: [{ ok: true, httpStatus: 200, serverMs: 379.2, cliVersion: '0.3.0' }] },
      { concurrency: 1, trial: 3, wallMs: 579.5, results: [{ ok: true, httpStatus: 200, serverMs: 367.4, cliVersion: '0.3.0' }] },
      { concurrency: 8, trial: 1, wallMs: 2178.8, results: Array.from({ length: 8 }, (_, job) => ({ ok: true, httpStatus: 200, serverMs: 370, input: { job }, cliVersion: '0.3.0' })) },
      { concurrency: 8, trial: 2, wallMs: 1424.4, results: Array.from({ length: 8 }, (_, job) => ({ ok: true, httpStatus: 200, serverMs: 370, input: { job }, cliVersion: '0.3.0' })) },
      { concurrency: 8, trial: 3, wallMs: 687.7, results: Array.from({ length: 8 }, (_, job) => ({ ok: true, httpStatus: 200, serverMs: 370, input: { job }, cliVersion: '0.3.0' })) },
      {
        concurrency: 16,
        trial: 1,
        wallMs: 3316.8,
        results: Array.from({ length: 16 }, (_, job) => (job === 6
          ? { ok: false, httpStatus: 400, serverMs: 3100.7, error: 'Script execution failed', errorType: 'CODE_RUN_FAILED', parameters: { time: 3.1007 }, input: { job }, cliVersion: '0.3.0' }
          : { ok: true, httpStatus: 200, serverMs: 370, input: { job }, cliVersion: '0.3.0' })),
      },
    ]));

    await writeFile(join(dir, 'cache-limits.json'), JSON.stringify({
      cliVersion: '0.3.0',
      boundaries: { keySize: { passed128: true, passed129: false }, valueSize: { largestPassingAsciiBytes: 65536, smallestFailingAsciiBytes: 65537, encodingCheck: { unit: 'utf8-bytes' } }, ttl: { passed0: false, passed2592000: true, passed2592001: false }, getManyCount: { passed100: true, passed101: false }, ops: { ok: true } },
      canary: { attempts: 3, hits: 3, matches: 3, persistent: true },
      getManyPayload: { limitHit: true, largestPassingKeys: 31, largestPassingCombinedBytes: 2032474, smallestFailingKeys: 32, error: { type: 'CODE_RUN_FAILED', message: 'Terminated: Wall timer exceeded', parameters: { time: 3.0013 } } },
      eviction: { limitConfirmed: false, evictionObserved: false, stoppedReason: 'size-cap', maxMiBCap: 16, maxSecondsCap: 120, ttlSeconds: 300, elapsedSeconds: 23.82, keysWritten: 256, totalValueJsonBytes: 16777216 },
    }));

    await writeFile(join(dir, 'kv-limits.json'), JSON.stringify({
      cliVersion: '0.3.0',
      boundaries: { keySize: { passed128: true, passed129: false }, valueSize: { largestPassingAsciiBytes: 65536, smallestFailingAsciiBytes: 65537, encodingCheck: { unit: 'utf8-bytes' } }, getManyCount: { passed100: true, passed101: false }, listLimit: { passed1000: true, passed1001: false }, entriesLimit: { passed100: true, passed101: false }, ops: { ok: true } },
      entriesPageProbe: { ok: false, error: { type: 'CODE_RUN_FAILED', message: 'Terminated: Wall timer exceeded', parameters: { time: 3.0010 } } },
      getManyPayload: { limitHit: true, largestPassingKeys: 31, largestPassingCombinedBytes: 2032474, smallestFailingKeys: 32, error: { type: 'CODE_RUN_FAILED', message: 'Terminated: Wall timer exceeded', parameters: { time: 3.0012 } } },
      storage: { limitConfirmed: true, stoppedReason: 'kv_storage', keysWritten: 1044, totalKeyBytes: 30161, totalValueJsonBytes: 67063824, totalCombinedBytes: 67093985, ambiguousBatches: 0 },
      rateLimits: { consistent: { ok: true, succeeded: 100, attempts: 100 }, list: { ok: true, succeeded: 100, attempts: 100 }, entries: { ok: true, succeeded: 2, rateLimited: true, retryAfter: 1, crossBucket: { consistent: { ok: true }, list: { ok: true } } } },
    }));

    await execFileAsync(process.execPath, ['experiments/synthesize-report.mjs', '--reports-dir', dir, '--output', out]);
    const md = await readFile(out, 'utf8');

    // A1a: Must NOT fabricate 6.0 GiB / 8.0 GiB live ArrayBuffer numbers
    assert.equal(/\| \*\*ArrayBuffer & Wasm Memory\*\* \| 6\.0 GiB fill/.test(md), false);
    assert.match(md, /127 MiB pass \/ 128 MiB fail \(1 MiB Uint8Array chunks\)/);
    assert.match(md, /0\/2 passed/);

    // A1b: Dynamic (~1.0 s) CPU and live 500M throughput (no hardcoded ~3.0 s or ~1,366 ms)
    assert.match(md, /~1003\.7 ms \(~1\.0 s\)/);
    assert.equal(md.includes('~1003.7 ms (~3.0 s)'), false);
    assert.equal(md.includes('~1,366 ms'), false);
    assert.match(md, /500,000,000.*749\.7 ms/);

    // A1c: Dynamic Section 5 reporting 0/16 HTTP 429 and job 6 non-429 failure (no hardcoded retry_after: 7 JSON block)
    assert.equal(md.includes('"retry_after": 7'), false);
    assert.match(md, /0\/16 HTTP 429; 1\/16 failed \(job 6: CODE_RUN_FAILED: Script execution failed \(3\.101 s\)\)/);
    assert.match(md, /`16× job 6`: `CODE_RUN_FAILED: Script execution failed \(3\.101 s\)`/);

    // A1d: Wall timer root cause & timing visible in Cache and KV sections
    assert.match(md, /CODE_RUN_FAILED: Terminated: Wall timer exceeded \(3\.001 s\)/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('synthesize-report renders all new Part B artifacts (buffer-limits, sqlite-limits, manage-ratelimit, sandbox-limits)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tg-summary-partb-'));
  const out = join(dir, 'report.md');
  try {
    await writeFile(join(dir, 'buffer-limits.json'), JSON.stringify({
      cliVersion: '0.3.0',
      arrayBuffer: {
        fill: { largestPassingBytes: 127 * 1024 * 1024, smallestFailingBytes: 128 * 1024 * 1024, error: { message: 'Terminated: Memory limit exceeded' } },
        edges: { largestPassingBytes: 127 * 1024 * 1024, smallestFailingBytes: 128 * 1024 * 1024, error: { message: 'Terminated: Memory limit exceeded' } },
      },
      wasmMemory: { available: true, largestPassingPages: 2032, largestPassingBytes: 2032 * 65536, smallestFailingPages: 2033, smallestFailingBytes: 2033 * 65536, limitConfirmed: true, fillAtLow: { ok: true }, growAtLow: { ok: true }, growAtHigh: { ok: false } },
    }));
    await writeFile(join(dir, 'sqlite-limits.json'), JSON.stringify({
      cliVersion: '0.3.0',
      accounting: { ok: true, tableCount: 9, indexCount: 15, totalRows: 42, totalApproxDataBytes: 12_288, allExact: true },
      variables: { largestPassingCount: 32766, smallestFailingCount: 32767, limitConfirmed: true, error: { message: 'too many SQL variables' } },
      allBytes: { largestPassingRows: 31, largestPassingBytes: 31 * 65536, smallestFailingRows: 32, smallestFailingApproxBytes: 32 * 65536, limitConfirmed: true, error: { type: 'CODE_RUN_FAILED', message: 'Terminated: Wall timer exceeded', parameters: { time: 3.001 } } },
      allRows: { largestPassingRows: 100000, smallestFailingRows: 250000, limitConfirmed: true, error: { message: 'Terminated: CPU timer exceeded' } },
      cellSizeExpr: { blob: { largestPassingBytes: 64 * 1024 * 1024, smallestFailingBytes: 100 * 1024 * 1024, limitConfirmed: true }, text: { largestPassingBytes: 64 * 1024 * 1024, smallestFailingBytes: 100 * 1024 * 1024, limitConfirmed: true } },
      cellSizeTable: { blob: { largestPassingBytes: 32 * 1024 * 1024, smallestFailingBytes: 64 * 1024 * 1024, limitConfirmed: true }, text: { largestPassingBytes: 32 * 1024 * 1024, smallestFailingBytes: 64 * 1024 * 1024, limitConfirmed: true } },
      quota: { maximumPayloadBytes: 133038080, storedMiB: 126.875 },
    }));
    await writeFile(join(dir, 'manage-ratelimit.json'), JSON.stringify({
      cliVersion: '0.3.0',
      rateLimited: true,
      firstRateLimitConcurrency: 32,
      retryAfter: 5,
      totalNoopSent: 80,
      totalNoopSucceeded: 68,
      first429Error: { type: 'RATE_LIMITED', message: 'Too many requests' },
      concurrentTrials: [{ concurrency: 16, okCount: 16, http429Count: 0, otherFailureCount: 0 }, { concurrency: 32, okCount: 20, http429Count: 12, otherFailureCount: 0 }],
    }));
    await writeFile(join(dir, 'sandbox-limits.json'), JSON.stringify({
      cliVersion: '0.3.0',
      wallClock: {
        limitConfirmed: true,
        terminationMs: 3001.5,
        sdkIo: { op: 'cache-get', passCheck: { ok: true, serverMs: 1505.2, calls: 850, clockAdvanced: true, clockFrozenAcrossAwait: false }, ceilingCheck: { wallTimerExceeded: true, serverMs: 3001.5 } },
        fetchDelay: { host: 'https://httpbun.com', pass2s: { ok: true, serverMs: 2120.4 }, ceiling5s: { wallTimerExceeded: true, serverMs: 3001.8 }, wallLimitConfirmed: true, terminationMs: 3001.8 },
      },
      manageRunPayloads: {
        argsSize: { largestPassingBytes: 1024 * 1024, smallestFailingBytes: 2 * 1024 * 1024, limitConfirmed: true, failHttpStatus: 413 },
        sourcesSize: { largestPassingBytes: 512 * 1024, smallestFailingBytes: 1024 * 1024, limitConfirmed: true, failHttpStatus: 413 },
        returnSize: { largestPassingBytes: 2 * 1024 * 1024, smallestFailingBytes: 4 * 1024 * 1024, limitConfirmed: true, wallTimerExceeded: true },
      },
      consoleLogs: {
        singleLine: { truncated: true, truncatedAtChars: 4096, maxCapturedChars: 4096 },
        entryCount: { capObserved: true, maxCapturedEntries: 500 },
        totalBytes: { capObserved: true, maxCapturedBytes: 65536 },
      },
      outboundFetch: {
        activeBase: 'https://httpbun.com',
        ssrf: { results: [{ url: 'http://127.0.0.1/', blocked: true, error: { message: 'Private IP blocked' } }] },
        redirects: { tested: true, host: 'https://httpbun.com', largestPassingHops: 20, smallestFailingHops: 21, failOutcomeClass: 'platform_rejection', error: { message: 'Too many redirects' } },
        burst: { target: 'https://httpbun.com/status/200', largestCleanBurst: 20, failOutcomeClass: 'wall_timer_exceeded', runs: [{ requested: 20, succeeded: 20, attempted: 20, outcomeClass: 'ok' }, { requested: 50, succeeded: 0, attempted: 0, outcomeClass: 'wall_timer_exceeded' }] },
        requestBody: { tested: true, largestPassingBytes: 1024 * 1024, smallestFailingBytes: 2 * 1024 * 1024, failOutcomeClass: 'upstream_http_error', failHttpStatus: 413 },
      },
    }));

    await execFileAsync(process.execPath, ['experiments/synthesize-report.mjs', '--reports-dir', dir, '--output', out]);
    const md = await readFile(out, 'utf8');
    assert.match(md, /Wasm 2,032 pages \(127\.0 MiB\) pass \/ 2,033 fail/);
    assert.match(md, /~3001\.5 ms \(~3\.0 s\)/);
    assert.match(md, /32,766.*bind params pass \/ \*\*32,767\*\* fail/);
    assert.match(md, /9 tables.*15 indexes.*42 rows/);
    assert.match(md, /noop \/manage\/run 429 at 32/);
    assert.match(md, /truncated via `M` wire key at \*\*4,096 chars\*\*/);
    assert.match(md, /\*\*`upstream_http_error`\*\* \(remote HTTP 413/);
    assert.match(md, /`wall_timer_exceeded`/);
    assert.equal(md.includes('NaN'), false);
    assert.equal(md.includes('[object Object]'), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('synthesize-report promotes colliding byte pairs unambiguously (MiB for >=1 GiB, KiB, and exact B)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tg-summary-bytepair-'));
  const out = join(dir, 'report.md');
  const KiB = 1024;
  const MiB = 1024 * 1024;
  try {
    await writeFile(join(dir, 'buffer-limits.json'), JSON.stringify({
      cliVersion: '0.3.0',
      arrayBuffer: {
        // Both round to 127.4 MiB -> must promote to KiB
        fill: {
          largestPassingBytes: 130_432 * KiB,
          smallestFailingBytes: 130_496 * KiB,
          error: { message: 'Terminated: Memory limit exceeded' },
        },
        // >= 1 GiB colliding pair (1.0 GiB vs 1.00 GiB) -> must promote to MiB before KiB/B
        edges: {
          largestPassingBytes: 1024 * MiB,
          smallestFailingBytes: 1025 * MiB,
          error: { message: 'Terminated: Memory limit exceeded' },
        },
      },
      wasmMemory: { available: false },
    }));

    await writeFile(join(dir, 'sandbox-limits.json'), JSON.stringify({
      cliVersion: '0.3.0',
      manageRunPayloads: {
        // Both round to 2.0 MiB, exact KiB multiples -> 2,047 KiB / 2,048 KiB
        argsSize: { largestPassingBytes: 2047 * KiB, smallestFailingBytes: 2048 * KiB, limitConfirmed: true, failHttpStatus: 413 },
        // Both round to 1.0 MiB, non-KiB multiple -> exact bytes 1,048,576 B / 1,048,577 B (no redundant bytes suffix)
        sourcesSize: { largestPassingBytes: MiB, smallestFailingBytes: MiB + 1, limitConfirmed: true, failHttpStatus: 413 },
        returnSize: { largestPassingBytes: 2047 * KiB, smallestFailingBytes: 2048 * KiB, limitConfirmed: true, wallTimerExceeded: true },
      },
      consoleLogs: {},
      outboundFetch: {},
    }));

    await writeFile(join(dir, 'deployed-limits.json'), JSON.stringify({
      cliVersion: '0.3.0',
      prefix: '__tg_probe_bp:',
      groups: {
        queuedTasks: { skipped: true, inSync: false, reason: 'tasks-not-in-sync' },
        enqueueLimits: {
          concurrency: { skipped: true, reason: 'tasks-not-in-sync' },
          payloadBytes: { maxPassedBytes: 65_536, minFailedBytes: 65_537, lowerBoundOnly: false, boundaryFailError: { type: 'LIMIT_EXCEEDED', description: 'Payload too large' } },
        },
        schedules: {
          maxInputBytes: { maxPassedBytes: 65_536, minFailedBytes: 65_537, lowerBoundOnly: false, boundaryFailError: { errorType: 'INVALID_REQUEST', error: 'Input too large' } },
        },
        bundleStatic: {
          singleModuleCap: {
            at1MiB: { bytes: MiB, ok: true },
            at1MiBPlus1: { bytes: MiB + 1, ok: false, error: { httpStatus: 413, errorType: 'MODULE_TOO_LARGE', error: 'Module exceeds 1 MiB' } },
            confirmed1MiBCap: true,
          },
          staticSingleFileSize: {
            // Both round to 10.0 MiB, exact KiB multiples -> 10,224 KiB / 10,240 KiB
            maxPassedBytes: 10_224 * KiB,
            minFailedBytes: 10_240 * KiB,
            lowerBoundOnly: false,
            rejectionStage: 'prepare',
            refinementGranularityBytes: 64 * KiB,
            boundaryFailError: { httpStatus: 400, errorType: 'FILE_TOO_LARGE', error: 'File too large' },
          },
        },
      },
    }));

    await execFileAsync(process.execPath, ['experiments/synthesize-report.mjs', '--reports-dir', dir, '--output', out]);
    const md = await readFile(out, 'utf8');

    // Never emit ambiguous colliding MiB strings
    assert.equal(md.includes('2.0 MiB pass/2.0 MiB fail'), false);
    assert.equal(md.includes('127.4 MiB pass / 127.4 MiB fail'), false);
    assert.equal(md.includes('1.0 MiB pass/1.0 MiB fail'), false);
    assert.equal(md.includes('1.0 GiB pass / 1.00 GiB fail'), false);
    assert.equal(md.includes('10.0 MiB pass / 10.0 MiB fail'), false);

    // ArrayBuffer fill -> KiB + exact bytes in parens; edges (>= 1 GiB) -> MiB + exact bytes in parens
    assert.match(md, /fill 130,432 KiB pass \/ 130,496 KiB fail; edge 1,024 MiB pass \/ 1,025 MiB fail/);
    assert.match(md, /\*\*130,432 KiB\*\* \(133,562,368 bytes\); smallest failing \*\*130,496 KiB\*\* \(133,627,904 bytes\)/);
    assert.match(md, /\*\*1,024 MiB\*\* \(1,073,741,824 bytes\); smallest failing \*\*1,025 MiB\*\* \(1,074,790,400 bytes\)/);

    // Sandbox args/sources/return
    assert.match(md, /args 2,047 KiB pass\/2,048 KiB fail; sources 1,048,576 B pass\/1,048,577 B fail; return 2,047 KiB pass\/2,048 KiB fail/);
    assert.match(md, /\*\*2,047 KiB\*\* \(2,096,128 bytes\) pass \/ \*\*2,048 KiB\*\* \(2,097,152 bytes\) fail/);
    assert.match(md, /\*\*1,048,576 B\*\* pass \/ \*\*1,048,577 B\*\* fail/);
    assert.equal(md.includes('**1,048,576 B** (1,048,576 bytes)'), false);

    // Phase 2 byte pairs
    assert.match(md, /payload 65,536 B pass \/ 65,537 B fail/);
    assert.match(md, /1-mod 1,048,576 B pass \/ 1,048,577 B fail/);
    assert.match(md, /static file 10,224 KiB pass \/ 10,240 KiB fail \[prepare\]/);
    assert.match(md, /\*\*10,224 KiB\*\* \(10,469,376 bytes\) pass \/ \*\*10,240 KiB\*\* \(10,485,760 bytes\) fail at `prepare` stage/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('synthesize-report distinguishes wasmMemory virtual reservation from physicalCommit (memory_limit and cpu_timer_exceeded)', async () => {
  const KiB = 1024;
  const MiB = 1024 * 1024;
  const PAGE = 65_536;

  // Case A: Confirmed physicalCommit memory_limit with 4 KiB stride & colliding MiB pages
  {
    const dir = await mkdtemp(join(tmpdir(), 'tg-summary-wasm-mem-'));
    const out = join(dir, 'report.md');
    try {
      await writeFile(join(dir, 'buffer-limits.json'), JSON.stringify({
        cliVersion: '0.3.0',
        arrayBuffer: {
          fill: { largestPassingBytes: 127 * MiB, smallestFailingBytes: 128 * MiB, error: { message: 'Terminated: Memory limit exceeded' } },
          edges: { largestPassingBytes: 127 * MiB, smallestFailingBytes: 128 * MiB, error: { message: 'Terminated: Memory limit exceeded' } },
        },
        wasmMemory: {
          available: true,
          pageBytes: PAGE,
          largestPassingPages: 65_536,
          largestPassingBytes: 65_536 * PAGE,
          smallestFailingPages: 65_537,
          smallestFailingBytes: 65_537 * PAGE,
          limitConfirmed: true,
          error: { message: 'RangeError: WebAssembly.Memory(): could not allocate memory' },
          physicalCommit: {
            strideBytes: 4096,
            largestPassingPages: 2038,
            largestPassingBytes: 2038 * PAGE,
            smallestFailingPages: 2039,
            smallestFailingBytes: 2039 * PAGE,
            limitConfirmed: true,
            stoppedByCpuTimer: false,
            failureClass: 'memory_limit',
            lastPassingServerMs: 92.4,
            error: { message: 'Terminated: Memory limit exceeded' },
          },
          fillAtLow: { pages: 2038, bytes: 2038 * PAGE, ok: true, serverMs: 120.1 },
          fillAtHigh: { pages: 2039, bytes: 2039 * PAGE, ok: false, error: { message: 'Terminated: Memory limit exceeded' } },
          growAtLow: { pages: 65_536, bytes: 65_536 * PAGE, ok: true },
          growAtHigh: { pages: 65_537, bytes: 65_537 * PAGE, ok: false },
        },
      }));
      await execFileAsync(process.execPath, ['experiments/synthesize-report.mjs', '--reports-dir', dir, '--output', out]);
      const md = await readFile(out, 'utf8');
      assert.match(md, /Wasm 65,536 pages \(4,194,304 KiB\) reserve pass \/ 65,537 fail; commit 2,038 pages \(130,432 KiB\) pass \/ 2,039 \(130,496 KiB\) fail/);
      assert.match(md, /`WebAssembly\.Memory` Virtual Reservation \(64 KiB pages, `edges` \/ `grow`\)/);
      assert.match(md, /`WebAssembly\.Memory` Physical RAM Commit \(4 KiB-stride page touch, distinct from virtual reservation\)/);
      assert.match(md, /Confirmed physical RAM commit ceiling \(`memory_limit`\): \*\*2,038 pages\*\* \(130,432 KiB, 133,562,368 bytes\) pass \/ \*\*2,039 pages\*\* \(130,496 KiB, 133,627,904 bytes\) fail/);
      assert.match(md, /`fillAtLow` \(2,038 pages\)=pass; `fillAtHigh` \(2,039 pages\)=fail/);
      assert.equal(md.includes('NaN'), false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  // Case B: physicalCommit stopped by CPU timer with custom 8 KiB stride & null fillAtHigh
  {
    const dir = await mkdtemp(join(tmpdir(), 'tg-summary-wasm-cpu-'));
    const out = join(dir, 'report.md');
    try {
      await writeFile(join(dir, 'buffer-limits.json'), JSON.stringify({
        cliVersion: '0.3.0',
        arrayBuffer: {
          fill: { largestPassingBytes: 127 * MiB, smallestFailingBytes: 128 * MiB, error: { message: 'Terminated: Memory limit exceeded' } },
          edges: { largestPassingBytes: 127 * MiB, smallestFailingBytes: 128 * MiB, error: { message: 'Terminated: Memory limit exceeded' } },
        },
        wasmMemory: {
          available: true,
          pageBytes: PAGE,
          largestPassingPages: 65_536,
          largestPassingBytes: 65_536 * PAGE,
          smallestFailingPages: null,
          smallestFailingBytes: null,
          limitConfirmed: false,
          physicalCommit: {
            strideBytes: 8 * KiB,
            largestPassingPages: 4096,
            largestPassingBytes: 4096 * PAGE,
            smallestFailingPages: 8192,
            smallestFailingBytes: 8192 * PAGE,
            limitConfirmed: false,
            stoppedByCpuTimer: true,
            failureClass: 'cpu_timer_exceeded',
            lastPassingServerMs: 812.5,
            error: { message: 'Terminated: CPU timer exceeded' },
          },
          fillAtLow: { pages: 4096, bytes: 4096 * PAGE, ok: true },
          fillAtHigh: null,
          growAtLow: { pages: 65_536, bytes: 65_536 * PAGE, ok: true },
          growAtHigh: null,
        },
      }));
      await execFileAsync(process.execPath, ['experiments/synthesize-report.mjs', '--reports-dir', dir, '--output', out]);
      const md = await readFile(out, 'utf8');
      assert.match(md, /Wasm ≥ 65,536 pages \(4\.0 GiB\) reserve; commit ≥ 4,096 pages \(256\.0 MiB, stopped by CPU timer at 8,192 pages\)/);
      assert.match(md, /Physical RAM Commit \(8 KiB-stride page touch, distinct from virtual reservation\)/);
      assert.match(md, /Lower bound only \(stopped by CPU timer — `cpu_timer_exceeded`, NOT a confirmed memory limit\): committed \*\*4,096 pages\*\* \(256\.0 MiB, 268,435,456 bytes, 812\.5 ms\); stopped at \*\*8,192 pages\*\*/);
      assert.match(md, /`fillAtLow` \(4,096 pages\)=pass; `fillAtHigh`=skipped/);
      assert.equal(md.includes('Confirmed physical RAM commit ceiling'), false);
      assert.equal(md.includes('NaN'), false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test('synthesize-report renders Cache/KV totalPhaseElapsedSeconds, non-numeric burst httpStatusCounts, and requestBody memory_limit_exceeded', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tg-summary-fields-'));
  const out = join(dir, 'report.md');
  const MiB = 1024 * 1024;
  try {
    await writeFile(join(dir, 'cache-limits.json'), JSON.stringify({
      cliVersion: '0.3.0',
      totalPhaseElapsedSeconds: 41.25,
      boundaries: { keySize: { passed128: true, passed129: false }, valueSize: { largestPassingAsciiBytes: 65536, smallestFailingAsciiBytes: 65537, encodingCheck: { unit: 'utf8-bytes' } }, ttl: { passed0: false, passed2592000: true, passed2592001: false }, getManyCount: { passed100: true, passed101: false }, ops: { ok: true } },
      canary: { attempts: 3, hits: 3, matches: 3, persistent: true },
      getManyPayload: { limitHit: false, maxTestedKeys: 100, largestPassingKeys: 100, largestPassingHits: 100, largestPassingCombinedBytes: 6556400 },
      eviction: { limitConfirmed: false, evictionObserved: false, stoppedReason: 'size-cap', maxMiBCap: 16, maxSecondsCap: 120, ttlSeconds: 300, elapsedSeconds: 19.8, keysWritten: 256, totalValueJsonBytes: 16777216 },
    }));

    await writeFile(join(dir, 'kv-limits.json'), JSON.stringify({
      cliVersion: '0.3.0',
      totalPhaseElapsedSeconds: 182.5,
      boundaries: { keySize: { passed128: true, passed129: false }, valueSize: { largestPassingAsciiBytes: 65536, smallestFailingAsciiBytes: 65537, encodingCheck: { unit: 'utf8-bytes' } }, getManyCount: { passed100: true, passed101: false }, listLimit: { passed1000: true, passed1001: false }, entriesLimit: { passed100: true, passed101: false }, ops: { ok: true } },
      entriesPageProbe: { ok: true, requestedLimit: 100, totalStoredKeysAtProbe: 40, returnedEntries: 16, returnedTotalBytes: 1049024, hasCursor: true },
      getManyPayload: { limitHit: false, maxTestedKeys: 40, largestPassingKeys: 40, largestPassingHits: 40, largestPassingCombinedBytes: 2622560 },
      storage: { limitConfirmed: true, stoppedReason: 'kv_storage', elapsedSeconds: 95.4, keysWritten: 1044, totalKeyBytes: 30161, totalValueJsonBytes: 67063824, totalCombinedBytes: 67093985, ambiguousBatches: 0 },
      rateLimits: { consistent: { ok: true, succeeded: 50, attempts: 50 } },
    }));

    await writeFile(join(dir, 'sandbox-limits.json'), JSON.stringify({
      cliVersion: '0.3.0',
      manageRunPayloads: {},
      consoleLogs: {},
      outboundFetch: {
        activeBase: 'https://httpbun.com',
        burst: {
          target: 'https://httpbun.com/status/200',
          largestCleanBurst: 10,
          failOutcomeClass: 'wall_timer_exceeded',
          runs: [
            { requested: 10, attempted: 10, succeeded: 10, outcomeClass: 'ok', httpStatusCounts: { http_200: 10 }, platformErrorCount: 0 },
            { requested: 20, attempted: 20, succeeded: 18, outcomeClass: 'upstream_http_error', httpStatusCounts: { http_200: 18, http_429: 2, non_http_error: 1 }, platformErrorCount: 1 },
            { requested: 50, attempted: 0, succeeded: 0, outcomeClass: 'wall_timer_exceeded', httpStatusCounts: {} },
            { requested: 100, attempted: 0, succeeded: 0, outcomeClass: 'wall_timer_exceeded', httpStatusCounts: null },
          ],
        },
        requestBody: {
          tested: true,
          largestPassingBytes: 20 * MiB,
          smallestFailingBytes: 30 * MiB,
          failOutcomeClass: 'memory_limit_exceeded',
          error: { type: 'CODE_RUN_FAILED', message: 'Terminated: Memory limit exceeded' },
        },
      },
    }));

    await execFileAsync(process.execPath, ['experiments/synthesize-report.mjs', '--reports-dir', dir, '--output', out]);
    const md = await readFile(out, 'utf8');

    assert.match(md, /in 19\.8 s; total phase elapsed: 41\.25 s\)/);
    assert.match(md, /ambiguous batches: 0; fill elapsed: 95\.4 s, total phase elapsed: 182\.5 s\)/);

    assert.match(md, /10 reqs → 10\/10 ok \(`ok`, HTTP 200: 10\)/);
    assert.match(md, /20 reqs → 18\/20 ok \(`upstream_http_error`, HTTP 200: 18, HTTP 429: 2, non http error: 1, platform errors: 1\)/);
    assert.match(md, /50 reqs → 0\/0 ok \(`wall_timer_exceeded`\)/);
    assert.equal(md.includes('http_200'), false);
    assert.equal(md.includes('`wall_timer_exceeded`, )'), false);

    assert.match(md, /POST body ≥ 20\.0 MiB \(isolate OOM at 30\.0 MiB — lower bound\)/);
    assert.match(md, /\*\*`memory_limit_exceeded`\*\* \(isolate RAM OOM lower bound — isolate hit its memory limit allocating\/buffering the request body, NOT a `sdk\.fetch` body size cap/);
    assert.equal(md.includes('NaN'), false);
    assert.equal(md.includes('[object Object]'), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('synthesize-report renders full Phase 2 deployed-limits.json and deployed-state.json cleanly (Groups A-D, Section 10, Cleanup)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tg-summary-deployed-full-'));
  const out = join(dir, 'report.md');
  const KiB = 1024;
  const MiB = 1024 * 1024;
  try {
    await writeFile(join(dir, 'deployed-limits.json'), JSON.stringify({
      schemaVersion: 1,
      cliVersion: '0.3.0',
      measuredAt: '2026-12-30T10:00:00.000Z',
      appId: '123456',
      prefix: '__tg_probe_deadbeef1234:',
      groups: {
        queuedTasks: {
          skipped: false,
          inSync: true,
          baselinePending: 0,
          baselineRunning: 0,
          smoke: { ok: true, outcome: 'completed', driverElapsedMs: 620.5, workerElapsedMs: 12.3, ctxDispatchLatencyMs: 240.0 },
          memory: {
            heap: { memKind: 'heap', maxPassedMib: 127, minFailedMib: 128, lowerBoundOnly: false, capMib: 512 },
            arrayBuffer: { memKind: 'arrayBuffer', maxPassedMib: 127, minFailedMib: 128, lowerBoundOnly: false, capMib: 512 },
          },
          cpu: {
            slices: {
              outcome: 'completed',
              maxCpuSecondsCap: 65,
              sliceIterations: 100_000_000,
              stoppedByCap: true,
              stopReason: 'max-seconds',
              limitConfirmed: false,
              lowerBoundOnly: true,
              lowerBoundMs: 65_120,
              lastCompletedSlice: 430,
              lastCompletedIterations: 43_000_000_000,
              lastCompletedElapsedMs: 65_120,
              driverObservedDrainMs: 66_000,
              windowMs: null,
              timedOut: false,
            },
            syncConfirmation: {
              skipped: false,
              reason: 'cpu-slices-hit-cap',
              referenceIterations: 43_000_000_000,
              passProbe: { factor: 0.7, iterations: 30_100_000_000, ok: true, outcome: 'completed', elapsedMs: 45_200, driverObservedDrainMs: 46_000 },
              failProbe: null,
              confirmedContinuousLimit: false,
            },
          },
          wallClock: {
            outcome: 'killed',
            targetSecondsCap: 120,
            modeUsed: 'fetch-delay',
            host: 'https://httpbun.com',
            fallbackReason: null,
            calls: 29,
            heartbeats: 29,
            stopReason: null,
            clockFrozenInQueuedTask: false,
            limitConfirmed: true,
            lowerBoundOnly: false,
            lowerBoundMs: null,
            lastHeartbeatElapsedMs: 58_000,
            driverObservedDrainMs: 61_200,
            windowMs: [58_000, 61_200],
            timedOut: false,
          },
          ipc: {
            cellBytes: 65_536,
            pollTimeoutMs: 25_000,
            dbAll: { at31: { ok: true, outcome: 'completed' }, at32: { ok: false, outcome: 'killed' }, twoMiBBoundaryObserved: true },
            kvGetMany: { seeded: true, seedWritten: 32, seedError: null, at31: { ok: true, outcome: 'completed' }, at32: { ok: false, outcome: 'killed' }, twoMiBBoundaryObserved: true },
          },
        },
        enqueueLimits: {
          concurrency: {
            skipped: false,
            requested: 20,
            enqueued: 20,
            completed: 20,
            maxObservedRunning: 8,
            maxObservedPending: 12,
            maxConcurrentOverlap: 8,
            clockFrozenIntervals: 0,
          },
          perRunCap: {
            sequential: { ok: false, requested: 15, succeeded: 10, firstFailedAt: 11, error: { name: 'TaskError', type: 'TOO_MANY_TASKS', description: 'At most 10 tasks per run' } },
            parallel: { ok: false, requested: 12, succeeded: 10, failed: 2 },
            perRunCap: 10,
            confirmedCapAt10: true,
          },
          payloadBytes: {
            maxPassedBytes: 65_536,
            minFailedBytes: 65_537,
            lowerBoundOnly: false,
            boundaryFailError: { name: 'TaskError', type: 'PAYLOAD_TOO_LARGE', description: 'Payload exceeds 64 KiB' },
          },
          delayBoundary: {
            delay86401: { delaySeconds: 86_401, ok: false, error: { type: 'DELAY_TOO_LONG', description: 'Max 24h' } },
            atPlus86405: { offsetSeconds: 86_405, ok: false, error: { type: 'DELAY_TOO_LONG', description: 'Max 24h' } },
            delay86400: { delaySeconds: 86_400, ok: true, error: null },
            maxDelaySecondsConfirmed: true,
          },
          queueDepth: {
            delaySeconds: 300,
            maxDepthCap: 500,
            enqueuedInTest: 240,
            maxObservedPending: 241,
            finalPending: 241,
            limitConfirmed: false,
            lowerBoundOnly: true,
            throttledByManageRun: true,
            stopReason: 'manage-run-429',
            firstTaskError: null,
            rpcError: { httpStatus: 429, errorType: 'RATE_LIMITED', error: 'Too many requests' },
          },
        },
        schedules: {
          maxCount: {
            cap: 512,
            maxPassedCount: 50,
            minFailedCount: 51,
            lowerBoundOnly: false,
            boundaryFailError: { httpStatus: 400, errorType: 'TOO_MANY_SCHEDULES', error: 'Max 50 schedules' },
          },
          maxInputBytes: {
            maxPassedBytes: 65_536,
            minFailedBytes: 65_537,
            lowerBoundOnly: false,
            boundaryFailError: { httpStatus: 400, errorType: 'INPUT_TOO_LARGE', error: 'Input too large' },
          },
          nameLengthBoundary: {
            at64: { length: 64, ok: true, error: null },
            at65: { length: 65, ok: false, error: { httpStatus: 400, errorType: 'INVALID_NAME', error: 'Max 64 chars' } },
            confirmedBoundary64: true,
          },
          reset: { ok: true, error: null },
        },
        bundleStatic: {
          singleModuleCap: {
            at1MiB: { bytes: MiB, ok: true },
            at1MiBPlus1: { bytes: MiB + 1, ok: false, error: { httpStatus: 413, errorType: 'MODULE_TOO_LARGE', error: 'Module exceeds 1 MiB' } },
            confirmed1MiBCap: true,
          },
          maxModuleCount: {
            cap: 256,
            baseModuleCount: 2,
            maxPassedTotalModules: 100,
            minFailedTotalModules: 101,
            lowerBoundOnly: false,
            boundaryFailError: { httpStatus: 400, errorType: 'TOO_MANY_MODULES', error: 'Max 100 modules' },
          },
          maxTotalBundleSize: {
            capMiB: 32,
            baseBytes: 4096,
            refinementStepBytes: 64 * KiB,
            maxPassedTotalBytes: 10 * MiB,
            minFailedTotalBytes: 10 * MiB + 64 * KiB,
            lowerBoundOnly: false,
            boundaryFailError: { httpStatus: 413, errorType: 'BUNDLE_TOO_LARGE', error: 'Max 10 MiB bundle' },
          },
          staticSingleFileSize: {
            capBytes: 32 * MiB,
            maxPassedBytes: 10_224 * KiB,
            minFailedBytes: 10_240 * KiB,
            lowerBoundOnly: false,
            rejectionStage: 'upload',
            refinementGranularityBytes: 64 * KiB,
            boundaryFailError: { httpStatus: 413, errorType: 'BLOB_TOO_LARGE', error: 'Blob too large' },
          },
          staticFileCount: {
            cap: 2000,
            maxPassedFiles: 1000,
            minFailedFiles: 1001,
            lowerBoundOnly: false,
            rejectionStage: 'prepare',
            totalBlobUploads: 1,
            boundaryFailError: { httpStatus: 400, errorType: 'TOO_MANY_FILES', error: 'Max 1000 files' },
          },
          staticTotalSiteSize: {
            skipped: false,
            capBytes: 64 * MiB,
            chunkSizeBytes: MiB,
            maxPassedBytes: 50 * MiB,
            minFailedBytes: 50 * MiB + 64 * KiB,
            lowerBoundOnly: false,
            rejectionStage: 'deploy',
            refinementGranularityBytes: 64 * KiB,
            boundaryFailError: { httpStatus: 413, errorType: 'SITE_TOO_LARGE', error: 'Site exceeds 50 MiB' },
          },
          reset: { ok: true, error: null },
        },
      },
    }));

    await writeFile(join(dir, 'deployed-state.json'), JSON.stringify({
      schemaVersion: 1,
      cleaned: true,
      kvPrefix: '__tg_probe_deadbeef1234:',
      backupUsed: true,
      staticFallbackUsed: true,
      backupRemoved: true,
      warnings: [
        'Failed to restore pre-existing static hash (abc123): HTTP 404; falling back to static: { hash: false }.',
      ],
      verification: {
        ok: true,
        revision: 42,
        liveModuleCount: 2,
        remainingProbeModules: [],
        liveScheduleCount: 0,
        liveStaticHash: null,
      },
    }));

    await execFileAsync(process.execPath, ['experiments/synthesize-report.mjs', '--reports-dir', dir, '--output', out]);
    const md = await readFile(out, 'utf8');

    // Provenance + 3 Executive Summary rows
    assert.match(md, /Live measurements for deployed \(v0\.3\.0\)/);
    assert.match(md, /\| \*\*Queued Tasks \(Deployed `tasks\/`\)\*\* \| CPU ≥ 65\.1 s \(cap\); Wall ~58\.0 s–61\.2 s \(`fetch-delay`\); Heap 127\/128 MiB; AB 127\/128 MiB \| db\.all 31=pass\/32=killed; kv\.getMany 31=pass\/32=killed; overlap=8 \(max running=8\) \|.*\| live \(v0\.3\.0\) \|/);
    assert.match(md, /\| \*\*`tasks\.enqueue` & Schedules \(Deployed\)\*\* \| payload 65,536 B pass \/ 65,537 B fail; 10\/run confirmed; 86,400 s confirmed; queue depth ≥ 240 \(peak 241\) \[throttledByManageRun\] \| schedules: count 50 pass \/ 51 fail; input 65,536 B pass \/ 65,537 B fail; name 64 chars pass \/ 65 fail \|.*\| live \(v0\.3\.0\) \|/);
    assert.match(md, /\| \*\*Deploy Bundle & Static Mini App\*\* \| 1-mod 1,048,576 B pass \/ 1,048,577 B fail; mods 100 pass \/ 101 fail; bundle 10\.0 MiB pass \/ 10\.1 MiB fail \| static file 10,224 KiB pass \/ 10,240 KiB fail \[upload\]; count 1,000 pass \/ 1,001 fail \[prepare\]; site 50\.0 MiB pass \/ 50\.1 MiB fail \[deploy\] \|.*\| live \(v0\.3\.0\) \|/);

    // Section 10 headings & key details
    assert.match(md, /### 10\. Deployed Platform Limits \(Phase 2\)/);
    assert.match(md, /#### Group A — Real Queued `tasks\/` Worker/);
    assert.match(md, /#### Group B — `tasks\.enqueue` & Concurrency Limits/);
    assert.match(md, /#### Group C — Cron Schedules/);
    assert.match(md, /#### Group D — Deploy Bundle & Static Mini App Hosting/);
    assert.match(md, /Lower bound only \(`stoppedByCap: true`, safety cap 65 s\)/);
    assert.match(md, /`maxConcurrentOverlap`: 8/);
    assert.match(md, /`throttledByManageRun: true`/);
    assert.match(md, /RATE_LIMITED: Too many requests/);
    assert.match(md, /TOO_MANY_SCHEDULES: Max 50 schedules/);
    assert.match(md, /at `upload` stage/);
    assert.match(md, /at `prepare` stage/);
    assert.match(md, /at `deploy` stage/);

    // Cleanup verification line with staticFallbackUsed warning
    assert.match(md, /Deployed Phase 2 state \(`reports\/deployed-state\.json`\): \*\*confirmed cleaned\*\* \(prefix `__tg_probe_deadbeef1234:`; 0 probe module\(s\) remaining; backup restored; temp backup removed; WARNING: static restore fallback \(`static: \{ hash: false \}`\) used\)/);
    assert.match(md, /Warnings: Failed to restore pre-existing static hash \(abc123\)/);

    assert.equal(md.includes('NaN'), false);
    assert.equal(md.includes('undefined'), false);
    assert.equal(md.includes('[object Object]'), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('synthesize-report isolates deployed probes.jsonl entries and survives in_sync: false, sdk-io caveat, clock-frozen, and malformed Phase 2 payloads', async () => {
  // Subcase A: single-phase deployed-only run with deployed probes in probes.jsonl (including KV helper with deployed prefix) + in_sync: false
  {
    const dir = await mkdtemp(join(tmpdir(), 'tg-summary-deployed-only-'));
    const out = join(dir, 'report.md');
    try {
      await writeFile(join(dir, 'probes.jsonl'), [
        JSON.stringify({ cliVersion: '0.3.0', endpoint: '/manage/deploy', input: { kind: 'manage-deploy' }, ok: false, serverMs: 3002.1, error: 'Terminated: Wall timer exceeded' }),
        JSON.stringify({ cliVersion: '0.3.0', endpoint: '/manage/static/prepare', input: { kind: 'manage-static-prepare' }, ok: false, serverMs: 3003.4, error: 'Terminated: Wall timer exceeded' }),
        JSON.stringify({ cliVersion: '0.3.0', endpoint: '/manage/static/blob', input: { kind: 'manage-static-blob' }, ok: false, serverMs: 3001.9, error: 'Terminated: Wall timer exceeded' }),
        JSON.stringify({ cliVersion: '0.3.0', module: 'endpoints/capacityProbe', input: { kind: 'tasks-deployed', action: 'enqueue-one' }, ok: false, serverMs: 3005.2, error: 'Terminated: Wall timer exceeded' }),
        JSON.stringify({ cliVersion: '0.3.0', module: 'endpoints/capacityProbe', input: { kind: 'kv', action: 'get', prefix: '__tg_probe_isolated:' }, ok: false, serverMs: 3004.5, error: 'Terminated: Wall timer exceeded' }),
        JSON.stringify({ cliVersion: '0.3.0', phase: 'deployed', input: { kind: 'heap', mib: 512 }, ok: true }),
      ].join('\n') + '\n');

      await writeFile(join(dir, 'deployed-limits.json'), JSON.stringify({
        cliVersion: '0.3.0',
        prefix: '__tg_probe_isolated:',
        groups: {
          queuedTasks: {
            skipped: true,
            inSync: false,
            reason: 'tasks-not-in-sync',
            note: 'GET /manage/tasks reported in_sync: false; skipping Group A without hanging.',
          },
          enqueueLimits: {
            concurrency: { skipped: true, reason: 'tasks-not-in-sync', note: 'Skipped due to in_sync: false.' },
            perRunCap: null,
            payloadBytes: null,
            delayBoundary: null,
            queueDepth: null,
          },
          schedules: null,
          bundleStatic: {
            staticSingleFileSize: { maxPassedBytes: null, minFailedBytes: 65_536, rejectionStage: 'prepare', firstFailError: { httpStatus: 403, error: 'Static disabled' } },
            staticTotalSiteSize: { skipped: true, reason: 'single-file-static-failed', note: 'Skipping static total site size because no single static file succeeded.' },
          },
        },
      }));

      await execFileAsync(process.execPath, ['experiments/synthesize-report.mjs', '--reports-dir', dir, '--output', out]);
      const md = await readFile(out, 'utf8');

      // Deploy-free Executive Summary rows must NOT be polluted by deployed probes.jsonl entries
      assert.match(md, /\| \*\*JS Heap Boundary\*\* \| 127 MiB pass \/ 128 MiB fail \|.*\| Oct 9 baseline \(v0\.2\.0\) \|/);
      assert.match(md, /\| \*\*Wall-Clock Timer\*\* \| Not measured explicitly \|.*\| not measured \|/);
      assert.match(md, /\| \*\*Volatile Cache \(`sdk\/cache`\)\*\* \|.*\| not measured \|/);

      // in_sync: false and staticTotalSiteSize skip rendered gracefully
      assert.match(md, /\| \*\*Queued Tasks \(Deployed `tasks\/`\)\*\* \| Skipped \(`in_sync: false`\) \| concurrency skipped \(tasks-not-in-sync\) \|.*\| live \(v0\.3\.0\) \|/);
      assert.match(md, /Skipped cleanly \(`in_sync: false`\)/);
      assert.match(md, /Skipping static total site size because no single static file succeeded/);
      assert.equal(md.includes('NaN'), false);
      assert.equal(md.includes('undefined'), false);
      assert.equal(md.includes('[object Object]'), false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  // Subcase B: clockFrozenInQueuedTask + sdk-io caveat + malformed/uncleaned deployed-state.json
  {
    const dir = await mkdtemp(join(tmpdir(), 'tg-summary-deployed-edge-'));
    const out = join(dir, 'report.md');
    try {
      await writeFile(join(dir, 'deployed-limits.json'), JSON.stringify({
        cliVersion: '0.3.0',
        prefix: '__tg_probe_edge:',
        groups: {
          queuedTasks: {
            skipped: false,
            smoke: { ok: true, outcome: 'completed', driverElapsedMs: 410 },
            memory: { heap: { maxPassedMib: null, minFailedMib: null }, arrayBuffer: null },
            cpu: { slices: { outcome: 'timeout', timedOut: true }, syncConfirmation: { skipped: true, reason: 'no-reference-iterations' } },
            wallClock: {
              outcome: 'completed',
              modeUsed: 'sdk-io',
              fallbackReason: 'all-fetch-hosts-failed',
              calls: 25,
              stopReason: 'clock-frozen',
              clockFrozenInQueuedTask: true,
              limitConfirmed: false,
              lowerBoundOnly: false,
              note: 'Date.now() stayed frozen across async I/O inside queued task.',
            },
            ipc: {
              dbAll: null,
              kvGetMany: { seeded: false, seedError: { httpStatus: 500, errorType: 'INTERNAL', error: 'KV offline' } },
            },
          },
          enqueueLimits: {
            concurrency: { skipped: false, requested: 20, enqueued: 0, completed: 0, enqueueErrors: [{ httpStatus: 503, error: 'Queue busy' }] },
          },
          schedules: { reset: { ok: false, error: { httpStatus: 500, error: 'Reset failed' } } },
          bundleStatic: { reset: { ok: false, error: { message: 'Static reset failed' } } },
        },
      }));

      await writeFile(join(dir, 'deployed-state.json'), JSON.stringify({
        cleaned: false,
        kvPrefix: '__tg_probe_edge:',
        backupUsed: false,
        backupRemoved: false,
        verification: { ok: false, remainingProbeModules: ['tasks/probeWorker'] },
        cleanupErrors: [
          { step: 'restore-deploy', httpStatus: 500, errorType: 'INTERNAL', error: 'Deploy failed' },
          { step: 'verify-get-state', error: 'Probe modules still present after cleanup: tasks/probeWorker' },
        ],
      }));

      await execFileAsync(process.execPath, ['experiments/synthesize-report.mjs', '--reports-dir', dir, '--output', out]);
      const md = await readFile(out, 'utf8');

      assert.match(md, /Wall clock-frozen \(`sdk-io`\)/);
      assert.match(md, /`stopReason: clock-frozen`, mode `sdk-io`, fallback: `all-fetch-hosts-failed`, 25 calls/);
      assert.equal(md.includes('Not measured..'), false);
      assert.match(md, /KV scratch seed failed \(`INTERNAL: KV offline`\)/);
      assert.match(md, /WARNING — cleanup not confirmed/);
      assert.match(md, /1 probe module\(s\) remaining/);
      assert.match(md, /Errors: restore-deploy: INTERNAL: Deploy failed; verify-get-state: Probe modules still present after cleanup: tasks\/probeWorker/);
      assert.equal(md.includes('NaN'), false);
      assert.equal(md.includes('undefined'), false);
      assert.equal(md.includes('[object Object]'), false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  // Subcase C: wallClock in sdk-io mode (non-frozen) emits explicit CPU-limit caveat
  {
    const dir = await mkdtemp(join(tmpdir(), 'tg-summary-deployed-sdkio-'));
    const out = join(dir, 'report.md');
    try {
      await writeFile(join(dir, 'deployed-limits.json'), JSON.stringify({
        cliVersion: '0.3.0',
        prefix: '__tg_probe_sdkio:',
        groups: {
          queuedTasks: {
            skipped: false,
            smoke: { ok: true, outcome: 'completed', driverElapsedMs: 300 },
            memory: { heap: { maxPassedMib: 127, minFailedMib: 128 }, arrayBuffer: { maxPassedMib: 127, minFailedMib: 128 } },
            cpu: { slices: { outcome: 'killed', limitConfirmed: true, lastCompletedSlice: 10, lastCompletedIterations: 1_000_000_000, lastCompletedElapsedMs: 14_000, driverObservedDrainMs: 15_500 } },
            wallClock: {
              outcome: 'killed',
              targetSecondsCap: 120,
              modeUsed: 'sdk-io',
              fallbackReason: 'fetch-unavailable',
              calls: 1200,
              heartbeats: 15,
              clockFrozenInQueuedTask: false,
              limitConfirmed: true,
              lastHeartbeatElapsedMs: 14_500,
              driverObservedDrainMs: 16_000,
            },
            ipc: null,
          },
        },
      }));

      await execFileAsync(process.execPath, ['experiments/synthesize-report.mjs', '--reports-dir', dir, '--output', out]);
      const md = await readFile(out, 'utf8');
      assert.match(md, /Wall ~14\.5 s–16\.0 s \(`sdk-io`\)/);
      assert.match(md, /Caveat: `sdk-io` fallback mode performs repeated SDK calls, so termination could reflect CPU limits rather than a pure wall-clock ceiling/);
      assert.equal(md.includes('NaN'), false);
      assert.equal(md.includes('undefined'), false);
      assert.equal(md.includes('[object Object]'), false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});
