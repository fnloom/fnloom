/**
 * A run's own Stop and Pause wherever it shows (2026-12-17): the mock hub's "Payment flow" chats (one per viewport), whose saved llm fn
 * digest (it can pause) has a subagent going under it and whose context plan runs in the background. Its details
 * (a side panel on a desktop, a sheet on a phone) offer Stop and Pause with what Stop also stops; Pause holds it
 * ("Paused by you", Resume), Resume carries on; the background chip's menu offers the plan's Stop; Stop reads "Stopped
 * by you" with the calls under it it stopped too.
 */
import { check, feature, find, open, settle, tid } from '../kit.ts';

/** The chats the mock hub seeds for a run's own controls (`MockChat.#seedControls`): Stop ends their work, so one per viewport. */
/** Inside the opened details (a card in the thread behind them may show its own controls). */
const DETAILS = tid('run-details');

const CONTROLS_CHATS = { desktop: 'Payment flow', phone: 'Payment flow on the phone' } as const;

export default feature({
  id: 'run-controls', ref: 'run controls', title: 'Stop and pause a run where it shows',
  viewports: ['desktop', 'phone'],
  mockOnly: 'reads the mock hub’s seeded chat with work still going',
  async run(ctx) {
    const { page, api } = ctx;
    const CONTROLS_CHAT = ctx.viewport === 'phone' ? CONTROLS_CHATS.phone : CONTROLS_CHATS.desktop;
    const sessions = await api.hub.call('sessions', { limit: 200 });
    const chat = sessions.items.find((s) => s.title === CONTROLS_CHAT);
    check(chat !== undefined, `the mock hub has the "${CONTROLS_CHAT}" chat`);
    const messages = await api.hub.call('messages', { session: chat.id });
    const runs = messages.items.flatMap((m) => m.runs);
    const records = await Promise.all(runs.map((run) => api.hub.call('run', { run })));
    const digest = records.find((run) => run.fn === 'notes/digest');
    const plan = records.find((run) => run.fn === 'hub/ctx_plan');
    check(digest !== undefined && plan !== undefined, 'the chat has its digest and its background plan');

    // the digest's details, as a card's Details opens them
    await open(ctx, `/chat/${chat.id}?run=${digest.id}`, tid('run-details'));
    await page.waitForSelector(`${DETAILS} ${tid('run-control-stop')}`);
    await page.waitForSelector(`${DETAILS} ${tid('run-control-pause')}`);
    const note = await page.$eval(`${DETAILS} ${tid('run-control-note')}`, (el) => el.textContent);
    check(note.includes('2 calls still going') && note.includes('subagent'), `Stop says what it also stops (${note})`);
    await settle(page);
    await ctx.shot('details-running');

    await page.click(`${DETAILS} ${tid('run-control-pause')}`);
    await page.waitForSelector(`${DETAILS} ${tid('run-control-resume')}`);
    await settle(page);
    check((await page.$eval(`${DETAILS} ${tid('run-controlled')}`, (el) => el.textContent)).includes('Paused by you'), 'Pause says who paused it');
    await ctx.shot('details-paused');
    await page.click(`${DETAILS} ${tid('run-control-resume')}`);
    await page.waitForSelector(`${DETAILS} ${tid('run-control-pause')}`);

    await page.click(`${DETAILS} ${tid('run-control-stop')}`);
    await page.waitForFunction(() => document.querySelector('[data-testid="run-details"] [data-testid="run-controlled"]')?.textContent.includes('Stopped by you') === true);
    await settle(page);
    check((await page.$eval(`${DETAILS} ${tid('run-controlled')}`, (el) => el.textContent)).includes('2 calls under it stopped too'), 'Stop says what it stopped with it');
    await ctx.shot('details-stopped');

    // the background chip's menu: the plan's own Stop
    await open(ctx, `/chat/${chat.id}`, tid('background-strip'));
    const folded = await page.$(tid('background-folded'));
    if (folded !== null) { await folded.click(); await settle(page); }
    await page.click(tid('background-menu'));
    await find(page, 'background-run-menu');
    await settle(page);
    await ctx.shot('background-menu');
  },
});
