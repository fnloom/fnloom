/**
 * Saved llm fns' checks over fakes (a fixture catalog, sharing and models): a spec read back from its record, the
 * dry run's model words and problems (a model the hub lacks or can't use, types that aren't gin types, fns the person
 * can see but not use, a prompt that won't render), a save's refusals (the hub's own name, a fn that isn't an llm fn,
 * another person's, a catalog refusal), a remove's refusals, and the model link that only makes chat calls.
 */
import { ActorId, Json, LLM_FN_KIND, LlmFnSpec, QualifiedName, RunId, SystemName, mintId, noFnStats, type FnDecl, type FnRecord, type ImportReport, type ShareRule } from '@fnloom/core';
import { g } from '@fnloom/sdk';
import { describe, expect, it } from 'vitest';
import { openScope } from '../access/index.ts';
import type { AccessScope } from '../access/index.ts';
import { fnDecl } from '../chat/testing.ts';
import { RunRefused } from '../execution/errors.ts';
import { InvalidArgs } from '../execution/executors.ts';
import type { EngineModel } from '../execution/ports.ts';
import type { FnSignature } from '../catalog/index.ts';
import { testStore } from '../testing.ts';
import { GatewayModelLink, NOT_YOURS, payloadOf, removeLlmFn, renderPrompt, saveLlmFn, specOf, tryLlmFn, type LlmFnDeps } from './llm-fns.ts';

const ADA = ActorId.parse('act_ada');
const BEN = ActorId.parse('act_ben');
const ADMIN = { id: ADA, role: 'admin' as const, name: 'Ada' };
const MEMBER = { id: BEN, role: 'member' as const, name: 'Ben' };
const HUB = SystemName.parse('hub');
/** The model the hub offers, as its engine knows it. */
const TEST_MODEL: EngineModel = { id: 'test-model', provider: 'openrouter', name: 'Test model', capabilities: ['chat'] };

const SPEC = LlmFnSpec.parse({
  name: 'triage', description: 'Sorts a message.', usage: 'Use it per message.', args: { name: 'obj', props: { message: { type: { name: 'text' } } } },
  instructions: 'Sort {{args.message}}', fns: [], model: { category: 'fast' }, maxIterations: 3, limits: { maxSpend: 0.5 }, selfCalls: 1,
  examples: [{ args: { message: 'hi' }, note: 'one' }],
});

/** A record of a fn as the catalog keeps it. */
function record(name: string, decl: Partial<FnDecl>, extra: Partial<FnRecord> = {}): FnRecord {
  const qualified = QualifiedName.parse(name);
  return {
    name: qualified, system: SystemName.parse(name.split('/')[0] ?? 'hub'), decl: fnDecl({ name: name.split('/')[1] ?? name, ...decl }), version: 'v1', origin: 'runtime',
    available: true, paused: false, disabled: false, stats: noFnStats(), updatedAt: 0, ...extra,
  };
}

/** A saved llm fn's record of a spec. */
function saved(spec: LlmFnSpec, extra: Partial<FnRecord> = {}): FnRecord {
  return record(`hub/${spec.name}`, { kind: LLM_FN_KIND, description: spec.description, instructions: spec.usage, payload: Json.parse(JSON.parse(JSON.stringify(payloadOf(spec)))), args: spec.args, ...(spec.examples === undefined ? {} : { examples: spec.examples }) }, extra);
}

/** The deps over a map of records, owners by fn, and the models offered. */
async function rig(options: { records?: FnRecord[]; owners?: Record<string, ActorId>; models?: EngineModel[]; refuse?: string[]; scope?: (actor: ActorId) => AccessScope; signature?: boolean } = {}) {
  const records = new Map((options.records ?? []).map((one) => [one.name, one]));
  const owned: Array<{ fn: string; owner: ActorId; rule: ShareRule }> = [];
  const declared: FnDecl[] = [];
  const removed: string[] = [];
  const report = (name: string): ImportReport => ({ added: [], updated: [], removed: [], refused: options.refuse === undefined ? [] : [{ name, problems: options.refuse }] });
  const store = await testStore();
  const deps: LlmFnDeps = {
    store: () => store,
    catalog: () => ({
      fn: (name) => Promise.resolve(records.get(name)),
      declare: (_system, decl) => { declared.push(decl); return Promise.resolve(report(decl.name)); },
      remove: (_system, name) => { removed.push(name); return Promise.resolve(report(name)); },
      // the checks read only the signature's types, as code
      // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a signature of the two types the checks read
      signature: (name) => (options.signature === false ? Promise.reject(new Error('no signature')) : Promise.resolve({ fn: name, args: g.obj({}), returns: g.text() } as unknown as FnSignature)),
    }),
    access: (actor) => Promise.resolve(options.scope?.(actor) ?? openScope(actor)),
    sharing: () => ({
      sharing: (target) => Promise.resolve({ owner: options.owners?.[target.kind === 'fn' ? target.fn : ''] ?? ADA, visibility: 'private', with: [] }),
      own: (target, owner, rule) => { owned.push({ fn: target.kind === 'fn' ? target.fn : '', owner, rule }); return Promise.resolve({ target, sharing: { owner, ...rule }, editable: true }); },
    }),
    models: () => Promise.resolve(options.models ?? [TEST_MODEL]),
    fns: () => ({ search: { search: () => Promise.reject(new Error('no search')) } }),
    runs: () => ({ start: () => Promise.reject(new Error('no runs')), get: () => Promise.resolve(undefined) }),
    gateway: () => ({ forward: () => ({ [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve({ done: true, value: undefined }) }) }) }),
  };
  return { deps, owned, declared, removed };
}

describe('a saved llm fn read back from its record', () => {
  it('is its spec again, with its model, limits, self calls, usage and examples', () => {
    expect(specOf(saved(SPEC))).toMatchObject({ name: 'triage', usage: 'Use it per message.', model: { category: 'fast' }, maxIterations: 3, limits: { maxSpend: 0.5 }, selfCalls: 1, examples: [{ note: 'one' }] });
  });

  it('is nothing for a fn that isn\'t a saved llm fn', () => {
    expect(specOf(record('hub/native', {}))).toBeUndefined();
    expect(specOf(record('hub/odd', { kind: LLM_FN_KIND, payload: { tools: 'not a list' } }))).toBeUndefined();
    const { args: _args, ...unsigned } = payloadOf(SPEC);
    expect(specOf(record('hub/agent', { kind: LLM_FN_KIND, payload: Json.parse(JSON.parse(JSON.stringify(unsigned))) }))).toBeUndefined();
  });
});

describe('hub/llm_try', () => {
  it('names the model in words: a category, a pinned model, or chosen automatically', async () => {
    const { deps } = await rig();
    expect((await tryLlmFn(deps, { ...SPEC }, ADMIN)).model).toBe('the hub\'s fast models');
    expect((await tryLlmFn(deps, { ...SPEC, model: { model: TEST_MODEL.id } }, ADMIN))).toMatchObject({ model: TEST_MODEL.id, problems: [] });
    expect((await tryLlmFn(deps, { ...SPEC, model: { auto: { cost: 1 } } }, ADMIN)).model).toBe('chosen automatically');
  });

  it('lists a pinned model the hub lacks, and one zero data retention rules out', async () => {
    const keeper: EngineModel = { ...TEST_MODEL, id: 'keeper', zdr: false, blocked: 'Zero data retention is required.' };
    const { deps } = await rig({ models: [TEST_MODEL, keeper] });
    expect((await tryLlmFn(deps, { ...SPEC, model: { model: 'nowhere' } }, ADMIN)).problems).toEqual(['The hub has no model nowhere: pick one it offers, or leave the model out to use the chat model.']);
    expect((await tryLlmFn(deps, { ...SPEC, model: { model: 'keeper' } }, ADMIN)).problems).toEqual(['keeper can\'t keep zero data retention, which this hub requires: pick another model.']);
  });

  it('lists types that aren\'t gin types, with no sample to render', async () => {
    const { deps } = await rig();
    const tried = await tryLlmFn(deps, { ...SPEC, args: { name: 'nope', props: {} }, returns: { name: 'nope', props: {} }, instructions: 'Sort it.' }, ADMIN);
    expect(tried.problems.some((problem) => problem.startsWith('args is not a gin type'))).toBe(true);
    expect(tried.problems.some((problem) => problem.startsWith('returns is not a gin type'))).toBe(true);
    expect(tried.args).toEqual({});
  });

  it('marks fns the person can see but not use, and those whose signature can\'t be read', async () => {
    const off = record('mail/send', {}, { disabled: true, origin: 'contract' });
    const read = record('mail/read', {}, { origin: 'contract' });
    const { deps } = await rig({ records: [off, read], signature: false });
    const tried = await tryLlmFn(deps, { ...SPEC, fns: [off.name, read.name] }, ADMIN);
    expect(tried.fns).toEqual([{ fn: off.name, available: false, blocked: `${off.name} is switched off` }, { fn: read.name, available: true }]);
  });

  it('renders the prompt, or says why it doesn\'t render', () => {
    expect(renderPrompt('Hello {{args.name}}', { name: 'Ada' }, 3)).toBe('Hello Ada');
    expect(renderPrompt('{{#if}}', {}, 3)).toMatch(/^\(the prompt does not render: /);
  });
});

describe('hub/llm_save', () => {
  it('refuses the hub\'s own name, a name taken by a fn that isn\'t an llm fn, and an empty description', async () => {
    const contract = record('hub/triage', {}, { origin: 'contract' });
    const ownName = await rig({ records: [contract] });
    await expect(saveLlmFn(ownName.deps, SPEC, ADMIN)).rejects.toSatisfy((error: unknown) => error instanceof InvalidArgs && JSON.stringify(error.invalid).includes('one of the hub\'s own fns'));
    const native = await rig({ records: [record('hub/triage', {})] });
    await expect(saveLlmFn(native.deps, { ...SPEC, replace: true }, ADMIN)).rejects.toSatisfy((error: unknown) => error instanceof InvalidArgs && JSON.stringify(error.invalid).includes('is not an llm fn'));
    const blank = await rig();
    await expect(saveLlmFn(blank.deps, { ...SPEC, description: '  ' }, ADMIN)).rejects.toSatisfy((error: unknown) => error instanceof InvalidArgs && JSON.stringify(error.invalid).includes('Give it a description'));
    expect(blank.declared).toEqual([]);
  });

  it('refuses to save over another person\'s llm fn for a member, and lets an admin keep its sharing', async () => {
    const theirs = await rig({ records: [saved(SPEC)], owners: { 'hub/triage': ADA } });
    await expect(saveLlmFn(theirs.deps, { ...SPEC, replace: true }, MEMBER)).rejects.toSatisfy((error: unknown) => error instanceof RunRefused && error.error.code === NOT_YOURS);
    const admin = await rig({ records: [saved(SPEC)], owners: { 'hub/triage': BEN } });
    expect(await saveLlmFn(admin.deps, { ...SPEC, replace: true }, ADMIN)).toEqual({ fn: 'hub/triage', version: 1, created: false, warnings: [] });
    // saved over without a share: its sharing stays as it was
    expect(admin.owned).toEqual([]);
    expect(admin.declared[0]).toMatchObject({ name: 'triage', kind: LLM_FN_KIND, instructions: 'Use it per message.', examples: [{ note: 'one' }] });
    // a share given while saving over keeps the owner it had
    await saveLlmFn(admin.deps, { ...SPEC, replace: true, share: { visibility: 'shared', with: [ADA] } }, ADMIN);
    expect(admin.owned).toEqual([{ fn: 'hub/triage', owner: BEN, rule: { visibility: 'shared', with: [ADA] } }]);
  });

  it('makes a new one private to its person, and passes the catalog\'s refusal on', async () => {
    const fresh = await rig();
    expect(await saveLlmFn(fresh.deps, { ...SPEC, usage: ' ', examples: [] }, MEMBER)).toMatchObject({ fn: 'hub/triage', created: true });
    expect(fresh.owned).toEqual([{ fn: 'hub/triage', owner: BEN, rule: { visibility: 'private', with: [] } }]);
    expect(fresh.declared[0]?.instructions).toBeUndefined();
    expect(fresh.declared[0]?.examples).toBeUndefined();
    const refused = await rig({ refuse: ['a clash'] });
    await expect(saveLlmFn(refused.deps, SPEC, ADMIN)).rejects.toSatisfy((error: unknown) => error instanceof InvalidArgs && JSON.stringify(error.invalid).includes('a clash'));
    const silent = await rig({ refuse: [] });
    await expect(saveLlmFn(silent.deps, SPEC, ADMIN)).rejects.toSatisfy((error: unknown) => error instanceof InvalidArgs && JSON.stringify(error.invalid).includes('hub/triage was refused'));
  });
});

describe('hub/llm_remove', () => {
  it('refuses a name that isn\'t one, a fn the person can\'t see, and another person\'s for a member', async () => {
    const { deps } = await rig({ records: [saved(SPEC)], owners: { 'hub/triage': ADA } });
    await expect(removeLlmFn(deps, 'not a name', ADMIN)).rejects.toBeInstanceOf(InvalidArgs);
    const hidden = await rig({ records: [saved(SPEC)], scope: (actor) => ({ ...openScope(actor), seesFn: () => false }) });
    await expect(removeLlmFn(hidden.deps, 'hub/triage', ADMIN)).rejects.toBeInstanceOf(InvalidArgs);
    await expect(removeLlmFn(deps, 'hub/triage', MEMBER)).rejects.toSatisfy((error: unknown) => error instanceof RunRefused && error.error.code === NOT_YOURS);
  });

  it('removes it for an admin, and passes the catalog\'s refusal on', async () => {
    const ok = await rig({ records: [saved(SPEC)], owners: { 'hub/triage': BEN } });
    expect(await removeLlmFn(ok.deps, 'hub/triage', ADMIN)).toEqual({ fn: 'hub/triage', version: 1 });
    expect(ok.removed).toEqual(['hub/triage']);
    const refused = await rig({ records: [saved(SPEC)], refuse: ['others call it'] });
    await expect(removeLlmFn(refused.deps, 'hub/triage', ADMIN)).rejects.toSatisfy((error: unknown) => error instanceof RunRefused && error.error.code === 'refused' && error.error.message === 'others call it');
  });
});

describe('hub/make_llm\'s model link', () => {
  it('forwards chat calls as its run, from the hub, and refuses pictures', async () => {
    const forwarded: unknown[] = [];
    const run = RunId.parse(mintId('run'));
    const link = new GatewayModelLink({
      forward: (forward) => { forwarded.push(forward); return { [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve({ done: true as const, value: undefined }) }) }; },
    }, run, new AbortController().signal);
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the gateway fake reads none of the call
    const call = { messages: [] } as unknown as Parameters<GatewayModelLink['llm']>[0];
    for await (const chunk of link.llm(call, new AbortController().signal)) expect(chunk).toBeUndefined();
    expect(forwarded[0]).toMatchObject({ run, system: HUB });
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- refused before the request is read
    const picture = { prompt: 'a cat' } as unknown as Parameters<GatewayModelLink['image']>[0];
    await expect(link.image(picture)[Symbol.asyncIterator]().next()).rejects.toThrow('only chat calls');
    await expect(link.estimate(picture)).rejects.toThrow('only chat calls');
  });
});
