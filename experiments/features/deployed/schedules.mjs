import { parseEnvInt } from './state.mjs';
import { extractRpcError } from './kv-store.mjs';
import { binarySearchMax, boundedBrackets, bracketRange } from './binary-search.mjs';

const SCHEDULE_COUNT_PRESETS = [1, 5, 10, 20, 50, 100, 200, 512];
const SCHEDULE_INPUT_BRACKETS_BYTES = [256, 1024, 4096, 16_384, 65_536, 262_144, 1_048_576, 2_097_152];
const SCHEDULE_INPUT_DESCENT_BYTES = [128, 64, 32, 24];
const SCHEDULE_CRON = '0 0 1 1 *';
const INPUT_OVERHEAD_BYTES = Buffer.byteLength(JSON.stringify({ noop: true, d: '' }), 'utf8');

function buildCountSchedules(count) {
  const schedules = {};
  for (let i = 0; i < count; i++) {
    schedules[`probe_s_${i}`] = {
      task: 'probeWorker',
      cron: SCHEDULE_CRON,
      input: { noop: true },
      enabled: false,
    };
  }
  return schedules;
}

function buildInputSizeSchedule(jsonBytes) {
  const padLen = Math.max(0, jsonBytes - INPUT_OVERHEAD_BYTES);
  const inputObj = { noop: true, d: 'a'.repeat(padLen) };
  const actualJsonBytes = Buffer.byteLength(JSON.stringify(inputObj), 'utf8');
  return {
    actualJsonBytes,
    schedules: {
      probe_input_sz: {
        task: 'probeWorker',
        cron: SCHEDULE_CRON,
        input: inputObj,
        enabled: false,
      },
    },
  };
}

function buildNamedSchedule(name) {
  return {
    [name]: {
      task: 'probeWorker',
      cron: SCHEDULE_CRON,
      input: { noop: true },
      enabled: false,
    },
  };
}

export async function runSchedulesGroup({
  requestBatchDeploy,
  env = process.env,
  log = () => {},
}) {
  const maxSchedulesCap = parseEnvInt(env, 'TGCLOUD_DEPLOYED_MAX_SCHEDULES', 512, 1, 10_000);
  const countBrackets = boundedBrackets(SCHEDULE_COUNT_PRESETS, maxSchedulesCap);

  let maxCount = null;
  let maxInputBytes = null;
  let nameLengthBoundary = null;
  let resetResult = null;

  try {
    log(`[deployed:C] Measuring max schedule count (cap ${maxSchedulesCap}, enabled: false)...`);
    const testCount = async (count) => {
      const rec = await requestBatchDeploy({ schedules: buildCountSchedules(count) });
      return {
        ok: Boolean(rec?.ok),
        count,
        error: rec?.ok ? null : extractRpcError(rec),
      };
    };

    const countBracket = await bracketRange({
      brackets: countBrackets,
      descentValues: [],
      testValue: testCount,
    });
    const countRefined = await binarySearchMax({
      lowPass: countBracket.lowPass,
      highFail: countBracket.highFail,
      step: 1,
      testValue: testCount,
      probes: countBracket.probes,
    });

    maxCount = {
      cap: maxSchedulesCap,
      maxPassedCount: countRefined.lowPass,
      minFailedCount: countRefined.highFail,
      lowerBoundOnly: countRefined.highFail === null && countRefined.lowPass !== null,
      firstFailError: countBracket.firstFail?.error ?? null,
      boundaryFailError: countRefined.boundaryFail?.error ?? countBracket.firstFail?.error ?? null,
      probes: countRefined.probes,
    };

    log('[deployed:C] Measuring max schedule input JSON size (enabled: false)...');
    const testInputBytes = async (jsonBytes) => {
      const { schedules, actualJsonBytes } = buildInputSizeSchedule(jsonBytes);
      const rec = await requestBatchDeploy({ schedules });
      return {
        ok: Boolean(rec?.ok),
        jsonBytes,
        actualJsonBytes,
        error: rec?.ok ? null : extractRpcError(rec),
      };
    };

    const inputBracket = await bracketRange({
      brackets: SCHEDULE_INPUT_BRACKETS_BYTES,
      descentValues: SCHEDULE_INPUT_DESCENT_BYTES,
      testValue: testInputBytes,
    });
    const inputRefined = await binarySearchMax({
      lowPass: inputBracket.lowPass,
      highFail: inputBracket.highFail,
      step: 1,
      testValue: testInputBytes,
      probes: inputBracket.probes,
    });

    maxInputBytes = {
      maxPassedBytes: inputRefined.lowPass,
      minFailedBytes: inputRefined.highFail,
      lowerBoundOnly: inputRefined.highFail === null && inputRefined.lowPass !== null,
      firstFailError: inputBracket.firstFail?.error ?? null,
      boundaryFailError: inputRefined.boundaryFail?.error ?? inputBracket.firstFail?.error ?? null,
      probes: inputRefined.probes,
    };

    log('[deployed:C] Measuring schedule name length boundary (64 vs 65)...');
    const name64 = `p_${'a'.repeat(62)}`;
    const name65 = `p_${'a'.repeat(63)}`;
    const rec64 = await requestBatchDeploy({ schedules: buildNamedSchedule(name64) });
    const rec65 = await requestBatchDeploy({ schedules: buildNamedSchedule(name65) });

    nameLengthBoundary = {
      at64: {
        length: name64.length,
        ok: Boolean(rec64?.ok),
        error: rec64?.ok ? null : extractRpcError(rec64),
      },
      at65: {
        length: name65.length,
        ok: Boolean(rec65?.ok),
        error: rec65?.ok ? null : extractRpcError(rec65),
      },
      confirmedBoundary64: Boolean(rec64?.ok && !rec65?.ok),
    };
  } finally {
    try {
      const rec = await requestBatchDeploy({ schedules: {} });
      resetResult = {
        ok: Boolean(rec?.ok),
        error: rec?.ok ? null : extractRpcError(rec),
      };
    } catch (err) {
      resetResult = {
        ok: false,
        error: { message: err?.message ?? String(err) },
      };
    }
  }

  return {
    maxCount,
    maxInputBytes,
    nameLengthBoundary,
    reset: resetResult,
  };
}
