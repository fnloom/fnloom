/**
 * Phase 1 item 3 on the real stack: a write waits for approval in a chat (fs/write into the e2e data folder, which git
 * ignores, so it always asks); the person answers it from the Inbox (the inbox's own reads and answer: its
 * notification, `approvals` with the call's args, `approve`); then opening the chat (what the chat reads on open:
 * `waiting`, the run) shows the final state: nothing waits, the run is done, and the Inbox item is resolved. The
 * socket-drop half (refreshing a chat on return) is the chat's live updates' own test.
 */
import { isSettled, QualifiedName, type Run, type SessionId } from '@fnloom/core';
import { posix } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { waitFor, type SignedIn } from '../scripts/hub-client.ts';
import { admin, clientInfo, settings, settle } from './kit.ts';

const TURN = settings.FNLOOM_E2E_TURN_TIMEOUT;

let me: SignedIn;
let session: SessionId;

beforeAll(async () => {
  me = await admin();
  await settle(me);
  session = (await me.hub.call('createSession', { title: 'e2e approvals' })).id;
});

afterAll(() => { me.close(); });

describe('one status everywhere', () => {
  it('a call approved in the Inbox shows its final state when the chat is opened', async () => {
    const args = { path: posix.join(settings.FNLOOM_E2E_DATA.replaceAll('\\', '/'), 'inbox-approval.txt'), text: 'approved from the inbox\n' };
    const run = await waitFor('fs to take the call', async () => {
      try {
        return (await me.hub.call('invoke', { session, fn: QualifiedName.parse('fs/write'), args, client: clientInfo() })).run;
      } catch {
        return undefined;
      }
    }, { timeout: TURN, every: 2_000 });
    await waitFor('the write to wait for approval', async () => ((await me.hub.call('run', { run })).status === 'awaiting-approval' ? true : undefined), { timeout: TURN, every: 500 });

    // the Inbox: its item about the run, then the card with the call's args, answered there
    const item = await waitFor('the inbox item', async () => (await me.hub.call('notifications', { limit: 50 })).items.find((n) => n.reason === 'approval-needed' && 'run' in n.link && n.link.run === run), { timeout: TURN, every: 500 });
    const [approval] = await me.hub.call('approvals', { runs: [run] });
    expect(approval?.status).toBe('pending');
    expect(approval?.args).toEqual(args);
    if (approval === undefined) throw new Error('no approval');
    await me.hub.call('approve', { approval: approval.id, approve: true, remember: 'once' });

    // opening the chat: nothing waits, the run is done, the Inbox item says what became of it
    const done = await waitFor('the run to settle', async () => { const got: Run = await me.hub.call('run', { run }); return isSettled(got.status) ? got : undefined; }, { timeout: TURN, every: 500 });
    expect(done.status).toBe('done');
    const waiting = await me.hub.call('waiting', { session });
    expect(waiting.approvals.filter((a) => a.run === run)).toEqual([]);
    const resolved = await waitFor('the inbox item to resolve', async () => (await me.hub.call('notifications', { limit: 50 })).items.find((n) => n.id === item.id && n.resolved !== undefined), { timeout: TURN, every: 500 });
    expect(resolved.resolved).toBeDefined();
  });
});
