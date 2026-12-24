/**
 * Context owners and groups on the hub store: the group tree and its rules,
 * edits, moves and changes of owner (at once, or as proposals), proposals decided whole or field by field, and the
 * history every change writes, with revert and undo.
 *
 * Everything here asks as one person (`OwnerAsker`, from `asker`): what they may see, change at once, or only propose
 * (`rights.ts`). A model's write lands at once only in its person's own groups; anywhere else it is a proposal.
 */
import { reject } from '@ayepi/core';
import type { Logger } from '@ayepi/log';
import {
  CONTEXT_PATCH_FIELDS, ContextDecl, contextFit, DEFAULT_CONTEXT_MIN_CHARS, defaultGroup, groupLineage, levelReaches, mintId, personGroupId, personOfGroup, qualify, secureRandom, splitName, withStatus, WELL_KNOWN_GROUPS,
  type ActorId, type ContextBulkResult, type ContextChangeAction, type ContextDecideArgs, type ContextDecideResult, type ContextEditArgs, type ContextGroupAddArgs, type ContextGroupId,
  type ContextGroupRecord, type ContextGroupRemoveArgs, type ContextGroupSwitchArgs, type ContextGroupTree, type ContextGroupUpdateArgs, type ContextGroupView, type ContextHistoryPage, type ContextHistoryQuery,
  type ContextMoveArgs, type ContextOwnerSetArgs, type ContextPatch, type ContextPatchField, type ContextProposalId, type ContextProposalItem, type ContextProposalPart, type ContextProposalRecord,
  type ContextProposalsPage, type ContextProposalsQuery, type ContextProposalView, type ContextRecord, type ContextRevertArgs, type ContextSnapshot, type ContextWriteResult,
  type IdRandom, type MemoryScope, type QualifiedName, type RunId, type ShareRule,
} from '@fnloom/core';
import type { NotificationInput } from '../chat/index.ts';
import type { ContextGraph } from '../contextor/index.ts';
import type { Indexer } from '../index/index.ts';
import { contextIndexItems } from '../index/indexer.ts';
import { sha256Hex } from '../link/keys.ts';
import type { Asking } from '../resources/index.ts';
import { estimateTokens } from '../resources/rules.ts';
import type { HubStore, Where } from '../store/index.ts';
import type { PeopleRules } from '../access/people.ts';
import { activeAdmins } from '../api/events.ts';
import { allRows, firstRow, rows } from '../store/rows.ts';
import { ContextHistory, type ChangeMeta, type ContextUsed } from './history.ts';
import type { PairRule } from '../questions/duplicates.ts';
import { changeMode, decidersOf, manages, maySee, modelOutside, ownerAsker, ownGroup, owns, placed, textEditable, type OwnerAsker } from './rights.ts';
import type { ContextDecision } from '../bus.ts';

/** How many proposals a page holds when the query doesn't say. */
const PROPOSAL_PAGE = 50;
/** What a read that only matches proposals leaves out of each: what they change and why. */
const MATCH_ONLY = { changes: [], parts: undefined, evidence: undefined, reason: '' } as const;
/** One day. */
const DAY = 86_400_000;

/** What makes two proposals the same: their kind and the items they touch. */
const proposalKey = (one: { readonly kind: ContextProposalRecord['kind']; readonly items: readonly string[] }): string => `${one.kind}:${[...one.items].sort().join(',')}`;

/** The proposals list's order: newest first, then by id. */
const newestFirst = (a: Pick<ContextProposalRecord, 'createdAt' | 'id'>, b: Pick<ContextProposalRecord, 'createdAt' | 'id'>): number =>
  b.createdAt - a.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
/** The longest text a proposal shows of an item. */
const DETAIL_TEXT = 4_000;

/** What the service needs. */
export interface ContextOwnersDeps {
  readonly store: HubStore;
  /**
   * One person or several (`access/people.ts`): naming anyone but the owner, or a group, needs its capability. Absent
   * (a test), no such rule.
   */
  readonly people?: Pick<PeopleRules, 'onlyOwn' | 'othersRefusal' | 'severalPeople' | 'shownActors'>;

  readonly clock: () => number;
  readonly log: Logger;
  readonly hubActor: ActorId;
  readonly graph: () => Pick<ContextGraph, 'derive' | 'author'>;
  readonly indexer: () => Pick<Indexer, 'upsert' | 'remove'>;
  readonly onContext?: (name: QualifiedName) => void;
  /** Told after someone decides proposals (the auditable event `context.decision`). */
  readonly onDecided?: (decided: ContextDecision) => void;
  /** Told after a context group is added, changed, turned off or on, or removed (the auditable event `permission.changed`). */
  readonly onGroupChanged?: (changed: { readonly by: ActorId; readonly group: ContextGroupId; readonly action: GroupChangeAction }) => void;
  /** Tell someone something (the inbox). */
  readonly notify?: (input: NotificationInput) => Promise<unknown>;
  /** Point the links into a merged-away item, its mentions and its own drawn links at the kept one (`ContextReview.moveLinks`). */
  readonly moveLinks?: (keep: QualifiedName, drop: QualifiedName, by: ActorId) => Promise<void>;
  /** Told of each item written, and by whom (`ContextUsed`). */
  readonly used?: ContextUsed;
  /** How long an open proposal waits before it expires (days). */
  readonly proposalDays: number;
  readonly random?: IdRandom;
  /** The least real content an item's words need (`FNLOOM_CONTEXT_MIN_CHARS`, `contextFit`). */
  readonly contextMinChars?: number;
}

/** What happened to a group, as the auditable event says: `deleted` is a removal with everything in it. */
export type GroupChangeAction = 'added' | 'updated' | 'removed' | 'switched-off' | 'switched-on' | 'deleted';

/** A proposal to make: everything but what the service fills. */
export type ProposalInput = Omit<ContextProposalRecord, 'id' | 'status' | 'createdAt' | 'expiresAt' | 'group' | 'decider' | 'items'> & {
  /** The items it is about; its deciders come from them (`decidersOf`) unless `group` is given. */
  readonly about: readonly ContextRecord[];
  readonly group?: ContextGroupId;
  readonly decider?: ActorId;
};

/** The fields of a patch that are set. */
function patchFields(patch: ContextPatch): ContextPatchField[] {
  return CONTEXT_PATCH_FIELDS.filter((field) => patch[field] !== undefined);
}

/** The fields of an item a patch would change, as they are now (what a proposal shows as "before"). */
export function beforeOf(record: ContextRecord, patch: ContextPatch, hub: ActorId): ContextPatch {
  const before: ContextPatch = {};
  const place = placed(record, hub);
  for (const field of patchFields(patch)) {
    switch (field) {
      case 'title': before.title = record.decl.description; break;
      case 'text': if (record.decl.content !== undefined && record.decl.content !== '') before.text = record.decl.content; break;
      case 'question': if (record.decl.question !== undefined) before.question = record.decl.question; break;
      case 'when': if (record.decl.when !== undefined) before.when = record.decl.when; break;
      case 'tags': before.tags = record.decl.tags; break;
      case 'group': before.group = place.group; break;
      case 'owner': before.owner = place.owner; break;
      case 'status': if (record.status === 'active' || record.status === 'hidden') before.status = record.status; break;
      case 'validUntil': before.validUntil = record.validUntil ?? null; break;
      case 'link': break;
    }
  }
  return before;
}

/** The scope a memory has in a group: its own in its author's groups, everyone's anywhere else (the group then decides who sees it). */
export function scopeInGroup(scope: MemoryScope, author: ActorId, group: ContextGroupId, groupOf: (id: ContextGroupId) => Pick<ContextGroupRecord, 'parent' | 'owner'> | undefined): MemoryScope {
  const authors = personOfGroup(group) === author || groupLineage(group, groupOf).some((id) => personOfGroup(id) === author || groupOf(id)?.owner === author);
  if (authors) return scope.to === 'everyone' ? { to: 'user', user: author } : scope;
  return { to: 'everyone' };
}

/** Context owners and groups over the store. */
export class ContextOwnership {
  readonly history: ContextHistory;
  readonly #deps: ContextOwnersDeps;

  constructor(deps: ContextOwnersDeps) {
    this.#deps = deps;
    this.history = new ContextHistory({ store: deps.store, clock: deps.clock, used: deps.used, ...(deps.random === undefined ? {} : { random: deps.random }) });
  }

  get hubActor(): ActorId {
    return this.#deps.hubActor;
  }

  // ─── Who asks ───────────────────────────────────────────────────────────────

  /** The group rows, by id. */
  async rows(): Promise<Map<ContextGroupId, ContextGroupRecord>> {
    return new Map((await allRows(this.#deps.store.table('contextGroups'))).map((row) => [row.id, row]));
  }

  /** A group's row, or its well-known default. */
  async group(id: ContextGroupId): Promise<ContextGroupRecord | undefined> {
    return (await this.#deps.store.table('contextGroups').get(id)) ?? defaultGroup(id, this.#deps.hubActor, this.#deps.clock());
  }

  /** Who asks, with their level in every group. */
  async asker(who: Asking): Promise<OwnerAsker> {
    const { store, hubActor } = this.#deps;
    const [person, memberships, rows] = await Promise.all([
      store.table('actors').get(who.actor), allRows(store.table('memberships'), { where: { user: who.actor } }), this.rows(),
    ]);
    const admin = who.admin ?? (person?.kind === 'user' && person.role === 'admin');
    return ownerAsker({
      actor: who.actor, admin: admin || who.actor === hubActor, groups: new Set(memberships.map((m) => m.group)), run: who.run, session: who.session,
      rows, hub: hubActor, defaults: (id) => defaultGroup(id, hubActor, 0),
    });
  }

  /** Write a well-known group's row the first time it is needed (its parent first). */
  async ensureGroup(id: ContextGroupId): Promise<ContextGroupRecord | undefined> {
    const table = this.#deps.store.table('contextGroups');
    const stored = await table.get(id);
    if (stored !== undefined) return stored;
    const made = defaultGroup(id, this.#deps.hubActor, this.#deps.clock());
    if (made === undefined) return undefined;
    if (made.parent !== undefined) await this.ensureGroup(made.parent);
    await table.put(made);
    return made;
  }

  // ─── Writing items ──────────────────────────────────────────────────────────

  /** Store an item, its edges and index rows, record the change, and say it changed. */
  async persist(record: ContextRecord, action: ContextChangeAction, meta: ChangeMeta, before?: ContextRecord): Promise<ContextRecord> {
    // whoever writes it (an edit, a decided proposal, a revert), an item given a new owner or a memory a new person
    // keeps to the hub's people rules
    await this.#deps.people?.onlyOwn(changedPeople(record, before));
    const written = await this.#deps.store.table('context').put(record);
    await this.#deps.graph().derive(written);
    await this.#deps.indexer().upsert(contextIndexItems(written.name, written.decl, written.system), { vectors: 'background' });
    await this.history.record(written.name, action, written, meta, before);
    this.#deps.onContext?.(written.name);
    return written;
  }

  /**
   * Where a new item someone writes goes, and what it starts as: their own group by default (`people/<person>`),
   * `shared` for everyone's, or the group they name. A person needs `add` there; a model's item outside its person's
   * own groups waits for a manager (`pending_approval`, in Review).
   */
  async placeNew(input: { readonly group?: ContextGroupId | undefined; readonly everyone?: boolean }, who: Asking): Promise<{ readonly group: ContextGroupId; readonly owner: ActorId; readonly pending: boolean }> {
    const asker = await this.asker(who);
    const group = input.group ?? (input.everyone === true ? WELL_KNOWN_GROUPS.shared : personGroupId(who.actor));
    if (asker.group(group) === undefined || (asker.level(group) === undefined && !ownGroup(group, asker))) throw reject(404, 'NO_GROUP', `there is no context group ${group}`);
    if (!levelReaches(asker.level(group), 'add') && !ownGroup(group, asker)) throw reject(403, 'NO_ADD', `you can't add context to ${await this.#pathText(group)}; ask one of its managers`);
    await this.ensureGroup(group);
    return { group, owner: who.actor, pending: modelOutside(group, asker) };
  }

  /** The scope a memory gets in a group (`scopeInGroup`). */
  async scopeFor(scope: MemoryScope, author: ActorId, group: ContextGroupId): Promise<MemoryScope> {
    const rows = await this.rows();
    return scopeInGroup(scope, author, group, (id) => rows.get(id) ?? defaultGroup(id, this.#deps.hubActor));
  }

  /**
   * Hide an item at once (its owner or a manager; a model only in its person's own groups), or propose hiding it to
   * whoever decides (anyone else who may add in its group). `options.run` files the change (or the proposal) under a run
   * when the rights are a person's own (`who` without a run: a person's own call, still undone with its run).
   */
  async hideOrPropose(record: ContextRecord, who: Asking, reason: string, options: { readonly run?: RunId | undefined } = {}): Promise<{ readonly proposal?: ContextProposalId }> {
    const asker = await this.asker(who);
    const mode = changeMode(record, asker);
    if (mode.mode === 'refused') throw reject(403, 'NO_EDIT', mode.why);
    const patch: ContextPatch = { status: 'hidden' };
    const run = options.run ?? who.run;
    if (mode.mode === 'propose') {
      const proposal = await this.propose({ kind: 'edit', about: [record], changes: [{ name: record.name, patch, before: beforeOf(record, patch, this.#deps.hubActor) }], by: who.actor, ...(run === undefined ? {} : { run }), reason });
      return { proposal: proposal.id };
    }
    await this.#applyFields(record, patch, ['status'], { by: who.actor, run, reason }, 'status');
    return {};
  }

  /** Tell the managers of an item's group that it waits for their approval. */
  async tellManagers(record: ContextRecord): Promise<void> {
    if (this.#deps.notify === undefined) return;
    const { group } = placed(record, this.#deps.hubActor);
    for (const user of await this.#managersOf(group)) {
      await this.#deps.notify({
        user, reason: 'context', title: 'Context waits for your approval', body: `${record.decl.description}: approve or hide it in Context › Review.`,
        link: { context: '', tab: 'review' }, key: 'context-approvals',
      }).catch((error: unknown) => { this.#deps.log.warn('context.approval.notify-failed', { user, error: error instanceof Error ? error.message : String(error) }); });
    }
  }

  /** An item a person may see, or 404. */
  async #visible(name: QualifiedName, asker: OwnerAsker): Promise<ContextRecord> {
    const record = await this.#deps.store.table('context').get(name);
    if (record === undefined || !maySee(record, asker)) throw reject(404, 'NO_CONTEXT', `there is no context ${name}`);
    return record;
  }

  /** Whether a person may see an item (for the other modules). */
  async sees(record: ContextRecord, who: Asking): Promise<boolean> {
    return maySee(record, await this.asker(who));
  }

  /**
   * `hub/ctx_edit` (and `hub/memory_update`): new words for an item, at once for its owner or a manager (a model only
   * in its person's own groups), else a proposal.
   */
  async edit(args: ContextEditArgs, who: Asking, apply?: (record: ContextRecord) => Promise<unknown>): Promise<ContextWriteResult> {
    const asker = await this.asker(who);
    const record = await this.#visible(args.name, asker);
    if (!textEditable(record)) throw reject(403, 'NOT_EDITABLE', `${args.name} takes its words from ${record.origin?.type === 'resource' ? 'its resource' : `its system (${record.system})`}; change them there`);
    const mode = changeMode(record, asker);
    if (mode.mode === 'refused') throw reject(403, 'NO_EDIT', mode.why);
    const patch: ContextPatch = {
      ...(args.title === undefined ? {} : { title: args.title }), ...(args.text === undefined ? {} : { text: args.text }),
      ...(args.question === undefined ? {} : { question: args.question }), ...(args.when === undefined ? {} : { when: args.when }), ...(args.tags === undefined ? {} : { tags: args.tags }),
    };
    // new words that leave only a title, or too little to be useful, are refused with what is missing
    const unfit = this.wordsUnfit(record, patch);
    if (unfit !== undefined) throw reject(422, 'CONTEXT_UNFIT', `Not changed: ${unfit}`);
    if (mode.mode === 'propose') {
      if (patchFields(patch).length === 0) throw reject(403, 'NO_EDIT', 'only its owner or a manager of its group can change its options; propose new words instead');
      const proposal = await this.propose({ kind: 'edit', about: [record], changes: [{ name: record.name, patch, before: beforeOf(record, patch, this.#deps.hubActor) }], by: who.actor, ...(who.run === undefined ? {} : { run: who.run }), reason: args.reason ?? 'An edit for the owner or a manager to accept.' });
      return { name: record.name, applied: false, proposal: proposal.id };
    }
    if (apply !== undefined) await apply(record);
    else await this.#applyFields(record, patch, patchFields(patch), { by: who.actor, run: who.run, reason: args.reason }, 'edit');
    return { name: record.name, applied: true };
  }

  /** `hub/ctx_move`: items into a group, at once where this person may, else proposed to whoever decides. */
  async move(args: ContextMoveArgs, who: Asking): Promise<ContextBulkResult> {
    const asker = await this.asker(who);
    const result: ContextBulkResult = { changed: [], proposed: [], skipped: [] };
    const target = asker.group(args.group);
    if (target === undefined) throw reject(404, 'NO_GROUP', `there is no context group ${args.group}`);
    const canAdd = levelReaches(asker.level(args.group), 'add') || ownGroup(args.group, asker);
    for (const name of new Set(args.names)) {
      const record = await this.#deps.store.table('context').get(name);
      if (record === undefined || !maySee(record, asker)) { result.skipped.push({ name, reason: 'there is no such context item' }); continue; }
      if (placed(record, this.#deps.hubActor).group === args.group) { result.skipped.push({ name, reason: 'it is in that group already' }); continue; }
      if (!canAdd) { result.skipped.push({ name, reason: `you can't add context to ${await this.#pathText(args.group)}` }); continue; }
      const mode = changeMode(record, asker);
      const direct = mode.mode === 'direct' && !modelOutside(args.group, asker);
      const patch: ContextPatch = { group: args.group };
      if (direct) {
        await this.#applyFields(record, patch, ['group'], { by: who.actor, run: who.run, reason: args.reason }, 'move');
        result.changed.push(name);
      } else if (mode.mode !== 'refused') {
        const proposal = await this.propose({ kind: 'move', about: [record], changes: [{ name, patch, before: beforeOf(record, patch, this.#deps.hubActor) }], by: who.actor, ...(who.run === undefined ? {} : { run: who.run }), reason: args.reason ?? `Move to ${await this.#pathText(args.group)}.` });
        result.proposed.push({ name, proposal: proposal.id });
      } else {
        result.skipped.push({ name, reason: mode.why });
      }
    }
    return result;
  }

  /** `hub/ctx_owner_set`: hand items to another person or group. The new owner must be able to add in the item's group. */
  async setOwner(args: ContextOwnerSetArgs, who: Asking): Promise<ContextBulkResult> {
    const asker = await this.asker(who);
    const result: ContextBulkResult = { changed: [], proposed: [], skipped: [] };
    const actor = await this.#deps.store.table('actors').get(args.owner);
    if (actor === undefined || (actor.kind !== 'user' && actor.kind !== 'group')) throw reject(404, 'NO_ACTOR', `there is no person or group ${args.owner}`);
    await this.#deps.people?.onlyOwn([actor.id]);
    const theirs = actor.kind === 'user' ? await this.asker({ actor: args.owner }) : undefined;
    for (const name of new Set(args.names)) {
      const record = await this.#deps.store.table('context').get(name);
      if (record === undefined || !maySee(record, asker)) { result.skipped.push({ name, reason: 'there is no such context item' }); continue; }
      const { group, owner } = placed(record, this.#deps.hubActor);
      if (owner === args.owner) { result.skipped.push({ name, reason: 'they own it already' }); continue; }
      if (theirs !== undefined && !levelReaches(theirs.level(group), 'add') && !theirs.admin) { result.skipped.push({ name, reason: `${actor.name} can't add context to ${await this.#pathText(group)}` }); continue; }
      const mode = changeMode(record, asker);
      const patch: ContextPatch = { owner: args.owner };
      if (mode.mode === 'direct') {
        await this.#applyFields(record, patch, ['owner'], { by: who.actor, run: who.run, reason: args.reason }, 'owner');
        result.changed.push(name);
      } else if (mode.mode === 'propose') {
        const proposal = await this.propose({ kind: 'owner', about: [record], changes: [{ name, patch, before: beforeOf(record, patch, this.#deps.hubActor) }], by: who.actor, ...(who.run === undefined ? {} : { run: who.run }), reason: args.reason ?? `Hand it to ${actor.name}.` });
        result.proposed.push({ name, proposal: proposal.id });
      } else {
        result.skipped.push({ name, reason: mode.why });
      }
    }
    return result;
  }

  /**
   * Apply some fields of a patch to an item now (no rights checked: the caller did), as one change. The link field
   * draws a link; the rest change the record.
   */
  /**
   * Why new words (a title or text in `patch`) would leave an item unfit to keep (`contextFit`), in words; undefined
   * when they fit or the patch changes no words.
   */
  wordsUnfit(record: ContextRecord, patch: Pick<ContextPatch, 'title' | 'text' | 'question'>): string | undefined {
    if (patch.text === undefined && patch.title === undefined) return undefined;
    const fit = contextFit({
      title: patch.title ?? record.decl.description, question: patch.question ?? record.decl.question, content: patch.text ?? record.decl.content,
      source: record.origin?.type === 'memory' ? record.origin.author : record.origin?.type === 'resource' ? record.origin.uri : record.system,
    }, { minChars: this.#deps.contextMinChars ?? DEFAULT_CONTEXT_MIN_CHARS });
    return fit.fits ? undefined : fit.reason;
  }

  async #applyFields(record: ContextRecord, patch: ContextPatch, fields: readonly ContextPatchField[], meta: ChangeMeta, action: ContextChangeAction): Promise<ContextRecord> {
    const { clock, hubActor } = this.#deps;
    const at = clock();
    let next: ContextRecord = { ...record, decl: { ...record.decl } };
    let words = false;
    const rows = await this.rows();
    const groupOf = (id: ContextGroupId): ContextGroupRecord | undefined => rows.get(id) ?? defaultGroup(id, hubActor);
    for (const field of fields) {
      switch (field) {
        case 'title':
          if (patch.title === undefined) break;
          if (next.decl.summary === next.decl.description) next.decl.summary = patch.title;
          next.decl.description = patch.title;
          if (next.decl.title !== undefined) next.decl.title = patch.title;
          words = true;
          break;
        case 'text': if (patch.text !== undefined) { next.decl.content = patch.text; words = true; } break;
        case 'question': if (patch.question !== undefined) next.decl.question = patch.question; break;
        case 'when': if (patch.when !== undefined) next.decl.when = patch.when; break;
        case 'tags': if (patch.tags !== undefined) next.decl.tags = patch.tags; break;
        case 'group':
          if (patch.group === undefined) break;
          await this.ensureGroup(patch.group);
          next.group = patch.group;
          if (next.origin?.type === 'memory') next.origin = { ...next.origin, scope: scopeInGroup(next.origin.scope, next.origin.author, patch.group, groupOf) };
          break;
        case 'owner': if (patch.owner !== undefined) next.owner = patch.owner; break;
        case 'status': if (patch.status !== undefined) next = withStatus(next, patch.status, { by: meta.by, reason: meta.reason, at }); break;
        case 'validUntil':
          if (patch.validUntil === null) { const { validUntil: _gone, ...rest } = next; next = rest; } else if (patch.validUntil !== undefined) next.validUntil = patch.validUntil;
          break;
        case 'link':
          if (patch.link !== undefined) await this.#deps.graph().author({ from: record.name, to: { kind: 'context', name: patch.link.to }, relation: patch.link.relation, weight: patch.link.weight, by: meta.by });
          break;
      }
    }
    if (words) {
      const content = next.decl.content ?? '';
      next = { ...next, lastModified: at, tokens: { full: estimateTokens(content), summary: estimateTokens(next.decl.summary ?? next.decl.description) } };
    }
    return this.persist({ ...next, updatedAt: at }, action, meta, record);
  }

  // ─── Findings of the background check ───────────────────────────────────────

  /** The person whose own group an item lives in (theirs alone), or undefined for an item in a shared group. */
  personalOf(record: ContextRecord, rows: ReadonlyMap<ContextGroupId, ContextGroupRecord>): ActorId | undefined {
    const { hubActor } = this.#deps;
    const groupOf = (id: ContextGroupId): ContextGroupRecord | undefined => rows.get(id) ?? defaultGroup(id, hubActor);
    for (const id of groupLineage(placed(record, hubActor).group, groupOf)) {
      const person = personOfGroup(id);
      if (person !== undefined) return person;
    }
    return undefined;
  }

  /**
   * How the background check may compare two items (`PairRule`): never two people's personal items; a person's own
   * against a shared item only when that person can see it (and only theirs is flagged); one person's own items as
   * theirs (a contradiction proposes the newer replaces the older); anything else as before.
   */
  async pairRule(a: ContextRecord, b: ContextRecord): Promise<PairRule> {
    const rows = await this.rows();
    const pa = this.personalOf(a, rows);
    const pb = this.personalOf(b, rows);
    if (pa !== undefined && pb !== undefined) return pa === pb ? 'same-person' : 'none';
    if (pa !== undefined) return maySee(b, await this.asker({ actor: pa })) ? 'only-a' : 'none';
    if (pb !== undefined) return maySee(a, await this.asker({ actor: pb })) ? 'only-b' : 'none';
    return 'both';
  }

  /** A person's newer item contradicts their own older one: propose hiding the older (the person decides). */
  async supersede(older: ContextRecord, newer: ContextRecord, evidence: { readonly similarity?: number; readonly disagree: number; readonly model: string }): Promise<void> {
    const patch: ContextPatch = { status: 'hidden' };
    await this.propose({
      kind: 'supersede', about: [older, newer], changes: [{ name: older.name, patch, before: beforeOf(older, patch, this.#deps.hubActor) }], by: this.#deps.hubActor,
      reason: `"${newer.decl.description}" is newer and says otherwise than "${older.decl.description}": hide the older one, or reject to keep both.`,
      evidence: { ...(evidence.similarity === undefined ? {} : { similarity: evidence.similarity }), answers: { disagree: evidence.disagree }, model: evidence.model },
    });
  }

  /** An item a person owns answers several questions: propose splitting it (the person decides), instead of splitting it at once. */
  async proposeSplit(record: ContextRecord, parts: readonly ContextProposalPart[], model: string, options: { readonly sweep?: boolean; readonly by?: ActorId } = {}): Promise<ContextProposalRecord> {
    return (await this.offerSplit(record, parts, model, options)).proposal;
  }

  /** `proposeSplit`, saying whether the proposal is new. */
  async offerSplit(record: ContextRecord, parts: readonly ContextProposalPart[], model: string, options: { readonly sweep?: boolean; readonly by?: ActorId } = {}): Promise<{ readonly proposal: ContextProposalRecord; readonly made: boolean }> {
    const patch: ContextPatch = { status: 'hidden' };
    return this.offer({
      kind: 'split', about: [record], changes: [{ name: record.name, patch, before: beforeOf(record, patch, this.#deps.hubActor) }], parts: [...parts], by: options.by ?? this.#deps.hubActor,
      ...(options.sweep === true ? { sweep: true } : {}),
      reason: `It answers ${String(parts.length)} separate questions; as separate items each is found on its own.`, evidence: { model },
    }, options.sweep === true ? { quiet: true } : {});
  }

  // ─── Groups ─────────────────────────────────────────────────────────────────

  /** A group's names from the top down. */
  #path(id: ContextGroupId, groupOf: (id: ContextGroupId) => ContextGroupRecord | undefined): string[] {
    return groupLineage(id, groupOf).reverse().map((one) => groupOf(one)?.name ?? one);
  }

  async #pathText(id: ContextGroupId): Promise<string> {
    const rows = await this.rows();
    return this.#path(id, (one) => rows.get(one) ?? defaultGroup(one, this.#deps.hubActor)).join(' › ');
  }

  /** `hub/ctx_groups`: the groups this person can see, parents first, with their level, items and open proposals. */
  async tree(who: Asking): Promise<ContextGroupTree> {
    const { store, hubActor } = this.#deps;
    const asker = await this.asker(who);
    const rows = await this.rows();
    const ids = new Set<ContextGroupId>([...Object.values(WELL_KNOWN_GROUPS), ...rows.keys(), personGroupId(who.actor)]);
    ids.add('systems/hub');
    for (const system of await allRows(store.table('systems'))) ids.add(`systems/${system.name}`);
    // the open proposals (they expire, so they stay few), without their changes and evidence: only who decides them counts here
    await this.#expireProposals();
    const proposals = await allRows(store.table('contextProposals'), { where: { status: 'open' }, unread: { changes: [], evidence: undefined } });
    // a person's group is named after them while it keeps its default name (their id)
    const named = async (group: ContextGroupRecord): Promise<ContextGroupRecord> => {
      const person = personOfGroup(group.id);
      if (person === undefined || group.name !== person) return group;
      const actor = await store.table('actors').get(person);
      return actor === undefined ? group : { ...group, name: actor.name };
    };
    const names = new Map<ContextGroupId, ContextGroupRecord>();
    for (const id of ids) { const group = asker.group(id); if (group !== undefined) names.set(id, await named(group)); }
    const groupOf = (id: ContextGroupId): ContextGroupRecord | undefined => names.get(id) ?? asker.group(id);
    const views: ContextGroupView[] = [];
    // a hub for one person never names the people it keeps: their own groups stay out of the tree
    const shown = this.#deps.people === undefined ? () => true : await this.#deps.people.shownActors();
    // the systems still installed: another system's group is offered for clean-up
    const installed = new Set((await allRows(store.table('systems'))).filter((system) => system.status !== 'removed').map((system) => `systems/${system.name}`));
    installed.add('systems/hub');
    for (const id of ids) {
      const group = groupOf(id);
      const level = asker.level(id);
      if (group === undefined || level === undefined) continue;
      const personal = personOfGroup(id);
      if (personal !== undefined && !shown({ id: personal, kind: 'user' })) continue;
      const items = await store.table('context').count({ group: id });
      // a person's own group shows even while empty; another person's only with items (admins see them all)
      if (personOfGroup(id) !== undefined && personOfGroup(id) !== who.actor && items === 0 && !rows.has(id)) continue;
      const orphaned = id.startsWith('systems/') && !installed.has(id);
      // a removed system's group that holds nothing is gone from the tree
      if (orphaned && items === 0 && !rows.has(id)) continue;
      const deciding = proposals.filter((one) => one.group === id && this.#mayDecide(one, asker)).length;
      const offAbove = groupLineage(id, groupOf).slice(1).map((one) => groupOf(one)).find((one) => one?.off === true);
      views.push({
        id, name: group.name, ...(group.parent === undefined ? {} : { parent: group.parent }), ...(group.about === undefined ? {} : { about: group.about }),
        owner: group.owner, level, path: this.#path(id, groupOf), items, proposals: deciding,
        ...(level === 'manage' ? { rules: { view: group.view, add: group.add, manage: group.manage } } : {}),
        ...(group.newStatus === undefined ? {} : { newStatus: group.newStatus }), ...(group.sweep === undefined || level !== 'manage' ? {} : { sweep: group.sweep }),
        wellKnown: defaultGroup(id, hubActor) !== undefined,
        ...(group.off === true ? { off: true } : {}), ...(offAbove === undefined ? {} : { offAbove: offAbove.name }), ...(orphaned ? { orphaned: true } : {}),
      });
    }
    // parents first, then by name
    views.sort((a, b) => a.path.length - b.path.length || a.path.join('/').localeCompare(b.path.join('/')));
    return { groups: views };
  }

  /**
   * `hub/ctx_group_add`: a group under one this person manages, starting with the parent's rules; or, with no parent, a
   * top-level group, which only admins make (the hub's own top-level groups are theirs to manage too), starting as
   * only its owner's.
   */
  async addGroup(args: ContextGroupAddArgs, who: Asking): Promise<ContextGroupView> {
    const asker = await this.asker(who);
    const parent = args.parent === undefined ? undefined : asker.group(args.parent);
    if (args.parent === undefined) {
      if (!asker.admin) throw reject(403, 'NO_MANAGE', 'only an admin can add a top-level group; add one under a group you manage instead');
    } else {
      if (parent === undefined) throw reject(404, 'NO_GROUP', `there is no context group ${args.parent}`);
      if (!levelReaches(asker.level(args.parent), 'manage') && !ownGroup(args.parent, asker)) throw reject(403, 'NO_MANAGE', `only a manager of ${await this.#pathText(args.parent)} can add a group under it`);
    }
    await this.#onlyOwnRules(args);
    if (args.parent !== undefined) await this.ensureGroup(args.parent);
    const at = this.#deps.clock();
    const id: ContextGroupId = `grp_${(this.#deps.random ?? secureRandom)().slice(0, 16)}`;
    const onlyOwner: ShareRule = { visibility: 'private', with: [] };
    const start = parent ?? { view: onlyOwner, add: onlyOwner, manage: onlyOwner };
    const record: ContextGroupRecord = {
      id, name: args.name.trim(), ...(args.parent === undefined ? {} : { parent: args.parent }), ...(args.about === undefined ? {} : { about: args.about }), owner: who.actor,
      view: args.view ?? start.view, add: args.add ?? start.add, manage: args.manage ?? start.manage, createdBy: who.actor, createdAt: at, updatedAt: at,
    };
    await this.#deps.store.table('contextGroups').put(record);
    this.#deps.log.info('context.group.added', { id, ...(args.parent === undefined ? {} : { parent: args.parent }), by: who.actor });
    this.#deps.onGroupChanged?.({ by: who.actor, group: id, action: 'added' });
    return this.#groupView(id, who);
  }

  /** `hub/ctx_group_update`: names, rules, policies and the sweep of a group this person manages. */
  async updateGroup(args: ContextGroupUpdateArgs, who: Asking): Promise<ContextGroupView> {
    const asker = await this.asker(who);
    const group = asker.group(args.id);
    if (group === undefined || asker.level(args.id) === undefined) throw reject(404, 'NO_GROUP', `there is no context group ${args.id}`);
    if (!levelReaches(asker.level(args.id), 'manage')) throw reject(403, 'NO_MANAGE', `only a manager of ${await this.#pathText(args.id)} can change it`);
    await this.#onlyOwnRules(args);
    if (args.owner !== undefined) await this.#deps.people?.onlyOwn([args.owner]);
    const wellKnown = defaultGroup(args.id, this.#deps.hubActor) !== undefined;
    if (wellKnown && (args.parent !== undefined || (args.name !== undefined && args.name !== group.name))) throw reject(422, 'WELL_KNOWN', 'the hub\'s own groups keep their name and place; make a group under one instead');
    if (args.parent !== undefined) {
      if (asker.group(args.parent) === undefined) throw reject(404, 'NO_GROUP', `there is no context group ${args.parent}`);
      if (!levelReaches(asker.level(args.parent), 'manage')) throw reject(403, 'NO_MANAGE', `only a manager of ${await this.#pathText(args.parent)} can move a group under it`);
      if (groupLineage(args.parent, asker.group).includes(args.id)) throw reject(422, 'GROUP_CYCLE', 'a group can\'t go under itself or one of its own sub-groups');
    }
    await this.ensureGroup(args.id);
    const { newStatus: _status, sweep: _sweep, ...kept } = group;
    const sweep = args.sweep === null ? undefined : args.sweep === undefined ? group.sweep : {
      ...group.sweep, options: args.sweep.options ?? group.sweep?.options ?? {},
      ...(args.sweep.every === null ? {} : args.sweep.every === undefined ? (group.sweep?.every === undefined ? {} : { every: group.sweep.every }) : { every: args.sweep.every }),
    };
    const { every: _every, ...sweepRest } = sweep ?? { options: {} };
    const sweepKept = sweep === undefined ? undefined : args.sweep?.every === null ? sweepRest : sweep;
    const newStatus = args.newStatus === null ? undefined : args.newStatus ?? group.newStatus;
    const record: ContextGroupRecord = {
      ...kept, ...(args.name === undefined ? {} : { name: args.name.trim() }), ...(args.about === undefined ? {} : { about: args.about }),
      ...(args.parent === undefined ? {} : { parent: args.parent }), ...(args.owner === undefined ? {} : { owner: args.owner }),
      ...(args.view === undefined ? {} : { view: args.view }), ...(args.add === undefined ? {} : { add: args.add }), ...(args.manage === undefined ? {} : { manage: args.manage }),
      ...(newStatus === undefined ? {} : { newStatus }), ...(sweepKept === undefined ? {} : { sweep: sweepKept }), updatedAt: this.#deps.clock(),
    };
    await this.#deps.store.table('contextGroups').put(record);
    this.#deps.log.info('context.group.updated', { id: args.id, by: who.actor });
    this.#deps.onGroupChanged?.({ by: who.actor, group: args.id, action: 'updated' });
    return this.#groupView(args.id, who);
  }

  /** Refuse rules that name other people or groups where the hub keeps to one person (`access/people.ts`). */
  async #onlyOwnRules(rules: { readonly view?: ShareRule | undefined; readonly add?: ShareRule | undefined; readonly manage?: ShareRule | undefined }): Promise<void> {
    const named = [rules.view, rules.add, rules.manage].flatMap((rule) => (rule?.visibility === 'shared' ? rule.with : []));
    await this.#deps.people?.onlyOwn(named, { sharing: true });
  }

  /** Write a group's last sweep (the sweep's own bookkeeping, not a person's change). */
  async recordSweep(id: ContextGroupId, sweep: NonNullable<ContextGroupRecord['sweep']>): Promise<void> {
    const group = (await this.ensureGroup(id)) ?? (await this.#deps.store.table('contextGroups').get(id));
    if (group === undefined) return;
    await this.#deps.store.table('contextGroups').put({ ...group, sweep, updatedAt: this.#deps.clock() });
  }

  /**
   * Turn a group off (kept, but nothing in it or under it is offered, injected, searched or shown to chats) or back on.
   * Its managers may (admins for the hub's own groups). The store keeps every item's `groupOff` in step (`store/group-off.ts`).
   */
  async switchGroup(args: ContextGroupSwitchArgs, who: Asking): Promise<ContextGroupView> {
    const asker = await this.asker(who);
    if (asker.group(args.id) === undefined || asker.level(args.id) === undefined) throw reject(404, 'NO_GROUP', `there is no context group ${args.id}`);
    if (!levelReaches(asker.level(args.id), 'manage')) throw reject(403, 'NO_MANAGE', `only a manager of ${await this.#pathText(args.id)} can turn it ${args.on ? 'on' : 'off'}`);
    const group = (await this.ensureGroup(args.id)) ?? (await this.#deps.store.table('contextGroups').get(args.id));
    if (group === undefined) throw reject(404, 'NO_GROUP', `there is no context group ${args.id}`);
    if ((group.off === true) !== args.on) return this.#groupView(args.id, who);
    const { off: _off, ...rest } = group;
    await this.#deps.store.table('contextGroups').put({ ...rest, ...(args.on ? {} : { off: true }), updatedAt: this.#deps.clock() });
    this.#deps.log.info(args.on ? 'context.group.switched-on' : 'context.group.switched-off', { id: args.id, by: who.actor });
    this.#deps.onGroupChanged?.({ by: who.actor, group: args.id, action: args.on ? 'switched-on' : 'switched-off' });
    return this.#groupView(args.id, who);
  }

  /** Tell what happened to a group (the auditable event), for work done elsewhere (`GroupDeletion`). */
  groupChanged(by: ActorId, group: ContextGroupId, action: GroupChangeAction): void {
    this.#deps.onGroupChanged?.({ by, group, action });
  }

  /** `hub/ctx_group_remove`: an empty group, or one whose items and sub-groups go to `moveTo` first. */
  async removeGroup(args: ContextGroupRemoveArgs, who: Asking): Promise<{ removed: boolean; moved: number }> {
    const { store, hubActor } = this.#deps;
    const asker = await this.asker(who);
    const group = await store.table('contextGroups').get(args.id);
    if (defaultGroup(args.id, hubActor) !== undefined) throw reject(422, 'WELL_KNOWN', 'the hub\'s own groups can\'t be removed');
    if (group === undefined || asker.level(args.id) === undefined) throw reject(404, 'NO_GROUP', `there is no context group ${args.id}`);
    if (!levelReaches(asker.level(args.id), 'manage')) throw reject(403, 'NO_MANAGE', `only a manager of ${await this.#pathText(args.id)} can remove it`);
    const items = await allRows(store.table('context'), { where: { group: args.id } });
    const children = await allRows(store.table('contextGroups'), { where: { parent: args.id } });
    if ((items.length > 0 || children.length > 0) && args.moveTo === undefined) throw reject(409, 'GROUP_NOT_EMPTY', `${group.name} still holds ${String(items.length)} items and ${String(children.length)} groups; give moveTo for them`);
    if (args.moveTo !== undefined) {
      if (args.moveTo === args.id || asker.group(args.moveTo) === undefined) throw reject(404, 'NO_GROUP', `there is no other context group ${args.moveTo}`);
      if (!levelReaches(asker.level(args.moveTo), 'add')) throw reject(403, 'NO_ADD', `you can't add context to ${await this.#pathText(args.moveTo)}`);
      for (const record of items) await this.#applyFields(record, { group: args.moveTo }, ['group'], { by: who.actor, run: who.run, reason: `${group.name} was removed.` }, 'move');
      for (const child of children) await store.table('contextGroups').put({ ...child, parent: args.moveTo, updatedAt: this.#deps.clock() });
    }
    await store.table('contextGroups').remove(args.id);
    this.#deps.log.info('context.group.removed', { id: args.id, moved: items.length, by: who.actor });
    this.#deps.onGroupChanged?.({ by: who.actor, group: args.id, action: 'removed' });
    return { removed: true, moved: items.length };
  }

  async #groupView(id: ContextGroupId, who: Asking): Promise<ContextGroupView> {
    const found = (await this.tree(who)).groups.find((one) => one.id === id);
    if (found === undefined) throw reject(404, 'NO_GROUP', `there is no context group ${id}`);
    return found;
  }

  // ─── History ────────────────────────────────────────────────────────────────

  /** `hub/ctx_history`: an item's changes, newest first, for someone who may see it. */
  async historyPage(query: ContextHistoryQuery, who: Asking): Promise<ContextHistoryPage> {
    await this.#visible(query.name, await this.asker(who));
    return this.history.page(query);
  }

  /** `hub/ctx_revert`: the item as it was after one of its kept changes, written as a new change (owner or manager). */
  async revert(args: ContextRevertArgs, who: Asking): Promise<ContextWriteResult> {
    const asker = await this.asker(who);
    const record = await this.#visible(args.name, asker);
    const change = await this.history.get(args.change);
    if (change?.name !== args.name || change.snapshot === undefined) throw reject(404, 'NO_VERSION', `${args.name} has no kept version ${args.change}`);
    if (!(owns(record, asker) || manages(record, asker))) throw reject(403, 'NO_REVERT', 'only its owner or a manager of its group can put it back');
    await this.#restore(record, change.snapshot, { by: who.actor, run: who.run, reason: args.reason ?? `Put back as it was at version ${String(change.number)}.` }, 'revert');
    return { name: args.name, applied: true };
  }

  /** Put an item back to a version. */
  async #restore(record: ContextRecord, snapshot: ContextSnapshot, meta: ChangeMeta, action: ContextChangeAction): Promise<ContextRecord> {
    const at = this.#deps.clock();
    const { validUntil: _until, owner: _owner, group: _group, ...rest } = record;
    let next: ContextRecord = {
      ...rest, decl: snapshot.decl, ...(snapshot.owner === undefined ? {} : { owner: snapshot.owner }), ...(snapshot.group === undefined ? {} : { group: snapshot.group }),
      ...(snapshot.validUntil === undefined ? {} : { validUntil: snapshot.validUntil }),
      ...(record.origin?.type === 'memory' && snapshot.scope !== undefined ? { origin: { ...record.origin, scope: snapshot.scope } } : {}),
      tokens: { full: estimateTokens(snapshot.decl.content ?? ''), summary: estimateTokens(snapshot.decl.summary ?? snapshot.decl.description) }, updatedAt: at,
    };
    if (snapshot.status !== record.status) next = withStatus(next, snapshot.status, { by: meta.by, reason: meta.reason, at });
    // undoing a turn never puts back an owner the hub's people rules refuse now: the item keeps the one it has
    if (action === 'undo' && changedPeople(next, record).length > 0 && (await this.#deps.people?.othersRefusal(changedPeople(next, record))) !== undefined) {
      next = { ...next, ...(record.owner === undefined ? {} : { owner: record.owner }), ...(record.origin === undefined ? {} : { origin: record.origin }) };
      if (record.owner === undefined) delete next.owner;
    }
    return this.persist(next, action, meta, record);
  }

  /**
   * Undo what a run did to context (a turn undone): each item it changed goes back to the version before its first
   * change in the run; an item it made is hidden; its open proposals expire.
   */
  async undoRun(run: RunId, by: ActorId): Promise<{ readonly items: number; readonly proposals: number }> {
    const changes = await this.history.ofRun(run);
    const firsts = new Map<QualifiedName, (typeof changes)[number]>();
    for (const change of changes) if (!firsts.has(change.name)) firsts.set(change.name, change);
    let items = 0;
    for (const [name, first] of firsts) {
      const record = await this.#deps.store.table('context').get(name);
      if (record === undefined) continue;
      const before = await this.history.versionBefore(first);
      if (before !== undefined) await this.#restore(record, before, { by, reason: 'Undone.' }, 'undo');
      else if (record.status !== 'hidden') await this.persist({ ...withStatus(record, 'hidden', { by, reason: 'Undone.', at: this.#deps.clock() }), updatedAt: this.#deps.clock() }, 'undo', { by, reason: 'Undone.' }, record);
      items += 1;
    }
    let proposals = 0;
    await this.#expireProposals();
    for (const proposal of await allRows(this.#deps.store.table('contextProposals'), { where: { status: 'open', run } })) {
      await this.#deps.store.table('contextProposals').put({ ...proposal, status: 'expired', note: 'Undone.', decidedAt: this.#deps.clock() });
      proposals += 1;
    }
    return { items, proposals };
  }

  // ─── Proposals ──────────────────────────────────────────────────────────────

  /** Expire the open proposals past their time: only those are read (`status`, `createdAt` index, then `expiresAt`). */
  async #expireProposals(): Promise<void> {
    const table = this.#deps.store.table('contextProposals');
    for (const proposal of await allRows(table, { where: { status: 'open', expiresAt: { lt: this.#deps.clock() } } })) await table.put({ ...proposal, status: 'expired' });
  }

  /**
   * The proposal with this status of this kind about exactly these items: the database keeps the read to the status and
   * the kind, page by page without what each changes, stopping at the first match; the items are matched here.
   */
  async #sameProposal(status: ContextProposalRecord['status'], kind: ContextProposalRecord['kind'], items: readonly QualifiedName[]): Promise<ContextProposalRecord | undefined> {
    const wanted = proposalKey({ kind, items });
    const table = this.#deps.store.table('contextProposals');
    const same = await firstRow(table, { where: { status, kind }, unread: MATCH_ONLY }, (one) => proposalKey(one) === wanted);
    return same === undefined ? undefined : table.get(same.id);
  }

  /**
   * Make a proposal (or give back the one already made: the same kind about the same items, open or rejected, is
   * never proposed twice), and tell whoever decides it.
   */
  async propose(input: ProposalInput, options: { readonly quiet?: boolean } = {}): Promise<ContextProposalRecord> {
    return (await this.offer(input, options)).proposal;
  }

  /** `propose`, saying whether the proposal is new (`made`) or one made before. */
  async offer(input: ProposalInput, options: { readonly quiet?: boolean } = {}): Promise<{ readonly proposal: ContextProposalRecord; readonly made: boolean }> {
    const { store, clock, hubActor } = this.#deps;
    const { about, ...rest } = input;
    const touched = [
      ...about.map((record) => record.name), ...input.changes.map((change) => change.name),
      ...input.changes.flatMap((change) => (change.patch.link === undefined ? [] : [change.patch.link.to])), ...(input.merge === undefined ? [] : [input.merge.keep, input.merge.drop]),
    ];
    const items = [...new Set(touched)];
    const same = await this.#sameProposal('open', input.kind, items)
      ?? (input.sweep === true || input.run !== undefined ? await this.#sameProposal('rejected', input.kind, items) : undefined);
    if (same !== undefined) return { proposal: same, made: false };
    const deciders = decidersOf(about, hubActor);
    const at = clock();
    const record: ContextProposalRecord = {
      ...rest, id: mintId('contextProposal', this.#deps.random), status: 'open', items,
      group: input.group ?? deciders.group, ...((input.decider ?? deciders.decider) === undefined ? {} : { decider: input.decider ?? deciders.decider }),
      createdAt: at, expiresAt: at + this.#deps.proposalDays * DAY,
    };
    await store.table('contextProposals').put(record);
    this.#deps.log.info('context.proposal.made', { id: record.id, kind: record.kind, group: record.group, items: items.length, sweep: record.sweep === true });
    if (options.quiet !== true) await this.tellDeciders([record]);
    return { proposal: record, made: true };
  }

  /** Tell each person who decides some of these proposals, once (the inbox item replaces an unread one). */
  async tellDeciders(proposals: readonly ContextProposalRecord[]): Promise<void> {
    if (this.#deps.notify === undefined || proposals.length === 0) return;
    const people = new Map<ActorId, number>();
    for (const proposal of proposals) for (const person of await this.#decidersOf(proposal)) people.set(person, (people.get(person) ?? 0) + 1);
    for (const [user, count] of people) {
      if (proposals.every((one) => one.by === user && one.decider === user && one.run === undefined)) continue;
      await this.#deps.notify({
        user, reason: 'context', title: count === 1 ? 'A suggestion for your context' : `${String(count)} suggestions for your context`,
        body: 'Look at them in Context › Review: accept, change or reject each.', link: { context: '', tab: 'review' }, key: 'context-proposals',
      }).catch((error: unknown) => { this.#deps.log.warn('context.proposal.notify-failed', { user, error: error instanceof Error ? error.message : String(error) }); });
    }
  }

  /** The people who decide a proposal: its decider, else its group's managers. */
  async #decidersOf(proposal: ContextProposalRecord): Promise<ActorId[]> {
    return proposal.decider !== undefined ? [proposal.decider] : this.#managersOf(proposal.group);
  }

  /** A group's managers by name: the owners up its tree, the people its manage rules name (groups' members), and admins. */
  async #managersOf(group: ContextGroupId): Promise<ActorId[]> {
    const { store, hubActor } = this.#deps;
    const rows = await this.rows();
    const groupOf = (id: ContextGroupId): ContextGroupRecord | undefined => rows.get(id) ?? defaultGroup(id, hubActor);
    const named = new Set<ActorId>();
    for (const id of groupLineage(group, groupOf)) {
      const group = groupOf(id);
      if (group === undefined) continue;
      if (group.owner !== hubActor) named.add(group.owner);
      if (group.manage.visibility === 'shared') for (const who of group.manage.with) named.add(who);
    }
    const people = new Set<ActorId>();
    for (const who of named) {
      const actor = await store.table('actors').get(who);
      if (actor?.kind === 'user') people.add(who);
      else if (actor?.kind === 'group') for (const member of await allRows(store.table('memberships'), { where: { group: who } })) people.add(member.user);
    }
    for (const admin of await activeAdmins(store)) people.add(admin);
    return [...people];
  }

  /** Whether a person may decide a proposal: its decider, a manager of its group, an admin; and they may see every item it touches. */
  #mayDecide(proposal: ContextProposalRecord, asker: OwnerAsker): boolean {
    const decider = proposal.decider !== undefined && (proposal.decider === asker.actor || asker.groups.has(proposal.decider));
    return asker.admin || decider || levelReaches(asker.level(proposal.group), 'manage');
  }

  /** The fields of one change this person may apply now. */
  #allowed(record: ContextRecord, patch: ContextPatch, asker: OwnerAsker, decider: boolean): ContextPatchField[] {
    const mine = owns(record, asker) || manages(record, asker) || decider;
    return patchFields(patch).filter((field) => {
      switch (field) {
        case 'title': case 'text': case 'question': case 'when': case 'tags': return mine && textEditable(record);
        case 'group': return mine && patch.group !== undefined && (asker.admin || levelReaches(asker.level(patch.group), 'add') || ownGroup(patch.group, asker));
        case 'owner': case 'status': case 'validUntil': return mine;
        case 'link': return mine;
      }
    });
  }

  /** A proposal as this person sees it, or undefined when they may not see one of its items. */
  async #view(proposal: ContextProposalRecord, asker: OwnerAsker): Promise<ContextProposalView | undefined> {
    const details: ContextProposalItem[] = [];
    const records = new Map<QualifiedName, ContextRecord>();
    for (const name of proposal.items) {
      const record = await this.#deps.store.table('context').get(name);
      // an item gone since leaves the proposal readable by those who decide it; one this person can't see hides it all
      if (record === undefined) continue;
      if (!maySee(record, asker)) return undefined;
      records.set(name, record);
      const place = placed(record, this.#deps.hubActor);
      const text = record.decl.content;
      details.push({
        name, title: record.decl.description, ...(text === undefined ? {} : { text: text.length > DETAIL_TEXT ? `${text.slice(0, DETAIL_TEXT - 1)}…` : text }),
        ...(record.decl.question === undefined ? {} : { question: record.decl.question }), status: record.status, owner: place.owner, group: place.group, groupPath: this.#path(place.group, asker.group),
      });
    }
    const decider = this.#mayDecide(proposal, asker);
    if (!decider && proposal.by !== asker.actor) return undefined;
    const allowed = proposal.changes.flatMap((change) => {
      const record = records.get(change.name);
      return record === undefined || !decider ? [] : [{ name: change.name, fields: this.#allowed(record, change.patch, asker, proposal.decider === asker.actor) }];
    });
    return { ...proposal, details, mayDecide: decider, allowed };
  }

  /** `hub/ctx_proposals`: the proposals this person may see, newest first, with the counts of what they may decide. */
  async proposals(query: ContextProposalsQuery, who: Asking): Promise<ContextProposalsPage> {
    const asker = await this.asker(who);
    const statuses = new Set<ContextProposalRecord['status']>(query.status ?? ['open']);
    await this.#expireProposals();
    const kinds = query.kinds === undefined ? undefined : new Set(query.kinds);
    const offset = Number.parseInt(query.cursor ?? '0', 10) || 0;
    const limit = query.limit ?? PROPOSAL_PAGE;
    // the group is filtered in the database; the item (in a list of items) here
    const group = query.group === undefined ? {} : { group: query.group };
    const shown = async (proposal: ContextProposalRecord): Promise<ContextProposalView | undefined> => {
      if (query.name !== undefined && !proposal.items.includes(query.name)) return undefined;
      const view = await this.#view(proposal, asker);
      return view === undefined || (query.mine === true && !view.mayDecide) ? undefined : view;
    };
    // the open ones are read whole (they expire, so they stay few): the counts are of every open one this person may decide
    const open: ContextProposalView[] = [];
    const counts: Record<string, number> = {};
    if (statuses.has('open')) {
      for await (const proposal of rows(this.#deps.store.table('contextProposals'), { where: { ...group, status: 'open' } })) {
        const view = await shown(proposal);
        if (view === undefined) continue;
        if (view.mayDecide) counts[proposal.kind] = (counts[proposal.kind] ?? 0) + 1;
        if (kinds === undefined || kinds.has(proposal.kind)) open.push(view);
      }
      open.sort(newestFirst);
    }
    // the decided ones only fill the page: read newest first, and no further than the page needs
    const decided = [...statuses].filter((status) => status !== 'open');
    const closed = decided.length === 0 ? undefined : this.#shownRows({ ...group, status: { in: decided }, ...(query.kinds === undefined ? {} : { kind: { in: [...query.kinds] } }) }, shown);
    const views: ContextProposalView[] = [];
    let next = await closed?.next();
    for (let at = 0; views.length <= offset + limit;) {
      const mine = open[at];
      const theirs = next === undefined || next.done === true ? undefined : next.value;
      if (mine === undefined && theirs === undefined) break;
      if (theirs === undefined || (mine !== undefined && newestFirst(mine, theirs) <= 0)) { if (mine !== undefined) views.push(mine); at += 1; }
      else { views.push(theirs); next = await closed?.next(); }
    }
    await closed?.return(undefined);
    return { items: views.slice(offset, offset + limit), counts, ...(views.length > offset + limit ? { cursor: String(offset + limit) } : {}) };
  }

  /** The views of the proposals a where matches that this person sees, newest first (then by id), a page at a time. */
  async *#shownRows(where: Where<ContextProposalRecord>, shown: (proposal: ContextProposalRecord) => Promise<ContextProposalView | undefined>): AsyncGenerator<ContextProposalView, undefined> {
    for await (const proposal of rows(this.#deps.store.table('contextProposals'), { where, order: [['createdAt', 'desc']] })) {
      const view = await shown(proposal);
      if (view !== undefined) yield view;
    }
    return undefined;
  }

  /** `hub/ctx_decide`: accept (whole, some fields, or edited first) or reject proposals. */
  async decide(args: ContextDecideArgs, who: Asking): Promise<ContextDecideResult> {
    const { store, clock, log } = this.#deps;
    const asker = await this.asker(who);
    const result: ContextDecideResult = { decided: [], skipped: [] };
    if (args.ids.length > 1 && (args.edits !== undefined || args.partEdits !== undefined)) throw reject(422, 'ONE_AT_A_TIME', 'edit one proposal at a time');
    for (const id of new Set(args.ids)) {
      const proposal = await store.table('contextProposals').get(id);
      const view = proposal === undefined ? undefined : await this.#view(proposal, asker);
      if (proposal === undefined || view === undefined) { result.skipped.push({ id, reason: 'there is no such proposal' }); continue; }
      if (!view.mayDecide) { result.skipped.push({ id, reason: 'only its owner or a manager of its group can decide it' }); continue; }
      if (proposal.status !== 'open') { result.skipped.push({ id, reason: `it is ${proposal.status} already` }); continue; }
      const at = clock();
      if (args.decision === 'reject') {
        await store.table('contextProposals').put({ ...proposal, status: 'rejected', decidedBy: who.actor, decidedAt: at, ...(args.note === undefined ? {} : { note: args.note }) });
        await this.#rememberRejected(proposal);
        result.decided.push({ id, status: 'rejected', applied: [], skipped: [] });
        continue;
      }
      const decided = await this.#accept(proposal, view, args, asker);
      const status = decided.skipped.length === 0 && decided.partsLeft === 0 ? 'accepted' : 'partial';
      await store.table('contextProposals').put({
        ...proposal, status, decidedBy: who.actor, decidedAt: at, applied: decided.applied, ...(args.note === undefined ? {} : { note: args.note }),
        ...(decided.created.length === 0 ? {} : { created: decided.created }),
      });
      result.decided.push({ id, status, applied: decided.applied, skipped: decided.skipped, ...(decided.created.length === 0 ? {} : { created: decided.created }) });
    }
    log.info('context.proposals.decided', { decision: args.decision, decided: result.decided.length, skipped: result.skipped.length, by: who.actor });
    if (result.decided.length > 0) this.#deps.onDecided?.({ by: who.actor, on: 'proposals', decision: args.decision, items: result.decided.map(({ id, status }) => ({ id, status })) });
    return result;
  }

  /** A pair a person rejected a merge or a contradiction of is never flagged again by the on-change check. */
  async #rememberRejected(proposal: ContextProposalRecord): Promise<void> {
    if (!['merge', 'contradiction', 'supersede'].includes(proposal.kind) || proposal.items.length !== 2) return;
    const [a, b] = proposal.items;
    if (a === undefined || b === undefined) return;
    for (const [name, other] of [[a, b], [b, a]] as const) {
      const record = await this.#deps.store.table('context').get(name);
      if (record === undefined) continue;
      const { duplicate, contradiction, ...rest } = record;
      await this.#deps.store.table('context').put({
        ...rest, ...(duplicate !== undefined && duplicate.of !== other ? { duplicate } : {}), ...(contradiction !== undefined && contradiction.of !== other ? { contradiction } : {}),
        notDuplicates: [...new Set([...(record.notDuplicates ?? []), other])],
      });
      this.#deps.onContext?.(name);
    }
  }

  /** Apply what this person accepts of one proposal. */
  async #accept(proposal: ContextProposalRecord, view: ContextProposalView, args: ContextDecideArgs, asker: OwnerAsker): Promise<{
    applied: Array<{ name: QualifiedName; fields: ContextPatchField[] }>; skipped: Array<{ name: QualifiedName; field?: ContextPatchField; reason: string }>; created: QualifiedName[]; partsLeft: number;
  }> {
    const applied: Array<{ name: QualifiedName; fields: ContextPatchField[] }> = [];
    const skipped: Array<{ name: QualifiedName; field?: ContextPatchField; reason: string }> = [];
    const meta: ChangeMeta = { by: asker.actor, run: asker.run, proposal: proposal.id, reason: args.note ?? proposal.reason };
    const only = args.only === undefined ? undefined : new Map(args.only.map((one) => [one.name, new Set(one.fields)]));
    const edits = new Map((args.edits ?? []).map((one) => [one.name, one.patch]));
    const action: ContextChangeAction = actionOf(proposal.kind);
    let dropHidden = false;
    for (const change of proposal.changes) {
      const record = await this.#deps.store.table('context').get(change.name);
      if (record === undefined) { skipped.push({ name: change.name, reason: 'it is gone' }); continue; }
      const patch: ContextPatch = { ...change.patch, ...(edits.get(change.name) ?? {}) };
      const allowed = new Set(view.allowed.find((one) => one.name === change.name)?.fields ?? []);
      for (const field of patchFields(edits.get(change.name) ?? {})) if (!patchFields(change.patch).includes(field) && this.#allowed(record, patch, asker, proposal.decider === asker.actor).includes(field)) allowed.add(field);
      const fields: ContextPatchField[] = [];
      for (const field of patchFields(patch)) {
        if (only?.has(change.name) === true && only.get(change.name)?.has(field) !== true) { skipped.push({ name: change.name, field, reason: 'left out' }); continue; }
        if (only !== undefined && !only.has(change.name)) { skipped.push({ name: change.name, field, reason: 'left out' }); continue; }
        if (!allowed.has(field)) { skipped.push({ name: change.name, field, reason: 'you may not change that' }); continue; }
        // words that would leave the item only a title, or too small to be useful, are not applied
        const unfit = field === 'text' || field === 'title' ? this.wordsUnfit(record, patch) : undefined;
        if (unfit !== undefined) { skipped.push({ name: change.name, field, reason: unfit }); continue; }
        fields.push(field);
      }
      if (fields.length === 0) continue;
      await this.#applyFields(record, patch, fields, meta, action);
      applied.push({ name: change.name, fields });
      if (proposal.merge?.drop === change.name && fields.includes('status') && patch.status === 'hidden') dropHidden = true;
    }
    if (proposal.merge !== undefined && dropHidden) await this.#deps.moveLinks?.(proposal.merge.keep, proposal.merge.drop, asker.actor);
    // a split's new items
    const created: QualifiedName[] = [];
    const parts = args.partEdits ?? proposal.parts ?? [];
    const chosen = args.parts === undefined ? parts.map((_part, index) => index) : args.parts.filter((index) => index < parts.length);
    if (parts.length > 0 && proposal.items[0] !== undefined) {
      const original = await this.#deps.store.table('context').get(proposal.items[0]);
      if (original !== undefined && (owns(original, asker) || manages(original, asker) || proposal.decider === asker.actor)) {
        for (const index of chosen) {
          const part = parts[index];
          if (part !== undefined) created.push((await this.#splitPart(original, part, meta)).name);
        }
        if (created.length > 0) {
          const latest = (await this.#deps.store.table('context').get(original.name)) ?? original;
          await this.#deps.store.table('context').put({ ...latest, split: { ...(latest.split?.from === undefined ? {} : { from: latest.split.from }), into: [...new Set([...(latest.split?.into ?? []), ...created])] } });
        }
      } else {
        skipped.push({ name: proposal.items[0], reason: 'you may not split it' });
      }
    }
    return { applied, skipped, created, partsLeft: parts.length - created.length };
  }

  /** One new item of a split: the original's origin, owner and group, its own words. */
  async #splitPart(original: ContextRecord, part: { readonly title: string; readonly text: string; readonly question?: string | undefined; readonly when?: string | undefined }, meta: ChangeMeta): Promise<ContextRecord> {
    const at = this.#deps.clock();
    const { system, local } = splitName(original.name);
    const name = qualify(system, `${local}.p-${sha256Hex(`${part.title}\n${part.text}`).slice(0, 8)}`);
    const place = placed(original, this.#deps.hubActor);
    const decl = ContextDecl.parse({
      name: splitName(name).local, description: part.title, summary: part.title, content: part.text, imports: [], fns: original.decl.fns, suggestFns: original.decl.suggestFns,
      suggest: original.decl.suggest, visible: original.decl.visible, tags: original.decl.tags, ...(part.question === undefined ? {} : { question: part.question }), ...(part.when === undefined ? {} : { when: part.when }),
      links: [{ to: { kind: 'context', name: original.name }, relation: 'related', weight: 0.5 }],
    });
    const record: ContextRecord = {
      name, system: original.system, ...(original.origin === undefined ? {} : { origin: original.origin }), declaredBy: 'runtime', decl, status: 'active', owner: place.owner, group: place.group,
      lastModified: at, split: { from: original.name }, mentions: { context: [], fns: [] }, stale: false, updatedAt: at,
      tokens: { full: estimateTokens(part.text), summary: estimateTokens(part.title) },
    };
    return this.persist(record, 'split', meta);
  }
}

/** The history action a proposal's changes are recorded as. */
function actionOf(kind: ContextProposalRecord['kind']): ContextChangeAction {
  switch (kind) {
    case 'merge': return 'merge';
    case 'split': return 'split';
    case 'link': return 'link';
    case 'move': return 'move';
    case 'owner': return 'owner';
    case 'contradiction': case 'supersede': return 'status';
    case 'edit': case 'recheck': return 'edit';
  }
}

/** A rule's words, for logs and errors. */
/** The people a write names anew: the item's owner, and a memory's person, when they differ from before. */
function changedPeople(next: ContextRecord, before: ContextRecord | undefined): ActorId[] {
  const out: ActorId[] = [];
  if (next.owner !== undefined && next.owner !== before?.owner) out.push(next.owner);
  const scope = next.origin?.type === 'memory' ? next.origin.scope : undefined;
  const was = before?.origin?.type === 'memory' ? before.origin.scope : undefined;
  if (scope?.to === 'user' && (was?.to !== 'user' || was.user !== scope.user)) out.push(scope.user);
  return out;
}

export function ruleWords(rule: ShareRule): string {
  return rule.visibility === 'public' ? 'everyone' : rule.visibility === 'private' ? 'only the owner' : `the owner and ${String(rule.with.length)} chosen`;
}

export type { ContextProposalId };
