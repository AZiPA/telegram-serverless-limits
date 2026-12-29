import { readFileSync } from 'node:fs';

const installedCliPkgUrl = new URL('../node_modules/@tgcloud/cli/package.json', import.meta.url);
const rootPkgUrl = new URL('../package.json', import.meta.url);

let cachedVersion;

function stripRangePrefix(spec) {
  if (typeof spec !== 'string') return null;
  const cleaned = spec.trim().replace(/^[^0-9]*/, '');
  return cleaned || null;
}

export function getInstalledCliVersion() {
  if (cachedVersion !== undefined) return cachedVersion;
  try {
    const installed = JSON.parse(readFileSync(installedCliPkgUrl, 'utf8'));
    if (typeof installed?.version === 'string' && installed.version.trim()) {
      cachedVersion = installed.version.trim();
      return cachedVersion;
    }
  } catch {
    // Fall back to root package.json dependency specification.
  }
  try {
    const rootPkg = JSON.parse(readFileSync(rootPkgUrl, 'utf8'));
    const spec = rootPkg?.devDependencies?.['@tgcloud/cli'] ?? rootPkg?.dependencies?.['@tgcloud/cli'];
    const parsed = stripRangePrefix(spec);
    if (parsed) {
      cachedVersion = parsed;
      return cachedVersion;
    }
  } catch {
    // Fall through to unknown.
  }
  cachedVersion = 'unknown';
  return cachedVersion;
}
