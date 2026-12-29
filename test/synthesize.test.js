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
      assert.match(md, /\*\*Background Tasks \(`tasks\/`\)\*\* \| 255 MiB pass \/ 256 MiB fail; ~12000\.4 ms CPU.*\| live \(v0\.3\.0\) \|/);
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
    assert.match(md, /consistent: error \(INVALID_JSON\)/);
    assert.match(md, /Failed \(RPC timeout\)/);
    assert.match(md, /pending=unknown, running=unknown/);
    assert.match(md, /direct `tasks\/\*` run unsupported \(Tasks direct run disabled\)/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
