/**
 * Plans in the app (`hub/ctx_plan`): the outline and graph logic (pure), the plan's chat card (the hub's own result
 * renderer, through the renderer runtime as the chat mounts it), and the plan modal and the Context page's Plans tab
 * mounted in the app on the sample plan: picking options (several), the person's words, a ruled-out question's reason,
 * the graph, and "New plan".
 */
import { ContextPlan, IDS, Json, QualifiedName, RunId } from '@fnloom/core';
import { ClientRuntime } from '@fnloom/sdk/client';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryHistory } from 'vue-router';
import App from '../app/App.vue';
import { createAppRouter } from '../app/router.ts';
import { HUB_CLIENT } from '../chat/state/hub-client.ts';
import { STORES } from '../state/stores.ts';
import { fakeStores } from '../test/fakes.ts';
import { exportName, graphOpening, NODE_H, NODE_W, outlineRows, overlaps, planGraph, planLine, questionState, wrapLabel } from './logic/plans.ts';
import PlanQuestionRow from './components/plans/PlanQuestionRow.vue';
import { fakeContext, reviewGraph } from './test/fakes.ts';
import { crowdedPlan, PLAN_Q, SAMPLE_PLAN_RUN, samplePlan } from './test/plans.ts';

const NOW = Date.UTC(2026, 10, 28, 12);

/**
 * The sample plan with run 5's shape: an option of a ruled-out question (tools, under source's unpicked option) also
 * raises a first question that is still open (ready), as "Not known yet; the hosting service has not been chosen"
 * raised "Which hosting platform…".
 */
function hostingLikePlan(): ContextPlan {
  const plan = samplePlan(NOW);
  return {
    ...plan,
    questions: plan.questions.map((one) => (one.name === PLAN_Q.tools
      ? { ...one, planned: true, options: [{ id: 'o1', label: 'Not known yet', raises: [PLAN_Q.ready] }, { id: 'o2', label: 'Their own spreadsheets', raises: [] }] }
      : one.name === PLAN_Q.ready ? { ...one, parents: [{ question: PLAN_Q.tools, option: 'o1' }] } : one)),
  };
}

describe('drawing a plan', () => {
  it('outlines each question once in the tree\'s order, indented under the option that raised it, pointing back from a shared one', () => {
    const rows = outlineRows(samplePlan(NOW));
    expect(rows.map((row) => `${'  '.repeat(row.indent)}${row.question.name.slice(-2)}${row.repeat ? ' (again)' : ''}${row.live ? '' : ' out'}`)).toEqual([
      '01', '  04', '    07', '    07 (again)', '  05 out', '02', '  06 out', '03',
    ]);
    expect(rows[1]?.via).toBe('The spreadsheet as it is');
  });

  it('keeps an open first question with the first questions when a ruled-out option further down also raises it, naming that option on its row', () => {
    const rows = outlineRows(hostingLikePlan());
    expect(rows.map((row) => `${'  '.repeat(row.indent)}${row.question.name.slice(-2)}${row.repeat ? ' (again)' : ''}${row.live ? '' : ' out'}`)).toEqual([
      '01', '  04', '    07', '    07 (again)', '  05 out', '02', '  06 out', '03',
    ]);
    const ready = rows.find((row) => row.question.name === PLAN_Q.ready);
    expect(ready).toMatchObject({ indent: 0, live: true, repeat: false });
    expect(ready?.via).toBeUndefined();
    expect(ready?.alsoRaisedBy?.map((raiser) => [raiser.question.name, raiser.via])).toEqual([[PLAN_Q.tools, 'Not known yet']]);
    expect(ready === undefined ? '' : questionState(ready.question, ready.live).label).toBe('Open');
  });

  it('says each question\'s state, and the plan\'s line', () => {
    const plan = samplePlan(NOW);
    const of = (name: QualifiedName) => plan.questions.find((question) => question.name === name);
    const source = of(PLAN_Q.source);
    const tools = of(PLAN_Q.tools);
    const ready = of(PLAN_Q.ready);
    if (source === undefined || tools === undefined || ready === undefined) throw new Error('sample');
    expect(questionState(source, true).label).toBe('Answered');
    expect(questionState(tools, false).label).toBe('Ruled out');
    expect(questionState(ready, true).label).toBe('Open');
    expect(questionState({ ...tools, status: 'pending_plan' }, true).label).toBe('No options yet');
    expect(planLine(plan)).toBe('2 answered · 3 open · 2 decisions to make now');
    expect(planLine({ ...plan, stop: 'cost' })).toBe('2 answered · 3 open · 2 decisions to make now · Stopped at the cost limit');
    expect(exportName('Move the team\'s weekly report!')).toBe('plan-move-the-team-s-weekly-report.md');
  });

  it('lays the graph out in layers by level, with an edge per option and question it raises', () => {
    const layout = planGraph(samplePlan(NOW));
    expect(layout.nodes).toHaveLength(7);
    const level = (name: QualifiedName) => layout.nodes.find((node) => node.name === name)?.y;
    expect(level(PLAN_Q.source)).toBe(level(PLAN_Q.ready));
    expect(level(PLAN_Q.often) ?? 0).toBeGreaterThan(level(PLAN_Q.source) ?? 0);
    expect(layout.edges.filter((edge) => edge.to === PLAN_Q.fails)).toEqual([expect.objectContaining({ label: 'Every hour / Once a day', state: 'open' })]);
    expect(layout.edges.find((edge) => edge.to === PLAN_Q.tools)?.state).toBe('not');
    expect(layout.edges.find((edge) => edge.to === PLAN_Q.often)?.state).toBe('picked');
    expect(layout.nodes.find((node) => node.name === PLAN_Q.tools)?.state).toBe('out');
    expect(wrapLabel('one two three four five six', 9, 2)).toEqual(['one two', 'three fo…']);
  });

  it('opens a graph wider than its box centred on it, where every level is, and one that fits at its left', () => {
    const layout = planGraph(crowdedPlan(NOW));
    // a phone: the box is far narrower than the widest level
    const left = graphOpening(layout.width, 358);
    expect(left).toBe(Math.round((layout.width - 358) / 2));
    // the view shows a node of each level
    const levels = new Set(layout.nodes.map((node) => node.y));
    for (const y of levels) expect(layout.nodes.some((node) => node.y === y && node.x < left + 358 && node.x + NODE_W > left)).toBe(true);
    expect(graphOpening(400, 1200)).toBe(0);
  });

  it('places edge labels so none overlaps another or a question, even on a wide plan with long labels', () => {
    for (const plan of [samplePlan(NOW), crowdedPlan(NOW)]) {
      const layout = planGraph(plan);
      const labels = layout.edges.flatMap((edge) => (edge.placed === undefined ? [] : [edge.placed]));
      const nodes = layout.nodes.map((node) => ({ x: node.x, y: node.y, width: NODE_W, height: NODE_H }));
      // every edge says its option: on the edge, or as a number with the label in the legend
      expect(layout.edges.every((edge) => edge.placed !== undefined || edge.marker !== undefined)).toBe(true);
      expect(layout.legend.map((item) => item.n)).toEqual(layout.edges.flatMap((edge) => (edge.marker === undefined ? [] : [edge.marker.n])).sort((a, b) => a - b));
      for (const [index, label] of labels.entries()) {
        for (const other of labels.slice(index + 1)) expect(overlaps(label, other)).toBe(false);
        for (const node of nodes) expect(overlaps(label, node)).toBe(false);
        expect(label.x >= 0 && label.y >= 0 && label.x + label.width <= layout.width && label.y + label.height <= layout.height).toBe(true);
      }
    }
    // the crowded plan's long labels wrap onto two lines rather than run into each other
    expect(planGraph(crowdedPlan(NOW)).edges.some((edge) => (edge.placed?.lines.length ?? 0) === 2)).toBe(true);
  });
});

describe('the plan card in the chat', () => {
  it('is the hub\'s result renderer for hub/ctx_plan: the description, the counts, and Plan deeper running ctx_plan_expand in the chat', async () => {
    const invoked: Array<{ fn: string; args: Json }> = [];
    const runtime = new ClientRuntime({
      online: () => true, act: () => Promise.reject(new Error('no actions')), submit: () => Promise.reject(new Error('no forms')), follow: () => Promise.reject(new Error('no deliveries')),
      invoke: (input) => { invoked.push(input); return Promise.resolve(RunId.parse('run_deeper')); },
    });
    runtime.register(HUB_CLIENT);
    const plan = samplePlan(NOW);
    const view = runtime.resultView({ fn: QualifiedName.parse('hub/ctx_plan'), kind: undefined, run: SAMPLE_PLAN_RUN, args: { description: plan.description }, result: Json.parse(ContextPlan.parse(plan)), title: 'Plan' });
    if (view === undefined) throw new Error('the hub has a result renderer for ctx_plan');
    const card = mount(view.component, { props: view.props });
    expect(card.get('[data-testid="plan-card"]').text()).toContain('Move the team\'s weekly report');
    expect(card.get('[data-testid="plan-card-counts"]').text()).toBe('2 answered · 3 open · 2 decisions to make now · 2 ruled out');
    // outside the app there is no plan modal to open
    expect(card.find('[data-testid="plan-card-open"]').exists()).toBe(false);
    await card.get('[data-testid="plan-card-deeper"]').trigger('click');
    await flushPromises();
    // the card's own run goes with it (`invoke`'s run: what ran it, for a rerun's approval)
    expect(invoked).toEqual([{ fn: 'hub/ctx_plan_expand', args: { run: SAMPLE_PLAN_RUN }, run: SAMPLE_PLAN_RUN }]);
    // a limit that stopped it says so
    const limited = runtime.resultView({ fn: QualifiedName.parse('hub/ctx_plan'), kind: undefined, run: SAMPLE_PLAN_RUN, args: { description: plan.description }, result: Json.parse(ContextPlan.parse({ ...plan, stop: 'open_questions' })), title: 'Plan' });
    if (limited === undefined) throw new Error('renderer');
    expect(mount(limited.component, { props: limited.props }).get('[data-testid="plan-card-stop"]').text()).toContain('Stopped at the open-question limit');
  });
});

describe('the plan modal and the Plans tab', () => {
  const mounted: { unmount: () => void }[] = [];
  async function start(path: string) {
    const context = fakeContext(reviewGraph(), { actor: IDS.actor.parse('act_ada'), admin: true });
    const fakes = fakeStores({ signedIn: true, context });
    const r = createAppRouter(fakes.stores.session, createMemoryHistory());
    await r.push(path);
    await r.isReady();
    const app = mount(App, { attachTo: document.body, global: { plugins: [r], provide: { [STORES]: fakes.stores } } });
    mounted.push(app);
    await flushPromises();
    return { ...fakes, context, router: r, app };
  }
  const click = async (selector: string): Promise<void> => {
    const found = document.querySelector<HTMLElement>(selector);
    if (found === null) throw new Error(`nothing matches ${selector}`);
    found.click();
    await flushPromises();
    await flushPromises();
  };
  const question = (name: QualifiedName) => `[data-testid="plan-question"][data-question="${name}"]`;
  const all = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)];
  beforeEach(() => { document.body.innerHTML = ''; });
  afterEach(() => { for (const app of mounted.splice(0)) app.unmount(); });

  it('lists plans with their counts and opens one: options as chips, several picks, the person\'s words, ruled-out questions with why', async () => {
    const { context } = await start('/context?tab=plans');
    expect(all('[data-testid="plan-row"]').map((row) => row.textContent)).toEqual([expect.stringContaining('2 answered')]);
    await click('[data-testid="plan-row-open"]');
    expect(document.querySelector('[data-testid="plan-dialog-counts"]')?.textContent).toBe('2 answered · 3 open · 2 decisions to make now');
    expect(all('[data-testid="plan-question"]')).toHaveLength(8);
    // ruled out: greyed, with why, its chips not pressable
    const tools = document.querySelector(question(PLAN_Q.tools));
    expect(tools?.classList.contains('out')).toBe(true);
    expect(tools?.querySelector('[data-testid="plan-question-reason"]')?.textContent).toContain('You chose "The spreadsheet as it is" for \'Where should the report\'s numbers come from?\'');
    // picking: one, then a second option of the same question (several allowed)
    await click(`${question(PLAN_Q.often)} [data-option="o1"]`);
    expect(context.api.answerPlan.calls.at(-1)?.[0]).toEqual({ run: SAMPLE_PLAN_RUN, answers: [{ question: PLAN_Q.often, picked: ['o1'] }] });
    await click(`${question(PLAN_Q.often)} [data-option="o3"]`);
    expect(context.api.answerPlan.calls.at(-1)?.[0]).toMatchObject({ answers: [{ question: PLAN_Q.often, picked: ['o1', 'o3'] }] });
    expect(document.querySelector(`${question(PLAN_Q.often)} [data-option="o3"]`)?.getAttribute('aria-pressed')).toBe('true');
    expect(document.querySelector('[data-testid="plan-dialog-counts"]')?.textContent).toBe('3 answered · 2 open · 2 decisions to make now');
    // taking a pick back that rules something out: the source question's other option brings its question back
    await click(`${question(PLAN_Q.source)} [data-option="o2"]`);
    expect(document.querySelector(question(PLAN_Q.tools))?.classList.contains('out')).toBe(false);
  });

  it('saves the person\'s own words, and their reason for a ruled-out question', async () => {
    const { context } = await start('/context?tab=plans');
    await click('[data-testid="plan-row-open"]');
    const area = document.querySelector<HTMLTextAreaElement>(`${question(PLAN_Q.ready)} textarea`);
    if (area === null) throw new Error('text area');
    area.value = 'Before the Monday stand-up.';
    area.dispatchEvent(new Event('input'));
    await flushPromises();
    await click(`${question(PLAN_Q.ready)} [data-testid="plan-question-save"]`);
    expect(context.api.answerPlan.calls.at(-1)?.[0]).toEqual({ run: SAMPLE_PLAN_RUN, answers: [{ question: PLAN_Q.ready, picked: [], text: 'Before the Monday stand-up.' }] });
    await click(`${question(PLAN_Q.layout)} [data-testid="plan-reason-edit"]`);
    const reason = document.querySelector<HTMLTextAreaElement>(`${question(PLAN_Q.layout)} [data-testid="plan-reason-text"] textarea`);
    if (reason === null) throw new Error('reason');
    reason.value = 'Only the team reads it.';
    reason.dispatchEvent(new Event('input'));
    await flushPromises();
    await click(`${question(PLAN_Q.layout)} [data-testid="plan-reason-save"]`);
    expect(context.api.answerPlan.calls.at(-1)?.[0]).toEqual({ run: SAMPLE_PLAN_RUN, reasons: [{ question: PLAN_Q.layout, reason: 'Only the team reads it.' }] });
    expect(document.querySelector(`${question(PLAN_Q.layout)} [data-testid="plan-question-reason"]`)?.textContent).toContain('Only the team reads it.');
  });

  it('draws the graph, and a press on a question shows it in the outline', async () => {
    await start('/context?tab=plans');
    await click('[data-testid="plan-row-open"]');
    await click('[data-testid="plan-view"] [role="radio"]:nth-child(2)');
    expect(all('[data-testid="plan-graph-node"]')).toHaveLength(7);
    expect(all('[data-testid="plan-graph-edge"]')).toHaveLength(4);
    expect(document.querySelector(`[data-testid="plan-graph-node"][data-question="${PLAN_Q.tools}"]`)?.getAttribute('data-state')).toBe('out');
    document.querySelector(`[data-testid="plan-graph-node"][data-question="${PLAN_Q.ready}"]`)?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await flushPromises();
    expect(document.querySelector('[data-testid="plan-outline"]')).not.toBeNull();
  });

  it('offers New plan, which starts hub/ctx_plan in a new chat', async () => {
    const { chat, router } = await start('/context');
    await click('[data-testid="context-new-plan"]');
    const area = document.querySelector<HTMLTextAreaElement>('[data-testid="new-plan-description"] textarea');
    if (area === null) throw new Error('description');
    area.value = 'Set up a shared calendar for the team.';
    area.dispatchEvent(new Event('input'));
    await flushPromises();
    await click('[data-testid="new-plan-start"]');
    await flushPromises();
    expect(chat.api.invoke.calls.at(-1)?.[0]).toMatchObject({ fn: 'hub/ctx_plan', args: { description: 'Set up a shared calendar for the team.' } });
    await vi.waitFor(() => { expect(router.currentRoute.value.path).toBe('/chat/ses_new'); }, { timeout: 10_000 });
  });
});

describe('an outline row', () => {
  it('draws an open first question that a ruled-out option also raises at the top level, with one small "also raised by" link', async () => {
    const fakes = fakeStores({ signedIn: true });
    const router = createAppRouter(fakes.stores.session, createMemoryHistory());
    const rows = outlineRows(hostingLikePlan());
    const row = rows.find((one) => one.question.name === PLAN_Q.ready);
    if (row === undefined) throw new Error('the ready row');
    const wrapper = mount(PlanQuestionRow, { props: { row }, global: { plugins: [router], provide: { [STORES]: fakes.stores } } });
    expect(wrapper.attributes('style')).toContain('--indent: 0');
    expect(wrapper.find('[data-testid="plan-question-state"]').text()).toBe('Open');
    // no "option →" before it: it isn't drawn under that option
    expect(wrapper.find('.head .via').exists()).toBe(false);
    const also = wrapper.find('[data-testid="plan-question-also"]');
    expect(also.text().replace(/\s+/g, ' ')).toBe('Also raised by “Not known yet”');
    await wrapper.find('[data-testid="plan-question-also-jump"]').trigger('click');
    expect(wrapper.emitted('jump')).toEqual([[PLAN_Q.tools]]);
    // a first question nothing else raises says nothing of the kind
    const source = rows.find((one) => one.question.name === PLAN_Q.source);
    if (source === undefined) throw new Error('the source row');
    await wrapper.setProps({ row: source });
    expect(wrapper.find('[data-testid="plan-question-also"]').exists()).toBe(false);
    wrapper.unmount();
  });
});
