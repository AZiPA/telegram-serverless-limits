import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';

test('RPC respects retry_after, retains timing and never records a token', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tg-probe-test-'));
  const fakeToken = 'app1:test_secret';
  const calls = [];
  const server = createServer((request, response) => {
    calls.push(Date.now());
    assert.equal(request.url, '/app1/manage/run');
    assert.equal(request.headers.authorization, `Bearer ${fakeToken}`);
    request.resume();
    response.setHeader('Content-Type', 'application/json');
    response.setHeader('Connection', 'close');
    if (calls.length === 1) {
      response.writeHead(429);
      response.end(JSON.stringify({ ok: false, error_type: 'RATE_LIMITED', parameters: { retry_after: 0 } }));
    } else {
      response.end(JSON.stringify({ ok: true, result: { time: 0.02, result: { echoed: fakeToken } } }));
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const moduleUrl = new URL('../experiments/rpc.mjs', import.meta.url).href;
    const script = `import { requestProbe } from ${JSON.stringify(moduleUrl)};
      console.log(JSON.stringify(await requestProbe({ kind: 'metadata' })));`;
    const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], {
      cwd: directory,
      env: { ...process.env, TGCLOUD_TOKEN: fakeToken, TGCLOUD_BETA: '0',
        TG_CLOUD_API_URL: `http://127.0.0.1:${server.address().port}` },
    });
    assert.equal(calls.length, 2);
    assert.ok(calls[1] - calls[0] >= 900);
    const recordsText = await readFile(join(directory, 'reports/probes.jsonl'), 'utf8');
    assert.equal(recordsText.includes(fakeToken), false);
    assert.equal(stdout.includes(fakeToken), false);
    const records = recordsText.trim().split('\n').map(line => JSON.parse(line));
    assert.equal(records[0].httpStatus, 429);
    assert.equal(records[1].serverMs, 20);
    assert.equal(records[1].value.echoed, '[REDACTED]');
    assert.equal(records[1].cliVersion, '0.3.0');
    assert.equal(records[1].module, 'endpoints/capacityProbe');
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});

test('RPC supports tasks/* module execution, custom ctx, GET /manage/tasks, and cwd-independent CLI version', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tg-probe-v030-'));
  const fakeToken = 'app2:secret_xyz';
  const received = [];
  const server = createServer((request, response) => {
    let raw = '';
    request.on('data', chunk => { raw += chunk; });
    request.on('end', () => {
      received.push({ method: request.method, url: request.url, body: raw ? JSON.parse(raw) : null });
      response.setHeader('Content-Type', 'application/json');
      response.setHeader('Connection', 'close');
      if (request.url === '/app2/manage/tasks') {
        response.end(JSON.stringify({ ok: true, result: { pending: 0, running: 0, schedules: [], in_sync: true, secretEcho: fakeToken } }));
      } else {
        assert.equal(request.url, '/app2/manage/run');
        response.end(JSON.stringify({ ok: true, result: { time: 0.015, result: { ok: true } } }));
      }
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const rpcUrl = new URL('../experiments/rpc.mjs', import.meta.url).href;
    const versionUrl = new URL('../experiments/cli-version.mjs', import.meta.url).href;
    const script = `
      import assert from 'node:assert/strict';
      import { requestProbe, requestTasksStatus } from ${JSON.stringify(rpcUrl)};
      import { getInstalledCliVersion } from ${JSON.stringify(versionUrl)};
      assert.equal(getInstalledCliVersion(), '0.3.0');
      await assert.rejects(() => requestProbe({ kind: 'metadata' }, { moduleName: '../escape' }));
      const taskRes = await requestProbe(
        { kind: 'tasks', action: 'context' },
        { moduleName: 'tasks/capacityProbe', ctx: { task: { name: 'capacityProbe' } } }
      );
      const statusRes = await requestTasksStatus();
      console.log(JSON.stringify({ taskRes, statusRes }));
    `;
    const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], {
      cwd: directory,
      env: { ...process.env, TGCLOUD_TOKEN: fakeToken, TGCLOUD_BETA: '0',
        TG_CLOUD_API_URL: `http://127.0.0.1:${server.address().port}` },
    });
    assert.equal(stdout.includes(fakeToken), false);
    assert.equal(received.length, 2);
    assert.equal(received[0].method, 'POST');
    assert.equal(received[0].body.module, 'tasks/capacityProbe');
    assert.ok('tasks/capacityProbe' in received[0].body.sources);
    assert.deepEqual(received[0].body.ctx, { task: { name: 'capacityProbe' } });
    assert.equal(received[1].method, 'GET');
    assert.equal(received[1].url, '/app2/manage/tasks');

    const parsed = JSON.parse(stdout);
    assert.equal(parsed.taskRes.module, 'tasks/capacityProbe');
    assert.equal(parsed.taskRes.cliVersion, '0.3.0');
    assert.equal(parsed.statusRes.ok, true);
    assert.equal(parsed.statusRes.value.secretEcho, '[REDACTED]');
    assert.equal(parsed.statusRes.cliVersion, '0.3.0');
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});

test('importing rpc.mjs and run.mjs without TGCLOUD_TOKEN or .tgcloud/credentials does not exit', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tg-probe-notoken-'));
  try {
    const rpcUrl = new URL('../experiments/rpc.mjs', import.meta.url).href;
    const runUrl = new URL('../experiments/run.mjs', import.meta.url).href;
    const script = `
      import * as rpc from ${JSON.stringify(rpcUrl)};
      import { runPhase } from ${JSON.stringify(runUrl)};
      console.log(JSON.stringify({
        hasProbe: typeof rpc.requestProbe === 'function',
        hasTasksStatus: typeof rpc.requestTasksStatus === 'function',
        hasRunPhase: typeof runPhase === 'function',
      }));
    `;
    const cleanEnv = { ...process.env };
    delete cleanEnv.TGCLOUD_TOKEN;
    const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], {
      cwd: directory,
      env: cleanEnv,
    });
    assert.deepEqual(JSON.parse(stdout), {
      hasProbe: true,
      hasTasksStatus: true,
      hasRunPhase: true,
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('RPC preserves HTTP status, raw bodies, and token redaction on non-JSON/unexpected envelopes and picks up token changes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tg-probe-unexpected-'));
  const tokenA = 'app10:secret_alpha';
  const tokenB = 'app20:secret_beta';
  const seenAuth = [];
  const server = createServer((request, response) => {
    seenAuth.push({ url: request.url, auth: request.headers.authorization });
    request.resume();
    response.setHeader('Connection', 'close');
    if (request.url === '/app10/manage/run') {
      response.writeHead(502, { 'Content-Type': 'text/html' });
      response.end(`<html>Bad Gateway ${tokenA}</html>`);
    } else if (request.url === '/app10/manage/tasks') {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(['unexpected', 'array', tokenA]));
    } else {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({
        ok: true,
        result: { queue: { pending: 2, running: 1 }, schedules: {}, in_sync: true },
        extra_platform_field: 'kept',
      }));
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const rpcUrl = new URL('../experiments/rpc.mjs', import.meta.url).href;
    const script = `
      import { requestProbe, requestTasksStatus, probeAppId } from ${JSON.stringify(rpcUrl)};
      process.env.TGCLOUD_TOKEN = ${JSON.stringify(tokenA)};
      const badRun = await requestProbe({ kind: 'metadata' });
      const weirdTasks = await requestTasksStatus();
      process.env.TGCLOUD_TOKEN = ${JSON.stringify(tokenB)};
      const switchedAppId = await probeAppId();
      const liveTasks = await requestTasksStatus();
      console.log(JSON.stringify({ badRun, weirdTasks, switchedAppId, liveTasks }));
    `;
    const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], {
      cwd: directory,
      env: {
        ...process.env,
        TGCLOUD_BETA: '0',
        TG_CLOUD_API_URL: `http://127.0.0.1:${server.address().port}`,
      },
    });
    assert.equal(stdout.includes(tokenA), false);
    assert.equal(stdout.includes(tokenB), false);
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.badRun.ok, false);
    assert.equal(parsed.badRun.httpStatus, 502);
    assert.equal(parsed.badRun.errorType, 'INVALID_JSON');
    assert.match(parsed.badRun.rawResponse, /Bad Gateway \[REDACTED\]/);

    assert.equal(parsed.weirdTasks.ok, false);
    assert.equal(parsed.weirdTasks.httpStatus, 200);
    assert.equal(parsed.weirdTasks.errorType, 'UNEXPECTED_ENVELOPE');
    assert.deepEqual(parsed.weirdTasks.rawResponse, ['unexpected', 'array', '[REDACTED]']);

    assert.equal(parsed.switchedAppId, 'app20');
    assert.equal(parsed.liveTasks.ok, true);
    assert.deepEqual(parsed.liveTasks.value.queue, { pending: 2, running: 1 });
    assert.equal(parsed.liveTasks.rawEnvelope.extra_platform_field, 'kept');
    assert.equal(seenAuth[2].url, '/app20/manage/tasks');
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});

test('RPC supports customSource and redactLargePayloads with compact probes.jsonl and logStats (including M truncation)', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tg-probe-compact-'));
  const fakeToken = 'app33:secret_compact_xyz';
  const receivedBodies = [];
  const server = createServer((request, response) => {
    let raw = '';
    request.on('data', chunk => { raw += chunk; });
    request.on('end', () => {
      const parsed = JSON.parse(raw);
      receivedBodies.push(parsed);
      response.setHeader('Content-Type', 'application/json');
      response.setHeader('Connection', 'close');
      if (parsed.args?.kind === 'console-probe') {
        response.end(JSON.stringify({
          ok: true,
          result: {
            time: 0.01,
            result: { ok: true },
            log: [
              { _: 'log', t: 0.001, M: 'x'.repeat(2048) },
              ...Array.from({ length: 40 }, (_, i) => ({ _: 'log', t: 0.002, m: `line_${i}` })),
            ],
          },
        }));
      } else {
        response.end(JSON.stringify({
          ok: true,
          result: {
            time: 0.012,
            result: { d: 'z'.repeat(20_000) + fakeToken },
            log: [],
          },
        }));
      }
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const rpcUrl = new URL('../experiments/rpc.mjs', import.meta.url).href;
    const script = `
      import { requestProbe } from ${JSON.stringify(rpcUrl)};
      const bigSrc = 'export default function () { return { ok: true }; }\\n// ' + 's'.repeat(5000);
      const r1 = await requestProbe(
        { kind: 'echo-size', payload: 'p'.repeat(15000) },
        { customSource: bigSrc, redactLargePayloads: true }
      );
      const r2 = await requestProbe(
        { kind: 'console-probe', mode: 'single-line', chars: 4096 },
        { redactLargePayloads: true }
      );
      console.log(JSON.stringify({ r1, r2 }));
    `;
    const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], {
      cwd: directory,
      env: {
        ...process.env,
        TGCLOUD_TOKEN: fakeToken,
        TGCLOUD_BETA: '0',
        TG_CLOUD_API_URL: `http://127.0.0.1:${server.address().port}`,
      },
    });
    assert.equal(stdout.includes(fakeToken), false);
    const probesText = await readFile(join(directory, 'reports/probes.jsonl'), 'utf8');
    assert.equal(probesText.includes(fakeToken), false);
    // probes.jsonl must stay tiny despite 15 KiB input, 20 KiB return value, 5 KiB source, and 41 log entries
    assert.ok(probesText.length < 4000, `Expected compact probes.jsonl (<4000 bytes), got ${probesText.length}`);

    const parsed = JSON.parse(stdout);
    assert.equal(parsed.r1.runtime, 'custom');
    assert.ok(parsed.r1.sourceBytes > 5000);
    assert.equal(parsed.r1.input.payload.__truncated, true);
    assert.equal(parsed.r1.input.payload.length, 15000);
    assert.equal(parsed.r1.value.d.__truncated, true);
    assert.ok(parsed.r1.rawValueJsonBytes > 20000);

    assert.equal(parsed.r2.logStats.count, 41);
    assert.equal(parsed.r2.logStats.truncatedCount, 1);
    assert.equal(parsed.r2.logStats.firstEntry.truncated, true);
    assert.equal(parsed.r2.logStats.firstEntry.chars, 2048);
    assert.deepEqual(parsed.r2.logs, []);
    assert.ok(receivedBodies[0].sources['endpoints/capacityProbe'].includes('s'.repeat(5000)));
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});
