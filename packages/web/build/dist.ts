/**
 * What the web app's build does to its output after Vite writes it (`vite.config.ts` runs both on every build):
 *
 * - **Compressed copies.** Each text file (scripts, styles, SVG, JSON) of at least `MIN_PACK` bytes gets a brotli
 *   (`.br`) and a gzip (`.gz`) copy beside it, made once at the hardest setting, which the hub serves to a browser that
 *   takes them (`hub/src/api/serve.ts`). Source maps and the app page are left alone: maps are read only by developer
 *   tools, and the hub rewrites the page on every request (and compresses it then).
 * - **Size budget.** The first page (the scripts `index.html` loads and preloads) and the service worker with what it
 *   imports must stay under `WEB_BUDGET`, so neither grows back by accident: a build over it fails and says by how
 *   much and which files are largest. Raise a budget only on purpose, with the reason in the commit.
 *
 * `npm run web:budget` checks an existing build (`build/check.ts`).
 */
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { brotliCompress, constants, gzip } from 'node:zlib';

const brotli = promisify(brotliCompress);
const gzipped = promisify(gzip);

/** The fewest bytes a file must have to get compressed copies. */
export const MIN_PACK = 1024;

/** The files that get compressed copies. */
const PACKED = /\.(?:m?js|css|svg|json|webmanifest|txt|wasm)$/i;

/** The most bytes each part of the app may be, before compression. */
export const WEB_BUDGET = {
  /**
   * Every script the app page loads or preloads before its first page draws. It includes the whole of zod, gin and
   * `@fnloom/core`, which the chat hands to systems' client builds (`chat/shared.ts`), so no build carries its own.
   */
  firstPage: 2_000_000,
  /** The service worker (`sw.js`) and every chunk it imports: it runs on install and on each push. */
  worker: 16_384,
} as const;

/** A file of the build and its size. */
export interface DistFile {
  /** Its path under the build folder, with `/`. */
  readonly path: string;
  readonly bytes: number;
}

/** Every file under a folder, as paths with `/` under it. */
async function filesUnder(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries.filter((e) => e.isFile()).map((e) => relative(root, join(e.parentPath, e.name)).split(sep).join('/'));
}

/** What compressing a build did: how many files got copies, and their bytes before and after. */
export interface PackResult {
  readonly files: number;
  readonly bytes: number;
  readonly br: number;
  readonly gzip: number;
}

/** Write `.br` and `.gz` copies of each text file of at least `MIN_PACK` bytes under the build folder. */
export async function packDist(root: string): Promise<PackResult> {
  const paths = (await filesUnder(root)).filter((path) => PACKED.test(path));
  const result = { files: 0, bytes: 0, br: 0, gzip: 0 };
  // a few at a time: brotli at its hardest is slow, and zlib's work runs on the thread pool
  const queue = [...paths];
  const worker = async (): Promise<void> => {
    for (let path = queue.shift(); path !== undefined; path = queue.shift()) {
      const file = join(root, path);
      const bytes = await readFile(file);
      if (bytes.length < MIN_PACK) continue;
      const [br, gz] = await Promise.all([
        brotli(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY, [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT, [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length } }),
        gzipped(bytes, { level: constants.Z_BEST_COMPRESSION }),
      ]);
      await Promise.all([writeFile(`${file}.br`, br), writeFile(`${file}.gz`, gz)]);
      result.files += 1;
      result.bytes += bytes.length;
      result.br += br.length;
      result.gzip += gz.length;
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  return result;
}

/** The size of a file under the build folder. */
async function sized(root: string, path: string): Promise<DistFile> {
  return { path, bytes: (await stat(join(root, path))).size };
}

/** The scripts the app page loads or preloads (`<script src>`, `<link rel="modulepreload">`), largest first. */
export async function firstPageScripts(root: string): Promise<DistFile[]> {
  const html = await readFile(join(root, 'index.html'), 'utf8');
  const paths = new Set<string>();
  for (const tag of html.matchAll(/<(?:script|link)\b[^>]*>/g)) {
    const src = /\b(?:src|href)="\/?([^"]+\.m?js)"/.exec(tag[0])?.[1];
    if (src !== undefined && !/^[a-z]+:/i.test(src)) paths.add(src);
  }
  return (await Promise.all([...paths].map((path) => sized(root, path)))).sort((a, b) => b.bytes - a.bytes);
}

/** The service worker and every chunk it imports, however deep (a static `import … from "./…"`). */
export async function workerScripts(root: string, entry = 'sw.js'): Promise<DistFile[]> {
  const seen = new Set<string>();
  const visit = async (path: string): Promise<void> => {
    if (seen.has(path)) return;
    seen.add(path);
    const code = await readFile(join(root, path), 'utf8');
    const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/') + 1) : '';
    for (const found of code.matchAll(/\b(?:import|export)\s*(?:[\w${},*\s]+from\s*)?["'](\.{1,2}\/[^"']+)["']/g)) {
      const spec = found[1] ?? '';
      const parts = `${dir}${spec}`.split('/');
      const resolved: string[] = [];
      for (const part of parts) { if (part === '..') resolved.pop(); else if (part !== '.') resolved.push(part); }
      await visit(resolved.join('/'));
    }
  };
  await visit(entry);
  return (await Promise.all([...seen].map((path) => sized(root, path)))).sort((a, b) => b.bytes - a.bytes);
}

/** One part's size against its budget. */
export interface BudgetLine {
  readonly part: keyof typeof WEB_BUDGET;
  readonly bytes: number;
  readonly budget: number;
  readonly files: readonly DistFile[];
}

/** The build's parts against their budgets. */
export async function measureDist(root: string, budget: Readonly<Record<keyof typeof WEB_BUDGET, number>> = WEB_BUDGET): Promise<BudgetLine[]> {
  const total = (files: readonly DistFile[]): number => files.reduce((sum, f) => sum + f.bytes, 0);
  const first = await firstPageScripts(root);
  const worker = await workerScripts(root);
  return [
    { part: 'firstPage', bytes: total(first), budget: budget.firstPage, files: first },
    { part: 'worker', bytes: total(worker), budget: budget.worker, files: worker },
  ];
}

/** The parts over budget, each as a sentence with its largest files; empty when all fit. */
export function overBudget(lines: readonly BudgetLine[]): string[] {
  return lines.filter((line) => line.bytes > line.budget).map((line) => {
    const largest = line.files.slice(0, 5).map((f) => `${f.path} ${String(f.bytes)}`).join(', ');
    return `${line.part} is ${String(line.bytes)} bytes, ${String(line.bytes - line.budget)} over its budget of ${String(line.budget)} (largest: ${largest})`;
  });
}
