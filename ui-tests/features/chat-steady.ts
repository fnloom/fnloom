/**
 * A steadier chat view (plan 2026-12-08, Phase 3 items 1, 2, 4, 10, 13): while a turn streams (reasoning, a call,
 * reasoning, a failing call, reasoning, words) nothing already drawn moves, shot by shot; the group of calls, failed
 * call and all, collapses and stays collapsed after a reload; a diff card collapses to its file and +/− counts and
 * stays so; chat settings hold Group fn calls, Hide reasoning and Show diffs. The preferences are put back at the end.
 */
import type { Page } from 'puppeteer';
import { check, compose, feature, find, hasListColumn, newChat, sendComposer, settle, tid, type FeatureContext } from '../kit.ts';

/** Where the live answer's first reasoning row and its group's header sit, from the answer's own top (scrolling aside). */
function places(page: Page): Promise<{ reasoning?: number; group?: number }> {
  return page.evaluate(() => {
    const answers = document.querySelectorAll('[data-testid="assistant-answer"]');
    const answer = answers[answers.length - 1];
    if (answer === undefined) { return {}; }
    const top = answer.getBoundingClientRect().top;
    const at = (selector: string): number | undefined => {
      const el = answer.querySelector(selector);
      return el === null ? undefined : Math.round(el.getBoundingClientRect().top - top);
    };
    const reasoning = at('.column > .body > [data-testid="reasoning"]');
    const group = at('[data-testid="run-group"]');
    return { ...(reasoning === undefined ? {} : { reasoning }), ...(group === undefined ? {} : { group }) };
  });
}

/** Open the chat's settings, as a person does on this screen. */
async function openSettings(ctx: FeatureContext): Promise<void> {
  const { page } = ctx;
  if (!hasListColumn(ctx)) {
    await page.click(tid('chat-menu'));
    await settle(page);
    const items = await page.$$('[role="menuitem"]');
    for (const item of items) { if ((await item.evaluate((n) => n.textContent)).toLowerCase().includes('settings')) { await item.click(); break; } }
  } else {
    await page.click(tid('open-settings'));
  }
  await find(page, 'session-settings');
  await settle(page);
}

/** The group toggle's state. */
const groupOpen = (page: Page): Promise<string | null> => page.$eval(tid('run-group-toggle'), (el) => el.getAttribute('aria-expanded'));

export default feature({
  id: 'chat-steady', ref: 'plan 2026-12-08 Phase 3 items 1, 2, 4, 10, 13', title: 'The chat stays still while it works, and cards fold and remember',
  viewports: ['desktop', 'phone'],
  async run(ctx) {
    const { page, api } = ctx;
    await api.hub.call('setMyChatView', {});
    await newChat(ctx);
    await compose(page, 'Think step by step about the plan.');
    await sendComposer(ctx);
    // a shot about every step while the turn streams: the first reasoning row and the group never move
    const seen: Array<{ reasoning?: number; group?: number }> = [];
    for (let i = 1; i <= 9; i += 1) {
      await settle(page, 1_200);
      seen.push(await places(page));
      await ctx.shot(`stream-${String(i)}`);
    }
    await page.waitForFunction(() => [...document.querySelectorAll('[data-testid="answer-text"]')].some((el) => el.textContent.includes('The plan covers')), { timeout: 30_000 });
    await settle(page, 1_500);
    seen.push(await places(page));
    await ctx.shot('done');
    const firstReasoning = seen.find((s) => s.reasoning !== undefined)?.reasoning;
    const firstGroup = seen.find((s) => s.group !== undefined)?.group;
    check(firstReasoning !== undefined && firstGroup !== undefined, `the turn drew reasoning and a group (${JSON.stringify(seen)})`);
    for (const s of seen) {
      check(s.reasoning === undefined || s.reasoning === firstReasoning, `the first reasoning row moved while the turn streamed (${JSON.stringify(seen)})`);
      check(s.group === undefined || s.group === firstGroup, `the group of calls moved while the turn streamed (${JSON.stringify(seen)})`);
    }
    // the group holds a failed call, and still collapses; the collapsed line says it failed
    check(await groupOpen(page) === 'true', 'the group drawn while streaming is open');
    await page.click(tid('run-group-toggle'));
    await settle(page, 600);
    check(await groupOpen(page) === 'false', 'a group with a failed call collapses');
    const line = await page.$eval(tid('run-group'), (el) => el.textContent);
    check(line.includes('1 failed'), `the collapsed group says a call failed (${line})`);
    await ctx.shot('group-collapsed');
    await page.reload({ waitUntil: 'networkidle0' });
    await find(page, 'run-group', 20_000);
    await settle(page, 800);
    check(await groupOpen(page) === 'false', 'the group is still collapsed after a reload');
    await ctx.shot('group-reloaded');

    // a diff card: it starts collapsed to its file and counts (no choice made yet); opened, then closed again, and reloaded
    const sessions = await api.hub.call('sessions', {});
    const router = sessions.items.find((s) => s.title === 'Refactor the router');
    check(router !== undefined, 'the mock has the router chat');
    await page.goto(new URL(`/chat/${router.id}`, page.url()).toString(), { waitUntil: 'networkidle0' });
    const diff = await find(page, 'attachment', 20_000);
    await diff.scrollIntoView();
    await settle(page, 600);
    check(await page.$eval(`${tid('attachment')} ${tid('attachment-toggle')}`, (el) => el.getAttribute('aria-expanded')) === 'false' && await page.$(tid('attachment-stats')) !== null, 'a diff starts collapsed to its counts for someone who never chose');
    await ctx.shot('diff-default');
    await page.click(`${tid('attachment')} ${tid('attachment-toggle')}`);
    await settle(page, 600);
    // the head keeps the file and its counts open or closed (e0f6528c); the body comes and goes
    check(await page.$eval(`${tid('attachment')} ${tid('attachment-toggle')}`, (el) => el.getAttribute('aria-expanded')) === 'true', 'a tap opens the diff');
    await ctx.shot('diff-open');
    await page.click(`${tid('attachment')} ${tid('attachment-toggle')}`);
    await settle(page, 600);
    const stats = await page.$eval(tid('attachment-stats'), (el) => el.textContent);
    check(/\+1\s*−1/.test(stats), `a collapsed diff says its counts (${stats})`);
    await ctx.shot('diff-collapsed');
    await page.reload({ waitUntil: 'networkidle0' });
    await find(page, 'attachment-stats', 20_000);
    check(await page.$eval(`${tid('attachment')} ${tid('attachment-toggle')}`, (el) => el.getAttribute('aria-expanded')) === 'false', 'the diff is still collapsed after a reload');
    await ctx.shot('diff-reloaded');

    // chat settings: how the chat looks, then "Summary only"
    await openSettings(ctx);
    const view = await find(page, 'settings-section-look');
    await view.scrollIntoView();
    await settle(page, 400);
    await ctx.shot('view-settings');
    const summary = await page.$$(`${tid('view-diffs')} [role="radio"]`);
    for (const option of summary) { if ((await option.evaluate((n) => n.textContent)).includes('Summary')) { await option.click(); break; } }
    await settle(page, 400);
    await page.keyboard.press('Escape');
    await settle(page, 600);
    const line2 = await find(page, 'attachment-summary', 10_000);
    await line2.scrollIntoView();
    await ctx.shot('diff-summary');
    await api.hub.call('setMyChatView', {});
  },
});
