/**
 * Test seams for the web server: a scripted `fetch` (answers by URL, records every request), DNS from a table, a fake
 * headless browser, and fakes of the search provider and the page source, so the implementation runs with no
 * network. Used by the `*.test.ts` files only.
 */
import type { FetchFn } from '@aeye/resources';
import type { HostLookup, PinnedConnect } from '@fnloom/sdk/server';
import type { SearchFoundValue } from '../shared/index.ts';
import type { FetchedPage, FetchSettings, PageSource, SearchArgs, SearchProvider } from './index.ts';
import type { BrowserTab, DrawnTab, HeadlessBrowser, LaunchBrowser, LoadedTab, ShotRequest, ShotTab, TabDraw, TabLoad, TabNetwork, TabShot } from './renderer.ts';

/** One request the scripted fetch saw. */
export interface SeenRequest {
  readonly url: string;
  readonly init: RequestInit;
}

/** An answer to a request: a response (used once), a maker of responses (for URLs asked more than once), or an error to throw. */
export type Answer = Response | Error | ((init: RequestInit) => Response | Promise<Response>);

/** A `fetch` that answers from a table of URLs (unknown URLs get a 404), recording each request. */
export function scriptedFetch(table: Readonly<Record<string, Answer>>): FetchFn & { readonly seen: SeenRequest[] } {
  const seen: SeenRequest[] = [];
  const fetchFn = async (input: string, init: RequestInit): Promise<Response> => {
    seen.push({ url: input, init });
    const answer = table[input];
    if (answer === undefined) { return new Response('not here', { status: 404, statusText: 'Not Found' }); }
    if (answer instanceof Error) { throw answer; }
    if (answer instanceof Response) {
      if (answer.bodyUsed) { throw new Error(`${input} was asked for twice; answer it with a function`); }
      return answer;
    }
    return answer(init);
  };
  return Object.assign(fetchFn, { seen });
}

/**
 * A connection over a scripted fetch, for the loader and the guarded fetch: each request goes to `fetchFn` by its URL,
 * and the address it was pinned to is recorded beside it (`addresses`).
 */
export function pinnedTo(fetchFn: FetchFn): PinnedConnect & { readonly addresses: Array<[string, string | undefined]> } {
  const addresses: Array<[string, string | undefined]> = [];
  const connect: PinnedConnect = (url, address, init) => { addresses.push([url.href, address]); return fetchFn(url.href, init); };
  return Object.assign(connect, { addresses });
}

/** An html response. */
export function html(body: string, init: ResponseInit = {}): Response {
  return new Response(body, { status: 200, ...init, headers: { 'content-type': 'text/html; charset=utf-8', ...headersObject(init.headers) } });
}

/** A redirect to `location`. */
export function redirect(location: string, status = 302): Response {
  return new Response(null, { status, headers: { location } });
}

function headersObject(headers: HeadersInit | undefined): Record<string, string> {
  return headers === undefined ? {} : Object.fromEntries(new Headers(headers).entries());
}

/** DNS from a table; a name not in it doesn't resolve. */
export function tableLookup(table: Readonly<Record<string, readonly string[]>>): HostLookup & { readonly asked: string[] } {
  const asked: string[] = [];
  const lookup: HostLookup = (hostname) => {
    asked.push(hostname);
    const found = table[hostname];
    return found === undefined ? Promise.reject(new Error(`ENOTFOUND ${hostname}`)) : Promise.resolve(found);
  };
  return Object.assign(lookup, { asked });
}

/** Public addresses for the hosts the tests use. */
export const PUBLIC_DNS = { 'example.com': ['93.184.215.14'], 'www.example.com': ['93.184.215.14'], 'app.example.com': ['93.184.215.15'], 'cdn.example.com': ['93.184.215.16'] } as const;

/** What a fake tab does with a load: the html (and URL) it ends with, or an error. */
export type TabScript = (request: TabLoad) => Promise<LoadedTab>;

/** A fake headless browser: each tab runs `script`; it records loads, open tabs and launches. */
export class FakeBrowser implements HeadlessBrowser {
  readonly loads: TabLoad[] = [];
  /** The pages drawn (`web/render`). */
  readonly draws: TabDraw[] = [];
  /** What a draw gives: by default the page's own HTML as the SVG, at its size. */
  drawScript: (request: TabDraw) => Promise<DrawnTab> = (request) => Promise.resolve({ svg: request.html, width: request.width, height: request.height, console: [] });
  /** The pages shot (`web/screenshot`). */
  readonly shots: TabShot[] = [];
  /** What a shot gives: a small PNG at the asked size, titled "Example". */
  shotScript: (request: TabShot) => Promise<ShotTab> = (request) => Promise.resolve({ bytes: new Uint8Array([137, 80, 78, 71]), width: request.width * request.scale, height: request.height * request.scale, title: 'Example', url: request.url });
  /** The network each tab was opened with. */
  readonly networks: TabNetwork[] = [];
  openTabs = 0;
  closedTabs = 0;
  connected = true;
  closed = false;
  readonly #script: TabScript;

  constructor(script: TabScript) {
    this.#script = script;
  }

  open(network: TabNetwork): Promise<BrowserTab> {
    this.networks.push(network);
    this.openTabs += 1;
    let done = false;
    const tab: BrowserTab = {
      load: (request) => { this.loads.push(request); return this.#script(request); },
      draw: (request) => {
        this.draws.push(request);
        return this.drawScript(request);
      },
      shoot: (request) => {
        this.shots.push(request);
        return this.shotScript(request);
      },
      close: () => {
        if (!done) { done = true; this.openTabs -= 1; this.closedTabs += 1; }
        return Promise.resolve();
      },
    };
    return Promise.resolve(tab);
  }

  close(): Promise<void> {
    this.closed = true;
    this.connected = false;
    return Promise.resolve();
  }
}

/**
 * A launcher of fake browsers, counting launches; each launch makes a new one with the same script. With `fail` set,
 * a launch fails as a browser that can't start does.
 */
export function fakeLauncher(script: TabScript): LaunchBrowser & { readonly browsers: FakeBrowser[]; fail: boolean } {
  const browsers: FakeBrowser[] = [];
  const launcher: LaunchBrowser & { readonly browsers: FakeBrowser[]; fail: boolean } = Object.assign(() => {
    if (launcher.fail) { return Promise.reject(new Error('Failed to launch the browser process.')); }
    const browser = new FakeBrowser(script);
    browsers.push(browser);
    return Promise.resolve(browser);
  }, { browsers, fail: false });
  return launcher;
}

/** A search provider that answers with `results` and records what it was asked. */
export class FakeSearch implements SearchProvider {
  readonly asked: Array<{ args: SearchArgs; key: string | undefined }> = [];
  results: SearchFoundValue | Error;

  constructor(results: SearchFoundValue | Error) {
    this.results = results;
  }

  search(args: SearchArgs, options: { key: string | undefined }): Promise<SearchFoundValue> {
    this.asked.push({ args, key: options.key });
    return this.results instanceof Error ? Promise.reject(this.results) : Promise.resolve(this.results);
  }
}

/** A page source that answers with `page` (or throws) and records what it was asked. */
export class FakePages implements PageSource {
  readonly asked: Array<{ url: string; settings: FetchSettings }> = [];
  page: FetchedPage | Error;

  constructor(page: FetchedPage | Error) {
    this.page = page;
  }

  fetch(url: string, settings: FetchSettings): Promise<FetchedPage> {
    this.asked.push({ url, settings });
    return this.page instanceof Error ? Promise.reject(this.page) : Promise.resolve(this.page);
  }

  crawling(): never {
    throw new Error('FakePages answers fetches only; crawl over a PageLoader with a scripted fetch.');
  }

  /** The pages shot, and what a shot gives (or throws). */
  readonly shots: Array<{ url: string; settings: FetchSettings; shot: Omit<ShotRequest, 'url'> }> = [];
  shot: ShotTab | Error = { bytes: new Uint8Array([137, 80, 78, 71]), width: 2560, height: 1600, title: 'Example Domain', url: 'https://example.com/' };

  screenshot(url: string, settings: FetchSettings, shot: Omit<ShotRequest, 'url'>): Promise<ShotTab> {
    this.shots.push({ url, settings, shot });
    return this.shot instanceof Error ? Promise.reject(this.shot) : Promise.resolve(this.shot);
  }
}

/** A fetched html page. */
export function fetchedPage(overrides: Partial<FetchedPage> = {}): FetchedPage {
  return {
    bytes: new TextEncoder().encode('<html><head><title>Example</title></head><body><p>Hello</p></body></html>'),
    mime: 'text/html',
    type: 'html',
    requestedUrl: 'https://example.com/',
    finalUrl: 'https://example.com/',
    status: 200,
    rendered: false,
    renderError: undefined,
    title: 'Example',
    fetched: [overrides.requestedUrl ?? 'https://example.com/'],
    ...overrides,
  };
}
