/**
 * The request cost warning (plan 2026-12-11): an admin sets a threshold in Settings › Hub, "Warn before costly
 * requests"; then a draft estimated over it shows a quiet line above the message box, "This request may be above the
 * $0.10 threshold", whose tap opens the estimate (model, tokens, why cached) and whose × hides it for this draft. The
 * threshold is turned off again at the end, so other features see the hub as it was.
 */
import type { Page } from 'puppeteer';
import { check, clearComposer, compose, feature, find, open, openSession, settle, textOf, tid, type FeatureContext } from '../kit.ts';

/** Set the threshold in Settings › Hub ('' turns it off). */
async function setThreshold(ctx: FeatureContext, value: string, shot?: string): Promise<void> {
  const { page } = ctx;
  await open(ctx, '/settings/hub', 'main');
  await find(page, 'request-warning-card');
  await page.evaluate(() => { document.querySelector('[data-testid=request-warning-card]')?.scrollIntoView({ block: 'center' }); });
  const input = await inputOf(page);
  await input.click({ count: 3 });
  await page.keyboard.press('Backspace');
  if (value !== '') { await input.type(value); }
  await settle(page, 200);
  const disabled = await page.$eval(tid('request-warning-save'), (el) => el.hasAttribute('disabled'));
  if (!disabled) { await page.click(tid('request-warning-save')); }
  await settle(page, 500);
  if (shot !== undefined) { await ctx.shot(shot); }
}

/** The threshold's text box (the test id may sit on the field around it). */
async function inputOf(page: Page) {
  const handle = await page.waitForSelector(`${tid('request-warning-input')} input, input${tid('request-warning-input')}`, { visible: true });
  if (handle === null) { throw new Error('no threshold box'); }
  return handle;
}

export default feature({
  id: 'cost-warning', ref: 'plan 2026-12-11 cost threshold', title: 'Warn before costly requests: the threshold and the line above the message box',
  viewports: ['desktop', 'phone'],
  async run(ctx) {
    const { page } = ctx;
    await setThreshold(ctx, '0.10', 'threshold-setting');
    check((await textOf(page, 'request-warning-card')).includes('On: warns above $0.10 a request'), 'the card says the threshold is on');

    await openSession(ctx);
    await compose(page, 'Read every file in the repo and plan the migration');
    const warning = await find(page, 'cost-warning', 10_000);
    await settle(page, 300);
    check((await textOf(page, 'cost-warning-text')).includes('This request may be above the $0.10 threshold'), 'the warning names the threshold');
    const fits = await warning.evaluate((el) => {
      const box = el.getBoundingClientRect();
      const composer = document.querySelector('[data-testid=composer]')?.getBoundingClientRect();
      return composer !== undefined && box.bottom <= composer.top + 1 && box.left >= 0 && box.right <= window.innerWidth + 1 && box.top >= (window.visualViewport?.offsetTop ?? 0) - 1;
    });
    check(fits, 'the warning sits above the message box, on screen');
    await ctx.shot('warning');

    await page.click(tid('cost-warning-text'));
    await find(page, 'cost-warning-details');
    await settle(page, 300);
    const details = await textOf(page, 'cost-warning-details');
    check(details.includes('Model: claude-opus-5-5'), 'the details name the model');
    check(details.includes('of them cached'), 'the details say how much is cached');
    check(details.includes('the last request was 3 min ago'), 'the details say why it is cached');
    await ctx.shot('details');

    await page.click(tid('cost-warning-dismiss'));
    await settle(page, 300);
    check(await page.$(tid('cost-warning')) === null, 'dismissed, it is gone for this draft');
    await page.type(tid('composer-input'), ' and the docs');
    await settle(page, 1_400);
    check(await page.$(tid('cost-warning')) === null, 'it stays hidden while the same draft is written');
    await clearComposer(page);

    await setThreshold(ctx, '');
  },
});
