/**
 * Opening the app after its access token expired (the app was closed past the token's end): the token is refreshed
 * before the socket connects, so the first page loads with no "Can't reach the hub" and no Retry, and no socket ever
 * goes out with the expired token (the hub refuses that upgrade).
 */
import { check, feature, open, settle } from '../kit.ts';

/** The storage key of the signed-in session (`state/session.ts`). */
const SESSION_KEY = 'harness.session';
/** The access token the test leaves in storage: not one the hub signed, as an expired one is refused. */
const EXPIRED = 'expired.access.token';

/** Installed before the app loads: keeps the address of every WebSocket the page opens. */
function trackSocketUrls(): void {
  const urls: string[] = [];
  const Native = window.WebSocket;
  window.WebSocket = class extends Native {
    constructor(url: string | URL, protocols?: string | string[]) {
      urls.push(String(url));
      super(url, protocols);
    }
  };
  Reflect.set(window, '__socketUrls', urls);
}

export default feature({
  id: 'fresh-token', ref: 'n16 fresh token', title: 'Opens without "Can’t reach the hub" after the access token expired',
  viewports: ['desktop'],
  async run(ctx) {
    const { page } = ctx;
    await open(ctx, '/');
    // the app was closed past the access token's end: storage still holds it, and when it expired
    const stored = await page.evaluate((key: string, expired: string) => {
      const raw = localStorage.getItem(key);
      if (raw === null) { return false; }
      const session: unknown = JSON.parse(raw);
      localStorage.setItem(key, JSON.stringify({ ...Object(session), access: expired, expiresAt: Date.now() - 60_000 }));
      return true;
    }, SESSION_KEY, EXPIRED);
    check(stored, 'the page holds a signed-in session');
    await page.evaluateOnNewDocument(trackSocketUrls);
    await open(ctx, '/');
    await settle(page, 1_500);
    const text = await page.evaluate(() => document.body.innerText);
    check(!text.includes('reach the hub'), 'the first page loads without "Can’t reach the hub"');
    const urls = await page.evaluate(() => { const seen: unknown = Reflect.get(window, '__socketUrls'); return Array.isArray(seen) ? seen.map(String) : []; });
    check(urls.length > 0, 'the app opened its socket');
    check(urls.every((url) => !url.includes(EXPIRED)), 'no socket went out with the expired token');
    const access = await page.evaluate((key: string) => { const session: unknown = JSON.parse(localStorage.getItem(key) ?? '{}'); return String(Reflect.get(Object(session), 'access') ?? ''); }, SESSION_KEY);
    check(access !== '' && access !== EXPIRED, 'the token was refreshed');
    await ctx.shot('loaded');
  },
});
