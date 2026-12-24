/**
 * Asks a step about many items: the same content once, in packs, several packs side by side. What a pack left out is
 * asked again in packs half the size, a few times; what still has no answer is said with why, never guessed. No pack
 * is started once the cost reaches its limit or the run is stopped, and what was answered by then stands.
 */
import type { Answer, Item, Step, Unanswered } from './types.ts';

/** How many packs are asked at once. */
export const AT_ONCE = 4;
/** How often an item is asked before it counts as failed. */
const ROUNDS = 3;
/** Packs that fail one after another before any is answered: the model can't be reached, so no more are tried. */
const HOPELESS = 3;

export interface AskOptions {
  readonly step: Step;
  readonly signal: AbortSignal;
  /** The most it may cost, in US dollars; what is under way counts by its estimate. */
  readonly cap: number;
  readonly atOnce?: number;
  /** Every item on its own, also when another has the same content (answering it does something). */
  readonly each?: boolean;
  /** Told of each item's answer as it comes. */
  readonly answered?: (item: Item, answer: Answer) => void;
  readonly progress?: (done: number, of: number) => void;
}

/** What asking gave: every item is in one of the two maps. */
export interface AskedOf {
  readonly answers: Map<Item, Answer>;
  readonly failed: Map<Item, Unanswered>;
  /** Those never asked, or asked and not answered, because it stopped first. */
  readonly left: Set<Item>;
  readonly stopped?: 'cost' | 'cancelled' | 'error' | 'approval';
  readonly cost: number;
}

/** An error's kind, when the hub gave one (`HubLlmError`): `limit` is a spending limit. */
function atLimit(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'kind' in error && error.kind === 'limit';
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Ask a step about every item. */
export async function ask(items: readonly Item[], options: AskOptions): Promise<AskedOf> {
  const { step, signal } = options;
  const same = new Map<string, Item[]>();
  items.forEach((item, index) => {
    const key = options.each === true ? String(index) : item.key;
    same.set(key, [...same.get(key) ?? [], item]);
  });
  const copies = new Map([...same.values()].flatMap((group) => (group[0] === undefined ? [] : [[group[0], group] as const])));
  const answers = new Map<Item, Answer>();
  const failed = new Map<Item, Unanswered>();
  const queue: Array<{ items: Item[]; round: number }> = step.packs([...copies.keys()]).map((pack) => ({ items: pack, round: 1 }));
  let [cost, going, failures, stopped, said] = [0, 0, 0, undefined as AskedOf['stopped'], ''];
  const done = (): number => answers.size + failed.size;

  const again = (rest: readonly Item[], round: number, why: (item: Item) => string): void => {
    if (round >= ROUNDS) { rest.forEach((item) => { copies.get(item)?.forEach((copy) => failed.set(copy, { why: why(item) })); }); return; }
    const half = Math.max(1, Math.ceil(rest.length / 2));
    for (let at = 0; at < rest.length; at += half) { queue.push({ items: rest.slice(at, at + half), round: round + 1 }); }
  };

  const run = async (pack: { items: Item[]; round: number }, guess: number): Promise<void> => {
    try {
      const made = await step.answer(pack.items, signal);
      cost += made.cost;
      failures = 0;
      const rest: Item[] = [];
      for (const item of pack.items) {
        const [answer, why] = [made.answers.get(item), made.unanswered.get(item)];
        const all = copies.get(item) ?? [item];
        if (answer !== undefined) {
          options.answered?.(item, answer);
          all.forEach((copy) => answers.set(copy, answer));
        } else if (why?.final === true) {
          all.forEach((copy) => failed.set(copy, why));
          if (why.halt === true) { stopped ??= 'approval'; }
        } else { rest.push(item); }
      }
      if (rest.length > 0) { again(rest, pack.round, (item) => made.unanswered.get(item)?.why ?? 'the model gave no answer for it'); }
    } catch (error) {
      if (signal.aborted) { return; }
      said = messageOf(error);
      if (atLimit(error)) { stopped = 'error'; return; }
      failures += 1;
      if (failures >= HOPELESS && answers.size === 0) { stopped = 'error'; return; }
      again(pack.items, pack.round, () => said);
    } finally {
      going -= guess;
      options.progress?.(done(), items.length);
    }
  };

  const working = new Set<Promise<void>>();
  const halted = (): boolean => {
    if (signal.aborted) { stopped = 'cancelled'; }
    return stopped !== undefined;
  };
  for (;;) {
    while (!halted() && queue.length > 0 && working.size < (options.atOnce ?? AT_ONCE)) {
      const pack = queue[0];
      if (pack === undefined) { break; }
      const guess = step.cost(pack.items) ?? 0;
      if (cost >= options.cap || cost + going + guess > options.cap) {
        // what is under way may cost less than its estimate, so the limit is only reached once nothing is
        if (working.size > 0) { break; }
        stopped = 'cost';
        break;
      }
      queue.shift();
      going += guess;
      const work = run(pack, guess).finally(() => { working.delete(work); });
      working.add(work);
    }
    if (working.size === 0) { break; }
    await Promise.race(working);
  }
  const left = new Set(items.filter((item) => !answers.has(item) && !failed.has(item)));
  if (stopped === 'error') { left.forEach((item) => failed.set(item, { why: said })); left.clear(); }
  return { answers, failed, left, cost, ...(stopped === undefined ? {} : { stopped }) };
}
