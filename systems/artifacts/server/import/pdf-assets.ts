/**
 * The files pdf.js loads beside itself, which the system's bundle carries (`pdf-files.gen.ts`): written once to a
 * folder of the system's cache, since pdf.js reads them by name. Nothing is ever loaded from the web.
 */
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { brotliDecompressSync } from 'node:zlib';
import { PDF_FILES, PDF_FILES_ID, PDF_FILES_PACKED } from './pdf-files.gen.ts';

/** The folder in `cache` with the files, written when it isn't there yet. */
export function pdfFilesIn(cache: string): { readonly maps: string; readonly decoders: string } {
  const folder = join(cache, `pdf-files-${PDF_FILES_ID}`);
  if (!existsSync(folder)) {
    // written beside it and named when whole, so a stopped worker leaves no half of it, and two at once are no trouble
    const draft = `${folder}-${String(process.pid)}-${String(Date.now())}`;
    const bytes = brotliDecompressSync(Buffer.from(PDF_FILES_PACKED, 'base64'));
    let from = 0;
    for (const [name, size] of PDF_FILES) {
      mkdirSync(dirname(join(draft, name)), { recursive: true });
      writeFileSync(join(draft, name), bytes.subarray(from, from + size));
      from += size;
    }
    try { renameSync(draft, folder); } catch (error) {
      rmSync(draft, { recursive: true, force: true });
      if (!existsSync(folder)) { throw error; }
    }
  }
  return { maps: `${pathToFileURL(join(folder, 'cmaps')).href}/`, decoders: `${pathToFileURL(join(folder, 'wasm')).href}/` };
}
