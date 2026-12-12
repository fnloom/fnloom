/**
 * The puppeteer side of the headless browser (`chrome.ts`) over a fake puppeteer: the launch flags, each tab's private
 * context through its proxy, every request decided by `allow`, WebSockets and service workers shut off, a page that
 * never goes quiet taken as it is, a page's picture clipped to its size, a drawn page's steps, and closing twice.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** One request the fake page intercepted, and what was decided for it. */
interface FakeRequest {
  url(): string;
  resourceType(): string;
  isInterceptResolutionHandled(): boolean;
  continue(): Promise<void>;
  abort(reason: string): Promise<void>;
  decided?: string;
}

/** A fake puppeteer page: records each call, and fires its own events. */
class FakePage {
  readonly calls: Array<[string, ...unknown[]]> = [];
  readonly handlers = new Map<string, Array<(value: unknown) => void>>();
  /** What `Network.setBlockedURLs` does with the newer `urlPatterns` form. */
  patternsFail = false;
  idleError: Error | undefined;
  whole = { width: 1200, height: 3000 };
  element: { outerHTML: string } | null = { outerHTML: '<svg id="d"></svg>' };
  /** Requests the page makes once it starts loading. */
  requests: FakeRequest[] = [];

  setUserAgent(options: unknown) { this.calls.push(['setUserAgent', options]); return Promise.resolve(); }
  setBypassServiceWorker(on: boolean) { this.calls.push(['setBypassServiceWorker', on]); return Promise.resolve(); }
  createCDPSession() {
    return Promise.resolve({
      send: (method: string, params?: Record<string, unknown>) => {
        this.calls.push(['cdp', method, params]);
        return this.patternsFail && params?.['urlPatterns'] !== undefined ? Promise.reject(new Error('unknown field')) : Promise.resolve();
      },
    });
  }
  setExtraHTTPHeaders(headers: unknown) { this.calls.push(['setExtraHTTPHeaders', headers]); return Promise.resolve(); }
  setRequestInterception(on: boolean) { this.calls.push(['setRequestInterception', on]); return Promise.resolve(); }
  on(event: string, handler: (value: unknown) => void) {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]);
    return this;
  }
  emit(event: string, value: unknown) { for (const handler of this.handlers.get(event) ?? []) { handler(value); } }
  async goto(url: string, options: unknown) {
    this.calls.push(['goto', url, options]);
    for (const request of this.requests) { this.emit('request', request); }
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  waitForNetworkIdle(options: unknown) { this.calls.push(['waitForNetworkIdle', options]); return this.idleError === undefined ? Promise.resolve() : Promise.reject(this.idleError); }
  content() { return Promise.resolve('<html>loaded</html>'); }
  url() { return 'https://example.com/final'; }
  title() { return Promise.resolve('Example'); }
  setViewport(viewport: unknown) { this.calls.push(['setViewport', viewport]); return Promise.resolve(); }
  evaluate<T>(fn: () => T): Promise<T> {
    vi.stubGlobal('document', { documentElement: { scrollWidth: this.whole.width, scrollHeight: this.whole.height } });
    try { return Promise.resolve(fn()); } finally { vi.unstubAllGlobals(); }
  }
  screenshot(options: unknown) { this.calls.push(['screenshot', options]); return Promise.resolve(new Uint8Array([1, 2, 3])); }
  setContent(html: string, options: unknown) {
    this.calls.push(['setContent', html, options]);
    this.emit('console', { type: () => 'error', text: () => 'bad thing' });
    this.emit('console', { type: () => 'log', text: () => 'quiet' });
    this.emit('pageerror', new Error('thrown'));
    return Promise.resolve();
  }
  waitForSelector(selector: string, options: unknown) { this.calls.push(['waitForSelector', selector, options]); return Promise.resolve(); }
  $eval(selector: string, fn: (element: { outerHTML: string }) => string) {
    if (this.element === null) { return Promise.reject(new Error(`no ${selector}`)); }
    return Promise.resolve(fn(this.element));
  }
  $(selector: string) {
    this.calls.push(['$', selector]);
    return Promise.resolve(this.element === null ? null : {
      boundingBox: () => Promise.resolve({ width: 40, height: 30 }),
      screenshot: (options: unknown) => { this.calls.push(['element.screenshot', options]); return Promise.resolve(new Uint8Array([9])); },
    });
  }
  pdf(options: unknown) { this.calls.push(['pdf', options]); return Promise.resolve(new Uint8Array([37, 80])); }
}

/** What the fake puppeteer was asked, and how it behaves. */
interface PuppeteerState {
  launches: unknown[];
  contexts: Array<{ options: unknown; closed: number; page: unknown }>;
  pages: unknown[];
  newPageFails: boolean;
  closeFails: boolean;
  browserClosed: number;
  connected: boolean;
}

const state = vi.hoisted((): PuppeteerState => ({ launches: [], contexts: [], pages: [], newPageFails: false, closeFails: false, browserClosed: 0, connected: true }));

vi.mock('puppeteer', () => ({
  default: {
    launch: (options: unknown) => {
      state.launches.push(options);
      return Promise.resolve({
        get connected() { return state.connected; },
        createBrowserContext: (options: unknown) => {
          const context: PuppeteerState['contexts'][number] & { newPage(): Promise<unknown>; close(): Promise<void> } = {
            options, closed: 0, page: undefined,
            newPage: () => {
              if (state.newPageFails) { return Promise.reject(new Error('target crashed')); }
              const page = state.pages.shift();
              context.page = page;
              return Promise.resolve(page);
            },
            close: () => { context.closed += 1; return state.closeFails ? Promise.reject(new Error('gone')) : Promise.resolve(); },
          };
          state.contexts.push(context);
          return Promise.resolve(context);
        },
        close: () => { state.browserClosed += 1; return state.closeFails ? Promise.reject(new Error('gone')) : Promise.resolve(); },
      });
    },
  },
}));

const { BLOCKED_URL_PATTERNS, BLOCKED_URLS, CHROME_ARGS, launchChrome } = await import('./chrome.ts');

/** A request the page makes, answering `allow` as it is told. */
function request(url: string, type = 'script', handled = false): FakeRequest {
  const made: FakeRequest = {
    url: () => url,
    resourceType: () => type,
    isInterceptResolutionHandled: () => handled,
    continue: () => { made.decided = 'continue'; return Promise.resolve(); },
    abort: (reason) => { made.decided = `abort ${reason}`; return Promise.resolve(); },
  };
  return made;
}

const load = (over: object = {}) => ({
  url: 'https://example.com/', headers: {}, userAgent: 'agent/1', timeout: 5_000, idle: 300,
  allow: (url: string) => Promise.resolve(!url.includes('blocked')), ...over,
});

beforeEach(() => {
  state.launches.length = 0;
  state.contexts.length = 0;
  state.pages.length = 0;
  state.newPageFails = false;
  state.closeFails = false;
  state.browserClosed = 0;
  state.connected = true;
});

afterEach(() => { vi.unstubAllGlobals(); });

describe('launchChrome', () => {
  it('launches headless with the flags, and the executable only when one is set', async () => {
    await launchChrome()();
    await launchChrome({ executablePath: '/opt/chrome' })();
    expect(state.launches).toEqual([
      { headless: true, args: [...CHROME_ARGS] },
      { headless: true, executablePath: '/opt/chrome', args: [...CHROME_ARGS] },
    ]);
  });

  it('opens each tab in a private context through its proxy, and closes the context when the page will not open', async () => {
    const browser = await launchChrome()();
    expect(browser.connected).toBe(true);
    state.newPageFails = true;
    await expect(browser.open({ proxy: 'http://127.0.0.1:9' })).rejects.toThrow('target crashed');
    expect(state.contexts[0]).toMatchObject({ options: { proxyServer: 'http://127.0.0.1:9', proxyBypassList: ['<-loopback>'] }, closed: 1 });
    state.closeFails = true;
    await expect(browser.close()).resolves.toBeUndefined();
    expect(state.browserClosed).toBe(1);
  });
});

describe('a Chrome tab', () => {
  async function tab(page: FakePage) {
    state.pages.push(page);
    return (await launchChrome()()).open({ proxy: 'http://127.0.0.1:9' });
  }

  it('loads a page with every request decided by allow, WebSockets blocked and service workers bypassed', async () => {
    const page = new FakePage();
    const allowed = request('https://cdn.example.com/a.js');
    const refused = request('https://blocked.example/x');
    const handled = request('https://cdn.example.com/b.js', 'script', true);
    page.requests = [allowed, refused, handled];
    const loaded = await (await tab(page)).load(load({ headers: { accept: 'text/html' } }));
    expect(loaded).toEqual({ html: '<html>loaded</html>', url: 'https://example.com/final' });
    expect([allowed.decided, refused.decided, handled.decided]).toEqual(['continue', 'abort blockedbyclient', undefined]);
    expect(page.calls).toContainEqual(['setUserAgent', { userAgent: 'agent/1' }]);
    expect(page.calls).toContainEqual(['setBypassServiceWorker', true]);
    expect(page.calls).toContainEqual(['cdp', 'Network.setBlockedURLs', { urlPatterns: BLOCKED_URL_PATTERNS.map((urlPattern) => ({ urlPattern, block: true })) }]);
    expect(page.calls).toContainEqual(['setExtraHTTPHeaders', { accept: 'text/html' }]);
    expect(page.calls).toContainEqual(['goto', 'https://example.com/', { waitUntil: 'domcontentloaded', timeout: 5_000 }]);
    expect(page.calls).toContainEqual(['waitForNetworkIdle', { idleTime: 500, concurrency: 2, timeout: 300 }]);
  });

  it('falls back to the older blocked-URL form, sends no headers when there are none, and skips the quiet wait when idle is 0', async () => {
    const page = new FakePage();
    page.patternsFail = true;
    await (await tab(page)).load(load({ idle: 0 }));
    expect(page.calls).toContainEqual(['cdp', 'Network.setBlockedURLs', { urls: [...BLOCKED_URLS] }]);
    expect(page.calls.map(([name]) => name)).not.toContain('setExtraHTTPHeaders');
    expect(page.calls.map(([name]) => name)).not.toContain('waitForNetworkIdle');
  });

  it('takes a page that never goes quiet as it is, but passes any other wait failure on', async () => {
    const quietless = new FakePage();
    quietless.idleError = Object.assign(new Error('Timed out'), { name: 'TimeoutError' });
    await expect((await tab(quietless)).load(load())).resolves.toMatchObject({ html: '<html>loaded</html>' });
    const broken = new FakePage();
    broken.idleError = new Error('Target closed');
    await expect((await tab(broken)).load(load())).rejects.toThrow('Target closed');
  });

  it('shoots the viewport, or the whole page up to the tallest a shot is, scaled', async () => {
    const page = new FakePage();
    const shotTab = await tab(page);
    const viewport = await shotTab.shoot({ ...load(), width: 400, height: 300, fullPage: false, scale: 2 });
    expect(viewport).toEqual({ bytes: new Uint8Array([1, 2, 3]), width: 800, height: 600, title: 'Example', url: 'https://example.com/final' });
    expect(page.calls).toContainEqual(['setViewport', { width: 400, height: 300, deviceScaleFactor: 2 }]);
    expect(page.calls).toContainEqual(['screenshot', { type: 'png', clip: { x: 0, y: 0, width: 400, height: 300 }, captureBeyondViewport: false }]);
    const whole = await shotTab.shoot({ ...load(), width: 400, height: 300, fullPage: true, scale: 1 });
    expect([whole.width, whole.height]).toEqual([400, 3000]);
    page.whole = { width: 400, height: 20_000 };
    expect((await shotTab.shoot({ ...load(), width: 400, height: 300, fullPage: true, scale: 1 })).height).toBe(8000);
  });

  it('draws SVG, PDF and PNG with no network but its own page, hearing the console', async () => {
    const page = new FakePage();
    const drawTab = await tab(page);
    const draw = { html: '<svg id="d"></svg>', width: 300, height: 200, scale: 2, timeout: 1_000 };
    const svg = await drawTab.draw({ ...draw, format: 'svg', waitFor: '#d' });
    expect(svg).toEqual({ svg: '<svg id="d"></svg>', width: 40, height: 30, console: ['bad thing', 'Error: thrown'] });
    expect(page.calls).toContainEqual(['waitForSelector', '#d', { timeout: 1_000 }]);
    expect(page.calls).toContainEqual(['setContent', '<svg id="d"></svg>', { waitUntil: 'load', timeout: 1_000 }]);
    const own = request('data:text/html,x');
    const outside = request('https://example.com/x.png', 'image');
    const late = request('https://example.com/late', 'image', true);
    page.emit('request', own);
    page.emit('request', outside);
    page.emit('request', late);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect([own.decided, outside.decided, late.decided]).toEqual(['continue', 'abort blockedbyclient', undefined]);
    expect((await drawTab.draw({ ...draw, format: 'pdf' })).bytes).toEqual(new Uint8Array([37, 80]));
    expect(page.calls).toContainEqual(['pdf', { printBackground: true, preferCSSPageSize: true, timeout: 1_000 }]);
    const whole = await drawTab.draw({ ...draw, format: 'png' });
    expect(whole).toMatchObject({ bytes: new Uint8Array([1, 2, 3]), width: 2400, height: 6000 });
    expect(page.calls).toContainEqual(['screenshot', { type: 'png', fullPage: true }]);
    const element = await drawTab.draw({ ...draw, format: 'png', selector: '#d' });
    expect(element).toMatchObject({ bytes: new Uint8Array([9]), width: 80, height: 60 });
    page.element = null;
    await expect(drawTab.draw({ ...draw, format: 'png', selector: '#gone' })).rejects.toThrow('Nothing on the page matches #gone.');
    page.patternsFail = true;
    await drawTab.draw({ ...draw, format: 'pdf' });
    expect(page.calls).toContainEqual(['cdp', 'Network.setBlockedURLs', { urls: [...BLOCKED_URLS] }]);
  });

  it('closes its context once, whatever closing it says', async () => {
    const opened = await tab(new FakePage());
    state.closeFails = true;
    await opened.close();
    await opened.close();
    expect(state.contexts[0]?.closed).toBe(1);
  });
});
