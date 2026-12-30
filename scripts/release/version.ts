/**
 * `npm run release:version <x.y.z>`: set the version the harness is published as (the root `package.json` `version`,
 * the root entries of `package-lock.json`, the desktop app's, the SDK's `SDK_VERSION` and the range the template system
 * asks npm for `@fnloom/sdk` and `@fnloom/core` with), then say the commands that
 * release it. Pushing the tag `v<x.y.z>` runs `.github/workflows/release.yml`, which publishes it.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { hubRangeFor, SHARED_IMPORTS_HUB } from '../../packages/sdk/src/sdk-version.ts';
import { REPO, releaseConfig } from './config.ts';

const version = process.argv[2];
if (version === undefined || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) {
  console.error('usage: npm run release:version <x.y.z>');
  process.exit(2);
}
// systems built by this release's SDK import modules from the chat that hubs before SHARED_IMPORTS_HUB don't share,
// so they claim no older hub; a release below it would make its own systems refuse to run on it
if (hubRangeFor(version, version) !== hubRangeFor(version)) {
  console.error(`release:version: ${version} is below ${SHARED_IMPORTS_HUB}, the first hub that shares every module in SHARED_IMPORTS (packages/sdk/src/sdk-version.ts); release ${SHARED_IMPORTS_HUB} or later`);
  process.exit(2);
}

/** Change `"version": "…"` near the top of a JSON file, keeping the rest of its text as it is. */
function setVersion(path: string, count: number): void {
  let text = readFileSync(path, 'utf8');
  let left = count;
  text = text.replace(/("version":\s*")[^"]*(")/g, (match, open: string, close: string) => (left-- > 0 ? `${open}${version}${close}` : match));
  writeFileSync(path, text);
}

const before = releaseConfig().version;
setVersion(join(REPO, 'package.json'), 1);
// the lockfile names the root's version twice: at its top and as `packages[""]`
setVersion(join(REPO, 'package-lock.json'), 2);
const lock = z.object({ version: z.string().optional(), packages: z.record(z.string(), z.object({ version: z.string().optional() }).loose()).optional() })
  .parse(JSON.parse(readFileSync(join(REPO, 'package-lock.json'), 'utf8')));
if (lock.version !== version || lock.packages?.['']?.version !== version) { throw new Error('package-lock.json did not take the version: run npm install'); }
// the desktop app (its own package, outside the workspaces) carries the same version, in its package.json and lockfile
const desktop = join(REPO, 'packages', 'desktop');
if (existsSync(join(desktop, 'package.json'))) {
  setVersion(join(desktop, 'package.json'), 1);
  if (existsSync(join(desktop, 'package-lock.json'))) setVersion(join(desktop, 'package-lock.json'), 2);
}
// the SDK says its version in every system's hello and derives a built system's hub range from it
const sdkVersion = join(REPO, 'packages', 'sdk', 'src', 'sdk-version.ts');
writeFileSync(sdkVersion, readFileSync(sdkVersion, 'utf8').replace(/(export const SDK_VERSION = ')[^']*(';)/, `$1${version}$2`));
// the template asks npm for the SDK at this release when copied out of the repository (`^x.y.z`), and for the
// workspaces' own (`0.0.0`) inside it
// (and the lockfile's copy of those ranges, so `npm ci` still agrees with it)
for (const file of [join(REPO, 'systems', 'template', 'package.json'), join(REPO, 'package-lock.json')]) {
  writeFileSync(file, readFileSync(file, 'utf8').replace(/("@fnloom\/[a-z-]+":\s*")\^[^ "]+( \|\| 0\.0\.0")/g, `$1^${version}$2`));
}
console.info(`${releaseConfig().release.name}: ${before} -> ${version}`);
console.info(`Release it: git commit -am "Release ${version}" && git tag v${version} && git push && git push origin v${version}`);
