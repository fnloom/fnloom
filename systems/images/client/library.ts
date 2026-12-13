/**
 * The images client's logic, apart from any component: links to the Images page, words for a version's step, cost and
 * how marks were sent, the page's reads (the person's images and the shared library through the hub's records, search
 * by words and by what the pictures show through `images/search`, versions, the image models with their prices, a
 * picture's download link) and its writes (edit, revert, copy, share, remove, a saved markup layer) as the person's own
 * runs, so their approvals (in the inbox), cost and undo are as for any of their runs. Every output read from the hub is parsed, never assumed.
 */
import { formatCost, QualifiedName, RecordId, ResourceUri, jsonOf, systemPagePath, type DataRecord, type Json, type Markup, type ReadFnArgs, type RecordGet, type RecordPage, type RecordQuery } from '@fnloom/core';
import type { PageHost, RunOutcome } from '@fnloom/sdk';
import { z } from 'zod';
import { LIBRARY_PAGE, ORIGINS, STEP_KINDS, type ImageOrigin, type StepKind } from '../shared/index.ts';

/** The types the page reads. */
export const IMAGE_TYPE = QualifiedName.parse('images/Image');
export const SHARED_TYPE = QualifiedName.parse('images/SharedImage');

/** Which library the page shows. */
export type LibraryScope = 'mine' | 'shared';

/** The Images page, or one image on it. */
export function libraryHref(id?: string): string {
  return systemPagePath('images', LIBRARY_PAGE, id === undefined ? [] : [id]);
}

/** The folder an image's files live in, from one of its files' uris. */
export function folderOf(uri: string | undefined): string | undefined {
  return uri === undefined ? undefined : /^hub:\/\/resources\/images\/([^/]+)\//.exec(uri)?.[1];
}

/** The Images page for a picture: the image a library file belongs to, or the picture to keep. */
export function hrefForPicture(uri: string): string {
  const folder = folderOf(uri);
  return `${libraryHref()}?${folder === undefined ? `picture=${encodeURIComponent(uri)}` : `folder=${encodeURIComponent(folder)}`}`;
}

const STEP_WORDS: Readonly<Record<StepKind, string>> = {
  generate: 'Made', edit: 'Edited', variation: 'Variation', transform: 'Changed', background: 'Background removed', upscale: 'Upscaled', revert: 'Restored',
  import: 'Saved', copy: 'Copied', mark: 'Marked', flatten: 'Marks drawn in', details: 'Details changed',
};

/** What made a version, in a word or two. */
export function stepLabel(kind: StepKind): string {
  return STEP_WORDS[kind];
}

const ORIGIN_WORDS: Readonly<Record<ImageOrigin, string>> = { generated: 'Made', edited: 'Edited', imported: 'Saved', uploaded: 'Uploaded' };

/** How an image came to be in the library, in a word. */
export function originLabel(origin: ImageOrigin): string {
  return ORIGIN_WORDS[origin];
}

/** A cost in dollars, as everywhere (`formatCost`): "$0.042", "<$0.0001", "free" for nothing, "" when there is none. */
export function costLine(cost: number | undefined): string {
  if (cost === undefined) { return ''; }
  if (cost === 0) { return 'free'; }
  return formatCost(cost);
}

/** How an edit's painted area reaches a model, in words for the picker. */
export function maskLabel(mask: 'real' | 'described' | 'dropped' | 'none' | undefined): string {
  switch (mask) {
    case 'real': return 'keeps to the painted area';
    case 'described': return 'painted area described';
    case 'dropped': return 'sees marks only';
    case 'none': case undefined: return '';
  }
}

const Layer = z.object({
  id: z.string(), name: z.string(), width: z.number(), height: z.number(),
  shapes: z.array(z.custom<Markup['shapes'][number]>((value) => typeof value === 'object' && value !== null)), by: z.enum(['person', 'model']).optional(),
});
export type LayerRow = z.infer<typeof Layer>;

/** An image's value as the page reads it from a record. */
const StoredValue = z.object({
  title: z.string(),
  about: z.string(),
  tags: z.array(z.string()),
  prompt: z.string(),
  file: z.object({ uri: ResourceUri, mime: z.string(), width: z.number(), height: z.number(), bytes: z.number() }),
  folder: z.string(),
  origin: z.enum(ORIGINS),
  step: z.object({ kind: z.enum(STEP_KINDS), prompt: z.string().optional(), model: z.string().optional(), cost: z.number().optional(), note: z.string().optional(), mask: z.string().optional() }),
  parent: z.object({ id: z.string(), version: z.number() }).optional(),
  markups: z.array(Layer),
  sharedFrom: z.string().optional(),
  sharedBy: z.string().optional(),
});
export type OpenedValue = z.infer<typeof StoredValue>;

/** An image as the page shows it: its record, value and version, and for a shared copy, who shared it. */
export interface Opened {
  readonly id: string;
  readonly version: number;
  readonly value: OpenedValue;
  readonly updatedAt: number;
  readonly shared?: { readonly from: string; readonly by: string };
}

/** A record as the page shows it, when it is an image. */
export function openedOf(record: DataRecord): Opened | undefined {
  const parsed = StoredValue.safeParse(record.value);
  if (!parsed.success) { return undefined; }
  const { sharedFrom, sharedBy } = parsed.data;
  return { id: record.id, version: record.version, value: parsed.data, updatedAt: record.updatedAt, ...(sharedFrom === undefined || sharedBy === undefined ? {} : { shared: { from: sharedFrom, by: sharedBy } }) };
}

/** The hub calls the page makes, as `host.hub` gives them. */
export interface LibraryHub {
  records(query: RecordQuery): Promise<RecordPage>;
  record(query: RecordGet): Promise<{ record?: DataRecord | undefined }>;
  readFn(call: ReadFnArgs): Promise<Json>;
  download(query: { uri: ResourceUri }): Promise<{ url: string; mime: string; size: number }>;
  run(fn: QualifiedName, args: Json): Promise<RunOutcome>;
}

/** The page's hub calls, from its host. */
export function libraryHub(host: Pick<PageHost, 'hub' | 'runs'>): LibraryHub {
  let runs: ReturnType<PageHost['runs']> | undefined;
  const records = host.hub.caller('records');
  const record = host.hub.caller('record');
  const readFn = host.hub.caller('readFn');
  const download = host.hub.caller('downloadResource');
  return {
    records: (query) => records.call(query),
    record: (query) => record.call(query),
    readFn: (call) => readFn.call(call),
    download: (query) => download.call(query),
    run: (fn, args) => {
      runs ??= host.runs({ title: () => 'Images' });
      return runs.run(fn, args);
    },
  };
}

/** One version as the page lists it. */
export interface VersionRow {
  readonly version: number;
  readonly kind?: StepKind | undefined;
  readonly prompt?: string | undefined;
  readonly model?: string | undefined;
  readonly cost?: number | undefined;
  readonly by?: string | undefined;
  readonly at: number;
  readonly uri?: ResourceUri | undefined;
}

/** One image model the edit panel offers. */
export interface ModelRow {
  readonly id: string;
  readonly name: string;
  readonly cost?: number | undefined;
  readonly mask?: 'real' | 'described' | 'dropped' | 'none' | undefined;
  readonly role: boolean;
  readonly problem?: string | undefined;
}

const Versions = z.object({ items: z.array(z.object({ version: z.number(), kind: z.enum(STEP_KINDS).optional(), prompt: z.string().optional(), model: z.string().optional(), cost: z.number().optional(), by: z.string().optional(), at: z.union([z.number(), z.string()]), uri: ResourceUri.optional() })) });
const Models = z.object({ items: z.array(z.object({ id: z.string(), name: z.string(), cost: z.number().optional(), mask: z.enum(['real', 'described', 'dropped', 'none']).optional(), role: z.boolean(), problem: z.string().optional() })) });
const Hits = z.object({ hits: z.array(z.object({ image: z.object({ id: z.string() }), by: z.enum(['words', 'picture']) })) });
const Written = z.object({ image: z.object({ id: z.string(), version: z.number() }).optional(), waiting: z.object({ cost: z.number(), says: z.string() }).optional() });
const Shared = z.object({ shared: z.object({ id: z.string() }), updated: z.boolean() });

/** A fn by name. */
const fnName = (name: string): QualifiedName => QualifiedName.parse(name);

/** What a write gave the page: the image it left (id and version), that it waits for the person, or why it didn't. */
export type WriteOutcome = { readonly ok: true; readonly id?: string; readonly version?: number; readonly waiting?: string } | { readonly ok: false; readonly problem: string };

/** The page's reads and writes, over its hub calls. */
export class Library {
  readonly #hub: LibraryHub;
  readonly #links = new Map<string, Promise<string>>();

  constructor(hub: LibraryHub) {
    this.#hub = hub;
  }

  /**
   * The person's images (or the shared library), newest change first, filtered by origin and tag; with words, the
   * best matches by words and meaning, and by what the pictures show (`images/search`).
   */
  async list(search: string, filters: { origin?: ImageOrigin | ''; tag?: string } = {}, scope: LibraryScope = 'mine'): Promise<Opened[]> {
    const words = search.trim();
    const conditions = [
      ...(filters.origin === undefined || filters.origin === '' ? [] : [{ field: 'origin', op: 'is' as const, value: filters.origin }]),
      ...(filters.tag === undefined || filters.tag.trim() === '' ? [] : [{ field: 'tags', op: 'contains' as const, value: filters.tag.trim().toLowerCase() }]),
    ];
    const type = scope === 'shared' ? SHARED_TYPE : IMAGE_TYPE;
    if (words === '') {
      const page = await this.#hub.records({ type, query: { filters: conditions, limit: 60 } });
      return page.items.map(openedOf).filter((opened): opened is Opened => opened !== undefined);
    }
    const args: Record<string, Json> = { query: words, limit: 30, library: scope };
    if (filters.origin !== undefined && filters.origin !== '') { args['origin'] = filters.origin; }
    if (filters.tag !== undefined && filters.tag.trim() !== '') { args['tag'] = filters.tag.trim(); }
    const hits = Hits.parse(await this.#hub.readFn({ fn: fnName('images/search'), args }));
    const opened = await Promise.all(hits.hits.map((hit) => this.open(hit.image.id)));
    return opened.filter((item): item is Opened => item !== undefined);
  }

  /** One image (the person's own, else a shared copy), or undefined when it is gone (or the id isn't one). */
  async open(id: string): Promise<Opened | undefined> {
    const parsed = RecordId.safeParse(id);
    if (!parsed.success) { return undefined; }
    const own = await this.#hub.record({ type: IMAGE_TYPE, id: parsed.data });
    if (own.record !== undefined) { return openedOf(own.record); }
    const shared = await this.#hub.record({ type: SHARED_TYPE, id: parsed.data });
    return shared.record === undefined ? undefined : openedOf(shared.record);
  }

  /** The person's image whose files are in a folder, if there is one. */
  async byFolder(folder: string): Promise<Opened | undefined> {
    const page = await this.#hub.records({ type: IMAGE_TYPE, query: { filters: [{ field: 'folder', op: 'is', value: folder }], limit: 1 } });
    const [first] = page.items;
    return first === undefined ? undefined : openedOf(first);
  }

  /** A picture's link to draw it with (a presigned download, made once per picture). */
  src(uri: string): Promise<string> {
    const known = this.#links.get(uri);
    if (known !== undefined) { return known; }
    const parsed = ResourceUri.safeParse(uri);
    const made = parsed.success ? this.#hub.download({ uri: parsed.data }).then((got) => got.url) : Promise.resolve('');
    this.#links.set(uri, made);
    made.catch(() => { this.#links.delete(uri); });
    return made;
  }

  /** The versions, newest first. */
  async versions(id: string): Promise<VersionRow[]> {
    const output = Versions.parse(await this.#hub.readFn({ fn: fnName('images/versions'), args: { image: id, limit: 40 } }));
    return output.items.map((row) => ({ ...row, at: typeof row.at === 'number' ? row.at : Date.parse(row.at) }));
  }

  /** The image models the person may use, each priced for one picture (the admin's pick first). */
  async models(edit: boolean, quality: 'low' | 'medium' | 'high'): Promise<ModelRow[]> {
    return Models.parse(await this.#hub.readFn({ fn: fnName('images/models'), args: { edit, quality } })).items;
  }

  /** A write's outcome as the page reads it. */
  #written(outcome: RunOutcome): WriteOutcome {
    if (!outcome.ok) { return { ok: false, problem: outcome.problem }; }
    const written = Written.safeParse(outcome.output);
    if (!written.success) { return { ok: true }; }
    return {
      ok: true, ...(written.data.image === undefined ? {} : { id: written.data.image.id, version: written.data.image.version }),
      ...(written.data.waiting === undefined ? {} : { waiting: written.data.waiting.says }),
    };
  }

  /** Edit the image with a model: the marks drawn on it, the words, the model and quality picked, against the version shown. */
  async edit(id: string, request: { prompt: string; markup?: Markup | undefined; model?: string | undefined; quality: 'low' | 'medium' | 'high'; asNew: boolean; expect: number }): Promise<WriteOutcome> {
    const args: Record<string, Json> = { image: id, prompt: request.prompt, quality: request.quality, expect: request.expect, asNew: request.asNew };
    if (request.markup !== undefined && request.markup.shapes.length > 0) { args['markup'] = jsonOf({ width: request.markup.width, height: request.markup.height, shapes: request.markup.shapes }); }
    if (request.model !== undefined && request.model !== '') { args['model'] = request.model; }
    return this.#written(await this.#hub.run(fnName('images/edit'), args));
  }

  /** Save the marks drawn as a named layer on the image (empty marks remove it). */
  async saveLayer(id: string, name: string, markup: Markup, expect: number): Promise<WriteOutcome> {
    return this.#written(await this.#hub.run(fnName('images/mark'), jsonOf({ image: id, name, shapes: markup.shapes, expect })));
  }

  /** Bring an earlier version back as the newest. */
  async revert(id: string, version: number): Promise<WriteOutcome> {
    return this.#written(await this.#hub.run(fnName('images/revert'), { image: id, version }));
  }

  /** A new image of the person's from this one (or an earlier version of it). */
  async copy(id: string, version?: number): Promise<WriteOutcome> {
    return this.#written(await this.#hub.run(fnName('images/copy'), { image: id, ...(version === undefined ? {} : { version }) }));
  }

  /** Keep a picture in the library. */
  async save(uri: string): Promise<WriteOutcome> {
    return this.#written(await this.#hub.run(fnName('images/save'), { uri }));
  }

  /** Delete the image (its run can be undone). */
  async remove(id: string): Promise<WriteOutcome> {
    return this.#written(await this.#hub.run(fnName('images/remove'), { image: id }));
  }

  /** The shared copy the person made of one of their images, if they shared it. */
  async sharedCopyOf(id: string, person: string): Promise<string | undefined> {
    const page = await this.#hub.records({ type: SHARED_TYPE, query: { filters: [{ field: 'sharedFrom', op: 'is', value: id }, { field: 'sharedBy', op: 'is', value: person }], limit: 1 } });
    return page.items[0]?.id;
  }

  /** Take a shared copy out of the shared library (the shared copy's id, or the person's own image it came from). */
  async unshare(id: string): Promise<WriteOutcome> {
    return this.#written(await this.#hub.run(fnName('images/unshare'), { image: id }));
  }

  /** Share a copy into the shared library. */
  async share(id: string): Promise<{ ok: true; id: string; updated: boolean } | { ok: false; problem: string }> {
    const outcome = await this.#hub.run(fnName('images/share'), { image: id });
    if (!outcome.ok) { return { ok: false, problem: outcome.problem }; }
    const shared = Shared.safeParse(outcome.output);
    return shared.success ? { ok: true, id: shared.data.shared.id, updated: shared.data.updated } : { ok: false, problem: 'The share gave no copy.' };
  }
}
