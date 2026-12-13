/**
 * The hub data query's comparisons of a record's field with bound values, written the way the record indexes serve
 * them (`store/record-indexes.ts`), where that isn't the field's own value (Postgres).
 *
 * A field's value in a query is typed (`engine.ts`: a number field reads `(<text>)::numeric`, a date `::date`), so
 * arithmetic, aggregates and date functions work on it. But an index on such a cast can't be made: one index serves
 * every stored type with a field of that name, and another type's text there would fail the cast on save; and `::date`
 * / `::timestamptz` aren't immutable, so Postgres won't index them at all. So a comparison of the field with a bound
 * value (`=`, `<>`, `<`, `<=`, `>`, `>=`, `in`, `between`, against a literal or a param) reads it as an index has it:
 *
 * - **a number or bool** as `jsonb` (`StoreSql.queryValueJson`), compared with the value as `jsonb`
 *   (`to_jsonb(CAST($1 AS numeric))`): `jsonb` orders numbers as numbers and compares `5` and `5.0` equal, and the
 *   record index on the field (`jsonIndexValue`'s expression) serves it;
 * - **a date or timestamp** as its text (`StoreSql.queryValueText`, `collate "C"`), compared with the value's ISO text:
 *   ISO dates and UTC timestamps order as their text does (as SQLite compares them, its JSON values being text), and
 *   the record index on the field's text read serves it. A timestamp value is written as `toISOString` writes a stored
 *   one (`2026-12-13T09:30:00.000Z`); a date value only when it is a plain `YYYY-MM-DD`.
 *
 * Anything else (a value of another kind, null, a field on both sides, an expression) compares as the base expression
 * writes it, on the typed value. Each class replaces its builtin kind in the engine's registry (`indexedComparisons`),
 * so every query the engine parses uses it; one built otherwise (a clone the planner makes) compares typed, which gives
 * the same rows without the index.
 */
import { BetweenExpr, ComparisonExpr, FieldRefExpr, InExpr, SqlText, boundValue, type Dialect, type Expr, type ExprDef, type Registry, type SqlContext } from '@aeye/query';

/** How a field compares with bound values: its read as the index has it, and a value as that read compares with it. */
export interface IndexedCompare {
  /** The field's read on a query's alias. */
  read(alias: string, ctx: SqlContext): SqlText;
  /** A bound value as `read` compares with it; undefined when it can't (the comparison is then written on the typed value). */
  bind(value: unknown): SqlText | undefined;
}

/** How a type's field (by the type's name in queries) compares with bound values, or undefined: as its value does. */
export type IndexedCompareOf = (type: string, field: string) => IndexedCompare | undefined;

/** The ops written on the index's read: the ones an index serves, which compare alike on `jsonb`, text and the typed value. */
const INDEXED_OPS = new Set(['=', '<>', '<', '<=', '>', '>=']);

/** The field a field-ref names, when it compares through an index, and the alias it is read on. */
function indexedField(expr: Expr, ctx: SqlContext, of: IndexedCompareOf): { readonly compare: IndexedCompare; readonly alias: string } | undefined {
  if (!(expr instanceof FieldRefExpr)) { return undefined; }
  const bound = ctx.scope.lookup(expr.source);
  if (bound?.kind !== 'type') { return undefined; }
  const compare = of(bound.type.name, expr.field);
  return compare === undefined ? undefined : { compare, alias: expr.source };
}

/** A bound value (a literal, or a param that has a value) as the field compares with it. */
function boundAs(compare: IndexedCompare, expr: Expr, ctx: SqlContext): SqlText | undefined {
  const value = boundValue(expr, ctx);
  return value === undefined || value === null ? undefined : compare.bind(value);
}

/** Every bound value as the field compares with it, or undefined when any can't be. */
function allBound(compare: IndexedCompare, exprs: readonly Expr[], ctx: SqlContext): SqlText[] | undefined {
  const bound: SqlText[] = [];
  for (const expr of exprs) {
    const one = boundAs(compare, expr, ctx);
    if (one === undefined) { return undefined; }
    bound.push(one);
  }
  return bound;
}

/**
 * The engine's comparison kinds (`comparison`, `in`, `between`), each writing a field's comparison with bound values on
 * the field's indexed read (`of`), registered in place of the builtin ones.
 */
export function indexedComparisons(registry: Registry, of: IndexedCompareOf): void {
  class IndexedComparison extends ComparisonExpr {
    static override from(json: ExprDef, registry2: Registry): IndexedComparison {
      return IndexedComparison.of(ComparisonExpr.from(json, registry2));
    }

    static override readonly SHAPE: typeof ComparisonExpr.SHAPE = {
      check: (json, ctx) => {
        const built = ComparisonExpr.SHAPE.check(json, ctx);
        return built instanceof ComparisonExpr ? IndexedComparison.of(built) : built;
      },
    };

    static of(expr: ComparisonExpr): IndexedComparison {
      return new IndexedComparison(expr.op, expr.left, expr.right);
    }

    override toSQL(dialect: Dialect, ctx: SqlContext): SqlText {
      if (INDEXED_OPS.has(this.op)) {
        const left = indexedField(this.left, ctx, of);
        const right = left === undefined ? undefined : boundAs(left.compare, this.right, ctx);
        if (left !== undefined && right !== undefined) { return SqlText.join([left.compare.read(left.alias, ctx), SqlText.raw(this.op), right], ' '); }
        const field = indexedField(this.right, ctx, of);
        const value = field === undefined ? undefined : boundAs(field.compare, this.left, ctx);
        if (field !== undefined && value !== undefined) { return SqlText.join([value, SqlText.raw(this.op), field.compare.read(field.alias, ctx)], ' '); }
      }
      return super.toSQL(dialect, ctx);
    }

    override clone(): IndexedComparison {
      return IndexedComparison.of(super.clone());
    }
  }

  class IndexedIn extends InExpr {
    static override from(json: ExprDef, registry2: Registry): IndexedIn {
      return IndexedIn.of(InExpr.from(json, registry2));
    }

    static override readonly SHAPE: typeof InExpr.SHAPE = {
      check: (json, ctx) => {
        const built = InExpr.SHAPE.check(json, ctx);
        return built instanceof InExpr ? IndexedIn.of(built) : built;
      },
    };

    static of(expr: InExpr): IndexedIn {
      return new IndexedIn(expr.value, expr.list, expr.subquery, expr.not);
    }

    override toSQL(dialect: Dialect, ctx: SqlContext): SqlText {
      const field = this.list === undefined || this.list.length === 0 ? undefined : indexedField(this.value, ctx, of);
      const values = field === undefined || this.list === undefined ? undefined : allBound(field.compare, this.list, ctx);
      if (field !== undefined && values !== undefined) {
        return SqlText.join([field.compare.read(field.alias, ctx), SqlText.raw(this.not ? 'NOT IN' : 'IN'), SqlText.join(values, ', ').parens()], ' ');
      }
      return super.toSQL(dialect, ctx);
    }

    override clone(): IndexedIn {
      return IndexedIn.of(super.clone());
    }
  }

  class IndexedBetween extends BetweenExpr {
    static override from(json: ExprDef, registry2: Registry): IndexedBetween {
      return IndexedBetween.of(BetweenExpr.from(json, registry2));
    }

    static override readonly SHAPE: typeof BetweenExpr.SHAPE = {
      check: (json, ctx) => {
        const built = BetweenExpr.SHAPE.check(json, ctx);
        return built instanceof BetweenExpr ? IndexedBetween.of(built) : built;
      },
    };

    static of(expr: BetweenExpr): IndexedBetween {
      return new IndexedBetween(expr.value, expr.lower, expr.upper, expr.not);
    }

    override toSQL(dialect: Dialect, ctx: SqlContext): SqlText {
      const field = indexedField(this.value, ctx, of);
      const bounds = field === undefined ? undefined : allBound(field.compare, [this.lower, this.upper], ctx);
      if (field !== undefined && bounds !== undefined) {
        return SqlText.join([field.compare.read(field.alias, ctx), SqlText.raw(this.not ? 'NOT BETWEEN' : 'BETWEEN'), ...bounds.flatMap((bound, at) => (at === 0 ? [bound] : [SqlText.raw('AND'), bound]))], ' ');
      }
      return super.toSQL(dialect, ctx);
    }

    override clone(): IndexedBetween {
      return IndexedBetween.of(super.clone());
    }
  }

  registry.defineExpr(IndexedComparison).defineExpr(IndexedIn).defineExpr(IndexedBetween);
}
