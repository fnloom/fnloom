/**
 * "Save as widget" on any fn result shown as a table: the args `widgets/save_widget` gets from a run (its fn as the
 * source, the values it used as controls, the visual shown with its bindings first, paging when it pages), and the
 * result card's 3-dot item, offered only on a fn's plain table while the widgets system is live, saving as the
 * person's run through the page.
 */
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Json, QualifiedName, ResultTable, SystemName, type ChatCapabilities } from '@fnloom/core';
import { capabilities } from '../../chat/test/fakes.ts';
import { STORES } from '../../state/stores.ts';
import { fakeStores } from '../../test/fakes.ts';
import {
  runParams, saveWidgetArgs, savedWidgetOf, suggestedTitle, widgetName, widgetNameOf, widgetsLive,
} from '../tables/save-widget.ts';
import TableResult from '../tables/TableResult.vue';
import { TABLE_HOST, type RunOutcome, type TableHost } from '../tables/tables.ts';
import { RESULTS_HOST, type ResultsHost } from './builtin.ts';
import { TEST_HOST } from './test/charts.ts';

const TASKS_PER_STATE = QualifiedName.parse('hub/data.tasks_per_state');
/** What `hub/data.tasks_per_state` returns: a count per state, a window of a paged query. */
const BY_STATE: ResultTable = ResultTable.parse({
  columns: [{ name: 'state', kind: 'text', nullable: false }, { name: 'count', kind: 'integer', nullable: false }],
  rows: [['todo', 4], ['doing', 2], ['done', 7]],
  offset: 0, limit: 50, total: 3, truncated: false, sort: [],
});
/** A write's rows: never a widget's source. */
const WRITTEN: ResultTable = ResultTable.parse({ columns: BY_STATE.columns, rows: BY_STATE.rows, offset: 0, total: 3, truncated: false, sort: [], write: { affected: 3 } });
const WIDGETS_ON: ChatCapabilities['systems'][number] = { name: SystemName.parse('widgets'), status: 'connected', enabled: true };

beforeEach(() => { document.body.innerHTML = ''; });
afterEach(() => { document.body.innerHTML = ''; });

describe('a widget from a run: the args', () => {
  it('keeps the fn, the values it ran with as controls, the visual shown with its bindings, then the table, and paging', () => {
    const args = saveWidgetArgs({
      fn: TASKS_PER_STATE, title: 'Tasks per state', about: '', params: runParams({ board: 'Home', offset: 0, limit: 50 }, true),
      visual: { visual: 'category', style: 'bar', bind: { x: ['state'], y: ['count'] } }, pages: true, name: widgetNameOf('Tasks per state'),
    });
    expect(args).toEqual({
      name: 'tasks_per_state', description: 'Tasks per state, from hub/data.tasks_per_state.',
      spec: {
        title: 'Tasks per state', source: 'hub/data.tasks_per_state',
        visuals: [{ visual: 'category', style: 'bar', bind: { x: ['state'], y: ['count'] } }, { visual: 'table', style: 'table', bind: {} }],
        args: { board: { show: 'control', default: { literal: 'Home' } } }, presets: [], paging: { offset: 'offset', limit: 'limit' },
      },
    });
  });

  it('a table shown is the only visual; a source that does not page keeps every value and no paging', () => {
    expect(saveWidgetArgs({ fn: QualifiedName.parse('db/notes'), title: 'Notes', about: 'Every note.', params: { offset: 3 }, visual: { visual: 'table' }, pages: false })).toEqual({
      name: 'notes', description: 'Every note.',
      spec: { title: 'Notes', source: 'db/notes', visuals: [{ visual: 'table', style: 'table', bind: {} }], args: { offset: { show: 'control', default: { literal: 3 } } }, presets: [] },
    });
  });

  it('names, titles and reads what it needs', () => {
    expect(widgetName(QualifiedName.parse('hub/data.tasks.Task_countByStatus'))).toBe('tasks_Task_countByStatus');
    expect([widgetNameOf('Tasks per state!'), widgetNameOf('2026 sales'), widgetNameOf('  ')]).toEqual(['tasks_per_state', 'q_2026_sales', 'widget']);
    expect(suggestedTitle('Data tasks per state', TASKS_PER_STATE)).toBe('Tasks per state');
    expect(suggestedTitle('', TASKS_PER_STATE)).toBe('Tasks per state');
    expect(suggestedTitle('Open work', TASKS_PER_STATE)).toBe('Open work');
    expect([runParams(null, false), runParams([1], false), runParams({ a: 1, limit: 5 }, false)]).toEqual([{}, {}, { a: 1, limit: 5 }]);
    expect(savedWidgetOf({ fn: 'widgets/tasks_per_state', created: true })).toBe('widgets/tasks_per_state');
    expect(savedWidgetOf('nope')).toBeUndefined();
    expect(widgetsLive(undefined)).toBe(false);
    expect(widgetsLive({ systems: [WIDGETS_ON] })).toBe(true);
    expect(widgetsLive({ systems: [{ ...WIDGETS_ON, status: 'disconnected' }] })).toBe(false);
    expect(widgetsLive({ systems: [{ ...WIDGETS_ON, enabled: false }] })).toBe(false);
    expect(widgetsLive({ systems: [{ ...WIDGETS_ON, held: true }] })).toBe(false);
  });
});

/** A page's host that records the runs it was asked for and answers Save with the widget kept. */
function fakeHost() {
  const runs: { fn: string; args: Json }[] = [];
  const host: TableHost = {
    actions: () => Promise.resolve([]),
    read: () => Promise.resolve(Json.parse(BY_STATE)),
    quiet: true,
    run: (fn, args): Promise<RunOutcome> => { runs.push({ fn, args }); return Promise.resolve({ ok: true, output: { fn: 'widgets/tasks_per_state', version: 1, created: true } }); },
    exportCsv: () => Promise.resolve(),
  };
  return { host, runs };
}

/** The charts connected, the person having picked bars on the card (as in a chat). */
const BARS_PICKED: ResultsHost = { ...TEST_HOST, choice: () => ({ visual: 'category', style: 'bar' }) };

/** Mount a run's table result with the widgets system live or not. */
function card(value: ResultTable, live: boolean, fn: QualifiedName | undefined) {
  const fakes = fakeStores({ signedIn: true });
  fakes.stores.chat.capabilities.value.value = capabilities({ systems: live ? [WIDGETS_ON] : [] });
  const fake = fakeHost();
  const wrapper = mount(TableResult, {
    attachTo: document.body,
    props: { value: Json.parse(value), fn, args: { board: 'Home', offset: 0, limit: 50 }, title: 'Data tasks per state', viewKey: 'run_1' },
    global: { provide: { [STORES]: fakes.stores, [TABLE_HOST]: fake.host, [RESULTS_HOST]: BARS_PICKED } },
  });
  return { wrapper, runs: fake.runs, toasts: fakes.stores.toasts };
}

/** The 3-dot menu's items by value, once opened (it is drawn on the body). */
async function menuOf(wrapper: { get(selector: string): { trigger(event: string): Promise<void> } }): Promise<Map<string, HTMLButtonElement>> {
  await wrapper.get('[data-testid=widget-more]').trigger('click');
  await flushPromises();
  return new Map([...document.querySelectorAll<HTMLButtonElement>('[role=menuitem]')].map((item) => [item.dataset['value'] ?? '', item]));
}

describe('Save as widget on a result card', () => {
  it('shows on a fn\'s table while widgets is live, and saves the run\'s fn, values and the bars shown with their bindings', async () => {
    const { wrapper, runs, toasts } = card(BY_STATE, true, TASKS_PER_STATE);
    await flushPromises();
    expect(wrapper.get('[data-testid=result-view]').attributes('data-visual')).toBe('category');
    const menu = await menuOf(wrapper);
    expect(menu.get('save-widget')?.textContent).toContain('Save as widget');
    menu.get('save-widget')?.click();
    await flushPromises();
    const name = document.querySelector<HTMLInputElement>('[data-testid=save-widget-name] input');
    expect(name?.value).toBe('Tasks per state');
    document.querySelector<HTMLButtonElement>('[data-testid=save-widget-save]')?.click();
    await flushPromises();
    expect(runs).toHaveLength(1);
    expect(runs[0]?.fn).toBe('widgets/save_widget');
    expect(runs[0]?.args).toMatchObject({
      name: 'tasks_per_state',
      spec: {
        title: 'Tasks per state', source: 'hub/data.tasks_per_state',
        visuals: [{ visual: 'category', style: 'bar', bind: { x: ['state'], y: ['count'] } }, { visual: 'table', style: 'table', bind: {} }],
        args: { board: { show: 'control', default: { literal: 'Home' } } }, paging: { offset: 'offset', limit: 'limit' },
      },
    });
    expect(toasts.items.map((toast) => [toast.title, toast.action])).toEqual([['Widget saved', 'Open']]);
    expect(document.querySelector('[data-testid=save-widget-form]')).toBeNull();
    wrapper.unmount();
  });

  it('is not offered while widgets is not live, on a write\'s rows, or on rows no fn returned', async () => {
    for (const [value, live, fn] of [[BY_STATE, false, TASKS_PER_STATE], [WRITTEN, true, TASKS_PER_STATE], [BY_STATE, true, undefined]] as const) {
      const { wrapper } = card(value, live, fn);
      await flushPromises();
      const menu = await menuOf(wrapper);
      expect(menu.has('settings')).toBe(true);
      expect(menu.has('save-widget')).toBe(false);
      wrapper.unmount();
      document.body.innerHTML = '';
    }
  });
});
