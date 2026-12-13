/**
 * Marketplace sources at their edges: a capped read with no body or a body that runs over, a source whose search fails
 * (502 naming it), the public feed's answers that fail or name another system, and a taken source name.
 */
import { SystemName } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { findListing, Marketplace, publicMarketplaceSource, readCapped, type MarketplaceSource } from './index.ts';

const tooBig = (size?: number) => new Error(`too big: ${size === undefined ? 'over' : String(size)}`);

describe('a capped read', () => {
  it('reads nothing from a body-less answer, and stops once the bytes run over the cap', async () => {
    expect(await readCapped(new Response(null, { status: 204 }), 10, tooBig)).toEqual(new Uint8Array(0));
    const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array(6)); controller.enqueue(new Uint8Array(6)); controller.close(); } });
    await expect(readCapped(new Response(stream), 10, tooBig)).rejects.toThrow('too big: over');
    await expect(readCapped(new Response('12345678901', { headers: { 'content-length': '11' } }), 10, tooBig)).rejects.toThrow('too big: 11');
    expect(new TextDecoder().decode(await readCapped(new Response('hello'), 10, tooBig))).toBe('hello');
  });
});

describe('finding a listing', () => {
  it('names the source when asking it fails, and says when it lists nothing by that name', async () => {
    const broken: MarketplaceSource = { name: 'company', capability: 'marketplace.private', search: () => Promise.reject(new Error('signed out')) };
    await expect(findListing(broken, 'notes')).rejects.toMatchObject({ status: 502, code: 'SOURCE_FAILED', message: "couldn't ask company: signed out" });
    // a source that answers by name
    const byName: MarketplaceSource = { name: 'company', capability: 'marketplace.private', search: () => Promise.resolve([]), listing: (name) => Promise.resolve(name === 'notes' ? { name: SystemName.parse('notes'), description: 'Notes.', install: { type: 'npm', spec: 'notes' } } : undefined) };
    await expect(findListing(byName, 'notes')).resolves.toMatchObject({ name: 'notes', source: 'company' });
    await expect(findListing(byName, 'other')).rejects.toMatchObject({ status: 404, code: 'NOT_LISTED' });
  });
});

describe('the public marketplace', () => {
  it('fails a search the feed refuses, and answers no listing for a failed or mismatched one', async () => {
    const answers: Record<string, () => Response> = {
      '/hub/v1/systems': () => new Response('down', { status: 503 }),
      '/hub/v1/systems/notes': () => Response.json({ system: { name: 'other', description: 'Other.', install: { type: 'npm', spec: 'other' } } }),
      '/hub/v1/systems/broken': () => new Response('oops', { status: 500 }),
    };
    const fetch: typeof globalThis.fetch = (input) => {
      const path = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url).pathname;
      const answer = answers[path];
      return Promise.resolve(answer === undefined ? new Response('none', { status: 404 }) : answer());
    };
    const source = publicMarketplaceSource({ url: 'https://market.example/hub/v1/', fetch });
    await expect(source.search({ text: 'Notes ', limit: 5 })).rejects.toThrow('the public marketplace answered 503');
    await expect(source.listing?.('notes')).resolves.toBeUndefined();
    await expect(source.listing?.('missing')).resolves.toBeUndefined();
    await expect(source.listing?.('broken')).rejects.toThrow('the public marketplace answered 500');
  });

  it('refuses a second source by a name already taken', () => {
    const one: MarketplaceSource = { name: 'company', capability: 'marketplace.private', search: () => Promise.resolve([]) };
    const marketplace = new Marketplace([one]);
    expect(() => { marketplace.add({ ...one }); }).toThrow('a marketplace source named company is already registered');
  });
});
