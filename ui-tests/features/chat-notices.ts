/**
 * Chat notices (`hub/notify_me`, plan 2026-12-11): the Inbox shows an urgent notice with its buttons and one that takes a
 * reply; a button answers it there; the reply page shows the notice with its buttons and a text box and sends a reply;
 * Settings › Notifications has "Let chats notify me" with quiet hours, and Settings › Hub the admin's chat
 * notification settings.
 */
import { check, feature, open, settle, tid } from '../kit.ts';

export default feature({
  id: 'chat-notices', ref: 'plan 2026-12-11 notify me', title: 'Chat notices: the Inbox item, the reply page and their settings', viewports: ['desktop', 'phone'],
  async run(ctx) {
    const { page } = ctx;
    await open(ctx, '/inbox', tid('notification-ntf_notice_deploy'));
    await settle(page, 600);
    await ctx.shot('inbox');
    const urgent = tid('notification-ntf_notice_deploy');
    check(await page.$(`${urgent} ${tid('notification-urgent')}`) !== null, 'the urgent notice is marked Urgent');
    check(await page.$(`${urgent} ${tid('notification-action-deploy')}`) !== null, 'the notice shows its Deploy button');
    check(await page.$(`${tid('notification-ntf_notice_venue')} ${tid('notification-reply')}`) !== null, 'the notice that takes a reply shows Reply');
    await page.click(`${urgent} ${tid('notification-action-hold')}`);
    await settle(page, 800);
    check(await page.$(`${urgent} ${tid('notification-answers')}`) === null, 'an answered notice offers its buttons no more');
    await ctx.shot('answered');

    await open(ctx, '/reply?n=ntf_notice_venue', tid('reply-card'));
    await settle(page, 400);
    await ctx.shot('reply');
    check((await page.$eval(tid('reply-card'), (el) => el.textContent)).includes('Which venue?'), 'the reply page shows the notice');
    await page.type(`${tid('reply-text')} textarea`, 'Book the first one, for 12 people.');
    await page.click(tid('reply-send'));
    await page.waitForSelector(tid('reply-sent'));
    await ctx.shot('reply-sent');

    await open(ctx, '/settings/notifications', tid('chat-notices-card'));
    await settle(page, 400);
    await (await page.$(tid('chat-notices-card')))?.scrollIntoView();
    await ctx.shot('settings');
    check(await page.$(tid('chat-notices-from')) !== null, 'quiet hours show their times');

    await open(ctx, '/settings/hub', tid('notify-me-card'));
    await (await page.$(tid('notify-me-card')))?.scrollIntoView();
    await settle(page, 400);
    await ctx.shot('admin');
    check(await page.$(tid('notify-me-per-chat')) !== null, 'the admin card sets the limit per chat');
  },
});
