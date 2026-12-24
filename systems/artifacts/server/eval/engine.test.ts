/** The engine around a step: packs side by side, what is asked again, limits, stopping, and never a silent gap. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ask } from './engine.ts';
import { EvalMemory } from './memory.ts';
import { DECIDE_QUESTIONS, decidePack, packed, tokensOf, writtenPack } from './pack.ts';
import type { Answer, Item, Packed, Step } from './types.ts';

const items = (count: number, text = (index: number) => `text ${String(index)}`): Item[] => Array.from({ length: count }, (_, index) => ({ at: `A${String(index + 1)}`, text: text(index), key: text(index) }));
const yes: Answer = { values: { answer: 'Yes' } };

/** A step of packs of `size` that answers what `answers` says it may; each pack costs a cent. */
function stepOf(size: number, answers: (item: Item, pack: readonly Item[], call: number) => boolean | 'throw', final = false): Step & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    packs: (all) => packed(all, { items: size, tokens: 1e6, bytes: 1e6 }, 0, 0), tokens: () => ({ input: 0, output: 0 }), cost: () => 0.01,
    async answer(pack): Promise<Packed> {
      await Promise.resolve();
      calls.push(pack.map((item) => item.at));
      const call = calls.length;
      const said = pack.map((item) => [item, answers(item, pack, call)] as const);
      if (said.some(([, one]) => one === 'throw')) { throw new Error('the provider is down'); }
      return {
        answers: new Map(said.flatMap(([item, one]) => (one === true ? [[item, yes] as const] : []))),
        unanswered: new Map(said.flatMap(([item, one]) => (one === true || !final ? [] : [[item, { why: 'it did something already', final: true as const }] as const]))), cost: 0.01,
      };
    },
  };
}
const options = { signal: new AbortController().signal, cap: 10 };

describe('asking about many items', () => {
  it('asks in packs, the same content once, and answers every copy', async () => {
    const step = stepOf(4, () => true);
    const all = items(20, (index) => `text ${String(index % 6)}`);
    const got = await ask(all, { ...options, step });
    expect(step.calls.map((call) => call.length)).toEqual([4, 2]);
    expect(got.answers.size).toBe(20);
    expect(got).toMatchObject({ cost: 0.02 });
    expect(got.failed.size + got.left.size).toBe(0);
  });

  it('asks only what a pack left out again, in half-size packs, and then says it failed', async () => {
    const step = stepOf(8, (item) => item.at !== 'A3' && item.at !== 'A5');
    const got = await ask(items(8), { ...options, step });
    expect(step.calls[0]).toHaveLength(8);
    expect(step.calls.slice(1)).toEqual([['A3'], ['A5'], ['A3'], ['A5']]);
    expect(got.answers.size).toBe(6);
    expect([...got.failed].map(([item, { why }]) => [item.at, why])).toEqual([['A3', 'the model gave no answer for it'], ['A5', 'the model gave no answer for it']]);
  });

  it('never asks again what may have done something', async () => {
    const step = stepOf(1, (item) => item.at !== 'A2', true);
    const got = await ask(items(3), { ...options, step, each: true });
    expect(step.calls).toHaveLength(3);
    expect([...got.failed.values()]).toEqual([{ why: 'it did something already', final: true }]);
  });

  it('gives up when the model can\'t be reached, with every item failed', async () => {
    const step = stepOf(5, () => 'throw');
    const got = await ask(items(100), { ...options, step, atOnce: 1 });
    expect(step.calls).toHaveLength(3);
    expect(got).toMatchObject({ stopped: 'error' });
    expect(got.failed.size).toBe(100);
    expect([...got.failed.values()][0]?.why).toBe('the provider is down');
  });

  it('starts no pack that would go over the cost, and keeps what was answered', async () => {
    const step = stepOf(10, () => true);
    const got = await ask(items(100), { ...options, step, cap: 0.035 });
    expect(step.calls).toHaveLength(3);
    expect(got.stopped).toBe('cost');
    expect(got.cost).toBeCloseTo(0.03);
    expect([got.answers.size, got.left.size, got.failed.size]).toEqual([30, 70, 0]);
  });

  it('stops when the run is stopped', async () => {
    const stop = new AbortController();
    const step = stepOf(10, (_item, _pack, call) => { if (call === 2) { stop.abort(); } return true; });
    const got = await ask(items(100), { ...options, step, signal: stop.signal, atOnce: 1 });
    expect(step.calls).toHaveLength(2);
    expect(got.stopped).toBe('cancelled');
    expect(got.left.size).toBe(80);
  });
});

describe('packs', () => {
  const model = { id: 'm', name: 'M', window: 100_000, sees: true };
  it('are full for decisions and smaller for written answers, by whichever limit comes first', () => {
    expect(decidePack({ ...model, maxQuestions: 1000 }, 1, false).items).toBe(DECIDE_QUESTIONS);
    expect(decidePack({ ...model, maxQuestions: 64, maxRequestBytes: 65_536 }, 3, false)).toEqual({ items: 21, tokens: 75_000, bytes: 58_982 });
    expect(writtenPack(model, false).items).toBeLessThan(decidePack(model, 1, false).items);
    const long = items(10, (index) => `${String(index)}${'x'.repeat(4000)}`);
    expect(packed(long, { items: 100, tokens: 3_100, bytes: 1e6 }, 0, 0).map((pack) => pack.length)).toEqual([3, 3, 3, 1]);
    expect(packed(long.slice(0, 2), { items: 100, tokens: 10, bytes: 1e6 }, 0, 0)).toHaveLength(2);
  });
  it('count a sign that is a word as more than a letter', () => { expect(tokensOf('漢字漢字')).toBeGreaterThan(tokensOf('abcd')); });
});

describe('remembered answers', () => {
  it('last between runs, are left out when fresh, and go with their age', () => {
    const folder = mkdtempSync(join(tmpdir(), 'eval-'));
    try {
      const [one, two] = items(2);
      if (one === undefined || two === undefined) { throw new Error('no items'); }
      const memory = new EvalMemory(folder);
      const kept = memory.of('rec_1', 'q', false);
      kept.keep(one, { values: { answer: 'Yes' }, sure: { answer: 0.9 } });
      kept.keep(two, { values: { answer: 'No' }, fresh: true });
      expect(memory.of('rec_1', 'q', false).get(one)).toEqual({ values: { answer: 'Yes' }, sure: { answer: 0.9 } });
      expect(memory.of('rec_1', 'q', false).get(two)).toBeUndefined();
      expect(memory.of('rec_1', 'q', true).get(one)).toBeUndefined();
      expect(memory.of('rec_1', 'other', false).get(one)).toBeUndefined();
      expect(memory.of('rec_1', 'q', false).get(one)).toBeDefined();
      memory.prune(Date.now() + 40 * 86_400_000);
      expect(memory.of('rec_1', 'q', false).get(one)).toBeUndefined();
    } finally { rmSync(folder, { recursive: true, force: true }); }
  });
});
