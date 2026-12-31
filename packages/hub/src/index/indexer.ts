/**
 * Keeping the index current. Every item (a fn, context, type, section or message) is stored as text under the
 * document embedder's name, kept in the full-text index at once, and embedded when the document embedder is
 * connected; an item whose text hash hasn't changed is left alone. Items stored while no embedder was connected
 * (`vectorHash` behind `hash`) are embedded once one connects. The indexer follows the bus: a catalog change
 * re-indexes the systems it touched; a resource change re-sections that resource, by its root's index policy.
 * A context item is indexed whole and by its heading sections too (`contextSection`, `context-sections.ts`): its
 * sections follow it on every upsert (a section gone from its text is dropped) and are dropped with it; on start, an
 * item indexed before it had sections indexed (an older hub) gets them.
 * Resources are read through the router (their raw text) until the resources module gives an `IndexReader`
 * (`readWith`): then the hub's own resources are indexed too, every resource is cut in its primary form (markdown for
 * a web page, tables for a spreadsheet), and the reader hears each section diff (snapshot context goes stale).
 *
 * Its work runs in two lanes, each one task at a time. The catalog lane takes what a person or agent just made and
 * will look for next (a saved query, a form or widget, a new fn version, a system's types and context: `catalog.changed`)
 * and the start-up catch-ups of those items; it writes their words into the full-text index at once and starts their
 * embedding without waiting for it (`vectors: 'soon'`), so it never waits behind the embedder. The background lane
 * takes resources (a crawl of a root can queue thousands), backfills and pictures. The two touch different rows (fns,
 * context and types against sections and resource pictures), and a vector is only saved for the text it was made of,
 * so a saved fn is found by words in moments however long the background lane is (`fresh` waits for the catalog lane;
 * search waits on it, briefly, before reading).
 *
 * Store calls are synchronous SQLite work, so long loops (a backfill of thousands of items at startup) give way to
 * the event loop every `PACE_BUDGET` ms of work (`store/paced.ts`), and requests keep being answered meanwhile. Embedding goes a chunk at a
 * time, each chunk's vectors saved as it finishes: a failure keeps what was done, halves the chunk (a busy embedder
 * that timed out on a big one may manage a smaller one; it is back to full once a catch-up gets through), and a
 * backfill is tried again later (the wait doubling up to a most). `status` tells how far it has got.
 *
 * Pictures (`images.ts`: image resources, and the images context items show) are indexed as `image` items while an
 * image space is set up (`Embedders.images`): their caption in the full-text index under the document embedder like
 * every item, their vector in the image space's table (the document embedder's own when the space is shared). An image
 * row counts as embedded when its `vectorHash` is its hash in the space in use (`imageVectorHash`), so a change of
 * space embeds every picture again there (the old space's image vectors are dropped). With no image space nothing about
 * images is indexed, as before.
 */
import { setImmediate as nextTurn } from 'node:timers/promises';
import { during } from '../metrics/loop.ts';
import { pace } from '../store/paced.ts';
import type { Logger } from '@ayepi/log';
import {
  INDEXED_KINDS, QualifiedName, ResourceUri, SystemName, compositeKey, itemShare, splitName, type AttributionShare, type ContextDecl, type ContextRecord, type EmbedInput, type FnDecl, type IndexEntry,
  type IndexedKind, type IndexSpace,
  type IndexStatus, type SectionDiff, type SectionKey, type SectionRow, type TypeRecord,
} from '@fnloom/core';
import type { EventBus } from '../bus.ts';
import { HUB_SYSTEM } from '../catalog/availability.ts';
import type { Catalog } from '../catalog/index.ts';
import { allRows, rows as storedRows } from '../store/rows.ts';
import { messageOf } from '../catalog/scope.ts';
import { Serial } from '../catalog/serial.ts';
import { sha256Hex } from '../link/keys.ts';
import type { ResourceRouter } from '../link/index.ts';
import { underRoot } from '../link/resources.ts';
import type { HubStore, Where } from '../store/index.ts';
import type { EmbedBatcher } from './batch.ts';
import { contextSectionItems } from './context-sections.ts';
import { contextImageItems, isPicture, resourceImageItem } from './images.ts';
import type { EmbedScreen, Embedder, Embedders, ImageSpace, IndexItem, IndexReader, Indexer, PrimaryText, VectorTiming } from './index.ts';
import type { Sectioning } from './sectioning.ts';

/** What the indexer needs. */
export interface IndexerOptions {
  readonly store: HubStore;
  readonly bus: EventBus;
  readonly log: Logger;
  readonly clock: () => number;
  readonly catalog: Catalog;
  readonly embedders: Embedders;
  readonly batcher: EmbedBatcher;
  readonly router: ResourceRouter;
  readonly sectioning: Sectioning;
  /** The document embedder's name: every item is stored under it. */
  readonly document: QualifiedName;
  /** The most characters of an item that are indexed. */
  readonly maxText: number;
  /** The most resources one crawl of a root looks at. */
  readonly maxCrawl: number;
  /** Rows embedded and saved together (`FNLOOM_INDEX_EMBED_BATCH`): one embedder call's worth per chunk at most. */
  readonly chunk: number;
  /** How long after a failed embedding a backfill is tried again, at first and at most (it doubles between). */
  readonly retry: { readonly first: number; readonly most: number };
  /** The most bytes of a picture that are embedded (`FNLOOM_INDEX_IMAGE_MAX`); a larger one is left out. */
  readonly maxPicture?: number;
}

/** The most bytes of a picture embedded when the options don't say (`FNLOOM_INDEX_IMAGE_MAX`'s default). */
export const MAX_PICTURE_BYTES = 5_000_000;

/** The kinds that are parts of a context item (`IndexEntry.parent`): found, kept current and dropped with it. */
const CONTEXT_PARTS = ['contextSection', 'image', 'contextContent'] as const satisfies readonly IndexedKind[];
const CONTEXT_PART_KINDS: ReadonlySet<IndexedKind> = new Set<IndexedKind>(CONTEXT_PARTS);

/** The kinds kept only as vectors, never in the full-text index (a context item's words are its `context` row's). */
const VECTOR_ONLY: ReadonlySet<IndexedKind> = new Set<IndexedKind>(['contextContent']);

/** The kinds of index rows embedded as text, in the text space (every kind but pictures). */
const TEXT_KINDS = INDEXED_KINDS.filter((kind) => kind !== 'image');

/**
 * What comes before an image row's hash in its `vectorHash` once embedded in a space: the space's name. So another
 * space embeds it again, and the database tells which pictures wait (`vectorHash` differs from this and the `hash`).
 */
export function imageVectorPrefix(space: QualifiedName): string {
  return `${space}\n`;
}

/** The `vectorHash` of an image row once embedded in a space: its hash there, so another space embeds it again. */
export function imageVectorHash(hash: string, space: QualifiedName): string {
  return `${imageVectorPrefix(space)}${hash}`;
}

/**
 * An item's hash: its text's, with what it embeds instead when that differs (a context item's question), and for a
 * picture its source and version too (a new picture is embedded again).
 */
function itemHash(text: string, item: Pick<IndexItem, 'image' | 'embedText'>): string {
  // an embed text that is the text itself hashes as the text alone, so rows indexed before it existed stay current
  const embedded = item.embedText === undefined || item.embedText === text ? text : `${text}\n\u0000${item.embedText}`;
  return sha256Hex(item.image === undefined ? embedded : `${embedded}\n${item.image.source}\n${item.image.version ?? ''}`);
}

/** How long background writes gather before their catch-up starts (ms). */
const CATCH_UP_WAIT = 25;

/**
 * Give way to the event loop between rows of a loop of store calls, once paced work has run `PACE_BUDGET` ms since it
 * last did (`pace`): by time, not by count, since a row can cost a few microseconds or a few milliseconds.
 */
async function breathe(): Promise<void> {
  await pace();
}

/** The kinds a system's contract contributes. */
/** Context items whose sections the start-up catch-up indexes together. */
const SECTION_CATCH_UP = 50;

const CONTRACT_KINDS = ['fn', 'context', 'type'] as const satisfies readonly IndexedKind[];

/** A fn's indexed text: what it is called, what it does, and its tags. */
export function fnText(name: string, decl: FnDecl): string {
  return [`${name}: ${decl.description}`, decl.instructions, decl.tags.length > 0 ? `Tags: ${decl.tags.join(', ')}` : undefined].filter((l) => l !== undefined).join('\n');
}

/** A fn's index item. */
function fnItem(name: string, decl: FnDecl, system: SystemName): IndexItem {
  return { kind: 'fn', key: name, text: fnText(name, decl), system };
}

/** Context's content as indexed and embedded (`contentEmbedding`): its description, `/command` and content. */
export function contextContentText(name: string, decl: ContextDecl): string {
  return [`${name}: ${decl.description}`, decl.command === undefined ? undefined : `/${decl.command.name}`, decl.content].filter((l) => l !== undefined).join('\n');
}

/** Context's indexed text, which words find: its question, when it applies, then its content (`contextContentText`). */
export function contextText(name: string, decl: ContextDecl): string {
  const content = contextContentText(name, decl);
  const lead = [decl.question === undefined ? undefined : `Question: ${decl.question}`, decl.when === undefined ? undefined : `When: ${decl.when}`].filter((l) => l !== undefined);
  // the heading sections are cut from the text, so the question goes after the first line (the name and description)
  if (lead.length === 0) return content;
  const at = content.indexOf('\n');
  return at < 0 ? [content, ...lead].join('\n') : [content.slice(0, at), ...lead, content.slice(at + 1)].join('\n');
}

/**
 * A context item's index items: its `context` row (words over `contextText`; its vector, the `embedding`, of its
 * question, or of its content when it has none) and its `contextContent` row (no words; its vector, the
 * `contentEmbedding`, always of its content). Without a question both embed the same text, so the two vectors are the
 * same (one embedding call: `#embedInto` embeds equal inputs once). Both are re-embedded when either text changes.
 */
export function contextIndexItems(name: string, decl: ContextDecl, system: SystemName | undefined): IndexItem[] {
  const content = contextContentText(name, decl);
  const own = system === undefined ? {} : { system };
  return [
    { kind: 'context', key: name, text: contextText(name, decl), embedText: decl.question ?? content, ...own },
    { kind: 'contextContent', key: name, text: content, parent: name, ...own },
  ];
}

/** A named type's indexed text. */
export function typeText(record: TypeRecord): string {
  return `${record.name} (${record.display.label}): ${record.description}`;
}

/** An index row with its vector forgotten (it is embedded again). */
/**
 * Rows a backfill or a resize reads at once: a backfill reads them without their text (each chunk being embedded reads
 * its own rows again), so what it holds is one page of keys and hashes and the chunks in flight, however many wait.
 */
const BACKFILL_PAGE = 500;
const UNREAD_TEXT = { text: '', embedText: undefined } as const;

/** Keys asked of the database at once when an upsert reads what is stored (one `in (…)` query, text unread). */
const STORED_PAGE = 200;

/** Rows removed together: one full-text and one vector statement per batch, the loop let run between batches. */
const REMOVE_CHUNK = 200;

/** The index key of a section. */
export function sectionIndexKey(uri: ResourceUri, key: SectionKey): string {
  return `${uri}#${key}`;
}

/** A section index key back to its resource and section (the part after the last `#`). */
export function parseSectionIndexKey(key: string): { uri: string; section: string } | { uri: string } {
  const at = key.lastIndexOf('#');
  return at < 0 ? { uri: key } : { uri: key.slice(0, at), section: key.slice(at + 1) };
}

/** Keeps the store's index current. */
export class StoreIndexer implements Indexer {
  readonly #options: IndexerOptions;
  /** The background lane: resources, crawls, backfills and pictures, one at a time. */
  readonly #serial = new Serial();
  /** The catalog lane: fns, context and types as the catalog changes, ahead of (and beside) the background lane. */
  readonly #catalog = new Serial();
  /** The last catalog change's indexing (settled either way): what `fresh` waits for. */
  #lastChange: Promise<unknown> = Promise.resolve();
  /** Embedding, one call of `#embed` at a time. */
  readonly #embedding = new Serial();
  #reader: IndexReader | undefined;
  /** What screens rows before they are embedded (`screenWith`). */
  #screen: EmbedScreen | undefined;
  /** The backfill waiting to try again after a failed embedding, and how long the next wait is. */
  #retry: { timer: NodeJS.Timeout | undefined; wait: number };
  /** Whether the indexer follows the bus (only then are failed embeddings tried again on their own). */
  #following = false;
  /** The image space's table last in use (its embedder's name), so a move to another one moves the pictures. */
  #imageTable: QualifiedName | undefined;
  /** Whether an image space is in use now (pictures made while there was none are caught up when one comes). */
  #imagesLive = false;
  /** Rows embedded together now: `chunk`, halved after each failure down to one, full again after a success. */
  #chunk: number;
  /** Whether an embedding is running now, and the last one that failed. */
  #embeddingNow = false;
  #lastError: IndexStatus['lastError'];
  /** The space being built last time the embedders changed (a build given up is dropped), and when it started. */
  #lastBuilding: QualifiedName | undefined;
  #buildStarted: number | undefined;
  /** Spaces whose rows were copied from the served one in this process (the copy is idempotent; this skips repeats). */
  readonly #seeded = new Set<QualifiedName>();
  /** The catch-up background writes asked for, while it waits to start. */
  #soon: NodeJS.Timeout | undefined;

  constructor(options: IndexerOptions) {
    this.#options = options;
    this.#retry = { timer: undefined, wait: options.retry.first };
    this.#chunk = options.chunk;
  }

  /** The served space's name (its document embedder's): rows are stored, and vectors kept, under it. */
  #document(): QualifiedName {
    return this.#options.embedders.serving?.().document ?? this.#options.document;
  }

  /** The space being built, by name, when it is another than the served one. */
  #buildingSpace(): IndexSpace | undefined {
    const space = this.#options.embedders.buildingSpace?.();
    return space === undefined || space.document === this.#document() ? undefined : space;
  }

  /** How many text rows a space has, and how many wait for a vector. */
  async #counts(space: QualifiedName): Promise<{ items: number; pending: number }> {
    const index = this.#options.store.table('index');
    const texts = { embedder: space, kind: { in: TEXT_KINDS } } as const;
    const [items, pending] = await Promise.all([index.count(texts), index.count({ ...texts, vectorHash: { differsFrom: 'hash' } })]);
    return { items, pending };
  }

  async status(): Promise<IndexStatus> {
    const { embedders } = this.#options;
    const { items, pending } = await this.#counts(this.#document());
    const space = this.#buildingSpace();
    const building = space === undefined ? undefined : { space, ...(await this.#counts(space.document)), ...(this.#buildStarted === undefined ? {} : { startedAt: this.#buildStarted }) };
    return {
      meaning: embedders.active() !== undefined, items, pending, embedding: this.#embeddingNow, retrying: this.#retry.timer !== undefined,
      ...(this.#lastError === undefined ? {} : { lastError: this.#lastError }),
      ...(building === undefined ? {} : { building }),
    };
  }

  /** Follow the bus and the embedders. Returns the function that stops following. */
  start(): () => void {
    const { bus, embedders, log } = this.#options;
    this.#following = true;
    const stops = [
      bus.subscribe('catalog.changed', ({ added, removed, updated, fns }) => {
        // a system whose contract changed is indexed again whole (its fns, context and types); the other fns named are
        // ones whose availability or description changed (a system connecting or leaving re-checks every fn that
        // needs it): those fns alone are looked at, a hash check each, not every item of every system they belong to
        const systems = new Set<string>([...added, ...removed, ...(updated ?? [])].map((name) => splitName(name).system));
        // in the catalog lane: what was just saved is searched for next, so it never waits behind a crawl's resources
        for (const system of systems) { this.#change('index.reindex', () => this.#reindexSystem(SystemName.parse(system), 'soon')); }
        const others = fns.filter((fn) => !systems.has(fn.system));
        if (others.length > 0) { this.#change('index.fns', () => this.upsert(others.map((fn) => fnItem(fn.name, fn.decl, fn.system)), { vectors: 'soon' })); }
      }),
      bus.subscribe('resources.changed', ({ changes }) => {
        for (const change of changes) {
          this.#queue('index.resource', () => (change.change === 'removed' ? this.#drop(change.uri) : this.#follow(change.uri)));
        }
      }),
      bus.subscribe('resources.roots', ({ roots }) => {
        for (const root of roots) { if (root.index === 'all') { this.#queue('index.crawl', () => this.crawl(root.uri)); } }
      }),
      embedders.onChange(() => {
        this.#followImages();
        this.#followBuild();
        if (embedders.active() !== undefined || embedders.building?.() !== undefined) { this.#queue('index.backfill', () => this.backfill()); }
      }),
    ];
    this.#followBuild();
    // what the catalog took in before the indexer followed the bus (the hub's own contract, imported at boot; a hub
    // upgraded with new fns) is indexed now: unchanged items keep their rows, so this costs a hash check each
    this.#queue('index.reindex', () => this.#reindexKnown('soon'), 'catalog');
    // embedders that connected before the indexer started are caught up too
    this.#followImages();
    if (embedders.active() !== undefined) { this.#queue('index.backfill', () => this.backfill()); }
    this.#queue('index.sections', () => this.catchUpSections(), 'catalog');
    log.debug('index.started', {});
    return () => {
      for (const stop of stops) { stop(); }
      this.#following = false;
      clearTimeout(this.#retry.timer);
      this.#retry.timer = undefined;
      clearTimeout(this.#soon);
      this.#soon = undefined;
    };
  }

  screenWith(screen: EmbedScreen): () => void {
    this.#screen = screen;
    return () => { if (this.#screen === screen) { this.#screen = undefined; } };
  }

  /**
   * The rows an embedder may embed: those the screen withholds are kept by words alone from now on (their index row in
   * that space, and any vector there, dropped; their full-text entry stays), so a backfill never asks for them again.
   */
  async #screened(rows: readonly IndexEntry[], embedder: Embedder): Promise<IndexEntry[]> {
    const screen = this.#screen;
    if (screen === undefined || rows.length === 0) { return [...rows]; }
    const withheld = await screen(rows, embedder);
    if (withheld.size === 0) { return [...rows]; }
    const { store, log } = this.#options;
    const kept: IndexEntry[] = [];
    const dropped = new Map<string, IndexEntry[]>();
    for (const row of rows) {
      if (!withheld.has(compositeKey(row.kind, row.key))) { kept.push(row); continue; }
      const key = `${row.embedder}\u0000${row.kind}`;
      dropped.set(key, [...(dropped.get(key) ?? []), row]);
    }
    for (const group of dropped.values()) {
      const [first] = group;
      if (first === undefined) { continue; }
      for (const row of group) { await breathe(); await store.table('index').remove({ embedder: row.embedder, kind: row.kind, key: row.key }); }
      await store.vectors.remove(first.embedder, first.kind, group.map((row) => row.key));
    }
    log.info('index.embed.withheld', { embedder: embedder.name, rows: rows.length - kept.length });
    return kept;
  }

  readWith(reader: IndexReader): () => void {
    this.#reader = reader;
    return () => { if (this.#reader === reader) { this.#reader = undefined; } };
  }

  /** The system serving a URI and its root's index policy: the reader's when there is one, else the router's. */
  #route(uri: ResourceUri): ReturnType<IndexReader['route']> {
    const reader = this.#reader?.route(uri);
    if (reader !== undefined) { return reader; }
    const route = this.#options.router.route(uri);
    return route === undefined ? undefined : { system: route.system, index: route.root.index };
  }

  /** A resource's text as it is cut: its primary form through the reader, else the router's raw text. */
  #text(uri: ResourceUri): Promise<PrimaryText> {
    return this.#reader === undefined ? this.#options.router.text(uri) : this.#reader.primary(uri);
  }

  /** Resolves once everything queued so far has run, in both lanes, with the embedding it started. */
  async idle(): Promise<void> {
    await this.#catalog.run(() => Promise.resolve());
    await this.#serial.run(() => Promise.resolve());
    await this.#embedding.run(() => Promise.resolve());
  }

  /**
   * Resolves once every fn, context item and type the catalog changed before this call is in the full-text index (its
   * vector may still be on its way): the catalog lane has run the last change's indexing. A search waits on it, so
   * neither the background lane nor a start-up catch-up with no change behind it is waited for.
   */
  async fresh(): Promise<void> {
    await this.#lastChange;
  }

  async upsert(given: readonly IndexItem[], options: { readonly vectors?: VectorTiming } = {}): Promise<void> {
    const { store, clock, maxText, embedders } = this.#options;
    const document = this.#document();
    const pictures = embedders.images() !== undefined;
    const items = given.flatMap((item) => [item, ...contextSectionItems(item), ...(pictures ? contextImageItems(item) : [])]);
    await this.#dropOldParts(items);
    // what is stored already, read without its text a bounded page at a time: an unchanged item costs a hash
    const known = await this.#stored(document, items);
    /** The rows written now (their words go into the full-text index), and the unchanged ones still to be embedded. */
    const written: IndexEntry[] = [];
    const unembedded: IndexEntry[] = [];
    /** Every row in one of those lists (an item given twice is looked at once). */
    const listed = new Set<IndexEntry>();
    for (const item of items) {
      await breathe();
      const text = item.text.slice(0, maxText);
      const embedText = item.embedText?.slice(0, maxText);
      const hash = itemHash(text, { ...item, ...(embedText === undefined ? {} : { embedText }) });
      const id = compositeKey(item.kind, item.key);
      const existing = known.get(id);
      if (existing?.hash === hash) { if (this.#waiting(existing) && !listed.has(existing)) { listed.add(existing); unembedded.push(existing); } continue; }
      const row = await store.table('index').put({
        kind: item.kind, key: item.key, text, hash, embedder: document, updatedAt: clock(),
        ...(embedText === undefined || embedText === text ? {} : { embedText }),
        ...(item.system === undefined ? {} : { system: item.system }),
        ...(item.parent === undefined ? {} : { parent: item.parent }),
        ...(item.image === undefined ? {} : { image: item.image.source }),
        ...(existing?.vectorHash === undefined ? {} : { vectorHash: existing.vectorHash }),
      });
      known.set(id, row);
      listed.add(row);
      written.push(row);
    }
    const rows = [...written, ...unembedded];
    const fresh = new Set(written);
    // a space being built gets every write too, so it is complete when it is served
    const building = this.#buildingSpace()?.document;
    const built: IndexEntry[] = [];
    if (building !== undefined) {
      for (const row of rows) {
        await breathe();
        const there = await store.table('index').get({ embedder: building, kind: row.kind, key: row.key });
        if (there?.hash === row.hash) { if (row.kind !== 'image' && there.vectorHash !== there.hash) { built.push(there); } continue; }
        // an unchanged row was read without its text: read whole to copy it
        const whole = fresh.has(row) ? row : await store.table('index').get(row);
        if (whole === undefined) { continue; }
        const { vectorHash: _vector, ...bare } = whole;
        const put = await store.table('index').put({ ...bare, embedder: building, ...(there?.vectorHash === undefined ? {} : { vectorHash: there.vectorHash }) });
        if (put.kind !== 'image') { built.push(put); }
      }
    }
    if (rows.length === 0 && built.length === 0) { return; }
    // only what was written: an unchanged row's words are in the full-text index since it was written
    await store.text.upsert(written.filter((r) => !VECTOR_ONLY.has(r.kind)).map((r) => ({ kind: r.kind, key: r.key, text: r.text })));
    const waiting = [...rows.filter((r) => this.#waiting(r)), ...built];
    // in the background the rows wait in the database: one catch-up soon embeds every row written meanwhile together
    // (many small writes become full chunks, as many at once as the embedder's pool takes)
    if (options.vectors === 'background') { if (waiting.length > 0) { this.#catchUpSoon(); } return; }
    // soon: embedded now, beside whatever else is queued, without the caller waiting (a failure retries by backfill)
    if (options.vectors === 'soon') { if (waiting.length > 0) { this.#embed(waiting).catch((error: unknown) => { this.#options.log.warn('index.embed.failed', { items: waiting.length, error: messageOf(error) }); }); } return; }
    await this.#embed(waiting);
  }

  async remove(kind: IndexedKind, keys: readonly string[]): Promise<void> {
    if (keys.length === 0) { return; }
    const { store, embedders } = this.#options;
    const document = this.#document();
    if (kind === 'context') {
      for (const part of CONTEXT_PARTS) {
        await this.remove(part, await this.#keys({ embedder: document, kind: part, parent: { in: keys } }));
      }
    }
    const building = this.#buildingSpace()?.document;
    // a picture's vector is in the image space's table when that is a second space (the last one in use while there is none)
    const table = embedders.images()?.embedder.name ?? this.#imageTable;
    // a bounded batch at a time: the full-text and vector removals are one statement (and transaction) per batch
    for (let at = 0; at < keys.length; at += REMOVE_CHUNK) {
      const chunk = keys.slice(at, at + REMOVE_CHUNK);
      for (const key of chunk) {
        await breathe();
        await store.table('index').remove({ embedder: document, kind, key });
        if (building !== undefined) { await store.table('index').remove({ embedder: building, kind, key }); }
      }
      await breathe();
      await store.text.remove(kind, chunk);
      await store.vectors.remove(document, kind, chunk);
      if (building !== undefined) { await store.vectors.remove(building, kind, chunk); }
      if (kind === 'image' && table !== undefined && table !== document) { await store.vectors.remove(table, kind, chunk); }
    }
  }

  /**
   * The stored rows of items, by `compositeKey`, read without their text (`UNREAD_TEXT`): a bounded page of keys per
   * query, the loop let run between them. What `upsert` compares an item's hash with.
   */
  async #stored(document: QualifiedName, items: readonly IndexItem[]): Promise<Map<string, IndexEntry>> {
    const index = this.#options.store.table('index');
    const byKind = new Map<IndexedKind, Set<string>>();
    for (const item of items) { byKind.set(item.kind, (byKind.get(item.kind) ?? new Set()).add(item.key)); }
    const known = new Map<string, IndexEntry>();
    for (const [kind, keys] of byKind) {
      const all = [...keys];
      for (let at = 0; at < all.length; at += STORED_PAGE) {
        await breathe();
        const chunk = all.slice(at, at + STORED_PAGE);
        const page = await index.find({ where: { embedder: document, kind, key: { in: chunk } }, limit: chunk.length, unread: UNREAD_TEXT });
        for (const row of page.items) { known.set(compositeKey(row.kind, row.key), row); }
      }
    }
    return known;
  }

  /** Whether an index row is stored (counted, never read). */
  async #has(document: QualifiedName, kind: IndexedKind, key: string): Promise<boolean> {
    return (await this.#options.store.table('index').count({ embedder: document, kind, key })) > 0;
  }

  /** The keys of the index rows a where finds, read a page at a time without their text. */
  async #keys(where: Where<IndexEntry>): Promise<string[]> {
    const keys: string[] = [];
    for await (const row of storedRows(this.#options.store.table('index'), { where, unread: UNREAD_TEXT })) { keys.push(row.key); }
    return keys;
  }

  /**
   * Index the parts of every context item that has some not indexed yet (an item indexed by an older hub): its heading
   * sections, when it has headings but its first isn't indexed, and its `contextContent` row (its second vector), read a
   * page at a time; each item is asked of the database by its first section and its content row.
   */
  async catchUpSections(): Promise<void> {
    const { store } = this.#options;
    const document = this.#document();
    const missing: IndexItem[] = [];
    for await (const record of storedRows(store.table('context'))) {
      await breathe();
      const items = contextIndexItems(record.name, record.decl, record.system);
      const first = items.flatMap((item) => contextSectionItems(item))[0];
      const noSections = first !== undefined && !(await this.#has(document, 'contextSection', first.key));
      const noContent = !(await this.#has(document, 'contextContent', record.name));
      if (noSections || noContent) { missing.push(...items); }
      if (missing.length >= SECTION_CATCH_UP) { await this.upsert(missing.splice(0), { vectors: 'background' }); }
    }
    if (missing.length > 0) { await this.upsert(missing, { vectors: 'background' }); }
  }

  /**
   * Index the pictures there are but aren't indexed yet, once an image space is set up: the images context items show,
   * and image resources indexed before (a resource indexed after is caught by `resource`). Read a page at a time; each
   * picture is asked of the database by its key.
   */
  async catchUpImages(): Promise<void> {
    const { store, embedders } = this.#options;
    const document = this.#document();
    if (embedders.images() === undefined) { return; }
    const missing: IndexItem[] = [];
    const add = async (item: IndexItem): Promise<void> => {
      if (!(await this.#has(document, 'image', item.key))) { missing.push(item); }
      if (missing.length >= SECTION_CATCH_UP) { await this.upsert(missing.splice(0), { vectors: 'background' }); }
    };
    for await (const record of storedRows(store.table('context'))) {
      for (const item of contextImageItems({ kind: 'context', key: record.name, text: contextText(record.name, record.decl), system: record.system })) { await add(item); }
    }
    for await (const record of storedRows(store.table('resources'))) {
      if (record.indexedVersion !== undefined && isPicture(record.stat)) { await add(resourceImageItem(record.stat, record.system)); }
    }
    if (missing.length > 0) { await this.upsert(missing, { vectors: 'background' }); }
  }

  /**
   * Drop the parts (sections, pictures) a context item being upserted no longer has (found by their parent, in the
   * database).
   */
  async #dropOldParts(items: readonly IndexItem[]): Promise<void> {
    const document = this.#document();
    const contexts = items.filter((item) => item.kind === 'context').map((item) => item.key);
    if (contexts.length === 0) { return; }
    for (const part of CONTEXT_PARTS) {
      const kept = new Set(items.filter((item) => item.kind === part).map((item) => item.key));
      const parts = await this.#keys({ embedder: document, kind: part, parent: { in: contexts } });
      await this.remove(part, parts.filter((key) => !kept.has(key)));
    }
  }

  /**
   * The `vectorHash` a row has once embedded where it belongs now: its hash (text), or its hash in the image space in
   * use (a picture); undefined for a picture while there is no image space (it isn't embedded).
   */
  #target(row: Pick<IndexEntry, 'kind' | 'hash'>): string | undefined {
    if (row.kind !== 'image') { return row.hash; }
    const space = this.#options.embedders.images();
    return space === undefined ? undefined : imageVectorHash(row.hash, space.embedder.name);
  }

  /** Whether a row waits to be embedded (in the image space, for a picture). */
  #waiting(row: Pick<IndexEntry, 'kind' | 'hash' | 'vectorHash'>): boolean {
    const target = this.#target(row);
    return target !== undefined && row.vectorHash !== target;
  }

  /**
   * Follow the image space: when it moves to another table, the old one's picture vectors are dropped (rows keep their
   * captions) and the pictures are caught up and embedded in the new one. While there is none (its system went away,
   * or the setting is off) the vectors stay where they are: search finds pictures by their captions alone then, and the
   * same space coming back (its system reconnecting) needs nothing embedded again. `#imageTable` is the last space in use.
   */
  #followImages(): void {
    const table = this.#options.embedders.images()?.embedder.name;
    const wasLive = this.#imagesLive;
    this.#imagesLive = table !== undefined;
    // the same space still in use: nothing moved (the embedders changed for another reason)
    if (table === undefined || (wasLive && table === this.#imageTable)) { return; }
    const old = this.#imageTable;
    this.#imageTable = table;
    this.#queue('index.images', async () => {
      if (old !== undefined && old !== table) { await this.#dropImageVectors(old); }
      await this.catchUpImages();
      await this.backfill();
    });
  }

  /** Remove every picture's vector from a table (an image space no longer in use), read from the database a page at a time. */
  async #dropImageVectors(table: QualifiedName): Promise<void> {
    const { store, log } = this.#options;
    const keys = await this.#keys({ embedder: this.#document(), kind: 'image' });
    for (let at = 0; at < keys.length; at += REMOVE_CHUNK) {
      await breathe();
      await store.vectors.remove(table, 'image', keys.slice(at, at + REMOVE_CHUNK));
    }
    log.info('index.images.moved', { from: table, pictures: keys.length });
  }

  /**
   * Re-index every system the catalog knows: the hub's own and each one installed. A catalog change made before the
   * indexer followed the bus reached no one, so without this the hub's fns (imported at boot) were never found by words.
   */
  reindexKnown(): Promise<void> {
    return this.#reindexKnown('wait');
  }

  async #reindexKnown(vectors: VectorTiming): Promise<void> {
    const systems = new Set<string>([HUB_SYSTEM, ...(await allRows(this.#options.store.table('systems'))).map((row) => row.name)]);
    for (const system of systems) { await this.#reindexSystem(SystemName.parse(system), vectors); }
  }

  reindexSystem(system: SystemName): Promise<void> {
    return this.#reindexSystem(system, 'wait');
  }

  async #reindexSystem(system: SystemName, vectors: VectorTiming): Promise<void> {
    const { store, catalog } = this.#options;
    const document = this.#document();
    const items: IndexItem[] = [
      ...(await catalog.fns({ system })).map((fn) => fnItem(fn.name, fn.decl, system)),
      ...(await allRows(store.table('context'), { where: { system } })).flatMap((c) => contextIndexItems(c.name, c.decl, system)),
      ...(await allRows(store.table('types'), { where: { system } })).map((t): IndexItem => ({ kind: 'type', key: t.name, text: typeText(t), system })),
    ];
    await this.upsert(items, { vectors });
    const current = new Set(items.map((i) => compositeKey(i.kind, i.key)));
    for (const kind of CONTRACT_KINDS) {
      // the system's rows of this kind, keys alone (the text is never read): those no longer in its contract go
      const stale = (await this.#keys({ embedder: document, system, kind })).filter((key) => !current.has(compositeKey(kind, key)));
      await this.remove(kind, stale);
    }
  }

  async resource(uri: ResourceUri): Promise<SectionDiff | undefined> {
    const { store, sectioning, clock, log } = this.#options;
    const route = this.#route(uri);
    if (route === undefined || !await this.#offered(route.system, uri)) { return undefined; }
    const read = await this.#text(uri);
    const { stat, text, links } = read;
    const record = await store.table('resources').get(uri);
    if (record?.indexedVersion === stat.version) { return undefined; }
    const sectioner = await sectioning.choose(stat, route.system, read.form);
    const sections = await sectioning.cut(sectioner, uri, { text, stat, ...(read.form === undefined ? {} : { form: read.form }), ...(read.version === undefined ? {} : { version: read.version }) });
    const before = record?.indexedVersion === undefined ? [] : await allRows(store.table('sections'), { where: { uri, version: record.indexedVersion } });
    const old = new Map(before.map((row) => [row.key, row]));
    const rows: SectionRow[] = sections.map((s) => ({ ...s, uri, version: stat.version, hash: sha256Hex(text.slice(s.start, s.end)) }));
    const diff: SectionDiff = { uri, from: record?.indexedVersion ?? '', to: stat.version, added: [], changed: [], removed: [] };
    for (const row of rows) {
      const prior = old.get(row.key);
      if (prior === undefined) { diff.added.push(row.key); } else if (prior.hash !== row.hash) { diff.changed.push(row.key); }
      old.delete(row.key);
    }
    diff.removed.push(...old.keys());
    await store.tx(async (tx) => {
      for (const row of before) { await tx.table('sections').remove(row); }
      for (const row of rows) { await tx.table('sections').put(row); }
      // the resources module may have written the record's raw content and forms meanwhile: keep them
      const latest = await tx.table('resources').get(uri);
      await tx.table('resources').put({ ...latest, uri, system: route.system, stat, links, indexedVersion: stat.version, sectioner, seenAt: clock() });
    });
    await this.upsert(rows.filter((r) => diff.added.includes(r.key) || diff.changed.includes(r.key) || record?.indexedVersion === undefined).map((r) => ({
      kind: 'section', key: sectionIndexKey(uri, r.key), system: route.system,
      text: r.embedText ?? `${stat.name}${r.path.length > 0 ? ` > ${r.path.join(' > ')}` : ''}\n\n${text.slice(r.start, r.end)}`,
    })));
    // a picture is embedded in the image space too, captioned by its description when one was made
    if (isPicture(stat) && this.#options.embedders.images() !== undefined) { await this.upsert([resourceImageItem(stat, route.system, read.form === 'description' ? text : undefined)]); }
    await this.remove('section', diff.removed.map((key) => sectionIndexKey(uri, key)));
    log.info('index.resource', { uri, sectioner, form: read.form, added: diff.added.length, changed: diff.changed.length, removed: diff.removed.length });
    if (record?.indexedVersion !== undefined && (diff.changed.length > 0 || diff.removed.length > 0)) { await this.#reader?.sectioned(diff); }
    return diff;
  }

  /**
   * Embed everything stored while no embedder was connected, whose vector was dropped when the size changed, or (a
   * picture) not yet embedded in the image space in use.
   */
  async backfill(): Promise<void> {
    const { embedders } = this.#options;
    const document = this.#document();
    const active = embedders.active();
    const building = embedders.building?.();
    if (active === undefined && embedders.images() === undefined && building === undefined) { return; }
    if (active !== undefined) { await this.#sized(active.document.dimensions); }
    // the database finds what waits, a page at a time: text whose vector isn't of its hash, and pictures not embedded in
    // the space in use; a failed page stops the backfill (the embed backs off and tries again later)
    const space = embedders.images();
    if (active !== undefined && !(await this.#embedWaiting({ embedder: document, kind: { in: TEXT_KINDS }, vectorHash: { differsFrom: 'hash' } }))) { return; }
    if (space !== undefined && !(await this.#embedWaiting({ embedder: document, kind: 'image', vectorHash: { differsFrom: 'hash', prefix: imageVectorPrefix(space.embedder.name) } }))) { return; }
    if (building !== undefined && building.space.document !== document) {
      await this.#seed(building.space.document);
      await this.#sized(building.document.dimensions, building.space.document);
      if (!(await this.#embedWaiting({ embedder: building.space.document, kind: { in: TEXT_KINDS }, vectorHash: { differsFrom: 'hash' } }))) { return; }
    }
    if (building !== undefined) { await this.#promoteWhenBuilt(building.space.document); }
  }

  /** Embed the rows a where finds, a page at a time (read without their text); false once a page failed. */
  async #embedWaiting(where: Where<IndexEntry>): Promise<boolean> {
    const index = this.#options.store.table('index');
    let cursor: string | undefined;
    do {
      const page = await index.find({ where, limit: BACKFILL_PAGE, unread: UNREAD_TEXT, ...(cursor === undefined ? {} : { cursor }) });
      if (page.items.length > 0 && !(await this.#embed(page.items))) { return false; }
      cursor = page.cursor;
    } while (cursor !== undefined);
    return true;
  }

  /**
   * Follow the space being built: one given up (the admin chose the served one again, or a third) has its rows and
   * vectors dropped; a new one is copied from the served space and embedded in the background.
   */
  #followBuild(): void {
    const space = this.#buildingSpace()?.document;
    const old = this.#lastBuilding;
    if (space === old) { return; }
    this.#lastBuilding = space;
    this.#buildStarted = space === undefined ? undefined : this.#options.clock();
    if (old !== undefined && old !== this.#document()) { this.#queue('index.build.dropped', () => this.#dropSpace(old)); }
    if (space !== undefined) { this.#options.log.info('index.build.started', { space, from: this.#document() }); }
  }

  /** Copy every row of the served space into a space being built, without vectors (once per space in this process; rows already there stay). */
  async #seed(space: QualifiedName): Promise<void> {
    if (this.#seeded.has(space)) { return; }
    const { store } = this.#options;
    let copied = 0;
    for await (const thin of storedRows(store.table('index'), { where: { embedder: this.#document() }, unread: UNREAD_TEXT })) {
      await breathe();
      const there = await store.table('index').get({ embedder: space, kind: thin.kind, key: thin.key });
      if (there?.hash === thin.hash) { continue; }
      // read without its text to compare; read whole to copy
      const row = await store.table('index').get(thin);
      if (row === undefined) { continue; }
      const { vectorHash: _vector, ...bare } = row;
      await store.table('index').put({ ...bare, embedder: space });
      copied += 1;
    }
    this.#seeded.add(space);
    this.#options.log.info('index.build.seeded', { space, copied });
  }

  /** Serve the space being built once no text row waits there, and drop the old space. */
  async #promoteWhenBuilt(space: QualifiedName): Promise<void> {
    const { embedders, log } = this.#options;
    if (!this.#seeded.has(space) || this.#buildingSpace()?.document !== space) { return; }
    const { items, pending } = await this.#counts(space);
    if (pending > 0) { return; }
    const old = this.#document();
    await embedders.promote?.();
    if (this.#document() !== space) { return; }
    const started = this.#buildStarted;
    this.#lastBuilding = undefined;
    this.#buildStarted = undefined;
    log.info('index.build.done', { space, items, from: old });
    this.#options.bus.publish('index.rebuilt', { space, items, ms: started === undefined ? 0 : Math.max(0, this.#options.clock() - started) });
    await this.#dropSpace(old);
  }

  /** Drop every row of a space and its vectors (a space no longer served or built), a page at a time. */
  async #dropSpace(space: QualifiedName): Promise<void> {
    const { store, log } = this.#options;
    if (space === this.#document() || space === this.#buildingSpace()?.document) { return; }
    const byKind = new Map<IndexedKind, string[]>();
    for await (const row of storedRows(store.table('index'), { where: { embedder: space }, unread: UNREAD_TEXT })) {
      const keys = byKind.get(row.kind);
      if (keys === undefined) { byKind.set(row.kind, [row.key]); } else { keys.push(row.key); }
    }
    let dropped = 0;
    for (const [kind, keys] of byKind) {
      for (const key of keys) { await breathe(); await store.table('index').remove({ embedder: space, kind, key }); }
      for (let at = 0; at < keys.length; at += REMOVE_CHUNK) { await breathe(); await store.vectors.remove(space, kind, keys.slice(at, at + REMOVE_CHUNK)); }
      dropped += keys.length;
    }
    this.#seeded.delete(space);
    log.info('index.space.dropped', { space, rows: dropped });
  }

  /**
   * Size a space's vector table (the served one unless named) by its document embedder's declared dimensions (the one
   * source of the size). When they changed, the old vectors were dropped: every item is marked unembedded, and a
   * backfill embeds them again.
   */
  async #sized(dimensions: number, space: QualifiedName = this.#document()): Promise<void> {
    const { store, log } = this.#options;
    if (!(await store.vectors.ensure(space, dimensions))) { return; }
    log.warn('index.vectors.resized', { embedder: space, dimensions });
    await this.#unembed({ embedder: space, vectorHash: { exists: true } });
    this.#queue('index.backfill', () => this.backfill());
  }

  /**
   * Embed rows, a bounded chunk at a time (`chunk`, `FNLOOM_INDEX_EMBED_BATCH`, halved after a failure): the served
   * space's text with its document embedder, if it is connected, its pictures with the image space's, if there is one,
   * and a space being built's text with its own document embedder. Chunks run as many at once as the embedder's pool
   * takes, and are saved in the order they were sent (and their rows marked embedded) as they land. Embedding runs one
   * call of this at a time, so a catch-up and the upserts beside it never flood the embedder, and a row embedded or
   * changed meanwhile is skipped. A row given a vector of the wrong size, or a picture that can't be read, is left out.
   * A failure keeps the chunks already saved, leaves the rest (the next backfill starts from the first unsaved row),
   * and backs off.
   */
  /** Mark the rows a where finds unembedded (their vectors were dropped): one statement, no row read. */
  async #unembed(where: Where<IndexEntry>): Promise<void> {
    await this.#options.store.table('index').updateWhere(where, { vectorHash: undefined });
  }

  #embed(rows: readonly IndexEntry[]): Promise<boolean> {
    return this.#embedding.run(() => this.#embedNow(rows));
  }

  async #embedNow(rows: readonly IndexEntry[]): Promise<boolean> {
    const { embedders, log } = this.#options;
    const document = this.#document();
    const active = embedders.active();
    const space = embedders.images();
    const building = embedders.building?.();
    const served = rows.filter((row) => row.embedder === document);
    const texts = active === undefined ? [] : await this.#screened(served.filter((row) => row.kind !== 'image'), active.document);
    const pictures = space === undefined ? [] : served.filter((row) => row.kind === 'image');
    const built = building === undefined || building.space.document === document ? [] : await this.#screened(rows.filter((row) => row.embedder === building.space.document && row.kind !== 'image'), building.document);
    if (texts.length + pictures.length + built.length === 0) { return true; }
    const progress = { done: 0 };
    this.#embeddingNow = true;
    try {
      if (active !== undefined && texts.length > 0) {
        await this.#sized(active.document.dimensions);
        await this.#embedInto(texts, active.document, document, (row) => Promise.resolve(row.embedText ?? row.text), progress);
      }
      if (space !== undefined && pictures.length > 0) {
        await this.#sizedImages(space);
        await this.#embedInto(pictures, space.embedder, space.embedder.name, (row) => this.#picture(row), progress);
      }
      if (building !== undefined && built.length > 0) {
        await this.#sized(building.document.dimensions, building.space.document);
        await this.#embedInto(built, building.document, building.space.document, (row) => Promise.resolve(row.embedText ?? row.text), progress);
      }
      this.#retry.wait = this.#options.retry.first;
      this.#chunk = this.#options.chunk;
      return true;
    } catch (error) {
      const chunk = this.#chunk;
      this.#chunk = Math.max(1, Math.floor(chunk / 2));
      this.#lastError = { at: this.#options.clock(), message: messageOf(error) };
      log.warn('index.embed.failed', { items: texts.length + pictures.length + built.length - progress.done, saved: progress.done, chunk, next: this.#chunk, error: messageOf(error) });
      this.#tryAgainLater();
      return false;
    } finally {
      this.#embeddingNow = false;
    }
  }

  /** The context items rows are (or are parts of), by name: whose spend embedding them is. */
  async #contextOwners(rows: readonly IndexEntry[]): Promise<Map<string, ContextRecord>> {
    const names = new Set<QualifiedName>();
    for (const row of rows) {
      const name = row.kind === 'context' ? row.key : CONTEXT_PART_KINDS.has(row.kind) ? row.parent : undefined;
      const parsed = QualifiedName.safeParse(name);
      if (parsed.success) names.add(parsed.data);
    }
    const records = await Promise.all([...names].map((name) => this.#options.store.table('context').get(name)));
    return new Map(records.filter((record) => record !== undefined).map((record) => [record.name, record]));
  }

  /**
   * Embed rows with one embedder into one vector table, a chunk at a time, each row's input read by `input`: as many
   * chunks at once as the embedder runs (`parallel`, a pool's slots), saved strictly in the order they were sent, each
   * row only while its hash is still the one embedded (a newer version is never overwritten by an older embedding).
   */
  async #embedInto(
    rows: readonly IndexEntry[], embedder: Embedder, table: QualifiedName, input: (row: IndexEntry) => Promise<EmbedInput | undefined>, progress: { done: number },
  ): Promise<void> {
    const { store, batcher, log } = this.#options;
    const { name, dimensions } = embedder;
    const chunk = this.#chunk;
    const parallel = Math.max(1, embedder.parallel?.() ?? 1);
    /** Read a chunk's rows and send them; resolves with the rows and their vectors. */
    const send = async (at: number): Promise<{ at: number; read: Array<{ row: IndexEntry; input: EmbedInput }>; vectors: Array<number[] | undefined> }> => {
      const part = (await Promise.all(rows.slice(at, at + chunk).map((r) => store.table('index').get(r))))
        .filter((r): r is IndexEntry => r !== undefined && this.#waiting(r));
      const read = (await Promise.all(part.map(async (row) => ({ row, input: await input(row) }))))
        .filter((entry): entry is { row: IndexEntry; input: EmbedInput } => entry.input !== undefined);
      if (read.length === 0) { return { at, read, vectors: [] }; }
      // equal text inputs are embedded once (a context item without a question: its two vectors are one)
      const unique = new Map<string, number>();
      const inputs: EmbedInput[] = [];
      // a context item's (or its part's) input is its group's spend (`core/context-costs.ts`)
      const owners = await this.#contextOwners(read.map(({ row }) => row));
      const shares: Array<AttributionShare | undefined> = [];
      const slot = read.map(({ row, input: one }) => {
        const record = owners.get(row.kind === 'context' ? row.key : row.parent ?? '');
        const share = record === undefined ? undefined : itemShare(record, typeof one === 'string' ? one.length : 1);
        if (typeof one !== 'string') { inputs.push(one); shares.push(share); return inputs.length - 1; }
        const seen = unique.get(one);
        if (seen !== undefined) { return seen; }
        inputs.push(one);
        shares.push(share);
        unique.set(one, inputs.length - 1);
        return inputs.length - 1;
      });
      const embedded = await batcher.embed(name, inputs, 'background', 'document', shares);
      return { at, read, vectors: slot.map((i) => embedded[i]) };
    };
    const save = async ({ at, read, vectors }: Awaited<ReturnType<typeof send>>): Promise<void> => {
      if (read.length > 0) {
        const good: Array<{ row: IndexEntry; vector: number[] }> = [];
        for (const [i, { row }] of read.entries()) {
          const vector = vectors[i];
          if (vector?.length !== dimensions) { log.warn('index.embed.bad-vector', { embedder: name, kind: row.kind, key: row.key, dimensions, got: vector?.length ?? 0 }); continue; }
          // changed since it was read: the newer text is embedded on its own, never overwritten by this one
          if ((await store.table('index').get(row))?.hash !== row.hash) { continue; }
          good.push({ row, vector });
        }
        await store.vectors.upsert(table, good.map(({ row, vector }) => ({ kind: row.kind, key: row.key, vector })));
        await store.tx(async (tx) => { for (const { row } of good) { await tx.table('index').update(row, { vectorHash: this.#target(row) }); } });
        await nextTurn();
      }
      progress.done += Math.min(chunk, rows.length - at);
    };
    // a window of chunks in flight; each is saved once every chunk sent before it is saved
    const inFlight: Array<ReturnType<typeof send>> = [];
    let next = 0;
    try {
      while (next < rows.length || inFlight.length > 0) {
        while (next < rows.length && inFlight.length < parallel) { inFlight.push(send(next)); next += chunk; }
        const first = inFlight.shift();
        if (first === undefined) { break; }
        await save(await first);
      }
    } finally {
      // chunks still out when one failed are let go: their rows stay waiting for the next backfill
      for (const left of inFlight) { left.catch(() => undefined); }
    }
  }

  /**
   * Size the image space's table by its embedder's dimensions: the text space's sizing when it is shared, else its own
   * table, whose pictures are marked unembedded (and embedded again) when the size changed.
   */
  async #sizedImages(space: ImageSpace): Promise<void> {
    const { store, log } = this.#options;
    const document = this.#document();
    if (space.shared) { await this.#sized(space.embedder.dimensions); return; }
    if (!(await store.vectors.ensure(space.embedder.name, space.embedder.dimensions))) { return; }
    log.warn('index.vectors.resized', { embedder: space.embedder.name, dimensions: space.embedder.dimensions });
    await this.#unembed({ embedder: document, kind: 'image', vectorHash: { exists: true } });
    this.#queue('index.backfill', () => this.backfill());
  }

  /**
   * A picture as the image space embeds it: an http(s) URL as it is, a resource's bytes (through the reader) as a data
   * URL; undefined (left out, with a warning) when it can't be read or is over `maxPicture`.
   */
  async #picture(row: IndexEntry): Promise<EmbedInput | undefined> {
    const { log, maxPicture = MAX_PICTURE_BYTES } = this.#options;
    const source = row.image;
    if (source === undefined) { return undefined; }
    if (/^https?:\/\//i.test(source)) { return { image: source }; }
    try {
      const uri = ResourceUri.safeParse(source);
      const picture = uri.success ? await this.#reader?.picture?.(uri.data) : undefined;
      if (picture === undefined) { log.warn('index.embed.no-picture', { key: row.key }); return undefined; }
      if (picture.bytes.length > maxPicture) { log.warn('index.embed.picture-too-large', { key: row.key, bytes: picture.bytes.length, most: maxPicture }); return undefined; }
      return { image: `data:${picture.mime};base64,${Buffer.from(picture.bytes).toString('base64')}`, mimeType: picture.mime };
    } catch (error) {
      log.warn('index.embed.no-picture', { key: row.key, error: messageOf(error) });
      return undefined;
    }
  }

  /** A catch-up of every waiting row, once, a moment from now (writes meanwhile join it). */
  #catchUpSoon(): void {
    if (this.#soon !== undefined) { return; }
    this.#soon = setTimeout(() => {
      this.#soon = undefined;
      this.#queue('index.backfill', () => this.backfill());
    }, CATCH_UP_WAIT);
    this.#soon.unref();
  }

  /** Backfill again after a wait, once (a wait already set stands); each failure doubles the next wait, up to the most. */
  #tryAgainLater(): void {
    if (!this.#following || this.#retry.timer !== undefined) { return; }
    const { wait } = this.#retry;
    this.#retry.wait = Math.min(this.#options.retry.most, wait * 2);
    this.#retry.timer = setTimeout(() => {
      this.#retry.timer = undefined;
      this.#queue('index.backfill', () => this.backfill());
    }, wait);
    this.#retry.timer.unref();
  }

  /**
   * Walk a root and index every resource whose version isn't the one indexed (a root that indexes everything, on
   * connect: files changed while the hub was away are caught up). Returns how many it indexed.
   */
  async crawl(root: ResourceUri): Promise<number> {
    const { router, store, log, maxCrawl } = this.#options;
    const folders: ResourceUri[] = [root];
    let seen = 0;
    let indexed = 0;
    while (folders.length > 0 && seen < maxCrawl) {
      const folder = folders.shift();
      if (folder === undefined) { break; }
      let cursor: string | undefined;
      do {
        const page = await router.list(folder, cursor);
        for (const stat of page.items) {
          seen += 1;
          if (stat.type === 'folder') { folders.push(stat.uri); continue; }
          if ((await store.table('resources').get(stat.uri))?.indexedVersion === stat.version) { continue; }
          try {
            if (await this.resource(stat.uri) !== undefined) { indexed += 1; }
          } catch (error) {
            log.warn('index.crawl.skipped', { uri: stat.uri, error: messageOf(error) });
          }
        }
        cursor = page.cursor;
      } while (cursor !== undefined && seen < maxCrawl);
    }
    log.info('index.crawled', { root, seen, indexed, capped: seen >= maxCrawl });
    return indexed;
  }

  /** A changed resource: re-section it when its root indexes everything, or it was indexed before (on read). */
  async #follow(uri: ResourceUri): Promise<void> {
    const route = this.#route(uri);
    if (route === undefined || route.index === 'none') { return; }
    if (route.index === 'on-read' && (await this.#options.store.table('resources').get(uri)) === undefined) { return; }
    await this.resource(uri);
  }

  /**
   * Whether a system's resource may be indexed (build 7): not while its system is installed and not yet live, nor
   * under a root an admin switched off (`itemSwitches` rows of section `roots`, named by the root's URI).
   */
  async #offered(system: SystemName, uri: ResourceUri): Promise<boolean> {
    const { store } = this.#options;
    if ((await store.table('systems').get(system))?.stage === 'installed') { return false; }
    const off = await allRows(store.table('itemSwitches'), { where: { system, section: 'roots' } });
    return !off.some((row) => underRoot(uri, row.name));
  }

  /** A removed resource: drop its sections and their index entries. */
  async #drop(uri: ResourceUri): Promise<void> {
    const { store } = this.#options;
    const record = await store.table('resources').get(uri);
    if (record === undefined) { return; }
    const rows = record.indexedVersion === undefined ? [] : await allRows(store.table('sections'), { where: { uri, version: record.indexedVersion } });
    for (const row of rows) { await store.table('sections').remove(row); }
    await this.remove('section', rows.map((r) => sectionIndexKey(uri, r.key)));
    await this.remove('image', [uri]);
    await store.table('fileUses').removeWhere({ uri });
    await store.table('resources').remove(uri);
  }

  /** Queue a task in a lane; the promise settles (never rejects) once it has run. */
  #run(key: string, task: () => Promise<unknown>, lane: 'catalog' | 'background'): Promise<void> {
    // named, so a hold of the hub's loop while it runs says which indexing it was
    return (lane === 'catalog' ? this.#catalog : this.#serial).run(() => during(key, task)).then(() => undefined, (error: unknown) => { this.#options.log.warn(`${key}.failed`, { error: messageOf(error) }); });
  }

  /** Queue a task in a lane (the background one unless said). */
  #queue(key: string, task: () => Promise<unknown>, lane: 'catalog' | 'background' = 'background'): void {
    void this.#run(key, task, lane);
  }

  /** Queue the indexing of a catalog change in the catalog lane: `fresh` waits for it. */
  #change(key: string, task: () => Promise<unknown>): void {
    this.#lastChange = this.#run(key, task, 'catalog');
  }
}
