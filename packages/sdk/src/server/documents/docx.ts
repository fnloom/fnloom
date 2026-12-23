/**
 * What a Word document may cost before it is read: its parts are unpacked here, counted as they come, and handed on in
 * a zip of the same parts stored plain, so the reader unpacks nothing that wasn't counted.
 */
import { unzipSync, zipSync, type Unzipped } from 'fflate';
import { DocumentError, type DocumentBudget } from './limits.ts';

/** How a zip starts. */
const ZIP = [0x50, 0x4b];
const TAG = 0x3c;

/** A Word document's parts within the budget, as a plain zip; a `DocumentError` when it is over it or isn't one. */
export function checkedDocx(bytes: Uint8Array, budget: DocumentBudget): Uint8Array {
  if (!ZIP.every((byte, i) => bytes[i] === byte)) { throw new DocumentError('It isn\'t a Word document (.docx): open it in Word and save it as .docx.'); }
  let parts: Unzipped;
  try {
    // a part never unpacks past the size it says it has, so counting what they say is enough
    parts = unzipSync(bytes, { filter: (file) => { budget.unpack(file.originalSize); return true; } });
  } catch (error) {
    if (error instanceof DocumentError) { throw error; }
    throw new DocumentError('It is damaged: its parts can\'t be unpacked.', { cause: error });
  }
  for (const [name, part] of Object.entries(parts)) {
    if (!/\.(xml|rels)$/i.test(name)) { continue; }
    let tags = 0;
    for (let at = part.indexOf(TAG); at >= 0; at = part.indexOf(TAG, at + 1)) { tags += 1; }
    budget.tags(tags);
  }
  budget.tick();
  return zipSync(parts, { level: 0 });
}
