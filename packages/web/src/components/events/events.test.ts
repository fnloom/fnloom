/**
 * The event pages: the logic (a payload as table rows with outside text marked, the filters as the log's query, the
 * live tail's buffer and filter, where a subject leads, the catalog's filters, a record's events), the log (history
 * and the live tail, paused and resumed, narrowed by a filter), one event (its cause chain, someone's personal event
 * withheld until "Show details"), the admin nav's Events group, and a run started by a hook.
 */
import { type ActorId, EventId, QualifiedName, SystemName, HOOK_KIND, type EventDetail, type EventLogItem, type EventView } from '@fnloom/core';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMemoryHistory, createRouter } from 'vue-router';
import { adminNavGroups } from '../../admin/logic/nav.ts';
import { ROUTES } from '../../app/routes.ts';
import { hookstartOf } from '../../runs/logic.ts';
import { STORES } from '../../state/stores.ts';
import { fakeCaller, fakeStores } from '../../test/fakes.ts';
import { EVENTS_API, type EventsApi } from './api.ts';
import EventDetailView from './EventDetailView.vue';
import EventFeed from './EventFeed.vue';
import { catalogShows, logQuery, NO_FILTERS, passes, payloadRows, recordEventNames, subjectTarget, TAIL_KEEP, withTailItem } from './logic.ts';

beforeEach(() => { document.body.innerHTML = ''; });
afterEach(() => { document.body.innerHTML = ''; });

const item = (n: number, over: Partial<EventLogItem> = {}): EventLogItem => ({
  id: EventId.parse(`evt_t${String(n).padStart(4, '0')}`), seq: n, name: QualifiedName.parse('tasks/task.state_changed'), system: SystemName.parse('tasks'), at: 1_765_000_000_000 + n * 1_000,
  title: `Task ${String(n)} went to done`, depth: 0, sensitivity: 'normal', ...over,
});

describe('the event pages\' logic', () => {
  it('shows a payload in its type\'s order, then any other field, with outside text marked', () => {
    const type = { name: 'obj', props: { subject: { type: { name: 'text' }, docs: 'Its subject.' }, from: { type: { name: 'text' } } } };
    expect(payloadRows({ from: 'boss@example.com', subject: 'Numbers', extra: { a: 1 } }, ['subject'], type)).toEqual([
      { field: 'subject', value: 'Numbers', untrusted: true, docs: 'Its subject.', nested: false },
      { field: 'from', value: 'boss@example.com', untrusted: false, docs: '', nested: false },
      { field: 'extra', value: '{\n  "a": 1\n}', untrusted: false, docs: '', nested: true },
    ]);
  });

  it('asks the log with only the filters given, and filters the tail the same way', () => {
    expect(logQuery({ ...NO_FILTERS, event: ' tasks/* ', text: 'done' }, 40)).toEqual({ events: ['tasks/*'], text: 'done', before: 40, limit: 50 });
    expect(passes(item(1), { ...NO_FILTERS, event: 'tasks/*' })).toBe(true);
    expect(passes(item(1), { ...NO_FILTERS, event: 'hub/run.settled' })).toBe(false);
    expect(passes(item(1), { ...NO_FILTERS, subject: { kind: 'tasks/Task', id: 'rec_1' } })).toBe(false);
    expect(passes(item(1, { family: 'mail.received', name: QualifiedName.parse('gmail/mail.received') }), { ...NO_FILTERS, event: '*/mail.received' })).toBe(true);
  });

  it('keeps the tail newest first, without repeats, at most a page of it', () => {
    let tail: EventLogItem[] = [];
    for (let n = 1; n <= TAIL_KEEP + 5; n += 1) { tail = withTailItem(tail, item(n)); }
    expect(tail).toHaveLength(TAIL_KEEP);
    expect(tail[0]?.seq).toBe(TAIL_KEEP + 5);
    expect(withTailItem(tail, item(TAIL_KEEP + 5))).toHaveLength(TAIL_KEEP);
  });

  it('leads a subject to its record, run or chat, and names a type\'s record events', () => {
    expect(subjectTarget({ kind: 'tasks/Task', id: 'rec_1' })).toEqual({ kind: 'record', type: 'tasks/Task', id: 'rec_1' });
    expect(subjectTarget({ kind: 'run', id: 'run_1' })).toEqual({ kind: 'run', id: 'run_1' });
    expect(subjectTarget({ kind: 'connection', id: 'cnx_1' })).toEqual({ kind: 'none' });
    expect(recordEventNames('notes/Note')).toEqual(['notes/Note.created', 'notes/Note.updated', 'notes/Note.removed']);
  });

  it('filters the catalog by its chips and words', () => {
    const row = { name: QualifiedName.parse('gmail/mail.received'), enabled: true, dropped: 2, heardBy: [], decl: { description: 'A mail arrived.', sensitivity: 'personal' as const } };
    expect(catalogShows(row, 'personal', '')).toBe(true);
    expect(catalogShows(row, 'dropped', 'mail')).toBe(true);
    expect(catalogShows(row, 'heard', '')).toBe(false);
    expect(catalogShows(row, 'off', '')).toBe(false);
  });

  it('puts Events between Activity and Hub MCP in the admin nav', () => {
    const groups = adminNavGroups({ name: ROUTES.adminEventLog });
    const ids = groups.map((group) => group.id);
    expect(ids.indexOf('events')).toBe(ids.indexOf('activity') + 1);
    const events = groups.find((group) => group.id === 'events');
    expect(events?.entries.map((entry) => entry.label)).toEqual(['Catalog', 'Log', 'Listeners', 'Webhooks', 'Settings']);
    expect(events?.active).toBe(true);
  });

  it('reads a run started by a hook: which hook, on which event', () => {
    expect(hookstartOf({ fn: QualifiedName.parse('hooks/notify_done'), kind: QualifiedName.parse(HOOK_KIND), args: { event: 'evt_1' } })).toEqual({ hook: 'hooks/notify_done', event: 'evt_1' });
    expect(hookstartOf({ fn: QualifiedName.parse('tasks/create'), kind: 'native', args: { event: 'evt_1' } })).toBeUndefined();
  });
});

/** The events callers on fakes, with a tail the test pushes into. */
function fakeEvents(detail?: (details: boolean) => EventDetail) {
  const listeners = new Set<(item: EventLogItem) => void>();
  const unused = () => Promise.reject(new Error('not in this test'));
  const api = {
    eventLog: fakeCaller<'eventLog'>(() => Promise.resolve({ items: [item(2), item(1)], next: 1 })),
    eventGet: fakeCaller<'eventGet'>(({ details }) => (detail === undefined ? unused() : Promise.resolve(detail(details === true)))),
    eventSearch: fakeCaller<'eventSearch'>(() => Promise.resolve({ items: [] })),
    eventTypes: fakeCaller<'eventTypes'>(() => Promise.resolve([])),
    hookRules: fakeCaller<'hookRules'>(unused),
    tail: (_user: ActorId, listener: (item: EventLogItem) => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    eventCatalog: fakeCaller<'eventCatalog'>(unused), setEventSettings: fakeCaller<'setEventSettings'>(unused), setSystemEvents: fakeCaller<'setSystemEvents'>(unused),
    eventCounts: fakeCaller<'eventCounts'>(unused), eventConsumers: fakeCaller<'eventConsumers'>(unused), setConsumerPersonal: fakeCaller<'setConsumerPersonal'>(unused),
    eventsSettings: fakeCaller<'eventsSettings'>(unused), setEventsSettings: fakeCaller<'setEventsSettings'>(unused), systemFns: fakeCaller<'systemFns'>(unused),
    webhookRules: fakeCaller<'webhookRules'>(unused), webhookList: fakeCaller<'webhookList'>(unused), webhookCreate: fakeCaller<'webhookCreate'>(unused),
    webhookUpdate: fakeCaller<'webhookUpdate'>(unused), webhookRotate: fakeCaller<'webhookRotate'>(unused), webhookDelete: fakeCaller<'webhookDelete'>(unused),
  };
  const typed: EventsApi = api;
  return { api, typed, push: (one: EventLogItem) => { for (const listener of listeners) { listener(one); } }, listening: () => listeners.size };
}

function mountWith<P extends object>(component: Parameters<typeof mount>[0], props: P, api: EventsApi) {
  const fakes = fakeStores({ signedIn: true });
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/:any(.*)*', component: { template: '<div />' } }] });
  return mount(component, { attachTo: document.body, props, global: { plugins: [router], provide: { [STORES]: fakes.stores, [EVENTS_API]: api } } });
}

describe('the log', () => {
  it('shows the history, then puts what the tail hears on top; paused, it holds them until resumed', async () => {
    const events = fakeEvents();
    const feed = mountWith(EventFeed, { eventTo: (id: string) => `/event/${id}` }, events.typed);
    await flushPromises();
    expect(feed.findAll('[data-testid=event-row]').map((row) => row.attributes('href'))).toEqual(['/event/evt_t0002', '/event/evt_t0001']);
    expect(events.listening()).toBe(1);
    events.push(item(3));
    await flushPromises();
    expect(feed.findAll('[data-testid=event-row]')[0]?.text()).toContain('Task 3');
    await feed.find('[data-testid=event-tail-toggle]').trigger('click');
    events.push(item(4));
    await flushPromises();
    expect(feed.find('[data-testid=event-tail-paused]').text()).toContain('1 new');
    expect(feed.text()).not.toContain('Task 4');
    await feed.find('[data-testid=event-tail-toggle]').trigger('click');
    await flushPromises();
    expect(feed.findAll('[data-testid=event-row]')[0]?.text()).toContain('Task 4');
    // a tail event the filter leaves out isn't shown
    await feed.find('[data-testid=event-filter-event] input').setValue('hub/*');
    events.push(item(5));
    await flushPromises();
    expect(feed.text()).not.toContain('Task 5');
    feed.unmount();
    expect(events.listening()).toBe(0);
  });
});

describe('one event', () => {
  const event: EventView = { ...item(7, { name: QualifiedName.parse('gmail/mail.received'), title: 'Mail from boss', sensitivity: 'personal', depth: 1, cause: EventId.parse('evt_t0006'), causeHook: QualifiedName.parse('hooks/boss') }), payload: { from: 'boss@example.com', subject: 'Numbers' } };
  const detail = (details: boolean): EventDetail => ({
    event: details ? event : { ...event, payload: undefined }, ...(details ? {} : { withheld: true as const }), untrusted: ['subject'],
    cause: item(6), caused: [item(8, { title: 'boss notice sent', depth: 2 })],
  });

  it('withholds someone\'s personal payload until "Show details", and shows its cause chain both ways', async () => {
    const events = fakeEvents(detail);
    const view = mountWith(EventDetailView, { id: 'evt_t0007', eventTo: (id: string) => `/event/${id}`, admin: true }, events.typed);
    await flushPromises();
    expect(view.find('[data-testid=event-withheld]').exists()).toBe(true);
    expect(view.find('[data-testid=event-payload]').exists()).toBe(false);
    expect(view.find('[data-testid=event-chain]').text()).toContain('hooks/boss');
    expect(view.find('[data-testid=event-caused]').text()).toContain('boss notice sent');
    await view.find('[data-testid=event-show-details]').trigger('click');
    await flushPromises();
    expect(events.api.eventGet.calls.at(-1)?.[0]).toEqual({ id: 'evt_t0007', details: true });
    expect(view.find('[data-testid=event-payload]').text()).toContain('Outside text');
  });
});
