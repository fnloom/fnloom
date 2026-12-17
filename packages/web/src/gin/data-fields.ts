/**
 * A gin type's field labels for the data viewer (`UiDataView`'s `fields`): given a path into a value of the type, the
 * field's name in plain words and its docs, found by walking the type's wire form (objects' props, through optionals
 * and nullables, a list's or map's values). Named types aren't looked into: their fields keep their keys. Pure.
 */
import { humanize } from '@fnloom/core';
import type { DataField, DataFields, DataPath } from '../ui/index.ts';

type Node = Readonly<Record<string, unknown>>;
const isNode = (value: unknown): value is Node => typeof value === 'object' && value !== null && !Array.isArray(value);

/** A type with its optional and nullable wrappers taken off. */
function bare(def: unknown): Node | undefined {
  let at = def;
  for (let i = 0; i < 8 && isNode(at) && (at['name'] === 'optional' || at['name'] === 'nullable'); i++) {
    const generic = at['generic'];
    at = isNode(generic) ? generic['T'] : undefined;
  }
  return isNode(at) ? at : undefined;
}

/** One step down a type: an object's field (with its docs), a list's or map's value, a tuple's element. */
function step(def: Node, key: string | number): { type: unknown; docs?: string; named: boolean } | undefined {
  const generic = isNode(def['generic']) ? def['generic'] : undefined;
  if (def['name'] === 'obj' && typeof key === 'string') {
    const props = def['props'];
    const prop = isNode(props) ? props[key] : undefined;
    if (!isNode(prop)) { return undefined; }
    return { type: prop['type'], named: true, ...(typeof prop['docs'] === 'string' && prop['docs'] !== '' ? { docs: prop['docs'] } : {}) };
  }
  if (def['name'] === 'list' || def['name'] === 'map') { return generic === undefined ? undefined : { type: generic['V'], named: false }; }
  if (def['name'] === 'tuple' && typeof key === 'number') {
    const elements = def['options'];
    const items = isNode(elements) && Array.isArray(elements['types']) ? elements['types'] : undefined;
    return items === undefined ? undefined : { type: items[key], named: false };
  }
  return undefined;
}

/** The data viewer's labels for values of a type (a `GinTypeDef`, read leniently); undefined without one. */
export function ginFields(type: unknown): DataFields | undefined {
  if (type === undefined || type === null) { return undefined; }
  const cache = new Map<string, DataField | undefined>();
  return (path: DataPath): DataField | undefined => {
    const id = JSON.stringify(path);
    if (cache.has(id)) { return cache.get(id); }
    let at: unknown = type;
    let found: { docs?: string; named: boolean } | undefined;
    for (const key of path) {
      const node = bare(at);
      const next = node === undefined ? undefined : step(node, key);
      if (next === undefined) { cache.set(id, undefined); return undefined; }
      at = next.type;
      found = next;
    }
    const last = path.at(-1);
    const field = found?.named === true && typeof last === 'string' ? { label: humanize(last), ...(found.docs === undefined ? {} : { docs: found.docs }) } : undefined;
    cache.set(id, field);
    return field;
  };
}
