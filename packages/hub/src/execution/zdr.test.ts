/**
 * Zero data retention through the hub AI (`zdr.ts` in core): with the admin's setting on, every call the hub makes
 * through OpenRouter (decisions, embeddings, chat) is routed to ZDR endpoints only, a model that can't keep it is
 * refused before anything is sent, and the model views mark which models can.
 */
import { OpenRouterProvider } from '@aeye/openrouter';
import { SecretId, type SecretId as SecretIdType } from '@fnloom/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { memoryLog } from '../testing.ts';
import { AeyeLlm, createHubAi, zdrOf, type HubAiHooks } from './ai.ts';
import { buildProvider } from './providers.ts';

/** Hooks that let every call through. */
const hooks: Pick<HubAiHooks, 'before' | 'after' | 'failed'> = { before: () => Promise.resolve(), after: () => Promise.resolve(), failed: () => Promise.resolve() };

/** What the fake OpenRouter was sent, by path. */
interface Sent { readonly path: string; readonly body: unknown }

/** A fake OpenRouter on the global fetch: decisions, embeddings and chat answers, and what each was sent. */
function fakeOpenRouter(): Sent[] {
  const sent: Sent[] = [];
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
    sent.push({ path: url.pathname, body });
    const json = url.pathname.endsWith('/decisions')
      ? { answers: { yes: { type: 'noul', noul: 0.9 } }, usage: { input_tokens: 3, output_tokens: 1 } }
      : url.pathname.endsWith('/embeddings')
        ? { data: [{ embedding: [0.1, 0.2], index: 0 }], usage: { prompt_tokens: 2 } }
        : { id: 'gen', choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
    return Promise.resolve(new Response(JSON.stringify(json), { status: 200, headers: { 'content-type': 'application/json' } }));
  });
  return sent;
}

/** The hub engine over one OpenRouter provider, requiring zero data retention or not. */
function engine(zdr: boolean): AeyeLlm {
  const { log } = memoryLog();
  return new AeyeLlm(createHubAi({ providers: { openrouter: new OpenRouterProvider({ apiKey: 'k', defaultParams: { appName: 'harness' } }) }, hooks, log, zdr }));
}

const ZDR_ROUTING = { zdr: true, data_collection: 'deny' };
const hub = { purpose: 'test' };
const yes = { yes: { type: 'predicate' as const, instructions: 'Yes?' } };

afterEach(() => { vi.unstubAllGlobals(); });

describe('zero data retention on the hub AI', () => {
  it('routes decisions, embeddings and chat to ZDR endpoints only while it is required', async () => {
    const sent = fakeOpenRouter();
    const llm = engine(true);
    await llm.decide({ input: 'Charged twice.', questions: yes, metadata: { model: 'typesafe/jev-1.14', provider: 'openrouter' } }, hub);
    await llm.embed({ inputs: ['hello'], metadata: { model: 'amazon/titan-embed-text-v2', provider: 'openrouter' } }, hub);
    // the fake answers as one JSON body, not a stream: what matters is the request it was sent
    const chunks: unknown[] = [];
    for await (const chunk of llm.streamer({ messages: [{ role: 'user', content: 'hi' }] }, { ...hub, metadata: { model: 'mistralai/mistral-nemo' } })) chunks.push(chunk);
    expect(sent.map((s) => s.path)).toEqual(['/api/alpha/decisions', '/api/v1/embeddings', '/api/v1/chat/completions']);
    for (const call of sent) expect(call.body).toMatchObject({ provider: ZDR_ROUTING });
  });

  it('sends no routing while it is off', async () => {
    const sent = fakeOpenRouter();
    await engine(false).decide({ input: 'x', questions: yes, metadata: { model: 'typesafe/jev-1.14', provider: 'openrouter' } }, hub);
    expect(sent[0]?.body).not.toHaveProperty('provider');
  });

  it('refuses a model no ZDR endpoint serves, before anything is sent', async () => {
    const sent = fakeOpenRouter();
    await expect(engine(true).embed({ inputs: ['hello'], metadata: { model: 'mongodb/voyage-4', provider: 'openrouter' } }, hub)).rejects.toThrow(/Zero data retention is required/);
    expect(sent).toEqual([]);
  });

  it('marks which models can keep it, and blocks the others only while it is required', () => {
    const find = (llm: AeyeLlm, id: string) => llm.models().find((model) => model.id === id);
    expect(find(engine(true), 'typesafe/jev-1.14')).toMatchObject({ zdr: true });
    expect(find(engine(true), 'mongodb/voyage-4')).toMatchObject({ zdr: false });
    expect(find(engine(true), 'mongodb/voyage-4')?.blocked).toMatch(/^Zero data retention is required/);
    expect(find(engine(false), 'mongodb/voyage-4')).not.toHaveProperty('blocked');
    expect(zdrOf(undefined, true)).toEqual({ zdr: true });
  });
});

describe('provider records', () => {
  const key = (id: SecretIdType): Promise<string> => Promise.resolve(`key of ${id}`);
  const gpt = { id: 'gpt-5.4-mini', provider: 'openai', name: 'GPT', capabilities: new Set(['chat' as const]), tier: 'efficient' as const, pricing: {}, contextWindow: 1000, privacy: { zdr: true, zdrBy: 'account' as const } };

  it('give OpenAI, Anthropic and Bedrock their zero-data-retention arrangement', async () => {
    const without = await buildProvider({ provider: 'openai', apiKey: SecretId.parse('sec_1') }, key, 4_096);
    const withIt = await buildProvider({ provider: 'openai', apiKey: SecretId.parse('sec_1'), zdrAccount: true }, key, 4_096);
    expect(without.zdrRefusal?.(gpt)).toMatch(/zdrAccount/);
    expect(withIt.zdrRefusal?.(gpt)).toBeUndefined();
    const anthropic = await buildProvider({ provider: 'anthropic', apiKey: SecretId.parse('sec_2'), zdrAccount: true }, key, 4_096);
    expect(anthropic.zdrRefusal?.({ ...gpt, provider: 'anthropic', id: 'claude-sonnet-5' })).toBeUndefined();
    const aws = await buildProvider({ provider: 'aws', region: 'us-east-1', auth: { kind: 'apiKey', apiKey: SecretId.parse('sec_3') }, zdrAccount: true }, key, 4_096);
    expect(aws.zdrRefusal?.({ ...gpt, provider: 'aws', id: 'amazon.nova-micro-v1:0' })).toBeUndefined();
  });
});
