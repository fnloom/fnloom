/**
 * The hub's worker tasks: pure functions from a little JSON and some bytes to a little JSON and some bytes, registered
 * by name. The same function runs on a worker process (`worker-main.ts`) and, when no worker answers, in the hub, or for
 * a packed file (`tasksApart`) in a process of its own (`apart.ts`), so a task never behaves differently for where it ran.
 *
 * - `hub/convert`: a resource's raw bytes to its converted version (`@aeye/resources`: PDF, Word, spreadsheets, HTML),
 *   as the JSON the forms store keeps, with its kind, converter, length and tokens. `declined` when no converter takes it.
 * - `hub/pdf-pictures`: the picture of each page of a scanned PDF (`pdf-pages.ts`), one blob per page that has one.
 * - `hub/zip` and `hub/unzip`: system packages and data exports (`link/package/zip.ts`).
 * - `hub/hash`: the content hash (sha-256) of large bytes the hub stores (`FNLOOM_WORKER_HASH_MIN` and up).
 * - `hub/section`: a resource's converted text cut into sections by one of the hub's sectioners (`index/sectioners.ts`).
 *
 * A task may say how far it has got (`progress`): the hub passes it on to whoever waits (a run shows it).
 *
 * A task that can't be done with its input (a damaged zip) throws `TaskRefused`: it is not tried again, and the caller
 * gets the message, with the error's name (`ZipError`) so it can say what it always said.
 */
import { createHash } from 'node:crypto';
import { CONVERTED_VERSION_MIME, ConvertedVersion, FormKind, ResourceStat, type Json } from '@fnloom/core';
import { versionText } from '@aeye/resources/versions';
import { DocumentError, readsApart } from '@fnloom/sdk/server/documents';
import { z } from 'zod';

/** A value checked as JSON (what a task's output is). */
const JsonValue = z.json();
import { HUB_INFO } from '../boot/info.ts';
import { unzip, zip, ZipError } from '../link/package/zip.ts';
import { RegistryConverters } from '../resources/converters.ts';
import { hubSectioners } from '../index/sectioners.ts';
import { pdfPictures } from '../resources/pdf-pages.ts';
import { estimateTokens } from '../resources/rules.ts';
import type { Blob } from './protocol.ts';

/** The version every hub task has: the runtime's, so a worker runs a task only with the hub's own code. */
export const TASK_VERSION = HUB_INFO.version;

/** A task's output: a little JSON and its blobs. */
export interface TaskOutput {
  readonly output: Json;
  readonly blobs: readonly Blob[];
}

/** How a task says how far it has got: `done` of `total`, and what it is doing now. */
export type TaskProgressFn = (done: number, total?: number, note?: string) => void;

/** One worker task. */
export interface WorkerTaskDef {
  readonly name: string;
  run(input: unknown, blobs: readonly Uint8Array[], signal: AbortSignal, progress: TaskProgressFn): Promise<TaskOutput>;
}

/** The input can't be done (a damaged file): not tried again; `kind` is the error's name the caller can tell apart. */
export class TaskRefused extends Error {
  override readonly name = 'TaskRefused';
  readonly kind: string;

  constructor(message: string, kind: string) {
    super(message);
    this.kind = kind;
  }
}

/** The single input blob a task takes, or a refusal. */
function one(blobs: readonly Uint8Array[], task: string): Uint8Array {
  const [blob] = blobs;
  if (blob === undefined || blobs.length !== 1) throw new TaskRefused(`${task} takes one input, not ${blobs.length}`, 'BadInput');
  return blob;
}

/** UTF-8 bytes of a text. */
function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/** Converters by rows kept per table, made once per process. */
const converters = new Map<number, RegistryConverters>();
function convertersFor(maxRows: number): RegistryConverters {
  let made = converters.get(maxRows);
  if (made === undefined) {
    made = new RegistryConverters({ maxRows });
    converters.set(maxRows, made);
  }
  return made;
}

/** `hub/convert`'s input (the raw bytes are its one blob). */
export const ConvertInput = z.object({ type: z.string(), location: z.string(), name: z.string(), mime: z.string().optional(), maxRows: z.number().int().min(1) });
export type ConvertInput = z.infer<typeof ConvertInput>;

/** `hub/convert`'s output: what made it and how long it is (the version is the one blob), or that no converter took it. */
export const ConvertOutput = z.union([
  z.object({ declined: z.literal(true) }),
  z.object({ kind: z.string(), converter: z.string(), chars: z.number().int().min(0), tokens: z.number().int().min(0) }),
]);
export type ConvertOutput = z.infer<typeof ConvertOutput>;

/** The kind of the refusal of a document that can't be read; its message says why, for the person who added it. */
export const DOCUMENT_ERROR = 'DocumentError';

/** The most a converted version may be, in bytes of its JSON: the hub reads it whole whenever it is shown or cut. */
export const MAX_VERSION_BYTES = 64 * 1024 * 1024;

/** The converted version as stored: its JSON, its text's length and its tokens. */
export function convertedForm(version: ConvertedVersion, converter: string): { readonly output: ConvertOutput; readonly blob: Blob } {
  const text = versionText(version);
  const bytes = utf8(JSON.stringify(version));
  if (bytes.length > MAX_VERSION_BYTES) throw new TaskRefused('It holds more text than can be kept of one file: split it into smaller files.', DOCUMENT_ERROR);
  return {
    output: { kind: version.kind, converter, chars: text.length, tokens: estimateTokens(text) },
    blob: { bytes, mime: CONVERTED_VERSION_MIME },
  };
}

/**
 * Whether a task reads a packed file from outside (Word, Excel, PDF): it runs on a worker or in a process of its own,
 * never in the hub, whatever its size. By what the file is said to be and, given its bytes, by what they are.
 */
export function tasksApart(task: string, input: unknown, blobs: readonly Uint8Array[] = []): boolean {
  if (task === 'hub/pdf-pictures') return true;
  if (task !== 'hub/convert') return false;
  const parsed = ConvertInput.safeParse(input);
  return !parsed.success || readsApart(parsed.data.type, blobs[0]);
}

const convertTask: WorkerTaskDef = {
  name: 'hub/convert',
  run: async (input, blobs, _signal, progress) => {
    const parsed = ConvertInput.parse(input);
    progress(0, 1, `reading ${parsed.name}`);
    const made = await convertersFor(parsed.maxRows).convert({
      bytes: one(blobs, 'hub/convert'), type: parsed.type, location: parsed.location, name: parsed.name, ...(parsed.mime === undefined ? {} : { mime: parsed.mime }),
    }).catch((error: unknown) => {
      if (error instanceof DocumentError) throw new TaskRefused(error.message, DOCUMENT_ERROR);
      throw error;
    });
    if (made === undefined) return { output: { declined: true }, blobs: [] };
    progress(1, 1, `read ${parsed.name}`);
    const form = convertedForm(made.version, made.converter);
    return { output: form.output, blobs: [form.blob] };
  },
};

/** `hub/pdf-pictures`' output: the page count, and for each page its picture's blob and size, or null. */
export const PicturesOutput = z.object({
  pages: z.number().int().min(0),
  images: z.array(z.object({ page: z.number().int().min(1), mime: z.enum(['image/jpeg', 'image/png']), width: z.number(), height: z.number(), blob: z.number().int().min(0) }).nullable()),
});
export type PicturesOutput = z.infer<typeof PicturesOutput>;

const picturesTask: WorkerTaskDef = {
  name: 'hub/pdf-pictures',
  run: (_input, blobs, _signal, progress) => {
    const found = pdfPictures(one(blobs, 'hub/pdf-pictures'), (page, pages) => { progress(page, pages, `page ${page} of ${pages}`); });
    const out: Blob[] = [];
    const images = found.images.map((image) => {
      if (image === undefined) return null;
      out.push({ bytes: image.bytes, mime: image.mime });
      return { page: image.page, mime: image.mime, width: image.width, height: image.height, blob: out.length - 1 };
    });
    return Promise.resolve({ output: { pages: found.pages, images } satisfies PicturesOutput, blobs: out });
  },
};

/** `hub/zip`'s input: each entry's path (its bytes are the blob at the same place). */
export const ZipInput = z.object({ paths: z.array(z.string()) });

const zipTask: WorkerTaskDef = {
  name: 'hub/zip',
  run: (input, blobs) => {
    const { paths } = ZipInput.parse(input);
    if (paths.length !== blobs.length) throw new TaskRefused(`hub/zip has ${paths.length} paths and ${blobs.length} files`, 'BadInput');
    const bytes = zip(paths.map((path, i) => ({ path, bytes: blobs[i] ?? new Uint8Array() })));
    return Promise.resolve({ output: {}, blobs: [{ bytes, mime: 'application/zip' }] });
  },
};

/** `hub/unzip`'s input and output: the most it may unpack to; each entry's path (its bytes are the blob at the same place). */
export const UnzipInput = z.object({ maxBytes: z.number().int().min(1) });
export const UnzipOutput = z.object({ paths: z.array(z.string()) });

const unzipTask: WorkerTaskDef = {
  name: 'hub/unzip',
  run: (input, blobs) => {
    const { maxBytes } = UnzipInput.parse(input);
    try {
      const entries = unzip(one(blobs, 'hub/unzip'), maxBytes);
      return Promise.resolve({ output: { paths: entries.map((entry) => entry.path) }, blobs: entries.map((entry) => ({ bytes: entry.bytes, mime: 'application/octet-stream' })) });
    } catch (error) {
      if (error instanceof ZipError) throw new TaskRefused(error.message, 'ZipError');
      throw error;
    }
  },
};

/** `hub/hash`'s output: the content hash of its one input (sha-256, hex), as the content store names bytes. */
export const HashOutput = z.object({ hash: z.string().regex(/^[0-9a-f]{64}$/), size: z.number().int().min(0) });

const hashTask: WorkerTaskDef = {
  name: 'hub/hash',
  run: (_input, blobs) => {
    const bytes = one(blobs, 'hub/hash');
    return Promise.resolve({ output: { hash: createHash('sha256').update(bytes).digest('hex'), size: bytes.length }, blobs: [] });
  },
};

/**
 * `hub/section`'s input: which of the hub's sectioners, the section shape, and the resource it cuts. Its blobs are the
 * text (UTF-8) and, when the form has one, its converted version (JSON).
 */
export const SectionTaskInput = z.object({
  sectioner: z.string(),
  minChars: z.number().int().min(0),
  maxChars: z.number().int().min(1),
  stat: ResourceStat,
  form: FormKind.optional(),
});
export type SectionTaskInput = z.infer<typeof SectionTaskInput>;

const sectionTask: WorkerTaskDef = {
  name: 'hub/section',
  run: (input, blobs, _signal, progress) => {
    const parsed = SectionTaskInput.parse(input);
    const [text, version] = blobs;
    if (text === undefined || blobs.length > 2) throw new TaskRefused(`hub/section takes the text and its version, not ${blobs.length} inputs`, 'BadInput');
    const sectioner = hubSectioners({ minChars: parsed.minChars, maxChars: parsed.maxChars }).find((one) => one.name === parsed.sectioner);
    if (sectioner === undefined) throw new TaskRefused(`the hub has no sectioner ${parsed.sectioner}`, 'BadInput');
    progress(0, 1, `cutting ${parsed.stat.name}`);
    const sections = sectioner.sections({
      text: new TextDecoder().decode(text), stat: parsed.stat, ...(parsed.form === undefined ? {} : { form: parsed.form }),
      ...(version === undefined ? {} : { version: ConvertedVersion.parse(JSON.parse(new TextDecoder().decode(version))) }),
    });
    return Promise.resolve({ output: JsonValue.parse({ sections }), blobs: [] });
  },
};

/** Every hub task, by name (and those a test registers). */
const TASKS = new Map([convertTask, picturesTask, zipTask, unzipTask, hashTask, sectionTask].map((task) => [task.name, task]));
export const HUB_TASKS: ReadonlyMap<string, WorkerTaskDef> = TASKS;

/** Register a task under `test/<name>` (tests: a slow task, one that fails), in the table workers read too. */
export function registerTask(def: WorkerTaskDef & { readonly name: `test/${string}` }): void {
  TASKS.set(def.name, def);
}

/** A hub task's name. */
export type HubTaskName = 'hub/convert' | 'hub/pdf-pictures' | 'hub/zip' | 'hub/unzip' | 'hub/hash' | 'hub/section';
