/**
 * A plan's research as its form and approval card edit it, and the plan agent's settings as the admin's form edits
 * them: read from args (or settings) and written back, with the first problem in words.
 */
import { PlanAgentDef, RunId } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { fnTabs } from '../admin/logic/injected.ts';
import { defOf, draftOf } from './logic/plan-agent.ts';
import { researchArgs, researchDraft } from './logic/research.ts';
import { RESEARCH_ARGS, sampleChoices } from './test/plans.ts';

const RUN = RunId.parse('run_01JPLANSAMPLE00000000000000');

describe('the research form', () => {
  it('starts a new research with every system and all context, into the given group', () => {
    const draft = researchDraft(sampleChoices(), undefined, 'people/act_ada');
    expect(draft).toMatchObject({ sources: 'all', systems: 'all', target: 'people/act_ada', model: '', minutes: '' });
    expect(researchArgs(draft, { run: RUN })).toEqual({ ok: true, args: { run: RUN, sources: { context: 'all' }, systems: 'all', target: 'people/act_ada' } });
  });

  it('reads a card\'s args back the same, and keeps the per-source caps it doesn\'t edit', () => {
    const args = RESEARCH_ARGS(RUN);
    const draft = researchDraft(sampleChoices(), args, 'people/act_bob');
    expect(draft).toMatchObject({ systems: 'chosen', chosen: { web: { on: true, instances: [] }, fs: { on: true, instances: ['laptop'] } }, target: 'people/act_ada', minutes: '10' });
    const read = researchArgs(draft, { run: RUN, limits: args.limits });
    expect(read).toEqual({ ok: true, args });
  });

  it('narrows to one system and some groups, with the focus kept', () => {
    const draft = researchDraft(sampleChoices(), RESEARCH_ARGS(RUN), 'me');
    draft.chosen['web'] = { on: false, instances: [] };
    draft.sources = 'groups';
    draft.groups = ['shared'];
    draft.cost = '0.5';
    draft.model = 'openai/gpt-4o';
    const read = researchArgs(draft, { run: RUN, focus: 'hub/plan.q-5a1c0d03' });
    expect(read.ok && read.args).toMatchObject({ model: 'openai/gpt-4o', focus: 'hub/plan.q-5a1c0d03', sources: { groups: ['shared'] }, systems: [{ system: 'fs', instances: ['laptop'] }], limits: { cost: 0.5 } });
  });

  it('says what is missing', () => {
    const draft = researchDraft(sampleChoices(), undefined, 'me');
    expect(researchArgs({ ...draft, sources: 'groups' }, { run: RUN })).toEqual({ ok: false, problem: 'Pick at least one group to search, or search all context.' });
    expect(researchArgs({ ...draft, systems: 'chosen' }, { run: RUN })).toEqual({ ok: false, problem: 'Pick at least one system to read with.' });
    expect(researchArgs({ ...draft, minutes: 'soon' }, { run: RUN })).toEqual({ ok: false, problem: 'Minutes must be a number of 0 or more.' });
  });
});

describe('the plan agent\'s settings form', () => {
  const BASE = 'You are the plan agent.';

  it('round-trips the defaults, with the built-in instructions left unset', () => {
    const def = PlanAgentDef.parse({});
    const draft = draftOf(def, BASE);
    expect(draft.instructions).toBe(BASE);
    expect(defOf(draft, BASE)).toEqual({ ok: true, def });
  });

  it('writes the admin\'s changes: words, a model, caps per source and an LLM check', () => {
    const draft = draftOf(PlanAgentDef.parse({}), BASE);
    draft.instructions = 'Research carefully.';
    draft.model = 'openai/gpt-4o';
    draft.ceilings.minutes = '30';
    draft.caps.push({ source: 'web', calls: '40', cost: '' }, { source: '', calls: '1', cost: '' });
    draft.check = 'llm';
    const read = defOf(draft, BASE);
    expect(read.ok && read.def).toMatchObject({
      instructions: 'Research carefully.', model: { model: 'openai/gpt-4o' }, ceilings: { minutes: 30, perSource: { web: { calls: 40 } } }, check: { by: 'llm' },
    });
  });

  it('refuses a default over its ceiling, and a number that isn\'t one', () => {
    const draft = draftOf(PlanAgentDef.parse({}), BASE);
    draft.defaults.cost = '20';
    expect(defOf(draft, BASE)).toEqual({ ok: false, problem: 'The default cost (20) is over its ceiling (10).' });
    draft.defaults.cost = '';
    draft.nearest = '2.5';
    expect(defOf(draft, BASE)).toEqual({ ok: false, problem: 'Nearest items must be a whole number of 0 or more.' });
  });

  it('is a tab of the plan agent\'s page only', () => {
    expect(fnTabs(true, 3, true).map((tab) => tab.value)).toEqual(['about', 'injected', 'plan-agent']);
    expect(fnTabs(true, 3).map((tab) => tab.value)).toEqual(['about', 'injected']);
  });
});
