/**
 * A plan's Staged context tab and its Context tab against the mock hub's sample plan: what its research staged, in
 * sections New / Updates / Conflicts / Duplicates, each row with its sources as chips, the item it matched and, for an
 * update or a conflict, Keep old / Use new / Keep both; a row a re-check flagged says so with the diff. Approving the
 * ticked items lists them as decided; the Context tab searches within the plan. Phone (390px) and desktop; no page
 * ever scrolls sideways. Approving changes the mock's plan: run one viewport per mock run (`FNLOOM_UI_VIEWPORTS`).
 */
import { check, feature, find, open, settle, tid } from '../kit.ts';

export default feature({
  id: 'plan-staged', ref: 'plan agent P4: approving staged context', title: 'A plan’s staged context, approved, and its context searched', viewports: ['desktop', 'phone'],
  async run(ctx) {
    const { page } = ctx;
    if (ctx.viewport === 'desktop') { await page.setViewport({ width: 1280, height: 900 }); }
    const noSideways = async (where: string): Promise<void> => {
      const wide = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
      check(!wide, `${where}: the page never scrolls sideways`);
    };
    await open(ctx, '/context?tab=plans', tid('plan-row'));
    await page.click(tid('plan-row-open'));
    await find(page, 'plan-outline');
    await page.click(tid('tab-staged'));
    await find(page, 'plan-staged-item');
    const classes = await page.$$eval(tid('plan-staged-item'), (rows) => rows.map((row) => row.getAttribute('data-class')));
    check(['new', 'updates', 'conflicts', 'duplicate'].every((kind) => classes.includes(kind)), 'every class has a section');
    check(await page.$$eval(tid('plan-staged-choice'), (all) => all.length) === 2, 'updates and conflicts offer keep old / use new / keep both');
    await noSideways('the Staged tab');
    await settle(page);
    await ctx.shot('staged');
    await page.$eval(tid('plan-staged-conflicts'), (el) => { el.scrollIntoView({ block: 'center' }); });
    await page.click(`${tid('plan-staged-conflicts')} ${tid('plan-staged-choice')} [role="radio"]:nth-child(2)`);
    await settle(page);
    await ctx.shot('staged-choices');
    // tick every item and approve: the flagged one waits, the rest are decided
    for (const box of await page.$$(tid('plan-staged-tick'))) await box.click();
    await page.$eval(tid('plan-staged-actions'), (el) => { el.scrollIntoView({ block: 'end' }); });
    await settle(page);
    await ctx.shot('staged-ticked');
    await page.click(tid('plan-approve-selected'));
    await find(page, 'plan-staged-diff');
    await noSideways('after approving');
    await page.$eval(tid('plan-staged-recheck'), (el) => { el.scrollIntoView({ block: 'center' }); });
    await settle(page);
    await ctx.shot('approved-recheck');
    await page.$eval(tid('plan-staged-decided'), (el) => { el.scrollIntoView({ block: 'center' }); });
    await settle(page);
    await ctx.shot('approved-decided');
    // the flagged one, approved as it is now
    await page.click(tid('plan-approve-selected'));
    await find(page, 'plan-staged-done');
    await settle(page);
    await ctx.shot('approved-all');
    await page.click(tid('tab-context'));
    await find(page, 'plan-context-hit');
    await noSideways('the Context tab');
    await settle(page);
    await ctx.shot('context');
    await page.keyboard.press('Escape');
  },
});
