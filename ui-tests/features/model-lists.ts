/**
 * Admin › Models: the Models tab's long list searched, filtered, sorted and paged by the hub (50 at a time, Show more;
 * filters by ability, price band, context and whether the chat's picker offers a model, in the URL; deprecated models only with Show deprecated),
 * the Limits tab's search and Show more, a role's model picker hiding deprecated models until its Show deprecated is on, and the Roles tab
 * saying what each role powers, with the role editor's pitch (what it powers, with it, without it, a good pick). In
 * light and dark, on a desktop and a phone.
 */
import { check, count, feature, find, inEachScheme, open, settle, show, tid } from '../kit.ts';

export default feature({
  id: 'model-lists', ref: 'plan 2026-12-08 setup guide (models and roles)', title: 'Models: filterable, paged lists and roles that say what they unlock', viewports: ['desktop', 'phone'],
  async run(ctx) {
    const { page } = ctx;
    await inEachScheme(ctx, async (shot) => {
      // the whole list, a page at a time
      await open(ctx, '/admin/models/models', tid('model-row'));
      const first = await count(page, 'model-row');
      if (ctx.mock) { check(first === 50, `the first page shows 50 models (got ${String(first)})`); }
      await shot('models');
      if (await count(page, 'models-more') > 0) {
        await show(page, tid('models-more'));
        await page.click(tid('models-more'));
        await page.waitForFunction((before: number) => document.querySelectorAll('[data-testid="model-row"]').length > before, { timeout: 15_000 }, first);
        await shot('models-more');
      }

      // filtered and sorted in the URL: models that can see, with a big context, biggest first
      await open(ctx, `/admin/models/models?q=${encodeURIComponent('can:vision context>=128000 sort:-context')}`, tid('models-search'));
      await settle(page, 600);
      const narrowed = await count(page, 'model-row');
      if (ctx.mock) { check(narrowed > 0 && narrowed < first, `the filters narrow the list (got ${String(narrowed)})`); }
      await shot('models-filtered');
      await open(ctx, `/admin/models/models?q=${encodeURIComponent('band:free')}`, tid('models-search'));
      await settle(page, 600);
      await shot('models-free');

      // the models people can pick in the chat: no embedding or hearing models, none zero data retention rules out
      await open(ctx, `/admin/models/models?q=${encodeURIComponent('inPicker:yes')}`, tid('models-search'));
      await settle(page, 600);
      const offered = await count(page, 'model-row');
      if (ctx.mock) { check(offered > 0 && offered <= first, `the picker's models are listed (got ${String(offered)})`); }
      check((await page.$eval('main', (el) => el.textContent)).includes('In the chat’s picker'), 'the filter reads In the chat’s picker');
      check(!(await page.$eval('main', (el) => el.textContent)).includes('Can be picked'), 'the old Can be picked wording is gone');
      await shot('models-in-picker');

      // deprecated models: left out until Show deprecated is on
      await open(ctx, '/admin/models/models', tid('models-show-deprecated'));
      const before = await count(page, 'model-deprecated');
      if (ctx.mock) { check(before === 0, `no deprecated model is listed by default (got ${String(before)})`); }
      await page.click(`${tid('models-show-deprecated')} button`);
      await page.waitForSelector(tid('model-deprecated'), { timeout: 15_000 });
      await shot('models-deprecated');

      // the Limits tab: found by words, a page at a time
      await open(ctx, '/admin/models/limits', tid('limits-search'));
      await shot('limits');
      await page.type(`${tid('limits-search')} input`, 'nimbus');
      await settle(page, 400);
      await shot('limits-search');

      // Roles: each says what it powers; the editor sells what it unlocks
      await open(ctx, '/admin/models/roles', tid('rule-lead'));
      check(await count(page, 'rule-lead') >= 10, 'each role says what it powers');
      await shot('roles');
      // each role's longer story is folded under its line: Planning's, opened, says when and how often it is called
      const planMore = `[data-role="plan"] ${tid('role-more')}`;
      await page.$eval(planMore, (el) => { el.setAttribute('open', ''); (el.closest('li') ?? el).scrollIntoView({ block: 'start' }); window.scrollBy(0, -140); });
      check((await page.$eval(`${planMore} ${tid('role-calls')}`, (el) => el.textContent)).includes('one call per open question'), 'Planning says when its model is called');
      await settle(page);
      await shot('role-plan-more');
      await open(ctx, '/admin/models/roles?role=compact', tid('role-pitch'));
      await find(page, 'role-form');
      await shot('role-compact');
      await open(ctx, '/admin/models/roles?role=decide', tid('role-pitch'));
      await shot('role-decide');

      // a role's model picker: no deprecated model until its Show deprecated chip is on
      await open(ctx, '/admin/models/roles?role=chat', tid('model-picker'));
      if (ctx.mock) {
        check(await count(page, 'model-deprecated') === 0, 'the picker hides deprecated models');
        await show(page, tid('model-show-deprecated'));
        await shot('role-picker');
        await page.click(tid('model-show-deprecated'));
        await page.waitForSelector(`${tid('model-picker')} ${tid('model-deprecated')}`, { timeout: 15_000 });
        await show(page, tid('model-show-deprecated'));
        await shot('role-picker-deprecated');
      }
    });
  },
});
