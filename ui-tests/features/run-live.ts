/**
 * Watching runs live (2026-12-17): the mock hub's "Plan the game system" chat (`MockLimits.seedLivePlan`), with a plan
 * being written in the background and an earlier plan whose research is running. The plan's details show Asked and
 * Returned above their values and "Watch the plan", which opens the plan viewer on the plan so far (more questions on
 * each read, nothing to answer yet); the research's details say "Watch the agent", which opens the plan agent's own
 * chat, live; the background chip's menu offers Watch the plan too.
 */
import { check, feature, find, open, settle, tid } from '../kit.ts';

const DETAILS = tid('run-details');

export default feature({
  id: 'run-live', ref: 'watch live', title: 'Watch a plan and its agent live',
  viewports: ['desktop', 'phone'],
  mockOnly: 'reads the mock hub’s seeded plan being written and its research',
  async run(ctx) {
    const { page, api } = ctx;
    const sessions = await api.hub.call('sessions', { limit: 200 });
    const chat = sessions.items.find((s) => s.title === 'Plan the game system');
    check(chat !== undefined, 'the mock hub has the "Plan the game system" chat');
    const messages = await api.hub.call('messages', { session: chat.id });
    const runs = messages.items.flatMap((m) => m.runs);
    const records = await Promise.all(runs.map((run) => api.hub.call('run', { run })));
    const writing = records.find((run) => run.fn === 'hub/plan' && run.status === 'running');
    const done = records.find((run) => run.fn === 'hub/plan' && run.status === 'done');
    const research = records.find((run) => run.fn === 'hub/plan_research');
    check(writing !== undefined && done !== undefined && research !== undefined, 'the chat has a plan being written, a done plan and its research');

    // the plan being written: Asked above its value, full width, and Watch the plan
    await open(ctx, `/chat/${chat.id}?run=${writing.id}`, DETAILS);
    await page.waitForSelector(`${DETAILS} ${tid('run-watch-plan')}`);
    check((await page.$eval(`${DETAILS} ${tid('run-watch-plan')}`, (el) => el.textContent)).includes('Watch the plan'), 'a plan being written says Watch the plan');
    check((await page.$eval(`${DETAILS} ${tid('run-asked')} h4`, (el) => el.textContent)) === 'Asked', 'Asked sits above its value');
    await settle(page);
    await ctx.shot('plan-writing-details');

    await page.click(`${DETAILS} ${tid('run-watch-plan')}`);
    await find(page, 'plan-live');
    await settle(page);
    await ctx.shot('plan-writing-viewer');
    // read again while it grows: more questions on the next read (the mock's draft is shared by the viewports, so the
    // first one may already have shown every question)
    const before = await page.$$eval(tid('plan-question'), (rows) => rows.length);
    const grew = await page.waitForFunction((count: number) => document.querySelectorAll('[data-testid="plan-question"]').length > count, { timeout: 8_000 }, before).then(() => true, () => false);
    check(grew || ctx.viewport !== 'desktop', 'the plan being written grows while the viewer is open');
    await settle(page);
    await ctx.shot('plan-writing-viewer-grown');
    await page.keyboard.press('Escape');

    // the done plan: Returned above the data viewer, its research and its agent's chat
    await open(ctx, `/chat/${chat.id}?run=${done.id}`, DETAILS);
    await page.waitForSelector(`${DETAILS} ${tid('run-watch-research')}`);
    await page.waitForSelector(`${DETAILS} ${tid('subagent-open-link')}`);
    await settle(page);
    await ctx.shot('plan-done-details');

    // the research: Watch the agent opens the plan agent's own chat, live
    await open(ctx, `/chat/${chat.id}?run=${research.id}`, DETAILS);
    await page.waitForSelector(`${DETAILS} ${tid('run-watch')} ${tid('subagent-open-link')}`);
    check((await page.$eval(`${DETAILS} ${tid('run-watch')} ${tid('subagent-open-link')}`, (el) => el.textContent)).includes('Watch the agent'), 'a running research says Watch the agent');
    await settle(page);
    await ctx.shot('research-details');
    await page.click(`${DETAILS} ${tid('run-watch')} ${tid('subagent-open-link')}`);
    await find(page, 'subagent-bar');
    await settle(page);
    await ctx.shot('research-agent-chat');

    // the chat: the plans and the research each a card of its own, never folded into a group
    await open(ctx, `/chat/${chat.id}`, tid('background-strip'));
    check((await page.$$(`${tid('run-card')}[data-fn="hub/plan"]`)).length === 2, 'both plans show as cards of their own');
    await ctx.shot('chat-cards');

    // the background chip's menu: Watch the plan
    const folded = await page.$(tid('background-folded'));
    if (folded !== null) { await folded.click(); await settle(page); }
    await page.click(tid('background-menu'));
    await find(page, 'background-run-menu');
    await page.waitForSelector(`${tid('background-run-menu')} ${tid('run-watch-plan')}`);
    await settle(page);
    await ctx.shot('background-menu');
  },
});
