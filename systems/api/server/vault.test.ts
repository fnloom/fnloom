/**
 * The api system and the vault: a placeholder (`⟦vault:<name>⟧`) in a request's url, params, headers or body, or in its
 * service's headers, is swapped for the value read from the hub for the host it goes to, just before sending; the
 * exchange shown keeps the placeholder; a service that echoes the value gets it back as its placeholder (in the body,
 * the headers and a failure's message); a refusal from the hub stops the request before anything is sent.
 */
import { ConnectKey, QualifiedName, RecordId, vaultPlaceholder } from '@fnloom/core';
import { encodeValue } from '@fnloom/sdk';
import { testHub, type TestSystem } from '@fnloom/sdk/testing';
import type { HostLookup } from '@fnloom/sdk/server';
import { afterEach, describe, expect, it } from 'vitest';
import { api, ApiPayload, HttpRequest } from '../shared/index.ts';
import { API_KIND, ApiService, type ApiFnSpec } from '../shared/services.ts';
import { apiEnv } from './env.ts';
import { prepare, RequestRefused, ResponseFailed, revealRequest, send, unecho, withStandIns, type SendCtx } from './http.ts';
import { pinnedTo } from './testing.ts';
import { createApiImpl, requestNeeds } from './impl.ts';

const KEY = 'sk-test-0123456789abcdef';
const P = vaultPlaceholder('echo_key');
const ECHO = ApiService.parse({ name: 'echo', label: 'Echo', baseUrl: 'https://echo.test/api', auth: { kind: 'none' }, headers: { 'x-service-key': P } });

/** What was sent, and a service that echoes the request's headers back (as httpbin's /headers does). */
function echoing(sent: Array<{ url: string; headers: Record<string, string> }>, status = 200): typeof fetch {
  return (input, init) => {
    const url = input instanceof URL ? input.toString() : typeof input === 'string' ? input : input.url;
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    sent.push({ url, headers });
    return Promise.resolve(new Response(JSON.stringify({ headers, url }), { status, headers: { 'content-type': 'application/json', 'x-echo': headers['x-key'] ?? '' } }));
  };
}

/** A send context over a fake fetch and a vault that answers `echo_key`, recording each read. */
function sendCtx(fetch: typeof globalThis.fetch, reads: Array<{ names: readonly string[]; host?: string | undefined }>, refuse = false): SendCtx {
  return {
    connect: pinnedTo(fetch), signal: new AbortController().signal, credentials: undefined, maxRedirects: 2, guard: { check: () => Promise.resolve(undefined) },
    keep: () => Promise.reject(new Error('no files')), bytes: () => Promise.reject(new Error('no resources')),
    vault: {
      read: (names, options) => {
        reads.push({ names, host: options?.host });
        if (refuse) return Promise.reject(new Error('echo_key may only be sent to elsewhere.test, not echo.test.'));
        return Promise.resolve({ values: Object.fromEntries(names.map((name) => [name, KEY])), missing: {} });
      },
    },
  };
}

describe('sending with vault placeholders', () => {
  it('sends nothing differently without a placeholder', async () => {
    expect(await revealRequest(HttpRequest.parse({ method: 'GET', url: '/x' }), { ...ECHO, headers: {} }, {})).toBeUndefined();
  });

  it('swaps placeholders for the value read for the request\'s host, keeps them in the exchange, and masks the echo', async () => {
    const sent: Array<{ url: string; headers: Record<string, string> }> = [];
    const reads: Array<{ names: readonly string[]; host?: string | undefined }> = [];
    const ctx = sendCtx(echoing(sent), reads);
    const request = HttpRequest.parse({ method: 'GET', url: '/headers', headers: [{ key: 'X-Key', value: `Bearer ${P}` }], params: [{ key: 'k', value: P }] });
    // shown only (never sent), a placeholder stands in as plain text
    expect((await prepare(withStandIns(request), withStandIns(ECHO), ctx)).exchange.headers).toEqual(expect.arrayContaining([{ key: 'x-key', value: 'Bearer [vault:echo_key]' }]));
    const revealed = await revealRequest(request, ECHO, ctx);
    expect(reads).toEqual([{ names: ['echo_key'], host: 'echo.test' }]);
    if (revealed === undefined) throw new Error('nothing revealed');
    const outgoing = await prepare(revealed.request, revealed.service, ctx);
    const answer = await send({ ...outgoing, exchange: unecho(outgoing.exchange, revealed.echoes) }, ECHO, ctx, revealed.echoes);
    // the service got the value, in a header, its own service header and the query
    expect(sent[0]?.headers['x-key']).toBe(`Bearer ${KEY}`);
    expect(sent[0]?.headers['x-service-key']).toBe(KEY);
    expect(sent[0]?.url).toContain(`k=${KEY}`);
    // the trace (logged and shown) keeps the placeholder, the echo in it too; the response the fn gives back is as it
    // came, for the hub's guard to mask (and warn on the run)
    expect(JSON.stringify(answer.exchange)).not.toContain(KEY);
    expect(answer.exchange.headers).toEqual(expect.arrayContaining([{ key: 'x-key', value: `Bearer ${P}` }]));
    expect(answer.exchange.response?.body).toMatchObject({ headers: { 'x-key': `Bearer ${P}`, 'x-service-key': P } });
    expect(answer.exchange.response?.headers).toEqual(expect.arrayContaining([{ key: 'x-echo', value: `Bearer ${P}` }]));
    expect(answer.response.body).toMatchObject({ headers: { 'x-key': `Bearer ${KEY}` } });
  });

  it('masks the echo in a failure too', async () => {
    const sent: Array<{ url: string; headers: Record<string, string> }> = [];
    const ctx = sendCtx(echoing(sent, 401), []);
    const request = HttpRequest.parse({ method: 'GET', url: '/headers', headers: [{ key: 'X-Key', value: P }] });
    const revealed = await revealRequest(request, { ...ECHO, headers: {} }, ctx);
    if (revealed === undefined) throw new Error('nothing revealed');
    const failed = await send(await prepare(revealed.request, revealed.service, ctx), ECHO, ctx, revealed.echoes).catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(ResponseFailed);
    const message = failed instanceof Error ? failed.message : '';
    expect(message).not.toContain(KEY);
    expect(message).toContain(P);
  });

  it('refuses before sending anything when the hub refuses the entry', async () => {
    const sent: Array<{ url: string; headers: Record<string, string> }> = [];
    const ctx = sendCtx(echoing(sent), [], true);
    const request = HttpRequest.parse({ method: 'GET', url: '/headers', headers: [{ key: 'X-Key', value: P }] });
    await expect(revealRequest(request, ECHO, ctx)).rejects.toThrow(RequestRefused);
    await expect(revealRequest(request, ECHO, ctx)).rejects.toThrow(/The vault refused: echo_key may only be sent to elsewhere.test/);
    expect(sent).toEqual([]);
    await expect(revealRequest(request, ECHO, { })).rejects.toThrow(/can't be read here/);
  });
});

describe('the request kind and the vault', () => {
  let kit: TestSystem<'api', typeof api.defs> | undefined;
  afterEach(async () => { await kit?.stop(); kit = undefined; });
  const lookup: HostLookup = () => Promise.resolve(['93.184.216.34']);
  const text = { name: 'text' } as const;
  const SPEC: ApiFnSpec = {
    service: ConnectKey.parse('echo'),
    args: { name: 'obj', props: {} },
    returns: { name: 'any' },
    request: { kind: 'new', type: { name: 'api/HttpRequest' }, value: { method: 'GET', url: '/headers', headers: { kind: 'new', type: { name: 'list', generic: { V: { name: 'api/HttpHeader' } } }, value: [{ kind: 'new', type: { name: 'api/HttpHeader' }, value: { key: 'X-Key', value: { kind: 'new', type: text, value: P } } }] } } },
  };

  it('names a placeholder its request program writes as a need, beside the ones it declares', () => {
    expect(requestNeeds(SPEC)).toEqual([{ name: 'echo_key' }]);
    expect(requestNeeds({ ...SPEC, needs: [{ name: 'echo_key', hosts: ['echo.test'] }] })).toEqual([{ name: 'echo_key', hosts: ['echo.test'] }]);
  });

  it('runs: sends the value read from the hub for the run; its log and progress keep the placeholder', async () => {
    const sent: Array<{ url: string; headers: Record<string, string> }> = [];
    const record = { id: RecordId.parse('rec_echo'), type: QualifiedName.parse('api/Service'), value: encodeValue(api.types.Service, { ...ECHO, headers: {} }), title: 'Echo', version: 1, createdAt: 1, updatedAt: 1 };
    kit = await testHub(api, createApiImpl({ settings: apiEnv.parse(), lookup, connect: pinnedTo(echoing(sent)) }), { records: [record] });
    kit.hub.vault.set('echo_key', KEY);
    const outcome = await kit.hub.run(QualifiedName.parse('api/echo_headers'), {}, { kind: API_KIND, payload: encodeValue(ApiPayload, SPEC) });
    expect(sent[0]?.headers['x-key']).toBe(KEY);
    expect(kit.hub.vaultReads).toEqual([expect.objectContaining({ names: ['echo_key'], host: 'echo.test' })]);
    // the echoed result goes to the hub as it came (the hub's guard masks it there); nothing the system logged has it
    expect(outcome).toMatchObject({ status: 'done', result: { headers: { 'x-key': KEY } } });
    expect(JSON.stringify(kit.hub.logs)).not.toContain(KEY);
    expect(JSON.stringify(kit.hub.logs)).toContain(P);
  });
});
