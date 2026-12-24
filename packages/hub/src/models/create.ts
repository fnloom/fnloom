/**
 * The models module's factory: model roles over the hub store, the model gateway over the execution module's gateway
 * and the content store, the decider (the hub's own decision calls), and the `model` link endpoint systems forward
 * non-chat calls to. Other modules are read when a method runs, never while building.
 */
import { spec } from '@ayepi/core';
import { plugin } from '@ayepi/plugin';
import { hubLinkSpec, isLiveModel, onChatGPTPlan, type HubModelInfo, type ModelForwardResult, type ModelRole, type ModelRoleView } from '@fnloom/core';
import type { EngineModel } from '../execution/ports.ts';
import type { ModuleFactory } from '../boot/index.ts';
import { HubDecider } from './decide.ts';
import { HubModelGateway } from './gateway.ts';
import { PEOPLE_MANAGE } from '../access/people.ts';
import { StoreModelRoles } from './roles.ts';
import { ChatGPTPlans } from './chatgpt.ts';
import { HubZdr } from './zdr.ts';
import { HubModelsSync } from './sync.ts';

/** The slice of the hub link the models module serves: the same endpoint object, so its types are the spec's. */
export const MODELS_LINK_SPEC = spec({
  endpoints: { model: hubLinkSpec.endpoints.model, modelImage: hubLinkSpec.endpoints.modelImage, modelEstimate: hubLinkSpec.endpoints.modelEstimate, models: hubLinkSpec.endpoints.models },
});

/**
 * The models a system's aeye picks from (`models` on the hub link), each with the hub roles it fills now. The hub still
 * checks access, rates and budgets on every call, so a listed model is one the system may ask for, not one it is owed.
 */
export function linkModels(models: readonly EngineModel[], roles: readonly ModelRoleView[]): HubModelInfo[] {
  const filled = new Map<string, ModelRole[]>();
  for (const view of roles) {
    const resolved = view.resolved;
    if (resolved === undefined || !('model' in resolved)) continue;
    const key = `${resolved.provider}/${resolved.model}`;
    filled.set(key, [...(filled.get(key) ?? []), view.role]);
  }
  // never a model that runs only in provider batches (no live call can use it), or one on someone's ChatGPT plan
  return models.filter((model) => isLiveModel(model) && !onChatGPTPlan(model)).map(({ tier, maxOutputTokens, ...info }) => ({
    ...info, tier: tier ?? 'efficient', ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }), roles: filled.get(`${info.provider}/${info.id}`) ?? [],
  }));
}

/** Builds the models module. */
export const modelsModule: ModuleFactory<'models'> = ({ hub }) => {
  const roles = new StoreModelRoles({
    store: hub.store, bus: hub.bus, clock: () => hub.clock(), log: hub.log, defaults: hub.settings.modelEnv,
    // a role serves everyone: never a model on someone's ChatGPT plan
    models: async () => (await hub.execution.llm.models()).filter((model) => !onChatGPTPlan(model)),
  });
  const gateway = new HubModelGateway({
    store: hub.store, log: hub.log, roles,
    llm: {
      embed: (input, site, signal) => hub.execution.llm.embed(input, site, signal),
      image: (input, site, signal) => hub.execution.llm.image(input, site, signal),
      estimateImage: (input, signal) => hub.execution.llm.estimateImage(input, signal),
      transcribe: (input, site, signal) => hub.execution.llm.transcribe(input, site, signal),
      listen: (input, site, signal) => hub.execution.llm.listen(input, site, signal),
      speech: (input, site, signal) => hub.execution.llm.speech(input, site, signal),
      decide: (input, site, signal) => hub.execution.llm.decide(input, site, signal),
      models: () => hub.execution.llm.models(),
    },
    content: { put: (bytes, mime) => hub.api.content.put(bytes, mime), read: (ref, offset, length) => hub.api.content.read(ref, offset, length) },
    maxImageInput: hub.settings.modelEnv.FNLOOM_IMAGE_MAX_INPUT,
  });
  const decider = new HubDecider({
    roles,
    llm: { decide: (input, site, signal) => hub.execution.llm.decide(input, site, signal), models: () => hub.execution.llm.models() },
    parallel: hub.settings.modelEnv.FNLOOM_DECIDE_PARALLEL,
  });
  const zdr = new HubZdr({
    store: hub.store, bus: hub.bus, clock: () => hub.clock(), log: hub.log, roles,
    models: () => hub.execution.llm.models(), reload: () => hub.execution.providers.reload(),
  });
  // the daily model list: a newer one rebuilds the hub AI, and pages re-read what models there are
  const sync = new HubModelsSync({
    store: hub.store, clock: () => hub.clock(), log: hub.log, catalog: hub.execution.modelCatalog, env: hub.settings.modelEnv,
    reload: async () => { await hub.execution.providers.reload(); hub.bus.publish('capabilities.changed', {}); },
  });
  // OpenAI lets open-source and locally hosted apps spend people's plans: not an edition that is sold
  const chatgpt = new ChatGPTPlans({ store: hub.store, secrets: hub.api.secrets, log: hub.log, clock: () => hub.clock(), offered: () => !hub.capabilities.has(PEOPLE_MANAGE) });
  let stopZdr: (() => void) | undefined;
  return {
    services: { roles, gateway, decider, zdr, sync, chatgpt },
    // the models in use that can't keep zero data retention are checked as the hub starts and when they change
    hooks: {
      work: {
        up: async () => { stopZdr = zdr.start(); await sync.start(); },
        pre: () => { stopZdr?.(); stopZdr = undefined; sync.stop(); chatgpt.stop(); return Promise.resolve(); },
      },
    },
    linkPlugins: [plugin({ name: 'models', spec: MODELS_LINK_SPEC }).handlers(() => ({
      // a system's call is paid by its own run; the gateway refuses a run that isn't the system's
      model: ({ data, link, signal }): Promise<ModelForwardResult> => gateway.forward(data, { system: link.system, instance: link.instance, ...(data.run === undefined ? {} : { run: data.run }) }, signal),
      // an image call whose drafts stream back as content refs while it runs
      modelImage: ({ data, link, signal }) => gateway.image(data, { system: link.system, instance: link.instance, ...(data.run === undefined ? {} : { run: data.run }) }, signal),
      // nothing is sent, held or recorded: the system's model grants still apply (`grants.ts`)
      modelEstimate: ({ data, signal }) => gateway.estimateImage(data, signal),
      models: async () => linkModels(await hub.execution.llm.models(), await roles.list()),
    }))],
  };
};
