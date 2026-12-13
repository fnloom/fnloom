/**
 * Events in the hub's index (piece 7 of the events plan): searchable by words always, by meaning where declared.
 *
 * - **Text.** Every stored event (test events aside) goes in the full-text index as it is stored (`service.onStored`):
 *   its title, its name's words, its system's title and the payload fields its type declares in `search.text`, keyed
 *   `event#<audience owner>#<id>` (`eventIndexKey`).
 * - **Vectors.** Only events of types that declare `search.embed`, and that the admin leaves embedded (the type's
 *   `embed` setting), are given to the indexer for a vector, in the background lane: behind every chat query and other
 *   chat-time work, in small chunks, waiting (never failing) while a budget pauses embedding. The rest are words only.
 * - **Personal events** (`sensitivity: 'personal'`: someone's mail, calendar, files) are embedded only by a local
 *   embedder (one the `ollama` system serves), unless the admin ticks "Embed personal events with a cloud embedder"
 *   (`embedPersonalInCloud`). Judged when the event is stored and again by the indexer's screen just before every
 *   embedding (`screen`), so a later switch to a cloud embedder, or a new space being built with one, leaves them to
 *   words alone.
 * - **Removal.** The retention sweep hands over the events it deletes (`removed`): their text, index rows and vectors go.
 * - **Search** (`search`): best first by words and meaning fused by reciprocal rank, or newest first without words,
 *   narrowed by names or patterns, systems, subject, actor and a time range, and kept to what the asker may see now
 *   (the audience judge, as every other path). For a person who isn't an admin their own events (the key prefix) are
 *   asked apart too, so other people's events never crowd them out.
 * - **Event types** are indexed like fns (`eventTypeText`, kind `eventType`, embedded in the background), so the
 *   catalog fn finds a type by what it means ("an email comes in"). They are not fns: never offered as tools.
 */
import type { Logger } from '@ayepi/log';
import {
  EVENT_PAGE, compositeKey, eventIdOfKey, eventIndexKey, matchesEventPattern, payloadValue, splitName,
  type EventRecord, type EventSearchHit, type EventSearchQuery, type EventTypeRecord, type EventsHubSettings, type IndexEntry, type QualifiedName, type SearchMatchedBy, type SystemName,
} from '@fnloom/core';
import { Serial } from '../catalog/serial.ts';
import type { Embedder, Embedders, Indexer, Search } from '../index/index.ts';
import type { HubStore, Where } from '../store/index.ts';
import { logItem, withheldFrom } from './admin.ts';
import { AudienceJudge, type EventViewer } from './audience.ts';
import type { EventCatalog } from './catalog.ts';

/** What the event index reads and writes. */
export interface EventIndexDeps {
  readonly store: HubStore;
  readonly log: Pick<Logger, 'info' | 'warn' | 'debug'>;
  readonly catalog: Pick<EventCatalog, 'get' | 'list'>;
  readonly indexer: () => Pick<Indexer, 'upsert' | 'remove'>;
  readonly search: () => Pick<Search, 'search'>;
  readonly embedders: () => Pick<Embedders, 'active'>;
  /** The hub's events settings now (`readEventsSettings`). */
  readonly settings: () => Promise<Pick<EventsHubSettings, 'embedPersonalInCloud'>>;
  /** A system's title for the text, when it has one other than its name. */
  readonly systemTitle?: (system: SystemName) => Promise<string | undefined>;
}

/** How long stored events gather before they are indexed together (ms). */
const GATHER = 50;
/** The most events indexed in one go. */
const BATCH = 200;
/** Reciprocal rank fusion's constant. */
const RRF = 60;
/** How many candidates a search asks of each index per hit it gives. */
const OVERFETCH = 8;
/** The most candidates asked of an index. */
const POOL_MAX = 500;
/**
 * The least similarity an event found by meaning alone needs (the nearest vectors are always some distance away, so
 * without it an unrelated event would come back for any words).
 */
export const EVENT_MEANING_FIT = 0.35;

/** Whether an embedder runs on this hub's own machines (an `ollama`-served one), so personal text never leaves. */
export function isLocalEmbedder(name: QualifiedName): boolean {
  return splitName(name).system === 'ollama';
}

/** The words of an event name: `tasks/task.state_changed` → `tasks task state changed`, `Task.created` → `Task created`. */
export function nameWords(name: string): string {
  return name.replace(/[/._-]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').trim();
}

/** One payload value as text: a text, a number, or a list of them; nothing for anything else. */
function valueText(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    const parts = value.map(valueText).filter((part): part is string => part !== undefined && part !== '');
    return parts.length === 0 ? undefined : parts.join(', ');
  }
  return undefined;
}

/**
 * An event's indexed text: its title, its name's words, its system's title, then the declared search fields' values
 * (untrusted ones as plain text: words and vectors carry no instructions). A summary-kept event has no payload.
 */
export function eventText(record: Pick<EventRecord, 'title' | 'name' | 'payload'>, type: Pick<EventTypeRecord, 'decl'> | undefined, systemTitle?: string): string {
  const fields = (type?.decl.search?.text ?? []).flatMap((field) => {
    const text = record.payload === undefined ? undefined : valueText(payloadValue(record.payload, field));
    return text === undefined || text === '' ? [] : [text];
  });
  return [record.title, nameWords(record.name), systemTitle, ...fields].filter((line) => line !== undefined && line !== '').join('\n');
}

/** An event type's indexed text, as a fn's is: its name, what it is, its title and its payload's fields. */
export function eventTypeText(type: Pick<EventTypeRecord, 'name' | 'decl'>): string {
  const props = (type.decl.payload as { props?: Record<string, { docs?: string }> }).props ?? {}; // eslint-disable-line @typescript-eslint/consistent-type-assertions -- an obj type's props as the wire has them
  const fields = Object.entries(props).map(([name, prop]) => (prop.docs === undefined ? name : `${name} (${prop.docs})`));
  return [
    `${type.name} (${nameWords(splitName(type.name).local)}): ${type.decl.description}`,
    `Title: ${type.decl.title}`,
    fields.length === 0 ? undefined : `Fields: ${fields.join(', ')}`,
    type.decl.family === undefined ? undefined : `Family: ${type.decl.family}`,
  ].filter((line) => line !== undefined).join('\n');
}

/** Whether a type's events get vectors: it declares `search.embed`, and the admin leaves it embedded. */
export function typeEmbeds(type: Pick<EventTypeRecord, 'decl' | 'embed'> | undefined): boolean {
  return type?.decl.search?.embed === true && type.embed;
}

/** Whether a personal event may go to this embedder (absent: none connected yet; the screen judges when one is). */
export function personalMayEmbed(embedder: QualifiedName | undefined, settings: Pick<EventsHubSettings, 'embedPersonalInCloud'>): boolean {
  return settings.embedPersonalInCloud || embedder === undefined || isLocalEmbedder(embedder);
}

/** Events in the hub's index: kept current, screened before embedding, dropped with retention, searched by audience. */
export class EventIndex {
  readonly #deps: EventIndexDeps;
  readonly #serial = new Serial();
  readonly #waiting: EventRecord[] = [];
  #timer: NodeJS.Timeout | undefined;
  /** System titles read lately. */
  readonly #titles = new Map<string, Promise<string | undefined>>();

  constructor(deps: EventIndexDeps) {
    this.#deps = deps;
  }

  /** Hear a stored event (`service.onStored`): it is indexed a moment later, with the ones stored meanwhile. */
  stored(record: EventRecord): void {
    if (record.test === true) return;
    this.#waiting.push(record);
    if (this.#waiting.length >= BATCH) { this.#flushSoon(0); return; }
    this.#flushSoon(GATHER);
  }

  #flushSoon(wait: number): void {
    if (this.#timer !== undefined) { if (wait > 0) return; clearTimeout(this.#timer); }
    this.#timer = setTimeout(() => { this.#timer = undefined; void this.flush(); }, wait);
    this.#timer.unref();
  }

  /** Index what is waiting now; resolves once it (and anything queued before it) is in the index. */
  flush(): Promise<void> {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const batch = this.#waiting.splice(0);
    return this.#serial.run(async () => {
      for (let at = 0; at < batch.length; at += BATCH) {
        try {
          await this.index(batch.slice(at, at + BATCH));
        } catch (error) {
          this.#deps.log.warn('events.index.failed', { events: batch.length, error: error instanceof Error ? error.message : String(error) });
        }
      }
    });
  }

  /** Index some stored events now: words for all, vectors for those that may have one. */
  async index(records: readonly EventRecord[]): Promise<void> {
    if (records.length === 0) return;
    const settings = await this.#deps.settings();
    const embedder = this.#deps.embedders().active()?.document.name;
    const words: Array<{ kind: 'event'; key: string; text: string }> = [];
    const embedded: Array<{ kind: 'event'; key: string; text: string; system: SystemName }> = [];
    for (const record of records) {
      const type = (await this.#deps.catalog.get(record.name))?.record;
      const text = eventText(record, type, await this.#title(record.system));
      const key = eventIndexKey(record);
      const vectors = typeEmbeds(type) && (record.sensitivity !== 'personal' || personalMayEmbed(embedder, settings));
      if (vectors) embedded.push({ kind: 'event', key, text, system: record.system });
      else words.push({ kind: 'event', key, text });
    }
    if (words.length > 0) await this.#deps.store.text.upsert(words);
    // the background lane: a person waiting on a write never waits on the embedder, and chat goes first there
    if (embedded.length > 0) await this.#deps.indexer().upsert(embedded, { vectors: 'background' });
  }

  async #title(system: SystemName): Promise<string | undefined> {
    const lookup = this.#deps.systemTitle;
    if (lookup === undefined) return undefined;
    let title = this.#titles.get(system);
    if (title === undefined) {
      title = lookup(system).catch(() => undefined);
      this.#titles.set(system, title);
      if (this.#titles.size > 500) this.#titles.clear();
    }
    return title;
  }

  /** The retention sweep's hook: these events are going, and so do their text, index rows and vectors. */
  async removed(records: ReadonlyArray<Pick<EventRecord, 'id' | 'audOwner'>>): Promise<void> {
    if (records.length === 0) return;
    await this.#deps.indexer().remove('event', records.map(eventIndexKey));
  }

  /**
   * The indexer's screen (`Indexer.screenWith`): of the event rows about to be embedded, those of personal events the
   * embedder may not take (a cloud one, unless the admin allows it). Other kinds pass.
   */
  readonly screen = async (rows: readonly IndexEntry[], embedder: Embedder): Promise<ReadonlySet<string>> => {
    const events = rows.filter((row) => row.kind === 'event');
    if (events.length === 0 || isLocalEmbedder(embedder.name)) return new Set();
    if ((await this.#deps.settings()).embedPersonalInCloud) return new Set();
    const withheld = new Set<string>();
    for (const row of events) {
      const id = eventIdOfKey(row.key);
      const record = id === undefined ? undefined : await this.#deps.store.table('events').get(id);
      // an event already gone has nothing left to embed
      if (record === undefined || record.sensitivity === 'personal') withheld.add(compositeKey(row.kind, row.key));
    }
    return withheld;
  };

  /**
   * Index the catalog's event types (kind `eventType`, embedded in the background like fns), and drop those gone.
   * Unchanged ones cost a hash.
   */
  async indexTypes(): Promise<void> {
    const types = await this.#deps.catalog.list();
    const live = types.filter((type) => type.status !== 'gone');
    const gone = types.filter((type) => type.status === 'gone').map((type) => type.name);
    await this.#deps.indexer().upsert(live.map((type) => ({ kind: 'eventType' as const, key: type.name, text: eventTypeText(type), system: type.system })), { vectors: 'background' });
    if (gone.length > 0) await this.#deps.indexer().remove('eventType', gone);
  }

  /** Event type names that fit some words, best first by words and meaning (none for no words). */
  async findTypes(text: string, limit: number): Promise<Array<{ name: string; rank: number; matched?: SearchMatchedBy; similarity?: number }>> {
    if (text.trim() === '') return [];
    const hits = await this.#deps.search().search({ text, kinds: ['eventType'], limit, lane: 'chat-work' });
    return hits.map((hit) => ({ name: hit.key, rank: hit.rank, ...(hit.matched === undefined ? {} : { matched: hit.matched }), ...(hit.similarity === undefined ? {} : { similarity: hit.similarity }) }));
  }

  /** Search the log as a viewer may see it: best first with words, newest first without. */
  async search(query: EventSearchQuery, viewer: EventViewer): Promise<EventSearchHit[]> {
    const limit = query.limit ?? 20;
    const judge = new AudienceJudge(this.#deps.store);
    const fits = (record: EventRecord): boolean => {
      if (record.test === true) return false;
      if (query.events !== undefined && !query.events.some((pattern) => pattern === record.name || matchesEventPattern(pattern, record.name, record.family))) return false;
      if (query.systems !== undefined && !query.systems.includes(record.system)) return false;
      if (query.subject !== undefined && (record.subjectKind !== query.subject.kind || record.subjectId !== query.subject.id)) return false;
      if (query.actor !== undefined && record.actor !== query.actor) return false;
      if (query.from !== undefined && record.at < query.from) return false;
      if (query.to !== undefined && record.at >= query.to) return false;
      return true;
    };
    const hit = (record: EventRecord, found?: { matched?: SearchMatchedBy; similarity?: number }): EventSearchHit => ({
      ...logItem(record, withheldFrom(record, viewer)),
      ...(found?.matched === undefined ? {} : { matched: found.matched }),
      ...(found?.similarity === undefined ? {} : { similarity: found.similarity }),
    });
    const text = query.query?.trim() ?? '';
    if (text === '') return this.#newest(query, limit, fits, judge, viewer, hit);
    const pool = Math.min(POOL_MAX, limit * OVERFETCH);
    const match = query.match ?? 'both';
    const words = match === 'meaning' ? [] : await this.#deps.store.text.search({ text, kinds: ['event'], limit: pool });
    const me = viewer.kind === 'person' && !viewer.scope.admin ? viewer.scope.actor : undefined;
    const own = me === undefined || match === 'meaning' ? [] : await this.#deps.store.text.search({ text, kinds: ['event'], limit: pool, prefix: `event#${me}#` });
    const meaning = match === 'words' ? [] : await this.#meaning(text, pool);
    // reciprocal rank fusion of the lists (the person's own words list counts as words)
    const fused = new Map<string, { score: number; words: boolean; meaning: boolean; similarity?: number }>();
    const add = (keys: ReadonlyArray<{ key: string; similarity?: number }>, by: 'words' | 'meaning'): void => {
      keys.forEach((one, place) => {
        const had = fused.get(one.key) ?? { score: 0, words: false, meaning: false };
        had.score += 1 / (RRF + place + 1);
        if (by === 'words') had.words = true; else { had.meaning = true; if (one.similarity !== undefined) had.similarity = one.similarity; }
        fused.set(one.key, had);
      });
    };
    add(words, 'words');
    add(own, 'words');
    add(meaning, 'meaning');
    const out: EventSearchHit[] = [];
    for (const [key, found] of [...fused].sort((a, b) => b[1].score - a[1].score)) {
      const id = eventIdOfKey(key);
      const record = id === undefined ? undefined : await this.#deps.store.table('events').get(id);
      if (record === undefined || !fits(record)) continue;
      if (!(await judge.visible(record, viewer)).visible) continue;
      const matched: SearchMatchedBy = found.words && found.meaning ? 'both' : found.meaning ? 'meaning' : 'words';
      out.push(hit(record, { matched, ...(found.similarity === undefined ? {} : { similarity: found.similarity }) }));
      if (out.length >= limit) break;
    }
    return out;
  }

  /** Events by meaning: the embedded ones only (others have no vector), none while no embedder is connected. */
  async #meaning(text: string, pool: number): Promise<Array<{ key: string; similarity?: number }>> {
    try {
      const hits = await this.#deps.search().search({ text, kinds: ['event'], limit: pool, match: 'semantic', lane: 'chat-work', meaning: true });
      return hits.filter((one) => (one.similarity ?? 0) >= EVENT_MEANING_FIT).map((one) => ({ key: one.key, ...(one.similarity === undefined ? {} : { similarity: one.similarity }) }));
    } catch (error) {
      this.#deps.log.warn('events.search.meaning-failed', { error: error instanceof Error ? error.message : String(error) });
      return [];
    }
  }

  /** The newest events that fit, a few pages of the log at most. */
  async #newest(
    query: EventSearchQuery, limit: number, fits: (record: EventRecord) => boolean, judge: AudienceJudge, viewer: EventViewer,
    hit: (record: EventRecord) => EventSearchHit,
  ): Promise<EventSearchHit[]> {
    const where: Where<EventRecord> = {};
    if (query.systems !== undefined) where.system = { in: [...query.systems] };
    if (query.subject !== undefined) { where.subjectKind = query.subject.kind; where.subjectId = query.subject.id; }
    if (query.actor !== undefined) where.actor = query.actor;
    if (query.from !== undefined || query.to !== undefined) where.at = { ...(query.from === undefined ? {} : { gte: query.from }), ...(query.to === undefined ? {} : { lt: query.to }) };
    const out: EventSearchHit[] = [];
    let before: number | undefined;
    for (let scanned = 0; scanned < 10 && out.length < limit; scanned += 1) {
      const page = (await this.#deps.store.table('events').find({ where: before === undefined ? where : { ...where, seq: { lt: before } }, order: [['seq', 'desc']], limit: EVENT_PAGE })).items;
      for (const record of page) {
        before = record.seq;
        if (!fits(record) || !(await judge.visible(record, viewer)).visible) continue;
        out.push(hit(record));
        if (out.length >= limit) break;
      }
      if (page.length < EVENT_PAGE) break;
    }
    return out;
  }
}
