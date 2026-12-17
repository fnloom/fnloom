/**
 * Context as questions on the context pages: the filters and who may do what (pure), the status filter alone, and the
 * pages mounted in the app on the Review samples: the list's filters and markers, selecting and acting in bulk (an
 * admin, and a member on their own memories), each Review kind's actions, the setting for new context, and an item's
 * question, metadata and status history.
 */
import { IDS, type ContextRecord } from '@fnloom/core';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMemoryHistory } from 'vue-router';
import App from '../app/App.vue';
import { createAppRouter } from '../app/router.ts';
import { STORES } from '../state/stores.ts';
import { fakeStores } from '../test/fakes.ts';
import StatusFilter from './components/StatusFilter.vue';
import {
  actionDoneText, bulkActions, fieldIs, markersOf, mayAct, pastDue, selectable, sortsByModified, statusTitle, withFieldIs, type Acting,
} from './logic/review.ts';
import { contextRecord, fakeContext, reviewGraph, T_CONTEXT } from './test/fakes.ts';

const ADMIN: Acting = { admin: true, me: 'act_ada' };
const MEMBER: Acting = { admin: false, me: 'act_ada' };

describe('context as questions, the pure parts', () => {
  it('reads and writes one status or asker filter in the list query, leaving the rest', () => {
    const query = { text: 'release', filters: [{ field: 'origin', op: 'is' as const, value: 'system' }] };
    const narrowed = withFieldIs(query, 'status', 'hidden');
    expect(narrowed).toEqual({ text: 'release', filters: [{ field: 'origin', op: 'is', value: 'system' }, { field: 'status', op: 'is', value: 'hidden' }] });
    expect(fieldIs(narrowed, 'status')).toBe('hidden');
    expect(fieldIs(withFieldIs(narrowed, 'status', 'active'), 'status')).toBe('active');
    expect(withFieldIs(withFieldIs({}, 'status', 'hidden'), 'status', undefined)).toEqual({});
    // a filter the chips can't show (status in two values) reads as none chosen
    expect(fieldIs({ filters: [{ field: 'status', op: 'in', values: ['hidden', 'active'] }] }, 'status')).toBeUndefined();
    expect(sortsByModified({ sort: [{ field: 'lastModified', dir: 'desc' }] })).toBe(true);
    expect(sortsByModified({})).toBe(false);
  });

  it('lets an admin act on any item its status allows, and anyone else hide and restore only their own memories', () => {
    const records = reviewGraph().records;
    const of = (key: string): ContextRecord => records.find((record) => record.name === key) ?? contextRecord(key);
    const memory = of('memory/ui-tests-port-c3');
    const approval = of('calendar/meeting-rooms');
    const removal = of('fs/old-sandbox');
    expect(mayAct(approval, 'approve', ADMIN)).toBe(true);
    expect(mayAct(approval, 'restore', ADMIN)).toBe(false);
    expect(mayAct(approval, 'approve', MEMBER)).toBe(false);
    expect(mayAct(memory, 'hide', MEMBER)).toBe(true);
    expect(mayAct(memory, 'hide', { admin: false, me: 'act_bob' })).toBe(false);
    expect(selectable(memory, MEMBER)).toBe(true);
    expect(selectable(approval, MEMBER)).toBe(false);
    expect(bulkActions([approval, removal], ADMIN).map((action) => [action.action, action.names])).toEqual([
      ['approve', ['calendar/meeting-rooms']], ['hide', ['calendar/meeting-rooms', 'fs/old-sandbox']], ['restore', ['fs/old-sandbox']], ['confirm_removal', ['fs/old-sandbox']],
    ]);
    expect(bulkActions([memory, approval], MEMBER).map((action) => action.action)).toEqual(['hide']);
    expect(actionDoneText('approve', 3, 0)).toBe('Approved 3');
    expect(actionDoneText('hide', 1, 2)).toBe('Hidden 1 · 2 left as they were');
  });

  it('marks duplicates, contradictions, stale metadata and splits, and says why an item has its status', () => {
    const records = reviewGraph().records;
    const of = (key: string): ContextRecord => records.find((record) => record.name === key) ?? contextRecord(key);
    expect(markersOf(of('fs/release-steps')).map((marker) => marker.key)).toEqual(['duplicate']);
    expect(markersOf(of('fs/release-steps'))[0]?.title).toContain('93% alike');
    expect(markersOf(of('resource/testing-md-41')).map((marker) => marker.key)).toEqual(['contradiction']);
    expect(markersOf({ ...of('fs/old-sandbox'), metadataStale: true }).map((marker) => marker.label)).toEqual(['Metadata out of date']);
    expect(markersOf(of('resource/handbook-77')).map((marker) => marker.label)).toEqual(['Split into 2']);
    expect(markersOf(of('resource/handbook-77-holidays')).map((marker) => marker.label)).toEqual(['Split out']);
    expect(statusTitle(of('fs/legacy-paths'))).toBe('Out of date since the folders were renamed.');
    expect(statusTitle(contextRecord('fs/a', { status: 'pending_approval' }))).toContain('until an admin approves it');
    expect(pastDue(T_CONTEXT - 1, T_CONTEXT)).toBe(true);
    expect(pastDue(T_CONTEXT + 1, T_CONTEXT)).toBe(false);
    expect(pastDue(undefined, T_CONTEXT)).toBe(false);
  });
});

describe('the status filter', () => {
  it('shows each status with its count, writes the choice into the query, and filters by who asked', async () => {
    const counts = new Map([['active', 7], ['hidden', 2], ['pending_approval', 3]]);
    const wrapper = mount(StatusFilter, { props: { modelValue: {}, statusCounts: counts, askerCounts: new Map([['person', 4]]) } });
    const chips = wrapper.findAll('[data-testid="status-chip"]');
    expect(chips.map((chip) => chip.text())).toEqual(['All12', 'Active7', 'Hidden2', 'Not applicable0', 'Waiting for approval3', 'Waiting for removal0', 'Staged by a plan0']);
    expect(chips[0]?.attributes('aria-pressed')).toBe('true');
    await chips[4]?.trigger('click');
    expect(wrapper.emitted('update:modelValue')?.at(-1)?.[0]).toEqual({ filters: [{ field: 'status', op: 'is', value: 'pending_approval' }] });
    await wrapper.setProps({ modelValue: { filters: [{ field: 'status', op: 'is', value: 'pending_approval' }] } });
    expect(wrapper.findAll('[data-testid="status-chip"]')[4]?.attributes('aria-pressed')).toBe('true');
    const select = wrapper.get('[data-testid="asker-filter"] select');
    expect(select.findAll('option').map((option) => option.text())).toContain('Asked by a person (4)');
    await select.setValue('person');
    expect(wrapper.emitted('update:modelValue')?.at(-1)?.[0]).toEqual({ filters: [{ field: 'status', op: 'is', value: 'pending_approval' }, { field: 'askedBy', op: 'is', value: 'person' }] });
    wrapper.unmount();
  });
});

describe('the context pages, context as questions', () => {
  function screen(width: number): void {
    const happyDOM: unknown = Reflect.get(window, 'happyDOM');
    const setViewport: unknown = typeof happyDOM === 'object' && happyDOM !== null ? Reflect.get(happyDOM, 'setViewport') : undefined;
    if (typeof setViewport === 'function') { Reflect.apply(setViewport, happyDOM, [{ width, height: 900 }]); }
  }
  const mounted: { unmount: () => void }[] = [];
  async function start(path: string, options: { width?: number; member?: boolean } = {}) {
    screen(options.width ?? 1440);
    const context = fakeContext(reviewGraph(), { actor: IDS.actor.parse('act_ada'), admin: options.member !== true });
    const fakes = fakeStores({ signedIn: true, context, member: options.member === true });
    const r = createAppRouter(fakes.stores.session, createMemoryHistory());
    await r.push(path);
    await r.isReady();
    const app = mount(App, { attachTo: document.body, global: { plugins: [r], provide: { [STORES]: fakes.stores } } });
    mounted.push(app);
    await flushPromises();
    return { ...fakes, context, router: r, app };
  }
  const rows = (app: Awaited<ReturnType<typeof start>>['app']) => app.findAll('[data-testid="context-row"]').map((row) => row.attributes('data-context'));
  const click = async (selector: string): Promise<void> => {
    const found = document.querySelector<HTMLElement>(selector);
    if (found === null) { throw new Error(`nothing matches ${selector}`); }
    found.click();
    await flushPromises();
    await flushPromises();
  };
  beforeEach(() => { document.body.innerHTML = ''; });
  afterEach(() => { for (const app of mounted.splice(0)) { app.unmount(); } screen(1440); });

  it('filters by status with counts, shows questions, status reasons and markers, and sorts by last modified', async () => {
    const { app, router: r, context } = await start('/context');
    const chip = (status: string) => app.get(`[data-testid="status-chip"][data-status="${status}"]`);
    expect(chip('pending_approval').text()).toBe('Waiting for approval2');
    expect(chip('hidden').text()).toBe('Hidden2');
    await chip('pending_approval').trigger('click');
    await flushPromises();
    expect(String(r.currentRoute.value.query['q'])).toContain('status:pending_approval');
    expect(context.api.list.calls.at(-1)?.[0]).toMatchObject({ query: { filters: [{ field: 'status', op: 'is', value: 'pending_approval' }] } });
    expect(rows(app)).toEqual(['calendar/meeting-rooms', 'resource/onboarding-2b']);
    const first = app.get('[data-testid="context-row"][data-context="calendar/meeting-rooms"]');
    expect(first.get('[data-testid="context-question"]').text()).toBe('Which meeting rooms can be booked?');
    expect(first.get('[data-testid="context-status"]').attributes('title')).toBe('New from calendar 1.2.0.');
    expect(first.get('[data-testid="context-reason"]').text()).toBe('New from calendar 1.2.0.');
    await r.push('/context?q=sort:-lastModified');
    await flushPromises();
    expect(context.api.list.calls.at(-1)?.[0]).toMatchObject({ query: { sort: [{ field: 'lastModified', dir: 'desc' }] } });
    expect(app.get('[data-context="fs/release-steps"] [data-testid="context-when"]').attributes('title')).toContain('Last modified');
    const markers = (key: string) => app.findAll(`[data-context="${key}"] [data-testid="context-marker"]`).map((marker) => marker.attributes('data-marker'));
    expect(markers('fs/release-steps')).toEqual(['duplicate']);
    expect(markers('memory/ui-tests-port-c3')).toEqual(['contradiction']);
    expect(markers('fs/old-sandbox')).toEqual(['stale']);
    expect(markers('resource/handbook-77')).toEqual(['split']);
    // the asker filter
    await app.get('[data-testid="asker-filter"] select').setValue('research');
    await flushPromises();
    expect(rows(app)).toEqual(['resource/onboarding-2b']);
  });

  it('an admin selects items and approves them in bulk with a reason; confirming a removal asks first', async () => {
    const { app, context } = await start('/context?q=status:pending_approval');
    expect(app.find('[data-testid="context-bulk"]').exists()).toBe(false);
    await app.get('[data-testid="context-select-all"]').trigger('change');
    await flushPromises();
    expect(app.get('[data-testid="context-bulk-count"]').text()).toBe('2 selected');
    expect(app.findAll('[data-testid="context-bulk-action"]').map((button) => button.text())).toEqual(['Approve 2', 'Hide 2']);
    await app.get('[data-testid="context-bulk-reason"] input').setValue('Checked by Ada.');
    await app.get('[data-testid="context-bulk-action"][data-action="approve"]').trigger('click');
    await flushPromises();
    await flushPromises();
    expect(context.api.setStatus.calls.at(-1)?.[0]).toEqual({ names: ['calendar/meeting-rooms', 'resource/onboarding-2b'], action: 'approve', reason: 'Checked by Ada.' });
    expect(context.state.records.find((record) => record.name === 'calendar/meeting-rooms')?.status).toBe('active');
    expect(app.find('[data-testid="context-bulk"]').exists()).toBe(false);
    expect(document.body.textContent).toContain('Approved 2');
    // a removal is for good, so it asks
    await app.get('[data-testid="status-chip"][data-status="pending_removal"]').trigger('click');
    await flushPromises();
    await app.get('[data-testid="context-select"][data-context="fs/old-sandbox"]').trigger('change');
    await flushPromises();
    await app.get('[data-testid="context-bulk-action"][data-action="confirm_removal"]').trigger('click');
    await flushPromises();
    expect(context.api.setStatus.calls.at(-1)?.[0]?.action).toBe('approve');
    await click('[data-testid="confirm"]');
    expect(context.api.setStatus.calls.at(-1)?.[0]).toEqual({ names: ['fs/old-sandbox'], action: 'confirm_removal' });
    expect(context.state.records.some((record) => record.name === 'fs/old-sandbox')).toBe(false);
  });

  it('a member selects only their own memories, may only hide and restore them, and has Review without the setting', async () => {
    const { app, context, router: r } = await start('/context?tab=review', { member: true });
    // Review is everyone's (the hub scopes it to what each decides); the setting for new context is admins'
    expect(app.findAll('[role="tab"]').map((tab) => tab.text().replace(/\d+$/, ''))).toEqual(['Items', 'Search', 'Review', 'All sources']);
    expect(app.find('[data-testid="context-review"]').exists()).toBe(true);
    expect(app.find('[data-testid="new-context-setting"]').exists()).toBe(false);
    expect(context.api.review.calls.length).toBeGreaterThan(0);
    await r.push('/context');
    await flushPromises();
    const boxes = app.findAll('[data-testid="context-select"]').map((box) => box.attributes('data-context'));
    expect(boxes).toEqual(expect.arrayContaining(['memory/ui-tests-port-c3', 'hub/plan-db-sqlite', 'memory/likes-tabs-ab12']));
    expect(boxes).not.toContain('fs/guide');
    await app.get('[data-testid="context-select"][data-context="memory/ui-tests-port-c3"]').trigger('change');
    await flushPromises();
    expect(app.findAll('[data-testid="context-bulk-action"]').map((button) => button.attributes('data-action'))).toEqual(['hide']);
    await app.get('[data-testid="context-bulk-action"]').trigger('click');
    await flushPromises();
    await flushPromises();
    expect(context.api.setStatus.calls.at(-1)?.[0]).toEqual({ names: ['memory/ui-tests-port-c3'], action: 'hide' });
  });

  it('the Review tab counts its entries in the tab bar and does each duplicate action', async () => {
    const { app, context } = await start('/context?tab=review');
    // 5 entries to review and 3 proposals waiting (`test/owners.ts`)
    expect(app.get('[role="tab"][aria-selected="true"]').text()).toBe('Review8');
    expect(app.findAll('[data-testid="review-entry"][data-kind="contradiction"]')).toHaveLength(1);
    const sections = app.findAll('[data-testid="review-section"]').map((section) => section.attributes('data-kind'));
    expect(sections).toEqual(['duplicate', 'contradiction', 'pending_approval', 'pending_removal']);
    const duplicate = app.get('[data-testid="review-entry"][data-kind="duplicate"]');
    expect(duplicate.findAll('[data-testid="review-item"]').map((item) => item.attributes('data-context'))).toEqual(['fs/release-steps', 'resource/release-checklist-9f']);
    expect(duplicate.get('[data-testid="review-reason"]').text()).toContain('93% alike.');
    expect(duplicate.get('[data-testid="review-reason"]').text()).toContain('same tag-and-publish steps');
    // merge, keeping the older one this time
    await duplicate.get('[data-testid="review-merge"]').trigger('click');
    await flushPromises();
    await click('[data-testid="merge-choice"][data-keep="item"] input');
    await click('[data-testid="merge-save"]');
    expect(context.api.merge.calls.at(-1)?.[0]).toEqual({ keep: 'fs/release-steps', drop: 'resource/release-checklist-9f' });
    expect(context.state.records.find((record) => record.name === 'resource/release-checklist-9f')?.status).toBe('hidden');
    expect(app.find('[data-testid="review-entry"][data-kind="duplicate"]').exists()).toBe(false);
    expect(app.get('[role="tab"][aria-selected="true"]').text()).toBe('Review7');
  });

  it('Review clears a duplicate flag, hides the older, and approves, keeps and removes', async () => {
    const { app, context } = await start('/context?tab=review');
    const entry = (kind: string) => app.get(`[data-testid="review-entry"][data-kind="${kind}"]`);
    await entry('duplicate').get('[data-testid="review-not-duplicate"]').trigger('click');
    await flushPromises();
    await flushPromises();
    expect(context.api.notDuplicate.calls.at(-1)?.[0]).toEqual({ name: 'fs/release-steps', of: 'resource/release-checklist-9f' });
    expect(context.state.records.find((record) => record.name === 'fs/release-steps')?.notDuplicates).toEqual(['resource/release-checklist-9f']);
    // a contradiction: both sides, each with Hide
    const contradiction = app.findAll('[data-testid="review-entry"][data-kind="contradiction"]')[0];
    expect(contradiction?.findAll('[data-testid="review-item"]')).toHaveLength(2);
    expect(contradiction?.get('[data-testid="review-reason"]').text()).toContain('port 4310');
    await contradiction?.get('[data-testid="review-hide-other"]').trigger('click');
    await flushPromises();
    await flushPromises();
    expect(context.api.setStatus.calls.at(-1)?.[0]).toMatchObject({ action: 'hide' });
    expect(context.api.setStatus.calls.at(-1)?.[0]?.reason).toContain('Contradicted');
    // waiting for approval
    await app.get('[data-testid="review-entry"][data-kind="pending_approval"] [data-testid="review-approve"]').trigger('click');
    await flushPromises();
    await flushPromises();
    expect(context.api.setStatus.calls.at(-1)?.[0]).toMatchObject({ action: 'approve' });
    // waiting for removal: why, then keep
    const removal = entry('pending_removal');
    expect(removal.get('[data-testid="review-reason"]').text()).toContain('fs 0.9.0 no longer declares it.');
    await removal.get('[data-testid="review-keep"]').trigger('click');
    await flushPromises();
    await flushPromises();
    expect(context.api.setStatus.calls.at(-1)?.[0]).toEqual({ names: ['fs/old-sandbox'], action: 'restore', reason: 'Kept after its source dropped it.' });
    expect(context.state.records.find((record) => record.name === 'fs/old-sandbox')?.status).toBe('active');
  });

  it('Review hides the older duplicate, and confirms a removal after asking', async () => {
    const { app, context } = await start('/context?tab=review');
    await app.get('[data-testid="review-entry"][data-kind="duplicate"] [data-testid="review-hide-older"]').trigger('click');
    await flushPromises();
    await flushPromises();
    expect(context.api.setStatus.calls.at(-1)?.[0]).toEqual({ names: ['fs/release-steps'], action: 'hide', reason: 'Repeats resource/release-checklist-9f.' });
    await app.get('[data-testid="review-entry"][data-kind="pending_removal"] [data-testid="review-confirm-removal"]').trigger('click');
    await flushPromises();
    expect(context.api.setStatus.calls.at(-1)?.[0]?.action).toBe('hide');
    await click('[data-testid="confirm"]');
    expect(context.api.setStatus.calls.at(-1)?.[0]).toEqual({ names: ['fs/old-sandbox'], action: 'confirm_removal' });
  });

  it('the admin sets what new context from systems and resources starts as', async () => {
    const { app, context } = await start('/context?tab=review');
    const setting = app.get('[data-testid="new-context-setting"]');
    expect(setting.get('[role="radio"][aria-checked="true"]').text()).toBe('Active');
    const pending = setting.findAll('[role="radio"]').find((radio) => radio.text() === 'Pending approval');
    await pending?.trigger('click');
    await flushPromises();
    await flushPromises();
    expect(context.api.setNewStatus.calls.at(-1)?.[0]).toEqual({ value: 'pending_approval' });
    expect(app.get('[data-testid="new-context-setting"] [role="radio"][aria-checked="true"]').text()).toBe('Pending approval');
    expect(app.get('[data-testid="new-context-about"]').text()).toContain('approves each new item');
  });

  it('an item shows its question, metadata, split and status history, and an admin re-extracts it, at a phone width too', async () => {
    for (const width of [1440, 390]) {
      const { app, context } = await start('/context/fs/release-steps', { width });
      expect(app.get('[data-testid="item-question"]').text()).toBe('How do I release a new version of the hub?');
      expect(app.get('[data-testid="item-when"]').text()).toContain('publish, tag or release');
      expect(app.get('[data-testid="item-asked-by"]').text()).toBe('A person');
      expect(app.get('[data-testid="item-valid-until"]').attributes('data-past')).toBe('true');
      expect(app.get('[data-testid="item-valid-until"]').text()).toContain('Past');
      expect(app.get('[data-testid="item-duplicate"]').text()).toContain('resource/release-checklist-9f');
      expect(app.get('[data-testid="item-metadata-model"]').text()).toBe('anthropic/claude-haiku-5-5');
      expect(app.get('[data-testid="item-metadata-fields"]').text()).toBe('QuestionWhenAsked byValid until');
      expect(app.get('[data-testid="item-metadata-stale"]').attributes('data-stale')).toBe('false');
      expect(app.findAll('[data-testid="item-history-entry"]').map((entry) => entry.text())).toEqual([
        expect.stringContaining('Waiting for approval → Active'), expect.stringContaining('Waiting for approval'),
      ]);
      expect(app.findAll('[data-testid="item-history-entry"]')[0]?.text()).toContain('Checked against the release job.');
      await app.get('[data-testid="item-reextract"]').trigger('click');
      await flushPromises();
      await flushPromises();
      expect(context.api.reextract.calls.at(-1)?.[0]).toEqual({ names: ['fs/release-steps'] });
      for (const one of mounted.splice(0)) { one.unmount(); }
      document.body.innerHTML = '';
    }
  });

  it('an item says when its metadata is out of date, links its split, and hides with a reason', async () => {
    const stale = await start('/context/fs/old-sandbox');
    expect(stale.app.get('[data-testid="item-metadata-stale"]').attributes('data-stale')).toBe('true');
    expect(stale.app.get('[data-testid="item-status-reason"]').text()).toBe('fs 0.9.0 no longer declares it.');
    for (const one of mounted.splice(0)) { one.unmount(); }
    const { app, context } = await start('/context/resource/handbook-77');
    expect(app.get('[data-testid="item-split-into"]').findAll('a').map((link) => link.text())).toEqual(['resource/handbook-77-holidays', 'resource/handbook-77-expenses']);
    expect(app.find('[data-testid="item-metadata-none"]').exists()).toBe(true);
    expect(app.findAll('[data-testid="item-status-action"]').map((button) => button.attributes('data-action'))).toEqual(['restore']);
    for (const one of mounted.splice(0)) { one.unmount(); }
    const child = await start('/context/resource/handbook-77-holidays');
    expect(child.app.get('[data-testid="item-split-from"] a').text()).toBe('resource/handbook-77');
    await child.app.get('[data-testid="item-status-reason-input"] input').setValue('Covered by the HR system now.');
    await child.app.get('[data-testid="item-status-action"][data-action="hide"]').trigger('click');
    await flushPromises();
    await flushPromises();
    expect(child.context.api.setStatus.calls.at(-1)?.[0]).toEqual({ names: ['resource/handbook-77-holidays'], action: 'hide', reason: 'Covered by the HR system now.' });
    expect(child.app.get('[data-testid="item-status"]').text()).toBe('Hidden');
    expect(context.api.setStatus.calls).toHaveLength(0);
  });
});
