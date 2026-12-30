/**
 * Inbound webhooks on the mock hub (`mockEvents.ts`), at desktop and phone, light and dark: Admin › Events › Webhooks
 * (every endpoint with its person, calls and state), making one (its URL shown once, hidden until revealed), a new URL
 * for one, deleting one after asking; "Who may make webhooks" in the events settings; and the Webhooks card in
 * Settings › Connections, which leads an admin to the admin page.
 */
import type { Page } from 'puppeteer';
import { check, count, feature, find, inEachScheme, open, settle, tid, type FeatureContext } from '../kit.ts';

/** How far the page reaches past the screen's right edge, in pixels. */
function overflow(page: Page): Promise<number> {
  return page.evaluate(() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - window.innerWidth);
}

async function fits(ctx: FeatureContext, where: string): Promise<void> {
  const past = await overflow(ctx.page);
  check(past <= 1, `${where}: nothing reaches past the screen's edge (it reaches ${String(past)}px past it)`);
}

export default feature({
  id: 'webhooks', ref: 'inbound webhooks (2026-12-29)', title: 'Inbound webhooks: the admin page, making one, the settings and the Settings card',
  viewports: ['desktop', 'phone'],
  mockOnly: 'the mock hub\'s webhook endpoints (mockEvents.ts)',
  async run(ctx) {
    const { page } = ctx;
    await inEachScheme(ctx, async (shot, scheme) => {
      await open(ctx, '/admin/events/webhooks', tid('webhook-list'));
      await settle(page, 400);
      check(await count(page, 'webhook-whk_github') === 1, 'the list shows the GitHub endpoint');
      check((await page.$eval(tid('webhook-whk_stripe'), (node) => node.textContent)).includes('2 refused'), 'a row says how many calls were refused');
      await fits(ctx, 'the webhooks page');
      await shot('list');

      // make one: its URL in the once-only dialog
      await page.type(`${tid('webhook-name')} input`, `Form tool (${scheme})`);
      await page.click(tid('webhook-create'));
      await find(page, 'secret-dialog');
      await page.click(tid('secret-reveal'));
      await settle(page, 300);
      check((await page.$eval(tid('secret-value'), (node) => node.textContent)).startsWith('https://hub.example.com/hooks/in/mockToken'), 'the dialog shows the new URL');
      await shot('made');
      await page.click(tid('secret-done'));
      await settle(page, 300);

      // a new URL for one, then deleting it after asking
      await page.click(tid('webhook-rotate-whk_github'));
      await find(page, 'secret-dialog');
      await settle(page, 300);
      await page.click(tid('secret-done'));
      await settle(page, 300);
      check((await page.$eval(tid('webhook-whk_github'), (node) => node.textContent)).includes('R0t8'), 'the row shows the new URL\'s last characters');
      // the one just made (each pass makes its own, on one mock)
      const before = await page.$$eval('[data-testid^="webhook-delete-whk_new"]', (nodes) => nodes.length);
      await page.click('[data-testid^="webhook-delete-whk_new"]');
      await find(page, 'confirm');
      await settle(page, 300);
      await shot('delete');
      await page.click(tid('confirm'));
      await settle(page, 500);
      check(await page.$$eval('[data-testid^="webhook-delete-whk_new"]', (nodes) => nodes.length) === before - 1, 'the deleted endpoint is gone');

      // who may make them
      await open(ctx, '/admin/events/settings', tid('events-settings-webhooks'));
      await page.$eval(tid('events-settings-webhooks'), (node) => { node.scrollIntoView({ block: 'center' }); });
      await settle(page, 300);
      await fits(ctx, 'the events settings');
      await shot('settings');

      // Settings › Connections: the way to the admin page
      await open(ctx, '/settings/connections', tid('webhooks-settings'));
      await page.$eval(tid('webhooks-settings'), (node) => { node.scrollIntoView({ block: 'center' }); });
      await settle(page, 300);
      await fits(ctx, 'Settings › Connections');
      await shot('settings-card');
    });
  },
});
