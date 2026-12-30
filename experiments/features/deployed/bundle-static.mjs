import { createHash, randomBytes } from 'node:crypto';
import { parseEnvInt } from './state.mjs';
import { extractRpcError } from './kv-store.mjs';
import { binarySearchMax, boundedBrackets, bracketRange } from './binary-search.mjs';

const ONE_KIB = 1024;
const STEP_64_KIB = 64 * ONE_KIB;
const ONE_MIB = 1024 * ONE_KIB;
const STATIC_UPLOAD_TIMEOUT_MS = 120_000;

const MODULE_COUNT_PRESETS = [16, 32, 64, 128, 256];
const STATIC_SINGLE_FILE_PRESETS = [
  STEP_64_KIB,
  1 * ONE_MIB,
  2 * ONE_MIB,
  5 * ONE_MIB,
  10 * ONE_MIB,
  16 * ONE_MIB,
  25 * ONE_MIB,
  32 * ONE_MIB,
];
const STATIC_SINGLE_FILE_DESCENT = [32 * ONE_KIB, 16 * ONE_KIB, 4 * ONE_KIB, ONE_KIB, 64, 1];
const STATIC_FILE_COUNT_PRESETS = [10, 50, 100, 250, 500, 1000, 2000];
const STATIC_FILE_COUNT_DESCENT = [5, 2, 1];
const STATIC_TOTAL_SIZE_PRESETS = [4 * ONE_MIB, 8 * ONE_MIB, 16 * ONE_MIB, 32 * ONE_MIB, 64 * ONE_MIB];
const FILL_CHUNK = Buffer.alloc(STEP_64_KIB, 0x41);

function buildExactSizeJsModule(targetBytes) {
  const header = `export const size = ${targetBytes};\n// `;
  const headerBytes = Buffer.byteLength(header, 'utf8');
  if (targetBytes <= headerBytes) {
    return 'export default 1;\n'.slice(0, targetBytes);
  }
  return header + 'a'.repeat(targetBytes - headerBytes);
}

function buildIncompressibleJsModule(index, targetBytes) {
  const header = `export const b = ${index};\n// `;
  const headerBytes = Buffer.byteLength(header, 'utf8');
  if (targetBytes <= headerBytes) {
    return `export const b = ${index};\n`.slice(0, targetBytes);
  }
  const bodyBytes = targetBytes - headerBytes;
  const rawLen = Math.ceil((bodyBytes * 3) / 4);
  const b64 = randomBytes(rawLen).toString('base64').slice(0, bodyBytes);
  return header + b64;
}

function hashRepeatedAscii(prefixStr, totalBytes) {
  const hash = createHash('sha256');
  let remaining = totalBytes;
  if (prefixStr) {
    const prefixBuf = Buffer.from(prefixStr, 'utf8');
    const slice = prefixBuf.byteLength <= remaining ? prefixBuf : prefixBuf.subarray(0, remaining);
    hash.update(slice);
    remaining -= slice.byteLength;
  }
  while (remaining > 0) {
    const take = Math.min(remaining, FILL_CHUNK.byteLength);
    hash.update(take === FILL_CHUNK.byteLength ? FILL_CHUNK : FILL_CHUNK.subarray(0, take));
    remaining -= take;
  }
  return hash.digest('hex');
}

function materializeRepeatedAscii(prefixStr, totalBytes) {
  const buf = Buffer.alloc(totalBytes, 0x41);
  if (prefixStr) {
    const prefixBuf = Buffer.from(prefixStr, 'utf8');
    prefixBuf.copy(buf, 0, 0, Math.min(prefixBuf.byteLength, totalBytes));
  }
  return buf;
}

function createModuleDeployer(baseModules, requestBatchDeploy) {
  const baseMap = new Map(Object.entries(baseModules || {}));
  const deployedOnServer = new Map(baseMap);

  const deployMap = async (targetMap, extra = {}) => {
    const manifest = Array.from(targetMap.keys());
    const changed_sources = {};
    let changedSourcesBytes = 0;
    for (const [name, code] of targetMap.entries()) {
      if (!deployedOnServer.has(name) || deployedOnServer.get(name) !== code) {
        changed_sources[name] = code;
        changedSourcesBytes += Buffer.byteLength(code, 'utf8');
      }
    }
    const rec = await requestBatchDeploy({
      manifest,
      changed_sources,
      ...extra,
    });
    if (rec?.ok) {
      deployedOnServer.clear();
      for (const [name, code] of targetMap.entries()) {
        deployedOnServer.set(name, code);
      }
    }
    return {
      ok: Boolean(rec?.ok),
      manifestCount: manifest.length,
      changedSourcesCount: Object.keys(changed_sources).length,
      changedSourcesBytes,
      error: rec?.ok ? null : extractRpcError(rec),
    };
  };

  const resetToBase = (extra = {}) => deployMap(new Map(baseMap), extra);

  let baseBytes = 0;
  for (const code of baseMap.values()) {
    baseBytes += Buffer.byteLength(code, 'utf8');
  }

  return { baseMap, baseBytes, deployedOnServer, deployMap, resetToBase };
}

async function deployStaticManifest({
  manifest,
  getBytesForHash,
  requestPrepareStatic,
  requestUploadStaticBlob,
  requestBatchDeploy,
  uploadTimeoutMs = STATIC_UPLOAD_TIMEOUT_MS,
}) {
  const prepRec = await requestPrepareStatic(manifest, {});
  if (!prepRec?.ok || !prepRec.value?.hash) {
    return {
      ok: false,
      stage: 'prepare',
      bundleHash: null,
      missingCount: 0,
      uploadedCount: 0,
      uploadedBytes: 0,
      error: extractRpcError(prepRec),
    };
  }

  const bundleHash = prepRec.value.hash;
  const missing = Array.isArray(prepRec.value.missing) ? prepRec.value.missing : [];
  const uniqueMissing = Array.from(new Set(missing));
  let uploadedCount = 0;
  let uploadedBytes = 0;

  for (const hash of uniqueMissing) {
    const bytes = getBytesForHash(hash);
    const upRec = await requestUploadStaticBlob(hash, bundleHash, bytes, {
      timeoutMs: uploadTimeoutMs,
    });
    if (!upRec?.ok) {
      return {
        ok: false,
        stage: 'upload',
        bundleHash,
        missingCount: uniqueMissing.length,
        uploadedCount,
        uploadedBytes,
        failedHash: hash,
        error: extractRpcError(upRec),
      };
    }
    uploadedCount++;
    uploadedBytes += bytes.byteLength;
  }

  const depRec = await requestBatchDeploy({ static: { hash: bundleHash } });
  if (!depRec?.ok) {
    return {
      ok: false,
      stage: 'deploy',
      bundleHash,
      missingCount: uniqueMissing.length,
      uploadedCount,
      uploadedBytes,
      error: extractRpcError(depRec),
    };
  }

  return {
    ok: true,
    stage: 'ok',
    bundleHash,
    missingCount: uniqueMissing.length,
    uploadedCount,
    uploadedBytes,
    error: null,
  };
}

async function measureSingleModuleCap(deployer) {
  const testSize = async (bytes) => {
    const target = new Map(deployer.baseMap);
    target.set('lib/__tg_probe_single', buildExactSizeJsModule(bytes));
    const res = await deployer.deployMap(target);
    return { bytes, ...res };
  };

  const at1MiB = await testSize(ONE_MIB);
  const at1MiBPlus1 = await testSize(ONE_MIB + 1);
  await deployer.resetToBase();

  return {
    at1MiB,
    at1MiBPlus1,
    confirmed1MiBCap: Boolean(at1MiB.ok && !at1MiBPlus1.ok),
  };
}

async function measureMaxModuleCount(deployer, maxModulesCap) {
  const baseCount = deployer.baseMap.size;
  const rawBrackets = boundedBrackets(MODULE_COUNT_PRESETS, maxModulesCap);
  const brackets = rawBrackets.filter((n) => n >= baseCount);
  if (brackets.length === 0) brackets.push(baseCount);

  const probeSourceCache = new Map();
  const getProbeSource = (idx) => {
    if (!probeSourceCache.has(idx)) {
      probeSourceCache.set(idx, `export const idx = ${idx};\n`);
    }
    return probeSourceCache.get(idx);
  };

  const testTotalModules = async (totalModules) => {
    const probeCount = Math.max(0, totalModules - baseCount);
    const target = new Map(deployer.baseMap);
    for (let i = 0; i < probeCount; i++) {
      target.set(`lib/__tg_probe_m_${i}`, getProbeSource(i));
    }
    const res = await deployer.deployMap(target);
    return {
      totalModules,
      probeModules: probeCount,
      ...res,
    };
  };

  const descent = [8, 4, 2, 1].filter((n) => n >= baseCount && n < brackets[0]);
  if (baseCount < brackets[0] && !descent.includes(baseCount)) descent.push(baseCount);

  const bracket = await bracketRange({
    brackets,
    descentValues: descent,
    testValue: testTotalModules,
  });

  const refined = await binarySearchMax({
    lowPass: bracket.lowPass,
    highFail: bracket.highFail,
    step: 1,
    testValue: testTotalModules,
    probes: bracket.probes,
  });

  await deployer.resetToBase();

  return {
    cap: maxModulesCap,
    baseModuleCount: baseCount,
    maxPassedTotalModules: refined.lowPass,
    minFailedTotalModules: refined.highFail,
    maxPassedProbeModules: refined.lowPass !== null ? Math.max(0, refined.lowPass - baseCount) : null,
    lowerBoundOnly: refined.highFail === null && refined.lowPass !== null,
    firstFailError: bracket.firstFail?.error ?? null,
    boundaryFailError: refined.boundaryFail?.error ?? bracket.firstFail?.error ?? null,
    probes: refined.probes,
  };
}

async function measureMaxTotalBundleSize(deployer, maxBundleMiB) {
  const fullModuleCache = new Map();
  const getFull1MiBModule = (index) => {
    if (!fullModuleCache.has(index)) {
      fullModuleCache.set(index, buildIncompressibleJsModule(index, ONE_MIB));
    }
    return fullModuleCache.get(index);
  };

  const probes = [];
  let passedFullCount = 0;
  let failedAtCount = null;
  let firstFailError = null;

  for (let count = 1; count <= maxBundleMiB; count++) {
    const target = new Map(deployer.baseMap);
    for (let i = 0; i < count; i++) {
      target.set(`lib/__tg_probe_b_${i}`, getFull1MiBModule(i));
    }
    const res = await deployer.deployMap(target);
    const probeBytes = count * ONE_MIB;
    probes.push({
      phase: 'escalate',
      fullModules: count,
      probeBytes,
      totalBytes: deployer.baseBytes + probeBytes,
      ...res,
    });
    if (res.ok) {
      passedFullCount = count;
    } else {
      failedAtCount = count;
      firstFailError = res.error;
      break;
    }
  }

  let maxPassedProbeBytes = passedFullCount * ONE_MIB;
  let minFailedProbeBytes = failedAtCount !== null ? failedAtCount * ONE_MIB : null;
  let boundaryFailError = firstFailError;

  if (failedAtCount !== null) {
    const tailIndex = passedFullCount;
    const baseFullBytes = passedFullCount * ONE_MIB;

    const testExtraBytes = async (extraBytes) => {
      const target = new Map(deployer.baseMap);
      for (let i = 0; i < passedFullCount; i++) {
        target.set(`lib/__tg_probe_b_${i}`, getFull1MiBModule(i));
      }
      if (extraBytes > 0) {
        target.set(`lib/__tg_probe_b_${tailIndex}`, buildIncompressibleJsModule(tailIndex, extraBytes));
      }
      const res = await deployer.deployMap(target);
      return {
        extraBytes,
        probeBytes: baseFullBytes + extraBytes,
        totalBytes: deployer.baseBytes + baseFullBytes + extraBytes,
        ...res,
      };
    };

    const refined = await binarySearchMax({
      lowPass: 0,
      highFail: ONE_MIB,
      step: STEP_64_KIB,
      testValue: testExtraBytes,
      probes,
    });

    maxPassedProbeBytes = baseFullBytes + refined.lowPass;
    minFailedProbeBytes = baseFullBytes + refined.highFail;
    if (refined.boundaryFail?.error) boundaryFailError = refined.boundaryFail.error;
  }

  await deployer.resetToBase();

  return {
    capMiB: maxBundleMiB,
    baseBytes: deployer.baseBytes,
    refinementStepBytes: STEP_64_KIB,
    maxPassedProbeBytes,
    minFailedProbeBytes,
    maxPassedTotalBytes: deployer.baseBytes + maxPassedProbeBytes,
    minFailedTotalBytes: minFailedProbeBytes !== null ? deployer.baseBytes + minFailedProbeBytes : null,
    lowerBoundOnly: failedAtCount === null,
    firstFailError,
    boundaryFailError,
    probes,
  };
}

async function measureStaticSingleFileSize({
  maxStaticFileMiB,
  requestPrepareStatic,
  requestUploadStaticBlob,
  requestBatchDeploy,
  uploadTimeoutMs,
}) {
  const capBytes = maxStaticFileMiB * ONE_MIB;
  const brackets = boundedBrackets(STATIC_SINGLE_FILE_PRESETS, capBytes);
  const hashCache = new Map();

  const buildSingleEntry = (sizeBytes) => {
    let hash = hashCache.get(sizeBytes);
    if (!hash) {
      hash = hashRepeatedAscii('', sizeBytes);
      hashCache.set(sizeBytes, hash);
    }
    const manifest = { 'probe-single.txt': { hash, size: sizeBytes } };
    const getBytesForHash = (h) => {
      if (h !== hash) throw new Error(`Unexpected static blob hash requested: ${h}`);
      return materializeRepeatedAscii('', sizeBytes);
    };
    return { manifest, hash, getBytesForHash };
  };

  const testFull = async (sizeBytes) => {
    const { manifest, getBytesForHash } = buildSingleEntry(sizeBytes);
    const res = await deployStaticManifest({
      manifest,
      getBytesForHash,
      requestPrepareStatic,
      requestUploadStaticBlob,
      requestBatchDeploy,
      uploadTimeoutMs,
    });
    return { sizeBytes, ...res };
  };

  const testPrepareOnly = async (sizeBytes) => {
    const { manifest } = buildSingleEntry(sizeBytes);
    const prepRec = await requestPrepareStatic(manifest, {});
    const ok = Boolean(prepRec?.ok && prepRec.value?.hash);
    return {
      ok,
      sizeBytes,
      stage: ok ? 'prepare-ok' : 'prepare',
      bundleHash: ok ? prepRec.value.hash : null,
      error: ok ? null : extractRpcError(prepRec),
    };
  };

  const bracket = await bracketRange({
    brackets,
    descentValues: STATIC_SINGLE_FILE_DESCENT,
    testValue: testFull,
  });

  const probes = bracket.probes;
  let lowPass = bracket.lowPass;
  let highFail = bracket.highFail;
  let rejectionStage = bracket.firstFail?.stage ?? null;
  let boundaryFailError = bracket.firstFail?.error ?? null;
  let refinementGranularityBytes = null;

  if (lowPass !== null && highFail !== null) {
    if (rejectionStage === 'prepare') {
      const prepRefined = await binarySearchMax({
        lowPass,
        highFail,
        step: 1,
        testValue: testPrepareOnly,
        probes,
      });
      const verified = await testFull(prepRefined.lowPass);
      probes.push({ value: prepRefined.lowPass, phase: 'verify', ...verified });

      if (verified.ok) {
        lowPass = prepRefined.lowPass;
        highFail = prepRefined.highFail;
        refinementGranularityBytes = 1;
        if (prepRefined.boundaryFail?.error) boundaryFailError = prepRefined.boundaryFail.error;
      } else {
        // Upload or deploy rejected below the prepare ceiling; refine end-to-end at 64 KiB.
        rejectionStage = verified.stage;
        boundaryFailError = verified.error;
        refinementGranularityBytes = STEP_64_KIB;
        const fullRefined = await binarySearchMax({
          lowPass: bracket.lowPass,
          highFail: prepRefined.lowPass,
          step: STEP_64_KIB,
          testValue: testFull,
          probes,
        });
        lowPass = fullRefined.lowPass;
        highFail = fullRefined.highFail;
        if (fullRefined.boundaryFail?.error) boundaryFailError = fullRefined.boundaryFail.error;
      }
    } else {
      refinementGranularityBytes = STEP_64_KIB;
      const fullRefined = await binarySearchMax({
        lowPass,
        highFail,
        step: STEP_64_KIB,
        testValue: testFull,
        probes,
      });
      lowPass = fullRefined.lowPass;
      highFail = fullRefined.highFail;
      if (fullRefined.boundaryFail?.error) boundaryFailError = fullRefined.boundaryFail.error;
    }
  }

  return {
    capBytes,
    maxPassedBytes: lowPass,
    minFailedBytes: highFail,
    lowerBoundOnly: highFail === null && lowPass !== null,
    rejectionStage,
    refinementGranularityBytes,
    firstFailError: bracket.firstFail?.error ?? null,
    boundaryFailError,
    probes,
  };
}

async function measureStaticFileCount({
  maxStaticFilesCap,
  requestPrepareStatic,
  requestUploadStaticBlob,
  requestBatchDeploy,
  uploadTimeoutMs,
}) {
  const brackets = boundedBrackets(STATIC_FILE_COUNT_PRESETS, maxStaticFilesCap);
  const tinyBytes = Buffer.from('ok\n', 'utf8');
  const tinyHash = createHash('sha256').update(tinyBytes).digest('hex');
  let totalBlobUploads = 0;

  const buildManifest = (count) => {
    const manifest = {};
    for (let i = 0; i < count; i++) {
      manifest[`f${i}.txt`] = { hash: tinyHash, size: tinyBytes.byteLength };
    }
    return manifest;
  };

  const testCount = async (count) => {
    const res = await deployStaticManifest({
      manifest: buildManifest(count),
      getBytesForHash: () => tinyBytes,
      requestPrepareStatic,
      requestUploadStaticBlob,
      requestBatchDeploy,
      uploadTimeoutMs,
    });
    totalBlobUploads += res.uploadedCount;
    return { count, ...res };
  };

  const bracket = await bracketRange({
    brackets,
    descentValues: STATIC_FILE_COUNT_DESCENT,
    testValue: testCount,
  });

  const refined = await binarySearchMax({
    lowPass: bracket.lowPass,
    highFail: bracket.highFail,
    step: 1,
    testValue: testCount,
    probes: bracket.probes,
  });

  return {
    cap: maxStaticFilesCap,
    maxPassedFiles: refined.lowPass,
    minFailedFiles: refined.highFail,
    lowerBoundOnly: refined.highFail === null && refined.lowPass !== null,
    rejectionStage: bracket.firstFail?.stage ?? null,
    totalBlobUploads,
    firstFailError: bracket.firstFail?.error ?? null,
    boundaryFailError: refined.boundaryFail?.error ?? bracket.firstFail?.error ?? null,
    probes: refined.probes,
  };
}

async function measureStaticTotalSiteSize({
  maxStaticTotalMiB,
  singleFileMaxBytes,
  maxStaticFiles,
  requestPrepareStatic,
  requestUploadStaticBlob,
  requestBatchDeploy,
  uploadTimeoutMs,
}) {
  if (singleFileMaxBytes === null || singleFileMaxBytes <= 0) {
    return {
      skipped: true,
      reason: 'single-file-static-failed',
      note: 'Skipping static total site size because no single static file succeeded.',
    };
  }

  const capBytes = maxStaticTotalMiB * ONE_MIB;
  let chunkSizeBytes = Math.min(ONE_MIB, singleFileMaxBytes);
  if (chunkSizeBytes >= STEP_64_KIB) {
    chunkSizeBytes = Math.floor(chunkSizeBytes / STEP_64_KIB) * STEP_64_KIB;
  }
  if (maxStaticFiles !== null && maxStaticFiles > 0 && Math.ceil(capBytes / chunkSizeBytes) > maxStaticFiles) {
    const needed = Math.ceil(capBytes / maxStaticFiles);
    const aligned = Math.ceil(needed / STEP_64_KIB) * STEP_64_KIB;
    chunkSizeBytes = Math.min(singleFileMaxBytes, aligned);
  }

  const maxFeasibleTotalBytes =
    maxStaticFiles !== null && maxStaticFiles > 0
      ? Math.min(capBytes, maxStaticFiles * chunkSizeBytes)
      : capBytes;
  const brackets = boundedBrackets(STATIC_TOTAL_SIZE_PRESETS, maxFeasibleTotalBytes);

  // Memoize deterministic chunk metadata so chunk_0000.txt .. chunk_XXXX.txt keep
  // identical filenames and SHA-256 hashes across escalating manifests.
  const chunkMetaByIndex = new Map();
  const descriptorByHash = new Map();

  const getFullChunk = (index) => {
    let meta = chunkMetaByIndex.get(index);
    if (!meta) {
      const name = `chunk_${String(index).padStart(4, '0')}.txt`;
      const prefixStr = `TGCHUNK:${String(index).padStart(6, '0')}\n`;
      const hash = hashRepeatedAscii(prefixStr, chunkSizeBytes);
      meta = { name, prefixStr, size: chunkSizeBytes, hash };
      chunkMetaByIndex.set(index, meta);
      descriptorByHash.set(hash, { prefixStr, size: chunkSizeBytes });
    }
    return meta;
  };

  const buildTotalManifest = (totalBytes) => {
    const manifest = {};
    const fullCount = Math.floor(totalBytes / chunkSizeBytes);
    const remainder = totalBytes % chunkSizeBytes;

    for (let i = 0; i < fullCount; i++) {
      const meta = getFullChunk(i);
      manifest[meta.name] = { hash: meta.hash, size: meta.size };
    }
    if (remainder > 0) {
      const prefixStr = `TGTAIL:${remainder}\n`;
      const hash = hashRepeatedAscii(prefixStr, remainder);
      descriptorByHash.set(hash, { prefixStr, size: remainder });
      manifest['chunk_tail.txt'] = { hash, size: remainder };
    }
    return manifest;
  };

  const getBytesForHash = (hash) => {
    const desc = descriptorByHash.get(hash);
    if (!desc) throw new Error(`Unknown static chunk hash requested: ${hash}`);
    return materializeRepeatedAscii(desc.prefixStr, desc.size);
  };

  let totalChunksUploaded = 0;
  let totalBytesUploaded = 0;

  const testFull = async (totalBytes) => {
    const manifest = buildTotalManifest(totalBytes);
    const res = await deployStaticManifest({
      manifest,
      getBytesForHash,
      requestPrepareStatic,
      requestUploadStaticBlob,
      requestBatchDeploy,
      uploadTimeoutMs,
    });
    totalChunksUploaded += res.uploadedCount;
    totalBytesUploaded += res.uploadedBytes;
    return { totalBytes, fileCount: Object.keys(manifest).length, ...res };
  };

  const testPrepareOnly = async (totalBytes) => {
    const manifest = buildTotalManifest(totalBytes);
    const prepRec = await requestPrepareStatic(manifest, {});
    const ok = Boolean(prepRec?.ok && prepRec.value?.hash);
    return {
      ok,
      totalBytes,
      fileCount: Object.keys(manifest).length,
      stage: ok ? 'prepare-ok' : 'prepare',
      bundleHash: ok ? prepRec.value.hash : null,
      error: ok ? null : extractRpcError(prepRec),
    };
  };

  const descent = [2 * ONE_MIB, ONE_MIB, 512 * ONE_KIB, STEP_64_KIB].filter((n) => n < brackets[0]);
  const bracket = await bracketRange({
    brackets,
    descentValues: descent,
    testValue: testFull,
  });

  const probes = bracket.probes;
  let lowPass = bracket.lowPass;
  let highFail = bracket.highFail;
  let rejectionStage = bracket.firstFail?.stage ?? null;
  let boundaryFailError = bracket.firstFail?.error ?? null;
  let refinementGranularityBytes = null;

  if (lowPass !== null && highFail !== null) {
    if (rejectionStage === 'prepare') {
      const prepRefined = await binarySearchMax({
        lowPass,
        highFail,
        step: 1,
        testValue: testPrepareOnly,
        probes,
      });
      const verified = await testFull(prepRefined.lowPass);
      probes.push({ value: prepRefined.lowPass, phase: 'verify', ...verified });

      if (verified.ok) {
        lowPass = prepRefined.lowPass;
        highFail = prepRefined.highFail;
        refinementGranularityBytes = 1;
        if (prepRefined.boundaryFail?.error) boundaryFailError = prepRefined.boundaryFail.error;
      } else {
        rejectionStage = verified.stage;
        boundaryFailError = verified.error;
        refinementGranularityBytes = STEP_64_KIB;
        const fullRefined = await binarySearchMax({
          lowPass: bracket.lowPass,
          highFail: prepRefined.lowPass,
          step: STEP_64_KIB,
          testValue: testFull,
          probes,
        });
        lowPass = fullRefined.lowPass;
        highFail = fullRefined.highFail;
        if (fullRefined.boundaryFail?.error) boundaryFailError = fullRefined.boundaryFail.error;
      }
    } else {
      refinementGranularityBytes = STEP_64_KIB;
      const fullRefined = await binarySearchMax({
        lowPass,
        highFail,
        step: STEP_64_KIB,
        testValue: testFull,
        probes,
      });
      lowPass = fullRefined.lowPass;
      highFail = fullRefined.highFail;
      if (fullRefined.boundaryFail?.error) boundaryFailError = fullRefined.boundaryFail.error;
    }
  }

  return {
    skipped: false,
    capBytes: maxFeasibleTotalBytes,
    chunkSizeBytes,
    maxPassedBytes: lowPass,
    minFailedBytes: highFail,
    lowerBoundOnly: highFail === null && lowPass !== null,
    rejectionStage,
    refinementGranularityBytes,
    totalChunksUploaded,
    totalBytesUploaded,
    firstFailError: bracket.firstFail?.error ?? null,
    boundaryFailError,
    probes,
  };
}

export async function runBundleStaticGroup({
  baseModules,
  requestBatchDeploy,
  requestPrepareStatic,
  requestUploadStaticBlob,
  env = process.env,
  log = () => {},
  uploadTimeoutMs = STATIC_UPLOAD_TIMEOUT_MS,
}) {
  const maxModulesCap = parseEnvInt(env, 'TGCLOUD_DEPLOYED_MAX_MODULES', 256, 1, 10_000);
  const maxBundleMiB = parseEnvInt(env, 'TGCLOUD_DEPLOYED_MAX_BUNDLE_MIB', 32, 1, 512);
  const maxStaticFileMiB = parseEnvInt(env, 'TGCLOUD_DEPLOYED_MAX_STATIC_FILE_MIB', 32, 1, 512);
  const maxStaticFilesCap = parseEnvInt(env, 'TGCLOUD_DEPLOYED_MAX_STATIC_FILES', 2000, 1, 100_000);
  const maxStaticTotalMiB = parseEnvInt(env, 'TGCLOUD_DEPLOYED_MAX_STATIC_TOTAL_MIB', 64, 1, 1024);

  const deployer = createModuleDeployer(baseModules, requestBatchDeploy);

  let singleModuleCap = null;
  let maxModuleCount = null;
  let maxTotalBundleSize = null;
  let staticSingleFileSize = null;
  let staticFileCount = null;
  let staticTotalSiteSize = null;
  let resetResult = null;

  try {
    log('[deployed:D] Measuring single-module POST /deploy cap (1 MiB vs 1 MiB + 1 B)...');
    singleModuleCap = await measureSingleModuleCap(deployer);

    log(`[deployed:D] Measuring max JS module count (cap ${maxModulesCap})...`);
    maxModuleCount = await measureMaxModuleCount(deployer, maxModulesCap);

    log(`[deployed:D] Measuring max total JS bundle size (cap ${maxBundleMiB} MiB)...`);
    maxTotalBundleSize = await measureMaxTotalBundleSize(deployer, maxBundleMiB);

    log(`[deployed:D] Measuring static max single file size (cap ${maxStaticFileMiB} MiB)...`);
    staticSingleFileSize = await measureStaticSingleFileSize({
      maxStaticFileMiB,
      requestPrepareStatic,
      requestUploadStaticBlob,
      requestBatchDeploy,
      uploadTimeoutMs,
    });

    log(`[deployed:D] Measuring static max file count (cap ${maxStaticFilesCap})...`);
    staticFileCount = await measureStaticFileCount({
      maxStaticFilesCap,
      requestPrepareStatic,
      requestUploadStaticBlob,
      requestBatchDeploy,
      uploadTimeoutMs,
    });

    log(`[deployed:D] Measuring static max total site size (cap ${maxStaticTotalMiB} MiB)...`);
    staticTotalSiteSize = await measureStaticTotalSiteSize({
      maxStaticTotalMiB,
      singleFileMaxBytes: staticSingleFileSize.maxPassedBytes,
      maxStaticFiles: staticFileCount.maxPassedFiles,
      requestPrepareStatic,
      requestUploadStaticBlob,
      requestBatchDeploy,
      uploadTimeoutMs,
    });
  } finally {
    try {
      const res = await deployer.resetToBase({ static: { hash: false } });
      resetResult = { ok: res.ok, error: res.error };
    } catch (err) {
      resetResult = { ok: false, error: { message: err?.message ?? String(err) } };
    }
  }

  return {
    singleModuleCap,
    maxModuleCount,
    maxTotalBundleSize,
    staticSingleFileSize,
    staticFileCount,
    staticTotalSiteSize,
    reset: resetResult,
  };
}
