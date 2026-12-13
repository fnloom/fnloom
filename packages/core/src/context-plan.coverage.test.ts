/**
 * A plan's edges: questions raising each other in a loop that nothing answered (the reason names no answer), and the
 * markdown of a plan where two options raise the same question (written once, then pointed back to).
 */
import { describe, expect, it } from 'vitest';
import { ContextPlan, planMarkdown, PlanQuestion, settlePlan } from './context-plan.ts';
import { formatCost } from './money.ts';
import { QualifiedName } from './primitives.ts';

const q = (name: string) => QualifiedName.parse(`plan/${name}`);

/** A question with two options (o1, o2): o1 raises `raises`, o2 `raises2`. */
function question(name: string, text: string, parents: Array<{ question: string; option: string }>, fields: { raises?: string[]; raises2?: string[]; picked?: string[]; text?: string; known?: boolean } = {}): PlanQuestion {
  return PlanQuestion.parse({
    name: q(name), question: text, depth: parents.length === 0 ? 1 : 2, parents: parents.map((edge) => ({ question: q(edge.question), option: edge.option })),
    options: [{ id: 'o1', label: `${text} yes`, raises: (fields.raises ?? []).map(q) }, { id: 'o2', label: `${text} no`, detail: 'not now', raises: (fields.raises2 ?? []).map(q) }],
    planned: true, picked: fields.picked ?? [], status: 'pending_plan', ...(fields.text === undefined ? {} : { text: fields.text }), ...(fields.known === undefined ? {} : { known: fields.known }),
  });
}

describe('settling a plan with a loop', () => {
  it('says a question no longer applies, naming no answer, when the questions above it only raise each other', () => {
    const settled = settlePlan({
      roots: [],
      questions: [
        question('a', 'Question A?', [{ question: 'b', option: 'o1' }], { raises: ['b', 'x'] }),
        question('b', 'Question B?', [{ question: 'a', option: 'o1' }], { raises: ['a'] }),
        question('x', 'Question X?', [{ question: 'a', option: 'o1' }]),
      ],
    });
    expect(settled.get(q('x'))).toEqual({ live: false, reason: '\'Question A?\' no longer applies' });
    expect(settled.get(q('a'))).toEqual({ live: false, reason: '\'Question B?\' no longer applies' });
  });
});

describe('planMarkdown', () => {
  it('writes the tree once, points back to a question two options raise, and lists what was ruled out', () => {
    const plan = ContextPlan.parse({
      description: 'Plan the garden\nwith raised beds',
      limits: { openQuestions: 60, depth: 6, minutes: 10, cost: 2 },
      stop: 'complete', cost: 0.0123, time: 4200, startedAt: 1, updatedAt: 2, revision: 0,
      roots: [q('why'), q('soil')],
      counts: { questions: 5, answered: 2, open: 2, ruledOut: 1, decide: 1 },
      questions: [
        question('why', 'What is it for?', [], { raises: ['veg', 'water'], raises2: ['water'], picked: ['o1'], text: 'Food\nand flowers' }),
        question('veg', 'Which vegetables?', [{ question: 'why', option: 'o1' }]),
        question('water', 'How to water?', [{ question: 'why', option: 'o1' }, { question: 'why', option: 'o2' }], { raises2: ['pump'], picked: ['o1'] }),
        question('pump', 'Which pump?', [{ question: 'water', option: 'o2' }]),
        question('soil', 'Soil known?', [], { known: true }),
      ],
    });
    const markdown = planMarkdown(plan);
    // the tree without its option lines (their wording is checked in hub/src/questions/plans.test.ts)
    const lines = markdown.split('\n').filter((line) => !/^\s*- \[[ x]\]/.test(line));
    expect(lines).toEqual([
      '# Plan: Plan the garden',
      '',
      '> with raised beds',
      '',
      '2 answered · 2 open · 1 decision to make now · 1 ruled out',
      '',
      `Every question has its options. 5 questions, ${formatCost(0.0123)}, 4 s.`,
      '',
      '## Questions',
      '',
      '- **What is it for?** — **What is it for? yes**',
      '  > Food',
      '  > and flowers',
      '    - **Which vegetables?** — _open_',
      '    - **How to water?** — **How to water? yes**',
      '    - How to water? _(see above)_',
      '- **Soil known?** — answered in context',
      '',
      '## Ruled out',
      '',
      '- Which pump? — You chose "How to water? yes" for \'How to water?\'',
      '',
    ]);
    // each question is written once: the second option raising it points back
    expect(markdown.match(/How to water\?\*\* —/g)).toHaveLength(1);
    expect(markdown).toContain('  - [ ] ~~What is it for? no~~ — not now\n    - How to water? _(see above)_');
    // a checkbox, then a space, then the option, so each renders as a task item
    expect(markdown).toContain('  - [x] What is it for? yes');
    expect(markdown).not.toMatch(/- \[[ x]\](?! )/);
  });
});
