/**
 * Limits and subagents (fix plan 2026-12-08, Phase 1 items 9, 10, 12, 15; Phase 2 items 4, 5): a turn that ran out of
 * time says which limit stopped it with Continue with more time and Change limit; a subagent's card shows its limits
 * and what it used, live, with quick raises, Open and Continue; the status bar shows the chat's turn limits; a
 * subagent's chat opens like a chat, with a way back, listed under its chat; Admin sets the ceilings. The mock hub
 * seeds the chat ("Plan the fixes"); a real hub has no such chat, so it runs on the mock only.
 */
import { check, feature, find, hasListColumn, isPhone, open, openSession, settle, show, tid } from '../kit.ts';

export default feature({
  id: 'limits', ref: 'fix plan 2026-12-08: Phase 1 items 9, 10, 12, 15; Phase 2 items 4, 5', title: 'Limits that are hit, subagents\' cards and chats',
  viewports: ['desktop', 'phone'],
  async run(ctx) {
    const { page, api } = ctx;
    if (!ctx.mock) { return; }
    const found = await api.hub.call('sessions', {});
    const session = found.items.find((one) => one.title === 'Plan the fixes')?.id;
    check(session !== undefined, 'the mock seeds a chat whose turn ran out of time');
    await openSession(ctx, session);

    // the stopped turn names the limit and offers to carry on with more
    await find(page, 'limit-notice');
    check((await page.$eval(`${tid('turn-failed')} ${tid('limit-stopped')}`, (el) => el.textContent)).includes('Stopped: turn time (10 min; default, FNLOOM_TURN_TIME)'), 'the stopped turn names its limit and where it came from');
    check(await page.$(`${tid('turn-failed')} ${tid('limit-carry-on')}`) !== null, 'it offers Continue with more time');
    await show(page, tid('turn-failed'));
    await ctx.shot('stopped-turn');

    // the subagents' cards: one stopped at its time limit, one working, each with its limits and what it used (their
    // calls in a row fold into one group: open it)
    const group = await page.$(`${tid('run-group-toggle')}[aria-expanded="false"]`);
    if (group !== null) { await group.click(); }
    await find(page, 'subagent-panel');
    await page.waitForSelector(`${tid('subagent-panel')}[data-working="yes"]`, { timeout: 10_000 });
    await show(page, tid('subagent-panel'));
    await settle(page);
    await ctx.shot('subagent-cards');

    // the stopped subagent: which limit stopped it, Continue with more (its card opened)
    const stoppedCard = `${tid('run-card')}[data-fn="hub/subagent"][data-status="done"]`;
    if (await page.$(`${stoppedCard} ${tid('subagent-panel')}`) === null) { await page.click(`${stoppedCard} button[aria-label="Expand"]`); }
    await page.waitForSelector(`${tid('subagent-panel')}[data-working="no"]`, { timeout: 10_000 });
    await show(page, `${tid('subagent-panel')}[data-working="no"]`);
    await settle(page);
    await ctx.shot('subagent-stopped');

    // Change limit: a number, its range, just this once or from now on
    await show(page, tid('turn-failed'));
    await page.click(`${tid('turn-failed')} ${tid('limit-change')}`);
    await find(page, 'limit-dialog');
    await settle(page);
    await ctx.shot('change-limit');
    await page.keyboard.press('Escape');
    await settle(page);

    // the status bar: the chat's turn limits, changed for the chat from now on
    await find(page, 'turn-limits');
    await page.click(tid('turn-limits-open'));
    await find(page, 'turn-limits-dialog');
    await settle(page);
    await ctx.shot('chat-limits');
    await page.keyboard.press('Escape');
    await settle(page);

    // the working subagent opens as a chat, with a way back to the chat that started it
    await page.click(`${tid('subagent-panel')}[data-working="yes"] ${tid('subagent-open')}`);
    await find(page, 'subagent-bar');
    check((await page.$eval(tid('subagent-back'), (el) => el.textContent)).includes('Plan the fixes'), 'the breadcrumb names the chat that started it');
    await settle(page);
    await ctx.shot('subagent-chat');
    if (hasListColumn(ctx) && !isPhone(ctx)) {
      await find(page, 'subagent-chat-row');
      await ctx.shot('chat-list');
    }

    // on a phone the chat list is its own page: a chat's subagents under it
    if (isPhone(ctx)) {
      await open(ctx, '/chat', 'main');
      await find(page, 'subagent-chat-row');
      await settle(page);
      await ctx.shot('chat-list');
    }

    // the views of who may and may not change a limit, the range in its dialog, the 80% warning (design page)
    await open(ctx, '/design/feedback', tid('design-limits'));
    await show(page, tid('design-limits'));
    await settle(page);
    await ctx.shot('who-may-change');
    await page.click(tid('design-limit-range'));
    await find(page, 'limit-dialog');
    await settle(page);
    await ctx.shot('change-limit-range');
    await page.keyboard.press('Escape');
    await settle(page);
    await show(page, tid('design-limit-warning'));
    await ctx.shot('near-limit-warning');

    // Admin: what applies now (each default with its env var, each ceiling "none" unless set), and the form
    await open(ctx, '/admin/limits/ceilings', tid('limit-ceilings'));
    await settle(page);
    check((await page.$eval(tid('in-force-subagent-default-time'), (el) => el.textContent)) === '30 min (default, FNLOOM_SUBAGENT_TIME)', 'Admin lists the subagent time default with its env var');
    check((await page.$eval(tid('in-force-subagent-ceiling-time'), (el) => el.textContent)) === 'none', 'no subagent time ceiling out of the box');
    await ctx.shot('admin-ceilings');
  },
});
