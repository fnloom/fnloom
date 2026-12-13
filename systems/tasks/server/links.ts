/**
 * Relations between tasks as record refs: each relation is held by one task's record, in one of its ref fields
 * (`tasks/Task` refs, declared in `shared/index.ts`), and the store's `links` table is an index of them rebuilt from the
 * records (`TaskStore.putLinks`), which the graph, `related` and the views read.
 *
 * | kind         | reads                     | held by  | field            |
 * |--------------|---------------------------|----------|------------------|
 * | `parent`     | A is the parent of B      | B        | `parent` (one)   |
 * | `blocks`     | A blocks B                | B        | `waitsFor` (list)|
 * | `related`    | A is related to B         | either   | `related` (list) |
 * | `duplicate`  | A duplicates B            | A        | `duplicateOf`    |
 * | `repeat`     | A is a repeat of B        | A        | `repeatOf`       |
 * | `discovered` | A was found while doing B | A        | `discoveredFrom` |
 *
 * A record names any task the hub has; a link to itself is never kept.
 */
import { normalRelation, RELATION_KINDS, RELATION_WORDS, type Relation, type RelationKind } from '../shared/graph.ts';
import type { TaskValue } from '../shared/types.ts';

/** The ref fields of a task that hold relations. */
export const LINK_FIELDS = ['parent', 'waitsFor', 'related', 'duplicateOf', 'repeatOf', 'discoveredFrom'] as const;
export type LinkField = (typeof LINK_FIELDS)[number];

/** Each kind's field, and whether it holds a list. */
export const FIELD_OF: Readonly<Record<RelationKind, { readonly field: LinkField; readonly many: boolean }>> = {
  parent: { field: 'parent', many: false },
  blocks: { field: 'waitsFor', many: true },
  related: { field: 'related', many: true },
  duplicate: { field: 'duplicateOf', many: false },
  repeat: { field: 'repeatOf', many: false },
  discovered: { field: 'discoveredFrom', many: false },
};

/**
 * Which task holds a relation and which task it names: the child for `parent`, the waiting task for `blocks`, else the
 * `from` side (for `related`, the normal form's smaller id, though the other side may hold it too).
 */
export function holderOf(relation: Relation): { readonly holder: string; readonly other: string } {
  if (relation.kind === 'parent' || relation.kind === 'blocks') { return { holder: relation.to, other: relation.from }; }
  const r = normalRelation(relation);
  return { holder: r.from, other: r.to };
}

/** The relation a task holds in a field, naming `other`. */
function relationOf(id: string, kind: RelationKind, other: string): Relation {
  if (kind === 'parent' || kind === 'blocks') { return { from: other, to: id, kind }; }
  return normalRelation({ from: id, to: other, kind });
}

/** The ids one ref field of a task names (one, a list, or none). */
export function idsIn(value: Partial<Pick<TaskValue, LinkField>>, field: LinkField): string[] {
  const held = value[field];
  return held === undefined ? [] : typeof held === 'string' ? [held] : [...held];
}

/** The relations a task's record holds, normal and once each; a link to itself left out. */
export function linksOf(id: string, value: Partial<Pick<TaskValue, LinkField>>): Relation[] {
  const found = new Map<string, Relation>();
  for (const kind of RELATION_KINDS) {
    for (const other of idsIn(value, FIELD_OF[kind].field)) {
      if (other === id) { continue; }
      const relation = relationOf(id, kind, other);
      found.set(`${relation.from}\n${relation.to}\n${relation.kind}`, relation);
    }
  }
  return [...found.values()];
}

/**
 * A task's value holding one more relation (`holder` is the task, one of the relation's ends), or the problem when its
 * one-only field already names another task (a task duplicates, repeats and was found from one task; it has one parent).
 * The value itself when it holds it already.
 */
export function withLink(value: TaskValue, holder: string, relation: Relation): TaskValue | { readonly problem: string } {
  const other = relation.from === holder ? relation.to : relation.from;
  const { field, many } = FIELD_OF[relation.kind];
  const had = idsIn(value, field);
  if (had.includes(other)) { return value; }
  if (many) { return withField(value, field, [...had, other]); }
  if (had.length > 0) {
    return { problem: `"${value.name}" (${holder}) already ${relation.kind === 'parent' ? 'has a parent' : RELATION_WORDS[relation.kind]} ${relation.kind === 'parent' ? `(${had[0] ?? ''})` : had[0] ?? ''}: a task has one. Remove that relation first (tasks/unrelate), or keep it.` };
  }
  return withField(value, field, [other]);
}

/** A task's value without a relation (a list field left out when it empties), or undefined when it doesn't hold it. */
export function withoutLink(value: TaskValue, holder: string, relation: Relation): TaskValue | undefined {
  const other = relation.from === holder ? relation.to : relation.from;
  const { field } = FIELD_OF[relation.kind];
  if (!linksOf(holder, value).some((held) => sameRelation(held, relation))) { return undefined; }
  return withField(value, field, idsIn(value, field).filter((id) => id !== other));
}

/** A task's value with every relation id mapped through `to` (undefined drops it): new tasks' temporary ids made real. */
export function mapLinks(value: TaskValue, to: (id: string) => string | undefined): TaskValue {
  let next = value;
  for (const field of LINK_FIELDS) {
    if (value[field] === undefined) { continue; }
    next = withField(next, field, idsIn(value, field).flatMap((id) => { const mapped = to(id); return mapped === undefined ? [] : [mapped]; }));
  }
  return next;
}

/**
 * A task's value with one relation field set to `ids` (a one-only field to the first), or left out when there are none:
 * a list field emptied is left out rather than kept as `[]`.
 */
function withField(value: TaskValue, field: LinkField, ids: readonly string[]): TaskValue {
  const next: TaskValue = { ...value };
  const [first] = ids;
  switch (field) {
    case 'waitsFor': if (ids.length === 0) { delete next.waitsFor; } else { next.waitsFor = [...ids]; } break;
    case 'related': if (ids.length === 0) { delete next.related; } else { next.related = [...ids]; } break;
    case 'parent': if (first === undefined) { delete next.parent; } else { next.parent = first; } break;
    case 'duplicateOf': if (first === undefined) { delete next.duplicateOf; } else { next.duplicateOf = first; } break;
    case 'repeatOf': if (first === undefined) { delete next.repeatOf; } else { next.repeatOf = first; } break;
    case 'discoveredFrom': if (first === undefined) { delete next.discoveredFrom; } else { next.discoveredFrom = first; } break;
  }
  return next;
}

/** Whether two relations are the same, in their normal form. */
export function sameRelation(a: Relation, b: Relation): boolean {
  const x = normalRelation(a);
  const y = normalRelation(b);
  return x.from === y.from && x.to === y.to && x.kind === y.kind;
}
