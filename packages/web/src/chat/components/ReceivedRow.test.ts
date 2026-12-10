import { mount, RouterLinkStub } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';
import { CHAT_SEND_FN, type ChatMessage } from '@fnloom/core';
import { message } from '../test/fakes.ts';
import { threadItems } from '../logic/thread.ts';
import { lineDoneWords } from '../logic/runs.ts';
import ReceivedRow from './ReceivedRow.vue';

afterEach(() => { document.body.innerHTML = ''; });

/** A message another chat's subagent sent here. */
function received(): ChatMessage {
  return message({
    parts: [{ type: 'text', text: 'The launch moved to 12 March.\nPlease update the checklist.' }],
    received: { key: 'ses_sender', name: 'Research subagent', kind: 'subagent', sentAt: 1, run: 'run_send' },
  });
}

function row(collapsed: boolean) {
  return mount(ReceivedRow, { props: { message: received(), now: Date.now(), collapsed }, global: { stubs: { RouterLink: RouterLinkStub } } });
}

describe('ReceivedRow', () => {
  it('is one collapsed row naming the sending chat, linked to it, with no text', () => {
    const shown = row(true);
    expect(shown.get('[data-testid=received-row]').attributes('data-collapsed')).toBe('true');
    expect(shown.get('.words').text()).toBe('Received message from');
    expect(shown.get('[data-testid=received-from]').text()).toBe('Research subagent');
    expect(shown.getComponent(RouterLinkStub).props('to')).toMatchObject({ params: { session: 'ses_sender' } });
    expect(shown.get('.kind').text()).toBe('subagent');
    expect(shown.find('[data-testid=received-body]').exists()).toBe(false);
    expect(shown.get('[data-testid=received-toggle]').attributes('aria-expanded')).toBe('false');
  });

  it('shows the message once expanded, and asks to fold or open on a tap', async () => {
    const open = row(false);
    expect(open.get('[data-testid=received-body]').text()).toBe('The launch moved to 12 March.\nPlease update the checklist.');
    await open.get('[data-testid=received-toggle]').trigger('click');
    expect(open.emitted('toggle')).toEqual([[true]]);
    const closed = row(true);
    await closed.get('[data-testid=received-toggle]').trigger('click');
    expect(closed.emitted('toggle')).toEqual([[false]]);
  });

  it('is a row of its own in the thread, not a person\'s bubble', () => {
    const items = threadItems([message({ parts: [{ type: 'text', text: 'Hi.' }] }), received()], 'act_me', Date.now());
    expect(items.filter((item) => item.kind !== 'day').map((item) => item.kind)).toEqual(['user', 'received']);
  });

  it('a sent message\'s call row says where it went, and which chats the person skipped', () => {
    const sent = (name: string, key: string) => ({ key, name, outcome: 'sent', delivered: 'started', message: 'msg_1', note: 'Its agent starts answering.' });
    const outcome = { status: 'done' as const, result: { chats: [sent('Launch checklist', 'ses_a')], note: 'Sent to 1 chat.' } };
    expect(lineDoneWords({ fn: CHAT_SEND_FN, status: 'done', outcome })).toBe('Sent to Launch checklist');
    const some = { status: 'done' as const, result: { chats: [sent('Launch checklist', 'ses_a'), sent('Budget', 'ses_b'), { key: 'ses_c', name: 'Old notes', outcome: 'skipped', note: 'The person chose not to send it to this chat.' }], note: '' } };
    expect(lineDoneWords({ fn: CHAT_SEND_FN, status: 'done', outcome: some })).toBe('Sent to Launch checklist, Budget (skipped Old notes)');
    const none = { status: 'done' as const, result: { chats: [{ key: 'ses_c', name: 'Old notes', outcome: 'refused', note: 'archived' }], note: '' } };
    expect(lineDoneWords({ fn: CHAT_SEND_FN, status: 'done', outcome: none })).toBe('Not sent (couldn\'t send to Old notes)');
    expect(lineDoneWords({ fn: CHAT_SEND_FN, status: 'running' })).toBeUndefined();
  });
});
