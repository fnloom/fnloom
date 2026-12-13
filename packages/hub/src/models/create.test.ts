/**
 * The models module as the hub builds it (`create.ts`): the gateway, decider, ZDR check and daily model list reach the
 * execution module's gateway and providers when they run (never while building), the gateway stores and reads content
 * through the api module, the module's work hooks start and stop the ZDR watch and the daily pull, and its link slice
 * forwards a system's model calls with the system's own link (and the run it names) and lists the models it may ask for.
 */
import { peers } from '@ayepi/core';
import { ActorId, MAIN_INSTANCE, RunId, SystemName, systemLinkSpec, type LinkSession } from '@fnloom/core';
import { describe, expect, it, vi } from 'vitest';
import { rig, type Fakes } from '../api/testing/rig.ts';
import { JwtSystemTokens } from '../link/tokens.ts';
import type { EngineModel } from '../execution/ports.ts';
import { modelsModule } from './create.ts';
import type { ModelGatewayDeps } from './gateway.ts';
import type { HubDeciderDeps } from './decide.ts';
import type { HubZdrDeps } from './zdr.ts';
import type { ModelsSyncDeps } from './sync.ts';
import type * as RealGateway from './gateway.ts';
import type * as RealDecide from './decide.ts';
import type * as RealZdr from './zdr.ts';
import type * as RealSync from './sync.ts';

/** The deps each service was built with, caught as the module builds them. */
const built = vi.hoisted(() => ({ gateway: new Array<unknown>(), decider: new Array<unknown>(), zdr: new Array<unknown>(), sync: new Array<unknown>() }));

vi.mock('./gateway.ts', async (original) => {
  const real = await original<typeof RealGateway>();
  return { ...real, HubModelGateway: class extends real.HubModelGateway { constructor(deps: ModelGatewayDeps) { super(deps); built.gateway.push(deps); } } };
});
vi.mock('./decide.ts', async (original) => {
  const real = await original<typeof RealDecide>();
  return { ...real, HubDecider: class extends real.HubDecider { constructor(deps: HubDeciderDeps) { super(deps); built.decider.push(deps); } } };
});
vi.mock('./zdr.ts', async (original) => {
  const real = await original<typeof RealZdr>();
  return { ...real, HubZdr: class extends real.HubZdr { constructor(deps: HubZdrDeps) { super(deps); built.zdr.push(deps); } } };
});
vi.mock('./sync.ts', async (original) => {
  const real = await original<typeof RealSync>();
  return { ...real, HubModelsSync: class extends real.HubModelsSync { constructor(deps: ModelsSyncDeps) { super(deps); built.sync.push(deps); } } };
});

/** The last deps a service was built with, read as its type. */
// eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- each list only ever holds that service's deps
const last = <T>(list: unknown[]): T => list.at(-1) as T;

/** A link plugin's handlers by endpoint, as the hub's link server mounts them (the plugin's own implementation). */
function handlersOf(linkPlugin: unknown): Record<string, (payload: unknown) => Promise<unknown>> {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the plugin's runtime, as `@ayepi/plugin`'s host reads it
  const runtime = linkPlugin as { __implement(ctx: unknown): { __bag: { handlers: Map<string, (payload: unknown) => Promise<unknown>> } } };
  return Object.fromEntries(runtime.__implement({}).__bag.handlers);
}

const SHOP: LinkSession = { system: SystemName.parse('shop'), instance: MAIN_INSTANCE, boot: 'b1' };
const LIVE: EngineModel = {
  id: 'live-1', provider: 'openai', name: 'Live', tier: 'flagship', contextWindow: 1000, capabilities: ['chat'], pricing: { input: 1, output: 2 }, maxOutputTokens: 50,
};

/** A fake's answer, read as whatever the faked method returns (the fakes answer with markers, not real values). */
// eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- see above
const marker = <T>(value: unknown): T => value as T;

async function world(fakes: Fakes = {}) {
  const calls: Array<readonly [string, readonly unknown[]]> = [];
  const recorder = (name: string, answer: unknown) => (...args: unknown[]): never => { calls.push([name, args]); return marker<never>(Promise.resolve(answer)); };
  const reloads: number[] = [];
  const r = await rig({
    execution: {
      llm: {
        embed: recorder('embed', 'embedded'), image: recorder('image', 'imaged'), estimateImage: recorder('estimateImage', 'estimated'),
        transcribe: recorder('transcribe', 'transcribed'), listen: recorder('listen', 'listened'), speech: recorder('speech', 'spoken'),
        decide: recorder('decide', 'decided'), models: () => Promise.resolve([LIVE]),
      },
      providers: { reload: () => { reloads.push(1); return Promise.resolve(); } },
      ...fakes.execution,
    },
  });
  const module = modelsModule({ hub: r.hub, peers: peers(systemLinkSpec), hubActor: ActorId.parse('act_hub'), systemTokens: new JwtSystemTokens({ secret: 'x'.repeat(32), ttl: 60_000 }) });
  return { r, module, calls, reloads, handlers: handlersOf(module.linkPlugins?.[0]) };
}

describe('the models module’s wiring', () => {
  it('hands the gateway’s and decider’s model calls to the execution gateway with the same arguments', async () => {
    const { calls } = await world();
    const gateway = last<ModelGatewayDeps>(built.gateway);
    const decider = last<HubDeciderDeps>(built.decider);
    const site = { system: SystemName.parse('shop') };
    const signal = new AbortController().signal;
    const anyInput = marker<never>({});
    await expect(gateway.llm.embed(anyInput, site, signal)).resolves.toBe('embedded');
    await expect(gateway.llm.image(anyInput, site, signal)).resolves.toBe('imaged');
    await expect(gateway.llm.estimateImage(anyInput, signal)).resolves.toBe('estimated');
    await expect(gateway.llm.transcribe(anyInput, site, signal)).resolves.toBe('transcribed');
    await expect(gateway.llm.listen(anyInput, site, signal)).resolves.toBe('listened');
    await expect(gateway.llm.speech(anyInput, site, signal)).resolves.toBe('spoken');
    await expect(gateway.llm.decide(anyInput, site, signal)).resolves.toBe('decided');
    await expect(decider.llm.decide(anyInput, site, signal)).resolves.toBe('decided');
    await expect(decider.llm.models()).resolves.toEqual([LIVE]);
    expect(calls).toEqual([
      ['embed', [anyInput, site, signal]], ['image', [anyInput, site, signal]], ['estimateImage', [anyInput, signal]], ['transcribe', [anyInput, site, signal]],
      ['listen', [anyInput, site, signal]], ['speech', [anyInput, site, signal]], ['decide', [anyInput, site, signal]], ['decide', [anyInput, site, signal]],
    ]);
  });

  it('stores and reads the gateway’s content through the api module', async () => {
    await world();
    const gateway = last<ModelGatewayDeps>(built.gateway);
    const ref = await gateway.content.put(new TextEncoder().encode('picture bytes'), 'image/png');
    expect(ref).toMatchObject({ mime: 'image/png', size: 13 });
    expect(new TextDecoder().decode(await gateway.content.read(ref, 8, 5))).toBe('bytes');
  });

  it('gives the ZDR check and the daily list the providers’ models and a reload, and the list’s reload tells pages', async () => {
    const { r, reloads } = await world();
    const zdr = last<HubZdrDeps>(built.zdr);
    const sync = last<ModelsSyncDeps>(built.sync);
    await expect(Promise.resolve(zdr.models())).resolves.toEqual([LIVE]);
    expect(zdr.clock()).toBe(r.hub.clock());
    expect(sync.clock()).toBe(r.hub.clock());
    await zdr.reload();
    expect(reloads).toHaveLength(1);
    const heard: unknown[] = [];
    r.bus.subscribe('capabilities.changed', (event) => { heard.push(event); });
    await sync.reload();
    expect(reloads).toHaveLength(2);
    expect(heard).toEqual([{}]);
  });

  it('starts the ZDR watch and the daily pull with work, and stops both before work stops', async () => {
    const { module } = await world();
    const stopZdr = vi.fn();
    const zdrStart = vi.spyOn(module.services.zdr, 'start').mockReturnValue(stopZdr);
    const syncStart = vi.spyOn(module.services.sync, 'start').mockResolvedValue();
    const syncStop = vi.spyOn(module.services.sync, 'stop');
    await module.hooks?.work?.up?.();
    expect(zdrStart).toHaveBeenCalledOnce();
    expect(syncStart).toHaveBeenCalledOnce();
    await module.hooks?.work?.pre?.();
    expect(stopZdr).toHaveBeenCalledOnce();
    expect(syncStop).toHaveBeenCalledOnce();
    // stopping again drops nothing twice
    await module.hooks?.work?.pre?.();
    expect(stopZdr).toHaveBeenCalledOnce();
  });
});

describe('the models module on the system link', () => {
  it('forwards a model call with the system’s link, and the run only when the call names one', async () => {
    const { module, handlers } = await world();
    const forward = vi.spyOn(module.services.gateway, 'forward').mockResolvedValue(marker({ modality: 'embed', vectors: [] }));
    const signal = new AbortController().signal;
    const run = RunId.parse('run_1');
    await handlers['model']?.({ data: { kind: 'embed', texts: ['a'] }, link: SHOP, signal });
    await handlers['model']?.({ data: { kind: 'embed', texts: ['b'], run }, link: SHOP, signal });
    expect(forward.mock.calls.map((call) => call[1])).toEqual([{ system: 'shop', instance: MAIN_INSTANCE }, { system: 'shop', instance: MAIN_INSTANCE, run }]);
    expect(forward.mock.calls[0]?.[2]).toBe(signal);
  });

  it('streams an image call with the system’s link, and estimates without one', async () => {
    const { module, handlers } = await world();
    const image = vi.spyOn(module.services.gateway, 'image').mockImplementation(async function* () { /* nothing drawn */ });
    const estimate = vi.spyOn(module.services.gateway, 'estimateImage').mockResolvedValue({ cost: 0.02, model: 'pic-1', provider: 'openai', mask: 'none' });
    const signal = new AbortController().signal;
    const run = RunId.parse('run_2');
    await handlers['modelImage']?.({ data: { prompt: 'a cat' }, link: SHOP, signal });
    await handlers['modelImage']?.({ data: { prompt: 'a dog', run }, link: SHOP, signal });
    expect(image.mock.calls.map((call) => call[1])).toEqual([{ system: 'shop', instance: MAIN_INSTANCE }, { system: 'shop', instance: MAIN_INSTANCE, run }]);
    await expect(handlers['modelEstimate']?.({ data: { prompt: 'a cat' }, link: SHOP, signal })).resolves.toEqual({ cost: 0.02, model: 'pic-1', provider: 'openai', mask: 'none' });
    expect(estimate).toHaveBeenCalledWith({ prompt: 'a cat' }, signal);
  });

  it('lists the live models a system may ask for, each with the roles it fills', async () => {
    const { module, handlers } = await world();
    vi.spyOn(module.services.roles, 'list').mockResolvedValue([{ role: 'chat', from: 'env', resolved: { provider: 'openai', model: 'live-1' } }, { role: 'decide', from: 'env' }]);
    const listed = await handlers['models']?.({ data: {}, link: SHOP });
    expect(listed).toEqual([expect.objectContaining({ id: 'live-1', provider: 'openai', tier: 'flagship', maxOutputTokens: 50, roles: ['chat'] })]);
  });
});
