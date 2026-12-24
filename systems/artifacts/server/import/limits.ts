/**
 * What an import may cost, and how it says no: files come from outside, so their size, what they unpack to, how many
 * parts, elements and pictures they hold, and the time and memory reading them takes are all bounded. A file over a
 * limit is refused with `ImportRefused` (a plain sentence for the person); pictures over theirs are left out and
 * reported.
 */
import type { Document } from 'domhandler';
import { strFromU8, unzipSync, type Unzipped } from 'fflate';
import { parseDocument } from 'htmlparser2';
import type { FrameLimits } from '@fnloom/sdk/server/file-process';

export interface ImportLimits {
  /** The file itself, in bytes. */
  readonly fileBytes: number;
  /** All of a zip's parts unpacked, in bytes. */
  readonly unpackedBytes: number;
  readonly parts: number;
  /** Markup elements over all the parts read. */
  readonly elements: number;
  readonly tableCells: number;
  readonly pictures: number;
  readonly pictureBytes: number;
  readonly allPictureBytes: number;
  /** One picture of a PDF, in pixels. */
  readonly picturePixels: number;
}

const MB = 1024 * 1024;

export const IMPORT_LIMITS: ImportLimits = {
  fileBytes: 100 * MB, unpackedBytes: 300 * MB, parts: 10_000, elements: 1_500_000, tableCells: 200_000,
  pictures: 300, pictureBytes: 20 * MB, allPictureBytes: 100 * MB, picturePixels: 40_000_000,
};

/** What crosses to the process a file is read in, and back: the file, then its tree and pictures. */
export const JOB_LIMITS: FrameLimits = { json: MB, bytes: IMPORT_LIMITS.fileBytes + MB };
export const ANSWER_LIMITS: FrameLimits = { json: 64 * MB, bytes: IMPORT_LIMITS.allPictureBytes + MB };

export const REFUSALS = ['too-big', 'too-slow', 'memory', 'password', 'unreadable', 'unsupported', 'pages', 'no-process'] as const;
export type Refusal = (typeof REFUSALS)[number];

/** A file that can't be imported, and why, in words for the person. */
export class ImportRefused extends Error {
  readonly why: Refusal;

  constructor(why: Refusal, message: string) {
    super(message);
    this.name = 'ImportRefused';
    this.why = why;
  }
}

/** Bytes in words. */
export function megabytes(bytes: number): string {
  return `${Math.max(1, Math.round(bytes / MB))} MB`;
}

/** The markup elements a file may still hold, counted down as its parts are read. */
export interface Budget {
  elements: number;
}

/**
 * The parts of a zip `want` picks, unpacked. Every part counts toward the limits, picked or not, by the size the zip
 * gives for it; a part that lies about its size is unpacked to that size at most.
 */
export function openZip(bytes: Uint8Array, limits: ImportLimits, want: (path: string) => boolean): Unzipped {
  let parts = 0;
  let size = 0;
  try {
    return unzipSync(bytes, { filter: (file) => {
      parts += 1;
      size += file.originalSize;
      if (parts > limits.parts) { throw new ImportRefused('too-big', `This file holds more than ${limits.parts.toLocaleString('en-US')} parts, so it was not read.`); }
      if (size > limits.unpackedBytes) { throw new ImportRefused('too-big', `This file unpacks to more than ${megabytes(limits.unpackedBytes)}, so it was not read.`); }
      return want(file.name);
    } });
  } catch (error) {
    if (error instanceof ImportRefused) { throw error; }
    throw new ImportRefused('unreadable', 'This file is damaged, or is not the kind of file its name says.');
  }
}

/** Take a part's elements off the budget, without parsing it. */
export function countElements(part: Uint8Array, budget: Budget): void {
  for (let at = part.indexOf(0x3c); at >= 0; at = part.indexOf(0x3c, at + 1)) {
    if (part[at + 1] !== 0x2f) { budget.elements -= 1; }
    if (budget.elements < 0) { throw new ImportRefused('too-big', 'This file holds too much markup, so it was not read.'); }
  }
}

/** A part's markup parsed, or undefined when the file has no such part. */
export function readXml(parts: Unzipped, path: string, budget: Budget): Document | undefined {
  const part = parts[path];
  if (part === undefined) { return undefined; }
  // count the elements first: the tree takes many times the memory of its text
  countElements(part, budget);
  return parseDocument(strFromU8(part), { xmlMode: true });
}
