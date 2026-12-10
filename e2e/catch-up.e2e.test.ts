/**
 * Coming back to a chat on the real stack: the web app's own thread (`ThreadStore`, over its own signed-in socket, as
 * a browser tab holds it) shows a call waiting for approval (`database/create_table`, which always asks); the person leaves the chat or loses the connection,
 * the call is approved from the Inbox and finishes, and opening the chat again shows it finished with no card left.
 */
import { isSettled, QualifiedName, type RunId, type SessionId } from '@fnloom/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { waitFor, type SignedIn } from '../scripts/hub-client.ts';
import { chatApi, sessionEvents } from '../packages/web/src/chat/api.ts';
import { ThreadStore } from '../packages/web/src/chat/state/thread.ts';
import { admin, clientInfo, settings, settle } from './kit.ts';

const CREATE_TABLE = QualifiedName.parse('database/create_table');
const TURN = settings.FNLOOM_E2E_TURN_TIMEOUT;

let me: SignedIn;
/** The browser tab: its own sign-in and socket. */
let tab: SignedIn;
let session: SessionId;

beforeAll(async () => {
  me = await admin();
  tab = await admin();
  await settle(me);
  session = (await me.hub.call('createSession', { title: 'e2e catch-up' })).id;
});

afterAll(() => { tab.close(); me.close(); });

/** The tab's view of the chat, open. */
async function opened(): Promise<ThreadStore> {
  const thread = new ThreadStore(session, {
    api: chatApi(tab.hub), events: sessionEvents(tab.hub), clock: Date.now, client: clientInfo, me: () => undefined, changed: () => undefined,
    looking: { now: () => true, watch: () => () => undefined },
  });
  await thread.open();
  return thread;
}

/** Start a call by hand that asks first (making a table), and wait until the tab shows it waiting with its card. */
async function waiting(thread: ThreadStore, table: string): Promise<RunId> {
  const args = { table, database: 'main', type: { name: 'obj', props: { id: { type: { name: 'num', options: { whole: true } } }, title: { type: { name: 'text' } } } } };
  const { run } = await me.hub.call('invoke', { session, fn: CREATE_TABLE, args, client: clientInfo() });
  await waitFor(`${run} to wait in the tab`, () => Promise.resolve(thread.runs.value.get(run)?.status === 'awaiting-approval' && thread.approvals.value.some((a) => a.run === run) ? true : undefined), { timeout: TURN, every: 200 });
  return run;
}

/** Approve a run's card from another client, as the Inbox does (not the tab), and wait until the run settles. */
async function approveInInbox(run: RunId): Promise<void> {
  const [approval] = await me.hub.call('approvals', { runs: [run] });
  if (approval === undefined) throw new Error(`run ${run} has no approval`);
  await me.hub.call('approve', { approval: approval.id, approve: true, remember: 'once' });
  await waitFor(`${run} to settle`, async () => (isSettled((await me.hub.call('run', { run })).status) ? true : undefined), { timeout: TURN, every: 300 });
}

describe('coming back to a chat', () => {
  it('shows the call approved in the Inbox as finished after the chat was left, with no card left', { timeout: TURN * 2 }, async () => {
    const thread = await opened();
    const run = await waiting(thread, 'catchup_left');
    // the person goes to the Inbox: the chat stops listening
    thread.close();
    await approveInInbox(run);
    await thread.open();
    await waitFor('the tab to show the run settled', () => Promise.resolve(thread.runs.value.get(run)?.status === 'done' ? true : undefined), { timeout: 10_000, every: 100 });
    expect(thread.approvals.value.some((a) => a.run === run)).toBe(false);
    thread.close();
  });

  it('shows the final state after the tab’s socket dropped while the call was approved and finished', { timeout: TURN * 2 }, async () => {
    const thread = await opened();
    const run = await waiting(thread, 'catchup_dropped');
    // the phone drops the live connection in the background; events sent meanwhile never reach the tab
    tab.socket.close();
    await approveInInbox(run);
    expect(thread.runs.value.get(run)?.status).toBe('awaiting-approval');
    // the connection comes back (what was sent meanwhile is lost), and the person opens the chat again from the Inbox
    tab.socket.connect();
    await thread.open();
    await waitFor('the tab to show the run settled', () => Promise.resolve(thread.runs.value.get(run)?.status === 'done' ? true : undefined), { timeout: 10_000, every: 100 });
    expect(thread.approvals.value.some((a) => a.run === run)).toBe(false);
    thread.close();
  });
});
