/**
 * A marketplace listing's details page (Browse systems › Details), at desktop and phone, light and dark: the web
 * system (Free, with its config page's screenshot, its README and its fns with what each can do) and Google Calendar
 * (its Google sign-in with each scope in words, the fewer scopes through fnloom Connect, and changes that ask first and
 * send); a screenshot opens large; a listing nobody packaged says why it has no details. The mock answers each with
 * what it works out from the system's own folder (`ui-tests/system-configs/marketplace.ts`).
 */
import type { Page } from 'puppeteer';
import { check, feature, find, inEachScheme, open, settle, show, tid } from '../kit.ts';

/** Scroll the page and every scroller in it back to the top. */
async function toTop(page: Page): Promise<void> {
  await page.evaluate(() => { for (const el of [document.scrollingElement, ...document.querySelectorAll('*')]) { if (el !== null && el.scrollTop > 0) el.scrollTop = 0; } });
}

export default feature({
  id: 'marketplace-details', ref: 'marketplace details (2026-12-11)', title: 'A marketplace listing’s details: fns, sign-ins, README and screenshots',
  viewports: ['desktop', 'phone'],
  mockOnly: 'the mock works out each listing’s details from the systems’ own folders',
  async run(ctx) {
    const { page } = ctx;
    // from the list: the card's Details leads to the page
    await open(ctx, '/admin/browse-systems?show=all', tid('listings'));
    await show(page, tid('open-details-web'));
    await page.click(tid('open-details-web'));
    await find(page, 'marketplace-details');
    await settle(page, 500);
    check(page.url().includes('/admin/browse-systems/public/web'), 'Details opens the listing’s page');
    const facts = await page.$eval(tid('details-facts'), (el) => el.textContent);
    check(facts.includes('Free'), 'the web system shows as Free');
    check(await page.$(tid('details-readme')) !== null, 'its README is drawn');
    check(await page.$(`${tid('details-fn-search')} [data-ability="read"]`) !== null, 'web/search shows it only reads');
    await inEachScheme(ctx, async (shot) => {
      await toTop(page);
      await settle(page, 300);
      await shot('web-top');
      await show(page, tid('details-readme'));
      await shot('web-readme');
      await show(page, tid('details-fns'));
      await shot('web-fns');
    });
    // a screenshot opens large
    await show(page, tid('details-screenshot'));
    await page.click(tid('details-screenshot'));
    await find(page, 'image-viewer');
    await settle(page, 400);
    await ctx.shot('web-screenshot-open');
    await page.keyboard.press('Escape');
    await settle(page);

    // sign-in scopes in words
    await open(ctx, '/admin/browse-systems/public/google-calendar', tid('marketplace-details'));
    const signIns = await page.$eval(tid('details-sign-ins'), (el) => el.textContent);
    check(signIns.includes('See, add, change and delete events in your calendars'), 'the calendar scope is in words');
    check(signIns.includes('fnloom Connect'), 'the fewer scopes through fnloom Connect are listed');
    check(await page.$(`${tid('details-fn-create_event')} [data-ability="sends"]`) !== null, 'create_event says it sends');
    check(await page.$(`${tid('details-fn-create_event')} [data-ability="asks"]`) !== null, 'create_event says it asks first');
    await inEachScheme(ctx, async (shot) => {
      await toTop(page);
      await settle(page, 300);
      await shot('calendar-top');
      await show(page, tid('details-sign-ins'));
      await shot('calendar-sign-ins');
      await show(page, tid('fn-group-changes'));
      await shot('calendar-changes');
    });

    // a listing nobody packaged: its note, and the command that installs it
    await open(ctx, '/admin/browse-systems/public/crm', tid('marketplace-details'));
    await find(page, 'details-note');
    await ctx.shot('unpackaged');
  },
});
