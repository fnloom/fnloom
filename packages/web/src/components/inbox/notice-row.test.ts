/** A chat notice in the Inbox: Urgent, its buttons and Reply until answered; a press goes into the chat and settles it. */
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';
import { ActorId, Notification } from '@fnloom/core';
import { STORES } from '../../state/stores.ts';
import { fakeApi, fakeStores } from '../../test/fakes.ts';
import NotificationRow from './NotificationRow.vue';

const mounted: { unmount: () => void }[] = [];
afterEach(() => { for (const row of mounted.splice(0)) { row.unmount(); } document.body.innerHTML = ''; });

const NOTICE = Notification.parse({
  id: 'ntf_1', user: ActorId.parse('act_admin'), reason: 'chat-notice', title: 'Deploy waiting', body: 'Deploy 2.4?', link: { session: 'ses_1' }, read: false, pushed: true,
  urgency: 'high', actions: [{ id: 'deploy', title: 'Deploy' }], reply: true, createdAt: 0,
});

async function row(notification: Notification = NOTICE) {
  const api = fakeApi();
  const fakes = fakeStores({ signedIn: true, api });
  fakes.stores.inbox.items.value = [notification];
  const view = mount(NotificationRow, { props: { notification, now: 0 }, attachTo: document.body, global: { provide: { [STORES]: fakes.stores } } });
  mounted.push(view);
  await flushPromises();
  return { view, api, stores: fakes.stores };
}

describe('a chat notice in the Inbox', () => {
  it('is marked Urgent and offers its buttons and Reply', async () => {
    const { view } = await row();
    expect(view.get('[data-testid=notification-urgent]').text()).toBe('Urgent');
    expect(view.get('[data-testid=notification-action-deploy]').text()).toBe('Deploy');
    expect(view.find('[data-testid=notification-reply]').exists()).toBe(true);
    expect(view.get('[data-testid=notification-reason]').text()).toContain('From a chat');
  });

  it('sends a press into the chat and shows it answered', async () => {
    const { view, api, stores } = await row();
    await view.get('[data-testid=notification-action-deploy]').trigger('click');
    await flushPromises();
    expect(api.notifications.answerNotification.calls[0]?.[0]).toEqual({ notification: 'ntf_1', action: 'deploy' });
    expect(stores.inbox.items.value[0]).toMatchObject({ read: true, resolved: 'Answered: Deploy', answered: { action: 'Deploy' } });
  });

  it('offers nothing once answered, and nothing for a plain notification', async () => {
    const answered = await row({ ...NOTICE, resolved: 'Answered: Deploy', answered: { at: 1, action: 'Deploy' } });
    expect(answered.view.find('[data-testid=notification-answers]').exists()).toBe(false);
    expect(answered.view.find('[data-testid=notification-urgent]').exists()).toBe(false);
    const { actions: _a, reply: _r, urgency: _u, ...plain } = NOTICE;
    const other = await row({ ...plain, reason: 'turn-finished' });
    expect(other.view.find('[data-testid=notification-answers]').exists()).toBe(false);
  });
});
