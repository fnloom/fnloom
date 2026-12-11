/**
 * The config page's checks (the contract's `configComponent.actions`), sent by an admin before there is a config:
 * one search with a key (`test_search`; the hub's kept marker is the saved key, null the machine's), the headless
 * browser drawing a tiny page of our own (`check_browser`), and what the machine sets for each field left out
 * (`machine`). They check what the page sends, never the saved config, but for a kept key.
 */
import { SECRET_KEPT } from '@fnloom/core';
import type { Infer } from '@fnloom/sdk';
import type { BrowserCheck, SearchCheck, WebMachine } from '../shared/index.ts';
import type { WebSettings } from './env.ts';
import type { SearchProvider } from './index.ts';
import type { Renderers } from './renderer.ts';

/** The query a test search sends. */
export const TEST_QUERY = 'fnloom';

/** Why a check failed, in words. */
const wordsOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** One search with the key sent (or saved, or the machine's), one result. */
export async function testSearch(
  key: string | null, saved: () => string | undefined, search: SearchProvider, settings: Pick<WebSettings, 'TAVILY_API_KEY'>,
): Promise<Infer<typeof SearchCheck>> {
  const sent = key === SECRET_KEPT ? saved() : key ?? undefined;
  const used = sent ?? settings.TAVILY_API_KEY;
  const source = sent !== undefined ? 'config' : used !== undefined ? 'machine' : 'none';
  if (used === undefined) { return { ok: false, source, results: 0, problem: 'No Tavily key: paste one here, or set TAVILY_API_KEY where web runs.' }; }
  try {
    const found = await search.search({ query: TEST_QUERY, limit: 1 }, { key: used, signal: AbortSignal.timeout(30_000) });
    const first = found.results[0]?.title;
    return { ok: true, source, results: found.results.length, ...(first === undefined ? {} : { first }) };
  } catch (error) {
    return { ok: false, source, results: 0, problem: wordsOf(error) };
  }
}

/** Start the browser and draw a tiny page with no network, timed. */
export async function checkBrowser(renderers: Renderers, settings: Pick<WebSettings, 'WEB_CHROME'>, now: () => number): Promise<Infer<typeof BrowserCheck>> {
  const chrome = settings.WEB_CHROME ?? 'the Chrome puppeteer installed';
  const start = now();
  try {
    await renderers.draw({ html: '<p>fnloom</p>', width: 200, height: 80, format: 'png', scale: 1, timeout: 20_000 }, AbortSignal.timeout(60_000));
    return { ok: true, took: now() - start, chrome };
  } catch (error) {
    return { ok: false, took: now() - start, chrome, problem: wordsOf(error) };
  }
}

/** What each field falls back to on this machine. */
export function webMachine(s: WebSettings): Infer<typeof WebMachine> {
  return { searchKey: s.TAVILY_API_KEY !== undefined, render: s.WEB_RENDER, allowPrivate: s.WEB_ALLOW_PRIVATE, maxBytes: s.WEB_MAX_BYTES, timeout: s.WEB_TIMEOUT, chrome: s.WEB_CHROME ?? null };
}
