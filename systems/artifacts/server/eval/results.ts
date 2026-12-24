/** An eval's args read into what is asked, and its answers put into the result the three fns give. */
import { formatCost, type InputProblem } from '@fnloom/core';
import { MOST_FIELDS, type EvalArgsValue, type EvalResultValue } from '../../shared/eval.ts';
import type { EvalDone } from './work.ts';
import type { Asked, Field, Item, ItemCall, Option } from './types.ts';

/** The most answers and failures listed in a result; the rest is in its resource. */
const LISTED = 100;
const FAILURES = 50;
/** The name a single answer has inside. */
export const SINGLE = 'answer';

/** The levels of a ranking that names none, and how many it lists. */
const LEVELS = ['Not at all', 'A little', 'Partly', 'Mostly', 'Completely'];
const TOP = 20;

/** An option as a caller gives it: a value, or one with what it means. */
type GivenOption = string | { readonly value: string; readonly means: string };

/** Options as given, each value once; or why they can't be used. */
function optionsOf(given: readonly GivenOption[]): Option[] | string {
  const options = given.map((option) => (typeof option === 'string' ? { value: option.trim() } : { value: option.value.trim(), means: option.means.trim() }));
  const names = options.map((option) => option.value.toLowerCase());
  const twice = names.find((name, index) => names.indexOf(name) !== index);
  if (twice !== undefined) { return `"${twice}" is there twice: each option needs its own value.`; }
  return options.some((option) => option.value === '') ? 'an option is empty.' : options;
}

/** What is asked of every item, from the args; or what is wrong with them. */
export function askedOf(args: Pick<EvalArgsValue, 'instructions' | 'options' | 'fields' | 'rank'>, what: string): Asked | InputProblem[] {
  const { instructions } = args;
  if (args.rank !== undefined) {
    if (args.options !== undefined || args.fields !== undefined) { return [{ path: 'rank', message: 'Give rank (a score for each item), options or fields, only one of them.' }]; }
    return { instructions, what, fields: [{ name: SINGLE, levels: args.rank.levels ?? LEVELS }], top: args.rank.top ?? TOP };
  }
  if (args.fields === undefined) {
    const options = args.options === undefined ? undefined : optionsOf(args.options);
    if (typeof options === 'string') { return [{ path: 'options', message: options }]; }
    return { instructions, what, fields: [{ name: SINGLE, ...(options === undefined ? {} : { options }) }] };
  }
  if (args.options !== undefined) { return [{ path: 'options', message: 'Give either options (one answer for each item) or fields (several, each with options of its own), not both.' }]; }
  const given = Object.entries(args.fields);
  if (given.length === 0 || given.length > MOST_FIELDS) { return [{ path: 'fields', message: `Give 1 to ${String(MOST_FIELDS)} fields.` }]; }
  const problems: InputProblem[] = [];
  const fields = given.map(([name, field]): Field => {
    const options = field.options === undefined ? undefined : optionsOf(field.options);
    if (!/^[^"<>\n]{1,60}$/.test(name)) { problems.push({ path: `fields.${name}`, message: 'A field\'s name is 1 to 60 characters, without quotes or < >.' }); }
    if (typeof options === 'string') { problems.push({ path: `fields.${name}.options`, message: options }); }
    return { name, ...(field.instructions === undefined ? {} : { asks: field.instructions }), ...(options === undefined || typeof options === 'string' ? {} : { options }) };
  });
  return problems.length > 0 ? problems : { instructions, what, fields };
}

const plural = (count: number, one: string): string => `${String(count)} ${one}${count === 1 ? '' : 's'}`;

/** What an eval did and didn't do, in words. `one`: what an item is called ("row"). */
export function saysOf(done: EvalDone, blank: number, one: string, saved?: string): string {
  const { answers, failed, left } = done;
  const reasons = new Map<string, number>();
  failed.forEach(({ why }) => reasons.set(why, (reasons.get(why) ?? 0) + 1));
  const why = [...reasons].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([text, count]) => (reasons.size === 1 ? text : `${text} (${String(count)})`)).join('; ').replace(/\.$/, '');
  const cause = done.waiting !== undefined ? 'it waits for the person to agree to the cost' : done.stopped === 'cancelled' ? 'it was stopped' : done.stopped === 'approval' ? 'nobody answered an approval it needs, so no more were started' : 'it reached the cost it may have';
  const [next] = left;
  const calls = callsOf(done);
  const broken = calls.reduce((sum, call) => sum + call.failed, 0);
  return [
    `${plural(answers.size, one)} answered${done.remembered === 0 ? '' : ` (${String(done.remembered)} from before${done.fns === true ? '' : ', for free'})`}${saved === undefined ? '' : `, ${saved}`}.`,
    failed.size === 0 ? '' : `${plural(failed.size, one)} FAILED and ${failed.size === 1 ? 'has' : 'have'} no answer: ${why}.`,
    left.size === 0 ? '' : `${plural(left.size, one)} NOT done${done.fns === true && next !== undefined ? ` (from ${next.at} on)` : ''}: ${cause}.`,
    calls.length === 0 ? '' : `Calls made: ${calls.map((call) => `${call.fn} ${String(call.count)}`).join(', ')}${broken === 0 ? '' : `; ${String(broken)} of them FAILED or were refused (\`calls\` of each says which)`}.`,
    done.fns !== true || (left.size === 0 && failed.size === 0) || done.waiting !== undefined ? '' : 'Calling this again does everything again, so name only what is not done.',
    blank === 0 ? '' : `${plural(blank, one)} ${blank === 1 ? 'was' : 'were'} blank and not asked about.`,
    done.passedOn === undefined ? '' : `${done.passedOn.to} answered ${String(done.passedOn.items)} of them because ${done.passedOn.from}, which an admin set for decisions, could not: ${done.passedOn.why.replace(/\.$/, '')}.`,
    done.summary !== undefined && 'problem' in done.summary ? `The summary could NOT be written: ${done.summary.problem}. The answers are kept, so calling again pays only for it.` : '',
    done.rest === undefined ? '' : `This was a sample: ${plural(done.rest.items, one)} left${done.rest.cost === undefined ? '' : `, which should cost about ${formatCost(done.rest.cost)}`}.`,
  ].filter((line) => line !== '').join(' ');
}

/** The calls all items made, by fn. */
function callsOf(done: EvalDone): ItemCall[] {
  const all = new Map<string, ItemCall>();
  for (const one of [...done.answers.values(), ...done.failed.values()]) {
    for (const call of one.calls ?? []) {
      const was = all.get(call.fn);
      all.set(call.fn, { fn: call.fn, count: (was?.count ?? 0) + call.count, failed: (was?.failed ?? 0) + call.failed });
    }
  }
  return [...all.values()];
}

/** The calls of one item as a result lists them; none when there are none. */
const listedCalls = (calls: readonly ItemCall[] | undefined): { calls?: ItemCall[] } => (calls === undefined ? {} : { calls: [...calls] });

/** One answer as a result lists it. */
function listed(done: EvalDone, asked: Asked, doubt: number): EvalResultValue['results'] {
  const single = asked.fields.length === 1 && asked.fields[0]?.name === SINGLE;
  const score = (item: Item): number => Number(done.answers.get(item)?.values[SINGLE] ?? -1);
  return (asked.top === undefined ? done.asked : [...done.asked].sort((a, b) => score(b) - score(a))).flatMap((item) => {
    const answer = done.answers.get(item);
    if (answer === undefined) { return []; }
    // a score between two levels is no doubtful one, so a ranking says nothing of it
    const sure = asked.top === undefined ? Math.min(1, ...Object.values(answer.sure ?? {})) : 1;
    const value = answer.values[SINGLE];
    return [{ at: item.at, ...(single ? (value === undefined ? {} : { value }) : { values: { ...answer.values } }), ...(sure < doubt ? { sure: Math.round(sure * 100) / 100 } : {}), ...listedCalls(answer.calls) }];
  });
}

/** Under this an answer says how sure it is. */
const DOUBT = 0.8;

/** How many got each option. */
function countsOf(done: EvalDone, asked: Asked): Record<string, number> | undefined {
  const picked = asked.fields.filter((field) => field.options !== undefined);
  if (picked.length === 0) { return undefined; }
  const single = asked.fields.length === 1 && asked.fields[0]?.name === SINGLE;
  const counts = new Map<string, number>(picked.flatMap((field) => (field.options ?? []).map((option) => [single ? option.value : `${field.name}: ${option.value}`, 0] as const)));
  for (const answer of done.answers.values()) {
    for (const field of picked) {
      const key = single ? String(answer.values[field.name]) : `${field.name}: ${String(answer.values[field.name])}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return Object.fromEntries([...counts].filter(([, count]) => count > 0));
}

/** The result an eval fn gives; `keep` puts a long list of answers in a resource. */
export async function resultOf(
  done: EvalDone, asked: Asked, options: { readonly blank: number; readonly one: string; readonly saved?: { readonly words: string; readonly all: boolean }; readonly keep: (text: string) => Promise<string | undefined> },
): Promise<EvalResultValue> {
  const most = Math.min(LISTED, asked.top ?? LISTED);
  const all = options.saved === undefined || done.fns === true || asked.top !== undefined ? listed(done, asked, DOUBT) : [];
  const failed = done.asked.flatMap((item) => { const why = done.failed.get(item); return why === undefined ? [] : [{ at: item.at, why: why.why, ...listedCalls(why.calls) }]; });
  const more = all.length > most || failed.length > FAILURES ? await options.keep(JSON.stringify({ results: all, failed }, null, 1)) : undefined;
  const counts = countsOf(done, asked);
  return {
    says: saysOf(done, options.blank, options.one, options.saved?.words),
    complete: failed.length === 0 && !(done.summary !== undefined && 'problem' in done.summary) && callsOf(done).every((call) => call.failed === 0) && done.left.size === 0 && done.rest === undefined && done.waiting === undefined && options.saved?.all !== false,
    results: all.slice(0, most), ...(done.summary === undefined || 'problem' in done.summary ? {} : { summary: done.summary.text }), ...(counts === undefined ? {} : { counts }), answered: done.answers.size, blank: options.blank, failed: failed.slice(0, FAILURES), left: done.left.size,
    remembered: done.remembered, rechecked: done.rechecked, cost: done.cost, models: [...done.models],
    ...(done.rest === undefined ? {} : { rest: done.rest }), ...(more === undefined ? {} : { more }), ...(done.waiting === undefined ? {} : { waiting: done.waiting }),
  };
}
