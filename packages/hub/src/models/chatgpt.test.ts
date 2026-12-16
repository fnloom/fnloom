/**
 * People's ChatGPT plans: signing in (heard on this machine, or pasted), and calls on them through the real hub AI: each
 * on its own person's plan, only when one of its models was picked, and said plainly when it can't go on. OpenAI is a
 * fake `fetch` under aeye's real provider.
 */
import { generateKeyPairSync, sign } from 'node:crypto';
import { limiter } from '@ayepi/rate';
import { ActorId, CHATGPT_PROVIDER, mintId, type SecretId } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { AeyeLlm, createHubAi, HubAiHooks, SwitchingLlm } from '../execution/ai.ts';
import { failureOf, isTransient } from '../execution/failures.ts';
import { InteractionRecorder } from '../execution/interactions.ts';
import { HubLedger } from '../execution/ledger.ts';
import { LedgerSpend } from '../execution/spend.ts';
import { says, ScriptedProvider, TEST_MODEL, testSettings } from '../execution/testing.ts';
import { StoreModelCallLog } from '../metrics/calls.ts';
import { memoryLog, RecordingBus, testStore } from '../testing.ts';
import { ChatGPTPlans } from './chatgpt.ts';

const ANN = ActorId.parse('act_ann');
const BO = ActorId.parse('act_bo');
const SCOPES = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const SOL = `${CHATGPT_PROVIDER}/gpt-6.2-sol`;

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const part = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url');

/** A fake OpenAI where signing in with code `ann` gives ann's plan, and so on; `refuse` ends or exhausts a person's. */
function openai() {
  const nonces = new Map<string, string>();
  const asked: string[] = [];
  const revoked: string[] = [];
  const state = { scope: SCOPES, expired: new Set<string>(), usedUp: new Set<string>(), models: ['gpt-6.2-sol'], renewals: 0 };
  const idToken = (who: string): string => {
    const body = `${part({ alg: 'RS256', kid: 'k1' })}.${part({ iss: 'https://auth.openai.com', aud: `app_${who}`, sub: who, email: `${who}@example.com`, nonce: nonces.get(who), exp: Math.floor(Date.now() / 1000) + 3_600 })}`;
    return `${body}.${sign('sha256', Buffer.from(body), privateKey).toString('base64url')}`;
  };
  const fetcher: typeof fetch = async (input, init = {}) => {
    const url = input instanceof Request ? input.url : String(input);
    const body = new URLSearchParams(typeof init.body === 'string' ? init.body : '');
    const token = new Headers(init.headers).get('authorization')?.replace('Bearer ', '') ?? '';
    const who = token.split('-')[1] ?? '';
    if (url.endsWith('/jwks.json')) return Response.json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1' }] });
    if (url.endsWith('/oauth/revoke')) { revoked.push(body.get('token') ?? ''); return new Response(''); }
    if (url.endsWith('/oauth/token')) {
      const person = body.get('code') ?? body.get('refresh_token')?.split('-')[1] ?? '';
      if (state.expired.has(person)) return Response.json({ error: 'refresh_token_expired' }, { status: 400 });
      if (body.get('grant_type') === 'refresh_token') state.renewals++;
      const n = String(state.renewals);
      return Response.json({ access_token: `at-${person}-${n}`, refresh_token: `rt-${person}-${n}`, expires_in: 3_600, scope: state.scope, ...(body.has('code') ? { id_token: idToken(person) } : {}) });
    }
    if (url.endsWith('/v1/models')) return Response.json({ models: state.models.map((slug) => ({ slug, display_name: slug.toUpperCase(), visibility: 'list' })) });
    if (url.endsWith('/v1/responses')) {
      asked.push(who);
      if (state.expired.has(who)) return Response.json({ detail: 'no' }, { status: 401 });
      if (state.usedUp.has(who)) return Response.json({ error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'over' } }, { status: 429 });
      const events = [
        { type: 'response.output_text.delta', delta: `Hi from ${who}` },
        { type: 'response.completed', response: { output: [], usage: { input_tokens: 5, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 }, output_tokens: 2, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 7 } } },
      ];
      return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
    }
    throw new Error(`nothing answers ${url}`);
  };
  return { fetcher, nonces, asked, revoked, state };
}

async function world() {
  const store = await testStore();
  const { log } = memoryLog();
  const vault = new Map<SecretId, string>();
  const ai = openai();
  const time = { now: Date.now() };
  const offer = { on: true };
  const make = (): ChatGPTPlans => new ChatGPTPlans({
    store, log, clock: () => time.now, offered: () => offer.on, fetch: ai.fetcher,
    secrets: {
      store: ({ value }) => { const id = mintId('secret'); vault.set(id, value); return Promise.resolve(id); },
      reveal: (id) => Promise.resolve(vault.get(id)), remove: (id) => Promise.resolve(vault.delete(id)),
    },
  });
  const plans = make();

  /** Where ChatGPT would send the browser back to, for someone who signed in there. */
  const callback = (url: string, who: string): string => {
    const query = new URL(url).searchParams;
    ai.nonces.set(who, query.get('nonce') ?? '');
    return `${query.get('redirect_uri') ?? ''}?code=${who}&client_id=app_${who}&state=${query.get('state') ?? ''}`;
  };
  const connect = async (actor: ActorId, who: string): Promise<void> => {
    const started = await plans.start(actor);
    expect(await plans.finish(actor, started.id, callback(started.url, who))).toEqual({ status: 'connected' });
  };

  // the real hub AI, with an OpenRouter beside the plans
  const other = new ScriptedProvider();
  other.models = [{ ...TEST_MODEL, id: 'gpt-6.2-sol' }, TEST_MODEL];
  let n = 0;
  const base = { store, bus: new RecordingBus(), clock: () => time.now, random: () => `${++n}`, settings: testSettings(), log };
  const hooks = new HubAiHooks({
    ...base, ledger: new HubLedger(base, new LedgerSpend(store)), recorder: new InteractionRecorder(base), calls: new StoreModelCallLog({ store, clock: base.clock, log, random: base.random }),
    costs: { addCost: () => Promise.resolve(), addTokens: () => Promise.resolve() }, modelLimit: limiter({ limit: 100, window: 60_000 }),
  });
  const engine = new SwitchingLlm((providers) => new AeyeLlm(createHubAi({ providers, hooks, log, models: other.models })), { openrouter: other });
  const rebuild = async (): Promise<void> => { await engine.use({ openrouter: other, ...(await plans.load()) }); };
  const ask = async (actor: ActorId | undefined, metadata: { model?: string; weights?: { cost: number } }): Promise<string> => {
    let text = '';
    for await (const chunk of engine.streamer({ messages: [{ role: 'user', content: 'Hi' }] }, { purpose: 'test', ...(actor === undefined ? {} : { actor }) }, metadata)) text += chunk.content ?? '';
    return text;
  };
  return { store, vault, ai, time, offer, plans, make, callback, connect, engine, other, rebuild, ask };
}

/** Some text with this in it. */
const containing = (text: string): unknown => expect.stringContaining(text);

const failure = async (call: Promise<unknown>) => call.then(() => { throw new Error('it should have failed'); }, (error: unknown) => failureOf(error));

describe('connecting a ChatGPT plan', () => {
  it('finishes by itself when the browser is on this machine', async () => {
    const { plans, callback, store, vault } = await world();
    expect(await plans.view(ANN)).toEqual({ offered: true, status: 'disconnected', models: [] });
    const { id, url } = await plans.start(ANN);
    expect(new URL(url).searchParams.get('client_id')).toBe('dynamic_agent_client');
    expect(plans.status(ANN, id)).toEqual({ status: 'waiting' });
    // still there for a page opened again
    expect((await plans.view(ANN)).waiting).toEqual({ id, url });
    // no one else's, and nothing else on this machine, can touch it
    expect(plans.status(BO, id).status).toBe('failed');
    expect((await fetch(callback(url, 'ann').replace(/state=.*/, 'state=guess'))).status).toBe(404);

    const page = await fetch(callback(url, 'ann'));
    expect(await page.text()).toContain('Your ChatGPT plan is connected');
    expect(plans.status(ANN, id)).toEqual({ status: 'connected' });
    expect(await plans.view(ANN)).toEqual({ offered: true, status: 'connected', email: 'ann@example.com', models: ['GPT-6.2-SOL'] });
    // the tokens are in the vault alone
    expect(JSON.stringify(await store.table('chatgptPlans').get(ANN))).not.toContain('at-ann');
    expect([...vault.values()].join()).toContain('at-ann');
    await expect(fetch(callback(url, 'ann'))).rejects.toThrow();
  });

  it('takes a pasted address, and keeps waiting after a wrong one', async () => {
    const { plans, callback } = await world();
    const { id, url } = await plans.start(ANN);
    expect(await plans.finish(ANN, id, 'hello')).toMatchObject({ status: 'waiting', problem: containing('isn\'t the address this sign-in ended on') });
    expect((await plans.finish(BO, id, callback(url, 'bo'))).status).toBe('failed');
    // heard and pasted at once: the code is spent once
    const address = ` ${callback(url, 'ann')}\n`;
    expect(await Promise.all([plans.finish(ANN, id, address), plans.finish(ANN, id, address)])).toEqual([{ status: 'connected' }, { status: 'connected' }]);
  });

  it('can be given up', async () => {
    const { plans, callback } = await world();
    const { id, url } = await plans.start(ANN);
    expect([plans.cancel(BO, id), plans.cancel(ANN, id)]).toEqual([false, true]);
    expect(await plans.view(ANN)).not.toHaveProperty('waiting');
    expect((await plans.finish(ANN, id, callback(url, 'ann'))).status).toBe('failed');
  });

  it('says so when the plan was not shared, or the hub doesn\'t offer it', async () => {
    const { plans, callback, ai, offer } = await world();
    ai.state.scope = 'openid email';
    const { id, url } = await plans.start(ANN);
    expect(await plans.finish(ANN, id, callback(url, 'ann'))).toMatchObject({ status: 'failed', problem: containing('allow it') });
    expect((await plans.view(ANN)).status).toBe('disconnected');
    offer.on = false;
    expect((await plans.view(ANN)).offered).toBe(false);
    await expect(plans.start(ANN)).rejects.toMatchObject({ status: 403 });
  });

  it('disconnects there and here, and signs in to the same account again', async () => {
    const { plans, connect, ai, vault, store } = await world();
    await connect(ANN, 'ann');
    expect(await plans.disconnect(ANN)).toEqual({ ended: true });
    expect(ai.revoked).toEqual(['rt-ann-0']);
    expect([...vault.values()].join()).not.toContain('at-ann');
    expect(await plans.view(ANN)).toMatchObject({ status: 'disconnected', email: 'ann@example.com', models: [] });

    const again = new URL((await plans.start(ANN)).url).searchParams;
    expect([again.get('client_id'), again.get('login_hint')]).toEqual(['app_ann', 'ann@example.com']);
    const other = new URL((await plans.start(ANN, true)).url).searchParams;
    expect(other.get('client_id')).toBe('dynamic_agent_client');
    // one id for this hub, whoever signs in
    expect(new URL((await plans.start(BO)).url).searchParams.get('ext_agent_host_id')).toBe(again.get('ext_agent_host_id'));
    expect(vault.size).toBe(await store.table('chatgptPlans').count());
  });
});

describe('calls on ChatGPT plans', () => {
  it('go on their own person\'s plan, and cost nothing', async () => {
    const { connect, rebuild, ask, ai, store, other } = await world();
    await connect(ANN, 'ann');
    await connect(BO, 'bo');
    await rebuild();
    expect(await Promise.all([ask(ANN, { model: SOL }), ask(BO, { model: SOL })])).toEqual(['Hi from ann', 'Hi from bo']);
    expect(ai.asked.sort()).toEqual(['ann', 'bo']);
    expect(other.requests).toHaveLength(0);
    expect((await store.table('modelCalls').find({ limit: 5 })).items).toMatchObject([{ provider: CHATGPT_PROVIDER, cost: 0 }, { provider: CHATGPT_PROVIDER, cost: 0 }]);
  });

  it('happen only when a plan\'s model was picked', async () => {
    const { connect, rebuild, ask, ai, other } = await world();
    await connect(ANN, 'ann');
    await rebuild();
    other.script(says('on the key'), says('cheapest'));
    // the same model by its bare name, and the hub's own choice by cost, stay off the plan
    expect(await ask(ANN, { model: 'gpt-6.2-sol' })).toBe('on the key');
    expect(await ask(ANN, { weights: { cost: 1 } })).toBe('cheapest');
    expect(ai.asked).toEqual([]);
  });

  it('are refused for anyone without one, never sent elsewhere', async () => {
    const { plans, connect, rebuild, ask, ai, other, offer } = await world();
    await connect(ANN, 'ann');
    await rebuild();
    const bo = await failure(ask(BO, { model: SOL }));
    expect(bo).toMatchObject({ failure: { kind: 'auth' }, error: containing('connect it in Settings') });
    expect((await failure(ask(undefined, { model: SOL }))).error).toContain('for no one');
    // a chat still set to a plan's model after it was disconnected
    await plans.disconnect(ANN);
    await rebuild();
    expect((await failure(ask(ANN, { model: SOL }))).error).toContain('connect it in Settings');
    offer.on = false;
    expect((await failure(ask(ANN, { model: SOL }))).failure.kind).toBe('auth');
    expect([ai.asked.length, other.requests.length]).toEqual([0, 0]);
  });

  it('say the plan is used up, without trying again', async () => {
    const { connect, rebuild, ask, ai } = await world();
    await connect(ANN, 'ann');
    await rebuild();
    ai.state.usedUp.add('ann');
    const used = await failure(ask(ANN, { model: SOL }));
    expect(used.error).toContain('https://chatgpt.com/settings/usage');
    expect([used.failure.kind, isTransient(used.failure.kind)]).toEqual(['quota', false]);
    expect(ai.asked).toEqual(['ann']);
  });

  it('keep the sign-in fresh, and read its models again a day later', async () => {
    const { plans, make, connect, rebuild, ask, ai, vault, time } = await world();
    await connect(ANN, 'ann');
    await rebuild();
    // the stored token has run out: renewed, and the new one kept
    for (const [id, value] of vault) vault.set(id, value.replace(/"expiresAt":\d+/, '"expiresAt":0'));
    expect(await ask(ANN, { model: SOL })).toBe('Hi from ann');
    expect([...vault.values()].join()).toContain('rt-ann-1');
    expect(vault.size).toBe(1);
    expect(await make().modelsOf(ANN)).toEqual(new Set(['gpt-6.2-sol']));

    // a day later the models are read again
    ai.state.models = ['gpt-6.2-sol', 'gpt-7'];
    time.now += 25 * 60 * 60_000;
    await plans.view(ANN);
    await expect.poll(async () => (await plans.view(ANN)).models).toEqual(['GPT-6.2-SOL', 'GPT-7']);
  });

  it('ask for a new sign-in when it has ended', async () => {
    const { plans, connect, rebuild, ask, ai } = await world();
    await connect(ANN, 'ann');
    await rebuild();
    ai.state.expired.add('ann');
    expect((await failure(ask(ANN, { model: SOL }))).failure.kind).toBe('auth');
    expect(await plans.view(ANN)).toMatchObject({ status: 'expired', problem: containing('Connect it again') });
    expect(await plans.modelsOf(ANN)).toEqual(new Set());
  });
});
