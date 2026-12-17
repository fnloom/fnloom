import { describe, expect, it } from 'vitest';
import {
  ActorId, SystemName,
  classifyStaged, classOfMatches, ContextNotes, ContextOrigin, ContextPlan, ContextRecord, CONTEXT_NOTES_MAX_BYTES, CONTEXT_ORIGIN_TYPES, CONTEXT_STATUSES, CtxSearchArgs, FnSearchArgs,
  hitAnswer, PlanAgentDef, PLAN_AGENT_DEFAULTS, planCounts, researchLimits, sourceCapOf, PlanLinkRecord, planMarkdown, type Provenance, provenanceLine, QualifiedName, RunId, SEARCHABLE_STATUSES, stagedCounts, StageItem,
  type StagedPair,
} from './index.ts';

const qn = (name: string): QualifiedName => QualifiedName.parse(name);
const PLAN = RunId.parse('run_01HZX3PLAN0000000000000000');
const RESEARCH = RunId.parse('run_01HZX3RES00000000000000000');
const READ = RunId.parse('run_01HZX3READ0000000000000000');
const pair = (name: string, same: number, disagree = 0, adds = 0): StagedPair => ({ name: qn(name), same, disagree, adds });

describe('classifyStaged', () => {
  it.each([
    { what: 'no candidates', pairs: [], want: 'new' },
    { what: 'none is the same question', pairs: [pair('hub/a', 0.4, 0.9, 0.9)], want: 'new' },
    { what: 'the same, agreeing, adding nothing', pairs: [pair('hub/a', 0.9, 0.1, 0.2)], want: 'duplicate' },
    { what: 'the same, adding detail', pairs: [pair('hub/a', 0.9, 0.1, 0.8)], want: 'updates' },
    { what: 'the same, disagreeing', pairs: [pair('hub/a', 0.9, 0.7, 0.1)], want: 'conflicts' },
    { what: 'conflicts beats updates and duplicate', pairs: [pair('hub/a', 0.95), pair('hub/b', 0.6, 0.1, 0.9), pair('hub/c', 0.7, 0.9)], want: 'conflicts' },
    { what: 'updates beats duplicate', pairs: [pair('hub/a', 0.95), pair('hub/b', 0.6, 0.1, 0.9)], want: 'updates' },
    { what: 'at the threshold counts', pairs: [pair('hub/a', 0.5, 0, 0.5)], want: 'updates' },
  ])('$what → $want', ({ pairs, want }) => {
    expect(classifyStaged(pairs, 0.5).class).toBe(want);
  });

  it('lists the matches best first, each with its own class and probability, leaving out the rest', () => {
    const out = classifyStaged([pair('hub/low', 0.2), pair('hub/b', 0.6, 0, 0.9), pair('hub/a', 0.95)], 0.5);
    expect(out.matches).toEqual([
      { name: 'hub/a', class: 'duplicate', probability: 0.95 },
      { name: 'hub/b', class: 'updates', probability: 0.6 },
    ]);
  });

  it('takes an LLM\'s matches the same way (the strongest class, new with none)', () => {
    expect(classOfMatches([])).toBe('new');
    expect(classOfMatches([{ class: 'duplicate' }, { class: 'updates' }])).toBe('updates');
    expect(classOfMatches([{ class: 'duplicate' }, { class: 'conflicts' }])).toBe('conflicts');
  });
});

describe('the staged status and the plan origin', () => {
  it('is a status no search asks for, and a hit shows no answer for it', () => {
    expect(CONTEXT_STATUSES).toContain('staged');
    expect(SEARCHABLE_STATUSES).not.toContain('staged');
    expect(hitAnswer({ decl: { question: 'How many rows?', content: 'At most 10,000.' }, status: 'staged' })).toBeUndefined();
    expect(hitAnswer({ decl: { question: 'How many rows?', content: 'At most 10,000.' }, status: 'active' })).toBe('At most 10,000.');
  });

  it('round-trips a plan origin with every kind of source, and needs at least one', () => {
    const sources: Provenance[] = [
      { type: 'url', url: 'https://example.com/docs', title: 'Docs', fetchedAt: 5, run: READ },
      { type: 'file', system: SystemName.parse('fs'), path: 'src/a.ts', lines: [3, 9], run: READ },
      { type: 'fn', fn: qn('web/fetch'), run: READ },
      { type: 'context', name: qn('hub/plan.q-1a2b3c4d') },
      { type: 'person', by: ActorId.parse('act_ann'), at: 7 },
    ];
    const origin = { type: 'plan', plan: PLAN, research: RESEARCH, sources };
    expect(ContextOrigin.parse(origin)).toEqual(origin);
    expect(ContextOrigin.safeParse({ ...origin, sources: [] }).success).toBe(false);
    expect(CONTEXT_ORIGIN_TYPES).toContain('plan');
    expect(ContextRecord.shape.originType.parse('plan')).toBe('plan');
    expect(sources.map(provenanceLine)).toEqual(['[Docs](https://example.com/docs)', 'fs:src/a.ts#L3-9', 'web/fetch (run run_01HZX3READ0000000000000000)', 'context hub/plan.q-1a2b3c4d', 'said by act_ann']);
  });

  it('refuses a staged item with no source', () => {
    const item = { title: 'T', question: 'Q?', when: 'W', text: 'X', sources: [{ type: 'fn', fn: 'web/fetch', run: READ }] };
    expect(StageItem.safeParse(item).success).toBe(true);
    expect(StageItem.safeParse({ ...item, sources: [] }).success).toBe(false);
  });
});

describe('notes and plan links', () => {
  const check = { class: 'new', matches: [], by: 'decide', model: 'decide-model', at: 1, contentHash: 'h' } as const;

  it('round-trips notes with their defaults filled', () => {
    const notes = ContextNotes.parse({ v: 1, question: { why: 'Money', options: [{ option: 'o1', pros: ['Cheap'] }] }, staged: { check }, updatedAt: 1, by: 'act_ann' });
    expect(notes.question).toMatchObject({ why: 'Money', repercussions: [], attachments: [], compares: [], knobs: [], options: [{ option: 'o1', pros: ['Cheap'], cons: [], repercussions: [], attachments: [] }] });
    expect(notes.staged).toEqual({ quotes: [], attachments: [], check });
    expect(ContextNotes.parse(JSON.parse(JSON.stringify(notes)))).toEqual(notes);
  });

  it('caps notes at about 64 KB', () => {
    const quotes = Array.from({ length: 10 }, () => 'x'.repeat(2000));
    expect(ContextNotes.safeParse({ v: 1, staged: { check, quotes }, updatedAt: 1, by: 'act_ann' }).success).toBe(true);
    const why = 'y'.repeat(2000);
    const options = Array.from({ length: 20 }, (_, i) => ({ option: `o${i + 1}`, pros: Array.from({ length: 20 }, () => 'p'.repeat(400)) }));
    const big = ContextNotes.safeParse({ v: 1, question: { why, options }, updatedAt: 1, by: 'act_ann' });
    expect(big.success).toBe(false);
    expect(CONTEXT_NOTES_MAX_BYTES).toBe(64_000);
  });

  it('keeps one role per plan and item', () => {
    expect(PlanLinkRecord.parse({ plan: PLAN, item: 'hub/plan.s-1a2b3c4d', role: 'staged', at: 1, by: 'act_ann' })).toMatchObject({ role: 'staged' });
    expect(PlanLinkRecord.safeParse({ plan: PLAN, item: 'hub/plan.s-1a2b3c4d', role: 'kept', at: 1, by: 'act_ann' }).success).toBe(false);
  });
});

describe('plans with research', () => {
  const old = {
    description: 'A trip', limits: { openQuestions: 60, depth: 6, minutes: 10, cost: 2 }, stop: 'complete', cost: 0, time: 5, startedAt: 1, updatedAt: 2,
    roots: [], questions: [], counts: { questions: 0, answered: 0, open: 0, ruledOut: 0, decide: 0 }, revision: 3,
  };

  it('reads a plan saved before research, with empty research fields', () => {
    const plan = ContextPlan.parse(old);
    expect(plan).toMatchObject({ staged: [], research: [], revision: 3 });
    expect(plan.target).toBeUndefined();
    expect(planCounts(plan).staged).toBeUndefined();
  });

  it('counts staged items still waiting by class, and exports what was found with its sources', () => {
    const staged = [
      { name: qn('hub/plan.s-00000001'), title: 'Export limit', class: 'new', matches: [], informs: [], state: 'staged', stagedAt: 1, research: RESEARCH, sources: [{ type: 'url', url: 'https://example.com/a', fetchedAt: 1, run: READ }] },
      { name: qn('hub/plan.s-00000002'), title: 'Old limit', class: 'duplicate', matches: [{ name: qn('hub/a'), class: 'duplicate' }], informs: [], state: 'discarded', stagedAt: 1, research: RESEARCH, sources: [{ type: 'url', url: 'https://example.com/b', fetchedAt: 1, run: READ }] },
      { name: qn('hub/plan.s-00000003'), title: 'New price', class: 'updates', matches: [], informs: [], state: 'staged', stagedAt: 1, research: RESEARCH },
    ];
    const plan = ContextPlan.parse({ ...old, staged });
    expect(stagedCounts(plan.staged)).toEqual({ new: 1, updates: 1, conflicts: 0, duplicate: 0 });
    expect(planCounts(plan).staged).toEqual({ new: 1, updates: 1, conflicts: 0, duplicate: 0 });
    const markdown = planMarkdown(plan);
    expect(markdown).toContain('## Context found');
    expect(markdown).toContain('- **Export limit** — new; waiting for approval');
    expect(markdown).toContain('- **Old limit** — already known; discarded');
    expect(markdown).toContain('## Sources\n\n- https://example.com/a');
    expect(markdown).not.toContain('https://example.com/b');
    expect(planMarkdown(ContextPlan.parse(old))).not.toContain('Context found');
  });
});

describe('the search filters', () => {
  it('give hub/ctx_search a plan and groups, and keep them out of hub/fns_search', () => {
    expect(CtxSearchArgs.parse({ text: 'limits', plan: PLAN, groups: ['shared'] })).toMatchObject({ plan: PLAN, groups: ['shared'] });
    expect(CtxSearchArgs.parse({ origins: ['plan'] })).toEqual({ origins: ['plan'] });
    expect(Object.keys(FnSearchArgs.shape)).not.toContain('plan');
    expect(Object.keys(FnSearchArgs.shape)).not.toContain('groups');
  });
});

describe('the plan agent\'s settings', () => {
  it('fill every default from nothing', () => {
    expect(PlanAgentDef.parse({})).toEqual({ ...PLAN_AGENT_DEFAULTS });
  });
});

describe('a research run\'s limits', () => {
  const def = PlanAgentDef.parse({ ceilings: { minutes: 30, cost: 5, staged: 100, questions: 40, perSource: { web: { calls: 50, cost: 1 } } } });

  it('take the defaults when none are asked', () => {
    expect(researchLimits(undefined, def)).toEqual({ limits: { minutes: 10, cost: 1.5, staged: 30, questions: 20, perSource: { web: { calls: 50, cost: 1 } } }, notes: [] });
  });

  it('lower what is asked over a ceiling to it, and say so', () => {
    const { limits, notes } = researchLimits({ minutes: 90, cost: 2, staged: 500, perSource: { web: { calls: 80 }, 'fs/laptop': { calls: 5 } } }, def);
    expect(limits).toEqual({ minutes: 30, cost: 2, staged: 100, questions: 20, perSource: { web: { calls: 50, cost: 1 }, 'fs/laptop': { calls: 5 } } });
    expect(notes).toEqual([
      'You asked for 90 minutes; the admin\'s ceiling for research is 30 minutes, so it runs with that.',
      'You asked for 500 staged items; the admin\'s ceiling for research is 100 staged items, so it runs with that.',
      'You asked for 80 calls of web; the admin\'s ceiling is 50, so it runs with that.',
    ]);
  });

  it('find the cap a call counts against: its instance\'s, else its system\'s', () => {
    const caps = { fs: { calls: 10 }, 'fs/laptop': { calls: 2 } };
    expect(sourceCapOf(caps, 'fs', 'laptop')).toEqual({ key: 'fs/laptop', cap: { calls: 2 } });
    expect(sourceCapOf(caps, 'fs', 'nas')).toEqual({ key: 'fs', cap: { calls: 10 } });
    expect(sourceCapOf(caps, 'web', undefined)).toBeUndefined();
  });
});
