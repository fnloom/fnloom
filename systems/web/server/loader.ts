/**
 * Fetching a URL for the hub: `@aeye/resources`' `fetchResource` (type detection by content, header, extension and
 * text; charsets; the byte cap; the timeout) over the guarded fetch (every redirect hop checked, failures classed),
 * with script-built html rendered by the shared headless browser first under `auto`, and the page's title worked out.
 * The bytes go to the hub as they are (text as utf-8); the hub converts them.
 */
import { fetchResource, htmlToCleanMarkdown, type FetchFn, type ResolveOptions, type ResourceRegistry } from '@aeye/resources';
import type { RenderModeValue } from '../shared/index.ts';
import { labelOf, parseWebUrl, redactUrl } from '../shared/urls.ts';
import type { HostLookup, PinnedConnect } from '@fnloom/sdk/server';
import { AddressGuard, type AddressCheck } from './guard.ts';
import { guardedFetch } from './http.ts';
import type { FetchedPage, FetchSettings, PageSource } from './index.ts';
import { WebProblem, isAbort, isTimeout, messageOf } from './problem.ts';
import type { Renderers, ShotRequest, ShotTab } from './renderer.ts';

/** A title for fetched content: an html page's own (`<title>`, `og:title`, the first `<h1>`), else a label from its URL. */
export function titleFor(type: string | undefined, bytes: Uint8Array, url: string): string {
  if (type === 'html') {
    const title = htmlToCleanMarkdown(new TextDecoder().decode(bytes), { baseUrl: url, links: false, images: false }).title?.replace(/\s+/g, ' ').trim();
    if (title !== undefined && title !== '') { return title; }
  }
  return labelOf(url);
}

/** What the loader is built from. */
export interface LoaderDeps {
  /** What detects types and parses pages (`createDocumentRegistry`). */
  readonly registry: ResourceRegistry;
  /** How each checked request is sent: to the address it was checked at (aeye's `pinnedConnect()` in production). */
  readonly connect: PinnedConnect;
  readonly lookup: HostLookup;
  readonly renderers: Renderers;
  /** The most redirects one fetch follows. */
  readonly redirects: number;
  readonly userAgent: string;
}

/** `PageSource` over `fetchResource`. */
export class PageLoader implements PageSource {
  readonly #deps: LoaderDeps;

  constructor(deps: LoaderDeps) {
    this.#deps = deps;
  }

  crawling(settings: FetchSettings, signal: AbortSignal, before: (url: URL) => Promise<void>, fetched: (url: string) => void): { registry: ResourceRegistry; options: ResolveOptions } {
    return { registry: this.#deps.registry, options: this.#options(settings, signal, fetched, before) };
  }

  /**
   * The options every fetch goes through: the guarded fetch (each hop checked, and each one requested told to
   * `fetched`), the renderer under its mode, the limits.
   */
  #options(settings: FetchSettings, signal: AbortSignal | undefined, fetched: (url: string) => void, before?: (url: URL) => Promise<void>): ResolveOptions {
    const guard = new AddressGuard(this.#deps.lookup, settings.allowPrivate);
    const render: RenderModeValue = settings.render;
    // every URL that goes out, redirects included, is said on the run (credentials redacted)
    const told: AddressCheck = { check: async (url, given) => { const address = await guard.check(url, given); fetched(redactUrl(url)); return address; }, address: (host, given) => guard.address(host, given) };
    const guarded = guardedFetch({ connect: this.#deps.connect, guard: told, redirects: this.#deps.redirects, maxBytes: settings.maxBytes });
    // a crawl's links may carry fragments, which are never sent
    const fetch: FetchFn = before === undefined ? guarded : async (input, init) => {
      const url = parseWebUrl(input);
      if (url === undefined) { return await guarded(input, init); }
      url.hash = '';
      await before(url);
      return await guarded(url.href, init);
    };
    return {
      fetch,
      headers: { 'user-agent': this.#deps.userAgent },
      maxBytes: settings.maxBytes,
      timeoutMs: settings.timeout,
      render,
      ...(render === 'never' ? {} : { renderer: this.#deps.renderers.renderer(guard) }),
      ...(signal === undefined ? {} : { signal }),
    };
  }

  async screenshot(input: string, settings: FetchSettings, shot: Omit<ShotRequest, 'url'>, signal?: AbortSignal): Promise<ShotTab> {
    const url = parseWebUrl(input);
    if (url === undefined) { throw new WebProblem('bad-url', `"${input}" isn't an http or https URL.`); }
    const guard = new AddressGuard(this.#deps.lookup, settings.allowPrivate);
    // the page's own address is checked before the browser opens anything; its requests are checked as they go
    await guard.check(url, signal);
    try {
      return await this.#deps.renderers.screenshot({ ...shot, url: url.href }, guard, signal);
    } catch (error) {
      if (error instanceof WebProblem || signal?.aborted === true || isAbort(error)) { throw error; }
      if (isTimeout(error)) { throw new WebProblem('timeout', `${redactUrl(url)} took longer than ${settings.timeout} ms.`, { cause: error }); }
      throw new WebProblem('render-failed', `Couldn't take a picture of ${redactUrl(url)}: ${messageOf(error)}`, { cause: error });
    }
  }

  async fetch(input: string, settings: FetchSettings, signal?: AbortSignal): Promise<FetchedPage> {
    const url = parseWebUrl(input);
    if (url === undefined) { throw new WebProblem('bad-url', `"${input}" isn't an http or https URL.`); }
    const fetched: string[] = [];
    try {
      const page = await fetchResource(url.href, this.#deps.registry, this.#options(settings, signal, (hop) => { fetched.push(hop); }));
      const bytes = page.source.input;
      return {
        bytes,
        mime: page.source.mimeType,
        type: page.source.type,
        requestedUrl: url.href,
        finalUrl: page.url,
        status: page.status,
        rendered: page.renderedBy !== undefined,
        renderError: page.renderError,
        title: titleFor(page.source.type, bytes, page.url),
        fetched,
      };
    } catch (error) {
      if (error instanceof WebProblem || signal?.aborted === true || isAbort(error)) { throw error; }
      if (isTimeout(error)) { throw new WebProblem('timeout', `${redactUrl(url)} took longer than ${settings.timeout} ms.`, { cause: error }); }
      throw new WebProblem('network', `Couldn't fetch ${redactUrl(url)}: ${messageOf(error)}`, { cause: error });
    }
  }
}
