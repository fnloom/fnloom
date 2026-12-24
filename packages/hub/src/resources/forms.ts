/**
 * Forms of raw content (`FormService`). A resource's raw content is kept in the content store (a hub resource's only
 * copy, or a snapshot of what a system served, fetched again when the system's version changes). Forms are rows of
 * the `forms` table keyed by the raw content's hash, kind and converter, with their bytes in the content store:
 *
 * - **Converted** forms (markdown, tables, pages, pretty code) come from the shared `@aeye/resources` registry. They
 *   are cheap and made on first look. A stored one is current while its converter is still the one that would run;
 *   a converter that declines is remembered for that hash, so raw text formats aren't asked again on every read.
 * - **Model-made** forms (descriptions, text in images, transcripts) come from `FormModels`, only when asked for
 *   (or while indexing with `FNLOOM_DESCRIBE_ON_INDEX`), and are reused whatever model made them.
 *
 * One job per key runs at a time (two readers wait on one), at most `FNLOOM_FORM_CONCURRENCY` at once, people's
 * reads before indexing. The same bytes at two URIs share their forms. Each record's `forms` and `primary` follow
 * what exists, and `onForms` hears when they change (the browser's badges).
 */
import { reject } from '@ayepi/core';
import { doWith, priorityDoer, type Doer } from '@ayepi/core/doer';
import type { Logger } from '@ayepi/log';
import { versionText } from '@aeye/resources/versions';
import {
  CONVERTED_VERSION_MIME, ConvertedKind, ConvertedVersion, isConvertedKind, messageOf, mimeOfName, sniffMime, UNKNOWN_MIME, type ContentRef, type FormKind, type FormOffer, type FormRecord, type MadeFormKind,
  type ResourceForms, type ResourceRecord, type ResourceUri,
} from '@fnloom/core';
import { DocumentError } from '@fnloom/sdk/server/documents';
import type { ContentStore } from '../api/index.ts';
import { allRows } from '../store/rows.ts';
import type { PrimaryText } from '../index/index.ts';
import type { HubStore } from '../store/index.ts';
import type { ResourcesEnv } from './env.ts';
import type { Asking, Converters, FormModels, FormService } from './index.ts';
import type { ChatInstanceReads } from './chat-instances.ts';
import type { RawReader } from './raw.ts';
import { NO_PROCESS, POISON, TaskFailed, type HubTasks } from '../workers/hub-tasks.ts';
import { ConvertOutput, DOCUMENT_ERROR, MAX_VERSION_BYTES, TASK_VERSION } from '../workers/tasks.ts';
import { estimateTokens, familyOfStat, isHubUri, kindsOf, madeKindsFor, primaryOf, textOf } from './rules.ts';

/** A resource record whose raw content is in the store. */
export type Snapshot = ResourceRecord & { readonly raw: ContentRef };

/** How urgent a form job is: someone is waiting for it, or it is the index's background work. */
type Urgency = 'interactive' | 'background';

/** The doer priority of each urgency. */
const PRIORITY: Readonly<Record<Urgency, number>> = { interactive: 1, background: 0 };

/** Who a conversion is for: its run's tags (so cancelling the run cancels it) and the run's signal. */
interface ConvertFor {
  readonly who?: Asking | undefined;
  readonly signal?: AbortSignal | undefined;
}

/** What is wrong with a file, from the error of a converter that says so in words for the person who added it (`DocumentError`). */
function problemOf(error: unknown): string | undefined {
  return error instanceof DocumentError || (error instanceof TaskFailed && error.kind === DOCUMENT_ERROR) || mayWork(error) ? error.message : undefined;
}

/** Whether a conversion that failed may work when it is asked for again: the tasks say at once when it can't yet. */
function mayWork(error: unknown): error is TaskFailed {
  return error instanceof TaskFailed && (error.kind === POISON || error.kind === NO_PROCESS);
}

/** How many declined conversions are remembered (raw hash and type), oldest forgotten first. */
const DECLINED_KEPT = 5_000;

/** The error code of a system resource whose system sent neither bytes nor text (a file over its text cap). */
export const NO_CONTENT = 'NO_CONTENT';

/** The media type text forms are stored with. */
const TEXT_MIME = 'text/plain; charset=utf-8';

/** What the forms service needs. */
export interface StoreFormServiceOptions {
  readonly store: HubStore;
  readonly content: ContentStore;
  readonly raw: RawReader;
  readonly converters: Converters;
  readonly models: FormModels;
  readonly log: Logger;
  readonly clock: () => number;
  readonly settings: Pick<ResourcesEnv, 'FNLOOM_IMPORT_MAX' | 'FNLOOM_FORM_CONCURRENCY'> & Partial<Pick<ResourcesEnv, 'FNLOOM_TABLE_ROWS'>>;
  /**
   * Where conversions run (`workers/`): on a worker, so a big file never holds the hub, or in the hub when none
   * answers. Absent: with `converters`, in the hub (tests).
   */
  readonly tasks?: () => Pick<HubTasks, 'run'>;
  /** Told when a record's forms or primary form changed. */
  readonly onForms?: (record: ResourceRecord) => void;
  /**
   * Refuses a read for a chat of a resource on an instance the chat turned off (`chat-instances.ts`). Every read of a
   * resource's content starts with its snapshot, so this one check covers them all.
   */
  readonly inChat?: ChatInstanceReads;
}

/** UTF-8 bytes of a text. */
function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/** Forms over the hub's store and content store. */
export class StoreFormService implements FormService {
  readonly #o: StoreFormServiceOptions;
  readonly #doer: Doer;
  /** The job running for each key, by what it makes, so a second caller waits on the first. */
  readonly #fetching = new Map<string, Promise<Snapshot>>();
  readonly #converting = new Map<string, Promise<FormRecord | undefined>>();
  readonly #making = new Map<string, Promise<FormRecord>>();
  /** Raw hashes and types whose converters declined (or failed): their raw text is the LLM-ready form. With what is wrong with it, when that was said. */
  readonly #declined = new Map<string, { readonly problem: string | undefined; readonly again: boolean }>();

  constructor(options: StoreFormServiceOptions) {
    this.#o = options;
    this.#doer = priorityDoer({ max: options.settings.FNLOOM_FORM_CONCURRENCY, now: options.clock });
  }

  async snapshot(uri: ResourceUri, who: Asking): Promise<Snapshot> {
    await this.#o.inChat?.(uri, who);
    const record = await this.#o.store.table('resources').get(uri);
    if (isHubUri(uri)) {
      if (record?.raw === undefined) { throw reject(404, 'NO_RESOURCE', `there is no hub resource ${uri}`); }
      return { ...record, raw: record.raw };
    }
    if (record?.raw !== undefined) {
      const raw = record.raw;
      const stat = await this.#o.raw.stat(uri);
      // a snapshot is current while its version is the same and the system still says the same of what the file is
      // (one kept before the system told pictures by their bytes says nothing of it, and is fetched again)
      if (stat?.version === record.stat.version && stat.mime === record.stat.mime && await this.#o.content.has(raw)) { return { ...record, raw }; }
    }
    return this.#once(this.#fetching, uri, 'interactive', () => this.#fetch(uri));
  }

  async forms(uri: ResourceUri, who: Asking): Promise<ResourceForms> {
    const record = await this.snapshot(uri, who);
    // cheap forms are made on first look
    await this.#converted(record, 'interactive', { who });
    const forms = await this.#current(record);
    const updated = await this.#note(record, forms);
    const present = new Set(forms.map((form) => form.kind));
    const offers: FormOffer[] = [];
    for (const kind of madeKindsFor(familyOfStat(record.stat))) {
      if (present.has(kind)) { continue; }
      const model = await this.#o.models.model(kind);
      offers.push(model === undefined ? { kind } : { kind, model });
    }
    return { record: updated, forms, offers };
  }

  async ensure(uri: ResourceUri, kind: FormKind, who: Asking): Promise<FormRecord> {
    const record = await this.snapshot(uri, who);
    const form = isConvertedKind(kind) ? await this.#converted(record, 'interactive', { who }) : await this.#made(record, kind, who);
    if (form?.kind !== kind) {
      const has = kindsOf(await this.#current(record));
      const problem = isConvertedKind(kind) ? this.problem(record) : undefined;
      throw reject(404, 'NO_FORM', `${uri} has no ${kind} form${has.length === 0 ? '' : ` (it has ${has.join(', ')})`}${problem === undefined ? '' : `. ${problem}`}`);
    }
    await this.#note(record, await this.#current(record));
    return form;
  }

  async primary(uri: ResourceUri, who: Asking, options: { make?: boolean; signal?: AbortSignal } = {}): Promise<PrimaryText> {
    const record = await this.snapshot(uri, who);
    const base = { stat: record.stat, links: record.links };
    const converted = await this.#converted(record, options.make === true ? 'interactive' : 'background', { who, signal: options.signal });
    try {
      if (converted !== undefined) {
        const version = await this.version(converted);
        return { ...base, text: versionText(version), form: converted.kind, version };
      }
      const [best] = madeKindsFor(familyOfStat(record.stat));
      if (best !== undefined) {
        const form = (await this.#rows(record.raw.hash, best))[0] ?? (options.make === true ? await this.#made(record, best, who) : undefined);
        if (form !== undefined) { return { ...base, text: await this.text(form), form: best }; }
      }
      return { ...base, text: textOf(await this.#bytes(record.raw)) ?? '' };
    } finally {
      await this.#note(record, await this.#current(record));
    }
  }

  problem(record: Snapshot): string | undefined {
    return this.#declined.get(this.#declinedKey(record.raw.hash, this.#typeOf(record)))?.problem;
  }

  async text(form: FormRecord): Promise<string> {
    return isConvertedKind(form.kind) ? versionText(await this.version(form)) : new TextDecoder().decode(await this.#bytes(form.content));
  }

  async version(form: FormRecord): Promise<ConvertedVersion> {
    if (!isConvertedKind(form.kind)) { throw reject(422, 'NOT_CONVERTED', `a ${form.kind} form is not a converted version`); }
    if (form.content.size > MAX_VERSION_BYTES) { throw reject(413, 'TOO_LARGE', `the ${form.kind} form is too large to read: split the file into smaller ones`); }
    return ConvertedVersion.parse(JSON.parse(new TextDecoder().decode(await this.#bytes(form.content))));
  }

  /** Fetch a system resource's raw content into the store, and keep its record. */
  async #fetch(uri: ResourceUri): Promise<Snapshot> {
    const { store, content, clock, settings } = this.#o;
    const raw = await this.#o.raw.read(uri);
    const served = raw.bytes === undefined ? 'text' : 'bytes';
    const bytes = raw.bytes ?? (raw.text === undefined ? undefined : utf8(raw.text));
    if (bytes === undefined) { throw reject(422, NO_CONTENT, `${raw.system} sent no content for ${uri}`); }
    if (bytes.length > settings.FNLOOM_IMPORT_MAX) { throw reject(413, 'TOO_LARGE', `${uri} is ${bytes.length} bytes, over the hub's ${settings.FNLOOM_IMPORT_MAX}`); }
    // bytes are what their first bytes say, then what the system said, then what their name says
    const mime = served === 'bytes' ? sniffMime(bytes) ?? raw.stat.mime ?? mimeOfName(raw.stat.name) ?? UNKNOWN_MIME : TEXT_MIME;
    const ref = await content.put(bytes, mime);
    const latest = await store.table('resources').get(uri);
    const kinds = kindsOf(await allRows(store.table('forms'), { where: { hash: ref.hash } }));
    const primary = primaryOf(familyOfStat(raw.stat), kinds);
    const record: Snapshot = {
      ...latest, uri, system: raw.system, stat: raw.stat, links: raw.links, source: { from: 'system', system: raw.system, served }, raw: ref,
      forms: kinds, ...(primary === undefined ? {} : { primary }), seenAt: clock(),
    };
    if (primary === undefined) { delete record.primary; }
    await store.table('resources').put(record);
    this.#o.log.debug('resources.snapshot', { uri, system: raw.system, hash: ref.hash, size: ref.size, served });
    return record;
  }

  /** The type a snapshot converts as: a system's own text is never converted again. */
  #typeOf(record: Snapshot): string {
    if (record.source?.from === 'system' && record.source.served === 'text') { return 'text'; }
    return record.stat.format ?? this.#o.converters.typeOf(record.uri, record.raw.mime) ?? 'text';
  }

  /** The current converted form of a snapshot, made now when there is none; undefined when its raw text is LLM-ready. */
  async #converted(record: Snapshot, urgency: Urgency, purpose: ConvertFor = {}): Promise<FormRecord | undefined> {
    const type = this.#typeOf(record);
    const current = this.#o.converters.current(type);
    if (current.length === 0) { return undefined; }
    const { hash } = record.raw;
    const found = (await allRows(this.#o.store.table('forms'), { where: { hash } })).find((form) => isConvertedKind(form.kind) && current.includes(form.converter));
    if (found !== undefined) { return found; }
    const declined = this.#declinedKey(hash, type);
    if (this.#declined.get(declined)?.again === false) { return undefined; }
    return this.#once(this.#converting, `${hash}:${type}`, urgency, async () => {
      const { content, store, clock, log } = this.#o;
      let problem: string | undefined;
      let again = false;
      let made: { readonly kind: string; readonly converter: string; readonly json: Uint8Array; readonly chars: number; readonly tokens: number } | undefined;
      try {
        made = await this.#convert(record, type, urgency, purpose);
      } catch (error) {
        log.warn('resources.convert.failed', { uri: record.uri, hash, type, error: messageOf(error) });
        problem = problemOf(error);
        again = mayWork(error);
        made = undefined;
      }
      if (made === undefined) { this.#decline(declined, problem, again); return undefined; }
      this.#declined.delete(declined);
      const form: FormRecord = {
        hash, kind: ConvertedKind.parse(made.kind), converter: made.converter, content: await content.put(made.json, CONVERTED_VERSION_MIME),
        chars: made.chars, tokens: made.tokens, createdAt: clock(),
      };
      await store.table('forms').put(form);
      log.info('resources.converted', { uri: record.uri, hash, kind: form.kind, converter: form.converter, chars: form.chars });
      return form;
    });
  }

  /**
   * Convert a snapshot's raw bytes: as a worker task (`hub/convert`) when the hub has tasks, so a big file converts off
   * the hub's loop, else with the converters here. Undefined when no converter takes it.
   */
  async #convert(record: Snapshot, type: string, urgency: Urgency, purpose: ConvertFor) {
    const bytes = await this.#bytes(record.raw);
    const tasks = this.#o.tasks?.();
    if (tasks === undefined) {
      const made = await this.#o.converters.convert({ bytes, type, location: record.uri, name: record.stat.name, mime: record.raw.mime });
      if (made === undefined) return undefined;
      const text = versionText(made.version);
      return { kind: made.version.kind, converter: made.converter, json: utf8(JSON.stringify(made.version)), chars: text.length, tokens: estimateTokens(text) };
    }
    const maxRows = this.#o.settings.FNLOOM_TABLE_ROWS ?? 5_000;
    const run = purpose.who?.run;
    const done = await tasks.run('hub/convert', { type, location: record.uri, name: record.stat.name, mime: record.raw.mime, maxRows }, {
      priority: urgency, bytes: [bytes], hashes: [record.raw.hash], key: `hub/convert:${TASK_VERSION}:${record.raw.hash}:${type}:${maxRows}`,
      ...(run === undefined ? {} : { tags: [`run:${run}`] }), ...(purpose.signal === undefined ? {} : { signal: purpose.signal }),
    });
    const output = ConvertOutput.parse(done.output);
    const [json] = done.blobs;
    if ('declined' in output || json === undefined) return undefined;
    return { ...output, json: json.bytes };
  }

  /** A model-made form of a snapshot, made now when there is none. */
  async #made(record: Snapshot, kind: MadeFormKind, who: Asking): Promise<FormRecord> {
    const { hash } = record.raw;
    const [found] = await this.#rows(hash, kind);
    if (found !== undefined) { return found; }
    return this.#once(this.#making, `${hash}:${kind}`, 'interactive', async () => {
      const { content, store, clock, log } = this.#o;
      const made = await this.#o.models.make(kind, { raw: record.raw, bytes: await this.#bytes(record.raw), name: record.stat.name }, who);
      const form: FormRecord = {
        hash, kind, converter: `model:${made.model}`, content: await content.put(utf8(made.text), TEXT_MIME), chars: made.text.length, tokens: estimateTokens(made.text),
        ...(made.call === undefined ? {} : { call: made.call }), createdAt: clock(),
      };
      await store.table('forms').put(form);
      log.info('resources.made', { uri: record.uri, hash, kind, model: made.model, chars: form.chars, ...(who.run === undefined ? {} : { run: who.run }) });
      return form;
    });
  }

  /** The forms of a raw hash, of one kind or all, newest first. */
  async #rows(hash: string, kind?: FormKind): Promise<FormRecord[]> {
    const rows = await allRows(this.#o.store.table('forms'), { where: kind === undefined ? { hash } : { hash, kind } });
    return rows.sort((a, b) => b.createdAt - a.createdAt);
  }

  /** A snapshot's forms that are current: converted ones by a converter that would still run, and every made one. */
  async #current(record: Snapshot): Promise<FormRecord[]> {
    const current = this.#o.converters.current(this.#typeOf(record));
    return (await this.#rows(record.raw.hash)).filter((form) => !isConvertedKind(form.kind) || current.includes(form.converter));
  }

  /** Keep a record's `forms` and `primary` in step with its forms, and say so when they changed. */
  async #note(record: Snapshot, forms: readonly FormRecord[]): Promise<Snapshot> {
    const kinds = kindsOf(forms);
    const primary = primaryOf(familyOfStat(record.stat), kinds);
    if (record.primary === primary && (record.forms ?? []).join() === kinds.join()) { return record; }
    // the row as it is inside the transaction: who sees a file may have changed since it was read
    const next = await this.#o.store.tx(async (tx): Promise<Snapshot | undefined> => {
      const latest = await tx.table('resources').get(record.uri);
      if (latest === undefined) { return undefined; }
      const row: Snapshot = { ...latest, raw: record.raw, forms: kinds, ...(primary === undefined ? {} : { primary }) };
      if (primary === undefined) { delete row.primary; }
      await tx.table('resources').put(row);
      return row;
    });
    if (next === undefined) { return record; }
    this.#o.onForms?.(next);
    return next;
  }

  /** The bytes of stored content. */
  #bytes(ref: ContentRef): Promise<Uint8Array> {
    return this.#o.content.read(ref, 0, ref.size);
  }

  /** What a declined conversion is remembered by: the content, its type and the converters asked. */
  #declinedKey(hash: string, type: string): string {
    return `${hash}:${type}:${this.#o.converters.current(type).join(',')}`;
  }

  /** Remember a declined conversion (and what was wrong with the file, when that was said), forgetting the oldest past the cap. */
  #decline(key: string, problem: string | undefined, again: boolean): void {
    this.#declined.set(key, { problem, again });
    if (this.#declined.size > DECLINED_KEPT) {
      const [oldest] = this.#declined.keys();
      if (oldest !== undefined) { this.#declined.delete(oldest); }
    }
  }

  /** Run one job per key at a time under the doer: a second caller with the same key waits on the first. */
  #once<T>(jobs: Map<string, Promise<T>>, key: string, urgency: Urgency, job: () => Promise<T>): Promise<T> {
    const running = jobs.get(key);
    if (running !== undefined) { return running; }
    const started = doWith(this.#doer, job, { priority: PRIORITY[urgency], group: urgency }).finally(() => { jobs.delete(key); });
    jobs.set(key, started);
    return started;
  }
}
