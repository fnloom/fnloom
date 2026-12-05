/**
 * `node scripts/runtime-bundle.mjs [--platform win32|darwin|linux] [--arch x64|arm64] [--out <folder>] [--version <v>] [--from <folder>]`:
 * packs the hub runtime `prepare-runtime.mjs` staged in `build/runtime/<platform>-<arch>/` (or `--from`; `node/` + `fnloom/`) into
 * `fnloom-runtime-<version>-<platform>-<arch>.tar.gz` (default into `release/`), the runtime bundle installed hubs
 * download to update themselves without npm. A `runtime.json` (format 1, the version, the desktop layout) is put at the
 * archive's root.
 *
 * The archive is the plain ustar subset the hub unpacks (`packages/hub/src/updates/tar.ts`): files and folders, long
 * names through pax headers, executable bits kept. Links are left out (the `node_modules/@fnloom/*` links are made
 * again when a hub stages the runtime; `node/bin/npm` and friends aren't needed to run a hub). It streams, so a
 * 300 MB runtime never sits in memory.
 *
 * Plain Node, no dependencies: it also runs inside the Linux build container.
 */
import { createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createGzip } from 'node:zlib';

const BLOCK = 512;

/** A tar header block. */
function header(name, size, type, mode) {
  const block = Buffer.alloc(BLOCK);
  block.write(name.slice(0, 100), 0, 'utf8');
  block.write(`${mode.toString(8).padStart(7, '0')}\0`, 100);
  block.write('0000000\0', 108);
  block.write('0000000\0', 116);
  block.write(`${size.toString(8).padStart(11, '0')}\0`, 124);
  block.write('00000000000\0', 136);
  block.write('        ', 148);
  block.write(type, 156);
  block.write('ustar\0', 257);
  block.write('00', 263);
  let sum = 0;
  for (const byte of block) { sum += byte; }
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return block;
}

/** A pax record that carries a long path. */
function paxPath(path) {
  const record = `path=${path}\n`;
  let length = Buffer.byteLength(record) + 3;
  while (Buffer.byteLength(`${length} ${record}`) !== length) { length = Buffer.byteLength(`${length} ${record}`); }
  return Buffer.from(`${length} ${record}`);
}

/** Zero padding up to the next block. */
function padding(size) {
  const rest = size % BLOCK;
  return rest === 0 ? Buffer.alloc(0) : Buffer.alloc(BLOCK - rest);
}

/** Every entry of a folder, depth first, sorted, links left out. */
function* entries(root, dir = root) {
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    const stat = lstatSync(full);
    // symbolic links and Windows junctions (both report as links to lstat) are made again where the runtime is staged
    if (stat.isSymbolicLink()) { continue; }
    const rel = relative(root, full).split(sep).join('/');
    if (stat.isDirectory()) {
      yield { rel: `${rel}/`, full, dir: true, size: 0, mode: 0o755 };
      yield* entries(root, full);
    } else if (stat.isFile()) {
      yield { rel, full, dir: false, size: stat.size, mode: (stat.mode & 0o111) !== 0 ? 0o755 : 0o644 };
    }
  }
}

/**
 * Pack a runtime folder into a `.tar.gz`, with a `runtime.json` at the root (the folder's own when it has one).
 * Returns the number of files written.
 */
export async function packRuntime(folder, file, { version }) {
  const root = resolve(folder);
  if (!existsSync(root)) { throw new Error(`${root} is missing: run prepare-runtime.mjs first`); }
  mkdirSync(dirname(resolve(file)), { recursive: true });
  let files = 0;
  async function* chunks() {
    const entry = function* (name, size, type, mode) {
      if (Buffer.byteLength(name) > 100) {
        const pax = paxPath(name);
        yield header('PaxHeader', pax.length, 'x', 0o644);
        yield pax;
        yield padding(pax.length);
      }
      yield header(name, size, type, mode);
    };
    if (!existsSync(join(root, 'runtime.json'))) {
      const descriptor = Buffer.from(`${JSON.stringify({ format: 1, version }, null, 2)}\n`);
      yield* entry('runtime.json', descriptor.length, '0', 0o644);
      yield descriptor;
      yield padding(descriptor.length);
      files += 1;
    }
    for (const item of entries(root)) {
      if (item.dir) { yield* entry(item.rel, 0, '5', item.mode); continue; }
      yield* entry(item.rel, item.size, '0', item.mode);
      let read = 0;
      for await (const chunk of createReadStream(item.full)) { read += chunk.length; yield chunk; }
      if (read !== item.size) { throw new Error(`${item.full} changed while it was packed`); }
      yield padding(item.size);
      files += 1;
    }
    yield Buffer.alloc(BLOCK * 2);
  }
  await pipeline(chunks, createGzip({ level: 9 }), createWriteStream(file));
  return files;
}

/** The bundle's file name. */
export function bundleName(version, platform, arch) {
  return `fnloom-runtime-${version}-${platform}-${arch}.tar.gz`;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const here = join(dirname(fileURLToPath(import.meta.url)), '..');
  const repo = join(here, '..', '..');
  const { values } = parseArgs({ options: { platform: { type: 'string' }, arch: { type: 'string' }, out: { type: 'string' }, version: { type: 'string' }, from: { type: 'string' } } });
  const platform = values.platform ?? process.platform;
  const arch = values.arch ?? process.arch;
  const version = values.version ?? JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')).version;
  const out = resolve(values.out ?? join(here, 'release'));
  const file = join(out, bundleName(version, platform, arch));
  const files = await packRuntime(values.from === undefined ? join(here, 'build', 'runtime', `${platform}-${arch}`) : resolve(values.from), file, { version });
  console.info('desktop.runtime.bundled', { file, files, size: `${(lstatSync(file).size / 1024 / 1024).toFixed(0)} MB` });
}
