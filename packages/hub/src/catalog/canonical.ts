/**
 * Canonical JSON of declarations, cheaply. The catalog compares and hashes declarations on every import, and a system
 * that reconnects sends the same manifest again: before, every compare parsed both sides with zod's `Json` (to refuse
 * what isn't JSON) and wrote them out sorted, every time. Here:
 *
 * - `canonicalOf(value)` gives exactly `canonicalJson(Json.parse(value))`, from one walk that checks JSON-ness as it
 *   goes; anything the walk doesn't plainly know (`undefined`, a class instance, a number JSON can't hold) goes the old
 *   way, so what is refused and how is unchanged.
 * - An object's canonical text is kept (a `WeakMap` by identity), so a declaration the hub keeps (the stored manifest's,
 *   which the next import compares against) is written out once. Declarations are never changed in place once the
 *   catalog has them: a change is a new object.
 * - `jsonCanonicalOf(value)` is `canonicalJson(Json.parse(JSON.parse(JSON.stringify(value))))` (what a manifest's hash
 *   is of: fields set to `undefined` left out), with the same fast walk and fallback.
 */
import { Json } from '@fnloom/core';
import { canonicalJson } from '@fnloom/sdk';

/** Canonical text of objects already written out, by identity. */
const known = new WeakMap<object, string>();

/** A walk met something it doesn't plainly know: the caller goes the old way. */
const SLOW = Symbol('slow');

/** Whether a value is a plain object (what `Json` takes as a record). */
function plain(value: object): value is Record<string, unknown> {
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * The canonical text of a JSON value, or `SLOW`. `dropUndefined`: object fields set to `undefined` are left out and
 * `undefined` in an array is `null` (as `JSON.stringify` does); otherwise either is `SLOW` (`Json` refuses them).
 */
function walk(value: unknown, dropUndefined: boolean): string | typeof SLOW {
  switch (typeof value) {
    case 'string': return JSON.stringify(value);
    case 'boolean': return value ? 'true' : 'false';
    case 'number': return Number.isFinite(value) ? JSON.stringify(value) : SLOW;
    case 'object': break;
    case 'bigint': case 'function': case 'symbol': case 'undefined': return SLOW;
  }
  if (value === null) return 'null';
  const cached = known.get(value);
  if (cached !== undefined) return cached;
  let text: string;
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (let i = 0; i < value.length; i++) {
      const item: unknown = value[i];
      if (item === undefined && dropUndefined) { parts.push('null'); continue; }
      const one = walk(item, dropUndefined);
      if (one === SLOW) return SLOW;
      parts.push(one);
    }
    text = `[${parts.join(',')}]`;
  } else {
    if (!plain(value) || 'toJSON' in value) return SLOW;
    const parts: string[] = [];
    for (const key of Object.keys(value).sort()) {
      const field = value[key];
      if (field === undefined) {
        if (dropUndefined) continue;
        return SLOW;
      }
      const one = walk(field, dropUndefined);
      if (one === SLOW) return SLOW;
      parts.push(`${JSON.stringify(key)}:${one}`);
    }
    text = `{${parts.join(',')}}`;
  }
  // only what is JSON as it stands is kept (a text with fields left out isn't this object's in the strict sense)
  if (!dropUndefined) known.set(value, text);
  return text;
}

/** `canonicalJson(Json.parse(value))`, fast, and kept for objects. Throws as `Json.parse` does for what isn't JSON. */
export function canonicalOf(value: unknown): string {
  const fast = walk(value, false);
  return fast === SLOW ? canonicalJson(Json.parse(value)) : fast;
}

/** `canonicalJson(Json.parse(JSON.parse(JSON.stringify(value))))`: a value's canonical text as JSON would carry it. */
export function jsonCanonicalOf(value: unknown): string {
  const fast = walk(value, true);
  return fast === SLOW ? canonicalJson(Json.parse(JSON.parse(JSON.stringify(value)))) : fast;
}
