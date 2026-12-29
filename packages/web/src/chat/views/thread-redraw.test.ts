/**
 * What a streaming answer and the chat's clock redraw: words streaming into the newest answer redraw that answer only,
 * and the 1-second tick of a running turn redraws only what counts up (the live turn), never the settled answers and
 * questions above it or their markdown. Counted with an `updated` hook on every component of the app.
 */
import { MessageId, SessionId, type ChatMessage } from '@fnloom/core';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryHistory } from 'vue-router';
import type { ComponentPublicInstance } from 'vue';
import App from '../../app/App.vue';
import { createAppRouter } from '../../app/router.ts';
import { STORES } from '../../state/stores.ts';
import { fakeCaller, fakeStores } from '../../test/fakes.ts';
import { AGENT, message, session, T0 } from '../test/fakes.ts';

const S1 = SessionId.parse('ses_1');
const TURNS = 20;
const mounted: { unmount: () => void }[] = [];

/** Updates by component name since the last `reset`. */
const updates = new Map<string, number>();
const counted = {
  updated(this: ComponentPublicInstance) {
    const name = this.$options.name ?? (this.$options as { __name?: string }).__name ?? 'anonymous';
    updates.set(name, (updates.get(name) ?? 0) + 1);
  },
};
const count = (name: string): number => updates.get(name) ?? 0;

/** A long chat, every turn a question and a settled answer with some markdown, and the newest answer streaming. */
function conversation(): { readonly items: ChatMessage[]; readonly live: ChatMessage } {
  const items: ChatMessage[] = [];
  for (let i = 0; i < TURNS; i++) {
    const turn = `trn_${i}`;
    items.push(message({ id: `msg_q${i}`, turn, parts: [{ type: 'text', text: `Question ${i}` }], createdAt: T0 + i * 10_000 }));
    items.push(message({ id: `msg_a${i}`, turn, author: AGENT, role: 'assistant', parts: [{ type: 'text', text: `Answer **${i}**:\n\n- one\n- two\n\n\`\`\`ts\nconst x = ${i};\n\`\`\`` }], createdAt: T0 + i * 10_000 + 1 }));
  }
  items.push(message({ id: 'msg_qlive', turn: 'trn_live', parts: [{ type: 'text', text: 'And now?' }], createdAt: T0 + TURNS * 10_000 }));
  const live = message({ id: 'msg_live', turn: 'trn_live', author: AGENT, role: 'assistant', status: 'streaming', parts: [{ type: 'text', text: 'Working' }], createdAt: T0 + TURNS * 10_000 + 1 });
  items.push(live);
  return { items, live };
}

async function start() {
  const fakes = fakeStores({ signedIn: true });
  const { items } = conversation();
  fakes.chat.api.session = fakeCaller<'session'>(({ session: id }) => Promise.resolve(session({ id, status: 'running' })));
  fakes.chat.api.messages = fakeCaller<'messages'>(() => Promise.resolve({ items: [...items].reverse() }));
  const router = createAppRouter(fakes.stores.session, createMemoryHistory());
  await router.push('/chat/ses_1');
  await router.isReady();
  const app = mount(App, { attachTo: document.body, global: { plugins: [router], provide: { [STORES]: fakes.stores }, mixins: [counted] } });
  mounted.push(app);
  await flushPromises();
  return { app, push: (event: Parameters<typeof fakes.chat.sessionEvents.push>[1]) => { fakes.chat.sessionEvents.push(S1, event); } };
}

/** Wait past a frame, so streamed words are drawn. */
const frame = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 40); });

beforeEach(() => { document.body.innerHTML = ''; });
afterEach(() => { for (const app of mounted.splice(0)) { app.unmount(); } vi.useRealTimers(); });

describe('redrawing a long chat', () => {
  it('redraws only the streaming answer as words arrive', async () => {
    const { app, push } = await start();
    expect(app.findAll('[data-testid=user-message]')).toHaveLength(TURNS + 1);
    await frame();
    await flushPromises();
    updates.clear();
    const id = MessageId.parse('msg_live');
    for (let i = 0; i < 10; i++) {
      push({ type: 'token', message: id, text: ` word${i}` });
      await frame();
      await flushPromises();
    }
    expect(app.text()).toContain('word9');
    // one answer streams: it redraws once per frame (and on a tick or two of its 1-second clock), and none of the
    // settled answers or questions redraw (the 20 of each redrew on every frame before)
    expect(count('AssistantAnswer')).toBeLessThanOrEqual(13);
    expect(count('UserMessage')).toBe(0);
    expect(count('UiCodeBlock')).toBe(0);
  });

  it("doesn't redraw settled answers on the running turn's 1-second tick", async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: T0 + TURNS * 10_000 + 5_000 });
    const { app } = await start();
    expect(app.findAll('[data-testid=user-message]')).toHaveLength(TURNS + 1);
    await flushPromises();
    updates.clear();
    for (let i = 0; i < 5; i++) {
      vi.advanceTimersByTime(1_000);
      await flushPromises();
    }
    // the live answer counts up; settled answers and every question stay as they are
    expect(count('AssistantAnswer')).toBeGreaterThan(0);
    expect(count('AssistantAnswer')).toBeLessThanOrEqual(5);
    expect(count('UserMessage')).toBe(0);
    expect(count('UiCodeBlock')).toBe(0);
  });
});
