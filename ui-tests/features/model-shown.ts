/**
 * Which model a chat uses, said plainly (plan 1208 r6): the status bar says the model the next message will use, and
 * for the hub's default router "Auto →" what it picked last time, its words the last to give way to icons (a phone's
 * full row leaves it to the answers); each answer has a quiet tag naming the models that wrote it; the run tree names its model calls by their friendly names;
 * Settings › Hub has the admin's "Show people which model a chat uses".
 */
import { check, count, feature, find, isPhone, open, openSession, settle, tid } from '../kit.ts';

export default feature({
  id: 'model-shown', ref: 'plan 1208 r6 model', title: 'The chat names its model: status bar, answer tags, run tree, and who sees it',
  viewports: ['desktop', 'phone'],
  async run(ctx) {
    const { page, fixtures } = ctx;
    await openSession(ctx);
    await find(page, 'answer-model');
    await settle(page, 600);
    if (isPhone(ctx)) {
      check(await count(page, 'model-chip') === 0, 'a phone\'s full status row leaves the model to the answers');
    } else {
      await find(page, 'model-chip');
      const chip = await page.$eval(tid('model-chip'), (el) => ({ text: el.textContent.trim(), label: el.getAttribute('aria-label') ?? '' }));
      check(chip.label.startsWith('Model: Auto → '), `the status bar names the model the next message will use (saw "${chip.label}")`);
      // its words are the last to give way: "Model: Auto → …", or with less room "Auto → …"
      check(chip.text.startsWith('Model: Auto → ') || chip.text.startsWith('Auto → '), `the status bar says the model in words (saw "${chip.text}")`);
      // the status row keeps to its line: nothing cut, the other words giving way to icons first
      const row = await page.$eval(tid('composer-meta'), (el) => ({ scroll: el.scrollWidth, client: el.clientWidth }));
      check(row.scroll <= row.client + 1, `the status row fits its width (${JSON.stringify(row)})`);
    }
    const tag = await page.$eval(tid('answer-model'), (el) => ({ text: el.textContent.trim(), title: el.getAttribute('title') ?? '' }));
    check(tag.text.startsWith('Auto → '), `an answer names the model that wrote it (saw "${tag.text}")`);
    check(tag.title.includes('openrouter/auto'), `its tag gives the ids on hover (saw "${tag.title}")`);
    await page.evaluate(() => { document.querySelector('[data-testid=answer-model]')?.scrollIntoView({ block: 'center' }); });
    await settle(page);
    await ctx.shot('chat');

    // the run tree names each model call by its friendly name, its id on hover
    await open(ctx, `/chat/${fixtures.session}/turn/${fixtures.readTurn}/tree`, tid('turn-tree'));
    await find(page, 'tree-llm-row');
    await settle(page);
    const named = await page.$eval(`${tid('tree-llm-row')} ${tid('model-name')}`, (el) => ({ text: el.textContent.trim(), title: el.getAttribute('title') ?? '' }));
    check(named.text !== '' && named.text !== named.title, `the tree names the model by its friendly name (saw "${named.text}" / "${named.title}")`);
    await ctx.shot('tree');

    // the admin's setting
    await open(ctx, '/settings/hub', 'main');
    await find(page, 'model-visibility-card');
    await page.evaluate(() => { document.querySelector('[data-testid=model-visibility-card]')?.scrollIntoView({ block: 'center' }); });
    await settle(page);
    await ctx.shot('setting');
  },
});
