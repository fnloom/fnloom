/**
 * A plan's notes and knobs against the mock hub's sample plan: a question's recommendation, why it matters, each
 * option's pros and cons, its attachments (a picture, a file opening on the Files page, a link) and a before/after
 * slider moved with the keyboard; the knob menu, a condensed question with its Undo, a question broken up into two; the
 * Staged tab's update beside the item it matched; and the model picker on New plan. Phone (390px) and desktop; no page
 * ever scrolls sideways. Knobs change the mock's plan: run one viewport per mock run (`FNLOOM_UI_VIEWPORTS`).
 */
import { check, feature, find, open, settle, tid } from '../kit.ts';

export default feature({
  id: 'plan-knobs', ref: 'plan agent P5: knobs and rich notes', title: 'A plan question’s notes, its knobs, staged context side by side, and the plan model', viewports: ['desktop', 'phone'],
  async run(ctx) {
    const { page } = ctx;
    if (ctx.viewport === 'desktop') { await page.setViewport({ width: 1280, height: 900 }); }
    const noSideways = async (where: string): Promise<void> => {
      const wide = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
      check(!wide, `${where}: the page never scrolls sideways`);
    };
    const ready = '[data-testid="plan-question"][data-question="hub/plan.q-5a1c0d03"]';
    const into = async (selector: string, block: ScrollLogicalPosition = 'center'): Promise<void> => {
      await page.$eval(selector, (el, where) => { el.scrollIntoView({ block: where }); }, block);
      await settle(page);
    };
    await open(ctx, '/context?tab=plans', tid('plan-row'));
    await page.click(tid('plan-row-open'));
    await find(page, 'plan-outline');
    await find(page, 'plan-recommendation');

    // the notes: a recommendation, why, what follows, attachments, a slider, pros and cons
    await into(`${ready} ${tid('plan-recommendation')}`, 'start');
    check((await page.$eval(`${ready} ${tid('plan-recommendation')}`, (el) => el.textContent)).includes('Recommended: Monday morning'), 'the recommendation names its option');
    await noSideways('a question with notes');
    await ctx.shot('recommendation');
    await page.$$eval(`${ready} ${tid('plan-option-note')}`, (all) => { for (const one of all) one.setAttribute('open', ''); });
    await into(`${ready} ${tid('plan-option-notes')}`);
    await ctx.shot('pros-cons');
    const fileLink = await page.$eval(`${ready} ${tid('plan-attachment-file')}`, (el) => el.getAttribute('href'));
    check(fileLink === '/s/fs/files?on=laptop&find=reports/weekly/README.md&line=12', `a file opens on the Files page at its line (${fileLink ?? 'none'})`);
    await into(`${ready} ${tid('plan-attachments')}`);
    await ctx.shot('attachments');
    await into(`${ready} ${tid('image-compare')}`);
    await page.focus(`${ready} ${tid('image-compare-handle')}`);
    for (let i = 0; i < 4; i += 1) await page.keyboard.press('ArrowLeft');
    check(await page.$eval(`${ready} ${tid('image-compare-handle')}`, (el) => el.getAttribute('aria-valuenow')) === '30', 'the arrow keys move the slider');
    await settle(page, 600);
    await ctx.shot('compare-slider');

    // the knob menu, then condense with its Undo
    await into(`${ready} ${tid('plan-knob-menu')}`);
    await page.click(`${ready} ${tid('plan-knob-menu')}`);
    await page.waitForSelector('[role="menuitem"]');
    await settle(page);
    await ctx.shot('knob-menu');
    const condense = (await page.$$('[role="menuitem"]'))[1];
    check(condense !== undefined, 'the menu has Condense');
    await condense.click();
    await find(page, 'plan-knob-undo');
    check((await page.$eval(`${ready} h3`, (el) => el.textContent)) === 'When is it ready?', 'condensed: shorter words');
    await into(ready, 'start');
    await noSideways('a condensed question');
    await ctx.shot('condensed-undo');
    await page.click(`${ready} ${tid('plan-knob-undo')}`);
    await page.waitForFunction((selector) => document.querySelector(`${selector} h3`)?.textContent === 'When should the report be ready each week?', {}, ready);
    // break it up: two questions take its place
    await page.click(`${ready} ${tid('plan-knob-menu')}`);
    await page.waitForSelector('[role="menuitem"]');
    const breakUp = (await page.$$('[role="menuitem"]'))[2];
    check(breakUp !== undefined, 'the menu has Break it up');
    await breakUp.click();
    await page.waitForFunction(() => [...document.querySelectorAll('[data-testid="plan-question"] h3')].some((el) => el.textContent === 'Which day should the report be ready?'));
    await into(ready);
    await ctx.shot('broken-up');

    // the Staged tab: an update beside the item it matched
    await page.click(tid('tab-staged'));
    await find(page, 'plan-staged-beside');
    await into(tid('plan-staged-beside'));
    await noSideways('the Staged tab');
    await ctx.shot('staged-side-by-side');
    await page.keyboard.press('Escape');

    // New plan: the model picker over the person's chat models
    await open(ctx, '/context', tid('context-new-plan'));
    await page.click(tid('context-new-plan'));
    await find(page, 'new-plan-model');
    await page.click(tid('new-plan-model-pick'));
    await find(page, 'model-picker');
    await noSideways('New plan with the model picker');
    await settle(page);
    await ctx.shot('new-plan-model');
    await page.keyboard.press('Escape');
  },
});
