/**
 * Chat compaction as people meet it in the open chat: the line where the chat was compacted (opening its summary and
 * undoing it), and a model switch that compacts the chat first once the person confirms.
 */
import type { ChatMessage } from '@fnloom/core';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMemoryHistory } from 'vue-router';
import App from '../../app/App.vue';
import { createAppRouter } from '../../app/router.ts';
import { STORES } from '../../state/stores.ts';
import { fakeCaller, fakeStores } from '../../test/fakes.ts';
import { AGENT, compaction, compactionsView, message, session } from '../test/fakes.ts';

const mounted: { unmount: () => void }[] = [];

/** Click the button a selector finds in the page (dialogs render outside the app). */
function click(selector: string, root: ParentNode = document): void {
  const found = root.querySelector(selector);
  if (!(found instanceof HTMLButtonElement)) { throw new Error(`no button ${selector}`); }
  found.click();
}


function conversation(): ChatMessage[] {
  return [
    message({ id: 'msg_1', turn: 'trn_1', parts: [{ type: 'text', text: 'First question' }], createdAt: 1_000 }),
    message({ id: 'msg_2', turn: 'trn_1', author: AGENT, role: 'assistant', parts: [{ type: 'text', text: 'First answer' }], createdAt: 1_100 }),
    message({ id: 'msg_3', turn: 'trn_2', parts: [{ type: 'text', text: 'Second question' }], createdAt: 2_000 }),
  ];
}

async function start(path: string, prepare: (api: ReturnType<typeof fakeStores>['chat']['api']) => void = () => undefined) {
  const fakes = fakeStores({ signedIn: true });
  prepare(fakes.chat.api);
  const router = createAppRouter(fakes.stores.session, createMemoryHistory());
  await router.push(path);
  await router.isReady();
  const app = mount(App, { attachTo: document.body, global: { plugins: [router], provide: { [STORES]: fakes.stores } } });
  mounted.push(app);
  await flushPromises();
  return { ...fakes, router, app, api: fakes.chat.api };
}

beforeEach(() => { document.body.innerHTML = ''; });
afterEach(() => { for (const app of mounted.splice(0)) { app.unmount(); } });

describe('a compacted chat', () => {
  it('draws the line before the message it was made for, opens the summary, and undoes the one in force', async () => {
    const made = compaction({ id: 'cmp_1', before: 'msg_3', createdAt: 1_900, summary: '## Goals and requests\nAnswer "both questions".' });
    const { app, api } = await start('/chat/ses_1', (chatApi) => {
      chatApi.messages = fakeCaller<'messages'>(() => Promise.resolve({ items: [...conversation()].reverse() }));
      // the hub's record as it stands: undone once the undo went through
      chatApi.compactions = fakeCaller<'compactions'>(() => Promise.resolve(compactionsView({ compactions: [{ ...made, undone: chatApi.undoCompaction.calls.length > 0 }] })));
    });
    const rows = app.findAll('[data-testid=compaction-line], [data-testid=user-message]');
    expect(rows.map((r) => r.attributes('data-testid'))).toEqual(['user-message', 'compaction-line', 'user-message']);
    expect(app.get('[data-testid=compaction-line]').text()).toContain('Compacted 142k → 6.0k tokens');
    await app.get('[data-testid=compaction-line] button').trigger('click');
    await flushPromises();
    expect(document.querySelector('[data-testid=compaction-summary]')?.textContent).toContain('both questions');
    click('[data-testid=undo-compaction]');
    await flushPromises();
    expect(api.undoCompaction.calls[0]?.[0]).toEqual({ compaction: 'cmp_1' });
    expect(app.get('[data-testid=compaction-line]').text()).toContain('Undone');
  });

  it('says in the chat when an automatic compaction failed, not only on the Compact now button', async () => {
    const failed = compaction({ id: 'cmp_2', trigger: 'threshold', status: 'failed', before: 'msg_3', createdAt: 1_900, summary: '', tokensAfter: undefined, error: 'the model call failed: 400' });
    const { app } = await start('/chat/ses_1', (chatApi) => {
      chatApi.messages = fakeCaller<'messages'>(() => Promise.resolve({ items: [...conversation()].reverse() }));
      chatApi.compactions = fakeCaller<'compactions'>(() => Promise.resolve(compactionsView({ compactions: [failed] })));
    });
    expect(app.get('[data-testid=compaction-line]').text()).toContain('Couldn’t compact: the model call failed: 400');
  });
});

describe('switching a big chat to a smaller model', () => {
  it('asks first, then compacts with the current model and switches', async () => {
    const { api } = await start('/chat/ses_1?panel=model', (chatApi) => {
      chatApi.session = fakeCaller<'session'>(({ session: id }) => Promise.resolve(session({ id, model: { model: 'big/model' } })));
      chatApi.compactionCheck = fakeCaller<'compactionCheck'>(() => Promise.resolve({ needed: true, tokens: 90_000, window: 131_072, threshold: 70_000, model: 'big/model', target: 6_000, estimatedCost: 0.02 }));
    });
    click('[data-testid=model-picker] [data-model="meta/llama-free"]');
    await flushPromises();
    expect(api.compactionCheck.calls[0]?.[0]).toEqual({ session: 'ses_1', model: { model: 'meta/llama-free' } });
    expect(api.updateSession.calls).toHaveLength(0);
    const dialog = document.querySelector('[data-testid=confirm-switch]');
    expect(dialog?.textContent).toContain('about 90k tokens');
    expect(dialog?.textContent).toContain('about $0.02');
    click('[data-testid=confirm]', dialog ?? document);
    await flushPromises();
    expect(api.compact.calls[0]?.[0]).toEqual({ session: 'ses_1', switchTo: { model: 'meta/llama-free' } });
  });

  it('switches at once when the chat fits the new model', async () => {
    const { api } = await start('/chat/ses_1?panel=model');
    click('[data-testid=model-picker] [data-model="meta/llama-free"]');
    await flushPromises();
    expect(api.compact.calls).toHaveLength(0);
    expect(api.updateSession.calls[0]?.[0]).toMatchObject({ session: 'ses_1', model: { model: 'meta/llama-free' } });
  });
});

describe('compaction in Settings', () => {
  it('saves your own settings on Account, and the hub defaults on Hub for an admin', async () => {
    const { app, api } = await start('/settings/account');
    const mine = app.get('[data-testid=my-compaction-card]');
    expect(mine.text()).toContain('80% of the window');
    await mine.get('[data-testid=my-compaction-threshold] input').setValue('70');
    await mine.get('[data-testid=my-compaction-save]').trigger('click');
    await flushPromises();
    expect(api.setMyCompaction.calls[0]?.[0]).toEqual({ value: { threshold: 70 } });
    const { app: hub, api: hubApi } = await start('/settings/hub');
    await hub.get('[data-testid=hub-compaction-old] input').setValue('30');
    await hub.get('[data-testid=hub-compaction-save]').trigger('click');
    await flushPromises();
    expect(hubApi.setHubCompaction.calls[0]?.[0]).toEqual({ value: { oldChatMinutes: 30 } });
  });
});
