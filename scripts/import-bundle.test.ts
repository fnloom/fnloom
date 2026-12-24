/**
 * The artifacts system reads files for import with officeparser and pdf.js, which its bundle carries (installed, they
 * are about 85 MB, most of it an OCR engine we never run: the bundle has none of it but the small wrapper officeparser
 * would start it with, and here that wrapper ends the process if anything loads it). Both look for files of their own
 * packages when they are there, so this reads real files the way a built system does: the import process's side bundled
 * into one file, run from a folder with nothing installed but the formula engine, which `system.json` lists as external
 * (it is a native module).
 */
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ViteBuilder } from '@fnloom/build';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readImport, useFileJobs } from '../systems/artifacts/server/import/offload.ts';
import { ImportProcess } from '../systems/artifacts/server/import/process.ts';
import { pdfWithNamedFont, scannedPdf } from '../systems/artifacts/server/import/test-fixtures/pdfs.ts';
import { blockText, type ImportTree } from '../systems/artifacts/server/import/tree.ts';

const server = join(import.meta.dirname, '..', 'systems', 'artifacts', 'server');
const fixtures = join(server, 'import', 'test-fixtures');
/** The most all of the import's code may weigh in the bundle, in bytes: what it is now with a little room. */
const MOST = 14_000_000;
/** The formula engine, installed beside a built system. */
const ENGINE = '@ironcalc/nodejs';
const ENGINE_FILE = createRequire(join(server, 'index.ts')).resolve(ENGINE);
/** Where the OCR wrapper's own code starts in the bundle: it runs when something loads it. */
const OCR = /(\/\/ [^\n]*tesseract\.js\/src\/index\.js\n[^\n]*=> \{)/;

/** The bundle as it was built. */
let bundle: string;

let dir: string;
beforeAll(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'fnloom-import-')));
  const entry = join(dir, 'entry.js');
  // The entry lies outside the repo, so it names both modules by their full path.
  const from = (...path: string[]): string => JSON.stringify(join(import.meta.dirname, '..', ...path).replaceAll('\\', '/'));
  await writeFile(entry, `import { fileRole } from ${from('packages', 'sdk', 'src', 'server', 'file-process', 'index.ts')};\nimport { serveImportJob } from ${from('systems', 'artifacts', 'server', 'import', 'child.ts')};\nconst settings = fileRole();\nif (settings !== undefined) { serveImportJob(settings); }\n`);
  await new ViteBuilder({ probeTimeout: 10_000, probeEnv: {} }).bundleServer({ entry, outDir: join(dir, 'out'), fileName: 'import.mjs', external: ['@resvg/resvg-js', ENGINE] });
  bundle = await readFile(join(dir, 'out', 'import.mjs'), 'utf8');
  await writeFile(join(dir, 'out', 'import.mjs'), bundle.replace(OCR, '$1 process.exit(86);'));
  const engine = join(dir, 'node_modules', ENGINE);
  await mkdir(engine, { recursive: true });
  await writeFile(join(engine, 'package.json'), JSON.stringify({ name: ENGINE, main: 'index.js' }));
  await writeFile(join(engine, 'index.js'), `module.exports.Model = require(${JSON.stringify(ENGINE_FILE)}).Model;\nmodule.exports.UserModel = require(${JSON.stringify(ENGINE_FILE)}).UserModel;\n`);
}, 180_000);
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

/** What the bundled process reads of a file. */
async function read(name: string, bytes?: Uint8Array): Promise<ImportTree> {
  useFileJobs(new ImportProcess({ entry: pathToFileURL(join(dir, 'out', 'import.mjs')) }));
  return readImport(name, bytes ?? new Uint8Array(await readFile(join(fixtures, name))), { cache: join(dir, 'cache') });
}
const wordsOf = ({ content }: ImportTree): string => (content.kind === 'document' ? blockText(content.blocks) : '');

describe('the import process, bundled', () => {
  it('reads files Word saved, with nothing installed beside it', async () => {
    const report = await read('word-report.docx');
    expect(report.content.kind === 'document' ? report.content.blocks.length : 0).toBeGreaterThan(20);
    expect(report).toMatchObject({ format: 'docx' });
    expect(report.pictures).toHaveLength(2);
    expect(await read('word-report.rtf')).toMatchObject({ format: 'rtf' });
    await expect(read('word-locked.docx')).rejects.toMatchObject({ why: 'password' });
  }, 120_000);

  it('reads a PDF whose font or scan needs what pdf.js loads beside itself', async () => {
    expect(await read('word-report-untagged.pdf')).toMatchObject({ format: 'pdf', guessed: true });
    expect(wordsOf(await read('named.pdf', pdfWithNamedFont('港の記録')))).toBe('港の記録');
    expect((await read('scan.pdf', scannedPdf('jpx'))).pictures).toHaveLength(1);
  }, 120_000);

  it('reads a presentation and a spreadsheet', async () => {
    const { content } = await read('powerpoint-review.pptx');
    expect(content.kind === 'deck' ? content.slides.length : 0).toBeGreaterThan(5);
    for (const name of ['excel-budget.xlsx', 'excel-budget.ods']) { const { content: held } = await read(name); expect(held.kind === 'sheet' ? held.book.sheets : []).toHaveLength(3); }
  }, 120_000);

  it('stays small, and has no OCR engine', () => {
    expect(Buffer.byteLength(bundle)).toBeLessThan(MOST);
    // the tests above read their files with this wrapper ending the process, so none of them loads it
    expect(bundle).toMatch(OCR);
    expect(bundle).not.toMatch(/tesseract-core|traineddata/i);
  });
});
