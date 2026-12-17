/**
 * Writing what the metadata model found (`metadata.ts`) onto context items.
 *
 * **One question**: the item gets its question, its `when`, who asked and its shelf life, each only where its source
 * gave none (or the model filled it before), and `metadata` says which model filled which fields from which content.
 * An item that was split before and now answers one question is whole again: its split items are removed and it is in
 * use again.
 *
 * **Several questions**: the item is split into hub items, one per question, each with its part of the text as its
 * content and linked back (`split.from`; the original keeps `split.into`). The original is hidden, so its text doesn't
 * show twice (split into hub items linked to it, hiding the original). Split items take the original's
 * status (an item waiting for approval splits into items waiting for approval), its system, origin, tags, fns and who
 * sees it, and are named from the original and the question (`<name>.q-<hash>`), so splitting again after a change
 * updates the same items; a question that went away takes its item with it.
 *
 * **A memory** (an item a person owns) is never split at once (nothing applies by
 * itself): with `proposeSplit` the split is proposed to its owner, and the item is filled as whole meanwhile.
 */
import {
  contextFit, DEFAULT_CONTEXT_MIN_CHARS, joinThinPieces, qualify, splitName, withStatus, type ActorId, type ContextDecl, type ContextRecord, type MetadataField, type QualifiedName,
} from '@fnloom/core';
import type { ContextGraph } from '../contextor/index.ts';
import { removeLinksFrom } from '../contextor/graph.ts';
import type { Indexer } from '../index/index.ts';
import { contextIndexItems } from '../index/indexer.ts';
import { sha256Hex } from '../link/keys.ts';
import { estimateTokens } from '../resources/rules.ts';
import type { HubStore } from '../store/index.ts';
import type { Extraction, ExtractedQuestion } from './metadata.ts';
import { metadataHash, SPLIT_REASON } from './pending.ts';
import { removePlanRows } from './plan-rows.ts';

export { SPLIT_REASON };

/** What writing an extraction needs. */
export interface ApplyDeps {
  readonly store: HubStore;
  readonly graph: () => Pick<ContextGraph, 'derive'>;
  readonly indexer: () => Pick<Indexer, 'upsert' | 'remove'>;
  readonly clock: () => number;
  /** The hub's own actor: who splits items and hides the originals. */
  readonly hubActor: ActorId;
  /** The most items one item is split into; an item answering more is kept whole (its first question). */
  readonly maxSplit: number;
  /** The least real content a split's part needs to stand alone (`FNLOOM_CONTEXT_MIN_CHARS`); a smaller one joins its neighbour. */
  readonly minChars?: number;
  readonly onContext?: (name: QualifiedName) => void;
  /** Propose splitting a memory into these parts, for its owner to accept (`context-owners`), instead of splitting it. */
  readonly proposeSplit?: (record: ContextRecord, parts: ReadonlyArray<{ readonly title: string; readonly text: string; readonly question: string; readonly when: string }>, model: string) => Promise<unknown>;
}

/** What writing an extraction did: the fields filled, and the split items when it was split. */
export interface Applied {
  readonly fields: readonly MetadataField[];
  readonly split?: readonly QualifiedName[];
  /** The items written (the original, and its split items), for the duplicate check. */
  readonly written: readonly QualifiedName[];
}

/** A split item's name: the original's, and a hash of its question, so the same question keeps its item. */
export function splitItemName(original: QualifiedName, question: string): QualifiedName {
  const { system, local } = splitName(original);
  return qualify(system, `${local}.q-${sha256Hex(question.trim().toLowerCase()).slice(0, 8)}`);
}

/** The status an original had before a split hid it: its own, unless it is the hub's split hiding (then active). */
function ownStatus(record: ContextRecord): ContextRecord['status'] {
  return record.status === 'hidden' && record.statusReason === SPLIT_REASON ? 'active' : record.status;
}

/** Writes extractions onto the store. */
export class ExtractionWriter {
  readonly #deps: ApplyDeps;

  constructor(deps: ApplyDeps) {
    this.#deps = deps;
  }

  /** Write one extraction of `record` (read again first, so a change meanwhile is not lost). */
  async apply(record: ContextRecord, extraction: Extraction): Promise<Applied> {
    // an item injected into agents' prompts is read there whole, and its split items would not be injected: it stays
    // whole (its first question), so splitting it never takes it out of the prompts
    const asked = extraction.questions.length > this.#deps.maxSplit || record.decl.inject !== undefined ? extraction.questions.slice(0, 1) : extraction.questions;
    // a question whose part of the text is too small to stand alone joins its neighbour (`contextFit`); one left is no split
    const minChars = this.#deps.minChars ?? DEFAULT_CONTEXT_MIN_CHARS;
    const questions = asked.length < 2 ? asked : joinThinPieces(asked,
      (found) => contextFit({ title: found.question, content: found.answer === '' ? record.decl.content : found.answer, source: record.name }, { minChars }).fits,
      (kept, thin, after) => (kept.answer === '' || thin.answer === '' ? { ...kept, answer: '' } : { ...kept, answer: after ? `${kept.answer.trimEnd()}\n\n${thin.answer}` : `${thin.answer.trimEnd()}\n\n${kept.answer}` }));
    const [first] = questions;
    if (first === undefined) return { fields: [], written: [] };
    if (questions.length > 1 && record.origin?.type === 'memory' && this.#deps.proposeSplit !== undefined && record.split?.into === undefined) {
      const parts = questions.map((found) => ({ title: found.question, text: found.answer === '' ? (record.decl.content ?? '') : found.answer, question: found.question, when: found.when }));
      await this.#deps.proposeSplit(record, parts, extraction.model);
      return this.#whole(record, first, extraction.model);
    }
    return questions.length === 1 ? this.#whole(record, first, extraction.model) : this.#split(record, questions, extraction.model);
  }

  /** One question: fill the item's own fields, and undo an earlier split. */
  async #whole(record: ContextRecord, found: ExtractedQuestion, model: string): Promise<Applied> {
    const { clock, hubActor } = this.#deps;
    const filled = record.metadata?.fields ?? [];
    const mayFill = (field: MetadataField, given: unknown): boolean => given === undefined || filled.includes(field);
    const fields: MetadataField[] = [];
    const decl: ContextDecl = { ...record.decl };
    if (mayFill('question', record.decl.question)) { decl.question = found.question; fields.push('question'); }
    if (mayFill('when', record.decl.when)) { decl.when = found.when; fields.push('when'); }
    const askedBy = mayFill('askedBy', record.askedBy) ? found.askedBy : record.askedBy;
    if (mayFill('askedBy', record.askedBy)) fields.push('askedBy');
    const fillsUntil = mayFill('validUntil', record.validUntil);
    if (fillsUntil && found.validUntil !== undefined) fields.push('validUntil');
    const { split: _split, validUntil: oldUntil, ...rest } = record;
    const validUntil = fillsUntil ? found.validUntil : oldUntil;
    let next: ContextRecord = {
      ...rest, decl, ...(askedBy === undefined ? {} : { askedBy }), ...(validUntil === undefined ? {} : { validUntil }),
      metadata: { model, at: clock(), contentHash: metadataHash(record), fields },
      ...(record.split?.from === undefined ? {} : { split: { from: record.split.from } }),
    };
    // split before, whole now: its split items go, and it is in use again
    const parts = record.split?.into ?? [];
    for (const part of parts) await this.#remove(part);
    if (record.statusReason === SPLIT_REASON) next = withStatus(next, ownStatus(record), { by: hubActor, reason: undefined, at: clock() });
    await this.#write(next);
    return { fields, written: [next.name] };
  }

  /** Several questions: one hub item per question, the original hidden and pointing at them. */
  async #split(record: ContextRecord, questions: readonly ExtractedQuestion[], model: string): Promise<Applied> {
    const { store, clock, hubActor } = this.#deps;
    const at = clock();
    const status = ownStatus(record);
    const names: QualifiedName[] = [];
    for (const found of questions) {
      const name = splitItemName(record.name, found.question);
      if (names.includes(name)) continue;
      names.push(name);
      const existing = await store.table('context').get(name);
      const decl: ContextDecl = {
        name: splitName(name).local, description: found.question, ...(record.decl.title === undefined ? {} : { title: `${record.decl.title}: ${found.question}` }),
        content: found.answer === '' ? (record.decl.content ?? '') : found.answer, summary: found.question, question: found.question, when: found.when,
        imports: [], fns: record.decl.fns, suggestFns: record.decl.suggestFns, suggest: record.decl.suggest, visible: record.decl.visible, tags: record.decl.tags,
        ...(record.decl.niche === undefined ? {} : { niche: record.decl.niche }), ...(record.decl.weight === undefined ? {} : { weight: record.decl.weight }),
        links: [{ to: { kind: 'context', name: record.name }, relation: 'related', weight: 0.5 }],
      };
      const content = decl.content ?? '';
      const part: ContextRecord = {
        name, system: record.system, ...(record.origin === undefined ? {} : { origin: record.origin }), declaredBy: 'runtime', decl,
        status: existing?.status ?? status, ...(existing?.statusReason === undefined ? {} : { statusReason: existing.statusReason }),
        ...(existing?.statusHistory === undefined ? {} : { statusHistory: existing.statusHistory }),
        ...(record.systemOff === undefined ? {} : { systemOff: record.systemOff }),
        lastModified: record.lastModified ?? record.updatedAt, askedBy: found.askedBy, ...(found.validUntil === undefined ? {} : { validUntil: found.validUntil }),
        split: { from: record.name }, metadata: { model, at, contentHash: metadataHash({ decl }), fields: ['question', 'when', 'askedBy', ...(found.validUntil === undefined ? [] : ['validUntil' as const])] },
        ...(existing?.notDuplicates === undefined ? {} : { notDuplicates: existing.notDuplicates }),
        tokens: { full: estimateTokens(content), summary: estimateTokens(found.question) },
        mentions: { context: [], fns: [] }, stale: false, updatedAt: at,
      };
      await this.#write(part);
    }
    for (const old of record.split?.into ?? []) if (!names.includes(old)) await this.#remove(old);
    const hidden = status === 'hidden' ? record : withStatus(record, 'hidden', { by: hubActor, reason: SPLIT_REASON, at });
    const original: ContextRecord = { ...hidden, split: { ...(record.split?.from === undefined ? {} : { from: record.split.from }), into: names }, metadata: { model, at, contentHash: metadataHash(record), fields: [] } };
    await this.#write(original);
    return { fields: [], split: names, written: [original.name, ...names] };
  }

  /** Store a record, its derived edges and its index rows, and say it changed. */
  async #write(record: ContextRecord): Promise<void> {
    await this.#deps.store.table('context').put(record);
    await this.#deps.graph().derive(record);
    await this.#deps.indexer().upsert(contextIndexItems(record.name, record.decl, record.system), { vectors: 'background' });
    this.#deps.onContext?.(record.name);
  }

  /** Remove a split item that no longer has a question, with its edges and index rows. */
  async #remove(name: QualifiedName): Promise<void> {
    const { store } = this.#deps;
    const gone = await store.table('context').get(name);
    if (gone?.split?.from === undefined) return;
    await store.tx(async (tx) => { await tx.table('context').remove(name); await removeLinksFrom(tx, name); await removePlanRows(tx, name); });
    await this.#deps.indexer().remove('context', [name]);
    this.#deps.onContext?.(name);
  }
}
