/**
 * Chat suggestions as people use them: one is the message box's placeholder (Enter sends it, Tab fills it in, Send on
 * a phone sends it); several are buttons under the last answer that send on a click and go away; a reload shows them
 * again; sending anything clears them. The composer's keys are checked on the component itself too.
 */
import { SessionId, TurnId, type ChatMessage } from '@fnloom/core';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMemoryHistory } from 'vue-router';
import App from '../../app/App.vue';
import { createAppRouter } from '../../app/router.ts';
import { STORES } from '../../state/stores.ts';
import { fakeCaller, fakeStores } from '../../test/fakes.ts';
import Composer from '../components/Composer.vue';
import { AGENT, message, session, T0 } from '../test/fakes.ts';

const S1 = SessionId.parse('ses_1');
const TURN = TurnId.parse('trn_1');
const mounted: { unmount: () => void }[] = [];

/** Your question and the agent's answer. */
function conversation(): ChatMessage[] {
  return [
    message({ id: 'msg_ask', turn: 'trn_1', parts: [{ type: 'text', text: 'Plan my week' }] }),
    message({ id: 'msg_ans', turn: 'trn_1', author: AGENT, role: 'assistant', parts: [{ type: 'text', text: 'Here is a plan. Want me to add it to your calendar?' }] }),
  ];
}

/** The app at ses_1, its session carrying `stored` suggestions (none when empty). */
async function start(stored: readonly string[] = []) {
  const fakes = fakeStores({ signedIn: true });
  const api = fakes.chat.api;
  api.messages = fakeCaller<'messages'>(() => Promise.resolve({ items: conversation().reverse() }));
  api.session = fakeCaller<'session'>(({ session: id }) => Promise.resolve(session({ id, ...(stored.length === 0 ? {} : { chatSuggestions: { texts: [...stored], turn: TURN, at: T0 } }) })));
  const router = createAppRouter(fakes.stores.session, createMemoryHistory());
  await router.push('/chat/ses_1');
  await router.isReady();
  const app = mount(App, { attachTo: document.body, global: { plugins: [router], provide: { [STORES]: fakes.stores } } });
  mounted.push(app);
  await flushPromises();
  const sent = (): string[] => api.send.calls.map(([body]) => body.parts.map((part) => (part.type === 'text' ? part.text : '')).join(''));
  return { ...fakes, app, api, sent, push: (texts: string[], turn: TurnId = TURN) => { fakes.chat.sessionEvents.push(S1, { type: 'chat-suggestions', texts, turn }); } };
}

const key = (el: Element, k: string, over: KeyboardEventInit = {}): void => { el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...over })); };
const box = (app: { get: (selector: string) => { element: Element } }): HTMLTextAreaElement => {
  const el = app.get('[data-testid=composer-input]').element;
  if (!(el instanceof HTMLTextAreaElement)) { throw new Error('no textarea'); }
  return el;
};

beforeEach(() => { document.body.innerHTML = ''; });
afterEach(() => { for (const app of mounted.splice(0)) { app.unmount(); } });

describe('several chat suggestions', () => {
  it('show as buttons under the last answer, live; a click sends one as your message and they go away', async () => {
    const { app, push, sent } = await start();
    expect(app.find('[data-testid=chat-suggestions]').exists()).toBe(false);
    push(['Yes, add it', 'Make it lighter', 'Start on Tuesday']);
    await flushPromises();
    const group = app.get('[data-testid=chat-suggestions]');
    expect(group.attributes('role')).toBe('group');
    expect(group.attributes('aria-label')).toBe('Suggested replies');
    const buttons = app.findAll('[data-testid=chat-suggestion]');
    expect(buttons.map((b) => b.text())).toEqual(['Yes, add it', 'Make it lighter', 'Start on Tuesday']);
    expect(buttons.every((b) => b.element.tagName === 'BUTTON')).toBe(true);
    await buttons[1]?.trigger('click');
    await flushPromises();
    expect(sent()).toEqual(['Make it lighter']);
    expect(app.find('[data-testid=chat-suggestions]').exists()).toBe(false);
  });

  it('come back on a reload, and go away once you type and send something else', async () => {
    const { app, sent } = await start(['Yes, add it', 'No thanks']);
    expect(app.findAll('[data-testid=chat-suggestion]').map((b) => b.text())).toEqual(['Yes, add it', 'No thanks']);
    // the box keeps its usual placeholder while there are several
    expect(box(app).placeholder).not.toBe('Yes, add it');
    await app.get('[data-testid=composer-input]').setValue('Something else');
    await app.get('[data-testid=send]').trigger('click');
    await flushPromises();
    expect(sent()).toEqual(['Something else']);
    expect(app.find('[data-testid=chat-suggestions]').exists()).toBe(false);
  });

  it('send the one clicked without touching what you were typing', async () => {
    const { app, push, sent } = await start();
    await app.get('[data-testid=composer-input]').setValue('my half-written thought');
    push(['Yes, add it', 'Make it lighter']);
    await flushPromises();
    await app.findAll('[data-testid=chat-suggestion]')[1]?.trigger('click');
    await flushPromises();
    expect(sent()).toEqual(['Make it lighter']);
    expect(box(app).value).toBe('my half-written thought');
  });

  it('are ignored when they arrive late, for a turn that is no longer the newest', async () => {
    const { app, push } = await start();
    push(['Old one', 'Old two'], TurnId.parse('trn_0'));
    await flushPromises();
    expect(app.find('[data-testid=chat-suggestions]').exists()).toBe(false);
    push(['New one', 'New two']);
    await flushPromises();
    expect(app.findAll('[data-testid=chat-suggestion]').map((b) => b.text())).toEqual(['New one', 'New two']);
  });

  it('go away when the hub clears them', async () => {
    const { app, push } = await start(['A', 'B']);
    push([]);
    await flushPromises();
    expect(app.find('[data-testid=chat-suggestions]').exists()).toBe(false);
  });
});

describe('one chat suggestion', () => {
  it('is the placeholder: Enter on the empty box sends it', async () => {
    const { app, push, sent } = await start();
    push(['Yes, add it']);
    await flushPromises();
    expect(app.find('[data-testid=chat-suggestions]').exists()).toBe(false);
    expect(box(app).placeholder).toBe('Yes, add it');
    expect(app.get('[data-testid=composer-suggestion]').text()).toContain('Enter sends it; Tab puts it in the box');
    key(box(app), 'Enter');
    await flushPromises();
    expect(sent()).toEqual(['Yes, add it']);
    expect(box(app).placeholder).not.toBe('Yes, add it');
  });

  it('fills the empty box on Tab, to change before sending', async () => {
    const { app, sent } = await start(['Yes, add it']);
    key(box(app), 'Tab');
    await flushPromises();
    expect(box(app).value).toBe('Yes, add it');
    expect(sent()).toEqual([]);
  });
});

describe('the composer with a suggestion', () => {
  const base = {
    text: '', placeholder: 'Message', tokens: [], canSend: false, sending: false, running: false, paused: false, stopping: false,
    picker: { open: false, kind: undefined, items: [], active: 0, loading: false }, files: [], replyAll: { shown: false, on: false }, answerers: '',
    canAttach: true, voice: { available: false, state: 'idle' as const, startedAt: 0, problem: '', heard: '' }, now: T0, touch: false, suggestion: 'Show me more',
  };

  it('sends it on Enter and fills it on Tab only while the box is empty; Shift+Tab still moves on', () => {
    const composer = mount(Composer, { props: base, attachTo: document.body });
    const area = composer.get('textarea').element;
    expect(composer.get('textarea').attributes('placeholder')).toBe('Show me more');
    expect(composer.get('textarea').attributes('aria-describedby')).toBeDefined();
    key(area, 'Tab');
    key(area, 'Tab', { shiftKey: true });
    key(area, 'Enter');
    expect(composer.emitted('suggestion')).toEqual([['Show me more', 'fill'], ['Show me more', 'send']]);
    expect(composer.emitted('send')).toBeUndefined();
    composer.unmount();

    const typed = mount(Composer, { props: { ...base, text: 'my own words', canSend: true }, attachTo: document.body });
    expect(typed.get('textarea').attributes('placeholder')).toBe('Message');
    key(typed.get('textarea').element, 'Enter');
    key(typed.get('textarea').element, 'Tab');
    expect(typed.emitted('send')).toHaveLength(1);
    expect(typed.emitted('suggestion')).toBeUndefined();
    typed.unmount();
  });

  it('sends it with the Send button on a phone, where Enter breaks the line', async () => {
    const phone = mount(Composer, { props: { ...base, touch: true }, attachTo: document.body });
    key(phone.get('textarea').element, 'Enter');
    expect(phone.emitted('suggestion')).toBeUndefined();
    const send = phone.get('[data-testid=send]');
    expect(send.attributes('disabled')).toBeUndefined();
    expect(send.attributes('aria-label')).toBe('Send the suggestion: Show me more');
    await send.trigger('click');
    expect(phone.emitted('suggestion')).toEqual([['Show me more', 'send']]);
    phone.unmount();
  });
});
