/**
 * Files dropped or picked on the Artifacts page, on their way to being artifacts: each is uploaded (the hub presigns a
 * place, the bytes go there with progress), kept as a hub resource, and imported by `artifacts/import` as the person's
 * own run. One file at a time, so a folder of them doesn't fill the hub with work; each keeps its card, with what the
 * import kept, changed and left out, or why it was refused.
 */
import { ContentRef, formatCost, QualifiedName, ResourceUri, RunId } from '@fnloom/core';
import type { PageHost, RunOutcome } from '@fnloom/sdk';
import { computed, shallowRef } from 'vue';
import { z } from 'zod';
import { ARTIFACT_KINDS, type ArtifactKind } from '../shared/index.ts';

/** What an import kept, approximated and dropped, a line each. */
export interface ReportView {
  readonly kept: readonly string[];
  readonly approximated: readonly string[];
  readonly dropped: readonly string[];
  /** What this kind of file can't tell us: to compare with the file itself. */
  readonly unsure?: readonly string[] | undefined;
  readonly pictures: number;
  /** The document is nothing but pictures of scanned pages. */
  readonly onlyScans?: boolean | undefined;
}

/** Model work on an import that waits for the person to agree to its cost. */
export interface WaitingView {
  /** The proposed run, which they agree to on its own page. */
  readonly run: RunId;
  /** In US dollars, when the model has a price. */
  readonly cost?: number | undefined;
}

/** What is asked of the person, in words. */
export function waitingWords({ cost }: WaitingView): string {
  return `Finishing this takes a model that ${cost === undefined ? 'has no known price' : `should cost about ${formatCost(cost)}`}, so it waits for your OK.`;
}

/** What a template keeps of the file it is made from: only its look, or its text and slots too. */
export type TemplateKeeps = 'look' | 'both';

/** Word, PowerPoint and Excel files, their templates, and the like of them from elsewhere. */
const OFFICE_FILES = ['.docx', '.dotx', '.docm', '.pptx', '.potx', '.pptm', '.xlsx', '.xltx', '.xlsm', '.odt', '.odp', '.ods', '.rtf', '.pdf'] as const;

/** What a template of a file is offered for: the kinds with a look to keep, and any for a whole one. */
export const TEMPLATE_EXTENSIONS: Readonly<Record<TemplateKeeps, readonly string[]>> = {
  look: [...OFFICE_FILES], both: [...OFFICE_FILES, '.md', '.markdown', '.html', '.htm', '.csv', '.mmd', '.mermaid'],
};

/** The files the picker offers: what `artifacts/import` reads. */
export const IMPORT_EXTENSIONS = ['.docx', '.dotx', '.docm', '.odt', '.rtf', '.epub', '.pdf', '.md', '.markdown', '.txt', '.html', '.htm', '.pptx', '.potx', '.odp', '.xlsx', '.xlsm', '.xltx', '.ods', '.csv', '.tsv', '.mmd', '.mermaid'] as const;
/** The largest file that is uploaded, in bytes (the import refuses larger ones too). */
export const MAX_FILE = 100 * 1024 * 1024;

/** A file on its way. */
export interface ImportJob {
  readonly id: number;
  readonly name: string;
  readonly state: 'waiting' | 'uploading' | 'reading' | 'done' | 'failed';
  /** How much of it is uploaded, 0 to 1. */
  readonly progress: number;
  readonly problem?: string;
  readonly artifact?: { readonly id: string; readonly title: string; readonly kind: ArtifactKind };
  readonly report?: ReportView;
  readonly waiting?: WaitingView;
  /** What is kept of it, when it becomes a template. */
  readonly keeps?: TemplateKeeps;
  /** The slots found in it, as they are written. */
  readonly slots?: readonly string[];
}

/** What importing needs of the hub. */
export interface ImportHub {
  /** Keep a file as a hub resource; `progress` gets the part sent (0 to 1). */
  upload(file: File, progress: (sent: number) => void, signal: AbortSignal): Promise<ResourceUri>;
  /** Run `artifacts/import` on it, as a template of its look or whole when `keeps` says so. */
  read(uri: ResourceUri, keeps?: TemplateKeeps): Promise<RunOutcome>;
}

const Kept = z.object({ uri: ResourceUri });
const Lines = z.array(z.string());
/** A report as an import's result has it. */
export const Report = z.object({ kept: Lines, approximated: Lines, dropped: Lines, unsure: Lines.optional(), pictures: z.number(), onlyScans: z.boolean().optional() });
/** Waiting model work as an import's result has it. */
export const Waiting = z.object({ run: RunId, cost: z.number().optional() });
const Imported = z.object({
  artifact: z.object({ id: z.string(), title: z.string(), kind: z.enum(ARTIFACT_KINDS) }),
  report: Report,
  waiting: Waiting.optional(),
  slots: z.array(z.object({ path: z.string() })).optional(),
});

/** The hub is busy and took nothing in (a 503): the same request may be sent again. */
export class HubBusy extends Error {
  readonly status = 503;
  constructor() { super('The hub is busy right now: try again in a minute.'); }
}

/** How long to wait before each new try while the hub is busy, in ms: about half a minute in all. */
const BUSY_WAITS: readonly number[] = [1_000, 2_000, 4_000, 8_000, 15_000];

/** Do what the hub may be too busy for: tried again after each wait while it says so. */
async function onceFree<T>(ask: () => Promise<T>, waits: readonly number[], signal: AbortSignal): Promise<T> {
  for (const wait of waits) {
    try {
      return await ask();
    } catch (error) {
      if (!(error instanceof Error && 'status' in error && error.status === 503)) { throw error; }
      await new Promise((done) => { setTimeout(done, wait); });
      signal.throwIfAborted();
    }
  }
  return ask();
}

/** Send bytes to a presigned place: `XMLHttpRequest` is what tells how much has gone. */
function send(url: string, file: File, progress: (sent: number) => void, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open('PUT', url);
    if (file.type !== '') { request.setRequestHeader('content-type', file.type); }
    request.upload.onprogress = (event) => { if (event.lengthComputable && event.total > 0) { progress(event.loaded / event.total); } };
    request.onload = () => { if (request.status >= 200 && request.status < 300) { resolve(); } else { reject(request.status === 503 ? new HubBusy() : new Error(`The upload failed (${String(request.status)}).`)); } };
    request.onerror = () => { reject(new Error('The upload failed: check your connection.')); };
    request.onabort = () => { reject(new DOMException('The upload was stopped.', 'AbortError')); };
    signal.addEventListener('abort', () => { request.abort(); }, { once: true });
    request.send(file);
  });
}

/** Importing over the page's hub; an upload the hub is too busy for is sent again after each of `waits` (ms). */
export function importHub(host: Pick<PageHost, 'hub' | 'runs'>, put: typeof send = send, waits: readonly number[] = BUSY_WAITS): ImportHub {
  const upload = host.hub.caller('upload');
  const uploaded = host.hub.caller('uploaded');
  let runs: ReturnType<PageHost['runs']> | undefined;
  const run = (fn: string, args: Parameters<ReturnType<PageHost['runs']>['run']>[1]) => (runs ??= host.runs({ title: () => 'Imports' })).run(QualifiedName.parse(fn), args);
  return {
    async upload(file, progress, signal) {
      const placed = await onceFree(() => upload.call({ name: file.name, mime: file.type === '' ? 'application/octet-stream' : file.type, size: file.size }), waits, signal);
      await onceFree(() => put(placed.url, file, progress, signal), waits, signal);
      const content = ContentRef.parse(await onceFree(() => uploaded.call({ upload: placed.upload }), waits, signal));
      signal.throwIfAborted();
      const kept = await run('hub/resource_import', { content, name: file.name });
      if (!kept.ok) { throw new Error(kept.problem); }
      return Kept.parse(kept.output).uri;
    },
    read: (uri, keeps) => run('artifacts/import', { uri, ...(keeps === undefined ? {} : { as: 'template', uses: keeps }) }),
  };
}

/** The fn that tidies a document. */
export const TIDY = QualifiedName.parse('artifacts/doc_tidy');

/** Whether an import is one that tidying can help: a document read out of a file, not one that was Markdown already or has no text yet. */
export function canTidy(kind: ArtifactKind | undefined, file: string, report?: ReportView): boolean {
  return kind === 'document' && report?.onlyScans !== true && !/\.(md|markdown|txt)$/i.test(file);
}

/** Why a file isn't uploaded at all, or undefined. */
export function cantImport(file: Pick<File, 'name' | 'size'>): string | undefined {
  if (file.size === 0) { return 'This file is empty.'; }
  return file.size > MAX_FILE ? `This file is ${String(Math.round(file.size / (1024 * 1024)))} MB; files up to 100 MB can be imported.` : undefined;
}

/** The files on their way, newest first. */
export class Importer {
  readonly #hub: ImportHub;
  readonly #made: () => void;
  readonly #waiting: Array<{ readonly id: number; readonly file: File; readonly keeps: TemplateKeeps | undefined }> = [];
  readonly #stops = new Map<number, AbortController>();
  #next = 1;
  #working = false;

  readonly jobs = shallowRef<readonly ImportJob[]>([]);
  readonly busy = computed(() => this.jobs.value.some((job) => job.state !== 'done' && job.state !== 'failed'));

  /** `made` is told when an artifact was made. */
  constructor(hub: ImportHub, made: () => void) {
    this.#hub = hub;
    this.#made = made;
  }

  /** Take files in, as templates when `keeps` is given; resolves when none is on its way any more. */
  async add(files: Iterable<File>, keeps?: TemplateKeeps): Promise<void> {
    for (const file of files) {
      const id = this.#next++;
      const problem = cantImport(file);
      this.jobs.value = [{ id, name: file.name, progress: 0, ...(keeps === undefined ? {} : { keeps }), ...(problem === undefined ? { state: 'waiting' } : { state: 'failed', problem }) }, ...this.jobs.value];
      if (problem === undefined) { this.#waiting.push({ id, file, keeps }); }
    }
    if (this.#working) { return; }
    this.#working = true;
    try {
      for (let next = this.#waiting.shift(); next !== undefined; next = this.#waiting.shift()) { await this.#import(next.id, next.file, next.keeps); }
    } finally {
      this.#working = false;
    }
  }

  /** Take a file's card away; one still on its way to the hub is stopped. */
  remove(id: number): void {
    const at = this.#waiting.findIndex((one) => one.id === id);
    if (at >= 0) { this.#waiting.splice(at, 1); }
    this.#stops.get(id)?.abort();
    this.jobs.value = this.jobs.value.filter((job) => job.id !== id);
  }

  #set(id: number, change: Partial<ImportJob>): void {
    this.jobs.value = this.jobs.value.map((job) => (job.id === id ? { ...job, ...change } : job));
  }

  async #import(id: number, file: File, keeps: TemplateKeeps | undefined): Promise<void> {
    const stop = new AbortController();
    this.#stops.set(id, stop);
    try {
      this.#set(id, { state: 'uploading' });
      const uri = await this.#hub.upload(file, (progress) => { this.#set(id, { progress }); }, stop.signal);
      if (stop.signal.aborted) { return; }
      this.#set(id, { state: 'reading', progress: 1 });
      const outcome = await this.#hub.read(uri, keeps);
      if (!outcome.ok) { this.#set(id, { state: 'failed', problem: outcome.problem }); return; }
      const { artifact, report, waiting, slots } = Imported.parse(outcome.output);
      this.#set(id, { state: 'done', artifact, report, ...(waiting === undefined ? {} : { waiting }), ...(slots === undefined ? {} : { slots: slots.map((slot) => slot.path) }) });
      this.#made();
    } catch (error) {
      if (!stop.signal.aborted) { this.#set(id, { state: 'failed', problem: error instanceof Error ? error.message : 'The file could not be imported.' }); }
    } finally {
      this.#stops.delete(id);
    }
  }
}
