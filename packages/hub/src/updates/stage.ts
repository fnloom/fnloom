/**
 * Staging a runtime: the bundle named in the verified manifest is downloaded to `<data>/updates/downloads/` (resumable:
 * an interrupted download carries on from its `.part` with an HTTP range request), checked against its size and
 * hashes (nothing runs from a file that fails), unpacked into `<data>/runtimes/<version>.staging`, checked (its
 * `runtime.json` names the version) and renamed to `<data>/runtimes/<version>`. Then its packages are linked
 * (`node_modules/@fnloom/*`, which bundles leave out: on Windows they are junctions, which name absolute paths, so they
 * are made only once the folder is where it stays), it is tried (its Node.js loads its packages and prints the version
 * within 10 seconds), and only then gets its `.verified` note naming the manifest. A runtime is never changed in place;
 * one that fails any of this is removed. Runtimes no longer needed (not the current one, the one before it, or the one
 * just staged) are removed after a new one is staged, their links unlinked first so removing never empties the folders
 * they point at. `runtimes/current.json` says which runtime `fnloom start`, the global command and the desktop app run.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { artifactFileName, CurrentRuntime, RuntimeDescriptor, type ReleaseArtifact } from '@fnloom/core';
import { z } from 'zod';
import type { Fetcher } from './feed.ts';
import { unpackTarGzFile } from './tar.ts';

/** The runtimes folder. */
export function runtimesDir(data: string): string {
  return join(data, 'runtimes');
}

/** How long a download may take, all tries of one address together. */
const DOWNLOAD_TIMEOUT = 1_800_000;

/** A file's size and hashes, read as a stream. */
async function fileHashes(file: string): Promise<{ size: number; sha256: string; sha512: string }> {
  const sha256 = createHash('sha256');
  const sha512 = createHash('sha512');
  let size = 0;
  for await (const chunk of createReadStream(file)) {
    const bytes: Buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += bytes.length;
    sha256.update(bytes);
    sha512.update(bytes);
  }
  return { size, sha256: sha256.digest('hex'), sha512: sha512.digest('base64') };
}

/** A file's size and hashes. */
type Hashed = { size: number; sha256: string; sha512: string };

/** Hashes kept as bytes go by (the bytes are never kept). */
function hasher(): { update(bytes: Buffer): void; done(): Hashed; through(): Transform } {
  const sha256 = createHash('sha256');
  const sha512 = createHash('sha512');
  let size = 0;
  const update = (bytes: Buffer): void => { size += bytes.length; sha256.update(bytes); sha512.update(bytes); };
  return {
    update,
    done: () => ({ size, sha256: sha256.digest('hex'), sha512: sha512.digest('base64') }),
    through: () => new Transform({ transform(chunk: Buffer, _encoding, next) { update(chunk); next(null, chunk); } }),
  };
}

/** Why a file isn't the artifact the manifest describes, or undefined (its hashes taken as it was written, or read now). */
async function fileDamage(file: string, artifact: ReleaseArtifact, written?: Hashed): Promise<string | undefined> {
  if (artifact.sha512 === undefined && artifact.sha256 === undefined) return 'the release gives no hash for it';
  const got = written ?? await fileHashes(file);
  if (artifact.size !== undefined && got.size !== artifact.size) return `its size is ${String(got.size)}, not ${String(artifact.size)}`;
  if (artifact.sha512 !== undefined && got.sha512 !== artifact.sha512) return 'its checksum does not match';
  if (artifact.sha256 !== undefined && got.sha256 !== artifact.sha256) return 'its checksum does not match';
  return undefined;
}

/** The size of a file, 0 when there is none. */
function sizeOf(file: string): number {
  try { return statSync(file).size; } catch { return 0; }
}

/**
 * Fetch one address into `part`, carrying on from what `part` already holds: a range request when it has bytes (a
 * server that answers the whole file instead starts it again; one that says the range is past the end leaves the part
 * as it is, for the hash check to judge). Throws on a network failure, keeping what arrived.
 */
async function fetchInto(url: string, part: string, options: { readonly version: string; readonly fetch?: Fetcher; readonly size?: number }): Promise<Hashed | undefined> {
  const hash = hasher();
  if (url.startsWith('file:')) {
    await pipeline(createReadStream(fileURLToPath(url)), hash.through(), createWriteStream(part));
    return hash.done();
  }
  const have = sizeOf(part);
  if (options.size !== undefined && have >= options.size) return undefined;
  const fetcher: Fetcher = options.fetch ?? ((u, init) => fetch(u, init));
  const headers: Record<string, string> = { 'user-agent': `fnloom-hub/${options.version}`, ...(have > 0 ? { range: `bytes=${String(have)}-` } : {}) };
  const response = await fetcher(url, { headers, signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT) });
  if (response.status === 416) return undefined;
  if (!response.ok) throw new Error(`${url} answered ${String(response.status)}`);
  const resumed = have > 0 && response.status === 206 && (response.headers.get('content-range') ?? '').startsWith(`bytes ${String(have)}-`);
  if (response.body === null) throw new Error(`${url} answered without a body`);
  // carrying on: what is already there counts towards the hashes first (read as a stream)
  if (resumed) for await (const chunk of createReadStream(part)) hash.update(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the web stream fetch returns, as Node's
  await pipeline(Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]), hash.through(), createWriteStream(part, { flags: resumed ? 'a' : 'w' }));
  return hash.done();
}

/**
 * Download an artifact to `dest` and check it, trying its mirrors when an address fails or gives a damaged file. It is
 * written to `<dest>.part` first (kept across failures, so the next try resumes) and renamed to `dest` only once its
 * size and hashes match the signed manifest, checked as it is written (never read back into memory). Returns its size.
 */
export async function downloadVerified(artifact: ReleaseArtifact, dest: string, options: { readonly version: string; readonly fetch?: Fetcher }): Promise<{ readonly size: number }> {
  const urls = [...(artifact.url === undefined ? [] : [artifact.url]), ...artifact.mirrors];
  if (urls.length === 0) throw new Error(`${artifact.name} has no address to download it from`);
  mkdirSync(dirname(dest), { recursive: true });
  const part = `${dest}.part`;
  let last = '';
  for (const url of urls) {
    // two tries an address: the second carries on from where the first stopped
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let written: Hashed | undefined;
      try {
        written = await fetchInto(url, part, { version: options.version, ...(options.fetch === undefined ? {} : { fetch: options.fetch }), ...(artifact.size === undefined ? {} : { size: artifact.size }) });
      } catch (error) {
        last = error instanceof Error ? error.message : String(error);
        continue;
      }
      const problem = existsSync(part) ? await fileDamage(part, artifact, written) : 'nothing was downloaded';
      if (problem === undefined) {
        rmSync(dest, { force: true });
        renameSync(part, dest);
        return { size: sizeOf(dest) };
      }
      // a damaged file is never resumed: the next address starts again
      rmSync(part, { force: true });
      last = problem;
      break;
    }
  }
  throw new Error(`The download was damaged or couldn't be made (${last}). Nothing was changed.`);
}

/** Why some bytes aren't the artifact the manifest describes, or undefined. */
export function damage(bytes: Buffer, artifact: ReleaseArtifact): string | undefined {
  if (artifact.sha512 === undefined && artifact.sha256 === undefined) return 'the release gives no hash for it';
  if (artifact.size !== undefined && bytes.length !== artifact.size) return `its size is ${String(bytes.length)}, not ${String(artifact.size)}`;
  if (artifact.sha512 !== undefined && createHash('sha512').update(bytes).digest('base64') !== artifact.sha512) return 'its checksum does not match';
  if (artifact.sha256 !== undefined && createHash('sha256').update(bytes).digest('hex') !== artifact.sha256) return 'its checksum does not match';
  return undefined;
}

/** A staged runtime's `.verified` note. */
const Verified = z.object({ manifestSha256: z.string() });

/** Whether a runtime folder was staged and verified for this manifest. */
export function isVerified(path: string, manifestSha256: string): boolean {
  try {
    return Verified.parse(JSON.parse(readFileSync(join(path, '.verified'), 'utf8'))).manifestSha256 === manifestSha256;
  } catch {
    return false;
  }
}

/** The link scopes a runtime's package has (`link.cjs` makes both). */
const LINK_SCOPES = ['@fnloom', '@harness']; // rename-scope: keep

/** Remove the package links in a runtime (links only: a junction's target is never touched). */
export function unlinkRuntime(path: string): void {
  for (const scope of LINK_SCOPES) {
    const dir = join(path, 'fnloom', 'node_modules', scope);
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      const link = join(dir, name);
      try {
        if (!lstatSync(link).isSymbolicLink()) continue;
        // rmdir removes a junction (or a directory link) itself; a file link goes with unlink
        try { rmdirSync(link); } catch { unlinkSync(link); }
      } catch {
        // gone already
      }
    }
  }
}

/** Remove a runtime folder, its links first. */
export function removeRuntime(path: string): void {
  if (!existsSync(path)) return;
  unlinkRuntime(path);
  rmSync(path, { recursive: true, force: true, maxRetries: 3 });
}

/** The hub's own link maker (`scripts/release/link.cjs`), found from this file in the repository or the package. */
function linkMaker(): ((root: string) => number) | undefined {
  const file = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'scripts', 'release', 'link.cjs');
  if (!existsSync(file)) return undefined;
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a plain CommonJS module with this export
  return (createRequire(import.meta.url)(file) as { ensureLinks: (root: string) => number }).ensureLinks;
}

/** Link a runtime's packages, when it has the desktop layout's package (`fnloom/package.json`). */
export function linkRuntime(path: string): void {
  const pkg = join(path, 'fnloom');
  if (!existsSync(join(pkg, 'package.json'))) return;
  const ensure = linkMaker();
  if (ensure === undefined) throw new Error('this hub has no link.cjs to link the new version\'s packages with');
  ensure(pkg);
}

/**
 * Try a staged runtime with the desktop layout: its Node.js loads its own packages (the links just made, and the
 * database driver, a native module built for that Node.js) and prints the package's version, within 10 seconds.
 * Returns why it failed, or undefined.
 */
export function smokeTest(path: string, version: string, timeout = 10_000): Promise<string | undefined> {
  const pkg = join(path, 'fnloom');
  if (!existsSync(join(pkg, 'package.json'))) return Promise.resolve(undefined);
  const launch = runtimeLaunch(path);
  const script = [
    'const { createRequire } = require("node:module");',
    `const pkg = ${JSON.stringify(join(pkg, 'package.json'))};`,
    'const r = createRequire(pkg);',
    // the links just made lead to the packages (their exports name no package.json, so the files are looked at)
    'const fs = require("node:fs"); const path = require("node:path");',
    'for (const name of ["core", "hub"]) { const at = path.join(path.dirname(pkg), "node_modules", "@fnloom", name, "package.json"); if (!fs.existsSync(at)) throw new Error("@fnloom/" + name + " is not linked"); }',
    'const deps = Object.keys(require(pkg).dependencies || {});',
    'if (deps.includes("better-sqlite3")) r("better-sqlite3");',
    'process.stdout.write(require(pkg).version);',
  ].join(' ');
  return new Promise((done) => {
    execFile(launch.node, ['-e', script], { timeout, windowsHide: true }, (error, stdout, stderr) => {
      if (error !== null) { done(`it didn't start: ${(stderr.trim() || error.message).slice(0, 300)}`); return; }
      done(stdout.trim() === version ? undefined : `it says it is ${stdout.trim()}, not ${version}`);
    });
  });
}

/**
 * Remove runtimes no longer needed: everything in the runtimes folder but the current one, the one before it, the
 * versions in `keep`, and `current.json`. Returns the versions removed.
 */
export function pruneRuntimes(data: string, keep: readonly string[] = []): string[] {
  const dir = runtimesDir(data);
  if (!existsSync(dir)) return [];
  const current = readCurrent(data);
  const kept = new Set([...keep, ...(current === undefined ? [] : [current.version, ...(current.previous === undefined ? [] : [current.previous.version])])]);
  const removed: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || kept.has(entry.name)) continue;
    try {
      removeRuntime(join(dir, entry.name));
      removed.push(entry.name);
    } catch {
      // one still in use (a file held open on Windows) goes the next time
    }
  }
  return removed;
}

/** Stage a runtime bundle; returns its folder. An already verified one is used as it is. */
export async function stageRuntime(options: {
  readonly data: string; readonly version: string; readonly artifact: ReleaseArtifact; readonly manifestSha256: string; readonly hubVersion: string; readonly fetch?: Fetcher;
  /** How long its smoke test may take (default 10 s). */
  readonly smokeTimeout?: number;
}): Promise<string> {
  const dir = runtimesDir(options.data);
  const final = join(dir, options.version);
  if (existsSync(final) && isVerified(final, options.manifestSha256)) return final;
  const download = join(options.data, 'updates', 'downloads', artifactFileName(options.artifact));
  await downloadVerified(options.artifact, download, { version: options.hubVersion, ...(options.fetch === undefined ? {} : { fetch: options.fetch }) });
  const staging = join(dir, `${options.version}.staging`);
  removeRuntime(staging);
  try {
    // streamed, so the hub keeps answering while a large runtime unpacks
    await unpackTarGzFile(download, staging);
    const descriptor = readDescriptor(staging);
    if (descriptor.version !== options.version) throw new Error(`the bundle is for ${descriptor.version}, not ${options.version}`);
    removeRuntime(final);
    renameSync(staging, final);
    linkRuntime(final);
    const problem = await smokeTest(final, options.version, options.smokeTimeout);
    if (problem !== undefined) throw new Error(`the new version was tried and ${problem}`);
    writeFileSync(join(final, '.verified'), `${JSON.stringify({ manifestSha256: options.manifestSha256, sha512: options.artifact.sha512 ?? null, at: Date.now() })}\n`);
  } catch (error) {
    removeRuntime(staging);
    removeRuntime(final);
    throw new Error(`This update couldn't be prepared on this computer: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  } finally {
    rmSync(download, { force: true });
  }
  pruneRuntimes(options.data, [options.version]);
  return final;
}

/** A runtime folder's `runtime.json`. */
export function readDescriptor(path: string): RuntimeDescriptor {
  const file = join(path, 'runtime.json');
  if (!existsSync(file)) throw new Error('the bundle has no runtime.json');
  return RuntimeDescriptor.parse(JSON.parse(readFileSync(file, 'utf8')));
}
/** How to start a runtime's hub: the Node.js binary, its arguments, extra environment and its web build. */
export interface RuntimeLaunch {
  readonly version: string;
  readonly node: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly web?: string;
}

/** Resolve a runtime's launch from its descriptor (the desktop layout when it names nothing). */
export function runtimeLaunch(path: string, fallbackNode: string = process.execPath, platform: NodeJS.Platform = process.platform): RuntimeLaunch {
  const d = readDescriptor(path);
  const at = (p: string): string => resolve(path, p.replace(/\{root\}/g, path));
  const bundled = platform === 'win32' ? join(path, 'node', 'node.exe') : join(path, 'node', 'bin', 'node');
  const node = d.node !== undefined ? at(d.node) : existsSync(bundled) ? bundled : fallbackNode;
  const pkg = join(path, 'fnloom');
  const args = d.hub !== undefined ? d.hub.map((arg) => arg.replace(/\{root\}/g, path)) : [join(pkg, 'node_modules', 'tsx', 'dist', 'cli.mjs'), join(pkg, 'packages', 'hub', 'src', 'main.ts')];
  const web = d.web !== undefined ? at(d.web) : existsSync(join(pkg, 'packages', 'web', 'dist')) ? join(pkg, 'packages', 'web', 'dist') : undefined;
  return { version: d.version, node, args, env: d.env, ...(web === undefined ? {} : { web }) };
}

/** `runtimes/current.json`, if there is one. */
export function readCurrent(data: string): CurrentRuntime | undefined {
  try {
    return CurrentRuntime.parse(JSON.parse(readFileSync(join(runtimesDir(data), 'current.json'), 'utf8')));
  } catch {
    return undefined;
  }
}

/** Write `runtimes/current.json` (through a temporary file, so a reader never sees half of it). */
export function writeCurrent(data: string, current: CurrentRuntime): void {
  mkdirSync(runtimesDir(data), { recursive: true });
  const file = join(runtimesDir(data), 'current.json');
  writeFileSync(`${file}.tmp`, `${JSON.stringify(current, null, 2)}\n`);
  renameSync(`${file}.tmp`, file);
}
