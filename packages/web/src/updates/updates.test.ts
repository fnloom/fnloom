/**
 * Settings › Updates: the version and last check, an update found with its notes and what it needs, the compatibility
 * report, installing, an installer's question answered in the app, the work an update waits for, and the settings.
 */
import { mintId, type UpdatesView } from '@fnloom/core';

const RUN = mintId('run');
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';
import { STORES } from '../state/stores.ts';
import { fakeStores, UPDATES_VIEW } from '../test/fakes.ts';
import UpdatesSection from './UpdatesSection.vue';

const FOUND: UpdatesView = {
  ...UPDATES_VIEW,
  lastCheck: { at: Date.now() - 60_000, ok: true },
  available: {
    version: '1.1.0', versions: ['1.1.0'], steppingStones: [], rolling: false, rollingWhy: [], frontendRefresh: 'soft',
    destructive: [{ id: 'notes', what: 'Old notes become documents.', backupRequired: true, keepsCopy: 'A copy is kept.' }],
    actions: [{ id: 'a', when: 'before', who: 'admin', blocking: false, text: 'Tell your family.' }],
    notes: [{ version: '1.1.0', notes: { title: 'Faster search', summary: 'Search is quicker.', items: [{ kind: 'new', text: 'Share folders.' }] } }],
    warnings: [], extraCapabilities: [], customUpdater: false, foundAt: 1,
  },
  report: {
    format: 1, checker: '1.1.0', from: '1.0.0', to: '1.1.0', path: ['1.1.0'], at: '', took: 1, verdict: 'warn', rolling: false, frontendRefresh: 'soft',
    estimate: { downloadBytes: 1, migrationSeconds: 0, downtimeSeconds: 30 }, items: [{ id: 's', level: 'warn', area: 'systems', title: 'Shop needs an update', fix: { text: 'Update Shop first' } }],
  },
};

const RUNNING: UpdatesView = {
  ...UPDATES_VIEW,
  current: { id: 'u', from: '1.0.0', to: '1.1.0', path: ['1.1.0'], state: 'asking', step: 'Waiting for your go-ahead', rolling: false, by: 'me', startedAt: 1, dryRun: false, log: [] },
  asks: [{ id: 'ask_1', update: 'u', to: 'installer', title: 'Install fnloom 1.1.0 now?', why: 'A copy is made first.', type: { name: 'boolean' }, onTimeout: 'wait', status: 'open', createdAt: 1 }],
  activity: [{ kind: 'run', id: RUN, label: 'hub/crawl', startedAt: 1, stoppable: true }],
  history: [{ id: 'old', from: '0.9.0', to: '1.0.0', path: [], state: 'done', rolling: false, by: 'me', startedAt: 1, dryRun: false, log: [], outcome: 'Updated to 1.0.0.' }],
  runtime: { version: '1.0.0', path: '/r', manifestSha256: 'x', since: 1, previous: { version: '0.9.0', path: '' } },
};

async function open(view: UpdatesView) {
  const fakes = fakeStores();
  // every call answers the same view (the settings switch keeps its own fake)
  for (const name of ['updates', 'checkUpdates', 'checkCompatibility', 'installUpdate', 'answerUpdateAsk', 'stopUpdateWork', 'moveUpdateWork', 'finishUpdateDrain', 'updateActionDone', 'rollbackUpdate'] as const) {
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- one answer for callers of different bodies
    const caller = fakes.api.updates[name] as { calls: unknown[][]; call: (...args: unknown[]) => Promise<UpdatesView> };
    caller.call = (...args) => { caller.calls.push(args); return Promise.resolve(view); };
  }
  const wrapper = mount(UpdatesSection, { attachTo: document.body, global: { provide: { [STORES]: fakes.stores } } });
  await flushPromises();
  return { ...fakes, wrapper };
}

afterEach(() => { document.body.innerHTML = ''; });

describe('Settings › Updates', () => {
  it('shows an update found, what it needs and the check, and installs it', async () => {
    const { wrapper, api } = await open(FOUND);
    const card = wrapper.get('[data-testid="updates-available"]').text().replace(/\s+/g, ' ');
    expect(card).toContain('fnloom 1.1.0 is ready');
    expect(card).toContain('Faster search');
    expect(card).toContain('Changes your data: Old notes become documents. A copy is kept.');
    expect(card).toContain('Before installing: Tell your family.');
    expect(wrapper.get('[data-testid="updates-report"]').text()).toContain('Needs you');
    await wrapper.get('[data-testid="updates-compatibility"]').trigger('click');
    await wrapper.get('[data-testid="updates-install"]').trigger('click');
    await flushPromises();
    expect(api.updates.checkCompatibility.calls.length).toBe(1);
    expect(api.updates.installUpdate.calls.at(-1)?.[0]).toEqual({ version: '1.1.0', allowData: false, dryRun: false });
    await wrapper.get('[data-testid="updates-check"]').trigger('click');
    expect(api.updates.checkUpdates.calls.length).toBe(1);
    wrapper.unmount();
  });

  it("names releases the check skipped and why it can't go further, in a few words", async () => {
    const { wrapper } = await open({
      ...FOUND,
      lastCheck: { at: Date.now() - 60_000, ok: true, unavailable: [{ version: '0.9.0', why: 'its signature is missing from fnloom.com' }, { version: '0.10.0', why: 'its release notes are missing from fnloom.com' }], held: "0.10.0 isn't available from fnloom.com right now, so this hub can't update past it yet." },
    });
    expect(wrapper.get('[data-testid="updates-held"]').text()).toBe("0.10.0 isn't available from fnloom.com right now, so this hub can't update past it yet.");
    expect(wrapper.findAll('[data-testid="updates-unavailable"]').map((p) => p.text())).toEqual(['Skipped 0.9.0: its signature is missing from fnloom.com.', 'Skipped 0.10.0: its release notes are missing from fnloom.com.']);
    expect(wrapper.text()).not.toContain('answered 404');
    wrapper.unmount();
  });

  it('shows the update in progress, its question and the work it waits for, with history and going back', async () => {
    const { wrapper, api } = await open(RUNNING);
    expect(wrapper.get('[data-testid="updates-current"]').text()).toContain('Updating to 1.1.0');
    expect(wrapper.get('[data-testid="updates-ask"]').text()).toContain('Install fnloom 1.1.0 now?');
    expect(wrapper.get('[data-testid="updates-activity"]').text()).toContain('hub/crawl');
    const stop = wrapper.get('[data-testid="updates-activity"]').findAll('button').at(0);
    await stop?.trigger('click');
    await flushPromises();
    expect(api.updates.stopUpdateWork.calls.at(-1)?.[0]).toEqual({ run: RUN });
    expect(wrapper.get('[data-testid="updates-history"]').text()).toContain('0.9.0 → 1.0.0');
    await wrapper.get('[data-testid="updates-rollback"]').trigger('click');
    expect(api.updates.rollbackUpdate.calls.length).toBe(1);
    wrapper.unmount();
  });

  it('moves an agent run to the new version now, and stops everything left after a second yes (a rolling update)', async () => {
    const current = RUNNING.current;
    if (current === undefined) throw new Error('no update in the fixture');
    const { wrapper, api } = await open({
      ...RUNNING, asks: [], current: { ...current, rolling: true, state: 'stopping' },
      activity: [{ kind: 'run', id: RUN, label: 'hub/chat', stoppable: true, movable: true }, { kind: 'socket', id: 'windows', label: '2 open windows', stoppable: false, count: 2 }],
    });
    expect(wrapper.get('[data-testid="updates-current"]').text()).toContain("each moves to 1.1.0 when it's done");
    await wrapper.get('[data-testid="updates-move"]').trigger('click');
    await flushPromises();
    expect(api.updates.moveUpdateWork.calls.at(-1)?.[0]).toEqual({ run: RUN });
    // the windows have no buttons: they move by themselves
    expect(wrapper.get('[data-testid="updates-activity"]').findAll('li').at(1)?.findAll('button')).toHaveLength(0);
    const finish = wrapper.findAll('button').find((button) => button.text() === 'Stop everything and finish now');
    await finish?.trigger('click');
    expect(api.updates.finishUpdateDrain.calls.length).toBe(0);
    await wrapper.get('[data-testid="updates-finish-drain"]').trigger('click');
    await flushPromises();
    expect(api.updates.finishUpdateDrain.calls.length).toBe(1);
    wrapper.unmount();
  });

  it('asks for a clear yes when the installer works on data directly, and sends it', async () => {
    const available = FOUND.available;
    if (available === undefined) throw new Error('no update in the fixture');
    const { wrapper, api } = await open({ ...FOUND, available: { ...available, extraCapabilities: ['db.write'], updaterWhy: 'Old notes move into documents' } });
    expect(wrapper.get('[data-testid="updates-data-access"]').text().replace(/\s+/g, ' ')).toContain('Its installer changes your data directly: Old notes move into documents.');
    const install = wrapper.get('[data-testid="updates-install"]');
    expect(install.text()).toBe('Allow and install now');
    await install.trigger('click');
    await flushPromises();
    expect(api.updates.installUpdate.calls.at(-1)?.[0]).toEqual({ version: '1.1.0', allowData: true, dryRun: false });
    wrapper.unmount();
  });

  it('says why going back is not possible instead of offering it', async () => {
    const { wrapper } = await open({ ...RUNNING, rollback: { ok: false, version: '0.9.0', why: 'Going back to 0.9.0 isn\'t possible here.' } });
    expect(wrapper.find('[data-testid="updates-rollback"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="updates-rollback-why"]').text()).toContain("isn't possible");
    wrapper.unmount();
  });

  it('saves the settings', async () => {
    const { wrapper, api } = await open(UPDATES_VIEW);
    const switches = wrapper.get('[data-testid="updates-settings"]').findAll('[role=switch]');
    await switches.at(0)?.trigger('click');
    await switches.at(2)?.trigger('click');
    await flushPromises();
    expect(api.updates.setUpdateSettings.calls.map((c) => c[0])).toEqual([{ check: false }, { channel: 'beta' }]);
    wrapper.unmount();
  });

  it('reads the quiet hours in the hub\'s zone unless they name their own, and keeps it when the hours change', async () => {
    const { wrapper, api } = await open({ ...UPDATES_VIEW, settings: { ...UPDATES_VIEW.settings, autoInstall: true } });
    const zone = wrapper.get<HTMLSelectElement>('[data-testid="updates-quiet-zone"] select');
    expect(zone.element.value).toBe('');
    expect(zone.text()).toContain('The hub’s time zone (UTC)');
    await zone.setValue('Asia/Tokyo');
    await flushPromises();
    expect(api.updates.setUpdateSettings.calls.at(-1)?.[0]).toEqual({ quietHours: { start: '02:00', end: '05:00', timeZone: 'Asia/Tokyo' } });
    wrapper.unmount();
  });
});
