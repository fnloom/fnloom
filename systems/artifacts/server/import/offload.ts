/**
 * Where files from outside are read: in a process of their own (`process.ts`), so one made to hang, to fill the memory
 * or to break its reader ends that process and not the system. Without one (nothing has set it, or the system may not
 * start processes) no file is read: it is never read on the system's own thread instead.
 */
import { z } from 'zod';
import type { FileJobs } from './process.ts';
import { NO_PROCESS } from './process.ts';
import { ImportRefused } from './limits.ts';
import type { ReadOptions } from './read.ts';
import type { ImportTree } from './tree.ts';

let jobs: FileJobs | undefined;

/** Read files with this from now on. */
export function useFileJobs(next: FileJobs | undefined): void {
  jobs = next;
}

function reader(): FileJobs {
  if (jobs === undefined) { throw new ImportRefused('no-process', NO_PROCESS); }
  return jobs;
}

/** The answer: a tree made with this same code, so only its outline is looked at. */
const Tree = z.custom<ImportTree>((value) => typeof value === 'object' && value !== null && 'content' in value && 'pictures' in value && 'report' in value, 'Reading the file gave no tree.');

/** Read a file into an import tree; one that can't be read throws `ImportRefused`. */
export async function readImport(name: string, bytes: Uint8Array, options: ReadOptions = {}): Promise<ImportTree> {
  return Tree.parse(await reader().run({ job: 'read', name, bytes, options }));
}

/** A scanned page's picture small enough to send to a model (see `smallPageHere`); undefined for one that can't be drawn. */
export async function smallPage(bytes: Uint8Array): Promise<Uint8Array | undefined> {
  return z.instanceof(Uint8Array).optional().parse(await reader().run({ job: 'smallPage', bytes }));
}
