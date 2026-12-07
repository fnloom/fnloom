/**
 * Settings › Hub › Chat suggestions: an empty field is refused (never saved as 0), the read size stops at its cap, and
 * the card says each finished answer makes one more model call.
 */
import { MAX_CHAT_SUGGESTIONS_READ } from '@fnloom/core';
import { flushPromises, mount, RouterLinkStub } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';
import { STORES } from '../../state/stores.ts';
import { fakeStores } from '../../test/fakes.ts';
import ChatSuggestionsCard from './ChatSuggestionsCard.vue';

const mounted: { unmount: () => void }[] = [];
afterEach(() => { for (const card of mounted.splice(0)) { card.unmount(); } document.body.innerHTML = ''; });

async function card() {
  const fakes = fakeStores({ signedIn: true });
  const view = mount(ChatSuggestionsCard, { attachTo: document.body, global: { stubs: { RouterLink: RouterLinkStub }, provide: { [STORES]: fakes.stores } } });
  mounted.push(view);
  await flushPromises();
  return view;
}

describe('the chat suggestions card', () => {
  it('refuses an empty count or read size instead of saving 0', async () => {
    const view = await card();
    const save = view.get('[data-testid=save-chat-suggestions]');
    await view.get('[data-testid=chat-suggestions-count] input').setValue('5');
    expect(save.attributes('disabled')).toBeUndefined();
    await view.get('[data-testid=chat-suggestions-count] input').setValue('');
    expect(view.text()).toContain('A whole number from 0 to 10.');
    expect(save.attributes('disabled')).toBeDefined();
    await view.get('[data-testid=chat-suggestions-count] input').setValue('  ');
    expect(save.attributes('disabled')).toBeDefined();
    await view.get('[data-testid=chat-suggestions-count] input').setValue('0');
    expect(view.text()).not.toContain('A whole number from 0 to 10.');
    await view.get('[data-testid=chat-suggestions-chars] input').setValue('');
    expect(view.text()).toContain(`A whole number from 256 to ${MAX_CHAT_SUGGESTIONS_READ}.`);
    await view.get('[data-testid=chat-suggestions-chars] input').setValue(String(MAX_CHAT_SUGGESTIONS_READ + 1));
    expect(save.attributes('disabled')).toBeDefined();
  });

  it('says each finished answer makes one more model call', async () => {
    const view = await card();
    expect(view.text()).toContain('one extra model call');
  });
});
