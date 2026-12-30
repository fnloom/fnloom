/**
 * A query checked against the engine (`compileQuery`) and what it does to data (`effectsOf`): a read, an insert, an
 * update, a delete, and a CTE whose final statement deletes or updates (a write, never a read); the read-only refusal
 * of such a CTE; unknown tables; join limits; whether it pages; and the call's plan (`planQuery`, `planCall`): a list
 * pages with `limit`/`offset`, a read with its own limit reads at most one past the cap.
 */
import { createRegistry, QueryEngine, SqliteDialect } from '@aeye/query';
import { describe, expect, it } from 'vitest';
import { compileQuery, effectsOf, planCall, planQuery, type CompiledQuery, type Refusal } from './compile.ts';

/** Orders and their customers: two types, a relation from orders to customers. */
function engine(): QueryEngine {
  const registry = createRegistry();
  registry.registerType(registry.parseType({
    name: 'customers', count: 100,
    fields: [{ name: 'id', type: { kind: 'number', whole: true } }, { name: 'name', type: { kind: 'text' } }],
  }));
  registry.registerType(registry.parseType({
    name: 'orders', count: 1000,
    fields: [
      { name: 'id', type: { kind: 'number', whole: true } }, { name: 'status', type: { kind: 'text' } }, { name: 'total', type: { kind: 'number' } },
      { name: 'customer_id', type: { kind: 'number', whole: true } },
    ],
  }));
  registry.registerType(registry.parseType({ name: 'archive', count: 10, fields: [{ name: 'id', type: { kind: 'number', whole: true } }, { name: 'status', type: { kind: 'text' } }] }));
  return new QueryEngine(registry);
}

const ref = (source: string, field: string) => ({ kind: 'field-ref', source, field });
const lit = (value: unknown) => ({ kind: 'literal', value });
const cancelled = { kind: 'comparison', op: '=', left: ref('orders', 'status'), right: lit('cancelled') };
const READ = { kind: 'select', fields: [{ expr: ref('orders', 'id'), as: 'id' }, { expr: ref('orders', 'total'), as: 'total' }], from: { kind: 'type', type: 'orders' } };
/** A CTE naming the cancelled orders, whose final statement deletes them. */
const CTE_DELETE = {
  kind: 'cte',
  ctes: [{ name: 'gone', query: { kind: 'select', fields: [{ expr: ref('orders', 'id'), as: 'id' }], from: { kind: 'type', type: 'orders' }, where: [cancelled] } }],
  final: { kind: 'delete', from: 'orders', where: [cancelled] },
};
const CTE_UPDATE = { ...CTE_DELETE, final: { kind: 'update', type: 'orders', set: { status: lit('archived') }, where: [cancelled] } };
const CTE_READ = { ...CTE_DELETE, final: { kind: 'select', fields: [{ expr: ref('gone', 'id'), as: 'id' }], from: { kind: 'type', type: 'gone' } } };

function compiled(json: unknown, options: Parameters<typeof compileQuery>[2] = {}): CompiledQuery {
  const result = compileQuery(engine(), json, options);
  if (!('query' in result)) { throw new Error(result.problems.join('\n')); }
  return result;
}

function refused(json: unknown, options: Parameters<typeof compileQuery>[2] = {}): Refusal {
  const result = compileQuery(engine(), json, options);
  if ('query' in result) { throw new Error('expected a refusal'); }
  return result;
}

describe('what a query does to data', () => {
  it('reads a select: no writes, pages as a list', () => {
    const read = compiled(READ);
    expect(read).toMatchObject({ writes: false, list: true, mode: 'read', affected: [], tables: ['orders'] });
    expect(effectsOf(read)).toEqual({ mode: 'read', reads: ['orders'], writes: [] });
    expect(read.columns.map((column) => column.name)).toEqual(['id', 'total']);
  });

  it('writes with an insert, an update and a delete, each naming its table', () => {
    const insert = compiled({ kind: 'insert', into: 'archive', fields: ['id', 'status'], select: { kind: 'select', fields: [{ expr: ref('orders', 'id'), as: 'id' }, { expr: ref('orders', 'status'), as: 'status' }], from: { kind: 'type', type: 'orders' } } });
    expect(effectsOf(insert)).toEqual({ mode: 'write', reads: ['orders'], writes: ['archive'] });
    const update = compiled({ kind: 'update', type: 'orders', set: { status: lit('archived') }, where: [cancelled] });
    expect(update).toMatchObject({ writes: true, list: false });
    expect(effectsOf(update)).toEqual({ mode: 'write', reads: ['orders'], writes: ['orders'] });
    expect(effectsOf(compiled({ kind: 'delete', from: 'orders', where: [cancelled] }))).toEqual({ mode: 'delete', reads: ['orders'], writes: ['orders'] });
  });

  it('counts a CTE whose final statement deletes or updates as a write, never a read', () => {
    const deletes = compiled(CTE_DELETE);
    expect(deletes).toMatchObject({ writes: true, list: false, mode: 'delete', affected: ['orders'] });
    expect(effectsOf(deletes)).toEqual({ mode: 'delete', reads: ['orders'], writes: ['orders'] });
    expect(effectsOf(compiled(CTE_UPDATE))).toMatchObject({ mode: 'write', writes: ['orders'] });
    // a CTE that only reads is still a read
    expect(effectsOf(compiled(CTE_READ))).toMatchObject({ mode: 'read', writes: [] });
  });

  it('refuses a write where only reads are allowed, a CTE that deletes included', () => {
    expect(refused(CTE_DELETE, { readOnly: true }).problems).toEqual(['Only reads here: a query that inserts, updates or deletes is refused.']);
    expect(refused({ kind: 'delete', from: 'orders' }, { readOnly: true }).problems[0]).toMatch(/Only reads here/);
    expect(compiled(CTE_READ, { readOnly: true }).writes).toBe(false);
  });
});

describe('a refused query', () => {
  it('names an unknown table where it is', () => {
    const refusal = refused({ ...READ, fields: [{ expr: { kind: 'aggregate', function: 'count', args: {} }, as: 'n' }], from: { kind: 'type', type: 'invoices' } }, { what: 'type', where: 'in the hub' });
    expect(refusal.problems.join(' ')).toMatch(/invoices/);
  });

  it('refuses more joins than allowed', () => {
    const joined = {
      ...READ, joins: [{ on: { kind: 'type', type: 'customers' }, and: { kind: 'comparison', op: '=', left: ref('orders', 'customer_id'), right: ref('customers', 'id') }, joinType: 'inner' }],
    };
    expect(compiled(joined, { joins: 1, joinDepth: 1 }).tables).toEqual(['orders', 'customers']);
    expect(refused(joined, { joins: 0 }).problems.join(' ')).toMatch(/join/i);
  });

  it('never refuses with no reason', () => {
    expect(refused({ kind: 'nothing' }).problems.length).toBeGreaterThan(0);
  });
});

describe('a call\'s plan', () => {
  const limits = { max: 50, page: 20 };

  it('pages a list with limit and offset, capped at the most rows a call reads', () => {
    const read = compiled(READ);
    const plan = planQuery(read, { limit: 500, offset: 40 }, [], limits);
    expect(plan).toMatchObject({ limit: 50, offset: 40, counted: true, cap: 50, bound: { limit: 50, offset: 40 } });
    expect(planQuery(read, {}, [], limits)).toMatchObject({ limit: 20, offset: 0 });
    const sql = planCall(read, new SqliteDialect(), { limit: 5 }, [{ column: 'total', dir: 'desc' }], limits);
    expect(sql.sql.toLowerCase()).toContain('limit');
    expect(sql.sort).toEqual([{ column: 'total', dir: 'desc' }]);
  });

  it('reads at most one past the cap when the query has its own limit', () => {
    const top = compiled({ ...READ, limit: 1000 });
    expect(top.list).toBe(false);
    const plan = planQuery(top, {}, [], limits);
    expect(plan.def).toMatchObject({ limit: 51 });
    expect(plan.counted).toBe(false);
  });

  it('plans a write as it is, with no paging', () => {
    const plan = planQuery(compiled(CTE_DELETE), {}, [], limits);
    expect(plan).toMatchObject({ counted: false, limit: undefined });
  });
});
