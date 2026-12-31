/**
 * Chat detail levels and what went into a message (2026-12-11): one mock turn (reasoning, three searches, two edits,
 * a test run, a file sent to the person, words) at each of the five Detail levels; Dense opened; Dense streaming a new turn in place (its line
 * never moves); the person's message's "+N hidden" list; the line a settings change left, opened; the chat settings
 * in sections, with a setting locked by the admin; and Admin › Chat settings. Against the mock hub (its "Rename the
 * route helpers" chat), or a real stack with such a chat.
 */
import { CHAT_DETAILS, type ChatDetail } from '@fnloom/core';
import { check, compose, feature, find, hasListColumn, isPhone, newChat, open, sendComposer, settle, tid, type FeatureContext } from '../kit.ts';

/** The chat the mock hub seeds for the Detail levels (`MockChat.#seedDetail`). */
const DETAIL_CHAT = 'Rename the route helpers';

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

/** The answer's top in the page, to show it in a shot. */
async function showAnswer(ctx: FeatureContext): Promise<void> {
  const answer = await find(ctx.page, 'assistant-answer', 20_000);
  await answer.evaluate((el) => { el.scrollIntoView({ block: 'start' }); });
  await settle(ctx.page, 500);
}

export default feature({
  id: 'chat-detail', ref: 'plan 2026-12-11 chat detail', title: 'Detail levels, Dense, hidden parts, change lines, chat settings sections and the admin’s policy',
  viewports: ['desktop', 'phone'],
  async run(ctx) {
    const { page, api } = ctx;
    const sessions = await api.hub.call('sessions', { limit: 200 });
    const chat = sessions.items.find((s) => s.title === DETAIL_CHAT);
    check(chat !== undefined, `a chat named "${DETAIL_CHAT}" exists`);
    await api.hub.call('setChatSettingsPolicy', { value: { everyone: {}, actors: [] } });

    // the same turn at each level
    for (const detail of CHAT_DETAILS) {
      await api.hub.call('setMyChatView', { detail });
      await open(ctx, `/chat/${chat.id}`, tid('thread'));
      await showAnswer(ctx);
      const groups = await page.$$(tid('run-group'));
      const reasoning = await page.$$(`${tid('assistant-answer')} ${tid('reasoning')}`);
      const dense = await page.$$(tid('dense-line'));
      const want: Record<ChatDetail, [groups: boolean, reasoning: boolean, dense: boolean]> = {
        'detailed-reasoning': [false, true, false], detailed: [false, false, false], 'grouped-reasoning': [true, true, false], grouped: [true, false, false], dense: [false, false, true],
      };
      const [g, r, d] = want[detail];
      check((groups.length > 0) === g, `${detail}: groups ${String(g)} (${String(groups.length)})`);
      check((reasoning.length > 0) === r, `${detail}: reasoning ${String(r)} (${String(reasoning.length)})`);
      check((dense.length > 0) === d, `${detail}: dense line ${String(d)}`);
      // the file sent to the person is a fn that is never grouped: its own card at every level, in no group
      const sent = await page.$$eval(`${tid('run-card')}[data-fn="fs/send_file"]`, (cards) => cards.map((card) => card.closest('[data-testid="run-group"]') === null));
      check(sent.length === 1 && sent[0] === true, `${detail}: the sent file is its own card, outside any group (${JSON.stringify(sent)})`);
      await ctx.shot(`level-${detail}`);
    }

    // Dense opened: the grouped view with reasoning under the line, remembered across a reload; on a phone the line
    // opens the answer's calls in a bottom sheet instead (0aaab4ce)
    await page.click(tid('dense-line'));
    await settle(page, 500);
    if (isPhone(ctx)) {
      check(await page.$(`${tid('dense-sheet')} ${tid('run-card')}`) !== null, 'on a phone the opened dense line shows its calls in a sheet');
      await ctx.shot('dense-opened');
      await page.click(tid('sheet-close'));
      await settle(page, 400);
    } else {
      check(await page.$(tid('run-group')) !== null, 'the opened dense line shows the grouped view');
      await ctx.shot('dense-opened');
      await page.reload({ waitUntil: 'networkidle0' });
      await showAnswer(ctx);
      check(await page.$eval(tid('dense-line'), (el) => el.getAttribute('aria-expanded')) === 'true', 'an opened dense answer stays open after a reload');
    }

    // what went to the model with the person's message
    const hidden = await find(page, 'added-for-model');
    await hidden.evaluate((el) => { el.scrollIntoView({ block: 'center' }); });
    check((await hidden.evaluate((el) => el.textContent)).includes('+2 hidden'), 'the message says what is hidden in it');
    await hidden.click();
    await settle(page, 400);
    await page.$$eval(`${tid('added-list')} details`, (all) => { for (const one of all) { one.setAttribute('open', ''); } });
    await settle(page, 300);
    await ctx.shot('hidden-parts');

    // the line the person's change of instructions and model left, opened
    const change = await find(page, 'settings-change-toggle');
    await change.evaluate((el) => { el.scrollIntoView({ block: 'center' }); });
    await change.click();
    await settle(page, 400);
    check(await page.$(tid('plain-diff')) !== null, 'the opened change line shows the instructions as a diff');
    await ctx.shot('change-line-opened');

    // chat settings in sections; a setting the admin locked says so, a hidden one isn't there
    await api.hub.call('setChatSettingsPolicy', { value: { everyone: { detail: { default: 'dense', lock: true }, reasoningKeep: { hide: true } }, actors: [] } });
    await page.reload({ waitUntil: 'networkidle0' });
    await find(page, 'thread', 20_000);
    await openSettings(ctx);
    await ctx.shot('settings-sections');
    check(await page.$(`fieldset[data-setting="detail"] ${tid('setting-locked')}`) !== null, 'a locked setting says the admin set it');
    check(await page.$(tid('session-reasoning-keep')) === null, 'a hidden setting is not shown');
    await page.click(tid('settings-toggle-compaction'));
    await settle(page, 400);
    await page.click(tid('settings-toggle-look'));
    await settle(page, 400);
    await ctx.shot('settings-toggled');
    await page.keyboard.press('Escape');

    // the admin's page, everyone's rules
    await open(ctx, '/admin/chat-settings', tid('chat-policy'));
    await ctx.shot('admin-chat-settings');

    // Dense streaming a new turn in place: the line never moves, and nothing is drawn above the words
    await api.hub.call('setChatSettingsPolicy', { value: { everyone: {}, actors: [] } });
    await api.hub.call('setMyChatView', { detail: 'dense' });
    await newChat(ctx);
    await compose(page, 'Think step by step about the plan.');
    await sendComposer(ctx);
    const tops: number[] = [];
    for (let i = 1; i <= 6; i += 1) {
      await settle(page, 1_200);
      // its place in its answer and its height: the thread may scroll, the line in the answer must not move or grow
      const place = await page.$$eval(tid('dense-line'), (all) => {
        const el = all.at(-1);
        const answer = el?.closest('[data-testid="assistant-answer"]');
        if (el === undefined || answer === null || answer === undefined) { return undefined; }
        const box = el.getBoundingClientRect();
        return Math.round(box.top - answer.getBoundingClientRect().top) * 1000 + Math.round(box.height);
      });
      if (place !== undefined) { tops.push(place); }
      await ctx.shot(`dense-stream-${String(i)}`);
    }
    check(tops.length > 0 && tops.every((top) => top === tops[0]), `the dense line kept its place and height in its answer while the turn streamed (${JSON.stringify(tops)})`);
    await api.hub.call('setMyChatView', {});
  },
});
