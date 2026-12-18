/**
 * Watching a run live and the run details' overview (2026-12-17, asked for: "the plan fn instance should obviously let me
 * watch the live chat in some way"; "asked and returned … overtop their section"):
 * - Asked and Returned each sit above their value, full width; the short facts stay a compact list;
 * - what each kind of run offers to watch, said plainly: a plan ("Watch the plan" while it is written, "Open the plan"
 *   after, its research and its agent's chat), a run that hosts an agent's chat (a subagent, a plan's research: "Watch
 *   the agent"), an agent run with a transcript ("Watch the agent" opens the Transcript tab); nothing for other runs;
 * - the plan viewer on a plan still being written: the plan so far, read again while it grows, nothing to answer yet;
 * - the run's card and its background chip's menu offer the same.
 */
import { type ContextPlan, Json, LLM_FN_KIND, QualifiedName, RunId, SubagentView, type ContextPlanView } from '@fnloom/core';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';
import { nextTick } from 'vue';
import { STORES } from '../../state/stores.ts';
import { fakeApi, fakeCaller, fakeStores } from '../../test/fakes.ts';
import { fakeContext } from '../../context/test/fakes.ts';
import { SAMPLE_PLAN_RUN } from '../../context/test/plans.ts';
import { planResearch, watchKind, watchLabel } from '../logic/watch.ts';
import { run } from '../test/fakes.ts';
import BackgroundStrip from './BackgroundStrip.vue';
import RunCard from './RunCard.vue';
import RunDetails from './RunDetails.vue';

afterEach(() => { document.body.innerHTML = ''; });

const LINK = { props: ['to'], template: '<a class="router-link" :data-to="JSON.stringify(to)"><slot /></a>' };
const NOW = 1_700_000_000_000;
const PLAN_FN = QualifiedName.parse('hub/plan');
const RESEARCH = RunId.parse('run_01JRESEARCH000000000000000');

/** The sample plan, as a done plan run's result (with one research run recorded, `researched`). */
function samplePlan(researched: boolean): ContextPlan {
  const plan = fakeContext().plans.get({ run: SAMPLE_PLAN_RUN }).plan;
  return researched ? { ...plan, research: [{ run: RESEARCH, status: 'running', cost: 0, time: 0, questions: [] }] } : { ...plan, research: [] };
}

/** Stores whose hub names `session` as the agent's chat of any run, working or not. */
function storesWithAgent(session: string, working: boolean) {
  const api = fakeApi();
  api.limits.subagentView = fakeCaller<'subagentView'>((at) => Promise.resolve(SubagentView.parse({
    call: at?.run ?? 'run_call', agent: 'run_agent', session, title: 'Research: a new system', parent: 'ses_chat', level: 1, working, status: working ? 'running' : 'done',
    limits: { maxSpend: 2, timeout: 1_800_000, depth: 0 }, used: { steps: 1, calls: 1, cost: 0.01, time: 1_000 }, startedAt: 1_000, resumable: false,
  })));
  return fakeStores({ api, signedIn: true });
}

async function settle(): Promise<void> {
  for (let i = 0; i < 4; i += 1) { await flushPromises(); await new Promise((wake) => { setTimeout(wake, 0); }); }
}

describe('the run details\' overview', () => {
  it('puts Asked and Returned each above its value, full width, with the short facts kept as a compact list', () => {
    const done = run({ fn: 'hub/plan', status: 'done', args: { description: 'Build a system for authoring games with a long description that would wrap' }, outcome: { status: 'done', result: { a: 1, b: { c: 'two words' } } }, endedAt: NOW });
    const details = mount(RunDetails, { props: { run: done, loading: false, now: NOW }, global: { stubs: { RouterLink: LINK } } });
    const asked = details.get('[data-testid=run-asked]');
    expect(asked.element.tagName).toBe('SECTION');
    expect(asked.element.firstElementChild?.tagName).toBe('H4');
    expect(asked.get('h4').text()).toBe('Asked');
    expect(asked.get('code').text()).toContain('Build a system for authoring games');
    const returned = details.get('[data-testid=run-returned]');
    expect(returned.get('h4').text()).toBe('Returned');
    // the result in the data viewer is under its label, not beside it
    expect(returned.find('[data-testid=run-brief]').exists()).toBe(true);
    expect(details.find('dl.fields').exists()).toBe(false);
    // the short facts are still a list of label and value
    expect(details.find('dl.facts dt').text()).toBeTruthy();
  });

  it('says So far while it is going', () => {
    const going = run({ fn: 'fs/read_file', status: 'running' });
    const details = mount(RunDetails, { props: { run: going, loading: false, now: NOW }, global: { stubs: { RouterLink: LINK } } });
    expect(details.get('[data-testid=run-returned] h4').text()).toBe('So far');
  });
});

describe('what a run offers to watch', () => {
  it('as rules: a plan, an agent\'s own chat, a transcript; Watch while it goes and Open after', () => {
    expect(watchKind({ fn: PLAN_FN })).toBe('plan');
    expect(watchKind({ fn: QualifiedName.parse('hub/plan_research') })).toBe('agent');
    expect(watchKind({ fn: QualifiedName.parse('hub/subagent') })).toBe('agent');
    expect(watchKind({ fn: QualifiedName.parse('team/summarize') }, true)).toBe('transcript');
    expect(watchKind({ fn: QualifiedName.parse('fs/read_file') })).toBeUndefined();
    expect(watchLabel('plan', true)).toBe('Watch the plan');
    expect(watchLabel('plan', false)).toBe('Open the plan');
    expect(watchLabel('agent', true)).toBe('Watch the agent');
    expect(watchLabel('agent', false)).toBe('Open the agent\'s chat');
    // a plan made with research: asked, and once the plan records it, its run
    expect(planResearch({ fn: PLAN_FN, status: 'running', args: { description: 'x', research: { sources: { context: 'all' }, systems: 'all', target: 'me' } } })).toEqual({ asked: true, live: false });
    expect(planResearch({ fn: PLAN_FN, status: 'done', args: { description: 'x' }, outcome: { status: 'done', result: Json.parse(samplePlan(true)) } })).toEqual({ asked: false, run: RESEARCH, live: true });
    expect(planResearch({ fn: PLAN_FN, status: 'done', args: { description: 'x' }, outcome: { status: 'done', result: Json.parse(samplePlan(false)) } })).toBeUndefined();
  });

  it('a plan being written: Watch the plan, prominent, and that its research starts once it is written', () => {
    const going = run({ fn: 'hub/plan', status: 'running', args: { description: 'A new system', research: { sources: { context: 'all' }, systems: 'all', target: 'me' } }, progress: { fraction: 0.3, message: 'Writing options at level 2 · 45 questions (40 open) · level 3 · $0.0684 · 172 s' } });
    const details = mount(RunDetails, { props: { run: going, loading: false, now: NOW }, global: { stubs: { RouterLink: LINK } } });
    const watch = details.get('[data-testid=run-watch]');
    expect(watch.attributes('data-kind')).toBe('plan');
    expect(watch.attributes('data-live')).toBe('yes');
    expect(details.get('[data-testid=run-watch-plan]').text()).toBe('Watch the plan');
    expect(details.get('[data-testid=run-watch-plan]').classes().join(' ')).toContain('primary');
    expect(details.get('[data-testid=run-watch-research-later]').text()).toContain('Its research starts once the plan is written');
  });

  it('a done plan: Open the plan, its research run and its agent\'s chat', async () => {
    const fakes = storesWithAgent('ses_plan_agent', true);
    const done = run({ fn: 'hub/plan', status: 'done', args: { description: 'A new system' }, outcome: { status: 'done', result: Json.parse(samplePlan(true)) }, endedAt: NOW });
    const details = mount(RunDetails, { props: { run: done, loading: false, now: NOW }, global: { provide: { [STORES]: fakes.stores }, stubs: { RouterLink: LINK } } });
    await settle();
    expect(details.get('[data-testid=run-watch-plan]').text()).toBe('Open the plan');
    await details.get('[data-testid=run-watch-research]').trigger('click');
    expect(details.emitted('run')?.[0]).toEqual([RESEARCH]);
    const agent = details.get('[data-testid=subagent-open-link]');
    expect(agent.text()).toBe('Watch the agent');
    expect(agent.attributes('data-to')).toContain('ses_plan_agent');
  });

  it('a plan\'s research and a subagent: Watch the agent opens its own chat, live; Open the agent\'s chat after', async () => {
    for (const fn of ['hub/plan_research', 'hub/subagent']) {
      const working = storesWithAgent('ses_agent', true);
      const going = mount(RunDetails, { props: { run: run({ fn, status: 'running' }), loading: false, now: NOW }, global: { provide: { [STORES]: working.stores }, stubs: { RouterLink: LINK } } });
      await settle();
      const link = going.get('[data-testid=run-watch] [data-testid=subagent-open-link]');
      expect(link.text(), fn).toBe('Watch the agent');
      expect(link.attributes('data-to')).toContain('ses_agent');
      const ended = storesWithAgent('ses_agent', false);
      const done = mount(RunDetails, { props: { run: run({ fn, status: 'done', endedAt: NOW }), loading: false, now: NOW }, global: { provide: { [STORES]: ended.stores }, stubs: { RouterLink: LINK } } });
      await settle();
      expect(done.get('[data-testid=run-watch] [data-testid=subagent-open-link]').text(), fn).toBe('Open the agent\'s chat');
    }
  });

  it('a research waiting on its approval card says its chat opens once it starts', () => {
    const waiting = mount(RunDetails, { props: { run: run({ fn: 'hub/plan_research', status: 'awaiting-approval' }), loading: false, now: NOW, approve: false }, global: { stubs: { RouterLink: LINK } } });
    expect(waiting.get('[data-testid=run-watch-agent-later]').text()).toContain('opens here once it starts');
  });

  it('an agent run with a transcript: Watch the agent opens the Transcript tab', async () => {
    const agent = run({ fn: 'team/summarize', kind: LLM_FN_KIND, status: 'running', parent: 'run_parent' });
    const details = mount(RunDetails, { props: { run: agent, record: agent, loading: false, now: NOW }, global: { stubs: { RouterLink: LINK, RunTranscriptPane: true } } });
    const watch = details.get('[data-testid=run-watch-transcript]');
    expect(watch.text()).toBe('Watch the agent');
    await watch.trigger('click');
    expect(details.emitted('update:tab')?.at(-1)).toEqual(['transcript']);
  });

  it('nothing for a run with nothing to watch', () => {
    const details = mount(RunDetails, { props: { run: run({ fn: 'fs/read_file', status: 'running' }), loading: false, now: NOW }, global: { stubs: { RouterLink: LINK } } });
    expect(details.find('[data-testid=run-watch]').exists()).toBe(false);
  });

  it('the card of a plan being written and its background chip\'s menu offer Watch the plan', async () => {
    const going = run({ fn: 'hub/plan', status: 'running', background: true, args: { description: 'A new system' } });
    const card = mount(RunCard, { props: { run: going, now: NOW, collapsed: false }, global: { stubs: { RouterLink: LINK } } });
    expect(card.get('[data-testid=run-watch-plan]').text()).toBe('Watch the plan');
    const strip = mount(BackgroundStrip, { props: { runs: [going], now: NOW }, attachTo: document.body, global: { stubs: { RouterLink: LINK } } });
    await strip.get('[data-testid=background-menu]').trigger('click');
    await nextTick();
    expect(document.querySelector('[data-testid=background-run-menu] [data-testid=run-watch-plan]')?.textContent).toContain('Watch the plan');
    strip.unmount();
  });
});

describe('the plan viewer on a plan still being written', () => {
  it('shows the plan so far with a line saying so, reads it again while it grows, and offers nothing to answer yet', async () => {
    const context = fakeContext();
    const sample = context.plans.get({ run: SAMPLE_PLAN_RUN });
    let live = true;
    let reads = 0;
    context.api.plan = fakeCaller<'contextPlan'>(() => {
      reads += 1;
      const view: ContextPlanView = live ? { run: SAMPLE_PLAN_RUN, plan: { ...sample.plan, questions: sample.plan.questions.slice(0, 2) }, live: true } : sample;
      return Promise.resolve(view);
    });
    const fakes = fakeStores({ signedIn: true, context });
    const going = run({ id: SAMPLE_PLAN_RUN, fn: 'hub/plan', status: 'running', args: { description: 'A new system' } });
    const details = mount(RunDetails, { props: { run: going, loading: false, now: NOW }, attachTo: document.body, global: { provide: { [STORES]: fakes.stores }, stubs: { RouterLink: LINK } } });
    await details.get('[data-testid=run-watch-plan]').trigger('click');
    await settle();
    expect(document.querySelector('[data-testid=plan-live]')?.textContent).toContain('Being written: questions appear here as they are written');
    expect(document.querySelector('[data-testid=plan-dialog-counts]')?.textContent).toContain('so far');
    expect(document.querySelector('[data-testid=plan-deeper]')).toBeNull();
    expect(document.querySelector('[data-testid=plan-export]')).toBeNull();
    expect([...document.querySelectorAll<HTMLButtonElement>('[data-testid=plan-option]')].every((option) => option.disabled)).toBe(true);
    // done: read again, it is the plan itself
    live = false;
    const before = reads;
    await new Promise((wake) => { setTimeout(wake, 2_300); });
    await settle();
    expect(reads).toBeGreaterThan(before);
    expect(document.querySelector('[data-testid=plan-live]')).toBeNull();
    expect(document.querySelector('[data-testid=plan-export]')).not.toBeNull();
    details.unmount();
  });
});
