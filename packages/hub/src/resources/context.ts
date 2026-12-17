/**
 * Context made from resources, memory, and the context list (`ContextLibrary`).
 *
 * **From a resource**: one item per section of the resource's primary form, under a resource-level parent that
 * holds the outline. A section longer than `FNLOOM_CONTEXT_PIECE_TOKENS` becomes a chain of pieces (`next`), so a
 * small model can take one piece at a time. Each item has `about` edges to the resource (and its section), and the
 * parent has `related` edges to the context made from resources this one links to. Names come from the URI and the
 * section key (`resource/<slug>-<hash>`), so running it again updates the same items, and pieces a shorter section no
 * longer needs are removed. A `live` item is rewritten from the current text whenever its section changes; a
 * `snapshot` item keeps its text and turns stale. Every piece's text starts with its breadcrumb (the resource's name and
 * the section's heading path, `Handbook > Overtime > Rates`), so it keeps the titles that give it meaning. A section
 * too small to stand alone (`contextFit`, `FNLOOM_CONTEXT_MIN_CHARS`) joins the piece before it (or the first one after
 * it), with an `about` edge to its own section too; the hub's sectioners already merge small sections, so this catches
 * a system sectioner's and a pdf's nearly empty pages.
 *
 * **Memory**: `memory/<slug>-<hash>` items for a session, a person or everyone, with `about` links, which `forget`
 * turns off. Every item is the one `ContextRecord`, its declared edges derived by the context graph and its text in
 * the index, so search, the graph contextor and `/command` find it like a system's context. A memory, and an edit of
 * one, that is only a title or too small to be useful is refused with the reason (`contextFit`), never stored.
 */
import { reject } from '@ayepi/core';
import type { Logger } from '@ayepi/log';
import {
  ContextFromResourceArgs, contextOff, qualify, RememberArgs, WELL_KNOWN_GROUPS, type ContextProposalId, type ForgetResult, type RememberResult, seesOrigin, UpdateMemoryArgs, withStatus, type ContextOptions, type ContextViewer, type ActorId, ContextDecl, type ContextFromResourceResult, type ContextItemView, type ContextLink,
  type ContextOrigin, type ContextQuery, type ContextRecord, type DeclarableRelation, type LinkTarget, type MemoryScope, type Page, type QualifiedName,
  type ResourceUri, type Section, type SectionKey, contextFit, DEFAULT_CONTEXT_MIN_CHARS, joinThinPieces,
} from '@fnloom/core';
import { HUB_SYSTEM } from '../catalog/availability.ts';
import { withBreadcrumb } from '../index/section-shape.ts';
import { filteredPage } from '../store/rows.ts';
import { madeFromFilters, madeItems, type MadeFilter } from './made.ts';
import type { ContextGraph, DynamicContext } from '../contextor/index.ts';
import type { Indexer } from '../index/index.ts';
import { contextIndexItems } from '../index/indexer.ts';
import { carriedDecl, carriedFields } from '../questions/carry.ts';
import { readNewContextStatus, statusOnWrite } from '../questions/setting.ts';
import type { ContextOwnership } from '../context-owners/service.ts';
import { maySee } from '../context-owners/rights.ts';
import { sha256Hex } from '../link/keys.ts';
import type { HubStore } from '../store/index.ts';
import type { ResourcesEnv } from './env.ts';
import type { Asking, ContextLibrary, ContextPlace, FormService, ResourceReader } from './index.ts';
import { CHARS_PER_TOKEN, estimateTokens } from './rules.ts';
import { removePlanRows } from '../questions/plan-rows.ts';

/** The name prefixes of memory and of context made from resources (both reserved system names). */
export const MEMORY = 'memory';
export const RESOURCE = 'resource';

/** How many items a context page holds when the browser doesn't say. */
const PAGE_SIZE = 50;
/** The longest slug in a made name. */
const SLUG_MAX = 40;
/** The weight of an item's `about` edge to what it was made from, and of a parent's `related` edges. */
const ABOUT_WEIGHT = 1;
const RELATED_WEIGHT = 0.4;

/** A name's slug: lowercase words joined by dashes, starting with a letter (`LocalName`'s shape), never empty. */
export function slugOf(text: string): string {
  const slug = text.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, SLUG_MAX).replace(/-+$/, '');
  return /^[a-z]/.test(slug) ? slug : `r-${slug}`.replace(/-+$/, '');
}

/** A made item's name: its prefix, a slug, and a short hash of what it stands for, so the same source gives the same name. */
export function madeName(prefix: typeof MEMORY | typeof RESOURCE, words: string, identity: string): QualifiedName {
  return qualify(prefix, `${slugOf(words)}-${sha256Hex(identity).slice(0, 8)}`);
}

/** The text of a section split into pieces of at most `maxChars`, at paragraph (else line, else hard) breaks. */
export function piecesOf(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) { return [text]; }
  const pieces: string[] = [];
  let rest = text;
  while (rest.length > maxChars) {
    const window = rest.slice(0, maxChars);
    const at = [window.lastIndexOf('\n\n'), window.lastIndexOf('\n'), window.lastIndexOf('. ')].find((i) => i > maxChars / 2) ?? maxChars;
    pieces.push(rest.slice(0, at).trimEnd());
    rest = rest.slice(at).trimStart();
  }
  if (rest !== '') { pieces.push(rest); }
  return pieces;
}

/** What the context library needs. */
export interface StoreContextLibraryOptions {
  readonly store: HubStore;
  readonly forms: () => FormService;
  readonly reader: () => ResourceReader;
  readonly graph: () => ContextGraph;
  readonly indexer: () => Pick<Indexer, 'upsert' | 'remove'>;
  readonly log: Logger;
  readonly clock: () => number;
  readonly settings: Pick<ResourcesEnv, 'FNLOOM_CONTEXT_PIECE_TOKENS'> & Partial<Pick<ResourcesEnv, 'FNLOOM_CONTEXT_MIN_CHARS'>>;
  /** The hub's own actor: who rewrites live context when its source changes. */
  readonly hubActor: ActorId;
  /** Told when an item was written, linked or forgotten. */
  readonly onContext?: (name: QualifiedName) => void;
  /** Dynamic context's text from its system, for `item` (default: none, so a dynamic item comes without text). */
  readonly dynamic?: () => DynamicContext;
  /**
   * Context owners and groups (`context-owners/`): where a memory goes, who may see and change an item, proposals and
   * the history. Without it (tests of the library alone) every item is everyone's to see and its author's to change.
   */
  readonly owners?: () => ContextOwnership;
}

/** One item to write, with the resource edges it gets. */
interface Made {
  readonly record: ContextRecord;
  readonly edges: ReadonlyArray<Pick<ContextLink, 'to' | 'relation' | 'weight'>>;
}

/** Context over the hub's store, the context graph and the index. */
export class StoreContextLibrary implements ContextLibrary {
  readonly #o: StoreContextLibraryOptions;

  constructor(options: StoreContextLibraryOptions) {
    this.#o = options;
  }

  async fromResource(input: ContextFromResourceArgs, who: Asking, place?: ContextPlace): Promise<ContextFromResourceResult> {
    const args = ContextFromResourceArgs.parse(input);
    guardReach(args, true, who);
    const { store, graph, indexer, log } = this.#o;
    const primary = await this.#o.forms().primary(args.uri, who, { make: true });
    const sections = await this.#o.reader().outline(args.uri, who);
    const chosen = args.sections === undefined ? sections : sections.filter((section) => args.sections?.includes(section.key) === true);
    if (args.sections !== undefined && chosen.length === 0) { throw reject(404, 'NO_SECTION', `${args.uri} has none of the sections ${args.sections.join(', ')}`); }
    const origin = (section?: SectionKey): ContextOrigin => ({
      type: 'resource', uri: args.uri, version: primary.stat.version, copy: args.copy, ...(section === undefined ? {} : { section }), ...(place === undefined ? {} : { source: place.source }),
    });
    const parent = madeName(RESOURCE, primary.stat.name, args.uri);
    const items: Made[] = [];
    // a section too small to stand alone joins its neighbour's item
    const minChars = this.#minChars;
    const joined = joinThinPieces(
      chosen.map((section) => ({ section, text: primary.text.slice(section.start, section.end), also: new Array<SectionKey>() })),
      (piece) => contextFit({ title: piece.section.title, content: piece.text, path: piece.section.path, source: args.uri }, { minChars }).fits,
      (kept, thin, after) => ({ ...kept, text: after ? `${kept.text.trimEnd()}\n\n${thin.text}` : `${thin.text.trimEnd()}\n\n${kept.text}`, also: [...kept.also, thin.section.key, ...thin.also] }),
    );
    for (const piece of joined) { items.push(...this.#pieces(piece.section, piece.text, { args, parent, name: primary.stat.name, origin: origin(piece.section.key), also: piece.also })); }
    const related = await this.#relatedTo(primary.links.flatMap((link) => (link.uri === undefined ? [] : [link.uri])));
    items.unshift(this.#parentItem({ args, parent, name: primary.stat.name, origin: origin(), sections: chosen, children: items, related }));

    const before = (await this.#madeFrom(args.uri)).filter((record) => args.sections === undefined || record.origin?.type !== 'resource' || record.origin.section === undefined || args.sections.includes(record.origin.section));
    const names = new Set(items.map((item) => item.record.name));
    const known = new Set(before.map((record) => record.name));
    const prior = new Map(before.map((record) => [record.name, record]));
    // a section the resource no longer has: its items wait for an admin to confirm the removal; a piece a shorter
    // section no longer needs is removed at once
    const kept = new Set<string>(sections.map((section) => section.key));
    const gone = before.filter((record) => !names.has(record.name));
    const removing = gone.filter((record) => record.origin?.type === 'resource' && record.origin.section !== undefined && !kept.has(record.origin.section));
    const dropped = gone.filter((record) => !removing.includes(record)).map((record) => record.name);
    // what new items start as: the Documents group's own policy, else the hub's setting
    // a source's import: the source's own policy, else its group's
    const fresh = place?.newStatus ?? (await this.#o.owners?.().group(place?.group ?? WELL_KNOWN_GROUPS.documents))?.newStatus ?? (await readNewContextStatus(store)).value;
    const modified = primary.stat.modifiedAt ?? this.#o.clock();
    let links = 0;
    const written: ContextRecord[] = [];
    for (const item of items) {
      const existing = prior.get(item.record.name);
      const record: ContextRecord = {
        ...item.record, decl: carriedDecl(existing, item.record.decl), ...statusOnWrite(existing, fresh), ...carriedFields(existing),
        // whoever made it owns it (the hub remaking live context keeps the owner it had)
        ...(existing?.owner === undefined && who.actor !== this.#o.hubActor ? { owner: who.actor, createdBy: who.actor } : {}),
        // a source's import lives in the source's group and belongs to its owner
        ...(place === undefined ? {} : { group: place.group, owner: place.owner, createdBy: place.owner }),
        lastModified: item.record.decl.lastModified ?? modified,
      };
      written.push(await store.table('context').put(record));
      await graph().derive(record);
      await graph().replaceResourceLinks(record.name, item.edges);
      links += item.edges.length;
    }
    for (const name of dropped) { await this.#drop(name); }
    for (const record of removing) { await this.#proposeRemoval(record, who, `${args.uri} no longer has the section it was made from.`); }
    await indexer().upsert(written.flatMap((record) => contextIndexItems(record.name, record.decl, HUB_SYSTEM)), { vectors: 'background' });
    for (const item of items) { this.#o.onContext?.(item.record.name); }
    const created = items.filter((item) => !known.has(item.record.name)).map((item) => item.record.name);
    const updated = items.filter((item) => known.has(item.record.name)).map((item) => item.record.name);
    log.info('context.from_resource', { uri: args.uri, copy: args.copy, created: created.length, updated: updated.length, dropped: dropped.length, links });
    return { created, updated, links };
  }

  async remember(input: RememberArgs, who: Asking): Promise<RememberResult> {
    const args = RememberArgs.parse(input);
    const owners = this.#o.owners?.();
    // where it goes: the person's own group, `shared` for everyone's, or the group named (which they must add to)
    const place = owners === undefined ? undefined : await owners.placeNew({ group: args.group, everyone: args.scope === 'everyone' }, who);
    // in the person's own groups it keeps the scope asked for; anywhere else it is everyone's, and the group says who sees it
    const asked = this.#scope(args.scope, who);
    const scope: MemoryScope = owners === undefined || place === undefined ? asked : await owners.scopeFor(asked, who.actor, place.group);
    guardReach(args, scope.to === 'everyone', who);
    const title = args.title?.trim() || args.text.trim().split(/\s+/).slice(0, 8).join(' ');
    // only a title, or too small to be useful: refused with what is missing, never stored
    this.#mustFit({ title: args.title, autoTitle: title, question: args.question, content: args.text, source: who.actor });
    const name = madeName(MEMORY, title, `${JSON.stringify(scope)}\n${args.text}`);
    const decl = this.#decl(name, {
      description: title, content: args.text, ...declOptions(args),
      ...(args.question === undefined ? {} : { question: args.question }), ...(args.when === undefined ? {} : { when: args.when }),
      links: (args.about ?? []).map((to) => ({ to, relation: 'about', weight: ABOUT_WEIGHT })),
    });
    // memory is in use at once, whatever the setting for new context from systems and resources; a model's
    // memory outside its person's own groups waits for a manager of the group
    const existing = await this.#o.store.table('context').get(name);
    const made = this.#record(name, decl, { type: 'memory', scope, author: who.actor, ...(who.run === undefined ? {} : { run: who.run }) });
    const placedHere = place === undefined ? {} : { owner: place.owner, group: place.group };
    const waiting = place?.pending === true && existing?.status !== 'active';
    const record: ContextRecord = {
      ...(waiting ? withStatus(made, 'pending_approval', { by: who.actor, reason: 'A model wrote it into a group its person shares; one of the group\'s managers approves it.', at: this.#o.clock() }) : made),
      ...placedHere, ...carriedFields(existing), ...placedHere,
    };
    await this.#o.store.table('context').put(record);
    await this.#o.graph().derive(record);
    await this.#o.indexer().upsert(contextIndexItems(name, decl, HUB_SYSTEM), { vectors: 'background' });
    if (owners !== undefined) {
      await owners.history.record(name, existing === undefined ? 'create' : 'edit', record, { by: who.actor, run: who.run }, existing);
      if (waiting) await owners.tellManagers(record);
    }
    this.#o.onContext?.(name);
    this.#o.log.info('context.remembered', { name, scope: scope.to, chars: args.text.length, ...(waiting ? { pending: true } : {}) });
    return { name, ...(waiting ? { pending: true } : {}) };
  }

  async update(input: UpdateMemoryArgs, who: Asking): Promise<{ name: QualifiedName; applied?: boolean | undefined; proposal?: ContextProposalId | undefined }> {
    const args = UpdateMemoryArgs.parse(input);
    const owners = this.#o.owners?.();
    if (owners === undefined) return this.#update(await this.#visible(args.name, who), args, who);
    // its owner or a manager edits at once (a model only in its person's own groups); anyone else who may add there proposes
    const record = await this.#visible(args.name, who);
    if (record.origin?.type !== 'memory') { throw reject(403, 'NOT_A_MEMORY', `${args.name} is not a memory; only memories can be edited`); }
    guardReach(args, record.origin.scope.to === 'everyone', who);
    return owners.edit({
      name: args.name, ...(args.title === undefined ? {} : { title: args.title }), ...(args.text === undefined ? {} : { text: args.text }),
      ...(args.question === undefined ? {} : { question: args.question }), ...(args.when === undefined ? {} : { when: args.when }), ...(args.tags === undefined ? {} : { tags: args.tags }),
    }, who, async (found) => {
      const done = await this.#update(found, args, who);
      const after = await this.#o.store.table('context').get(args.name);
      if (after !== undefined) await owners.history.record(args.name, 'edit', after, { by: who.actor, run: who.run }, found);
      return done;
    });
  }

  /** Write an edit of a memory (the rights were checked). */
  async #update(record: ContextRecord, args: UpdateMemoryArgs, who: Asking): Promise<{ name: QualifiedName }> {
    if (record.origin?.type !== 'memory') { throw reject(403, 'NOT_A_MEMORY', `${args.name} is not a memory; only memories can be edited`); }
    if (this.#o.owners === undefined && record.origin.author !== who.actor) { throw reject(403, 'NOT_YOUR_MEMORY', 'only the person who wrote a memory can edit it'); }
    guardReach(args, record.origin.scope.to === 'everyone', who);
    const title = args.title?.trim();
    const description = title === undefined || title === '' ? record.decl.description : title;
    const content = args.text ?? record.decl.content;
    // new words that leave only a title, or too little to be useful, are refused with what is missing
    if (args.text !== undefined || args.title !== undefined) {
      this.#mustFit({ title: description, question: args.question ?? record.decl.question, content, source: record.origin.author });
    }
    const cleared = new Set<string>(args.clear ?? []);
    const kept = Object.fromEntries(Object.entries(record.decl).filter(([key]) => !cleared.has(key)));
    // a cleared option goes back to what a plain memory has
    const decl: ContextDecl = ContextDecl.parse({
      ...this.#decl(args.name, { description }), ...kept, ...declOptions(args), description, ...(content === undefined ? {} : { content }),
      // a summary that only repeated the title follows a new one
      ...(args.summary === undefined && !cleared.has('summary') && record.decl.summary === record.decl.description ? { summary: description } : {}),
      ...(args.about === undefined ? {} : { links: args.about.map((to) => ({ to, relation: 'about' as const, weight: ABOUT_WEIGHT })) }),
    });
    // an edit keeps the memory's status and what the hub found about it (a changed text is filled and checked again)
    const updated: ContextRecord = {
      ...this.#record(args.name, decl, record.origin), ...carriedFields(record), status: record.status,
      ...(record.statusReason === undefined ? {} : { statusReason: record.statusReason }), ...(record.statusHistory === undefined ? {} : { statusHistory: record.statusHistory }),
    };
    await this.#o.store.table('context').put(updated);
    await this.#o.graph().derive(updated);
    await this.#o.indexer().upsert(contextIndexItems(args.name, decl, HUB_SYSTEM), { vectors: 'background' });
    this.#o.onContext?.(args.name);
    this.#o.log.info('context.memory.updated', { name: args.name, fields: Object.keys(args).filter((key) => key !== 'name').length });
    return { name: args.name };
  }

  async forget(name: QualifiedName, who: Asking): Promise<ForgetResult> {
    const record = await this.#visible(name, who);
    if (record.origin?.type !== 'memory') { throw reject(403, 'NOT_A_MEMORY', `${name} is not a memory; only memories can be forgotten`); }
    if (record.status === 'hidden') { return { ok: false }; }
    const owners = this.#o.owners?.();
    if (owners !== undefined) {
      // its owner or a manager forgets at once (a model only in its person's own groups); anyone else who may add there proposes
      const decided = await owners.hideOrPropose(record, who, 'Forgotten.');
      if (decided.proposal !== undefined) return { ok: false, proposal: decided.proposal };
      this.#o.log.info('context.forgotten', { name });
      return { ok: true };
    }
    // forgetting hides the memory (it stays indexed, so an admin can find and restore it; searches leave hidden items out)
    await this.#o.store.table('context').put({ ...withStatus(record, 'hidden', { by: who.actor, reason: 'Forgotten.', at: this.#o.clock() }), updatedAt: this.#o.clock() });
    this.#o.onContext?.(name);
    this.#o.log.info('context.forgotten', { name });
    return { ok: true };
  }

  async list(query: ContextQuery, who: Asking): Promise<Page<ContextRecord>> {
    // what the person may see: by memory scope, and by group once groups are on
    const asker = await this.#o.owners?.().asker(who);
    // newest first; equal times fall back to the key (the name), so the scan order is stable across pages
    return filteredPage(this.#o.store.table('context'), {
      order: [['updatedAt', 'desc']], limit: query.limit ?? PAGE_SIZE, ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
    }, (record) => (asker === undefined ? seesOrigin(record.origin, who) : maySee(record, asker)));
  }

  async item(name: QualifiedName, who: Asking): Promise<ContextItemView> {
    const found = await this.#visible(name, who);
    const [record, links, backlinks] = await Promise.all([
      this.#o.dynamic?.().resolve(found, { session: who.session, actor: who.actor }) ?? found, this.#o.graph().links(name), this.#o.graph().backlinks({ kind: 'context', name }),
    ]);
    const text = record.decl.content;
    if (text === undefined) { return { record, links, backlinks }; }
    // a dynamic item's size is known once its system wrote it
    const sized = found.decl.content === undefined ? { ...record, tokens: { full: estimateTokens(text), summary: estimateTokens(record.decl.summary ?? record.decl.description) } } : record;
    return { record: sized, links, backlinks, text };
  }

  async link(input: { from: QualifiedName; to: LinkTarget; relation: DeclarableRelation; weight: number }, who: Asking): Promise<ContextLink> {
    await this.#visible(input.from, who);
    const made = await this.#o.graph().author({ ...input, by: who.actor });
    this.#o.onContext?.(input.from);
    return made;
  }

  async unlink(key: Pick<ContextLink, 'from' | 'toKey' | 'relation'>, who: Asking): Promise<boolean> {
    await this.#visible(key.from, who);
    const edge = (await this.#o.graph().links(key.from)).find((candidate) => candidate.toKey === key.toKey && candidate.relation === key.relation);
    if (edge === undefined) { return false; }
    if (edge.source !== 'authored') { throw reject(403, 'NOT_AUTHORED', `that ${edge.relation} link comes from ${edge.source === 'declared' ? 'the item itself' : `the hub (${edge.source})`}; only links people drew can be removed`); }
    const removed = await this.#o.graph().remove(key);
    if (removed) { this.#o.onContext?.(key.from); }
    return removed;
  }

  async sectionsChanged(uri: ResourceUri, changed: readonly SectionKey[], removed: readonly SectionKey[] = []): Promise<number> {
    const touched = new Set<string>([...changed, ...removed]);
    const gone = new Set<string>(removed);
    const made = (await this.#madeFrom(uri)).filter((record) => record.origin?.type === 'resource' && record.origin.section !== undefined && touched.has(record.origin.section));
    const live = new Map<SectionKey, ContextRecord>();
    for (const record of made) {
      if (record.origin?.type !== 'resource' || record.origin.section === undefined) { continue; }
      // its section went away: it keeps working until an admin confirms the removal
      if (gone.has(record.origin.section)) { await this.#proposeRemoval(record, { actor: this.#o.hubActor, admin: true }, `${uri} no longer has the section it was made from.`); continue; }
      if (record.origin.copy === 'live') { live.set(record.origin.section, record); continue; }
      if (!record.stale) { await this.#o.store.table('context').put({ ...record, stale: true, updatedAt: this.#o.clock() }); this.#o.onContext?.(record.name); }
    }
    if (live.size > 0) {
      const [sample] = live.values();
      // the hub remakes what a person already made, with the options they were allowed to set
      const who: Asking = { actor: this.#o.hubActor, admin: true };
      const kept = await this.#o.reader().outline(uri, who);
      const still = [...live.keys()].filter((key) => kept.some((section) => section.key === key));
      if (still.length > 0) {
        await this.fromResource(ContextFromResourceArgs.parse({
          uri, sections: still, copy: 'live', ...(sample?.decl.weight === undefined ? {} : { weight: sample.decl.weight }), ...(sample?.decl.inject === undefined ? {} : { inject: sample.decl.inject }),
        }), who);
      }
    }
    this.#o.log.info('context.sections.changed', { uri, items: made.length, live: live.size });
    return made.length;
  }

  /** The items of one section: one, or a chain of pieces when it is long. */
  #pieces(section: Section, text: string, at: { args: ContextFromResourceArgs; parent: QualifiedName; name: string; origin: ContextOrigin; also?: readonly SectionKey[] }): Made[] {
    const { args, parent, origin } = at;
    const maxChars = this.#o.settings.FNLOOM_CONTEXT_PIECE_TOKENS * CHARS_PER_TOKEN;
    // every piece starts with where it is: the resource's name and the section's heading path
    const pieces = piecesOf(text, maxChars).map((piece) => withBreadcrumb(piece, section.path, at.name));
    const sections = [section.key, ...(at.also ?? [])];
    const identity = `${args.uri}#${section.key}`;
    const names = pieces.map((_piece, i) => madeName(RESOURCE, `${at.name} ${section.title}${i === 0 ? '' : ` ${i + 1}`}`, i === 0 ? identity : `${identity}~${i + 1}`));
    const title = section.path.length > 0 ? section.path.join(' > ') : section.title;
    return pieces.map((piece, i) => {
      const name = names[i] ?? parent;
      const next = names[i + 1];
      const decl = this.#decl(name, {
        description: `${title}${pieces.length > 1 ? ` (part ${i + 1} of ${pieces.length})` : ''}, from ${at.name}`, content: piece, parent,
        ...(next === undefined ? {} : { next }), ...declOptions(sectionOptions(args)),
      });
      return { record: this.#record(name, decl, origin), edges: sections.map((key) => ({ to: { kind: 'resource' as const, uri: args.uri, section: key }, relation: 'about' as const, weight: ABOUT_WEIGHT })) };
    });
  }

  /** The resource-level item: the outline of the sections made, the parent of each. */
  #parentItem(at: { args: ContextFromResourceArgs; parent: QualifiedName; name: string; origin: ContextOrigin; sections: readonly Section[]; children: readonly Made[]; related: readonly QualifiedName[] }): Made {
    const { args, parent } = at;
    const outline = at.sections.map((section) => `${'  '.repeat(Math.max(0, section.path.length - 1))}- ${section.title}`).join('\n');
    const first = at.children[0]?.record.name;
    const decl = this.#decl(parent, {
      description: `${at.name}: what it holds, section by section`, content: `${at.name} (${args.uri})\n\n${outline}`,
      ...declOptions(args),
      ...(first === undefined ? {} : { next: first }),
    });
    return {
      record: this.#record(parent, decl, at.origin),
      edges: [
        { to: { kind: 'resource', uri: args.uri }, relation: 'about', weight: ABOUT_WEIGHT },
        ...at.related.map((name) => ({ to: { kind: 'context', name } satisfies LinkTarget, relation: 'related' as const, weight: RELATED_WEIGHT })),
      ],
    };
  }

  /** The least real content an item needs (`FNLOOM_CONTEXT_MIN_CHARS`). */
  get #minChars(): number {
    return this.#o.settings.FNLOOM_CONTEXT_MIN_CHARS ?? DEFAULT_CONTEXT_MIN_CHARS;
  }

  /** Refuse (422 `CONTEXT_UNFIT`, saying what is missing) a written item that is only a title, too small, or untitled. */
  #mustFit(input: Parameters<typeof contextFit>[0]): void {
    const fit = contextFit(input, { minChars: this.#minChars });
    if (!fit.fits) { throw reject(422, 'CONTEXT_UNFIT', `Not kept: ${fit.reason}`); }
  }

  /** A context declaration with the defaults every made item shares. */
  #decl(name: QualifiedName, fields: Partial<ContextDecl> & Pick<ContextDecl, 'description'>): ContextDecl {
    const local = name.slice(name.indexOf('/') + 1);
    return {
      name: local, imports: [], fns: [], suggestFns: [], suggest: 'both', visible: 'both', tags: [], ...fields,
      ...(fields.content === undefined ? {} : { summary: fields.summary ?? fields.description }),
    };
  }

  /** A made item's record. */
  #record(name: QualifiedName, decl: ContextDecl, origin: ContextOrigin): ContextRecord {
    const content = decl.content ?? '';
    return {
      name, system: HUB_SYSTEM, origin, decl, status: 'active', lastModified: decl.lastModified ?? this.#o.clock(), mentions: { context: [], fns: [] }, stale: false, updatedAt: this.#o.clock(),
      tokens: { full: estimateTokens(content), summary: estimateTokens(decl.summary ?? decl.description) },
    };
  }

  /** The resource-level items made from resources a resource links to. */
  async #relatedTo(uris: readonly ResourceUri[]): Promise<QualifiedName[]> {
    if (uris.length === 0) { return []; }
    const rows = await madeItems(this.#o.store, [...madeFromFilters(uris), { field: 'originSection', op: 'empty' }]);
    return rows.filter((record) => record.origin?.type === 'resource' && record.origin.section === undefined).map((record) => record.name);
  }

  /** Every item made from one resource. */
  async #madeFrom(uri: ResourceUri): Promise<ContextRecord[]> {
    const rows = await madeItems(this.#o.store, madeFromFilters([uri]));
    return rows.filter((record) => record.origin?.type === 'resource' && record.origin.uri === uri);
  }

  /**
   * Its source went away: the item waits for an admin to confirm its removal (`pending_removal`), working as before
   * meanwhile. One never approved (`pending_approval`) is removed at once; one already pending stays as it is.
   */
  async #proposeRemoval(record: ContextRecord, who: Asking, reason: string): Promise<void> {
    if (record.status === 'pending_removal') { return; }
    if (record.status === 'pending_approval') { await this.#drop(record.name); return; }
    await this.#o.store.table('context').put(withStatus(record, 'pending_removal', { by: who.actor, reason, at: this.#o.clock() }));
    this.#o.onContext?.(record.name);
  }

  /** Remove a made item, its edges and its index entry. */
  async #drop(name: QualifiedName): Promise<void> {
    const { store, graph, indexer } = this.#o;
    await graph().replaceResourceLinks(name, []);
    for (const edge of await graph().links(name)) { await graph().remove(edge); }
    await store.table('context').remove(name);
    await removePlanRows(store, name);
    await indexer().remove('context', [name]);
  }

  /** The scope a memory is written for. */
  #scope(scope: RememberArgs['scope'], who: Asking): MemoryScope {
    switch (scope) {
      case 'session':
        if (who.session === undefined) { throw reject(422, 'NO_SESSION', 'a session memory can only be written from a chat session; remember it for the person or everyone'); }
        return { to: 'session', session: who.session };
      case 'user': return { to: 'user', user: who.actor };
      case 'everyone': return { to: 'everyone' };
    }
  }

  /** An item the person may see (by its memory scope, and by its group once groups are on), or 404. */
  async #visible(name: QualifiedName, who: Asking): Promise<ContextRecord> {
    const record = await this.#o.store.table('context').get(name);
    const owners = this.#o.owners?.();
    if (record === undefined || !seesOrigin(record.origin, who) || (owners !== undefined && !(await owners.sees(record, who)))) { throw reject(404, 'NO_CONTEXT', `there is no context ${name}`); }
    return record;
  }
}

/**
 * Refuse the options that load or offer context without anyone asking, where they would reach too far. Hub-made
 * context (a memory, context made from a resource) is injected into agents' system prompts (`inject`) only when an
 * admin sets it by hand, never through a model: text a model wrote (or a prompt planted in a page it read) must never
 * land in every later prompt. On context everyone sees, only an admin, by hand, offers a `/command`.
 */
export function guardReach(options: ContextOptions, wide: boolean, who: Asking): void {
  if (options.inject !== undefined) {
    if (who.run !== undefined) { throw reject(403, 'INJECT_BY_HAND', 'a model cannot inject context into prompts; an admin sets "Inject into" on the context page'); }
    if (who.admin !== true) { throw reject(403, 'ADMIN_ONLY', 'only an admin, by hand, can inject context into agents’ prompts'); }
  }
  if (wide && options.command !== undefined && (who.admin !== true || who.run !== undefined)) {
    throw reject(403, 'ADMIN_ONLY', 'only an admin, by hand, can give context everyone sees a /command');
  }
}

/**
 * The context the hub made (memory, context made from resources) that is on and that a viewer may see, for what
 * system manifests can't list: the composer's `/command`s (`commands`: only the items that are commands). Found in the
 * database by origin (and command): the hub's context holds every memory anyone saved.
 */
export async function visibleMade(store: HubStore, viewer: ContextViewer, options: { readonly commands?: boolean } = {}): Promise<ContextRecord[]> {
  const filters: MadeFilter[] = [{ field: 'originType', op: 'notEmpty' }, ...(options.commands === true ? [{ field: 'command', op: 'notEmpty' } as const] : [])];
  return (await madeItems(store, filters))
    .filter((record) => record.origin !== undefined && (options.commands !== true || record.decl.command !== undefined) && !contextOff(record) && seesOrigin(record.origin, viewer));
}

/** The context options a person gave, as the declaration fields they set (a `/command` takes no arguments). */
export function declOptions(options: ContextOptions): Partial<ContextDecl> {
  const { command, ...rest } = options;
  const fields: Partial<ContextDecl> = {};
  if (rest.weight !== undefined) { fields.weight = rest.weight; }
  if (rest.summary !== undefined) { fields.summary = rest.summary; }
  if (rest.tags !== undefined) { fields.tags = rest.tags; }
  if (rest.fns !== undefined) { fields.fns = rest.fns; }
  if (rest.suggestFns !== undefined) { fields.suggestFns = rest.suggestFns; }
  if (rest.inject !== undefined) { fields.inject = rest.inject; }
  if (rest.visible !== undefined) { fields.visible = rest.visible; }
  if (rest.suggest !== undefined) { fields.suggest = rest.suggest; }
  if (rest.parent !== undefined) { fields.parent = rest.parent; }
  if (command !== undefined) { fields.command = { name: command, args: [] }; }
  return fields;
}

/** The options a resource's section items take from the request: all but the `/command`, which loads the parent. */
function sectionOptions(args: ContextOptions): ContextOptions {
  const { command: _command, ...rest } = args;
  return rest;
}
