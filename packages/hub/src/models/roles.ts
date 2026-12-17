/**
 * Model roles in the hub store (`ModelRoles`, table `modelRoles`): which model, and optionally which configured
 * provider, does each job the hub picks a model for itself. A role without a stored choice falls back to its env
 * default (`FNLOOM_DEFAULT_MODEL` for chat; `FNLOOM_TRANSCRIBE_MODEL` for transcription; `FNLOOM_DICTATION_MODEL` for
 * dictation, which without one is the browser's own speech recognition;
 * `FNLOOM_PLAN_MODEL` for plans; `FNLOOM_DECIDE_MODEL` for decisions; `FNLOOM_METADATA_MODEL` for context metadata,
 * which otherwise borrows the decide role's model when it can chat, else the chat role's) or is off. A choice resolves against the models configured providers offer, and a model that can't do the role's
 * job (a chat model asked to hear audio) is reported as a problem, not used.
 */
import type { ModelCapability } from '@aeye/ai';
import type { Logger } from '@ayepi/log';
import {
  DEFAULT_DECIDE_THRESHOLD, isLiveModel, MODEL_ROLES, namesModel, ROLE_CAPABILITY, type ActorId, type ChatCapabilities, type ModelChoice, type ModelInfo, type ModelRole, type ModelRoleView, type ProviderId, type ResolvedRole, type RoleChoice, type RoleModel, type RoleResolution,
} from '@fnloom/core';
import type { EventBus } from '../bus.ts';
import type { HubStore } from '../store/index.ts';
import type { ModelRoles } from './index.ts';

/** The capability a role's model must have, by role: core's words, which must be capabilities aeye knows (a rename there fails to compile here). */
const ROLE_ABILITIES: Record<ModelRole, ModelCapability> = ROLE_CAPABILITY;

/** The env defaults roles fall back to. */
export interface RoleDefaults {
  readonly FNLOOM_DEFAULT_MODEL: string;
  readonly FNLOOM_TRANSCRIBE_MODEL: string;
  /** The dictation role's model; empty or absent: the browser's own speech recognition (no model call). */
  readonly FNLOOM_DICTATION_MODEL?: string;
  /** The plan role's model (`hub/ctx_plan`); empty or absent leaves the role off. */
  readonly FNLOOM_PLAN_MODEL?: string;
  /** The decide role's model (a decision model, e.g. typesafe/jev-1.14 on OpenRouter); empty or absent leaves it off. */
  readonly FNLOOM_DECIDE_MODEL?: string;
  /** The metadata role's model; empty or absent borrows the decide role's model (or the chat role's, `metadataFallback`). */
  readonly FNLOOM_METADATA_MODEL?: string;
}

/** What the roles use. */
export interface ModelRolesDeps {
  readonly store: HubStore;
  readonly bus: EventBus;
  readonly clock: () => number;
  readonly log: Logger;
  readonly defaults: RoleDefaults;
  /** The models configured providers offer now. */
  readonly models: () => Promise<readonly ModelInfo[]>;
}

/** A role's env default, or undefined when the role has none (it is off). */
export function defaultChoice(role: ModelRole, defaults: RoleDefaults): RoleChoice | undefined {
  const transcribe = defaults.FNLOOM_TRANSCRIBE_MODEL;
  switch (role) {
    case 'chat': return defaults.FNLOOM_DEFAULT_MODEL === '' ? undefined : { role, model: { model: defaults.FNLOOM_DEFAULT_MODEL } };
    case 'transcribe': return transcribe === '' ? undefined : { role, model: { model: transcribe } };
    // never set: the browser's speech recognition, so the composer's mic shows wherever the browser has one
    case 'dictate': return (defaults.FNLOOM_DICTATION_MODEL ?? '') === ''
      ? { role, engine: { engine: 'browser' } }
      : { role, engine: { engine: 'model', model: { model: defaults.FNLOOM_DICTATION_MODEL ?? '' } } };
    case 'plan': return (defaults.FNLOOM_PLAN_MODEL ?? '') === '' ? undefined : { role, model: { model: defaults.FNLOOM_PLAN_MODEL ?? '' } };
    case 'decide': return (defaults.FNLOOM_DECIDE_MODEL ?? '') === '' ? undefined : { role, model: { model: defaults.FNLOOM_DECIDE_MODEL ?? '' }, threshold: DEFAULT_DECIDE_THRESHOLD };
    // without one, metadata borrows the decide role's model, or the chat role's (`StoreModelRoles.get`)
    case 'metadata': return (defaults.FNLOOM_METADATA_MODEL ?? '') === '' ? undefined : { role, model: { model: defaults.FNLOOM_METADATA_MODEL ?? '' } };
    // the sweep's roles borrow the decide and metadata roles' models when they have none of their own (`StoreModelRoles.get`)
    // compaction uses the chat's own model unless this role is set (`execution/compaction.ts`)
    // pictures are made and edited only once an admin picks a model: image fns are unavailable, with why, until then
    // the source file picker borrows the decide role's model, chat suggestions the chat role's, and action messages the
    // metadata role's, when they have none of their own (`StoreModelRoles.get`)
    case 'speak': case 'describe': case 'ocr': case 'sweep_check': case 'sweep_write': case 'compact': case 'image': case 'source_pick': case 'chat_suggest': case 'action_messages': case 'plan_agent': return undefined;
  }
}

/** The role a sweep role borrows its model from when it has none of its own. */
export const SWEEP_BORROWS = { sweep_check: 'decide', sweep_write: 'metadata' } as const satisfies Partial<Record<ModelRole, ModelRole>>;
/**
 * Every role that borrows another's model when it has none of its own: the sweep's, the source file picker (the
 * Decisions role's), chat suggestions (the Chat role's) and action messages (the Context metadata role's: a small chat
 * model).
 */
export const ROLE_BORROWS = { ...SWEEP_BORROWS, source_pick: 'decide', chat_suggest: 'chat', action_messages: 'metadata', plan_agent: 'chat' } as const satisfies Partial<Record<ModelRole, ModelRole>>;
/** A role that borrows another's model. */
type BorrowingRole = keyof typeof ROLE_BORROWS;
const borrows = (role: ModelRole): role is BorrowingRole => Object.hasOwn(ROLE_BORROWS, role);

/** The words a role goes by in a fallback's reason. */
const ROLE_WORDS: Partial<Record<ModelRole, string>> = { decide: 'Decisions', metadata: 'Context metadata', chat: 'Chat' };

/** Another role's model and provider, as a metadata choice; undefined when that role has no model (dictation in the browser). */
export function asMetadata(choice: RoleChoice | undefined): RoleChoice | undefined {
  const model = choice === undefined ? undefined : roleModel(choice);
  return model === undefined ? undefined : { role: 'metadata', ...model };
}

/** A model choice in words: its id, its category, or automatic selection. */
function choiceText(model: ModelChoice): string {
  if ('model' in model) return model.model;
  return 'category' in model ? `the ${model.category} category` : 'automatic selection';
}

/**
 * The metadata role's model when it has none of its own (the decision model's model):
 * the decide role's model, when that model can chat (metadata writes text); a decision-only model (typesafe/jev-1.14)
 * can't, so then the chat role's model. Without a decide model metadata stays off: the decide role being
 * set is what turns context metadata on. `resolve` checks a choice for the metadata job (chat).
 */
export async function metadataFallback(
  decide: RoleChoice | undefined, chat: RoleChoice | undefined, resolve: (wanted: RoleModel) => Promise<RoleResolution>,
): Promise<Omit<ModelRoleView, 'role' | 'from'> | undefined> {
  const borrowed = asMetadata(decide);
  if (borrowed === undefined || borrowed.role !== 'metadata') return undefined;
  const fromDecide = await resolve(borrowed);
  const decideName = choiceText(borrowed.model);
  if ('model' in fromDecide) {
    return { choice: borrowed, resolved: fromDecide, fallback: { role: 'decide', reason: `No metadata model is set, so it uses the Decisions model (${decideName}), which can chat.` } };
  }
  const fromChat = asMetadata(chat);
  if (fromChat === undefined || fromChat.role !== 'metadata') {
    return { choice: borrowed, resolved: fromDecide, fallback: { role: 'decide', reason: `No metadata model is set and the Decisions model (${decideName}) can't be used: ${fromDecide.problem} No Chat model is set to use instead.` } };
  }
  // the problem is a sentence of its own; inside the brackets it goes without its full stop
  const why = fromDecide.problem.replace(/\.$/, '');
  return {
    choice: fromChat, resolved: await resolve(fromChat),
    fallback: { role: 'chat', reason: `No metadata model is set and the Decisions model (${decideName}) can't be used (${why}), so it uses the Chat model (${choiceText(fromChat.model)}).` },
  };
}

/** The model a role's choice names, or undefined for dictation in the browser (no model call). */
export function roleModel(choice: RoleChoice): RoleModel | undefined {
  if (choice.role !== 'dictate') return { model: choice.model, ...(choice.provider === undefined ? {} : { provider: choice.provider }) };
  return choice.engine.engine === 'browser' ? undefined : { model: choice.engine.model, ...(choice.engine.provider === undefined ? {} : { provider: choice.engine.provider }) };
}

/**
 * Resolve a model choice for a role against the offered models: an id as it is, a category as its first model, and
 * automatic selection as the cheapest offered model with the role's capability. A pinned provider must offer it.
 */
export function resolveChoice(
  role: ModelRole, wanted: RoleModel, offered: readonly ModelInfo[], kindOf: (provider: ProviderId) => string | undefined, categories: ReadonlyMap<string, readonly string[]>,
): RoleResolution {
  const capability = ROLE_ABILITIES[role];
  const pinned = wanted.provider === undefined ? undefined : kindOf(wanted.provider);
  if (wanted.provider !== undefined && pinned === undefined) return { problem: `There is no provider ${wanted.provider}.` };
  const candidates = offered.filter((model) => pinned === undefined || model.provider === pinned);
  const id = idOf(wanted.model, categories);
  if (id === undefined) {
    // automatic selection never picks a model zero data retention rules out, nor one that runs only in provider batches
    const able = candidates.filter((model) => model.capabilities.includes(capability) && model.blocked === undefined && isLiveModel(model))
      .sort((a, b) => (a.pricing?.input ?? 0) - (b.pricing?.input ?? 0));
    const best = able[0];
    const ruledOut = best === undefined && candidates.some((model) => model.capabilities.includes(capability) && isLiveModel(model));
    if (best === undefined) return { problem: ruledOut ? `No configured provider offers a model that can do ${capability} with zero data retention, which is required.` : `No configured provider offers a model that can do ${capability}.` };
    return { model: best.id, provider: best.provider };
  }
  const found = candidates.find((model) => namesModel(id, model) && isLiveModel(model)) ?? candidates.find((model) => namesModel(id, model));
  if (found === undefined) {
    return pinned === undefined ? { problem: `No configured provider offers ${id}.` } : { model: id, provider: pinned };
  }
  if (!found.capabilities.includes(capability)) return { problem: `${found.id} can't do ${capability}, which ${role} needs.` };
  if (found.blocked !== undefined) return { problem: found.blocked };
  if (!isLiveModel(found)) return { problem: `${found.id} runs only in provider batches, so it can't answer ${role}${found.batchOf === undefined ? '' : `; choose ${found.batchOf} instead`}.` };
  return { model: found.id, provider: found.provider };
}

/** A choice's model id: itself, a category's first model; undefined for automatic selection (or an empty category). */
function idOf(choice: ModelChoice, categories: ReadonlyMap<string, readonly string[]>): string | undefined {
  if ('model' in choice) return choice.model;
  if ('category' in choice) return categories.get(choice.category)?.[0];
  return undefined;
}

/** Model roles on the hub store. */
export class StoreModelRoles implements ModelRoles {
  readonly #deps: ModelRolesDeps;

  constructor(deps: ModelRolesDeps) {
    this.#deps = deps;
  }

  async list(): Promise<ModelRoleView[]> {
    return Promise.all(MODEL_ROLES.map((role) => this.get(role)));
  }

  async get(role: ModelRole): Promise<ModelRoleView> {
    const stored = await this.#deps.store.table('modelRoles').get(role);
    const fallback = defaultChoice(role, this.#deps.defaults);
    if (borrows(role) && stored === undefined) {
      // no model of its own: the role it borrows from (the decide role for checks and picking files, the metadata role for writing, the chat role for chat suggestions)
      const from = ROLE_BORROWS[role];
      const lender = await this.get(from);
      const model = lender.choice === undefined ? undefined : roleModel(lender.choice);
      if (model === undefined) return { role, from: 'none' };
      return {
        role, from: 'env', choice: { role, ...model }, ...(lender.resolved === undefined ? {} : { resolved: lender.resolved }),
        fallback: { role: from, reason: `No model is set for this role, so it uses the ${ROLE_WORDS[from] ?? from} model (${lender.resolved !== undefined && 'model' in lender.resolved ? lender.resolved.model : choiceText(model.model)}).` },
      };
    }
    if (role === 'metadata' && stored === undefined && fallback === undefined) {
      const borrowed = await metadataFallback(await this.#choice('decide'), await this.#choice('chat'), (wanted) => this.#resolve('metadata', wanted));
      return borrowed === undefined ? { role, from: 'none' } : { role, from: 'env', ...borrowed };
    }
    const choice = stored?.choice ?? fallback;
    const from = stored !== undefined ? 'setting' : fallback === undefined ? 'none' : 'env';
    if (choice === undefined) return { role, from };
    const wanted = roleModel(choice);
    if (wanted === undefined) return { role, choice, from };
    return { role, choice, from, resolved: await this.#resolve(role, wanted) };
  }

  async set(choice: RoleChoice, by: ActorId): Promise<ModelRoleView> {
    await this.#deps.store.table('modelRoles').put({ choice, setBy: by, updatedAt: this.#deps.clock() });
    this.#deps.log.info('model.role.set', { role: choice.role, by });
    this.#changed(choice.role);
    this.#deps.bus.publish('capabilities.changed', {});
    return this.get(choice.role);
  }

  async clear(role: ModelRole, by: ActorId): Promise<ModelRoleView> {
    const removed = await this.#deps.store.table('modelRoles').remove(role);
    if (removed) {
      this.#deps.log.info('model.role.cleared', { role, by });
      this.#changed(role);
      this.#deps.bus.publish('capabilities.changed', {});
    }
    return this.get(role);
  }

  async isSet(role: ModelRole): Promise<boolean> {
    if (role === 'metadata') return (await this.#choice('metadata')) !== undefined || (await this.#choice('decide')) !== undefined;
    if (borrows(role)) return (await this.#choice(role)) !== undefined || this.isSet(ROLE_BORROWS[role]);
    return (await this.#choice(role)) !== undefined;
  }

  /** Tell what a role change touches: the role, and the metadata role too when it is a role metadata borrows from. */
  #changed(role: ModelRole): void {
    this.#deps.bus.publish('model.role.changed', { role });
    if (role === 'decide' || role === 'chat') this.#deps.bus.publish('model.role.changed', { role: 'metadata' });
    if (role === 'chat') this.#deps.bus.publish('model.role.changed', { role: 'chat_suggest' });
    if (role === 'decide') { this.#deps.bus.publish('model.role.changed', { role: 'sweep_check' }); this.#deps.bus.publish('model.role.changed', { role: 'source_pick' }); }
    if (role === 'metadata' || role === 'decide' || role === 'chat') {
      this.#deps.bus.publish('model.role.changed', { role: 'sweep_write' });
      this.#deps.bus.publish('model.role.changed', { role: 'action_messages' });
    }
  }

  /** A role's own choice: stored, else its env default (never another role's). */
  async #choice(role: ModelRole): Promise<RoleChoice | undefined> {
    return (await this.#deps.store.table('modelRoles').get(role))?.choice ?? defaultChoice(role, this.#deps.defaults);
  }

  async resolve(role: ModelRole): Promise<ResolvedRole | undefined> {
    const view = await this.get(role);
    return view.resolved !== undefined && 'model' in view.resolved ? view.resolved : undefined;
  }

  resolveModel(role: ModelRole, wanted: RoleModel): Promise<RoleResolution> {
    return this.#resolve(role, wanted);
  }

  /** A model choice against what configured providers offer now. */
  async #resolve(role: ModelRole, wanted: RoleModel): Promise<RoleResolution> {
    const { store } = this.#deps;
    const [offered, providers, categories] = await Promise.all([
      this.#deps.models(),
      store.table('providers').find({ limit: 100 }),
      'category' in wanted.model ? store.table('modelCategories').find({ where: { name: wanted.model.category }, limit: 1 }) : Promise.resolve({ items: [] }),
    ]);
    const kinds = new Map(providers.items.map((p) => [p.id, p.config.provider]));
    return resolveChoice(role, wanted, offered, (id) => kinds.get(id), new Map(categories.items.map((c) => [c.name, c.models])));
  }
}

/**
 * How the composer hears voice input, from the dictation role: undefined while it can't be heard at all. For a model,
 * how its text comes back (`streaming`, from the offered models' data): `live` and `text` stream the recording to the
 * hub while it is made.
 */
export function dictationOf(view: ModelRoleView, offered: readonly Pick<ModelInfo, 'id' | 'provider' | 'transcription'>[] = []): ChatCapabilities['dictation'] {
  if (view.choice?.role !== 'dictate') return undefined;
  const language = view.choice.language === undefined ? {} : { language: view.choice.language };
  if (view.choice.engine.engine === 'browser') return { engine: 'browser', ...language };
  const resolved = view.resolved !== undefined && 'model' in view.resolved ? view.resolved : undefined;
  if (resolved === undefined) return undefined;
  const streaming = offered.find((model) => model.id === resolved.model && model.provider === resolved.provider)?.transcription;
  return { engine: 'model', ...language, ...(streaming === undefined ? {} : { streaming }) };
}
