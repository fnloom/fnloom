/**
 * The relations between stored types that declared refs make (`RecordStorage.refs`), as the records query engine reads
 * them (`relationsOf`): each type's own refs (`out`: this type holds the ids) and the has-many sides other types name on
 * it (`in`: their `inverse`). Pure: it reads the stored types it is given and nothing else, so the engine builds its
 * relation fields from the same catalog snapshot it builds its types from.
 *
 * - A ref to a type the reader can't see (`sees` false) stays an `out` relation with `visible: false`: the field shows
 *   the id only, with no join. A hidden type's refs to a visible one make no `in` relation (its records can't be read).
 * - A ref to a person, a group or a resource (`RECORD_REF_HUB_TARGETS`) is an `out` relation to that thing; it has no
 *   inverse and is always visible as far as the type goes (the hub shows the person's name, or the resource's).
 */
import { isRecordTarget, type RecordRef, type RecordRefRemoval, type RecordRefTarget, type RecordStorage } from './data.ts';
import type { QualifiedName } from './primitives.ts';

/** A stored type as `relationsOf` reads it: its name and its storage (only `refs` matters). */
export interface RefsOfType {
  readonly name: QualifiedName;
  readonly records?: Pick<RecordStorage, 'refs'> | undefined;
}

/** One relation of a stored type. */
export interface RecordRelation {
  /**
   * The relation's name on the type asked about: the ref's field for `out` (`board`), the inverse's name for `in`
   * (`tasks`). Unique per type among its relations and fields (the declaring systems name them).
   */
  readonly name: string;
  /** `out`: the type asked about holds the ids (belongs-to, or a list of ids); `in`: another type's ref names it (has-many). */
  readonly direction: 'out' | 'in';
  /** The type whose records hold the ids. */
  readonly from: QualifiedName;
  /** The field of `from` that holds them. */
  readonly field: string;
  /** What the ids name: a stored type, or a person, group or resource. */
  readonly to: RecordRefTarget;
  /** The other end, seen from the type asked about: `to` for `out`, `from` for `in`. */
  readonly other: RecordRefTarget;
  /** The field holds a list of ids (`RecordRef.many`). */
  readonly many: boolean;
  /**
   * How many records of the other end one record relates to: `one` (a single ref), `many` (a list ref, or any `in`
   * side). What `@aeye/query`'s relation `count` is (`1` or more).
   */
  readonly cardinality: 'one' | 'many';
  /** The `out` relation's inverse name on its target, when it declares one. */
  readonly inverse?: string | undefined;
  /** What a removal of a named record does (`RecordRef.onRemove`, default `keep`). */
  readonly onRemove: RecordRefRemoval;
  /** Whether the reader sees the other end: false, the field shows ids only and nothing joins across it. */
  readonly visible: boolean;
}

/** The relations of one declared ref, from its declaring type. */
function outOf(type: RefsOfType, field: string, ref: RecordRef, sees: (type: QualifiedName) => boolean): RecordRelation {
  const many = ref.many === true;
  return {
    name: field, direction: 'out', from: type.name, field, to: ref.to, other: ref.to, many, cardinality: many ? 'many' : 'one',
    ...(ref.inverse === undefined ? {} : { inverse: ref.inverse }), onRemove: ref.onRemove ?? 'keep',
    visible: !isRecordTarget(ref.to) || sees(ref.to),
  };
}

/**
 * The relations of a stored type, both ways: its own refs (`out`, in field order), then the inverses other seen types
 * declare onto it (`in`, by declaring type then field). `types` is every stored type the engine knows (the catalog's);
 * `sees` says which the reader sees (default: all). A type not among `types` has only the `in` side.
 */
export function relationsOf(type: QualifiedName, types: Iterable<RefsOfType>, sees: (type: QualifiedName) => boolean = () => true): RecordRelation[] {
  const all = [...types];
  const self = all.find((candidate) => candidate.name === type);
  const out = Object.entries(self?.records?.refs ?? {}).map(([field, ref]) => outOf(self ?? { name: type }, field, ref, sees));
  const inward: RecordRelation[] = [];
  for (const other of [...all].sort((a, b) => a.name.localeCompare(b.name))) {
    if (!sees(other.name)) continue;
    for (const [field, ref] of Object.entries(other.records?.refs ?? {})) {
      if (ref.to !== type || ref.inverse === undefined) continue;
      inward.push({
        name: ref.inverse, direction: 'in', from: other.name, field, to: type, other: other.name, many: ref.many === true, cardinality: 'many',
        onRemove: ref.onRemove ?? 'keep', visible: true,
      });
    }
  }
  return [...out, ...inward];
}

/**
 * Every declared ref that names a stored type (`to`), with the type that declares it: what a removal of one of its records
 * must look at (`onRemove`). In name then field order.
 */
export function refsTo(to: QualifiedName, types: Iterable<RefsOfType>): Array<{ readonly from: QualifiedName; readonly field: string; readonly ref: RecordRef }> {
  return [...types].sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((type) => Object.entries(type.records?.refs ?? {}).filter(([, ref]) => ref.to === to).map(([field, ref]) => ({ from: type.name, field, ref })));
}
