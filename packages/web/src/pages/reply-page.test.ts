/**
 * The reply page of a chat notice (`/reply?n=<id>`): it shows the notice and its chat, sends a button or a reply into
 * the chat with the person's own sign-in, and says so once it went; a notice that takes no answer says why.
 */
import { flushPromises, mount, RouterLinkStub } from '@vue/test-utils';
import { SessionId } from '@fnloom/core';
import { afterEach, describe, expect, it } from 'vitest';
import { reactive } from 'vue';
import { routeLocationKey } from 'vue-router';
import { STORES } from '../state/stores.ts';
import { fakeApi, fakeCaller, fakeStores } from '../test/fakes.ts';
import ReplyPage from './ReplyPage.vue';

/** vue-router's route injection key, typed as the symbol it is (`provide` takes symbol keys). */
const ROUTE_KEY = typeof routeLocationKey === 'symbol' ? routeLocationKey : Symbol('route');

const mounted: { unmount: () => void }[] = [];
afterEach(() => { for (const page of mounted.splice(0)) { page.unmount(); } document.body.innerHTML = ''; });

async function page(api = fakeApi(), query: Record<string, string> = { n: 'ntf_1' }) {
  const fakes = fakeStores({ signedIn: true, api });
  const view = mount(ReplyPage, {
    attachTo: document.body,
    global: { stubs: { RouterLink: RouterLinkStub }, provide: { [STORES]: fakes.stores, [ROUTE_KEY]: reactive({ query, params: {}, path: '/reply' }) } },
  });
  mounted.push(view);
  await flushPromises();
  return { view, api };
}

describe('the reply page', () => {
  it('shows the notice and its chat, and sends a reply into the chat', async () => {
    const { view, api } = await page();
    expect(view.get('[data-testid=reply-card]').text()).toContain('Deploy waiting');
    expect(view.text()).toContain('From the chat “Deploys”');
    expect(view.get('[data-testid=reply-body]').text()).toBe('Deploy 2.4?');
    const send = view.get('[data-testid=reply-send]');
    expect(send.attributes('disabled')).toBeDefined();
    await view.get('[data-testid=reply-text] textarea').setValue('Ship it after 9.');
    await view.get('form').trigger('submit');
    await flushPromises();
    expect(api.notifications.answerNotification.calls[0]?.[0]).toEqual({ notification: 'ntf_1', reply: 'Ship it after 9.' });
    expect(view.get('[data-testid=reply-sent]').text()).toContain('went to “Deploys”');
    expect(view.find('[data-testid=reply-text]').exists()).toBe(false);
  });

  it('sends a button\'s answer', async () => {
    const { view, api } = await page();
    await view.get('[data-testid=reply-action-deploy]').trigger('click');
    await flushPromises();
    expect(api.notifications.answerNotification.calls[0]?.[0]).toEqual({ notification: 'ntf_1', action: 'deploy' });
    expect(view.get('[data-testid=reply-sent]').text()).toContain('“Deploy”');
  });

  it('says why a notice takes no answer, and when the link names none', async () => {
    const api = fakeApi();
    api.notifications.noticeReply = fakeCaller<'noticeReply'>(({ notification }) => Promise.resolve({
      notification, title: 'Old', body: 'Old news', chat: { session: SessionId.parse('ses_1'), title: 'Deploys' }, actions: [], reply: true, closed: 'It expired. Answer in the chat instead.',
    }));
    const { view } = await page(api);
    expect(view.get('[data-testid=reply-closed]').text()).toContain('It expired');
    expect(view.find('[data-testid=reply-text]').exists()).toBe(false);
    const none = await page(fakeApi(), {});
    expect(none.view.get('[data-testid=reply-missing]').text()).toContain('names no notification');
  });
});
