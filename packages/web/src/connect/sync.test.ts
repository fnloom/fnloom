/** The Sync section's logic: which systems sync, reading the fns' answer, an account's syncs and each one's buttons. */
import { describe, expect, it } from 'vitest';
import { hasSync, scopesOf, syncActions, syncAnswer, syncsOf, syncTone, windowWords, type SyncRow } from './sync.ts';

const row = (over: Partial<SyncRow> = {}): SyncRow => ({
  account: 'ada@example.com', scope: 'INBOX', name: 'Inbox', state: 'on', phase: 'up to date', items: 3, storage: '2.0 KB', backDays: 365, keep: 'text', everyMinutes: 5, ...over,
});

describe('the Sync section', () => {
  it('shows for a system with the sync fns only', () => {
    expect(hasSync({ sync_status: {}, sync_on: {}, search_mail: {} })).toBe(true);
    expect(hasSync({ list_events: {} })).toBe(false);
  });

  it('reads the answer and keeps one account\'s syncs', () => {
    const answer = syncAnswer({ syncs: [row(), row({ account: 'ada@work.example', scope: 'Label_1', name: 'Receipts' })], note: 'ok' });
    expect(syncsOf(answer, 'ada@example.com').map((one) => one.name)).toEqual(['Inbox']);
    expect(syncAnswer({ nope: true })).toBeUndefined();
  });

  it('offers the buttons each state allows, and a tone', () => {
    expect(syncActions(row()).map((one) => one.fn)).toEqual(['sync_now', 'sync_pause', 'sync_start_over', 'sync_off']);
    expect(syncActions(row({ state: 'paused' })).map((one) => one.fn)).toEqual(['sync_resume', 'sync_off']);
    expect(syncActions(row({ state: 'off' })).map((one) => one.fn)).toEqual(['sync_on', 'sync_delete_records']);
    expect(syncTone(row({ error: 'busy' }))).toBe('danger');
    expect(syncTone(row({ state: 'paused' }))).toBe('warn');
  });

  it('says the window and reads the scopes typed', () => {
    expect(windowWords({ backDays: 0 })).toBe('everything');
    expect(windowWords({ backDays: 365, aheadDays: 730 })).toBe('365 days back, 730 days ahead');
    expect(scopesOf('Inbox, Receipts\nInbox,')).toEqual(['Inbox', 'Receipts']);
  });
});
