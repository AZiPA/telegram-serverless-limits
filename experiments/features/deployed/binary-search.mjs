/**
 * Build ascending brackets bounded by `cap`, appending `cap` when it falls
 * between brackets or below all positive presets.
 */
export function boundedBrackets(presets, cap) {
  const filtered = presets.filter((n) => n <= cap);
  if (filtered.length === 0) return [cap];
  if (filtered[filtered.length - 1] < cap) filtered.push(cap);
  return filtered;
}

/**
 * Escalate through `brackets` using `testValue(value)` (which returns `{ ok, ... }`).
 * If the very first bracket fails and `descentValues` are provided, descends until
 * a passing value is found. Returns `{ lowPass, highFail, firstFail, probes }`.
 */
export async function bracketRange({ brackets, descentValues = [], testValue }) {
  const probes = [];
  let lowPass = null;
  let highFail = null;
  let firstFail = null;

  for (let i = 0; i < brackets.length; i++) {
    const val = brackets[i];
    const res = await testValue(val);
    probes.push({ value: val, phase: 'bracket', ...res });
    if (res.ok) {
      lowPass = val;
    } else {
      highFail = val;
      firstFail = res;
      if (i === 0 && descentValues.length > 0) {
        for (const d of descentValues) {
          if (d >= highFail) continue;
          const dres = await testValue(d);
          probes.push({ value: d, phase: 'descent', ...dres });
          if (dres.ok) {
            lowPass = d;
            break;
          }
          highFail = d;
          firstFail = dres;
        }
      }
      break;
    }
  }

  return { lowPass, highFail, firstFail, probes };
}

/**
 * Binary search the largest passing integer value in `[lowPass, highFail)`
 * aligned to `step` (default 1). Stops when `highFail - lowPass <= step`.
 */
export async function binarySearchMax({ lowPass, highFail, step = 1, testValue, probes = [] }) {
  let lo = lowPass;
  let hi = highFail;
  let boundaryFail = null;

  if (lo === null || hi === null || hi - lo <= step) {
    return { lowPass: lo, highFail: hi, boundaryFail, probes };
  }

  while (hi - lo > step) {
    const rawMid = Math.floor((lo + hi) / 2);
    const alignedMid = step === 1 ? rawMid : lo + Math.floor((rawMid - lo) / step) * step;
    const mid = alignedMid <= lo ? lo + step : alignedMid;
    if (mid >= hi) break;

    const res = await testValue(mid);
    probes.push({ value: mid, phase: 'refine', ...res });
    if (res.ok) {
      lo = mid;
    } else {
      hi = mid;
      boundaryFail = res;
    }
  }

  return { lowPass: lo, highFail: hi, boundaryFail, probes };
}
