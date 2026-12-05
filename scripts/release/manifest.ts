/**
 * The release manifest (`manifest.json`): one per version, read by installed hubs to learn what the version is and how
 * to move to it. Built after `pack.ts` from:
 *
 * - the computed flags (`flags.ts`: this release's snapshot against the previous release's, and the overrides in
 *   `release/update/<version>.json`);
 * - the notes in customer words (`release/notes/<version>.md`: a `# Title`, a summary paragraph, and `## New`,
 *   `## Better`, `## Fixed`, `## Removed` lists);
 * - the packed tarballs (`.release/release.json`), each with its size and hashes.
 *
 * It also writes the channel index (`channels/<channel>.json`: the previous index, given with `--index`, plus this
 * version), and this release's snapshot (`release/snapshots/<version>.json`, committed after the release so the next
 * one diffs against it). Signing is `sign.ts`'s.
 *
 * `npm run release:flags`: print the computed flags and what changed, failing on a problem (run it before tagging).
 * `npx tsx scripts/release/manifest.ts --out .release [--index <previous channel index>]`: write the files.
 * `npx tsx scripts/release/manifest.ts --snapshot`: write this version's snapshot.
 * `npx tsx scripts/release/manifest.ts --needs-review`: print `review=true` when the release needs a second review
 *   (a custom installer, or one that reads or changes data), for the release job's gate. Writing the manifest of such a
 *   release needs `FNLOOM_SECOND_REVIEW=approved` (set by the job only after that review).
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ChannelIndex, compareVersions, ReleaseManifest, type ReleaseArtifact, type ReleaseNoteItem, type ReleaseNotes } from '@fnloom/core';
import { z } from 'zod';
import { REPO, releaseConfig } from './config.ts';
import { computeFlags, needsSecondReview, oldestSnapshot, Overrides, previousSnapshot, RELEASE_DIRS, snapshot, type FlagReport } from './flags.ts';

/** The key id manifests are signed with now (`sign.ts`); hubs trust it by this name. */
export const RELEASE_KEY_ID = 'fnloom-release-2026';

/** Read a release's notes (`release/notes/<version>.md`); a release without notes gets a plain title. */
export function readNotes(version: string, text: string | undefined): ReleaseNotes {
  if (text === undefined) return { title: `fnloom ${version}`, summary: '', items: [], url: `https://fnloom.com/releases/${version}/` };
  const lines = text.split(/\r?\n/);
  const title = lines.find((line) => line.startsWith('# '))?.slice(2).trim() ?? `fnloom ${version}`;
  const items: ReleaseNoteItem[] = [];
  const summary: string[] = [];
  let section: ReleaseNoteItem['kind'] | undefined;
  for (const line of lines) {
    const heading = /^##\s+(New|Better|Fixed|Removed)\s*$/i.exec(line);
    if (heading !== null) { section = z.enum(['new', 'better', 'fixed', 'removed']).parse(heading[1]?.toLowerCase()); continue; }
    if (line.startsWith('#')) continue;
    const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
    if (section !== undefined && bullet !== null) items.push({ kind: section, text: (bullet[1] ?? '').trim() });
    else if (section === undefined && line.trim() !== '') summary.push(line.trim());
  }
  return { title, summary: summary.join(' '), items, url: `https://fnloom.com/releases/${version}/` };
}

/** A file's size and hashes. */
function hashes(file: string): Pick<ReleaseArtifact, 'size' | 'sha256' | 'sha512'> {
  const bytes = readFileSync(file);
  return { size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), sha512: createHash('sha512').update(bytes).digest('base64') };
}

const PackedRelease = z.object({ version: z.string(), packages: z.array(z.object({ name: z.string(), version: z.string(), tarball: z.string() })) });

/** A release's hand-written overrides (`release/update/<version>.json`; none: the defaults). */
export function releaseOverrides(version: string): Overrides {
  const overridesFile = join(RELEASE_DIRS.overrides, `${version}.json`);
  return Overrides.parse(existsSync(overridesFile) ? JSON.parse(readFileSync(overridesFile, 'utf8')) : {});
}

/** The flags of this checkout's version. */
export function releaseFlags(version: string): FlagReport {
  const overrides = releaseOverrides(version);
  const from = oldestSnapshot();
  return computeFlags(snapshot(version), previousSnapshot(version), overrides, { nodeRange: releaseConfig().engines.node, ...(from === undefined ? {} : { fromAtLeast: from }) });
}

/** The manifest for this version, from the packed release folder. */
export function buildManifest(out: string, date: string = new Date().toISOString()): { manifest: ReleaseManifest; report: FlagReport } {
  const config = releaseConfig();
  const version = config.version;
  const report = releaseFlags(version);
  const notesFile = join(RELEASE_DIRS.notes, `${version}.md`);
  // a manifest without its artifacts would tell hubs nothing to download: the packed release must be there
  if (!existsSync(join(out, 'release.json'))) throw new Error(`no ${join(out, 'release.json')}: pack the release first (scripts/release/pack.ts)`);
  const packed = PackedRelease.parse(JSON.parse(readFileSync(join(out, 'release.json'), 'utf8')));
  if (packed.version !== version) throw new Error(`the packed release is ${packed.version}, not ${version}`);
  if (packed.packages.length === 0) throw new Error('the packed release has no packages');
  const artifacts = packed.packages.map((pkg) => {
    const file = join(out, pkg.tarball);
    if (!existsSync(file)) throw new Error(`the packed tarball ${file} is missing`);
    const bare = pkg.name.replace(/^@[^/]+\//, '');
    return {
      id: pkg.name === config.release.name ? 'npm' : `npm-${bare}`,
      name: pkg.tarball,
      url: `https://registry.npmjs.org/${pkg.name}/-/${bare}-${pkg.version}.tgz`,
      mirrors: [`${config.release.repository}/releases/download/v${version}/${pkg.tarball}`],
      ...hashes(file),
    };
  });
  // the installer and the checker (scripts/release/updater.ts), served by fnloom.com from the release's files
  for (const [id, name] of [['updater', 'updater.mjs'], ['checker', 'check.mjs']] as const) {
    const file = join(out, name);
    if (!existsSync(file)) continue;
    artifacts.push({
      id, name, url: `https://fnloom.com/updates/v1/releases/${version}/${name}`,
      mirrors: [`${config.release.repository}/releases/download/v${version}/${name}`], ...hashes(file),
    });
  }
  artifacts.push(...runtimeArtifacts(join(out, 'runtimes'), version, `${config.release.repository}/releases/download/v${version}`));
  const manifest = ReleaseManifest.parse({
    format: 1, product: 'fnloom', version, channel: version.includes('-') ? 'beta' : 'stable', date, keyId: RELEASE_KEY_ID,
    notes: readNotes(version, existsSync(notesFile) ? readFileSync(notesFile, 'utf8') : undefined),
    update: report.update,
    artifacts,
  });
  return { manifest, report };
}

/** The Node.js the runtime bundles carry (`packages/desktop/scripts/prepare-runtime.mjs` `NODE_VERSION`). */
export function bundledNode(): string {
  const text = readFileSync(join(REPO, 'packages', 'desktop', 'scripts', 'prepare-runtime.mjs'), 'utf8');
  const found = /export const NODE_VERSION = '([^']+)'/.exec(text)?.[1];
  if (found === undefined) throw new Error('prepare-runtime.mjs names no NODE_VERSION');
  return found;
}

/**
 * The runtime bundles in a folder (`fnloom-runtime-<version>-<platform>-<arch>.tar.gz`, made by the desktop jobs with
 * `runtime-bundle.mjs`), as artifacts `runtime-<platform>-<arch>` downloaded from the release (`base`). A bundle of
 * another version is an error: it would install the wrong hub.
 */
export function runtimeArtifacts(dir: string, version: string, base: string, node: string = bundledNode()): Array<ReleaseArtifact & { url: string }> {
  if (!existsSync(dir)) return [];
  const found: Array<ReleaseArtifact & { url: string }> = [];
  for (const name of readdirSync(dir).sort()) {
    const match = /^fnloom-runtime-(.+)-(win32|darwin|linux)-(x64|arm64)\.tar\.gz$/.exec(name);
    if (match === null) continue;
    const [, of, platform, arch] = match;
    if (of !== version) throw new Error(`${name} is a runtime bundle of ${String(of)}, not ${version}`);
    found.push({ id: `runtime-${String(platform)}-${String(arch)}`, name, url: `${base}/${name}`, mirrors: [], platform, arch, node, ...hashes(join(dir, name)) });
  }
  return found;
}

/** The channel index with this release added to the previous one (none: a new index). */
export function nextIndex(previous: ChannelIndex | undefined, manifest: ReleaseManifest, generatedAt: string = new Date().toISOString()): ChannelIndex {
  const versions = [...(previous?.versions ?? []).filter((v) => v.version !== manifest.version), {
    version: manifest.version, date: manifest.date, fromAtLeast: manifest.update.fromAtLeast, rolling: manifest.update.rolling,
    frontendRefresh: manifest.update.frontendRefresh, destructive: manifest.update.destructive.length > 0, actions: manifest.update.actions.length, title: manifest.notes.title,
  }].sort((a, b) => compareVersions(a.version, b.version));
  const latest = versions.at(-1)?.version ?? manifest.version;
  return ChannelIndex.parse({ format: 1, channel: manifest.channel, latest, versions, revokedKeys: previous?.revokedKeys ?? [], generatedAt });
}

if (process.argv[1]?.endsWith('manifest.ts') === true) {
  const args = process.argv.slice(2);
  const value = (name: string): string | undefined => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
  const version = releaseConfig().version;
  if (args.includes('--snapshot')) {
    mkdirSync(RELEASE_DIRS.snapshots, { recursive: true });
    const file = join(RELEASE_DIRS.snapshots, `${version}.json`);
    writeFileSync(file, `${JSON.stringify(snapshot(version), null, 2)}\n`);
    console.info(`wrote ${file}`);
  } else if (args.includes('--needs-review')) {
    console.info(`review=${String(needsSecondReview(releaseOverrides(version), snapshot(version), previousSnapshot(version)))}`);
  } else if (args.includes('--check')) {
    const report = releaseFlags(version);
    console.info(JSON.stringify(report.update, null, 2));
    for (const note of report.notes) console.info(`note: ${note}`);
    for (const problem of report.problems) console.error(`problem: ${problem}`);
    process.exit(report.problems.length > 0 ? 1 : 0);
  } else {
    const out = value('--out') ?? join(REPO, '.release');
    if (needsSecondReview(releaseOverrides(version), snapshot(version), previousSnapshot(version)) && process.env['FNLOOM_SECOND_REVIEW'] !== 'approved') {
      console.error('problem: this release ships a custom installer, an installer or hook that reads or changes data, or new control commands: it needs its second review (the release-review environment) before its manifest is written');
      process.exit(1);
    }
    const { manifest, report } = buildManifest(out);
    if (report.problems.length > 0) { for (const problem of report.problems) console.error(`problem: ${problem}`); process.exit(1); }
    const index = value('--index');
    const previous = index !== undefined && existsSync(index) ? ChannelIndex.parse(JSON.parse(readFileSync(index, 'utf8'))) : undefined;
    mkdirSync(join(out, 'channels'), { recursive: true });
    writeFileSync(join(out, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    writeFileSync(join(out, 'channels', `${manifest.channel}.json`), `${JSON.stringify(nextIndex(previous, manifest), null, 2)}\n`);
    writeFileSync(join(out, `snapshot-${version}.json`), `${JSON.stringify(snapshot(version), null, 2)}\n`);
    console.info(`wrote ${join(out, 'manifest.json')} (${manifest.update.rolling ? 'rolling' : 'not rolling'}, refresh ${manifest.update.frontendRefresh})`);
  }
}
