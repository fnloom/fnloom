/**
 * The plan viewer's notes and knobs: the knob menu and the args it sends, how an attachment opens (a picture large, a
 * file on its system's Files page at its line, a web page), a staged item beside the one it matched; and in the app, a
 * question's notes (a recommendation, pros and cons, a before/after slider, attachments), a knob run as the person's
 * own run with a spinner and Undo, research of one question filled from the plan's last research, the Staged tab's
 * side-by-side and re-check diff from the notes, Undo of an approval, and the model picked for New plan and Plan deeper.
 */
import { IDS, InstanceName, Json, PlanApproveArgs, PlanKnobArgs, QualifiedName, RunId, SystemName, type NoteAttachment, type PlanQuestion } from '@fnloom/core';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryHistory } from 'vue-router';
import App from '../app/App.vue';
import { createAppRouter } from '../app/router.ts';
import { pickedName } from '@fnloom/core';
import { run as runRecord } from '../chat/test/fakes.ts';
import { STORES } from '../state/stores.ts';
import { fakeCaller, fakeStores } from '../test/fakes.ts';
import { attachmentView, filesPlaceOfUri, knobArgs, knobMenu, KNOB_MENU, lastKnob, recommendedLabels, stagedBeside } from './logic/plan-notes.ts';
import { fakeContext, reviewGraph } from './test/fakes.ts';
import { EXISTING_Q, PLAN_PICTURES, PLAN_Q, SAMPLE_PLAN_RUN, sampleNotes, STAGED_Q } from './test/plans.ts';

const NOW = Date.UTC(2026, 11, 17, 12);

describe('the knob menu and the notes, as rules', () => {
  const open: Pick<PlanQuestion, 'parked' | 'options'> = { options: [{ id: 'o1', label: 'A', raises: [] }, { id: 'o2', label: 'B', raises: [] }] };

  it('offers every knob on an open question; a parked one is taken back instead of parked; no recommend or condense without options', () => {
    expect(knobMenu(open).map((entry) => entry.id)).toEqual(['more_options', 'condense', 'break_up', 'reword', 'research', 'not_now', 'dont_know', 'recommend']);
    expect(knobMenu({ ...open, parked: 'not_now' }).map((entry) => entry.id)).toEqual(['more_options', 'condense', 'break_up', 'reword', 'research', 'recommend', 'unpark']);
    expect(knobMenu({ options: [] }).map((entry) => entry.id)).toEqual(['more_options', 'break_up', 'reword', 'research', 'not_now', 'dont_know']);
  });

  it('sends each knob\'s args: simpler words reword the options too, a park says which, the person\'s words go along', () => {
    const run = SAMPLE_PLAN_RUN;
    const entry = (id: string) => { const found = KNOB_MENU.find((one) => one.id === id); if (found === undefined) throw new Error(id); return found; };
    expect(knobArgs(run, PLAN_Q.ready, entry('reword'))).toEqual({ run, question: PLAN_Q.ready, knob: 'reword', options: true });
    expect(knobArgs(run, PLAN_Q.ready, entry('dont_know'), ' Ask Dana ')).toEqual({ run, question: PLAN_Q.ready, knob: 'park', park: 'dont_know', text: 'Ask Dana' });
    expect(knobArgs(run, PLAN_Q.ready, entry('more_options'), '  ')).toEqual({ run, question: PLAN_Q.ready, knob: 'more_options' });
  });

  it('opens a picture large, a file on its system\'s Files page at its first line, another resource in the browser, and a web page as a link', () => {
    const file: NoteAttachment = { kind: 'file', uri: 'fs://laptop/reports/README.md', title: 'README.md', source: { type: 'file', system: SystemName.parse('fs'), instance: InstanceName.parse('laptop'), path: 'reports/README.md', lines: [12, 30], run: RunId.parse('run_01') } };
    expect(attachmentView(file)).toEqual({ kind: 'files', title: 'README.md', caption: undefined, lines: 'lines 12–30', place: { system: 'fs', query: { on: 'laptop', find: 'reports/README.md', line: '12' } } });
    expect(attachmentView({ kind: 'file', uri: 'fs://nas/notes.txt', title: 'notes' })).toMatchObject({ kind: 'files', place: { system: 'fs', query: { on: 'nas', find: 'notes.txt' } } });
    expect(attachmentView({ kind: 'file', uri: 'hub://resources/plans/brief.pdf', title: 'Brief' })).toMatchObject({ kind: 'resource', uri: 'hub://resources/plans/brief.pdf' });
    expect(attachmentView({ kind: 'image', uri: PLAN_PICTURES.chart, title: 'Chart', caption: 'Now' })).toEqual({ kind: 'image', src: PLAN_PICTURES.chart, title: 'Chart', caption: 'Now' });
    expect(attachmentView({ kind: 'link', uri: 'https://support.example.com/a', title: 'Limits' })).toMatchObject({ kind: 'link', href: 'https://support.example.com/a', host: 'support.example.com' });
    expect(filesPlaceOfUri('web://x')).toBeUndefined();
  });

  it('puts a staged item beside the item it matched, only the fields that differ', () => {
    const rows = stagedBeside({ name: STAGED_Q.owner, title: 'Dana owns the weekly report now' }, { question: 'Who owns the weekly report?', text: 'Dana owns it.' }, { name: EXISTING_Q.owner, title: 'Who owns the weekly report', question: 'Who owns the weekly report?', text: 'Sam owns it.' });
    expect(rows.map((row) => [row.field, row.before, row.after])).toEqual([['title', 'Who owns the weekly report', 'Dana owns the weekly report now'], ['text', 'Sam owns it.', 'Dana owns it.']]);
  });

  it('names the last knob for Undo and the recommended options', () => {
    const notes = sampleNotes(NOW).get(PLAN_Q.ready);
    expect(lastKnob(notes)).toBeUndefined();
    expect(recommendedLabels({ options: [{ id: 'o1', label: 'Monday morning', raises: [] }, { id: 'o2', label: 'Friday', raises: [] }] }, notes)).toEqual(['Monday morning']);
    const used = notes === undefined ? undefined : { ...notes, knobs: [{ knob: 'condense' as const, by: IDS.actor.parse('act_ada'), at: NOW, cost: 0, before: { question: 'x', options: [] } }] };
    expect(lastKnob(used)?.label).toBe('Undo condense');
  });
});

describe('the plan viewer\'s notes and knobs in the app', () => {
  const mounted: { unmount: () => void }[] = [];
  async function start(path: string) {
    const context = fakeContext(reviewGraph(), { actor: IDS.actor.parse('act_ada'), admin: true });
    const fakes = fakeStores({ signedIn: true, context });
    // a person's run ends with what the plan double answers: a knob, or an approval
    fakes.chat.api.run = fakeCaller<'run'>(({ run: id }) => {
      const started = fakes.chat.api.startRun.calls.at(-1)?.[0];
      const fn = started?.fn ?? '';
      const who = IDS.actor.parse('act_ada');
      const result = fn === 'hub/ctx_plan_knob' ? Json.parse(context.plans.knob(PlanKnobArgs.parse(started?.args), who))
        : fn === 'hub/ctx_plan_approve' ? Json.parse(context.plans.approve(PlanApproveArgs.parse(started?.args), who)) : 'ok';
      return Promise.resolve(runRecord({ id, fn: QualifiedName.parse(fn), status: 'done', outcome: { status: 'done', result } }));
    });
    const r = createAppRouter(fakes.stores.session, createMemoryHistory());
    await r.push(path);
    await r.isReady();
    const app = mount(App, { attachTo: document.body, global: { plugins: [r], provide: { [STORES]: fakes.stores } } });
    mounted.push(app);
    await flushPromises();
    return { ...fakes, context, router: r, app };
  }
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 4; i++) { await flushPromises(); await new Promise((wake) => { setTimeout(wake, 0); }); }
  };
  const click = async (selector: string): Promise<void> => {
    const found = document.querySelector<HTMLElement>(selector);
    if (found === null) throw new Error(`nothing matches ${selector}`);
    found.click();
    await settle();
  };
  const question = (name: QualifiedName) => `[data-testid="plan-question"][data-question="${name}"]`;
  const all = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)];
  const chooseKnob = async (name: QualifiedName, label: string): Promise<void> => {
    await click(`${question(name)} [data-testid="plan-knob-menu"]`);
    const item = all('[role="menuitem"]').find((one) => one.textContent.includes(label));
    if (item === undefined) throw new Error(`no knob ${label}`);
    item.click();
    await settle();
  };
  beforeEach(() => { document.body.innerHTML = ''; });
  afterEach(() => { for (const app of mounted.splice(0)) app.unmount(); });

  it('shows a question\'s notes: the recommendation, why, what follows, pictures, a file to its line, a link, a slider, each option\'s pros and cons', async () => {
    const { context } = await start('/context?tab=plans');
    await click('[data-testid="plan-row-open"]');
    expect(context.api.planNotes.calls.at(-1)?.[0]).toEqual({ run: SAMPLE_PLAN_RUN });
    const ready = question(PLAN_Q.ready);
    expect(document.querySelector(`${ready} [data-testid="plan-recommendation"]`)?.textContent).toContain('Recommended: Monday morning');
    expect(document.querySelector(`${ready} [data-testid="plan-why"]`)?.textContent).toContain('decides who can act on it');
    expect(all(`${ready} [data-testid="plan-repercussions"] li`)).toHaveLength(2);
    expect(all(`${ready} [data-testid="plan-attachment"]`).map((one) => one.dataset['kind'])).toEqual(['image', 'files', 'link']);
    expect(document.querySelector(`${ready} [data-testid="plan-attachment-file"]`)?.getAttribute('href')).toBe('/s/fs/files?on=laptop&find=reports/weekly/README.md&line=12');
    // the before/after pair (drawn from the hub's library; the slider itself is UiImageCompare's own test)
    expect(document.querySelector(`${ready} [data-testid="image-compare"] figcaption`)?.textContent).toBe('The report as the team sees it, and as the app would show it.');
    const notes = all(`${ready} [data-testid="plan-option-note"]`);
    expect(notes.map((one) => one.dataset['option'])).toEqual(['o1', 'o2']);
    expect(notes[1]?.textContent).toContain('Late changes on Friday are missed');
    // an answered question shows no knob menu; an open one does
    expect(document.querySelector(`${question(PLAN_Q.source)} [data-testid="plan-knob-menu"]`)).toBeNull();
    expect(document.querySelector(`${ready} [data-testid="plan-knob-menu"]`)).not.toBeNull();
  });

  it('runs a knob as the person\'s own run, redraws the question, and Undo puts it back', async () => {
    const { chat, context, stores } = await start('/context?tab=plans');
    await click('[data-testid="plan-row-open"]');
    await chooseKnob(PLAN_Q.ready, 'Condense');
    expect(chat.api.startRun.calls.at(-1)?.[0]).toEqual({ fn: 'hub/ctx_plan_knob', args: { run: SAMPLE_PLAN_RUN, question: PLAN_Q.ready, knob: 'condense' } });
    expect(document.querySelector(`${question(PLAN_Q.ready)} h3`)?.textContent).toBe('When is it ready?');
    expect(stores.toasts.items.at(-1)).toMatchObject({ title: 'Condensed to 2 options.', action: 'Undo' });
    expect(document.querySelector(`${question(PLAN_Q.ready)} [data-testid="plan-knob-undo"]`)?.textContent).toContain('Undo condense');
    await click(`${question(PLAN_Q.ready)} [data-testid="plan-knob-undo"]`);
    expect(chat.api.startRun.calls.at(-1)?.[0]).toEqual({ fn: 'hub/ctx_plan_knob', args: { run: SAMPLE_PLAN_RUN, question: PLAN_Q.ready, knob: 'undo' } });
    expect(document.querySelector(`${question(PLAN_Q.ready)} h3`)?.textContent).toBe('When should the report be ready each week?');
    expect(document.querySelector(`${question(PLAN_Q.ready)} [data-testid="plan-knob-undo"]`)).toBeNull();
    expect(context.plans.knobs.map((args) => args.knob)).toEqual(['condense', 'undo']);
  });

  it('parks a question out of the decisions to make now, and breaks one up into questions that take its place', async () => {
    await start('/context?tab=plans');
    await click('[data-testid="plan-row-open"]');
    await chooseKnob(PLAN_Q.ready, 'I don\'t know yet');
    expect(document.querySelector(`${question(PLAN_Q.ready)} [data-testid="plan-question-parked"]`)?.textContent).toBe('Not known yet');
    expect(document.querySelector('[data-testid="plan-dialog-counts"]')?.textContent).toBe('2 answered · 3 open · 1 decision to make now · 1 parked');
    await chooseKnob(PLAN_Q.ready, 'Back to deciding');
    expect(document.querySelector('[data-testid="plan-dialog-counts"]')?.textContent).toBe('2 answered · 3 open · 2 decisions to make now');
    await chooseKnob(PLAN_Q.ready, 'Break it up');
    expect(all('[data-testid="plan-question"]').map((one) => one.querySelector('h3')?.textContent)).toEqual(expect.arrayContaining(['Which day should the report be ready?', 'By what time of day should it be ready?']));
    expect(document.querySelector(`${question(PLAN_Q.ready)} [data-testid="plan-question-reason"]`)?.textContent).toContain('Broken up into:');
  });

  it('opens research of one question filled from the plan\'s last research', async () => {
    await start('/context?tab=plans');
    await click('[data-testid="plan-row-open"]');
    await chooseKnob(PLAN_Q.ready, 'Research this more');
    await vi.waitFor(() => { expect(document.querySelector('[data-testid="plan-research-dialog"]')).not.toBeNull(); });
    await settle();
    expect(document.querySelector('[data-testid="plan-research-dialog"]')?.textContent).toContain('Research this question');
    expect(document.querySelector<HTMLTextAreaElement>('[data-testid="plan-research-guidance"] textarea')?.value).toBe('Check the spreadsheet API\'s limits and what our report folder says.');
  });

  it('shows each staged item\'s words, quotes and the item it matched side by side, and a re-check\'s diff from the notes', async () => {
    await start('/context?tab=plans');
    await click('[data-testid="plan-row-open"]');
    await click('[data-testid="tab-staged"]');
    const owner = `[data-testid="plan-staged-item"][data-name="${STAGED_Q.owner}"]`;
    expect(document.querySelector(`${owner} [data-testid="plan-staged-quote"]`)?.textContent).toBe('Dana took the weekly report over in October.');
    const beside = document.querySelector(`${owner} [data-testid="plan-staged-beside"]`);
    expect(beside?.querySelector('[data-field="text"] .before')?.textContent).toBe('Sam owns the weekly report and sends it out.');
    expect(beside?.querySelector('[data-field="text"] .after')?.textContent).toBe('Dana owns the weekly report now; she took it over in October.');
    // a duplicate isn't drawn beside what it repeats
    expect(document.querySelector(`[data-testid="plan-staged-item"][data-name="${STAGED_Q.sheet}"] [data-testid="plan-staged-beside"]`)).toBeNull();
  });

  it('keeps a re-check\'s diff after the plan is opened again, from the notes', async () => {
    const { context, stores } = await start('/context?tab=plans');
    await click('[data-testid="plan-row-open"]');
    await click('[data-testid="tab-staged"]');
    expect(document.querySelector('[data-testid="plan-staged-diff"]')).toBeNull();
    // approved elsewhere (another tab, a chat): the item staged long ago is flagged; the plan keeps the mark, its notes the diff
    context.plans.approve({ run: SAMPLE_PLAN_RUN, all: 'new' }, IDS.actor.parse('act_ada'));
    await stores.context.plans.show(SAMPLE_PLAN_RUN);
    await settle();
    expect(document.querySelector(`[data-testid="plan-staged-item"][data-name="${STAGED_Q.limit}"] [data-testid="plan-staged-diff"]`)?.textContent).toContain('+ 500 reads a minute per project');
  });

  it('offers Undo after an approval, which undoes its turn', async () => {
    const { chat, stores } = await start('/context?tab=plans');
    await click('[data-testid="plan-row-open"]');
    await click('[data-testid="tab-staged"]');
    await click('[data-testid="plan-approve-new"]');
    const toast = stores.toasts.items.at(-1);
    expect(toast).toMatchObject({ title: 'Plan approved', action: 'Undo' });
    if (toast === undefined) throw new Error('a toast');
    stores.toasts.act(toast.id);
    await settle();
    expect(chat.api.undoTurn.calls).toHaveLength(1);
  });

  it('starts New plan and Plan deeper on a model picked, or the Plan role\'s', async () => {
    const { chat, stores } = await start('/context');
    await click('[data-testid="context-new-plan"]');
    expect(document.querySelector('[data-testid="new-plan-model-default"]')?.textContent).toBe('The Plan role\'s model');
    const area = document.querySelector<HTMLTextAreaElement>('[data-testid="new-plan-description"] textarea');
    if (area === null) throw new Error('description');
    area.value = 'Set up a shared calendar.';
    area.dispatchEvent(new Event('input'));
    await click('[data-testid="new-plan-model-pick"]');
    const model = stores.chat.capabilities.value.value?.models.find((one) => one.blocked === undefined && one.deprecated !== true);
    if (model === undefined) throw new Error('a model to pick');
    await click(`[data-testid="model-picker"] [data-model="${model.id}"]`);
    expect(document.querySelector('[data-testid="new-plan-model-name"]')?.textContent).toBe(model.name);
    await click('[data-testid="new-plan-start"]');
    expect(chat.api.invoke.calls.at(-1)?.[0]).toMatchObject({ fn: 'hub/ctx_plan', args: { description: 'Set up a shared calendar.', model: pickedName(model) } });
  });
});

