/**
 * Managing context as questions: statuses set in bulk (`hub/ctx_status`), the Review queue
 * (`hub/ctx_review`), merging duplicates (`hub/ctx_merge`), telling the hub two items aren't duplicates
 * (`hub/ctx_not_duplicate`), filling metadata again now (`hub/ctx_reextract`), one item's metadata and history, and the
 * admin's setting for new context. The web endpoints and the hub fns run these same operations.
 *
 * Who may: an admin does everything; the author of a memory may hide and restore their own memory (as `hub/forget`
 * hides it). Every status change is kept in the item's history with who, why and when.
 */
import { reject } from '@ayepi/core';
import type { Logger } from '@ayepi/log';
import {
  CONTEXT_REVIEW_KINDS, contextAnswered, contextHomeGroup, DeclarableRelation, lastModifiedOf, seesOrigin, withStatus,
  type ContextLink, type ContextMergeArgs, type ContextMergeResult, type ContextMetadataView, type ContextNotDuplicateArgs, type ContextRecord, type ContextReextractArgs,
  type ContextReextractResult, type ContextReviewEntry, type ContextReviewItem, type ContextReviewKind, type ContextReviewPage, type ContextReviewQuery,
  type ActorId, type ContextStatusAction, type ContextStatusArgs, type ContextStatusResult, type MetadataField, type NewContextStatus, type NewContextStatusView, type QualifiedName,
} from '@fnloom/core';
import type { ContextGraph } from '../contextor/index.ts';
import { removeLinksFrom } from '../contextor/graph.ts';
import type { Indexer } from '../index/index.ts';
import type { Asking } from '../resources/index.ts';
import { rows } from '../store/rows.ts';
import type { HubStore } from '../store/index.ts';
import { metadataHash, reviewKinds, stagedByPlan } from './pending.ts';
import { removePlanRows } from './plan-rows.ts';
import { readNewContextStatus, writeNewContextStatus } from './setting.ts';
import type { ContextOwnership } from '../context-owners/service.ts';
import { manages, maySee, owns } from '../context-owners/rights.ts';
import type { ContextDecision } from '../bus.ts';

/** How many entries a Review page holds when the query doesn't say. */
const REVIEW_PAGE = 50;
/** The longest excerpt Review shows of an item. */
const EXCERPT = 300;

/** What managing context needs. */
export interface ContextReviewDeps {
  readonly store: HubStore;
  readonly graph: () => Pick<ContextGraph, 'links' | 'backlinks' | 'author' | 'remove' | 'derive' | 'replaceResourceLinks'>;
  readonly indexer: () => Pick<Indexer, 'remove'>;
  readonly clock: () => number;
  readonly log: Logger;
  readonly onContext?: (name: QualifiedName) => void;
  /** Told after someone sets items' status (the auditable event `context.decision`). */
  readonly onDecided?: (decided: ContextDecision) => void;
  /**
   * Context owners and groups: who may decide what (a manager of an item's group, or its owner for hiding and
   * restoring their own) and the history each change writes. Without it only admins decide, as before groups.
   */
  readonly owners?: () => ContextOwnership;
  /** Fill items' metadata again now (`hub/ctx_reextract`): the background job's one-item step. */
  readonly reextract: (name: QualifiedName, signal: AbortSignal) => Promise<{ readonly fields: readonly MetadataField[]; readonly split?: readonly QualifiedName[] }>;
}

/** The statuses each action starts from, and the one it gives (`removed`: the item goes). */
const ACTIONS: Readonly<Record<ContextStatusAction, { readonly from: readonly ContextRecord['status'][]; readonly to: ContextRecord['status'] | 'removed'; readonly not: string }>> = {
  approve: { from: ['pending_approval'], to: 'active', not: 'it is not waiting for approval' },
  hide: { from: ['active', 'not_applicable', 'pending_approval', 'pending_removal', 'pending_plan', 'staged'], to: 'hidden', not: 'it is hidden already' },
  // never a staged item, nor one a plan staged and then hid: only approving the plan puts staged context in use
  restore: { from: ['hidden', 'not_applicable', 'pending_removal'], to: 'active', not: 'it is not hidden, ruled out or waiting for removal' },
  confirm_removal: { from: ['pending_removal'], to: 'removed', not: 'it is not waiting for removal' },
};

/** An item as Review shows it. */
export function reviewItem(record: ContextRecord): ContextReviewItem {
  const content = (record.decl.content ?? '').trim();
  return {
    name: record.name, system: record.system, title: record.decl.title ?? record.decl.description,
    ...(record.decl.question === undefined ? {} : { question: record.decl.question }), status: record.status,
    ...(record.statusReason === undefined ? {} : { statusReason: record.statusReason }), lastModified: lastModifiedOf(record),
    ...(content === '' ? {} : { excerpt: content.length > EXCERPT ? `${content.slice(0, EXCERPT - 1)}…` : content }),
  };
}

export { reviewKinds };

/** Manages statuses, Review, merges and the setting. */
export class ContextReview {
  readonly #deps: ContextReviewDeps;

  constructor(deps: ContextReviewDeps) {
    this.#deps = deps;
  }

  /** `hub/ctx_status`: one action on each named item, with the reason kept. */
  async setStatus(args: ContextStatusArgs, who: Asking): Promise<ContextStatusResult> {
    const { store, clock, log } = this.#deps;
    const rule = ACTIONS[args.action];
    const result: ContextStatusResult = { changed: [], skipped: [] };
    const owners = this.#deps.owners?.();
    const asker = await owners?.asker(who);
    const ownAction = args.action === 'hide' || args.action === 'restore';
    for (const name of new Set(args.names)) {
      const record = await store.table('context').get(name);
      if (record === undefined || !seesOrigin(record.origin, who) || (asker !== undefined && !maySee(record, asker))) { result.skipped.push({ name, reason: 'there is no such context item' }); continue; }
      if (asker === undefined) {
        const own = record.origin?.type === 'memory' && record.origin.author === who.actor && ownAction;
        if (who.admin !== true && !own) { result.skipped.push({ name, reason: 'only an admin can do that (the author of a memory can hide and restore it)' }); continue; }
      } else if (!(manages(record, asker) || (ownAction && owns(record, asker)))) {
        result.skipped.push({ name, reason: ownAction ? 'only its owner or a manager of its group can do that' : 'only a manager of its group can do that' });
        continue;
      }
      if (!rule.from.includes(record.status)) { result.skipped.push({ name, reason: rule.not }); continue; }
      if (args.action === 'restore' && stagedByPlan(record)) { result.skipped.push({ name, reason: 'it was staged by a plan: approve it in the plan instead' }); continue; }
      if (rule.to === 'removed') {
        await this.#removeItem(record);
        result.changed.push({ name, status: 'removed' });
        continue;
      }
      // a not-applicable item without an answer comes back as an open question, never as an active item with no text
      const to = rule.to === 'active' && record.status === 'not_applicable' && !contextAnswered(record) ? 'pending_plan' : rule.to;
      const next = await store.table('context').put({ ...withStatus(record, to, { by: who.actor, reason: args.reason, at: clock() }), updatedAt: clock() });
      await owners?.history.record(name, 'status', next, { by: who.actor, run: who.run, reason: args.reason }, record);
      this.#deps.onContext?.(name);
      result.changed.push({ name, status: to });
    }
    log.info('context.status.set', { action: args.action, changed: result.changed.length, skipped: result.skipped.length, by: who.actor });
    if (result.changed.length > 0) this.#deps.onDecided?.({ by: who.actor, on: 'status', decision: args.action, items: result.changed.map(({ name, status }) => ({ id: name, status })) });
    return result;
  }

  /** `hub/ctx_review`: the entries of the queue, newest change first, and how many of each kind there are. */
  async review(query: ContextReviewQuery, who: Asking): Promise<ContextReviewPage> {
    const { store } = this.#deps;
    const kinds = new Set<ContextReviewKind>(query.kinds ?? CONTEXT_REVIEW_KINDS);
    const systems = query.systems === undefined ? undefined : new Set(query.systems);
    const groups = query.groups === undefined ? undefined : new Set<string>(query.groups);
    const counts = { duplicate: 0, contradiction: 0, pending_approval: 0, pending_removal: 0 };
    const entries: Array<{ readonly at: number; readonly entry: ContextReviewEntry }> = [];
    // what this person may decide: items in groups they manage, and flags on their own items (admins: everything)
    const asker = await this.#deps.owners?.().asker(who);
    // only items in Review, by the column the store keeps (`store/derived.ts`): never a read of every item
    for await (const record of rows(store.table('context'), { where: { inReview: true } })) {
      if (!seesOrigin(record.origin, who) || (systems !== undefined && !systems.has(record.system))) continue;
      if (groups !== undefined && !groups.has(contextHomeGroup(record))) continue;
      if (asker !== undefined && !maySee(record, asker)) continue;
      for (const kind of reviewKinds(record)) {
        const flag = kind === 'duplicate' ? record.duplicate : kind === 'contradiction' ? record.contradiction : undefined;
        const other = flag === undefined ? undefined : await store.table('context').get(flag.of);
        if (asker !== undefined) {
          const decides = flag === undefined ? manages(record, asker) : (manages(record, asker) || owns(record, asker)) && (other === undefined || maySee(other, asker));
          if (!decides) continue;
        }
        counts[kind] += 1;
        if (!kinds.has(kind)) continue;
        entries.push({
          at: flag?.at ?? record.statusHistory?.at(-1)?.at ?? record.updatedAt,
          entry: { kind, item: reviewItem(record), ...(other === undefined ? {} : { other: reviewItem(other) }), ...(flag === undefined ? {} : { flag }) },
        });
      }
    }
    entries.sort((a, b) => b.at - a.at || a.entry.item.name.localeCompare(b.entry.item.name));
    const offset = Number.parseInt(query.cursor ?? '0', 10) || 0;
    const limit = query.limit ?? REVIEW_PAGE;
    const page = entries.slice(offset, offset + limit).map((one) => one.entry);
    return { items: page, counts, ...(entries.length > offset + limit ? { next: String(offset + limit) } : {}) };
  }

  /** `hub/ctx_merge`: keep one item; links into the other and its mentions point at the kept one, its own drawn links move, and it is hidden. */
  async merge(args: ContextMergeArgs, who: Asking): Promise<ContextMergeResult> {
    const { store, clock, log } = this.#deps;
    const asker = await this.#deps.owners?.().asker(who);
    if (asker === undefined && who.admin !== true) throw reject(403, 'ADMIN_ONLY', 'only an admin can merge context');
    if (args.keep === args.drop) throw reject(422, 'SAME_ITEM', 'give two different items: one to keep and one to merge into it');
    const [keep, drop] = await Promise.all([store.table('context').get(args.keep), store.table('context').get(args.drop)]);
    if (keep === undefined || (asker !== undefined && !maySee(keep, asker))) throw reject(404, 'NO_CONTEXT', `there is no context ${args.keep}`);
    if (drop === undefined || (asker !== undefined && !maySee(drop, asker))) throw reject(404, 'NO_CONTEXT', `there is no context ${args.drop}`);
    if (asker !== undefined && ![keep, drop].every((one) => manages(one, asker) || owns(one, asker))) throw reject(403, 'NO_MANAGE', 'only a manager of both items\' groups (or the owner of both) can merge them');
    const { links, mentions } = await this.moveLinks(keep.name, drop.name, who.actor);
    const at = clock();
    const { duplicate: keptFlag, ...keptRest } = keep;
    const kept: ContextRecord = keptFlag?.of === drop.name ? keptRest : keep;
    await store.table('context').put(kept);
    const { duplicate: _flag, ...dropRest } = drop;
    const hidden = await store.table('context').put({ ...withStatus(dropRest, 'hidden', { by: who.actor, reason: args.reason ?? `Merged into ${keep.name}.`, at }), updatedAt: at });
    await this.#deps.owners?.().history.record(drop.name, 'merge', hidden, { by: who.actor, run: who.run, reason: args.reason ?? `Merged into ${keep.name}.` }, drop);
    this.#deps.onContext?.(keep.name);
    this.#deps.onContext?.(drop.name);
    log.info('context.merged', { keep: keep.name, drop: drop.name, links, mentions, by: who.actor });
    return { kept: keep.name, hidden: drop.name, links, mentions };
  }

  /**
   * Point what led to a merged-away item at the kept one: links people drew (or the hub made from a resource) into it,
   * its own such links, and mentions of it in other items' text.
   */
  async moveLinks(keepName: QualifiedName, dropName: QualifiedName, by: ActorId): Promise<{ links: number; mentions: number }> {
    const { store } = this.#deps;
    const keep = { name: keepName };
    const drop = { name: dropName };
    const graph = this.#deps.graph();
    const target = { kind: 'context' as const, name: keep.name };
    let links = 0;
    // edges into the dropped item that people drew or the hub made from a resource point at the kept one
    for (const edge of await graph.backlinks({ kind: 'context', name: drop.name })) {
      if (edge.from === keep.name || !movable(edge)) continue;
      const relation = DeclarableRelation.safeParse(edge.relation);
      if (!relation.success) continue;
      await graph.author({ from: edge.from, to: target, relation: relation.data, weight: edge.weight, by });
      if (edge.source === 'authored') await graph.remove(edge);
      links += 1;
    }
    // the dropped item's own drawn and resource edges move to the kept one
    for (const edge of await graph.links(drop.name)) {
      if (!movable(edge) || (edge.to.kind === 'context' && edge.to.name === keep.name)) continue;
      const relation = DeclarableRelation.safeParse(edge.relation);
      if (!relation.success) continue;
      await graph.author({ from: keep.name, to: edge.to, relation: relation.data, weight: edge.weight, by });
      links += 1;
    }
    // mentions of the dropped item in other items' text count as mentions of the kept one
    let mentions = 0;
    for (const edge of await graph.backlinks({ kind: 'context', name: drop.name })) {
      if (edge.relation !== 'mentions') continue;
      const from = await store.table('context').get(edge.from);
      if (from === undefined || !from.mentions.context.includes(drop.name)) continue;
      const context = [...new Set(from.mentions.context.map((name) => (name === drop.name ? keep.name : name)))];
      const moved = await store.table('context').put({ ...from, mentions: { ...from.mentions, context } });
      await graph.derive(moved);
      mentions += 1;
    }
    return { links, mentions };
  }

  /** `hub/ctx_not_duplicate`: clear the flag between two items and remember the pair on both. */
  async notDuplicate(args: ContextNotDuplicateArgs, who: Asking): Promise<{ ok: boolean }> {
    const { store } = this.#deps;
    const asker = await this.#deps.owners?.().asker(who);
    if (asker === undefined && who.admin !== true) throw reject(403, 'ADMIN_ONLY', 'only an admin can clear a duplicate flag');
    if (asker !== undefined) {
      const flagged = await store.table('context').get(args.name);
      if (flagged === undefined || !maySee(flagged, asker)) throw reject(404, 'NO_CONTEXT', `there is no context ${args.name}`);
      if (!(manages(flagged, asker) || owns(flagged, asker))) throw reject(403, 'NO_MANAGE', 'only its owner or a manager of its group can clear the flag');
    }
    const pair = [[args.name, args.of], [args.of, args.name]] as const;
    let found = false;
    for (const [name, other] of pair) {
      const record = await store.table('context').get(name);
      if (record === undefined) continue;
      found = true;
      const { duplicate, ...rest } = record;
      const next: ContextRecord = { ...(duplicate?.of === other ? rest : record), notDuplicates: [...new Set([...(record.notDuplicates ?? []), other])] };
      await store.table('context').put(next);
      this.#deps.onContext?.(name);
    }
    if (!found) throw reject(404, 'NO_CONTEXT', `there is no context ${args.name}`);
    return { ok: true };
  }

  /** `hub/ctx_reextract`: fill each item's metadata again now (and split it again), one after another. */
  async reextract(args: ContextReextractArgs, who: Asking, signal: AbortSignal): Promise<ContextReextractResult> {
    if (who.admin !== true) throw reject(403, 'ADMIN_ONLY', 'only an admin can fill context metadata again');
    const result: ContextReextractResult = { done: [], failed: [] };
    for (const name of new Set(args.names)) {
      try {
        const applied = await this.#deps.reextract(name, signal);
        result.done.push({ name, fields: [...applied.fields], ...(applied.split === undefined ? {} : { split: [...applied.split] }) });
      } catch (error) {
        result.failed.push({ name, reason: error instanceof Error ? error.message : String(error) });
      }
    }
    return result;
  }

  /** One item's metadata and status history, for a person who may see it. */
  async metadata(name: QualifiedName, who: Asking): Promise<ContextMetadataView> {
    const record = await this.#deps.store.table('context').get(name);
    if (record === undefined || !seesOrigin(record.origin, who)) throw reject(404, 'NO_CONTEXT', `there is no context ${name}`);
    const { decl } = record;
    return {
      name: record.name, ...(decl.question === undefined ? {} : { question: decl.question }), ...(decl.when === undefined ? {} : { when: decl.when }),
      ...(record.askedBy === undefined ? {} : { askedBy: record.askedBy }), ...(record.validUntil === undefined ? {} : { validUntil: record.validUntil }),
      lastModified: lastModifiedOf(record), status: record.status, ...(record.statusReason === undefined ? {} : { statusReason: record.statusReason }),
      statusHistory: record.statusHistory ?? [], ...(record.metadata === undefined ? {} : { metadata: record.metadata }),
      metadataStale: record.metadata !== undefined && record.metadata.contentHash !== metadataHash(record),
      ...(record.duplicate === undefined ? {} : { duplicate: record.duplicate }), ...(record.contradiction === undefined ? {} : { contradiction: record.contradiction }),
      notDuplicates: record.notDuplicates ?? [], ...(record.split === undefined ? {} : { split: record.split }),
    };
  }

  /** The admin's setting for new context from systems and resources. */
  newContextStatus(): Promise<NewContextStatusView> {
    return readNewContextStatus(this.#deps.store);
  }

  async setNewContextStatus(value: NewContextStatus, who: Asking): Promise<NewContextStatusView> {
    if (who.admin !== true) throw reject(403, 'ADMIN_ONLY', 'only an admin can change what new context starts as');
    const view = await writeNewContextStatus(this.#deps.store, value, who.actor, this.#deps.clock());
    this.#deps.log.info('context.new-status.set', { value, by: who.actor });
    return view;
  }

  /** Remove an item for good: its record, its edges, its index rows (a confirmed removal). */
  async #removeItem(record: ContextRecord): Promise<void> {
    const { store } = this.#deps;
    await this.#deps.graph().replaceResourceLinks(record.name, []);
    await store.tx(async (tx) => { await tx.table('context').remove(record.name); await removeLinksFrom(tx, record.name); await removePlanRows(tx, record.name); });
    await this.#deps.indexer().remove('context', [record.name]);
    this.#deps.onContext?.(record.name);
  }
}

/** Whether a merge moves an edge: one a person drew, or the hub made from a resource (declared and mentioned edges follow their records). */
function movable(edge: ContextLink): boolean {
  return edge.source === 'authored' || edge.source === 'resource';
}
