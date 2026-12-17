/**
 * Which questions of a plan are still in play (`settlePlan`): a question under an option not picked is ruled out by
 * that answer; one under a question that was itself ruled out (never answered) no longer applies, naming the answer
 * that ruled out the question above, however far up; one under no question of the plan says so.
 */
import { describe, expect, it } from 'vitest';
import { countsLine, planCounts, planMarkdown, PlanQuestion, settlePlan, ContextPlan } from './context-plan.ts';
import { QualifiedName } from './primitives.ts';

const q = (name: string) => QualifiedName.parse(`plan/${name}`);
/** A question with two options (o1, o2), the first raising `raises`, under the edges given. */
function question(name: string, text: string, parents: Array<{ question: string; option: string }>, raises: string[] = [], picked: string[] = []): PlanQuestion {
  return PlanQuestion.parse({
    name: q(name), question: text, depth: parents.length === 0 ? 1 : 2, parents: parents.map((edge) => ({ question: q(edge.question), option: edge.option })),
    options: [{ id: 'o1', label: `${text} yes`, raises: raises.map(q) }, { id: 'o2', label: `${text} no`, raises: [] }], planned: true, picked, status: 'pending_plan',
  });
}

describe('settling a plan', () => {
  it('rules out under an answer, follows ruled-out questions up to the answer that ruled them out, and names an orphan', () => {
    const plan = {
      roots: [q('db')],
      questions: [
        // "Which database?" answered no: what sits under its yes is ruled out
        question('db', 'Postgres?', [], ['host'], ['o2']),
        question('host', 'Which host?', [{ question: 'db', option: 'o1' }], ['region']),
        question('region', 'Which region?', [{ question: 'host', option: 'o1' }], ['zone']),
        question('zone', 'Which zone?', [{ question: 'region', option: 'o1' }]),
        // under no question of the plan
        question('lost', 'Anything else?', [{ question: 'gone', option: 'o1' }]),
      ],
    };
    const settled = settlePlan(plan);
    expect(settled.get(q('db'))).toEqual({ live: true });
    expect(settled.get(q('host'))).toEqual({ live: false, reason: 'You chose "Postgres? no" for \'Postgres?\'' });
    expect(settled.get(q('region'))).toEqual({ live: false, reason: '\'Which host?\' no longer applies: you chose "Postgres? no" for \'Postgres?\'' });
    // two questions down, still the answer at the top
    expect(settled.get(q('zone'))).toEqual({ live: false, reason: '\'Which region?\' no longer applies: you chose "Postgres? no" for \'Postgres?\'' });
    expect(settled.get(q('lost'))).toEqual({ live: false, reason: 'It no longer sits under any question of the plan' });
  });

  it('keeps a first question raised by options too, until every option raising it was answered against', () => {
    const plan = {
      roots: [q('why'), q('veg')],
      questions: [
        question('why', 'What is the garden for?', [], ['veg']),
        question('veg', 'Which vegetables?', [{ question: 'why', option: 'o1' }]),
      ],
    };
    expect(settlePlan(plan).get(q('veg'))).toEqual({ live: true });
    const answered = { ...plan, questions: [question('why', 'What is the garden for?', [], ['veg'], ['o2']), ...plan.questions.slice(1)] };
    expect(settlePlan(answered).get(q('veg'))).toMatchObject({ live: false });
  });
});

describe('knobs in the plan\'s rules', () => {
  it('puts the parts of a broken-up question in its place: it and what only it raised are out, the parts in play', () => {
    const plan = {
      roots: [q('db'), q('host-a'), q('host-b')],
      questions: [
        { ...question('db', 'Which database and host?', [], ['backup']), brokenInto: [q('host-a'), q('host-b')] },
        question('backup', 'How are backups taken?', [{ question: 'db', option: 'o1' }]),
        question('host-a', 'Which database?', []),
        question('host-b', 'Which host?', []),
      ],
    };
    const settled = settlePlan(plan);
    expect(settled.get(q('db'))).toEqual({ live: false, reason: 'Broken up into: \'Which database?\', \'Which host?\'' });
    expect(settled.get(q('backup'))).toEqual({ live: false, reason: '\'Which database and host?\' no longer applies' });
    expect(settled.get(q('host-a'))).toEqual({ live: true });
    expect(planCounts(plan)).toEqual({ questions: 4, answered: 0, open: 2, ruledOut: 2, decide: 2 });
    // its parts gone (undone), it stands again
    expect(settlePlan({ ...plan, questions: plan.questions.slice(0, 2) }).get(q('db'))).toEqual({ live: true });
  });

  it('leaves a parked question open but out of the decisions to make now, and says so', () => {
    const plan = { roots: [q('a'), q('b')], questions: [{ ...question('a', 'Which colour?', []), parked: 'dont_know' as const }, question('b', 'Which size?', [])] };
    const counts = planCounts(plan);
    expect(counts).toEqual({ questions: 2, answered: 0, open: 2, ruledOut: 0, decide: 1, parked: 1 });
    expect(countsLine(counts)).toBe('0 answered · 2 open · 1 decision to make now · 1 parked');
    const full = ContextPlan.parse({ description: 'Paint', limits: { openQuestions: 9, depth: 3, minutes: 1, cost: 1 }, stop: 'complete', cost: 0, time: 0, startedAt: 0, updatedAt: 0, ...plan, counts, revision: 0 });
    expect(planMarkdown(full)).toContain('**Which colour?** — _open, parked (not known yet)_');
  });
});
