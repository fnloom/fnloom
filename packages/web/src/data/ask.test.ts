/**
 * The Data page's "Ask in words" (a question runs hub/records_get_query as the person's run, the saved query is read
 * whole and drawn in the table view, rows open their record, ref cells link, Save as widget runs widgets/save_widget,
 * a saved query in the URL is read again without asking) and a type's "Generate fns" (hub/records_fns_generate, then
 * what it made).
 */
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryHistory } from 'vue-router';
import { Json, QualifiedName } from '@fnloom/core';
import { createAppRouter } from '../app/router.ts';
import App from '../app/App.vue';
import { STORES } from '../state/stores.ts';
import { failingCaller, fakeCaller, fakeStores } from '../test/fakes.ts';
import { run } from '../chat/test/fakes.ts';
import { answerRecordOf, argsOf, argsParam, askAnswerOf, fnsMadeOf, madeWords, queryTitle, saveWidgetArgs, widgetName } from './logic/ask.ts';
import { ASK_FN, ASK_PARAMS, ASK_QUESTION, SAMPLE_ASK_ANSWER, SAMPLE_ASK_TABLE, SAMPLE_FNS_MADE, SAMPLE_SAVED_WIDGET } from './test/ask-samples.ts';

beforeEach(() => { document.body.innerHTML = ''; });
afterEach(() => { document.body.innerHTML = ''; });

describe("asking in words: the logic", () => {
  it('reads the answers, names the saved query, finds a row\'s record and keeps a widget of it', () => {
    const answer = askAnswerOf(SAMPLE_ASK_ANSWER);
    expect(answer?.fn.name).toBe(ASK_FN);
    expect(answer?.query?.params).toEqual(ASK_PARAMS);
    expect(askAnswerOf({ nope: true })).toBeUndefined();
    expect(queryTitle(ASK_FN)).toBe('Open tasks for person');
    expect(widgetName(QualifiedName.parse('hub/data.tasks.Task_countByStatus'))).toBe('tasks_Task_countByStatus');
    expect(answerRecordOf(SAMPLE_ASK_TABLE, SAMPLE_ASK_TABLE.rows[1] ?? [])).toEqual({ type: 'tasks/Task', id: 'rec_task_005' });
    expect(answerRecordOf({ ...SAMPLE_ASK_TABLE, records: undefined }, SAMPLE_ASK_TABLE.rows[1] ?? [])).toBeUndefined();
    expect(argsOf(argsParam(ASK_PARAMS))).toEqual(ASK_PARAMS);
    expect([argsOf('nope'), argsOf('[1]'), argsParam({})]).toEqual([{}, {}, '']);
    expect(saveWidgetArgs({ fn: ASK_FN, title: 'Open tasks for person', about: 'Open tasks.', params: ASK_PARAMS, visual: { visual: 'category', style: 'bar' }, pages: true })).toEqual({
      name: 'open_tasks_for_person', description: 'Open tasks.',
      spec: {
        title: 'Open tasks for person', source: ASK_FN,
        visuals: [{ visual: 'category', style: 'bar', bind: {} }, { visual: 'table', style: 'table', bind: {} }],
        args: { assignee: { show: 'control', default: { literal: 'Ada' } } }, presets: [], paging: { offset: 'offset', limit: 'limit' },
      },
    });
    const made = fnsMadeOf(SAMPLE_FNS_MADE);
    expect(made === undefined ? '' : madeWords(made)).toBe('5 fns: 3 new, 1 updated, 1 already up to date');
  });
});

/** Mount the app, signed in, at a path, with runs that end with what each fn answers. */
async function visit(path: string, outputs: Readonly<Record<string, Json>>, prepare?: (fakes: ReturnType<typeof fakeStores>) => void) {
  const fakes = fakeStores({ signedIn: true });
  fakes.data.readFn = fakeCaller<'readFn'>(({ fn }) => (fn === ASK_FN ? Promise.resolve(Json.parse(SAMPLE_ASK_TABLE)) : Promise.resolve(null)));
  fakes.chat.api.run = fakeCaller<'run'>(({ run: id }) => {
    const fn = fakes.chat.api.invoke.calls.at(-1)?.[0].fn ?? '';
    return Promise.resolve(run({ id, fn: QualifiedName.parse(fn), status: 'done', outcome: { status: 'done', result: outputs[fn] ?? 'ok' } }));
  });
  prepare?.(fakes);
  const router = createAppRouter(fakes.stores.session, createMemoryHistory());
  await router.push(path);
  await router.isReady();
  const app = mount(App, { attachTo: document.body, global: { plugins: [router], provide: { [STORES]: fakes.stores } } });
  await flushPromises();
  return { ...fakes, router, app };
}

/** Wait for runs to settle and lazy parts to load. */
async function settle(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await vi.dynamicImportSettled();
    await flushPromises();
    await new Promise((wake) => { setTimeout(wake, 0); });
  }
}

describe('asking in words on the Data page', () => {
  it('asks as the person\'s run, draws the saved query whole, opens a row\'s record and keeps it as a widget', async () => {
    const { app, chat, data, router } = await visit('/data', { 'hub/records_get_query': SAMPLE_ASK_ANSWER, 'widgets/save_widget': SAMPLE_SAVED_WIDGET });
    await app.get('[data-testid=data-ask-input] textarea').setValue(ASK_QUESTION);
    await app.get('[data-testid=data-ask] form').trigger('submit');
    await settle();
    expect(chat.api.invoke.calls.map((call) => [call[0].fn, call[0].args])).toEqual([['hub/records_get_query', { detailedDescription: ASK_QUESTION, source: 'hub' }]]);
    expect(chat.api.createSession.calls.map((call) => call[0])).toEqual([{ title: 'Data: asked in words' }]);
    expect(data.readFn.calls.at(-1)?.[0]).toEqual({ fn: ASK_FN, args: ASK_PARAMS });
    expect(app.get('[data-testid=data-ask-fn]').text()).toBe(ASK_FN);
    expect(app.get('[data-testid=data-ask-answer]').text()).toContain('Saved as a new query');
    expect(router.currentRoute.value.query).toMatchObject({ query: ASK_FN, args: JSON.stringify(ASK_PARAMS) });
    // the rows in the table, each note named by its title and linked to it
    expect(app.findAll('[data-testid=data-ask-table] [data-testid=result-grid] tbody tr')).toHaveLength(3);
    expect(app.findAll('[data-testid=data-ask-table] [data-testid=result-ref-link]').map((link) => [link.text(), link.attributes('href')])).toEqual([
      ['Plan the trip', '/data/notes/Note/rec_note_1'], ['Groceries', '/data/notes/Note/rec_note_2'],
    ]);
    // Save as widget keeps the saved query as its source, its value a chip
    await app.get('[data-testid=data-ask-widget]').trigger('click');
    await settle();
    const saved = chat.api.invoke.calls.at(-1)?.[0];
    expect(saved?.fn).toBe('widgets/save_widget');
    expect(saved?.args).toMatchObject({ name: 'open_tasks_for_person', spec: { source: ASK_FN, args: { assignee: { show: 'control', default: { literal: 'Ada' } } }, paging: { offset: 'offset', limit: 'limit' } } });
    // a row opens its record's page, where it is edited
    await app.findAll('[data-testid=data-ask-table] [data-testid=result-row-open]')[1]?.trigger('click');
    await settle();
    expect(document.body.querySelector('[data-testid=widget-action-lead]')?.textContent.trim()).toBe('Open');
    document.body.querySelector<HTMLButtonElement>('[data-testid=widget-action-lead]')?.click();
    await settle();
    expect(router.currentRoute.value.path).toBe('/data/tasks/Task/rec_task_005');
    app.unmount();
  });

  it('reads a saved query named in the URL again without asking, and closes it', async () => {
    const { app, chat, data, router } = await visit(`/data?query=${encodeURIComponent(ASK_FN)}&args=${encodeURIComponent(JSON.stringify(ASK_PARAMS))}`, {});
    await settle();
    expect(chat.api.invoke.calls).toHaveLength(0);
    expect(data.readFn.calls.map((call) => call[0])).toEqual([{ fn: ASK_FN, args: ASK_PARAMS }]);
    expect(app.get('[data-testid=data-ask-answer]').text()).toContain('Saved query');
    await app.get('[data-testid=data-ask-close]').trigger('click');
    await flushPromises();
    expect(app.find('[data-testid=data-ask-answer]').exists()).toBe(false);
    expect(router.currentRoute.value.query['query']).toBeUndefined();
    app.unmount();
  });

  it('says what went wrong when the ask fails or the query can\'t be read', async () => {
    const { app } = await visit('/data', { 'hub/records_get_query': SAMPLE_ASK_ANSWER }, ({ data }) => {
      Object.assign(data, { readFn: failingCaller<'readFn'>(new Error('The query is stale: change it first.')) });
    });
    await app.get('[data-testid=data-ask-input] textarea').setValue(ASK_QUESTION);
    await app.get('[data-testid=data-ask-input] textarea').trigger('keydown', { key: 'Enter' });
    await settle();
    expect(app.get('[data-testid=data-ask-problem]').text()).toContain('The query is stale: change it first.');
    expect(app.find('[data-testid=data-ask-answer]').exists()).toBe(false);
    app.unmount();
  });
});

describe("a type's generated fns", () => {
  it('generates them as the person\'s run and lists what was made', async () => {
    const { app, chat } = await visit('/data/tasks/Task', { 'hub/records_fns_generate': SAMPLE_FNS_MADE });
    await app.get('[data-testid=generate-fns]').trigger('click');
    await settle();
    expect(chat.api.invoke.calls.map((call) => [call[0].fn, call[0].args])).toEqual([['hub/records_fns_generate', { type: 'tasks/Task' }]]);
    const dialog = document.body.querySelector('[data-testid=generated-fns]');
    expect(dialog?.textContent).toContain('5 fns: 3 new, 1 updated, 1 already up to date');
    expect([...document.body.querySelectorAll('[data-testid=generated-fn]')].map((fn) => fn.getAttribute('data-status'))).toEqual(['created', 'created', 'updated', 'unchanged', 'created']);
    expect(document.body.querySelectorAll('[data-testid=generated-fn-skipped]')).toHaveLength(1);
    await settle();
    app.unmount();
  });
});
