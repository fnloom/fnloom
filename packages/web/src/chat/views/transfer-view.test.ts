/**
 * Settings › Account › Your chats, through the whole app with fake stores: exporting every chat (with their files when
 * asked), and importing a ChatGPT export into a folder, with what it did and a link to the newest chat it made; a file
 * the hub refuses says why.
 */
import { ApiError } from '@ayepi/core/client';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMemoryHistory } from 'vue-router';
import App from '../../app/App.vue';
import { createAppRouter } from '../../app/router.ts';
import { STORES } from '../../state/stores.ts';
import { failingCaller, fakeStores } from '../../test/fakes.ts';

const mounted: { unmount: () => void }[] = [];

async function start(prepare: (api: ReturnType<typeof fakeStores>['chat']['api']) => void = () => undefined) {
  const fakes = fakeStores({ signedIn: true });
  prepare(fakes.chat.api);
  const router = createAppRouter(fakes.stores.session, createMemoryHistory());
  await router.push('/settings/account');
  await router.isReady();
  const app = mount(App, { attachTo: document.body, global: { plugins: [router], provide: { [STORES]: fakes.stores } } });
  mounted.push(app);
  await flushPromises();
  return { ...fakes, router, app, api: fakes.chat.api, toasts: () => fakes.stores.toasts.items.map((t) => `${t.title}: ${t.body ?? ''}`) };
}

/** Put a file in the card's file input, as choosing one does. */
async function choose(input: HTMLInputElement, file: File): Promise<void> {
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  input.dispatchEvent(new Event('change'));
  await flushPromises();
}

beforeEach(() => { document.body.innerHTML = ''; });
afterEach(() => { for (const app of mounted.splice(0)) { app.unmount(); } });

describe('Your chats in Settings', () => {
  it('exports every chat as a zip, with their files when asked', async () => {
    const { app, api, chat, toasts } = await start();
    const card = app.get('[data-testid=chat-transfer-card]');
    await card.get('[data-testid=export-all]').trigger('click');
    await flushPromises();
    await card.get('[data-testid=export-all-files] [role=switch]').trigger('click');
    await card.get('[data-testid=export-all]').trigger('click');
    await flushPromises();
    expect(api.chatsExport.calls.map((c) => c[0])).toEqual([{}, { files: true }]);
    expect(chat.downloads.opened.map((o) => o.url)).toEqual(['/_files/chats.zip', '/_files/chats.zip']);
    expect(toasts()).toContain('Chats exported: 3 chats in fnloom chats 2026-11-07.zip.');
  });

  it('imports an export into a folder, says what it did and links to the newest chat', async () => {
    const { app, api, chat, toasts } = await start();
    const card = app.get('[data-testid=chat-transfer-card]');
    expect(card.get('[data-testid=import-start]').attributes('disabled')).toBeDefined();
    await choose(card.get<HTMLInputElement>('[data-testid=import-input]').element, new File(['[]'], 'chatgpt-export.zip', { type: 'application/zip' }));
    expect(card.get('[data-testid=import-file]').text()).toContain('chatgpt-export.zip');
    await card.get('[data-testid=import-folder] input').setValue('Old ChatGPT');
    await card.get('[data-testid=import-archive] [role=switch]').trigger('click');
    await card.get('[data-testid=import-start]').trigger('click');
    await flushPromises();
    expect(chat.sender.sent).toHaveLength(1);
    expect(api.chatImport.calls[0]?.[0]).toMatchObject({ folder: 'Old ChatGPT', archive: false });
    expect(card.get('[data-testid=import-result]').text()).toContain('2 chats imported into “Old ChatGPT”; 1 chat imported before, left as they are.');
    expect(toasts().some((t) => t.startsWith('Import finished'))).toBe(true);
    expect(card.find('[data-testid=import-file]').exists()).toBe(false);
    expect(card.get('[data-testid=import-open]').attributes('href')).toBe('/chat/ses_imported');
  });

  it('says why a file can\'t be imported', async () => {
    const { app } = await start((api) => { api.chatImport = failingCaller<'chatImport'>(new ApiError(422, 'IMPORT_REFUSED', 'This file isn\'t a chat export fnloom knows.')); });
    const card = app.get('[data-testid=chat-transfer-card]');
    await choose(card.get<HTMLInputElement>('[data-testid=import-input]').element, new File(['hi'], 'notes.txt'));
    await card.get('[data-testid=import-start]').trigger('click');
    await flushPromises();
    expect(card.get('[data-testid=import-problem]').text()).toContain('isn\'t a chat export fnloom knows');
    expect(card.find('[data-testid=import-result]').exists()).toBe(false);
  });
});
