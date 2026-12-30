/**
 * A program kind's shared plumbing: the check cache (reuse while fresh, by key; the least recently used dropped past
 * its size; one check for concurrent asks; only what `keep` accepts kept; off at 0), and `ProgramKind` over a fake run
 * hub: a run's check reads every callee (`hub/fns_get`) and the named types once, then the next runs by the same person
 * of the same payload read nothing, while another person, another payload, a stale check or one with problems is
 * checked again; a run's check writes no gin code, a describe's does.
 */
import type { ExprDef } from '@aeye/gin';
import { QualifiedName, TypeDefinitions, mintId, type Json } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { CallFailed, type FnCall } from '../ctx.ts';
import { hub } from '../hub.ts';
import { ProgramCheckCache, authoringFailure, programKind, type ProgramRunCtx } from './kind.ts';
import { AuthoringError } from '../authoring.ts';
import { checkProgram, type ProgramCheck } from './runtime.ts';

const text = { name: 'text' } as const;
const CITY = { name: 'obj', props: { city: { type: text } } };
const FORECAST = { name: 'obj', props: { summary: { type: text }, high: { type: { name: 'num' } } } };
/** The named type the payload's args are: the run reads it through `ctx.types`. */
const CITY_TYPE = { name: 'weather/City', system: 'weather', description: 'A city.', def: CITY, display: { label: 'City' }, references: [], updatedAt: 1 };
/** `fns.weather.forecast({ city: args.city }).summary` */
const SUMMARY: ExprDef = { kind: 'get', path: [{ prop: 'fns' }, { prop: 'weather' }, { prop: 'forecast' }, { args: { city: { kind: 'get', path: [{ prop: 'args' }, { prop: 'city' }] } } }, { prop: 'summary' }] };

/** A payload of the test kind: a signature and one program. */
interface Spec { readonly args: { readonly name: string }; readonly returns: { readonly name: string }; readonly program: ExprDef }
const SPEC: Spec = { args: { name: 'weather/City' }, returns: text, program: SUMMARY };

const kind = (cache = new ProgramCheckCache({ ttl: 60_000, max: 10 })) => programKind<Spec, ProgramCheck>({
  world: (spec) => ({ types: [spec.args, spec.returns], programs: [spec.program] }),
  check: (program, spec, { readable }) => checkProgram(program, spec.program, { args: spec.args, returns: spec.returns, readable }),
}, { cache });

/** A call answered with `answer` (all a kind's lookups await of it). */
function answered(answer: Promise<Json>): FnCall<Json> {
  return {
    key: 'k', run: Promise.resolve(mintId('run')),
    settled: answer.then((result) => ({ status: 'done' as const, result }), () => ({ status: 'cancelled' as const })),
    cancel: () => Promise.resolve(), pause: () => Promise.resolve(), watch: () => () => undefined,
    then: (done, failed) => answer.then(done, failed),
  };
}

/** A kind run's hub side that counts what it is asked: `hub/fns_get` per callee, and type definitions. */
function runHub(user = 'act_ada', forecast: Json = { fn: 'weather/forecast', kind: 'native', description: 'The forecast.', version: 1, available: true, args: CITY, returns: FORECAST }) {
  const asked = { fns: 0, types: 0 };
  const ctx: ProgramRunCtx = {
    run: { fn: QualifiedName.parse('code/summary'), user: { id: user } },
    types: {
      definitions(names: readonly QualifiedName[]): Promise<TypeDefinitions> {
        asked.types += 1;
        return Promise.resolve(TypeDefinitions.parse({ types: names.includes(QualifiedName.parse('weather/City')) ? [CITY_TYPE] : [], missing: [] }));
      },
    },
    call(fn: QualifiedName, args: Json): FnCall<Json> {
      expect(fn).toBe(hub.fns.fns_get.name);
      asked.fns += 1;
      const wanted = typeof args === 'object' && args !== null && !Array.isArray(args) ? args['fn'] : undefined;
      return answered(wanted === 'weather/forecast' ? Promise.resolve(forecast) : Promise.reject(new CallFailed(undefined, { class: 'caller', message: 'no such fn' })));
    },
  };
  return { ctx, asked };
}

describe('ProgramCheckCache', () => {
  it('reuses a value while it is fresh, and makes it again once it is stale', async () => {
    let now = 0;
    const cache = new ProgramCheckCache({ ttl: 100, max: 10, now: () => now });
    let made = 0;
    const make = () => Promise.resolve(++made);
    expect(await cache.get('a', make, () => true)).toBe(1);
    now = 99;
    expect(await cache.get('a', make, () => true)).toBe(1);
    now = 100;
    expect(await cache.get('a', make, () => true)).toBe(2);
    expect(await cache.get('b', make, () => true)).toBe(3);
  });

  it('drops the least recently used past its size', async () => {
    const cache = new ProgramCheckCache({ ttl: 1_000, max: 2 });
    let made = 0;
    const make = () => Promise.resolve(++made);
    await cache.get('a', make, () => true);
    await cache.get('b', make, () => true);
    // a used again, so b is the least recently used
    await cache.get('a', make, () => true);
    await cache.get('c', make, () => true);
    expect(cache.size).toBe(2);
    expect(await cache.get('a', make, () => true)).toBe(1);
    expect(await cache.get('b', make, () => true)).toBe(4);
  });

  it('makes one value for concurrent asks of one key', async () => {
    const cache = new ProgramCheckCache({ ttl: 1_000, max: 10 });
    let made = 0;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const make = async () => { made += 1; await gate; return made; };
    const both = Promise.all([cache.get('a', make, () => true), cache.get('a', make, () => true)]);
    release();
    expect(await both).toEqual([1, 1]);
    expect(made).toBe(1);
  });

  it('keeps only what keep accepts, keeps nothing when make fails, and keeps nothing at a ttl of 0', async () => {
    const cache = new ProgramCheckCache({ ttl: 1_000, max: 10 });
    let made = 0;
    const make = () => Promise.resolve(++made);
    await cache.get('a', make, () => false);
    expect(await cache.get('a', make, () => false)).toBe(2);
    await expect(cache.get('b', () => Promise.reject(new Error('down')), () => true)).rejects.toThrow('down');
    expect(await cache.get('b', make, () => true)).toBe(3);
    const off = new ProgramCheckCache({ ttl: 0, max: 10 });
    await off.get('a', make, () => true);
    expect(await off.get('a', make, () => true)).toBe(5);
    expect(off.size).toBe(0);
  });
});

describe('ProgramKind', () => {
  it('checks a run once, then reuses it for the same person and payload without asking the hub again', async () => {
    const code = kind();
    const { ctx, asked } = runHub();
    const first = await code.forRun(SPEC, SPEC, ctx);
    expect(first.check.problems).toEqual([]);
    expect(first.check.calls).toEqual(['weather/forecast']);
    // the run never writes the program as code: that is only for showing
    expect(first.check.code).toBeUndefined();
    expect(asked).toEqual({ fns: 1, types: 1 });
    const again = await code.forRun(SPEC, SPEC, ctx);
    expect(again).toBe(first);
    expect(asked).toEqual({ fns: 1, types: 1 });
  });

  it('checks again for another person, another payload, and while the last check had problems', async () => {
    const code = kind();
    const ada = runHub('act_ada');
    const bo = runHub('act_bo');
    await code.forRun(SPEC, SPEC, ada.ctx);
    await code.forRun(SPEC, SPEC, bo.ctx);
    expect(bo.asked.fns).toBe(1);
    const other = { ...SPEC, returns: { name: 'num' } };
    const wrong = await code.forRun(other, other, ada.ctx);
    // the problems are worded with the program's code, though a run doesn't otherwise write it
    expect(wrong.check.problems.join(' ')).toContain('expected');
    await code.forRun(other, other, ada.ctx);
    expect(ada.asked).toEqual({ fns: 3, types: 3 });
  });

  it('checks a describe with the gin code, and declares hub/fns_get with the callees it calls', async () => {
    const code = kind();
    const { ctx } = runHub();
    const checked = await code.checked(SPEC, {
      types: (names) => ctx.types.definitions(names),
      fn: () => Promise.resolve({ name: QualifiedName.parse('weather/forecast'), description: 'The forecast.', args: CITY, returns: FORECAST, mode: 'read' }),
    });
    expect(checked.check.code).toContain('forecast');
    expect(code.deps(checked.check.calls)).toEqual(['weather/forecast', hub.fns.fns_get.name]);
    expect(code.deps([])).toEqual([]);
  });
});

describe('authoringFailure', () => {
  it('says why the agent gave up, with its last problems when it had any', () => {
    expect(authoringFailure(new AuthoringError('It stopped without saving.', 'find', []))).toBe('It stopped without saving.');
    expect(authoringFailure(new AuthoringError('It gave up.', 'fix', ['a is wrong.', 'b is missing.']))).toBe('It gave up. Its last problems: a is wrong. b is missing.');
  });
});
