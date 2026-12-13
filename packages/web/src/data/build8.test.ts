/**
 * Build 8, web: widgets (which visuals they offer and with which columns, row actions with their confirm and form, the
 * controls and refresh as new runs, Save as widget on a plain table), the Data pages (stored types, a type's records
 * with search, filters, sort and paging in the URL, a record opened with its history, saved, removed), version history
 * for any item, and one New chat on the chat's empty page.
 */
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryHistory } from 'vue-router';
import { Json, ResultTable, RunId, SystemName } from '@fnloom/core';
import { createAppRouter } from '../app/router.ts';
import App from '../app/App.vue';
import { STORES } from '../state/stores.ts';
import { failingCaller, fakeCaller, fakeStores } from '../test/fakes.ts';
import { run } from '../chat/test/fakes.ts';
import ItemHistory from '../components/versions/ItemHistory.vue';
import { ITEM_VERSIONS } from '../components/versions/versions.ts';
import { filterLabel, filtersOf, filtersParam, listColumn, recordIdOf, recordTableQuery, sortOf, sortParam, storageWords, typedFilter } from './logic/data.ts';
import RecordFilters from './components/RecordFilters.vue';
import { pickIn } from '../test/pickers.ts';
import ResultGrid from '../components/results/ResultGrid.vue';
import { NOTE_TYPE, SAMPLE_RECORD_TABLE, SAMPLE_TABLE, SAMPLE_WIDGET, sampleItemVersions } from './test/samples.ts';
import { collapsedByDefault } from '../chat/state/collapse.ts';
import { groupPieces } from '../chat/logic/groups.ts';

const NOTES = SystemName.parse('notes');

beforeEach(() => { document.body.innerHTML = ''; });
afterEach(() => { document.body.innerHTML = ''; });

describe('rows in the chat', () => {
  it('keeps a finished run that returned rows open and out of a group', () => {
    const id = RunId.parse('run_rows');
    expect(collapsedByDefault({ id, status: 'done', outcome: { status: 'done', result: Json.parse(SAMPLE_WIDGET) } })).toBe(false);
    expect(collapsedByDefault({ id, status: 'done', outcome: { status: 'done', result: 'ok' } })).toBe(true);
    const pieces = [{ kind: 'runs' as const, key: 'a', runs: [id] }, { kind: 'runs' as const, key: 'b', runs: [RunId.parse('run_b')] }];
    expect(groupPieces(pieces, true, () => 1).map((p) => p.kind)).toEqual(['group']);
    expect(groupPieces(pieces, true, () => 1, (piece) => piece.key === 'a').map((p) => p.kind)).toEqual(['runs', 'runs']);
  });
});

describe('the Data pages\' logic', () => {
  it('reads and writes sort and filters in the URL, and asks the hub with them', () => {
    expect(sortOf('-title')).toEqual({ field: 'title', dir: 'desc' });
    expect(sortParam({ field: 'words', dir: 'asc' })).toBe('words');
    const filters = [{ field: 'status', op: 'is' as const, value: 'open' }];
    expect(filtersOf(filtersParam(filters))).toEqual(filters);
    expect(filtersOf('not json')).toEqual([]);
    expect(filterLabel({ field: 'words', op: 'gt', value: 3 })).toBe('words > 3');
    expect(recordTableQuery(NOTE_TYPE, { q: ' plan ', sort: '-words', where: filtersParam(filters), view: 'category.bar' }, 50)).toEqual({
      type: NOTE_TYPE, search: 'plan', query: { filters, sort: [{ field: 'words', dir: 'desc' }] }, offset: 50, limit: 50,
    });
    expect(recordIdOf(SAMPLE_TABLE, SAMPLE_TABLE.rows[1] ?? [])).toBe('rec_note_2');
    expect(storageWords({ shape: 'table', owner: 'person', search: { text: ['title', 'body'], embed: true } })).toBe("Many records · each person's own · searched by title, body and meaning");
  });

  it('filters a list of texts by its values, typed with commas between them', async () => {
    const categories = { name: 'categories', kind: 'json' as const, nullable: false, type: { name: 'list', generic: { V: { name: 'text' } } } };
    const meta = { name: 'meta', kind: 'json' as const, nullable: true, type: { name: 'obj', props: {} } };
    expect([listColumn(categories), listColumn(meta)]).toEqual([true, false]);
    expect(typedFilter('categories', 'hasAll', ' home, money ,', false)).toEqual({ field: 'categories', op: 'hasAll', values: ['home', 'money'] });
    expect(filterLabel({ field: 'categories', op: 'hasAny', values: ['home', 'money'] })).toBe('categories has any of home, money');
    const wrapper = mount(RecordFilters, { props: { columns: [categories, meta], filters: [] }, attachTo: document.body });
    await wrapper.get('[data-testid="record-filter-add"]').trigger('click');
    // only the list is offered (an object column is not), and it starts on its own ways to compare
    expect(wrapper.find('[data-testid="record-filter-op"]').exists()).toBe(true);
    await wrapper.get('[data-testid="record-filter-value"] input').setValue('home');
    await wrapper.get('form').trigger('submit');
    expect(wrapper.emitted('change')?.[0]?.[0]).toEqual([{ field: 'categories', op: 'has', value: 'home' }]);
    wrapper.unmount();
  });
});

/** Mount the app, signed in, at a path. */
async function visit(path: string, prepare?: (fakes: ReturnType<typeof fakeStores>) => void) {
  const fakes = fakeStores({ signedIn: true });
  prepare?.(fakes);
  const router = createAppRouter(fakes.stores.session, createMemoryHistory());
  await router.push(path);
  await router.isReady();
  const app = mount(App, { attachTo: document.body, global: { plugins: [router], provide: { [STORES]: fakes.stores } } });
  await flushPromises();
  return { ...fakes, router, app };
}

describe('the Data pages', () => {
  it('lists stored types by system and opens one', async () => {
    const { app } = await visit('/data');
    const sets = app.findAll('[data-testid=data-set]');
    expect(sets.map((s) => s.attributes('data-type'))).toEqual(['notes/Note', 'notes/Settings', 'tasks/Task']);
    expect(app.text()).toContain('3 records');
    expect(sets[0]?.attributes('href')).toBe('/data/notes/Note');
    app.unmount();
  });

  it('sends an old /data/widgets link to the widgets system\'s page, keeping its search', async () => {
    const { app, router } = await visit('/data/widgets?q=notes');
    expect(router.currentRoute.value.fullPath).toBe('/s/widgets/saved?q=notes');
    // the Data page lists stored types only; the widgets are their system's page
    expect(app.find('[data-testid=data-view]').exists()).toBe(false);
    app.unmount();
  });

  it('shows a type\'s records from its URL, opens one with its history, and saves it with its version', async () => {
    const { app, data, router } = await visit('/data/notes/Note?q=trip&sort=-words');
    expect(data.recordTable.calls.at(-1)?.[0]).toMatchObject({ type: NOTE_TYPE, search: 'trip', query: { sort: [{ field: 'words', dir: 'desc' }] } });
    // records offer every fitting visual, so the switch is in Settings (the 3-dot menu), not a toggle
    expect(app.find('[data-testid=result-visuals]').exists()).toBe(false);
    await app.get('[data-testid=widget-more]').trigger('click');
    await flushPromises();
    document.body.querySelector<HTMLButtonElement>('[role=menuitem][data-value=settings]')?.click();
    await flushPromises();
    [...document.body.querySelectorAll<HTMLButtonElement>('[data-testid=result-settings-visuals] [role=radio]')].find((b) => b.textContent.trim() === 'Table')?.click();
    document.body.querySelector<HTMLButtonElement>('[data-testid=result-settings-done]')?.click();
    await vi.dynamicImportSettled();
    await flushPromises();
    expect(app.findAll('[data-testid=result-grid] tbody tr')).toHaveLength(3);
    // the row's menu leads with Open, then the type's actions
    await app.findAll('[data-testid=result-row-open]')[0]?.trigger('click');
    await flushPromises();
    document.body.querySelector<HTMLButtonElement>('[data-testid=widget-action-lead]')?.click();
    await flushPromises();
    expect(router.currentRoute.value.params['id']).toBe('rec_note_1');
    expect(router.currentRoute.value.query['q']).toBe('trip');
    const panel = document.body.querySelector('[data-testid=record-panel]');
    expect(panel?.getAttribute('data-record')).toBe('rec_note_1');
    expect(document.body.querySelectorAll('[data-testid=record-version]')).toHaveLength(1);
    // "Events about this": the events whose subject is the record, as the person may see them
    expect(data.eventSearch.calls.at(-1)?.[0]).toMatchObject({ subject: { kind: NOTE_TYPE, id: 'rec_note_1' } });
    expect([...document.body.querySelectorAll('[data-testid=record-event]')].map((row) => row.textContent)).toEqual([expect.stringContaining('Plan the trip was changed')]);
    document.body.querySelector<HTMLButtonElement>('[data-testid=record-edit]')?.click();
    await flushPromises();
    document.body.querySelector<HTMLFormElement>('[data-testid=record-panel] form')?.dispatchEvent(new Event('submit'));
    await flushPromises();
    expect(data.saveRecord.calls.at(-1)?.[0]).toMatchObject({ type: NOTE_TYPE, id: 'rec_note_1', expect: 1 });
    app.unmount();
  });

  it("shows a loading state, not 'No records yet', until the type's first page answers, then its records", async () => {
    let answer: (table: ResultTable) => void = () => undefined;
    const { app } = await visit('/data/tasks/Task', ({ data }) => {
      Object.assign(data, { recordTable: fakeCaller<'recordTable'>(() => new Promise<ResultTable>((resolve) => { answer = resolve; })) });
    });
    expect(app.find('.ui-skeleton-lines').exists()).toBe(true);
    expect(app.text()).not.toContain('No records yet');
    answer(SAMPLE_RECORD_TABLE);
    await flushPromises();
    expect(app.find('.ui-skeleton-lines').exists()).toBe(false);
    expect(app.find('[data-testid=records-widget]').exists()).toBe(true);
    expect(app.text()).not.toContain('No records yet');
    app.unmount();
  });

  it("says 'No records yet' only once the hub answers with none", async () => {
    const { app } = await visit('/data/tasks/Task', ({ data }) => {
      Object.assign(data, { recordTable: fakeCaller<'recordTable'>(() => Promise.resolve({ ...SAMPLE_RECORD_TABLE, rows: [], total: 0 })) });
    });
    expect(app.text()).toContain('No records yet');
    expect(app.find('[data-testid=records-widget]').exists()).toBe(false);
    app.unmount();
  });

  it('shows the problem with Retry, not an empty state, when the records fail to load', async () => {
    const { app } = await visit('/data/tasks/Task', ({ data }) => { Object.assign(data, { recordTable: failingCaller<'recordTable'>(new Error('hub down')) }); });
    expect(app.find('[data-testid=retry]').exists()).toBe(true);
    expect(app.text()).not.toContain('No records yet');
    expect(app.find('.ui-skeleton-lines').exists()).toBe(false);
    app.unmount();
  });

  it("doesn't call a type empty while a cleared search loads: a search's empty answer isn't the type's", async () => {
    const pending: Array<() => void> = [];
    const { app, router } = await visit('/data/notes/Note?q=nothing', ({ data }) => {
      Object.assign(data, {
        recordTable: fakeCaller<'recordTable'>((body) => (body.search === undefined
          ? new Promise<ResultTable>((resolve) => { pending.push(() => { resolve(SAMPLE_RECORD_TABLE); }); })
          : Promise.resolve({ ...SAMPLE_RECORD_TABLE, rows: [], total: 0 }))),
      });
    });
    expect(app.text()).not.toContain('No records yet');
    await router.push('/data/notes/Note');
    await flushPromises();
    expect(app.text()).not.toContain('No records yet');
    expect(app.find('.ui-skeleton-lines').exists()).toBe(true);
    for (const go of pending) { go(); }
    await flushPromises();
    expect(app.find('[data-testid=records-widget]').exists()).toBe(true);
    app.unmount();
  });

  it('draws the records in the widget view: the visual and the hub sort in the URL, cells edited in place, saved as hub/record_update runs after one confirm', async () => {
    const { app, data, router, chat } = await visit('/data/notes/Note?view=table');
    chat.api.run = fakeCaller<'run'>(({ run: id }) => Promise.resolve(run({ id, status: 'done', outcome: { status: 'done', result: 'ok' } })));
    await vi.dynamicImportSettled();
    await flushPromises();
    expect(app.find('[data-testid=records-widget] [data-testid=result-view]').attributes('data-visual')).toBe('table');
    // a header click sorts through the hub, by the URL
    await app.findAll('[data-testid=result-grid] th button')[3]?.trigger('click');
    await flushPromises();
    expect(router.currentRoute.value.query['sort']).toBe('words');
    expect(data.recordTable.calls.at(-1)?.[0]).toMatchObject({ query: { sort: [{ field: 'words', dir: 'asc' }] }, offset: 0 });
    await vi.dynamicImportSettled();
    await flushPromises();
    // two fields of one note staged (a number that isn't one is left out), then one confirm naming them
    const cell = (column: string) => app.findAll(`[data-testid=result-cell-edit][data-column=${column}]`)[0];
    await cell('title')?.setValue('Plan the walk');
    await cell('words')?.setValue('7');
    await app.findAll('[data-testid=result-cell-edit][data-column=words]')[1]?.setValue('seven');
    expect(app.get('[data-testid=record-edits-review]').text()).toBe('Save 2 changes');
    await app.get('[data-testid=record-edits-review]').trigger('click');
    await flushPromises();
    const lines = [...document.body.querySelectorAll('[data-testid=record-edit-line]')].map((line) => line.textContent);
    expect(lines).toEqual(['Plan the trip: title “Plan the trip” → “Plan the walk”, words 6 → 7']);
    document.body.querySelector<HTMLButtonElement>('[data-testid=record-edits-save]')?.click();
    await flushPromises();
    // the person's own run, outside any chat: no chat is made for the page
    expect(chat.api.createSession.calls).toEqual([]);
    expect(chat.api.startRun.calls.map((call) => [call[0].fn, call[0].args])).toEqual([['hub/record_update', { type: NOTE_TYPE, id: 'rec_note_1', set: { title: 'Plan the walk', words: 7 } }]]);
    expect(app.find('[data-testid=record-edits-review]').exists()).toBe(false);
    expect(app.get('[data-testid=widget-status]').text()).toBe('1 record saved.');
    expect(data.rowActions.calls.at(-1)?.[0]).toEqual({ types: [NOTE_TYPE] });
    app.unmount();
  });

  it('links a declared ref to the record it names, by its name, and edits it with a picker of what it names', async () => {
    const BOARD = 'tasks/Board';
    const table = ResultTable.parse({
      columns: [
        { name: 'title', kind: 'text', nullable: false, editable: true },
        { name: 'board', kind: 'text', nullable: true, editable: true, ref: BOARD },
        { name: 'labels', kind: 'json', nullable: true, editable: true, ref: 'tasks/Label', refMany: true },
        { name: 'owner', kind: 'text', nullable: true, editable: true, refHub: 'person' },
        { name: 'id', label: 'Record', kind: 'text', nullable: false, ref: NOTE_TYPE, key: true },
      ],
      rows: [['Plan the trip', 'rec_board_1', ['rec_label_1', 'rec_label_9'], 'act_ann', 'rec_note_1']],
      titles: { rec_board_1: 'Launch', rec_label_1: 'urgent', act_ann: 'Ann' },
      records: { type: NOTE_TYPE, id: 'id' }, offset: 0, limit: 50, truncated: false, sort: [],
    });
    const { app, chat, router } = await visit('/data/notes/Note?view=table', ({ data }) => {
      Object.assign(data, { recordTable: fakeCaller<'recordTable'>(() => Promise.resolve(table)) });
    });
    chat.api.run = fakeCaller<'run'>(({ run: id }) => Promise.resolve(run({ id, status: 'done', outcome: { status: 'done', result: 'ok' } })));
    await vi.dynamicImportSettled();
    await flushPromises();
    // each ref is drawn with a picker of what it names, holding its ids (a list ref holds them all)
    const chips = (column: string) => app.findAll(`[data-testid=result-cell-ref-${column}] [data-testid=picker-chip]`).map((chip) => chip.attributes('title'));
    // (a chip's hover is its hint once the picker has named it: a person's email)
    expect([chips('board'), chips('labels'), chips('owner')]).toEqual([['rec_board_1'], ['rec_label_1', 'rec_label_9'], ['ann@example.com']]);
    // another person picked is staged as the one id, named in the confirm by the names the table has
    await pickIn(app.get('[data-testid=result-cell-ref-owner]').element, 'Bob');
    expect(app.get('[data-testid=record-edits-review]').text()).toBe('Save 1 change');
    await app.get('[data-testid=record-edits-review]').trigger('click');
    await flushPromises();
    expect([...document.body.querySelectorAll('[data-testid=record-edit-line]')].map((line) => line.textContent)).toEqual(['Plan the trip: owner Ann → act_bob']);
    document.body.querySelector<HTMLButtonElement>('[data-testid=record-edits-save]')?.click();
    await flushPromises();
    expect(chat.api.startRun.calls.map((call) => [call[0].fn, call[0].args])).toEqual([['hub/record_update', { type: NOTE_TYPE, id: 'rec_note_1', set: { owner: 'act_bob' } }]]);
    app.unmount();

    // where the table isn't edited in place (a chat's result), a ref cell names what it names and links to its record
    const shown = mount(ResultGrid, { props: { table, title: 'Notes' }, global: { plugins: [router] } });
    const links = shown.findAll('[data-testid=result-ref-link]');
    expect(links.map((link) => [link.text(), link.attributes('href')])).toEqual([
      ['Launch', '/data/tasks/Board/rec_board_1'], ['urgent', '/data/tasks/Label/rec_label_1'], ['rec_label_9', '/data/tasks/Label/rec_label_9'],
    ]);
    // a person is named, with nothing to open
    expect(shown.findAll('[data-testid=result-ref-name]').map((name) => name.text())).toEqual(['Ann']);
    await links[0]?.trigger('click');
    await flushPromises();
    expect(router.currentRoute.value.path).toBe('/data/tasks/Board/rec_board_1');
    shown.unmount();
  });

  it("offers a record row its type's actions beside Open, and runs one as the person's run", async () => {
    const { app, chat, router } = await visit('/data/notes/Note?view=table');
    chat.api.run = fakeCaller<'run'>(({ run: id }) => Promise.resolve(run({ id, status: 'done', outcome: { status: 'done', result: 'ok' } })));
    await vi.dynamicImportSettled();
    await flushPromises();
    await app.findAll('[data-testid=result-row-open]')[0]?.trigger('click');
    await flushPromises();
    const choices = () => [...document.body.querySelectorAll<HTMLButtonElement>('[data-testid=widget-action-lead], [data-testid=widget-action-choice]')];
    expect(choices().map((c) => c.textContent.trim())).toEqual(['Open', expect.stringContaining('Archive'), expect.stringContaining('Rename')]);
    choices()[1]?.click();
    await flushPromises();
    document.body.querySelector<HTMLButtonElement>('[data-testid=widget-action-run]')?.click();
    await flushPromises();
    expect(chat.api.startRun.calls.map((call) => call[0].fn)).toEqual(['notes/Note.archive']);
    expect(chat.api.createSession.calls).toEqual([]);
    await app.findAll('[data-testid=result-row-open]')[0]?.trigger('click');
    await flushPromises();
    choices()[0]?.click();
    await flushPromises();
    expect(router.currentRoute.value.path).toBe('/data/notes/Note/rec_note_1');
    app.unmount();
  });

});

describe('item history', () => {
  it('loads an item\'s versions when opened and shows one version\'s declaration', async () => {
    const asked: unknown[] = [];
    const source = (query: { system: string; section: string; name: string }) => { asked.push(query); return Promise.resolve({ items: sampleItemVersions(query.system, query.section, query.name) }); };
    const wrapper = mount(ItemHistory, { props: { item: { system: NOTES, section: 'kinds', name: 'notes/memo' } }, global: { provide: { [ITEM_VERSIONS]: source } } });
    expect(asked).toHaveLength(0);
    await wrapper.get('[data-testid=item-history-toggle]').trigger('click');
    await flushPromises();
    expect(asked).toEqual([{ system: 'notes', section: 'kinds', name: 'notes/memo', limit: 20 }]);
    const versions = wrapper.findAll('[data-testid=item-version]');
    expect(versions.map((v) => v.text())).toEqual([expect.stringContaining('#3'), expect.stringContaining('#2'), expect.stringContaining('#1')]);
    expect(versions[0]?.text()).toContain('Added while running');
    await versions[0]?.trigger('click');
    expect(wrapper.text()).toContain('"version": 3');
  });

  it('draws nothing where no history is provided', () => {
    expect(mount(ItemHistory, { props: { item: { system: NOTES, section: 'fns', name: 'notes/find' } } }).html()).toBe('<!--v-if-->');
  });
});
