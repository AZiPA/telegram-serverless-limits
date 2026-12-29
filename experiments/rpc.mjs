import { mkdir, readFile, appendFile } from 'node:fs/promises';
import { resolveToken } from '@tgcloud/cli/src/core/credentials.js';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { getInstalledCliVersion } from './cli-version.mjs';

const source = await readFile(new URL('./runtime.js', import.meta.url), 'utf8');
const runtimeSha256 = createHash('sha256').update(source).digest('hex');
const minimalSource = await readFile(new URL('./buffer-isolated.js', import.meta.url), 'utf8');
const minimalSha256 = createHash('sha256').update(minimalSource).digest('hex');
const reports = 'reports';
const cliVersion = getInstalledCliVersion();
const MODULE_NAME_RE = /^(?:endpoints|tasks|handlers)\/[A-Za-z_][A-Za-z0-9_]*$/;
const STANDARD_ENVELOPE_KEYS = new Set([
  'ok',
  'result',
  'description',
  'error',
  'error_type',
  'error_code',
  'parameters',
]);
const MAX_RAW_RESPONSE_CHARS = 2000;

async function getCredentials() {
  return resolveToken();
}

export async function probeAppId() {
  return (await getCredentials()).split(':')[0];
}

function apiBaseUrl() {
  const base = (process.env.TG_CLOUD_API_URL || 'https://cloud.telegram.org').replace(/\/+$/, '');
  const beta = process.env.TGCLOUD_BETA === '1' ? '/beta' : '';
  return `${base}${beta}`;
}

async function persistRecord(record, token) {
  await mkdir(reports, { recursive: true });
  const serialized = JSON.stringify(record);
  const redacted = token ? serialized.split(token).join('[REDACTED]') : serialized;
  const safeRecord = JSON.parse(redacted);
  await appendFile('reports/probes.jsonl', JSON.stringify(safeRecord) + '\n');
  return safeRecord;
}

async function parseEnvelopeResponse(response) {
  const rawText = await response.text();
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return {
      parsed: null,
      httpStatus: response.status,
      errorRecord: {
        ok: false,
        httpStatus: response.status,
        serverMs: null,
        value: null,
        error: `Invalid JSON response (HTTP ${response.status})`,
        errorType: 'INVALID_JSON',
        errorCode: null,
        parameters: null,
        rawResponse: rawText.slice(0, MAX_RAW_RESPONSE_CHARS),
      },
    };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      parsed: null,
      httpStatus: response.status,
      errorRecord: {
        ok: false,
        httpStatus: response.status,
        serverMs: null,
        value: null,
        error: `Unexpected JSON envelope (HTTP ${response.status})`,
        errorType: 'UNEXPECTED_ENVELOPE',
        errorCode: null,
        parameters: null,
        rawResponse: parsed,
      },
    };
  }
  return { parsed, httpStatus: response.status, errorRecord: null };
}

function hasUnexpectedEnvelopeKeys(envelope) {
  return Object.keys(envelope).some((key) => !STANDARD_ENVELOPE_KEYS.has(key));
}

// Verified against @tgcloud/cli v0.3.0 internals (src/core/credentials.js, src/api/client.js, src/api/endpoints.js).
export async function requestProbe(
  input,
  {
    timeoutMs = 90_000,
    retryRateLimit = true,
    retries = 3,
    runtime = 'sdk',
    moduleName = 'endpoints/capacityProbe',
    ctx = {},
  } = {},
) {
  if (!['sdk', 'minimal'].includes(runtime)) throw new Error('Unknown probe runtime');
  if (typeof moduleName !== 'string' || !MODULE_NAME_RE.test(moduleName)) {
    throw new Error(`Invalid probe module name: ${moduleName}`);
  }
  if (ctx === null || typeof ctx !== 'object' || Array.isArray(ctx)) {
    throw new Error('Probe ctx must be a plain JSON object');
  }
  const token = await getCredentials();
  const appId = token.split(':')[0];
  const started = performance.now();
  let record;
  try {
    const response = await fetch(`${apiBaseUrl()}/${appId}/manage/run`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        module: moduleName,
        sources: { [moduleName]: runtime === 'minimal' ? minimalSource : source },
        args: input,
        ctx,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const { parsed: envelope, httpStatus, errorRecord } = await parseEnvelopeResponse(response);
    if (errorRecord) {
      record = { ...errorRecord, logs: [] };
    } else {
      const result = envelope.result;
      const ok = envelope.ok === true && !result?.result?.__error;
      record = {
        ok,
        httpStatus,
        serverMs: Number.isFinite(result?.time ?? envelope.parameters?.time)
          ? (result?.time ?? envelope.parameters.time) * 1000 : null,
        value: result?.result,
        error: envelope.description ?? envelope.error ?? result?.result?.message ?? (ok ? null : `HTTP ${httpStatus}`),
        errorType: envelope.error_type ?? null,
        errorCode: envelope.error_code ?? null,
        parameters: envelope.parameters ?? null,
        logs: result?.log ?? envelope.parameters?.log ?? [],
        ...(!ok || hasUnexpectedEnvelopeKeys(envelope) ? { rawEnvelope: envelope } : {}),
      };
    }
  } catch (error) {
    record = { ok: false, error: error.message, errorType: error.name, serverMs: null };
  }
  record = {
    at: new Date().toISOString(),
    appId,
    cliVersion,
    module: moduleName,
    runtime,
    runtimeSha256: runtime === 'minimal' ? minimalSha256 : runtimeSha256,
    input,
    roundTripMs: performance.now() - started,
    ...record,
  };
  const safeRecord = await persistRecord(record, token);
  const retryAfter = safeRecord.parameters?.retry_after;
  if (retryRateLimit && retries > 0 && safeRecord.httpStatus === 429 &&
      safeRecord.errorType === 'RATE_LIMITED' && Number.isFinite(retryAfter) && retryAfter >= 0) {
    const seconds = Math.ceil(retryAfter) + 1;
    console.log(JSON.stringify({ waitingForRateLimitSeconds: seconds }));
    await delay(seconds * 1000);
    return requestProbe(input, { timeoutMs, retryRateLimit, retries: retries - 1, runtime, moduleName, ctx });
  }
  return safeRecord;
}

export async function requestTasksStatus({ timeoutMs = 30_000, retryRateLimit = true, retries = 3 } = {}) {
  const token = await getCredentials();
  const appId = token.split(':')[0];
  const started = performance.now();
  let record;
  try {
    const response = await fetch(`${apiBaseUrl()}/${appId}/manage/tasks`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const { parsed: envelope, httpStatus, errorRecord } = await parseEnvelopeResponse(response);
    if (errorRecord) {
      record = errorRecord;
    } else {
      const ok = envelope.ok === true;
      record = {
        ok,
        httpStatus,
        serverMs: null,
        value: ok ? (envelope.result ?? null) : null,
        error: ok ? null : (envelope.description ?? envelope.error ?? `HTTP ${httpStatus}`),
        errorType: envelope.error_type ?? null,
        errorCode: envelope.error_code ?? null,
        parameters: envelope.parameters ?? null,
        ...(!ok || hasUnexpectedEnvelopeKeys(envelope) ? { rawEnvelope: envelope } : {}),
      };
    }
  } catch (error) {
    record = { ok: false, error: error.message, errorType: error.name, serverMs: null, value: null };
  }
  record = {
    at: new Date().toISOString(),
    appId,
    cliVersion,
    endpoint: '/manage/tasks',
    input: { kind: 'manage-tasks' },
    roundTripMs: performance.now() - started,
    ...record,
  };
  const safeRecord = await persistRecord(record, token);
  const retryAfter = safeRecord.parameters?.retry_after;
  if (retryRateLimit && retries > 0 && safeRecord.httpStatus === 429 &&
      safeRecord.errorType === 'RATE_LIMITED' && Number.isFinite(retryAfter) && retryAfter >= 0) {
    const seconds = Math.ceil(retryAfter) + 1;
    console.log(JSON.stringify({ waitingForRateLimitSeconds: seconds }));
    await delay(seconds * 1000);
    return requestTasksStatus({ timeoutMs, retryRateLimit, retries: retries - 1 });
  }
  return safeRecord;
}

export function printProbe(record) {
  console.log(JSON.stringify(record));
}
