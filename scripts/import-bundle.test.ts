/**
 * The artifacts system reads files for import with officeparser and pdf.js, which its bundle carries (installed, they
 * are about 85 MB, most of it an OCR engine we never run). Both look for files of their own packages when they are
 * there, so this reads real files the way a built system does: the import worker bundled into one file, run from a
 * folder with nothing installed but the formula engine, which `system.json` lists as external (it is a native module).
 */
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { ViteBuilder } from '@fnloom/build';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

const server = join(import.meta.dirname, '..', 'systems', 'artifacts', 'server');
const fixtures = join(server, 'import', 'test-fixtures');
/** The most the whole import worker may weigh in the bundle, in bytes: what it is now with a little room. */
const MOST = 14_000_000;
/** The formula engine, installed beside a built system. */
const ENGINE = '@ironcalc/nodejs';
const ENGINE_FILE = createRequire(join(server, 'index.ts')).resolve(ENGINE);

const Answer = z.object({ ok: z.boolean(), value: z.object({ format: z.string(), content: z.object({ blocks: z.array(z.unknown()).optional(), slides: z.array(z.unknown()).optional(), book: z.object({ sheets: z.array(z.unknown()) }).optional() }), pictures: z.array(z.unknown()) }).optional(), error: z.object({ message: z.string(), problems: z.unknown() }).optional() });

let dir: string;
beforeAll(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'fnloom-import-')));
  const entry = join(dir, 'entry.js');
  await writeFile(entry, `import { serveImportJobs } from ${JSON.stringify(join(server, 'import', 'worker.ts').replaceAll('\\', '/'))};\nserveImportJobs();\n`);
  await new ViteBuilder({ probeTimeout: 10_000, probeEnv: {} }).bundleServer({ entry, outDir: join(dir, 'out'), fileName: 'worker.mjs', external: [ENGINE] });
  const engine = join(dir, 'node_modules', ENGINE);
  await mkdir(engine, { recursive: true });
  await writeFile(join(engine, 'package.json'), JSON.stringify({ name: ENGINE, main: 'index.js' }));
  await writeFile(join(engine, 'index.js'), `module.exports.Model = require(${JSON.stringify(ENGINE_FILE)}).Model;\nmodule.exports.UserModel = require(${JSON.stringify(ENGINE_FILE)}).UserModel;\n`);
}, 180_000);
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

/** What the bundled worker answers for a file. */
async function read(name: string): Promise<z.infer<typeof Answer>> {
  const bytes = new Uint8Array(await readFile(join(fixtures, name)));
  const worker = new Worker(pathToFileURL(join(dir, 'out', 'worker.mjs')));
  try {
    return Answer.parse(await new Promise((resolve, reject) => { worker.once('message', resolve); worker.once('error', reject); worker.postMessage({ id: 1, job: 'read', args: [name, bytes, {}] }); }));
  } finally {
    await worker.terminate();
  }
}

describe('the import worker, bundled', () => {
  it('reads files Word saved, with nothing installed beside it', async () => {
    const report = await read('word-report.docx');
    expect(report).toMatchObject({ ok: true, value: { format: 'docx' } });
    expect(report.value?.content.blocks?.length).toBeGreaterThan(20);
    expect(report.value?.pictures).toHaveLength(2);
    expect(await read('word-report.rtf')).toMatchObject({ ok: true, value: { format: 'rtf' } });
    expect(await read('word-locked.docx')).toMatchObject({ ok: false, error: { problems: 'password' } });
  }, 120_000);

  it('reads a presentation and a spreadsheet', async () => {
    expect((await read('powerpoint-review.pptx')).value?.content.slides?.length).toBeGreaterThan(5);
    expect((await read('excel-budget.xlsx')).value?.content.book?.sheets).toHaveLength(3);
    expect((await read('excel-budget.ods')).value?.content.book?.sheets).toHaveLength(3);
  }, 120_000);

  it('stays small', async () => {
    expect((await readFile(join(dir, 'out', 'worker.mjs'))).length).toBeLessThan(MOST);
  });
});
