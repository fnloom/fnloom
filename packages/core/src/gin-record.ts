/**
 * The harness's own gin type `record<V>`: a JSON object with any text keys, each value a `V` (an object over open
 * keys, such as a saved query's params by name). gin has no such type: its `map` is a list of `{key, value}` pairs, and
 * an open record used to become `any`, so a model was told nothing about its shape and the hub couldn't tell an
 * object was wanted there. A `record` value schema is `a.record(V)` (`valueA`), whose JSON schema is an object with
 * `additionalProperties` of `V` (pairs for a model that can't write open objects), and its values stay plain JSON objects (as `any`'s do): a fn gets what was sent.
 *
 * It also defines `optional` again, so that a field that is optional and nullable tells null from absent
 * (`KeepsNullOptional`).
 *
 * Every registry the harness parses types with defines it (`harnessRegistry`, or `defineHarnessTypes` on one made
 * elsewhere). A registry without it can't read a type that uses it, so make registries here.
 */
import { createRegistry, OptionalType, OrType, Type, TypeError as GinTypeError, Value, type CodeOptions, type CompatOptions, type Registry, type Rnd, type TypeDef, type TypeScope } from '@aeye/gin';
import { a, type AnySchema } from '@aeye/schema';

/** What a gin type's value schema takes. */
type ValueSchemaOptions = Parameters<Type['toA']>[0];

/**
 * A record's logical value, as gin types it: like `any`'s, whatever JSON was sent (gin's runtime forms are typed by
 * the value type, which plain JSON objects are not).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- gin's own `any` is typed so; a record keeps plain JSON
type Plain = any;

/** Whether a value is a JSON object (not null, not a list, not a live Map). */
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Map);
}

/** `record<V>`: an object with any text keys, each value a `V`, kept as plain JSON (as `any` keeps its values). */
export class RecordType extends Type<Plain, Record<string, never>> {
  static readonly NAME = 'record';
  readonly name = RecordType.NAME;

  /** `record` takes no options; its one type parameter is the values' type. */
  static readonly optionKeys = [] as const;
  static readonly genericKeys = ['V'] as const;

  static from(json: TypeDef, scope: TypeScope): RecordType {
    const value = json.generic?.['V'];
    return new RecordType(scope, value === undefined ? scope.registry.any() : scope.parse(value));
  }

  /** Its TypeDef in gin's `a` grammar: `{ name: 'record', generic: { V } }`. */
  static toA(): AnySchema {
    return a.object({ name: a.literal(RecordType.NAME), generic: a.object({ V: a.ref('TypeDef') }).optional() }).describe('A record: an object with any text keys, each value a V.');
  }

  constructor(scope: TypeScope, value: Type) {
    super(scope, {}, { V: value });
  }

  /** The values' type. */
  get value(): Type {
    const value = this.generic['V'];
    if (value === undefined) throw new Error('record has no value type');
    return value;
  }

  valid(raw: unknown, scope?: TypeScope): raw is Record<string, unknown> {
    // a record's raw value is the plain JSON it was sent as, not gin's runtime form, so each value is checked by parsing it
    return isObject(raw) && Object.values(raw).every((item) => {
      try {
        this.value.parse(item, scope);
        return true;
      } catch {
        return false;
      }
    });
  }

  parse(json: unknown, scope?: TypeScope): Value {
    if (!isObject(json)) {
      throw new GinTypeError({ path: [], code: 'record.invalid', message: 'record.parse: expected an object of values by key', severity: 'error' });
    }
    // each value is checked by the values' type and kept as sent: a record's value is plain JSON
    for (const [key, item] of Object.entries(json)) {
      try {
        this.value.parse(item, scope);
      } catch (error) {
        throw new GinTypeError({ path: [key], code: 'record.value', message: `record.parse: ${key}: ${error instanceof Error ? error.message : String(error)}`, severity: 'error' });
      }
    }
    return new Value(this, json);
  }

  encode(raw: Plain): Plain {
    return raw;
  }

  create(): Plain {
    return {};
  }

  random(_rnd: Rnd): Plain {
    return {};
  }

  /**
   * A record accepts another whose values its own values accept. The values are compared with `compatible`, not
   * `compatibleType`: only `compatible` takes the other side's `or` apart (each variant must fit) and sees through
   * optionals and named types (in `scope`), so `record<or<A, B>>` accepts the same `record<or<A, B>>` parsed again.
   */
  compatibleType(other: Type, opts?: CompatOptions, scope?: TypeScope): boolean {
    return other instanceof RecordType && this.value.compatible(other.value, opts, scope);
  }

  or(other: Type): Type {
    return other instanceof RecordType && this.value.compatible(other.value) ? this : other;
  }

  narrow(): Record<string, never> {
    return {};
  }

  toJSON(): TypeDef {
    return { name: RecordType.NAME, generic: { V: this.value.toJSON() } };
  }

  clone(): RecordType {
    return new RecordType(this.scope, this.value);
  }

  toCode(_registry?: Registry, options?: CodeOptions): string {
    return `${this.docsPrefix(options)}record<${this.value.toCode(undefined, options)}>`;
  }

  /** A value: an object of `V`s by key (a model that can't write open objects is shown pairs, decoded back). */
  override valueA(opts?: ValueSchemaOptions): AnySchema {
    return a.record(this.value.toA(opts));
  }

  /** The value slot of a `new`: an expression per key. */
  override toNewA(): AnySchema {
    return a.record(a.ref('Expr'));
  }
}

/** Whether a type has `null` among its own values: a `nullable`, `null`, or a union with one of them. */
export function takesNull(type: Type): boolean {
  if (type instanceof OrType) return type.variants.some(takesNull);
  return type.name === 'nullable' || type.name === 'null';
}

/**
 * gin's `optional`, except that a `null` its inner type takes is kept. gin reads `null` at any optional as absent, so a
 * field typed `optional<nullable<T>>` ("null removes it, absent leaves it") never got the null. An optional whose inner
 * type doesn't take null still reads one as absent: some models write null for every arg they don't use.
 */
class KeepsNullOptional<T> extends OptionalType<T> {
  static override from(json: TypeDef, scope: TypeScope): OptionalType {
    return new KeepsNullOptional(scope, json.generic?.['T'] === undefined ? scope.registry.any() : scope.parse(json.generic['T']));
  }

  override parse(json: unknown, scope?: TypeScope): Value<T | undefined> {
    if (json !== null || !takesNull(this.inner)) return super.parse(json, scope);
    return new Value<T | undefined>(this, this.inner.parse(null, scope).raw);
  }

  override or(other: Type<T | undefined>): Type<T | undefined> {
    const either = super.or(other);
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- gin's join of two optionals of T is one
    return either instanceof OptionalType ? new KeepsNullOptional<T>(this.scope, either.inner as Type<T>) : either;
  }

  override clone(): OptionalType<T> {
    return new KeepsNullOptional(this.scope, this.inner.clone());
  }
}

/** Define the harness's own gin types (`record`, and an `optional` that keeps a null its type takes) on a registry; returns it. */
export function defineHarnessTypes<R extends Registry>(registry: R): R {
  if (registry.typeClass(RecordType.NAME) !== undefined) return registry;
  registry.define(RecordType);
  registry.define(KeepsNullOptional);
  const optional = registry.optional.bind(registry);
  registry.optional = <T>(inner: Type<T>): OptionalType<T> => new KeepsNullOptional<T>(optional(inner).scope, inner);
  return registry;
}

/** A gin registry of the built-in types and the harness's own (`record`): the one way the harness makes one. */
export function harnessRegistry(): Registry {
  return defineHarnessTypes(createRegistry());
}
