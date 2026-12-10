/**
 * Model-call failures and cost (fixes 2026-12-08: Phase 1 item 17, Phase 2 items 2, 3 and 6): the run tree folds a
 * step's tries into one model call ("attempts: 3 (2 failed)"), says why each failed or what stopped it, and shows each
 * tool row's own cost instead of "$0"; the status bar's cost is the whole chat's, with its breakdown and a labelled
 * budget bar; Admin shows spend by provider, model, person and chat, and tool usage; Settings shows a person's own
 * spending and the admin's setting for what people see.
 */
import { check, count, feature, find, open, openSession, settle, textOf, tid } from '../kit.ts';

export default feature({
  id: 'cost-and-retries', ref: 'fixes 2026-12-08 P1.17, P2.2, P2.3, P2.6', title: 'Model-call retries, whole-chat cost, spending and tool usage',
  async run(ctx) {
    const { page, fixtures } = ctx;
    // the run tree: one row per step, its tries folded in, why each failed, and the tools' own costs
    await open(ctx, `/chat/${fixtures.session}/turn/${fixtures.readTurn}/tree`, tid('turn-tree'));
    await find(page, 'tree-llm-row');
    await settle(page);
    check((await textOf(page, 'tree-llm-attempts')).includes('attempts: 3 (2 failed)'), 'a step with retries is one row with its attempt count');
    check(await count(page, 'tree-llm-reason') >= 1, 'a failed or stopped call says why');
    check((await textOf(page, 'tree-retries')).includes('retr'), 'the tree summary counts the retries');
    await page.click(tid('tree-llm-why-toggle'));
    await find(page, 'tree-llm-tries');
    await settle(page);
    await ctx.shot('tree-retries');

    // the status bar: the whole chat's cost, its breakdown, and what the bar measures
    await openSession(ctx);
    await find(page, 'budget-meter');
    check((await textOf(page, 'session-cost')).startsWith('$'), 'the chat cost shows in dollars');
    await ctx.shot('status-bar');
    await page.click(tid('budget-meter'));
    await find(page, 'cost-breakdown');
    await settle(page);
    check((await textOf(page, 'cost-breakdown')).includes('Subagents'), 'the breakdown counts the subagents');
    await ctx.shot('cost-breakdown');
    await page.keyboard.press('Escape');

    // Admin: spend by provider and by model, by person and by chat, and tool usage
    await open(ctx, '/admin/models', 'main');
    await find(page, 'spend-provider');
    await settle(page);
    await ctx.shot('providers-spend');
    await open(ctx, '/admin/models/models', 'main');
    await find(page, 'spend-model');
    await settle(page);
    await ctx.shot('models-spend');
    await open(ctx, '/admin/fns', 'main');
    await find(page, 'tool-usage');
    await settle(page);
    await page.evaluate(() => { document.querySelector('[data-testid=tool-usage]')?.scrollIntoView({ block: 'start' }); });
    await settle(page);
    await ctx.shot('tool-usage');
    await open(ctx, '/admin/people', 'main');
    await find(page, 'spend-person');
    await settle(page);
    await ctx.shot('people-spend');

    // Settings: what people see (admins), and a person's own spending
    await open(ctx, '/settings/hub', 'main');
    await find(page, 'spending-visibility-card');
    await page.evaluate(() => { document.querySelector('[data-testid=spending-visibility-card]')?.scrollIntoView({ block: 'center' }); });
    await settle(page);
    await ctx.shot('spending-setting');
    await open(ctx, '/settings/account', 'main');
    await find(page, 'my-spending-card');
    await page.evaluate(() => { document.querySelector('[data-testid=my-spending-card]')?.scrollIntoView({ block: 'start' }); });
    await settle(page);
    await ctx.shot('my-spending');
  },
});
