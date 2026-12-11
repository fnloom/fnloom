/**
 * The request cost warning over the web API: off until an admin sets a threshold; a draft over it warns; someone shown
 * no spending gets the warning without figures, someone who may not see model names gets the estimate without the
 * model; a member can't set it, and can't ask about a chat they don't see. The compactor is faked to price the chat.
 */
import { ActorId, mintId, QualifiedName, SessionId, type Session, type Tokens } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { requestEstimateAnswer, requestWarningView } from '../../metrics/request-warning.ts';
import { ScryptHasher } from '../hash.ts';
import { rig, severalPeople, testSettings, webRig } from '../testing/rig.ts';
import type { HubCompactor } from '../../execution/compaction.ts';

const chatId = SessionId.parse('ses_draft');
/** The rig's clock, once it is made. */
let clock = (): number => 0;

function chat(owner: ActorId): Session {
  return {
    id: chatId, title: 'Plans', owner, agent: QualifiedName.parse('hub/chat'), participants: [], systems: 'all', tools: [], context: [], status: 'idle',
    transcript: [], createdAt: 1, updatedAt: 1, archived: false,
  };
}

/** The chat model each estimate priced (`Session.model` as the compactor was handed it). */
const priced: unknown[] = [];

/** A chat on a $1 / $2 / $0.10 model whose last request, 2 minutes ago, sent 200,000 tokens and got 1,000 back. */
function pricedCompactor(): Partial<HubCompactor> {
  return {
    chatModel: (session) => { priced.push(session.model); return Promise.resolve({ model: 'test-model', metadata: { model: 'test-model', provider: 'openrouter' } }); },
    prices: () => ({ input: 1, output: 2, cached: 0.1 }),
    settings: () => Promise.resolve({ threshold: 80, size: { share: 0.1 }, oldChatMinutes: 5, alwaysCompactionModel: false, minTokens: 2_000, maxTokens: 16_000, from: { threshold: 'default', size: 'default', oldChatMinutes: 'default', alwaysCompactionModel: 'default' } }),
    size: () => Promise.resolve({ tokens: 200_000, last: { model: 'test-model', provider: 'openrouter', at: clock() - 2 * 60_000, prompt: 200_000, output: 1_000 }, typicalOutput: 1_000 }),
    estimator: () => Promise.resolve(undefined),
    plannedTokens: () => Promise.resolve(undefined),
  };
}

async function people() {
  const who: { owner?: ActorId } = {};
  const r = await rig({
    chat: { sessions: { get: (id, viewer) => Promise.resolve(id === chatId && who.owner !== undefined && viewer === who.owner ? chat(who.owner) : undefined) } },
    execution: { compaction: pricedCompactor() },
  }, testSettings(), { capabilities: severalPeople() });
  clock = () => r.now;
  const web = await webRig(r);
  const admin = web.as(await web.admin());
  const id = ActorId.parse(mintId('actor'));
  who.owner = id;
  await r.store.table('actors').insert({ id, kind: 'user', name: 'Mem', about: '', email: 'mem@example.com', role: 'member', createdAt: 1, disabled: false });
  await r.store.table('credentials').insert({ user: id, kind: 'password', secretHash: await new ScryptHasher(10).hash('member password'), createdAt: 1 });
  const member: Tokens = await web.client.call('signIn', { email: 'mem@example.com', password: 'member password' });
  return { r, web, admin, member: web.as(member) };
}

describe('the request cost warning endpoints', () => {
  it('is off until an admin sets a threshold, then warns a draft over it with the estimate', async () => {
    const { web, admin, member } = await people();
    const draft = { session: chatId, text: 'What next?' };
    expect(await web.client.call('requestWarning', {}, member)).toEqual({ on: false, value: {} });
    expect(await web.client.call('requestEstimate', draft, member)).toEqual({ warn: false });
    await expect(web.client.call('setRequestWarning', { value: { threshold: 0.01 } }, member)).rejects.toMatchObject({ status: 403 });

    expect(await web.client.call('setRequestWarning', { value: { threshold: 0.01 } }, admin)).toMatchObject({ on: true, value: { threshold: 0.01 } });
    expect(await web.client.call('requestWarning', {}, member)).toMatchObject({ on: true, value: { threshold: 0.01 } });
    // 201,000 + the draft in, 200,000 of them cached (warm: 2 minutes ago), 1,000 out: about $0.024
    const answer = await web.client.call('requestEstimate', draft, member);
    expect(answer).toMatchObject({ warn: true, threshold: 0.01, estimate: { model: 'test-model', cached: 200_000, output: 1_000, cache: 'warm' } });
    expect(answer.estimate?.cost).toBeGreaterThan(0.02);
    expect(answer.estimate?.cost).toBeLessThan(0.03);

    // under the threshold: no warning, the estimate still said
    await web.client.call('setRequestWarning', { value: { threshold: 1 } }, admin);
    expect(await web.client.call('requestEstimate', draft, member)).toMatchObject({ warn: false, threshold: 1, estimate: { cache: 'warm' } });
    // turned off again
    await web.client.call('setRequestWarning', { value: {} }, admin);
    expect(await web.client.call('requestEstimate', draft, member)).toEqual({ warn: false });
    // a chat they don't see
    await expect(web.client.call('requestEstimate', { session: SessionId.parse('ses_other'), text: 'x' }, member)).rejects.toMatchObject({ status: 404 });
  });

  it('prices the model the admin locked, not the one the chat kept', async () => {
    const { web, admin, member } = await people();
    await web.client.call('setRequestWarning', { value: { threshold: 0.01 } }, admin);
    await web.client.call('setChatSettingsPolicy', { value: { everyone: { model: { default: { model: 'small-model' }, lock: true } }, actors: [] } }, admin);
    priced.length = 0;
    await web.client.call('requestEstimate', { session: chatId, text: 'What next?' }, member);
    expect(priced).toEqual([{ model: 'small-model' }]);
  });

  it('gives someone shown no spending the warning without figures, and blanks a model they may not see', async () => {
    const { web, admin, member } = await people();
    await web.client.call('setRequestWarning', { value: { threshold: 0.01 } }, admin);
    await web.client.call('setModelVisibility', { value: { who: 'admins', except: [] } }, admin);
    const draft = { session: chatId, text: 'What next?' };
    expect((await web.client.call('requestEstimate', draft, member)).estimate?.model).toBe('');
    await web.client.call('setSpendingVisibility', { value: 'off' }, admin);
    expect(await web.client.call('requestWarning', {}, member)).toEqual({ on: true, value: {} });
    expect(await web.client.call('requestEstimate', draft, member)).toEqual({ warn: true, hidden: true });
  });
});

describe('a draft\'s answer', () => {
  const estimate = { cost: 0.3, model: 'm', input: 1_000, cached: 0, output: 100, cache: 'cold' as const, cacheMinutes: 5 };
  const sees = { costsShown: true, modelsShown: true };
  it('warns only over the threshold, and never with warnings off or no estimate', () => {
    expect(requestEstimateAnswer(0.25, estimate, sees)).toEqual({ warn: true, threshold: 0.25, estimate });
    expect(requestEstimateAnswer(0.3, estimate, sees)).toMatchObject({ warn: false });
    expect(requestEstimateAnswer(undefined, estimate, sees)).toEqual({ warn: false });
    expect(requestEstimateAnswer(0.25, undefined, sees)).toEqual({ warn: false, threshold: 0.25 });
  });

  it('follows who sees spending and model names', () => {
    expect(requestEstimateAnswer(0.25, estimate, { costsShown: false, modelsShown: true })).toEqual({ warn: true, hidden: true });
    expect(requestEstimateAnswer(0.25, estimate, { costsShown: true, modelsShown: false }).estimate?.model).toBe('');
    expect(requestWarningView({ value: { threshold: 0.5 }, setBy: ActorId.parse('act_a'), updatedAt: 3 }, false)).toEqual({ on: true, value: {} });
    expect(requestWarningView({ value: {} }, true)).toEqual({ on: false, value: {} });
  });
});
