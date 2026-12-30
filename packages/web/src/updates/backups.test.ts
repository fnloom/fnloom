/**
 * Settings › Updates › Backups: none yet, backing up now (with and without a passphrase that seals the keys, which
 * must be at least 8 characters), a backup being made with its step and progress, the backups kept, a failure, and how
 * to put one back.
 */
import type { HubBackupsView } from '@fnloom/core';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';
import { STORES } from '../state/stores.ts';
import { BACKUPS_VIEW, fakeCaller, fakeStores } from '../test/fakes.ts';
import BackupsCard from './BackupsCard.vue';

const MADE: HubBackupsView = {
  ...BACKUPS_VIEW,
  backups: [
    { name: 'fnloom-backup-20261229T101500000Z-abcdef', path: '/data/backups/fnloom-backup-20261229T101500000Z-abcdef', madeAt: Date.UTC(2026, 11, 29, 10, 15), version: '0.15.0', bytes: 5 * 1024 * 1024, keys: 'sealed', database: 'included' },
    { name: 'fnloom-backup-20261228T101500000Z-123456', path: '/data/backups/fnloom-backup-20261228T101500000Z-123456', madeAt: Date.UTC(2026, 11, 28, 10, 15), version: '0.15.0', bytes: 4 * 1024 * 1024, keys: 'plain', database: 'included' },
  ],
};

async function open(view: HubBackupsView) {
  const fakes = fakeStores();
  fakes.api.backups.hubBackups = fakeCaller<'hubBackups'>(() => Promise.resolve(view));
  const wrapper = mount(BackupsCard, { attachTo: document.body, global: { provide: { [STORES]: fakes.stores } } });
  await flushPromises();
  return { ...fakes, wrapper };
}

afterEach(() => { document.body.innerHTML = ''; });

describe('Settings › Updates › Backups', () => {
  it('says there are none yet, where they go, and backs up now', async () => {
    const { wrapper, api } = await open(BACKUPS_VIEW);
    expect(wrapper.get('[data-testid="backups-none"]').text()).toBe('No backups yet.');
    expect(wrapper.text()).toContain('Kept in /data/backups, the newest 5.');
    await wrapper.get('[data-testid="backups-make"]').trigger('click');
    await flushPromises();
    expect(api.backups.makeHubBackup.calls).toEqual([[{}]]);
    expect(wrapper.get('[data-testid="backups-current"]').text()).toContain('Backing up · Starting');
    expect(wrapper.get('[data-testid="backups-make"]').attributes('disabled')).toBeDefined();
    wrapper.unmount();
  });

  it('seals the keys with a passphrase of at least 8 characters', async () => {
    const { wrapper, api } = await open(BACKUPS_VIEW);
    await wrapper.get('[data-testid="backups-seal"] [role="switch"]').trigger('click');
    const input = wrapper.get('[data-testid="backups-passphrase"] input');
    await input.setValue('short');
    expect(wrapper.text()).toContain('At least 8 characters');
    expect(wrapper.get('[data-testid="backups-make"]').attributes('disabled')).toBeDefined();
    await input.setValue('correct horse');
    await wrapper.get('[data-testid="backups-make"]').trigger('click');
    await flushPromises();
    expect(api.backups.makeHubBackup.calls).toEqual([[{ passphrase: 'correct horse' }]]);
    wrapper.unmount();
  });

  it('shows a backup being made, the backups kept, a failure, and how to put one back', async () => {
    const { wrapper } = await open({ ...MADE, current: { startedAt: 1, by: 'act_admin', step: 'Copying files', done: 512 * 1024, total: 2 * 1024 * 1024 }, failed: { at: Date.now() - 60_000, error: 'disk full' } });
    const current = wrapper.get('[data-testid="backups-current"]').text().replace(/\s+/g, ' ');
    expect(current).toContain('Backing up · Copying files · 25%');
    expect(current).toContain('512.0 KB of 2.0 MB copied.');
    expect(wrapper.get('[data-testid="backups-failed"]').text()).toContain('disk full');
    const rows = wrapper.findAll('[data-testid="backups-list"] li').map((li) => li.text().replace(/\s+/g, ' '));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain('5.0 MB · fnloom 0.15.0');
    expect(rows[0]).toContain('Keys sealed');
    expect(rows[1]).toContain('Keys included');
    expect(wrapper.get('[data-testid="backups-restore-how"]').text()).toContain('fnloom restore /data/backups/fnloom-backup-20261229T101500000Z-abcdef');
    wrapper.unmount();
  });
});
