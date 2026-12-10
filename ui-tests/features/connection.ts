/**
 * The connection banner (fix plan 2026-12-08, Phase 3 item 15): with a chat open, the network goes away and the
 * socket drops; after the grace a small "Offline" chip floats over the page without moving it, closes on its X, and
 * "Back online" shows once the network is back, then fades. Settings › Appearance has "Show connection status".
 */
import { check, feature, find, newChat, open, settle, tid, type FeatureContext } from '../kit.ts';

/** Installed before the app loads: keeps every WebSocket the page opens, so the test can drop them. */
function trackSockets(): void {
  const sockets: WebSocket[] = [];
  const Native = window.WebSocket;
  window.WebSocket = class extends Native {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      sockets.push(this);
    }
  };
  Reflect.set(window, '__sockets', sockets);
}

/** Close the page's sockets (with the network off, they can't come back until it is on again). */
async function dropSockets(ctx: FeatureContext): Promise<void> {
  await ctx.page.evaluate(() => {
    const sockets: unknown = Reflect.get(window, '__sockets');
    if (!Array.isArray(sockets)) { return; }
    for (const socket of sockets.splice(0)) { if (socket instanceof WebSocket) { socket.close(); } }
  });
}

/** Where the thread's top edge is, to check the banner never moves it. */
function threadTop(ctx: FeatureContext): Promise<number> {
  return ctx.page.$eval(tid('thread-pane'), (el) => el.getBoundingClientRect().top);
}

export default feature({
  id: 'connection', ref: 'fix plan 2026-12-08, Phase 3 item 15', title: 'The connection banner shows only for a real outage, over the page',
  viewports: ['desktop', 'phone'],
  async run(ctx) {
    const { page } = ctx;
    await page.evaluateOnNewDocument(trackSockets);
    await newChat(ctx);
    await page.reload({ waitUntil: 'networkidle0' });
    await find(page, 'thread-pane', 20_000);
    await settle(page);
    const before = await threadTop(ctx);

    // a drop of a moment shows nothing
    await page.setOfflineMode(true);
    await dropSockets(ctx);
    await new Promise((resolve) => { setTimeout(resolve, 1_500); });
    check(await page.$(tid('connection-banner')) === null, 'a short drop shows no banner');

    // a lasting one: the chip, floating over the page
    await find(page, 'connection-banner', 15_000);
    await settle(page);
    check(Math.abs((await threadTop(ctx)) - before) < 1, 'the banner does not move the page');
    await ctx.shot('offline');

    // back: "Back online" for a moment, closed by its X
    await page.setOfflineMode(false);
    await page.waitForSelector('[data-testid="connection-banner"][data-state="back"]', { timeout: 30_000 });
    await settle(page);
    await ctx.shot('back-online');
    await page.click(tid('connection-dismiss'));
    await page.waitForSelector(tid('connection-banner'), { hidden: true, timeout: 5_000 });

    await open(ctx, '/settings/appearance', tid('connection-show'));
    await page.$eval(tid('connection-show'), (el) => { el.scrollIntoView({ block: 'center' }); });
    await settle(page);
    await ctx.shot('setting');
  },
});
