/**
 * The "waiting for review" banner in the open chat, through the whole app: it shows only on the latest answer whose fns
 * a held system refused, never for a fn a search merely listed, and once the person dismisses it, it stays down on
 * reload and in their other chats until the system waits on a new change.
 */
import { SessionId, SystemName, TurnId, type ChatMessage, type ChatViewPrefs, type Json, type Run } from '@fnloom/core';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMemoryHistory } from 'vue-router';
import App from '../../app/App.vue';
import { createAppRouter } from '../../app/router.ts';
import { STORES } from '../../state/stores.ts';
import { fakeCaller, fakeStores } from '../../test/fakes.ts';
import { AGENT, capabilities, message, run, T0 } from '../test/fakes.ts';

const mounted: { unmount: () => void }[] = [];
const claude = SystemName.parse('claude');
const database = SystemName.parse('database');

/** The hub as the chat sees it: the person's prefs (shared by every mount, like the hub's actor setting), what waits. */
interface Hub {
  prefs: ChatViewPrefs;
  waits: Partial<Record<string, string>>;
  threads: Record<string, { messages: ChatMessage[]; runs: Run[] }>;
}

const blocked = (fn: string) => ({ code: 'held', reason: `${fn.split('/')[0] ?? ''} is installed and waits for an admin to review it and go live`, system: fn.split('/')[0] ?? '' });
const done = (id: string, fn: string, turn: string, result: Json): Run => run({ id, fn, turn, status: 'done', outcome: { status: 'done', result } });
/** A turn: your question and the agent's answer, with its runs. */
function turn(session: string, n: number, runs: Run[]): { messages: ChatMessage[]; runs: Run[] } {
  const turnId = `trn_${session}_${n}`;
  const at = T0 + n * 10;
  return {
    messages: [
      message({ id: `msg_${session}_q${n}`, session, turn: turnId, parts: [{ type: 'text', text: `Question ${n}` }], createdAt: at }),
      message({ id: `msg_${session}_a${n}`, session, turn: turnId, author: AGENT, role: 'assistant', status: 'done', parts: [{ type: 'text', text: `Answer ${n}` }], runs: runs.map((r) => r.id), createdAt: at + 1 }),
    ],
    runs: runs.map((r) => ({ ...r, turn: TurnId.parse(turnId), session: SessionId.parse(session) })),
  };
}
function thread(...turns: { messages: ChatMessage[]; runs: Run[] }[]) {
  return { messages: turns.flatMap((t) => t.messages), runs: turns.flatMap((t) => t.runs) };
}
const refusedLoad = (id: string, fn: string): Run => done(id, 'hub/fns_load', 'trn_x', { loaded: [], refused: [{ fn, ...blocked(fn) }] });

async function open(hub: Hub, path = '/chat/ses_1', member = false) {
  const fakes = fakeStores({ signedIn: true, member });
  const api = fakes.chat.api;
  api.capabilities = fakeCaller<'capabilities'>(() => Promise.resolve(capabilities({
    systems: [
      { name: 'fs', status: 'connected', enabled: true, held: false },
      ...[claude, database].map((name) => (hub.waits[name] === undefined ? { name, status: 'connected', enabled: false, held: false } : { name, status: 'connected', enabled: false, held: true, heldKey: hub.waits[name] })),
    ],
  })));
  api.messages = fakeCaller<'messages'>(({ session }) => Promise.resolve({ items: [...(hub.threads[session]?.messages ?? [])].reverse() }));
  api.run = fakeCaller<'run'>(({ run: id }) => Promise.resolve(Object.values(hub.threads).flatMap((t) => t.runs).find((r) => r.id === id) ?? run({ id })));
  api.myChatView = fakeCaller<'myChatView'>(() => Promise.resolve(hub.prefs));
  api.setMyChatView = fakeCaller<'setMyChatView'>((value = {}) => { hub.prefs = value; return Promise.resolve(value); });
  const router = createAppRouter(fakes.stores.session, createMemoryHistory());
  await router.push(path);
  await router.isReady();
  const app = mount(App, { attachTo: document.body, global: { plugins: [router], provide: { [STORES]: fakes.stores } } });
  mounted.push(app);
  await flushPromises();
  const banners = () => app.findAll('[data-testid=held-banner]').map((b) => ({ system: b.attributes('data-system'), text: b.text() }));
  return { app, router, banners };
}

beforeEach(() => { document.body.innerHTML = ''; });
afterEach(() => { for (const app of mounted.splice(0)) { app.unmount(); } });

describe('the held-for-review banner in a chat', () => {
  it('shows none when a search only listed a held fn the agent never tried (regression: "claude has changes waiting" after chat_send)', async () => {
    // the test hub's turn: the search lists claude/send blocked held, the agent loads and uses hub/chat_send instead
    const search = done('run_s', 'hub/fns_search', 'trn_x', { items: [
      { item: 'fn', name: 'hub/chat_send', system: 'hub', description: 'Send to chats.', available: true },
      { item: 'fn', name: 'claude/send', system: 'claude', description: 'Send.', available: false, blocked: blocked('claude/send') },
    ] });
    const load = done('run_l', 'hub/fns_load', 'trn_x', { loaded: ['hub/chat_send'], refused: [], cards: '' });
    const send = done('run_c', 'hub/chat_send', 'trn_x', { sent: 2 });
    const hub: Hub = { prefs: {}, waits: { claude: 'install:c1' }, threads: { ses_1: thread(turn('ses_1', 1, [search, load, send])) } };
    const { app, banners } = await open(hub);
    expect(app.text()).toContain('Answer 1');
    expect(banners()).toEqual([]);
  });

  it('shows one when the agent was refused a held fn, on the latest such answer only, and none once approved', async () => {
    const hub: Hub = {
      prefs: {}, waits: { database: 'install:d1' },
      threads: { ses_1: thread(turn('ses_1', 1, [refusedLoad('run_1', 'database/create_table')]), turn('ses_1', 2, [refusedLoad('run_2', 'database/drop')]), turn('ses_1', 3, [])) },
    };
    const first = await open(hub);
    expect(first.banners().map((b) => b.system)).toEqual(['database']);
    expect(first.banners()[0]?.text).toContain('database has changes waiting for review');
    // the banner sits on answer 2, the latest the hold got in the way of, naming the fn refused there
    expect(first.app.get('[data-testid=held-banner]').text()).toContain('Drop');
    expect(first.app.find('[data-testid=held-review]').exists()).toBe(true);
    // approved: the hub says it no longer waits
    hub.waits = {};
    expect((await open(hub)).banners()).toEqual([]);
  });

  it('stays dismissed on reload and in another chat for the same change, and shows again for a new one', async () => {
    const hub: Hub = {
      prefs: {}, waits: { database: 'install:d1' },
      threads: { ses_1: thread(turn('ses_1', 1, [refusedLoad('run_1', 'database/create_table')])), ses_2: thread(turn('ses_2', 1, [refusedLoad('run_2', 'database/insert_rows')])) },
    };
    const first = await open(hub);
    expect(first.banners()).toHaveLength(1);
    await first.app.get('[data-testid=held-dismiss]').trigger('click');
    await flushPromises();
    expect(first.banners()).toEqual([]);
    expect(hub.prefs.heldDismissed).toEqual({ database: 'install:d1' });
    // another device (a fresh app with its own local copy): reload, and the other chat
    expect((await open(hub)).banners()).toEqual([]);
    expect((await open(hub, '/chat/ses_2')).banners()).toEqual([]);
    // the system went live and now has a new change waiting: that is news again
    hub.waits = { database: 'pending:h2' };
    expect((await open(hub, '/chat/ses_2')).banners()).toHaveLength(1);
  });

  it('tells someone who can\'t review that it waits for an admin, with no Review button', async () => {
    const hub: Hub = { prefs: {}, waits: { database: 'install:d1' }, threads: { ses_1: thread(turn('ses_1', 1, [refusedLoad('run_1', 'database/create_table')])) } };
    const { app, banners } = await open(hub, '/chat/ses_1', true);
    expect(banners().map((b) => b.system)).toEqual(['database']);
    expect(banners()[0]?.text).toContain('database waits for an admin to review its changes');
    expect(app.find('[data-testid=held-review]').exists()).toBe(false);
    expect(app.find('[data-testid=held-dismiss]').exists()).toBe(true);
  });
});
