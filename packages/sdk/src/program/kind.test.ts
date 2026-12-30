/**
 * A program kind's shared plumbing: the check cache (reuse while fresh and valid, by key; the least recently used
 * dropped past its size; one check for concurrent asks; only what `keep` accepts kept; off at 0), and `ProgramKind`
 * over a fake run hub: every run reads its callees (`hub/fns_get`) and named types, and the next runs by the same
 * person of the same payload reuse the check while those read the same, while an edited callee or type, another
 * person, another payload or a check with problems is checked again; a run's check writes no gin code, a describe's does.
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
function runHub(user = 'act_ada') {
  const asked = { fns: 0, types: 0 };
  /** What `hub/fns_get` answers for weather/forecast and the description weather/City has: a test edits them. */
  const hubHas: { forecast: Json; city: string } = { forecast: { fn: 'weather/forecast', kind: 'native', description: 'The forecast.', version: 1, available: true, args: CITY, returns: FORECAST }, city: 'A city.' };
  const ctx: ProgramRunCtx = {
    run: { fn: QualifiedName.parse('code/summary'), user: { id: user } },
    types: {
      definitions(names: readonly QualifiedName[]): Promise<TypeDefinitions> {
        asked.types += 1;
        return Promise.resolve(TypeDefinitions.parse({ types: names.includes(QualifiedName.parse('weather/City')) ? [{ ...CITY_TYPE, description: hubHas.city }] : [], missing: [] }));
      },
    },
    call(fn: QualifiedName, args: Json): FnCall<Json> {
      expect(fn).toBe(hub.fns.fns_get.name);
      asked.fns += 1;
      const wanted = typeof args === 'object' && args !== null && !Array.isArray(args) ? args['fn'] : undefined;
      return answered(wanted === 'weather/forecast' ? Promise.resolve(hubHas.forecast) : Promise.reject(new CallFailed(undefined, { class: 'caller', message: 'no such fn' })));
    },
  };
  return { ctx, asked, hubHas };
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

  it('reuses a kept value only while valid says it holds, and makes it again when not (or when valid throws)', async () => {
    const cache = new ProgramCheckCache({ ttl: 1_000, max: 10 });
    let made = 0;
    let holds: boolean | 'throws' = true;
    const make = () => Promise.resolve(++made);
    const valid = () => holds === 'throws' ? Promise.reject(new Error('hub down')) : Promise.resolve(holds);
    expect(await cache.get('a', make, () => true, valid)).toBe(1);
    expect(await cache.get('a', make, () => true, valid)).toBe(1);
    holds = false;
    expect(await cache.get('a', make, () => true, valid)).toBe(2);
    holds = true;
    expect(await cache.get('a', make, () => true, valid)).toBe(2);
    holds = 'throws';
    expect(await cache.get('a', make, () => true, valid)).toBe(3);
    expect(cache.size).toBe(1);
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
  it('checks a run once, then reuses it for the same person and payload while its callees and types read the same', async () => {
    const code = kind();
    const { ctx, asked } = runHub();
    const first = await code.forRun(SPEC, SPEC, ctx);
    expect(first.check.problems).toEqual([]);
    expect(first.check.calls).toEqual(['weather/forecast']);
    // the run never writes the program as code: that is only for showing
    expect(first.check.code).toBeUndefined();
    expect(asked).toEqual({ fns: 1, types: 1 });
    // the next run reads them again (all at once), finds them unchanged and uses the same check
    const again = await code.forRun(SPEC, SPEC, ctx);
    expect(again).toBe(first);
    expect(asked).toEqual({ fns: 2, types: 2 });
  });

  it('checks again on the next run once a callee or a named type it read was edited', async () => {
    const code = kind();
    const { ctx, asked, hubHas } = runHub();
    const first = await code.forRun(SPEC, SPEC, ctx);
    // the forecast fn now returns a number: the program's .summary no longer checks
    hubHas.forecast = { fn: 'weather/forecast', kind: 'native', description: 'The forecast.', version: 2, available: true, args: CITY, returns: { name: 'num' } };
    const broken = await code.forRun(SPEC, SPEC, ctx);
    expect(broken).not.toBe(first);
    expect(broken.check.problems).not.toEqual([]);
    // the run read the callee once: the check made after the kept one failed to hold used that same answer
    expect(asked.fns).toBe(2);
    // put back, it checks clean again (a check with problems was never kept)
    hubHas.forecast = { fn: 'weather/forecast', kind: 'native', description: 'The forecast.', version: 3, available: true, args: CITY, returns: FORECAST };
    const fixed = await code.forRun(SPEC, SPEC, ctx);
    expect(fixed.check.problems).toEqual([]);
    expect(await code.forRun(SPEC, SPEC, ctx)).toBe(fixed);
    // a named type the payload uses, edited
    hubHas.city = 'A city, by name.';
    const retyped = await code.forRun(SPEC, SPEC, ctx);
    expect(retyped).not.toBe(fixed);
    expect(retyped.check.problems).toEqual([]);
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
    // the clean check is read again and reused (1 read each); the one with problems is checked anew each time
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
