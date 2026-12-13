/**
 * Hub events and triggers on the mock hub (`mockEvents.ts`), at desktop and phone, light and dark: Admin › Events (the
 * catalog by system, one type's panel with its payload, sample, last day and settings), the log (the live tail and
 * the history), one event with its cause chain, someone's personal event withheld until "Show details", the listeners
 * and the events settings; "My events" and an event's own page for everyone; the triggers list, a trigger's firing
 * timeline (filtered), and the builder step by step (an event found in the catalog, a field rule, the reaction with a
 * chip in its args, the limits) with its live preview, and opened on a saved trigger (Edit) with its rules read back;
 * and "Events about this" on a record linking to the event, with "React when this changes…".
 */
import type { Page } from 'puppeteer';
import { check, count, feature, find, inEachScheme, open, settle, tid, type FeatureContext } from '../kit.ts';

/** How far the page reaches past the screen's right edge, in pixels. */
function overflow(page: Page): Promise<number> {
  return page.evaluate(() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - window.innerWidth);
}

async function fits(ctx: FeatureContext, where: string): Promise<void> {
  const past = await overflow(ctx.page);
  check(past <= 1, `${where}: nothing reaches past the screen's edge (it reaches ${String(past)}px past it)`);
}

/** The text of the first element matching a test id. */
function text(page: Page, id: string): Promise<string> {
  return page.$eval(tid(id), (node) => node.textContent ?? '');
}

export default feature({
  id: 'events-pages', ref: 'events piece 9 (2026-12-13)', title: 'Events and triggers: Admin › Events, My events, an event, the trigger builder and page',
  viewports: ['desktop', 'phone'],
  mockOnly: 'the mock hub\'s events and triggers (mockEvents.ts)',
  async run(ctx) {
    const { page } = ctx;
    await inEachScheme(ctx, async (shot) => {
      // Admin › Events: the catalog, by system
      await open(ctx, '/admin/events', tid('event-type-row'));
      await settle(page, 500);
      check(await count(page, 'event-type-row') >= 8, 'the catalog lists every type');
      await fits(ctx, 'the catalog');
      await shot('catalog');
      await page.click(tid('event-open-tasks/task.state_changed'));
      await find(page, 'event-type-panel');
      await settle(page, 600);
      await shot('catalog-type');
      await open(ctx, '/admin/events?filter=personal', tid('event-type-row'));
      check(await count(page, 'event-type-row') === 1, 'the personal filter keeps the one personal type');

      // the log: live tail and history
      await open(ctx, '/admin/events/log', tid('event-row'));
      await settle(page, 500);
      await find(page, 'event-tail-live');
      await fits(ctx, 'the log');
      await shot('log');
      // one event with its cause chain, then a personal one, withheld until opened
      await open(ctx, '/admin/events/log/evt_mock0012', tid('event-detail'));
      await find(page, 'event-chain');
      await settle(page, 400);
      check((await text(page, 'event-chain')).includes('notify done tasks') || (await text(page, 'event-chain')).includes('Caused by'), 'the chain names what caused it');
      await shot('event-chain');
      await open(ctx, '/admin/events/log/evt_mock0010', tid('event-withheld'));
      await shot('event-withheld');
      await page.click(tid('event-show-details'));
      await find(page, 'event-payload');
      await settle(page, 300);
      await shot('event-details');

      await open(ctx, '/admin/events/listeners', tid('events-consumers'));
      await settle(page, 400);
      await fits(ctx, 'the listeners');
      await shot('listeners');
      await open(ctx, '/admin/events/settings', tid('events-settings'));
      await settle(page, 400);
      await fits(ctx, 'the events settings');
      await shot('settings');

      // for everyone: My events and an event's own page
      await open(ctx, '/s/triggers/events', tid('event-row'));
      await settle(page, 500);
      await fits(ctx, 'My events');
      await shot('my-events');
      await open(ctx, '/event/evt_mock0011', tid('event-detail'));
      await find(page, 'event-payload');
      await settle(page, 400);
      await fits(ctx, 'an event');
      await shot('event');

      // the triggers: the list and one trigger's firing timeline
      await open(ctx, '/s/triggers/list', tid('trigger-row'));
      await settle(page, 400);
      await shot('triggers');
      await open(ctx, '/s/triggers/item/notify_done_tasks', tid('trigger-firing'));
      await settle(page, 400);
      check(await count(page, 'firing-event') >= 3, 'each firing links to its event');
      await fits(ctx, 'a trigger');
      await shot('trigger');
      await open(ctx, '/s/triggers/item/notify_done_tasks?firings=failed', tid('trigger-firing'));
      check(await count(page, 'trigger-firing') === 1, 'the failed filter keeps the one that failed');

      // the builder, step by step
      await open(ctx, '/s/triggers/new', tid('trigger-builder'));
      await find(page, 'builder-catalog');
      await page.type(`${tid('builder-event-search')} input`, 'task');
      await page.waitForSelector(tid('builder-pick-tasks/task.state_changed'), { timeout: 15_000 });
      await page.click(tid('builder-pick-tasks/task.state_changed'));
      await find(page, 'builder-chosen');
      await settle(page, 400);
      await fits(ctx, 'the builder: when');
      await shot('builder-when');
      await page.click(tid('builder-next'));
      await find(page, 'builder-step-rules');
      await page.click(tid('builder-add-rule'));
      await find(page, 'builder-rule');
      await settle(page, 400);
      await fits(ctx, 'the builder: only if');
      await shot('builder-rules');
      await page.click(tid('builder-next'));
      await find(page, 'builder-args');
      await page.click(`${tid('builder-arg-title')} input`);
      await page.type(`${tid('builder-arg-title')} input`, 'Done: ');
      await find(page, 'builder-chips-title');
      await settle(page, 900);
      await find(page, 'builder-outcome');
      await fits(ctx, 'the builder: do');
      await shot('builder-do');
      await page.click(tid('builder-next'));
      await find(page, 'builder-step-limits');
      await settle(page, 400);
      await fits(ctx, 'the builder: limits');
      await shot('builder-limits');
      // a saved trigger opened in the builder reads its rules back
      await open(ctx, '/s/triggers/new?edit=notify_done_tasks&step=2', tid('builder-rule'));
      await settle(page, 400);
      check(await count(page, 'builder-rule') === 2, 'Edit reads the trigger\'s two rules back');
      await shot('builder-edit');

      // "Events about this" on a record, each opening its event
      await open(ctx, '/data/tasks/Task/rec_task_001', tid('record-events'));
      await find(page, 'record-event');
      await find(page, 'record-react');
      await settle(page, 400);
      await shot('record-events');
    });
  },
});
