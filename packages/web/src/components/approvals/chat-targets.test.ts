/**
 * `hub/chat_send`'s card: each chat it names with a tick (the archived one marked, the one that can't take it without a
 * tick, saying why), all ticked to start; Send sends the ticked keys as the answer, waits while none is ticked; Deny
 * sends none; the card may be remembered ("Always"), unlike other cards with a preview.
 */
import { CHAT_SEND_FN, type ApprovalPreview, type ChatSendTarget, type ProposalAsk } from '@fnloom/core';
import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import { nextTick } from 'vue';
import ApprovalCard from './ApprovalCard.vue';
import { isRememberable } from './rules.ts';

const CHATS: ChatSendTarget[] = [
  { key: 'ses_a', name: 'Launch checklist', kind: 'chat', status: 'idle', updated: '3 min ago', updatedAt: 1, delivery: 'started' },
  { key: 'ses_b', name: 'Budget review', kind: 'chat', status: 'running', updated: 'just now', updatedAt: 2, delivery: 'joined' },
  { key: 'ses_c', name: 'Old notes', kind: 'chat', status: 'idle', archived: true, updated: '9 days ago', updatedAt: 0, delivery: 'started', unticked: 'archived' },
  { key: 'run_x', name: 'Notes digest', cantSend: 'It isn\'t a chat.' },
];
const PREVIEW: ApprovalPreview = { title: 'Send a message to 3 chats?', irreversible: false, parts: [{ type: 'chats', chats: CHATS }, { type: 'text', text: '**Message**\n\n> Friday.' }] };
const values = { ses_a: 'ses_a', ses_b: 'ses_b', ses_c: 'ses_c' };
const ASK: ProposalAsk = { type: { name: 'list', generic: { V: { name: 'enum', generic: { V: { name: 'text' } }, options: { values } } }, options: { minLength: 1 } }, into: 'to', label: 'Send to', remember: true };

function card() {
  return mount(ApprovalCard, { props: { fn: CHAT_SEND_FN, description: '', args: { to: ['ses_a', 'ses_b', 'ses_c', 'run_x'], text: 'Friday.' }, preview: PREVIEW, ask: ASK, rememberable: true } });
}

describe('the chat_send card', () => {
  it('lists each chat with what sending does there, ticks the ones that can take it, and marks the archived one', () => {
    const view = card();
    const rows = view.findAll('[data-testid=chat-target]');
    expect(rows).toHaveLength(4);
    expect(view.findAll('[data-testid=chat-target-tick]')).toHaveLength(3);
    expect(view.findAll('[data-testid=chat-target-archived]')).toHaveLength(1);
    expect(rows[0]?.text()).toContain('Updated 3 min ago');
    expect(rows[0]?.text()).toContain('Starts a new turn (paid)');
    expect(rows[1]?.text()).toContain('Joins the turn it is running');
    expect(rows[3]?.text()).toContain('Can\'t send: It isn\'t a chat.');
    // the chats aren't listed twice, nor the raw args
    expect(view.findAll('[data-testid=chat-targets]')).toHaveLength(1);
    expect(view.find('[data-testid=approval-args]').exists()).toBe(false);
  });

  it('sends the ticked chats as the answer, and waits while none is ticked', async () => {
    const view = card();
    await nextTick();
    const ticks = view.findAll('[data-testid=chat-target-tick]');
    // the archived chat starts unticked, saying why; the count follows
    expect(view.findAll('[data-testid=chat-target-unticked]').map((one) => one.text())).toEqual(['Left unticked: archived']);
    expect((ticks[2]?.element as HTMLInputElement).checked).toBe(false);
    expect(view.get('[data-testid=chat-targets-count]').text()).toBe('2 of 3 ticked');
    await view.findAll('button').find((button) => button.text() === 'Send')?.trigger('click');
    expect(view.emitted('decide')?.[0]).toEqual([true, 'once', '', ['ses_a', 'ses_b']]);
    // ticking it adds it
    await ticks[2]?.setValue(true);
    expect(view.get('[data-testid=chat-targets-count]').text()).toBe('3 of 3 ticked');
    await view.findAll('button').find((button) => button.text() === 'Send')?.trigger('click');
    expect(view.emitted('decide')?.[1]).toEqual([true, 'once', '', ['ses_a', 'ses_b', 'ses_c']]);
    await ticks[2]?.setValue(false);
    await ticks[0]?.setValue(false);
    await ticks[1]?.setValue(false);
    await view.findAll('button').find((button) => button.text() === 'Send')?.trigger('click');
    expect(view.emitted('decide')).toHaveLength(2);
    expect(view.findAll('button').find((button) => button.text() === 'Send')?.attributes('disabled')).toBeDefined();
  });

  it('may be remembered, though it has a preview', () => {
    expect(isRememberable({ preview: PREVIEW, ask: ASK })).toBe(true);
    expect(isRememberable({ preview: PREVIEW })).toBe(false);
    expect(isRememberable({ preview: PREVIEW, ask: { ...ASK, remember: undefined } })).toBe(false);
  });
});
