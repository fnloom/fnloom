/**
 * What people's files are used in (`FileUse`), so that sharing a chat, an artifact or a context item gives its readers
 * the files it uses, and unsharing takes them away again. A use names the thing, never who may see it: that is asked of
 * the thing itself each time (`store/visibility.ts`, `usedVisible`), so there is nothing to undo.
 *
 * A use is written only for a file whose owner put it there: a person who names someone else's file in a chat, a record
 * or a context item gives nobody anything.
 *
 * - **A chat**: files sent in it, imported or made by its runs, read by its runs, and shown in its messages. A person's
 *   own message uses every file it names; an answer only the ones it shows (a picture, an attachment), so a list of
 *   someone's files is not a use of each. A compared answer's and a subagent's chat count as the chat they belong to.
 * - **A stored record everyone sees** (its type isn't kept per person): files its value holds (a field that is the
 *   file, a link or an embed; not a passing mention, such as "kept from <file>"), and files kept under
 *   `<system>/<record id>/`. A shared copy (`sharedFrom`, the record it was copied from) also uses the files made of
 *   that record as it was shared.
 * - **A context item**: pictures its content shows.
 */
import {
  HUB_RESOURCE_ROOT, RecordId, ResourceUri, splitName, SystemName, type ActorId, type ChatMessage, type ContextRecord, type DataRecord, type FileUse, type FileUseKind, type QualifiedName, type ResourceRecord, type Session, type SessionId,
} from '@fnloom/core';
import { recordFields } from '../data/fields.ts';
import type { HubStore } from '../store/index.ts';
import { allRows, PAGE, rows } from '../store/rows.ts';

/** How deep a chat is looked up through the chats it came from. */
const MAX_DEPTH = 10;

/** A file's URI inside text (`![a cat](hub://resources/uploads/cat.png)`). */
const IN_TEXT = /hub:\/\/resources\/[^\s"'<>`\\|]+/g;
/** What stands before a URI that is linked or embedded: markdown's and CSS's parenthesis, a quote, an attribute, an autolink. */
const HOLDS = new Set(['(', '"', '\'', '<', '=']);
/** A picture a document or deck names on a line of its own: its logo (front matter), or a slide's background (a comment). */
const SET = /^[ \t]*(?:<!--[ \t]*)?(?:logo|background):[ \t]*(hub:\/\/resources\/[^\s"'<>`\\|]+)/gim;
/** A picture markdown or HTML shows. */
const SHOWN = /!\[[^\]]*\]\(\s*<?(hub:\/\/resources\/[^\s<>]+?)>?(?:\s+["'][^\n]*?["'])?\s*\)|<img\b[^>]*?\bsrc\s*=\s*["']?(hub:\/\/resources\/[^\s"'>]+)/gi;

/** The URIs a piece of text may mean: as written, and without the punctuation or fragment that may follow it. */
function candidates(found: string): string[] {
  const out = new Set<string>([found]);
  let at = found.split('#')[0] ?? found;
  out.add(at);
  for (;;) {
    const shorter = at.replace(/[)\]}.,;:!?*_]$/, '');
    if (shorter === at) break;
    at = shorter;
    out.add(at);
  }
  return [...out];
}

/** Every string in a JSON value. */
function* strings(value: unknown): Generator<string> {
  if (typeof value === 'string') { yield value; return; }
  if (typeof value !== 'object' || value === null) { return; }
  for (const one of Object.values(value)) { yield* strings(one); }
}

/** The files a JSON value may name, anywhere in it (`FileUses` keeps those that are there and the writer's own). */
export function filesNamed(value: unknown): Set<string> {
  const out = new Set<string>();
  for (const text of strings(value)) {
    if (!text.includes(HUB_RESOURCE_ROOT)) { continue; }
    // a name may hold what ends a URI in text: a string that is nothing but a URI is taken whole
    if (text.startsWith(HUB_RESOURCE_ROOT)) { out.add(text); }
    for (const [found] of text.matchAll(IN_TEXT)) { for (const uri of candidates(found)) { out.add(uri); } }
  }
  return out;
}

/** The files a record holds: a string that is the file's URI, or one that links or embeds it, or sets it as a logo or background. Prose that only mentions a file isn't one. */
export function filesHeld(value: unknown): Set<string> {
  const out = new Set<string>();
  for (const text of strings(value)) {
    if (text.startsWith(HUB_RESOURCE_ROOT)) { out.add(text); }
    for (const match of text.matchAll(IN_TEXT)) {
      if (match.index === 0 || HOLDS.has(text.charAt(match.index - 1))) { for (const uri of candidates(match[0])) { out.add(uri); } }
    }
    for (const [, set = ''] of text.matchAll(SET)) { for (const uri of candidates(set)) { out.add(uri); } }
  }
  return out;
}

/** The files some text shows as pictures. */
export function filesShown(text: string): Set<string> {
  const out = new Set<string>();
  for (const match of text.matchAll(SHOWN)) {
    const found = match[1] ?? match[2];
    if (found !== undefined) { for (const uri of candidates(found)) { out.add(uri); } }
  }
  return out;
}

/** The files args give a fn: strings that are nothing but a file's URI. */
function filesGiven(args: unknown): Set<string> {
  return new Set([...strings(args)].filter((text) => text.startsWith(HUB_RESOURCE_ROOT)));
}

/** The files a message uses: all a person names, only those an answer shows. */
export function filesOfMessage(message: Pick<ChatMessage, 'role' | 'parts'>): Set<string> {
  if (message.role === 'user') { return filesNamed(message.parts); }
  const out = new Set<string>();
  for (const part of message.parts) {
    const found = part.type === 'text' ? filesShown(part.text) : part.type === 'file' || part.type === 'attachment' ? filesNamed(part) : [];
    for (const uri of found) { out.add(uri); }
  }
  return out;
}

/** The record a file is kept for: `<system>/<record id>/…` under the hub's resources. */
function recordOf(uri: string): { system: string; id: RecordId } | undefined {
  const [system, id, name] = uri.slice(HUB_RESOURCE_ROOT.length).split('/');
  const parsed = RecordId.safeParse(id);
  return system === undefined || name === undefined || !parsed.success ? undefined : { system, id: parsed.data };
}

/** The record a shared copy was copied from. */
function copiedFrom(value: unknown): RecordId | undefined {
  return typeof value === 'object' && value !== null && 'sharedFrom' in value ? RecordId.safeParse(value.sharedFrom).data : undefined;
}

/** The file uses of the hub's store. */
export class FileUses {
  readonly #store: HubStore;
  readonly #clock: () => number;

  constructor(store: HubStore, clock: () => number) {
    this.#store = store;
    this.#clock = clock;
  }

  /** A file kept now: used by the chat it was kept from, and by the shared record it was made for. */
  async kept(record: Pick<ResourceRecord, 'uri' | 'owner'>, session: SessionId | undefined): Promise<void> {
    if (record.owner === undefined) { return; }
    if (session !== undefined) { await this.inChat(session, [record.uri], record.owner); }
    const at = recordOf(record.uri);
    const holder = at === undefined ? undefined : await this.#store.table('records').get(at.id);
    if (at === undefined || holder === undefined || splitName(holder.type).system !== at.system) { return; }
    if (holder.owner === undefined) { await this.#add('record', holder.id, [record.uri], record.owner); return; }
    // made for a person's own record: its shared copies, while they are of the record as it is now
    if (holder.owner !== record.owner) { return; }
    for (const copy of await this.#copiesOf(holder)) { await this.#add('record', copy.id, [record.uri], record.owner); }
  }

  /** Files a person used in a chat: those of these that are theirs. */
  async inChat(session: SessionId, uris: Iterable<string>, by: ActorId): Promise<void> {
    const own = await this.#owned(uris, by);
    if (own.length === 0) { return; }
    const chat = await this.#rootOf(session);
    if (chat !== undefined) { await this.#write('chat', chat.id, own, by); }
  }

  /** A finished message: its files are used by its chat. */
  async message(message: ChatMessage): Promise<void> {
    if (message.role === 'note') { return; }
    const uris = filesOfMessage(message);
    if (uris.size === 0) { return; }
    const by = await this.#writerOf(message);
    if (by !== undefined) { await this.inChat(message.session, uris, by); }
  }

  /**
   * Everything a chat uses, read from its messages and its runs: when it is shared, and once for the chats that were
   * shared before uses were kept. A run uses the files it was given and those it made.
   */
  async collect(session: SessionId): Promise<number> {
    const root = await this.#rootOf(session);
    if (root === undefined) { return 0; }
    const chats = [root.id, ...(await allRows(this.#store.table('sessions'), { where: { forkOf: root.id } })).map((fork) => fork.id)];
    const people = root.participants.flatMap((person) => (person.role === 'agent' ? [] : [person.actor]));
    let written = 0;
    for (const chat of chats) {
      const named = new Map<ActorId, Set<string>>();
      const add = (by: ActorId, uris: Iterable<string>): void => {
        const of = named.get(by) ?? new Set<string>();
        named.set(by, of);
        for (const uri of uris) { of.add(uri); }
      };
      for await (const message of rows(this.#store.table('messages'), { where: { session: chat } })) {
        if (message.role === 'note') { continue; }
        const uris = filesOfMessage(message);
        const by = uris.size === 0 ? undefined : await this.#writerOf(message);
        if (by !== undefined) { add(by, uris); }
      }
      for await (const run of rows(this.#store.table('runs'), { where: { session: chat } })) {
        const given = filesGiven(run.args);
        const made = await this.#madeIn(run.outcome, run.createdAt, run.endedAt ?? this.#clock());
        if (given.size + made.length === 0) { continue; }
        const by = (await this.#store.table('turns').get(run.turn))?.user.id;
        if (by !== undefined) { add(by, [...given, ...made]); }
      }
      for (const [by, uris] of named) {
        if (!people.includes(by)) { continue; }
        const own = await this.#owned(uris, by);
        written += await this.#write('chat', root.id, own, by);
      }
    }
    return written;
  }

  /** A stored record as it was just saved, by whoever saved it: the files it uses now, and no others. */
  async record(record: DataRecord, by: ActorId | undefined = record.updatedBy): Promise<number> {
    if (by === undefined || record.owner !== undefined) { return 0; }
    const uris = filesHeld(record.value);
    const system = splitName(record.type).system;
    const from = copiedFrom(record.value);
    const source = from === undefined ? undefined : await this.#store.table('records').get(from);
    if (source?.owner === by && splitName(source.type).system === system) {
      // the files made of the record as it is, never those of what it was before
      const folder = `${HUB_RESOURCE_ROOT}${system}/${source.id}/`;
      for await (const file of rows(this.#store.table('resources'), { where: { uri: { gte: ResourceUri.parse(folder), lt: ResourceUri.parse(`${folder.slice(0, -1)}0`) } } })) {
        if ((file.stat.modifiedAt ?? 0) >= source.updatedAt) { uris.add(file.uri); }
      }
    }
    return this.#sync('record', record.id, uris, by, (uri) => recordOf(uri)?.id === record.id);
  }

  /** A context item as it was just written, by whoever wrote it: the pictures it shows, when they put their own there. */
  async context(name: QualifiedName, item: Pick<ContextRecord, 'decl'> | undefined, by: ActorId): Promise<number> {
    if (item === undefined) { await this.dropHolder('context', name); return 0; }
    return this.#sync('context', name, filesShown(item.decl.content ?? ''), by);
  }

  /** A chat, record or context item that is gone uses nothing. */
  async dropHolder(kind: FileUseKind, holder: string): Promise<void> {
    await this.#store.table('fileUses').removeWhere({ kind, holder });
  }

  /** Keep a holder's uses to the files it uses now; `keeps` names the ones that stay without being named. */
  async #sync(kind: FileUseKind, holder: string, uris: ReadonlySet<string>, by: ActorId, keeps: (uri: string) => boolean = () => false): Promise<number> {
    const table = this.#store.table('fileUses');
    for (const use of await allRows(table, { where: { kind, holder } })) {
      if (!uris.has(use.uri) && !keeps(use.uri)) { await table.remove({ uri: use.uri, kind, holder }); }
    }
    return this.#add(kind, holder, uris, by);
  }

  async #add(kind: FileUseKind, holder: string, uris: Iterable<string>, by: ActorId): Promise<number> {
    return this.#write(kind, holder, await this.#owned(uris, by), by);
  }

  /** Write the uses that aren't there yet; answers how many. */
  async #write(kind: FileUseKind, holder: string, uris: readonly ResourceUri[], by: ActorId): Promise<number> {
    const table = this.#store.table('fileUses');
    const fresh: FileUse[] = [];
    for (const uri of uris) {
      if (await table.get({ uri, kind, holder }) === undefined) { fresh.push({ uri, kind, holder, by, at: this.#clock() }); }
    }
    if (fresh.length > 0) { await table.putAll(fresh); }
    return fresh.length;
  }

  /** Those of some possible URIs that are files of this person's. */
  async #owned(uris: Iterable<string>, by: ActorId): Promise<ResourceUri[]> {
    return (await this.#files(uris)).flatMap((file) => (file.owner === by ? [file.uri] : []));
  }

  /** The files kept at some possible URIs. */
  async #files(uris: Iterable<string>): Promise<ResourceRecord[]> {
    const all = [...new Set(uris)].filter((uri) => uri.startsWith(HUB_RESOURCE_ROOT));
    const found: ResourceRecord[] = [];
    for (let at = 0; at < all.length; at += PAGE) {
      const keys = all.slice(at, at + PAGE);
      found.push(...(await this.#store.lists.find({ table: 'resources', fields: {}, filters: [], keys, sort: [], offset: 0, limit: keys.length, count: false })).items);
    }
    return found;
  }

  /** The files an outcome names that were kept while the run ran: what it made, never what it only listed. */
  async #madeIn(outcome: unknown, from: number, to: number): Promise<string[]> {
    const named = filesNamed(outcome);
    if (named.size === 0) { return []; }
    return (await this.#files(named)).flatMap((file) => (file.stat.modifiedAt !== undefined && file.stat.modifiedAt >= from && file.stat.modifiedAt <= to ? [file.uri] : []));
  }

  /** Whose a message is: its author, or the person an answer was made for. */
  async #writerOf(message: ChatMessage): Promise<ActorId | undefined> {
    return message.role === 'user' ? message.author : (await this.#store.table('turns').get(message.turn))?.user.id;
  }

  /** The chat people see: a compared answer's and a subagent's chat belong to the one they came from. */
  async #rootOf(session: SessionId): Promise<Session | undefined> {
    let at = await this.#store.table('sessions').get(session);
    for (let depth = 0; at !== undefined && depth < MAX_DEPTH; depth += 1) {
      const up: SessionId | undefined = at.forkOf ?? at.subagent?.chat;
      if (up === undefined) { return at; }
      at = await this.#store.table('sessions').get(up);
    }
    return at;
  }

  /** The shared copies a person made of a record of theirs, of the record as it is now. */
  async #copiesOf(source: DataRecord): Promise<DataRecord[]> {
    const out: DataRecord[] = [];
    for (const type of await allRows(this.#store.table('types'), { where: { system: SystemName.parse(splitName(source.type).system) } })) {
      if (type.records === undefined || type.records.owner === 'person' || !recordFields(type.def).some((field) => field.name === 'sharedFrom')) { continue; }
      const { items } = await this.#store.recordQueries.find({ type: type.name, filters: [{ field: 'sharedFrom', op: 'is', value: source.id }], sort: [], offset: 0, limit: PAGE });
      // only a copy its owner saved: naming someone else's record in `sharedFrom` gives nobody anything
      out.push(...items.filter((copy) => copy.updatedBy === source.owner && copy.updatedAt >= source.updatedAt));
    }
    return out;
  }
}
