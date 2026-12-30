/**
 * The open chat as people use it, through the whole app at a session's URL with fake stores: sending (and what a slow
 * or failed send shows), message and header actions, approvals, the failed-turn retry, the agent switch, files
 * dropped on the thread and type methods on a mention's card.
 */
import { ApiError } from '@ayepi/core/client';
import { ActorId, RunId, SessionId, type Approval, type ChatMessage, type Run } from '@fnloom/core';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryHistory } from 'vue-router';
import App from '../../app/App.vue';
import { createAppRouter } from '../../app/router.ts';
import { STORES } from '../../state/stores.ts';
import { failingCaller, fakeCaller, fakeStores } from '../../test/fakes.ts';
import { AGENT, approval, ME, message, run, session, T0 } from '../test/fakes.ts';

const mounted: { unmount: () => void }[] = [];

/** The thread of ses_1: your question, and the agent's answer that failed. */
function conversation(): ChatMessage[] {
  const asked = message({ id: 'msg_ask', turn: 'trn_1', parts: [{ type: 'text', text: 'Read the README' }] });
  const failed = message({ id: 'msg_ans', turn: 'trn_1', author: AGENT, role: 'assistant', status: 'failed', parts: [{ type: 'text', text: 'The model was busy.' }] });
  return [asked, failed];
}

async function start(prepare: (api: ReturnType<typeof fakeStores>['chat']['api']) => void = () => undefined) {
  const fakes = fakeStores({ signedIn: true });
  prepare(fakes.chat.api);
  const router = createAppRouter(fakes.stores.session, createMemoryHistory());
  await router.push('/chat/ses_1');
  await router.isReady();
  const app = mount(App, { attachTo: document.body, global: { plugins: [router], provide: { [STORES]: fakes.stores } } });
  mounted.push(app);
  await flushPromises();
  return { ...fakes, router, app, api: fakes.chat.api, toasts: () => fakes.stores.toasts.items.map((t) => t.title) };
}

/** A promise the test settles. */
function deferred<T>() {
  let settle: (value: T) => void = () => undefined;
  let fail: (error: unknown) => void = () => undefined;
  const promise = new Promise<T>((resolve, reject) => { settle = resolve; fail = reject; });
  return { promise, settle, fail };
}

/** Opens the More menu of a message's action bar (`scope` picks the message). */
async function openMore(app: { get: (selector: string) => { trigger: (event: string) => Promise<void> } }, scope: string): Promise<void> {
  await app.get(`${scope} [data-testid=msg-more]`).trigger('click');
  await flushPromises();
}

/** The actions in the open More menu. */
const menuActions = (): string[] => [...document.querySelectorAll('[role=menu] [data-action]')].map((item) => item.getAttribute('data-action') ?? '');

/** Chooses an action from a message's More menu. */
async function chooseMore(app: Parameters<typeof openMore>[0], scope: string, action: string): Promise<void> {
  await openMore(app, scope);
  const item = document.querySelector<HTMLButtonElement>(`[role=menu] [data-action=${action}]`);
  expect(item, `${action} in the More menu`).not.toBeNull();
  item?.click();
  await flushPromises();
}

beforeEach(() => { document.body.innerHTML = ''; });
afterEach(() => { for (const app of mounted.splice(0)) { app.unmount(); } });

describe('sending', () => {
  it('shows your message at once while a slow send is on its way, then the stored one in its place', async () => {
    const slow = deferred<{ turn: ChatMessage['turn']; message: ChatMessage }>();
    const { app } = await start((api) => { api.send = fakeCaller<'send'>(() => slow.promise); });
    await app.get('[data-testid=composer-input]').setValue('Hello there');
    await app.get('[data-testid=send]').trigger('click');
    await flushPromises();
    expect(app.get('[data-testid=pending-message]').text()).toContain('Hello there');
    expect(app.get('[data-testid=pending-message]').text()).toContain('Sending');
    const stored = message({ session: 'ses_1', parts: [{ type: 'text', text: 'Hello there' }] });
    slow.settle({ turn: stored.turn, message: stored });
    await flushPromises();
    expect(app.find('[data-testid=pending-message]').exists()).toBe(false);
    expect(app.findAll('[data-testid=user-message]').map((m) => m.text())).toEqual([expect.stringContaining('Hello there')]);
  });

  it('puts a failed send back in the box exactly, and says so', async () => {
    const { app, toasts } = await start((api) => { api.send = failingCaller<'send'>(new ApiError(503, 'busy')); });
    await app.get('[data-testid=composer-input]').setValue('Try this');
    await app.get('[data-testid=send]').trigger('click');
    await flushPromises();
    const box = app.get('[data-testid=composer-input]').element;
    expect(box instanceof HTMLTextAreaElement ? box.value : undefined).toBe('Try this');
    expect(app.find('[data-testid=pending-message]').exists()).toBe(false);
    expect(toasts()).toContain("Couldn't send");
  });
});

describe('message actions', () => {
  it('replies to, edits, undoes and opens the tree of messages', async () => {
    const { app, api, router, toasts } = await start((a) => { a.messages = fakeCaller<'messages'>(() => Promise.resolve({ items: conversation() })); });
    await chooseMore(app, '[data-testid=user-message]', 'reply');
    expect(app.text()).toContain('Read the README');
    await app.get('[data-testid=user-message] [data-action=edit]').trigger('click');
    await flushPromises();
    const box = app.get('[data-testid=composer-input]').element;
    expect(box instanceof HTMLTextAreaElement ? box.value : undefined).toBe('Read the README');

    await chooseMore(app, '[data-testid=assistant-answer]', 'undo');
    expect(api.undoTurn.calls.at(-1)?.[0]).toEqual({ turn: 'trn_1' });
    expect(toasts()).toContain('Turn undone');

    await chooseMore(app, '[data-testid=assistant-answer]', 'tree');
    expect(router.currentRoute.value.fullPath).toBe('/chat/ses_1/turn/trn_1/tree');
  });

  it('retries the failed turn once confirmed: undoes it and sends the question again', async () => {
    const { app, api } = await start((a) => { a.messages = fakeCaller<'messages'>(() => Promise.resolve({ items: conversation() })); });
    await app.get('[data-testid=assistant-answer] [data-action=retry]').trigger('click');
    await flushPromises();
    // Retry always asks first: nothing is undone until the person confirms
    expect(api.undoTurn.calls).toHaveLength(0);
    document.querySelector<HTMLButtonElement>('[data-testid=confirm-retry] [data-testid=confirm]')?.click();
    await flushPromises();
    expect(api.undoTurn.calls.at(-1)?.[0]).toEqual({ turn: 'trn_1' });
    expect(api.send.calls.at(-1)?.[0]).toMatchObject({ session: 'ses_1', parts: [{ type: 'text', text: 'Read the README' }] });
  });

  it('branches from an answer into a new chat and opens it, leaving this chat as it was', async () => {
    const { app, api, router, toasts } = await start((a) => { a.messages = fakeCaller<'messages'>(() => Promise.resolve({ items: conversation() })); });
    await chooseMore(app, '[data-testid=assistant-answer]', 'branch');
    expect(api.branchSession.calls.at(-1)?.[0]).toEqual({ session: 'ses_1', message: 'msg_ans', keep: 'through' });
    expect(api.undoTurn.calls).toHaveLength(0);
    expect(toasts()).toContain('Branch made');
    expect(router.currentRoute.value.fullPath).toBe('/chat/ses_branch');
  });

  it('retries in a new branch: the turn stays here, its question is sent again in the branch', async () => {
    const { app, api, router } = await start((a) => { a.messages = fakeCaller<'messages'>(() => Promise.resolve({ items: conversation() })); });
    await app.get('[data-testid=assistant-answer] [data-action=retry]').trigger('click');
    await flushPromises();
    document.querySelector<HTMLButtonElement>('[data-testid=confirm-retry] [data-testid=confirm-alternative]')?.click();
    await flushPromises();
    expect(api.undoTurn.calls).toHaveLength(0);
    expect(api.branchSession.calls.at(-1)?.[0]).toEqual({ session: 'ses_1', message: 'msg_ask', keep: 'before' });
    expect(api.send.calls.at(-1)?.[0]).toMatchObject({ session: 'ses_branch', parts: [{ type: 'text', text: 'Read the README' }] });
    expect(router.currentRoute.value.fullPath).toBe('/chat/ses_branch');
  });

  it('sends an edit in a new branch instead of undoing, and keeps the draft when the branch can\'t be made', async () => {
    const { app, api, router, toasts } = await start((a) => {
      a.messages = fakeCaller<'messages'>(() => Promise.resolve({ items: conversation() }));
      a.branchSession = failingCaller<'branchSession'>(new ApiError(409, 'conflict', 'This turn is still going.'));
    });
    await app.get('[data-testid=user-message] [data-action=edit]').trigger('click');
    await flushPromises();
    await app.get('[data-testid=composer-input]').setValue('Read the README twice');
    await app.get('[data-testid=send]').trigger('click');
    await flushPromises();
    document.querySelector<HTMLButtonElement>('[data-testid=confirm-edit] [data-testid=confirm-alternative]')?.click();
    await flushPromises();
    expect(api.undoTurn.calls).toHaveLength(0);
    expect(toasts()).toContain("Couldn't edit in a new branch");
    const box = app.get('[data-testid=composer-input]').element;
    expect(box instanceof HTMLTextAreaElement ? box.value : undefined).toBe('Read the README twice');
    expect(router.currentRoute.value.fullPath).toBe('/chat/ses_1');
    // made this time: the edit goes to the branch, the draft empties
    api.branchSession = fakeCaller<'branchSession'>(({ session: id, message: at }) => Promise.resolve(session({ id: 'ses_branch', title: 'Plans (branch)', branchOf: id, branchAt: at })));
    await app.get('[data-testid=send]').trigger('click');
    await flushPromises();
    document.querySelector<HTMLButtonElement>('[data-testid=confirm-edit] [data-testid=confirm-alternative]')?.click();
    await flushPromises();
    expect(api.send.calls.at(-1)?.[0]).toMatchObject({ session: 'ses_branch', parts: [{ type: 'text', text: 'Read the README twice' }] });
    expect(router.currentRoute.value.fullPath).toBe('/chat/ses_branch');
  });

  it('says in a branch where it came from, linked to the message it was branched at', async () => {
    const { app } = await start((a) => {
      a.messages = fakeCaller<'messages'>(() => Promise.resolve({ items: conversation() }));
      a.session = fakeCaller<'session'>(({ session: id }) => Promise.resolve(session(id === 'ses_1' ? { id, title: 'Plans (branch)', branchOf: SessionId.parse('ses_old'), branchAt: 'msg_ans' } : { id, title: 'Old plans' })));
    });
    await flushPromises();
    expect(app.get('[data-testid=branch-of]').text()).toContain('Branched from "Old plans"');
    expect(app.get('[data-testid=branch-of-link]').attributes('href')).toBe('/chat/ses_old#m-msg_ans');
  });

  it('offers no Branch from here to someone the chat is shared with to read', async () => {
    const { app } = await start((a) => {
      a.messages = fakeCaller<'messages'>(() => Promise.resolve({ items: conversation() }));
      a.session = fakeCaller<'session'>(({ session: id }) => Promise.resolve(session({ id, owner: 'act_someone', participants: [{ actor: 'act_someone', role: 'owner', notify: 'all', joinedAt: 1 }, { actor: 'act_ada', role: 'viewer', notify: 'all', joinedAt: 1 }] })));
    });
    expect(app.find('[data-testid=assistant-answer]').exists()).toBe(true);
    expect(app.find('[data-testid=assistant-answer] [data-action=branch]').exists()).toBe(false);
    await openMore(app, '[data-testid=assistant-answer]');
    expect(menuActions()).toEqual(['details', 'tree', 'crawl', 'link']);
  });

  it('offers Retry and Undo only on the latest turn, never on an older answer undo would refuse (regression)', async () => {
    // a page comes newest first
    const later = message({ id: 'msg_ask2', turn: 'trn_2', parts: [{ type: 'text', text: '!fs/read README.md' }] });
    const { app } = await start((a) => { a.messages = fakeCaller<'messages'>(() => Promise.resolve({ items: [later, ...conversation()] })); });
    // trn_2 has no answer yet stands after trn_1: trn_1 can't be undone, so its answer offers neither
    expect(app.find('[data-testid=assistant-answer] [data-action=retry]').exists()).toBe(false);
    expect(app.find('[data-testid=assistant-answer] [data-action=undo]').exists()).toBe(false);
    await openMore(app, '[data-testid=assistant-answer]');
    expect(menuActions()).not.toContain('undo');
    expect(app.find('[data-testid=turn-failed]').exists()).toBe(false);
  });

  it('offers no Retry or Undo while the thread runs, even when the hub\'s controls lag behind (regression)', async () => {
    const { app } = await start((a) => {
      a.session = fakeCaller<'session'>(({ session: id }) => Promise.resolve(session({ id, status: 'running' })));
      a.messages = fakeCaller<'messages'>(() => Promise.resolve({ items: conversation() }));
      a.controls = fakeCaller<'controls'>(() => Promise.resolve({ pause: false, cancel: false, uncancellable: [], undoLastTurn: true, continueLastTurn: false }));
    });
    expect(app.find('[data-testid=assistant-answer]').exists()).toBe(true);
    expect(app.find('[data-testid=assistant-answer] [data-action=retry]').exists()).toBe(false);
    expect(app.find('[data-testid=assistant-answer] [data-action=undo]').exists()).toBe(false);
    await openMore(app, '[data-testid=assistant-answer]');
    expect(menuActions()).not.toContain('undo');
  });

  it('offers Continue on a turn cancelled before its agent wrote anything, and continues that turn', async () => {
    const asked = message({ id: 'msg_ask', turn: 'trn_1', parts: [{ type: 'text', text: 'Read the README' }] });
    const { app, api } = await start((a) => {
      a.messages = fakeCaller<'messages'>(() => Promise.resolve({ items: [asked] }));
      a.controls = fakeCaller<'controls'>(() => Promise.resolve({ pause: false, cancel: false, uncancellable: [], undoLastTurn: true, continueLastTurn: true }));
    });
    const notice = app.get('[data-testid=turn-failed]');
    expect(notice.find('[data-testid=retry]').exists()).toBe(true);
    await notice.get('[data-testid=continue]').trigger('click');
    await flushPromises();
    expect(api.continueTurn.calls.at(-1)?.[0]).toEqual({ turn: 'trn_1' });
  });

  it('offers a viewer of a shared chat only what reads: no reply, edit, Retry, Undo, Continue or approval', async () => {
    const owner = ActorId.parse('act_owner');
    const { app } = await start((a) => {
      a.session = fakeCaller<'session'>(({ session: id }) => Promise.resolve(session({
        id, owner, participants: [{ actor: owner, role: 'owner', notify: 'all', joinedAt: T0 }, { actor: ME, role: 'viewer', notify: 'all', joinedAt: T0 }, { actor: AGENT, role: 'agent', notify: 'none', joinedAt: T0 }],
      })));
      a.messages = fakeCaller<'messages'>(() => Promise.resolve({ items: conversation() }));
      a.controls = fakeCaller<'controls'>(() => Promise.resolve({ pause: false, cancel: false, uncancellable: [], undoLastTurn: true, continueLastTurn: true }));
      a.waiting = fakeCaller<'waiting'>(() => Promise.resolve({ approvals: [approval({ id: 'apr_1', run: 'run_1' })], handlers: [] }));
    });
    expect(app.find('[data-testid=read-only]').exists()).toBe(true);
    const offered = app.findAll('[data-action]').map((button) => button.attributes('data-action'));
    expect(offered).toContain('copy');
    await openMore(app, '[data-testid=assistant-answer]');
    offered.push(...menuActions());
    expect(offered).toContain('details');
    for (const action of ['reply', 'edit', 'retry', 'undo', 'continue', 'branch']) { expect(offered).not.toContain(action); }
    expect(app.find('[data-testid=approve]').exists()).toBe(false);
  });

  it('says when undo is refused', async () => {
    const { app, toasts } = await start((a) => {
      a.messages = fakeCaller<'messages'>(() => Promise.resolve({ items: conversation() }));
      a.undoTurn = failingCaller<'undoTurn'>(new ApiError(409, 'busy'));
    });
    await chooseMore(app, '[data-testid=assistant-answer]', 'undo');
    expect(toasts()).toContain("Couldn't undo");
  });
});

describe('the header and the meta row', () => {
  it('renames the chat, archives it from the menu, and switches who answers', async () => {
    const { app, api, toasts } = await start();
    await app.get('[data-testid=chat-title]').trigger('click');
    await flushPromises();
    await app.get('[data-testid=title-input]').setValue('Router plans');
    await app.get('[data-testid=title-input]').trigger('keydown', { key: 'Enter' });
    await flushPromises();
    expect(api.updateSession.calls.some((c) => c[0].title === 'Router plans')).toBe(true);

    await app.get('[data-testid=chat-menu]').trigger('click');
    await flushPromises();
    const archive = [...document.body.querySelectorAll<HTMLElement>('[role=menuitem]')].find((item) => item.textContent.includes('Archive'));
    archive?.click();
    await flushPromises();
    expect(api.updateSession.calls.at(-1)?.[0]).toEqual({ session: 'ses_1', archived: true });
    expect(toasts()).toContain('Archived');

    await app.get('[data-testid=agent-picker]').trigger('click');
    await flushPromises();
    const explore = [...document.body.querySelectorAll<HTMLElement>('[role=menuitem]')].find((item) => item.textContent.includes('Explore'));
    explore?.click();
    await flushPromises();
    expect(api.updateSession.calls.at(-1)?.[0]).toEqual({ session: 'ses_1', agent: 'fs/explore' });
  });

  it('exports the chat from its menu as Markdown, JSON or a zip with its files', async () => {
    const { app, api, chat, toasts } = await start();
    const openExport = async (): Promise<void> => {
      await app.get('[data-testid=chat-menu]').trigger('click');
      await flushPromises();
      [...document.body.querySelectorAll<HTMLElement>('[role=menuitem]')].find((item) => item.textContent.includes('Export chat'))?.click();
      await flushPromises();
    };
    const dialog = (): HTMLElement | null => document.body.querySelector('[data-testid=export-chat-dialog]');
    const confirm = (): HTMLButtonElement | null => document.body.querySelector('[data-testid=export-confirm]');
    await openExport();
    expect(dialog()?.textContent).toContain('Export “');
    expect(confirm()?.textContent).toContain('Export Markdown');
    confirm()?.click();
    await flushPromises();
    expect(api.chatExport.calls.at(-1)?.[0]).toEqual({ session: 'ses_1', format: 'markdown' });
    expect(chat.downloads.saved.map((s) => s.name)).toEqual(['Plans.md']);
    expect(toasts()).toContain('Chat exported');
    expect(dialog()).toBeNull();

    await openExport();
    [...document.body.querySelectorAll<HTMLElement>('[data-testid=export-format] [role=radio]')].find((b) => b.textContent.includes('JSON'))?.click();
    await flushPromises();
    expect(document.body.querySelector('[data-testid=export-about]')?.textContent).toContain('import into another hub');
    confirm()?.click();
    await flushPromises();
    expect(chat.downloads.saved.map((s) => s.name)).toEqual(['Plans.md', 'Plans.json']);

    await openExport();
    document.body.querySelector<HTMLElement>('[data-testid=export-files] [role=switch], [data-testid=export-files] input')?.click();
    await flushPromises();
    expect(confirm()?.textContent).toContain('Export zip');
    confirm()?.click();
    await flushPromises();
    expect(api.chatsExport.calls.at(-1)?.[0]).toEqual({ sessions: ['ses_1'], files: true });
    expect(chat.downloads.opened.map((o) => o.name)).toEqual(['Plans.zip']);
  });

  it('says when a change to the chat is refused', async () => {
    const { app, toasts } = await start((a) => { a.updateSession = failingCaller<'updateSession'>(new ApiError(500, 'boom')); });
    await app.get('[data-testid=chat-menu]').trigger('click');
    await flushPromises();
    [...document.body.querySelectorAll<HTMLElement>('[role=menuitem]')].find((item) => item.textContent.includes('Archive'))?.click();
    await flushPromises();
    expect(toasts()).toContain("Couldn't change that");
  });
});

describe('what waits on you', () => {
  it('approves a run from the tray, and says when the answer is refused', async () => {
    const waiting = approval({ id: 'apr_1', run: 'run_1' });
    const { app, api, toasts } = await start((a) => { a.waiting = fakeCaller<'waiting'>(() => Promise.resolve({ approvals: [waiting], handlers: [] })); });
    await app.get('[data-testid=approve]').trigger('click');
    await flushPromises();
    expect(api.approve.calls.at(-1)?.[0]).toMatchObject({ approval: 'apr_1', approve: true });

    const again = await start((a) => {
      a.waiting = fakeCaller<'waiting'>(() => Promise.resolve({ approvals: [approval({ id: 'apr_2', run: 'run_2' })], handlers: [] }));
      a.approve = failingCaller<'approve'>(new ApiError(409, 'gone'));
    });
    await again.app.get('[data-testid=approve]').trigger('click');
    await flushPromises();
    expect(again.toasts()).toContain("Couldn't send your answer");
    expect(toasts()).not.toContain("Couldn't send your answer");
  });
});

describe('files', () => {
  it('stages files dropped on the thread', async () => {
    const { app, api } = await start();
    const file = new File(['# notes'], 'notes.md', { type: 'text/markdown' });
    const drop = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(drop, 'dataTransfer', { value: { files: [file] } });
    app.get('[data-testid=thread-pane]').element.dispatchEvent(drop);
    await flushPromises();
    expect(api.upload.calls.at(-1)?.[0]).toMatchObject({ name: 'notes.md' });
  });
});

describe('the record it opens', () => {
  it('names the chat from its record', async () => {
    const { app } = await start((a) => { a.session = fakeCaller<'session'>(({ session: id }) => Promise.resolve(session({ id, title: 'Named here' }))); });
    expect(app.get('[data-testid=chat-title]').text()).toBe('Named here');
  });
});

describe('status that follows the hub', () => {
  it('never says a call failed while the turn runs once the agent retried it and it worked', async () => {
    // the page's clock stands just after the calls, so nothing on the line has lingered out yet
    vi.useFakeTimers({ toFake: ['Date'], now: T0 + 15 });
    const runs = new Map<string, ReturnType<typeof run>>();
    const asked = message({ id: 'msg_q', turn: 'trn_1', parts: [{ type: 'text', text: 'Fix the plan' }], createdAt: T0 });
    const answer = message({ id: 'msg_a', turn: 'trn_1', author: AGENT, role: 'assistant', status: 'streaming', parts: [{ type: 'text', text: 'Editing it.' }], runs: [], createdAt: T0 + 1 });
    const { app, chat } = await start((a) => {
      a.session = fakeCaller<'session'>(({ session: id }) => Promise.resolve(session({ id, status: 'running' })));
      a.messages = fakeCaller<'messages'>(() => Promise.resolve({ items: [answer, asked] }));
      a.run = fakeCaller<'run'>(({ run: id }) => Promise.resolve(runs.get(id) ?? run({ id })));
    });
    const push = (event: Parameters<typeof chat.sessionEvents.push>[1]): void => { chat.sessionEvents.push(SessionId.parse('ses_1'), event); };
    const line = (): string => { const found = app.find('[data-testid=status-line]'); return found.exists() ? found.text() : ''; };
    // the first edit fails (its text didn't match), the agent fixes the call, and the second edit runs and works
    const first = run({ id: 'run_e1', fn: 'fs/edit', turn: 'trn_1', status: 'failed', startedAt: T0, endedAt: T0 + 10, outcome: { status: 'failed', error: { class: 'caller', message: 'old text not found' } } });
    runs.set(first.id, first);
    push({ type: 'run', run: first.id, fn: first.fn, update: { type: 'status', status: 'running' } });
    push({ type: 'run', run: first.id, fn: first.fn, update: { type: 'status', status: 'failed' } });
    push({ type: 'message', message: { ...answer, runs: [RunId.parse('run_e1')] } });
    await flushPromises();
    // just failed, and not tried again yet: the line may say so for a moment
    expect(line().toLowerCase()).toContain('failed');
    const second = run({ id: 'run_e2', fn: 'fs/edit', turn: 'trn_1', status: 'running', startedAt: T0 + 20 });
    runs.set(second.id, second);
    push({ type: 'run', run: second.id, fn: second.fn, update: { type: 'status', status: 'running' } });
    push({ type: 'message', message: { ...answer, runs: [RunId.parse('run_e1'), RunId.parse('run_e2')] } });
    await flushPromises();
    expect(line()).not.toBe('');
    expect(line().toLowerCase()).not.toContain('failed');
    // the first call's own row says it failed and was retried, softly, not as a failure card
    expect(app.get('[data-testid=run-card][data-run=run_e1] [data-testid=run-failed-retried]').text()).toContain('Failed, retried');
    expect(app.get('[data-testid=run-card][data-run=run_e1]').classes()).toContain('retried');
    runs.set(second.id, { ...second, status: 'done', endedAt: T0 + 30 });
    push({ type: 'run', run: second.id, fn: second.fn, update: { type: 'status', status: 'done' } });
    await flushPromises();
    expect(line()).not.toBe('');
    expect(line().toLowerCase()).not.toContain('failed');
    vi.useRealTimers();
  });

  it('opens a chat from the Inbox showing the call approved there as finished, with no card left', async () => {
    const waiting = run({ id: 'run_b', fn: 'fs/bash', turn: 'trn_1', status: 'awaiting-approval' });
    const hub: { run: Run; approvals: Approval[]; status: 'running' | 'idle' } = { run: waiting, approvals: [approval({ id: 'apr_b', run: 'run_b', fn: 'fs/bash' })], status: 'running' };
    const asked = message({ id: 'msg_q', turn: 'trn_1', parts: [{ type: 'text', text: 'Check it' }], createdAt: T0 });
    const answer = (done: boolean): ChatMessage => message({ id: 'msg_a', turn: 'trn_1', author: AGENT, role: 'assistant', status: done ? 'done' : 'streaming', parts: [{ type: 'text', text: done ? 'All clear.' : 'Looking.' }], runs: ['run_b'], createdAt: T0 + 1 });
    let done = false;
    const { app, router } = await start((a) => {
      a.session = fakeCaller<'session'>(({ session: id }) => Promise.resolve(session({ id, status: hub.status })));
      a.messages = fakeCaller<'messages'>(() => Promise.resolve({ items: [answer(done), asked] }));
      a.run = fakeCaller<'run'>(() => Promise.resolve(hub.run));
      a.waiting = fakeCaller<'waiting'>(() => Promise.resolve({ approvals: hub.approvals, handlers: [] }));
    });
    expect(app.find('[data-testid=approve]').exists()).toBe(true);
    // to the Inbox (the chat stops listening), where the call is approved; the agent finishes meanwhile
    await router.push('/inbox');
    await flushPromises();
    hub.run = { ...waiting, status: 'done', endedAt: T0 + 5_000, outcome: { status: 'done', result: 'ok' } };
    hub.approvals = [];
    hub.status = 'idle';
    done = true;
    await router.push('/chat/ses_1');
    await flushPromises();
    expect(app.find('[data-testid=approve]').exists()).toBe(false);
    expect(app.text()).toContain('All clear.');
    expect(app.text()).not.toMatch(/waiting for approval/i);
  });
});

describe('"Wait for these"', () => {
  it('holds the next message for the background runs, shows it waiting with Send now and Cancel, and sends it now', async () => {
    const plan = run({ id: 'run_plan', fn: 'hub/plan', turn: 'trn_0', status: 'running', background: true, startedAt: T0 });
    const { app, chat, api } = await start((a) => {
      a.messages = fakeCaller<'messages'>(() => Promise.resolve({ items: [message({ id: 'msg_q', turn: 'trn_0', parts: [{ type: 'text', text: 'Plan the move' }] })] }));
      a.run = fakeCaller<'run'>(({ run: id }) => Promise.resolve(id === plan.id ? plan : run({ id })));
    });
    const push = (event: Parameters<typeof chat.sessionEvents.push>[1]): void => { chat.sessionEvents.push(SessionId.parse('ses_1'), event); };
    push({ type: 'run', run: plan.id, fn: plan.fn, update: { type: 'status', status: 'running' } });
    push({ type: 'run', run: plan.id, fn: plan.fn, update: { type: 'background' } });
    await flushPromises();
    const wait = app.get('[data-testid=background-wait]');
    expect(wait.text()).toBe('Wait for these');
    await wait.trigger('click');
    expect(app.get('[data-testid=background-wait]').attributes('aria-pressed')).toBe('true');
    await app.get('[data-testid=composer-input]').setValue('Then book the van');
    await app.get('[data-testid=send]').trigger('click');
    await flushPromises();
    expect(api.send.calls[0]?.[0]).toMatchObject({ waitFor: [plan.id] });
    const bar = app.get('[data-testid=waiting-message]');
    expect(bar.text()).toContain('Waiting for 1 background run, then sending…');
    expect(bar.text()).toContain('“Then book the van”');
    expect(app.get('[data-testid=message-waiting]').text()).toBe('Waiting');
    expect(app.get('[data-testid=background-wait]').attributes('aria-pressed')).toBe('false');
    await app.get('[data-testid=waiting-now]').trigger('click');
    await flushPromises();
    expect(api.hold.calls[0]?.[0]).toMatchObject({ session: 'ses_1', action: 'now' });
  });
});
