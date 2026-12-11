/**
 * The config page's check: a ready service says its model, device, size and batch; a loading one says so; a wrong or
 * missing one says why in words; and the implementation checks the address it is sent, or its default for null.
 */
import { describe, expect, it } from 'vitest';
import { GEMMA_DIMENSIONS } from '../shared/index.ts';
import { checkService } from './config-checks.ts';
import { createEmbedderImpl } from './impl.ts';

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });

/** A service answering by path, recording the URLs asked. */
function service(answers: Readonly<Record<string, () => Response>>) {
  const asked: string[] = [];
  const fetcher: typeof fetch = (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    asked.push(url);
    const answer = answers[new URL(url).pathname];
    return answer === undefined ? Promise.reject(new TypeError('fetch failed')) : Promise.resolve(answer());
  };
  return { asked, fetcher };
}

const HEALTH = { status: 'ok', model: 'embeddinggemma-300m', device: 'cuda', dim: GEMMA_DIMENSIONS };

describe('the embedder’s config check', () => {
  it('says what a ready service runs', async () => {
    const { fetcher, asked } = service({ '/health': () => json(HEALTH), '/info': () => json({ model: 'embeddinggemma-300m', dim: 768, max_batch: 256 }) });
    expect(await checkService('http://gpu-box:8760/', fetcher)).toEqual({ url: 'http://gpu-box:8760', state: 'ready', model: 'embeddinggemma-300m', device: 'cuda', dim: 768, maxBatch: 256 });
    expect(asked).toEqual(['http://gpu-box:8760/health', 'http://gpu-box:8760/info']);
  });

  it('says a loading service, a wrong one and a missing one in words', async () => {
    const loading = await checkService('http://a:1', service({ '/health': () => json({ ...HEALTH, status: 'loading' }) }).fetcher);
    expect(loading).toMatchObject({ state: 'loading', model: 'embeddinggemma-300m' });
    const other = await checkService('http://a:1', service({ '/health': () => json({ ...HEALTH, dim: 384 }) }).fetcher);
    expect(other.state).toBe('wrong');
    expect(other.problem).toContain('384 numbers');
    const notIt = await checkService('http://a:1', service({ '/health': () => json({ hello: 'world' }) }).fetcher);
    expect(notIt).toMatchObject({ state: 'wrong', problem: 'Something answers there, but it isn\'t the EmbeddingGemma service.' });
    const refused = await checkService('http://a:1', service({ '/health': () => new Response('nope', { status: 404 }) }).fetcher);
    expect(refused).toMatchObject({ state: 'wrong', problem: 'It answered 404 rather than the service\'s status.' });
    const none = await checkService('http://a:1', service({}).fetcher);
    expect(none.state).toBe('unreachable');
    expect(none.problem).toContain('is the service running');
    expect((await checkService('localhost:8760', service({}).fetcher)).problem).toContain('starts with http://');
  });

  it('checks the address it is sent, or the default for null', async () => {
    const { fetcher, asked } = service({ '/health': () => json(HEALTH) });
    const client = { embed: () => Promise.resolve([]), health: () => Promise.reject(new Error('unused')) };
    const { impl } = createEmbedderImpl({ client, defaultUrl: 'http://127.0.0.1:8760', queryCache: 0, fetch: fetcher });
    const run = impl.actions.check_service;
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a config action's context: nothing of it is read
    const ctx = {} as Parameters<typeof run>[1];
    expect((await run({ url: null }, ctx)).url).toBe('http://127.0.0.1:8760');
    expect((await run({ url: 'http://other:9000' }, ctx)).state).toBe('ready');
    expect(asked).toContain('http://other:9000/health');
  });
});
