import { SystemName, type ChatMessage } from '@fnloom/core';
import { mount, RouterLinkStub } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import { links } from '../../app/routes.ts';
import type { HeldSystem } from '../logic/held.ts';
import { message, T0 } from '../test/fakes.ts';
import AssistantAnswer from './AssistantAnswer.vue';

const stubs = { RouterLink: RouterLinkStub };
const database = SystemName.parse('database');

function answer(held: readonly HeldSystem[], canReview: boolean) {
  const m = message({ role: 'assistant', author: 'act_agent', turn: 'trn_a', parts: [{ type: 'text', text: 'I can\'t make the table yet.' }] });
  return mount(AssistantAnswer, {
    props: {
      messages: [m], authorName: 'Chat agent', now: T0, streaming: false, failed: false, runsOf: (_: ChatMessage) => [],
      collapsed: () => true, viewOf: () => undefined, attachmentView: () => undefined, actions: [], canReview, held,
    },
    global: { stubs },
  });
}

describe('held-system banner on an answer', () => {
  const held = [{ system: database, fns: ['database/create_table', 'database/insert_rows'] }];

  it('shows one banner per held system it is given, linking an admin to its pending review', () => {
    const wrapper = answer(held, true);
    const banners = wrapper.findAll('[data-testid=held-banner]');
    expect(banners.map((b) => b.attributes('data-system'))).toEqual(['database']);
    expect(banners[0]?.text()).toContain('database has changes waiting for review');
    expect(banners[0]?.text()).toContain('Create table and Insert rows are off until then.');
    // each held fn is named in words, its qualified name on hover, never a pill that opens the fn window
    expect(banners[0]?.findAll('[data-testid=fn-pill]')).toHaveLength(0);
    expect(banners[0]?.findAll('.fn').map((fn) => fn.attributes('title'))).toEqual(['database/create_table', 'database/insert_rows']);
    expect(wrapper.findComponent(RouterLinkStub).props('to')).toEqual(links.review(database, 'pending'));
  });

  it('tells someone who can\'t review that it waits for an admin, without the link', () => {
    const wrapper = answer(held, false);
    expect(wrapper.find('[data-testid=held-banner]').text()).toContain('database waits for an admin to review its changes');
    expect(wrapper.find('[data-testid=held-review]').exists()).toBe(false);
  });

  it('asks to dismiss a system\'s banner from its ×', async () => {
    const wrapper = answer(held, true);
    await wrapper.get('[data-testid=held-dismiss]').trigger('click');
    expect(wrapper.emitted('dismissHeld')).toEqual([[database]]);
  });

  it('shows none when given none', () => {
    expect(answer([], true).find('[data-testid=held-banner]').exists()).toBe(false);
  });
});
