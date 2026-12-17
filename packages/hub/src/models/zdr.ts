/**
 * Zero data retention on the hub (`zdr.ts` in core): the admin's setting (the `zdr` hub option), and the models the
 * hub is set to use that can't keep it.
 *
 * Turning it on (or off) reloads the providers, so the hub AI is rebuilt requiring it (`createHubAi`'s `zdr`): from
 * then on aeye picks only models that can be called keeping nothing, refuses a named one that can't before anything
 * is sent, and each provider sends what holds it (OpenRouter `provider.zdr`, OpenAI `store: false`). The model lists
 * mark each model (`zdr`, `zdrReason`, and `blocked` while required), so pickers show which can be chosen and role
 * resolution reports a ruled-out model as the role's problem.
 *
 * While it is on, `problems` lists every model the hub is set to use that can't keep it: the roles (with their env
 * defaults), who picks suggestions, who filters fn and context search, the auto mode classifier, the search
 * embedders (documents, queries, pictures) and the model categories agents choose from, each with where it is set.
 * Whenever that list changes (the setting, a role, the providers or their models), the admins get one inbox item that
 * lists them (`zdr.problems` on the bus; one item, replaced in place), resolved once none remain. Calls on those models
 * are refused meanwhile, never sent.
 */
import {
  MODEL_ROLES, namesModel, SystemName, SEARCH_DECISION_OPTIONS, ZDR_DEFAULT, ZDR_OPTION, ZdrSetting, type ActorId, type ModelRole, type ModelRoleView, type ProviderId,
  type RoleModel, type ZdrUse, type ZdrView,
} from '@fnloom/core';
import type { Logger } from '@ayepi/log';
import type { EventBus } from '../bus.ts';
import type { EngineModel } from '../execution/ports.ts';
import type { HubStore } from '../store/index.ts';
import type { ModelRoles } from './index.ts';

/** The roles in words, for where a model is used. */
const ROLE_NAMES: Record<ModelRole, string> = {
  chat: 'Chat', transcribe: 'Transcription', dictate: 'Dictation', speak: 'Speech', describe: 'Image descriptions', ocr: 'Text in images',
  decide: 'Decisions', metadata: 'Context metadata', plan: 'Plans', plan_agent: 'Plan agent', sweep_check: 'Context sweep checks', sweep_write: 'Context sweep writing', source_pick: 'Source file picker', chat_suggest: 'Chat suggestions', action_messages: 'Action messages',
  compact: 'Compaction', image: 'Pictures',
};

/** What the hub's ZDR setting uses. */
export interface HubZdrDeps {
  readonly store: HubStore;
  readonly bus: EventBus;
  readonly clock: () => number;
  readonly log: Logger;
  readonly roles: Pick<ModelRoles, 'list'>;
  /** The models configured providers and systems offer now, with their ZDR marks. */
  readonly models: () => Promise<readonly EngineModel[]> | readonly EngineModel[];
  /** Rebuild the hub AI with the setting as stored now. */
  readonly reload: () => Promise<void>;
}

const HUB_SYSTEM_NAME = SystemName.parse('hub');

/** The model a saved llm fn pins (`payload.model.model`), if it pins one. */
export function pinnedModelOf(decl: { readonly payload?: unknown }): string | undefined {
  const payload = decl.payload;
  if (typeof payload !== 'object' || payload === null || !('model' in payload)) return undefined;
  const model: unknown = payload.model;
  return typeof model === 'object' && model !== null && 'model' in model && typeof model.model === 'string' ? model.model : undefined;
}

/** A model choice's id when it names one (a category or automatic selection is resolved elsewhere). */
function choiceId(wanted: RoleModel): string | undefined {
  return 'model' in wanted.model ? wanted.model.model : undefined;
}

/**
 * The offered model a name means, and whether it is ruled out: `blocked` when every model the name can mean (on the
 * pinned provider, when one is) can't keep zero data retention. Undefined when nothing offered matches.
 */
export function blockedModel(name: string, offered: readonly EngineModel[], pinnedKind?: string): EngineModel | undefined {
  const matches = offered.filter((model) => (pinnedKind === undefined || model.provider === pinnedKind) && (namesModel(name, model) || embedderNames(name, model)));
  return matches.length > 0 && matches.every((model) => model.blocked !== undefined) ? matches[0] : undefined;
}

/** Whether an embedder name (`<system>/<model>` for a system's model) means this model of a system's provider. */
function embedderNames(name: string, model: EngineModel): boolean {
  const slash = model.provider.indexOf('/');
  return slash > 0 && name === `${model.provider.slice(0, slash)}/${model.id}`;
}

/** The hub's ZDR setting and the models in use that can't keep it. */
export class HubZdr {
  readonly #deps: HubZdrDeps;
  /** The problems last told to the admins, as JSON: the inbox item changes only when they do. */
  #told = '';

  constructor(deps: HubZdrDeps) {
    this.#deps = deps;
  }

  /** The stored setting (off when unset). */
  async setting(): Promise<{ value: ZdrSetting; setBy?: ActorId; updatedAt?: number }> {
    const row = await this.#deps.store.table('hubOptions').get(ZDR_OPTION);
    return row?.key === ZDR_OPTION ? { value: row.value, setBy: row.setBy, updatedAt: row.updatedAt } : { value: ZDR_DEFAULT };
  }

  /** The setting as the admin page shows it, with the models in use that can't keep it while it is on. */
  async view(): Promise<ZdrView> {
    const stored = await this.setting();
    return { ...stored, problems: stored.value.required ? await this.problems() : [] };
  }

  /** Set it: stored, the hub AI rebuilt with it, and the admins told what can't keep it. */
  async set(value: ZdrSetting, by: ActorId): Promise<ZdrView> {
    const parsed = ZdrSetting.parse(value);
    await this.#deps.store.table('hubOptions').put({ key: ZDR_OPTION, value: parsed, setBy: by, updatedAt: this.#deps.clock() });
    this.#deps.log.info('zdr.set', { required: parsed.required, by });
    await this.#deps.reload();
    this.#deps.bus.publish('capabilities.changed', {});
    await this.check();
    return this.view();
  }

  /**
   * Every model the hub is set to use that can't be called with zero data retention (empty while it isn't required:
   * the models are marked `blocked` only then).
   */
  async problems(): Promise<ZdrUse[]> {
    const { store } = this.#deps;
    const [offered, roles, providers, options, categories] = await Promise.all([
      this.#deps.models(),
      this.#deps.roles.list(),
      store.table('providers').find({ limit: 100 }),
      store.table('hubOptions').find({ limit: 100 }),
      store.table('modelCategories').find({ limit: 500 }),
    ]);
    const kinds = new Map<ProviderId, string>(providers.items.map((p) => [p.id, p.config.provider]));
    const uses: ZdrUse[] = [];
    const add = (where: string, model: EngineModel, fix: Record<string, string>): void => {
      uses.push({ where, model: model.id, provider: model.provider, reason: model.zdrReason ?? model.blocked ?? 'it can\'t keep zero data retention', fix });
    };
    for (const view of roles) this.#role(view, offered, add);
    const chosen = (where: string, wanted: RoleModel | undefined, fix: Record<string, string>): void => {
      const id = wanted === undefined ? undefined : choiceId(wanted);
      if (wanted === undefined || id === undefined) return;
      const found = blockedModel(id, offered, wanted.provider === undefined ? undefined : kinds.get(wanted.provider));
      if (found !== undefined) add(where, found, fix);
    };
    const named = (where: string, name: string, fix: Record<string, string>): void => {
      const found = blockedModel(name, offered);
      if (found !== undefined) add(where, found, fix);
    };
    for (const row of options.items) {
      if (row.key === 'suggestDecision' && row.value.by !== 'none') chosen('who picks suggestions', row.value.model, { tab: 'roles', decision: '1' });
      if (row.key === SEARCH_DECISION_OPTIONS.fn && row.value.by !== 'none') chosen('who filters fn search', row.value.model, { tab: 'roles', search: 'fn' });
      if (row.key === SEARCH_DECISION_OPTIONS.context && row.value.by !== 'none') chosen('who filters context search', row.value.model, { tab: 'roles', search: 'context' });
      if (row.key === 'autoClassifier') chosen('the auto mode classifier', row.value.model, { tab: 'roles', classifier: '1' });
      if (row.key === 'embedder') {
        named('the search embedder for documents', row.value.document, { tab: 'roles', embedder: '1' });
        if (row.value.query !== row.value.document) named('the search embedder for queries', row.value.query, { tab: 'roles', embedder: '1' });
      }
      if (row.key === 'imageEmbedding' && row.value.use === 'model') named('the picture embedder', row.value.embedder, { tab: 'roles', images: '1' });
    }
    for (const category of categories.items) {
      for (const id of category.models) named(`the ${category.name} category`, id, { tab: 'categories' });
    }
    // saved llm fns pinned to a model (`hub/llm_save`): each listed with a link to its page, where it is changed
    for (const fn of (await store.table('fns').find({ where: { system: HUB_SYSTEM_NAME }, limit: 1_000 })).items) {
      const model = pinnedModelOf(fn.decl);
      if (fn.decl.kind === 'hub/llm' && fn.origin === 'runtime' && model !== undefined) named(`the llm fn ${fn.name}`, model, { fn: fn.name });
    }
    return uses;
  }

  /** A role whose model zero data retention rules out (its env default too). */
  #role(view: ModelRoleView, offered: readonly EngineModel[], add: (where: string, model: EngineModel, fix: Record<string, string>) => void): void {
    const resolved = view.resolved;
    // a role that borrows another's model (metadata) is listed under the role it borrows from
    if (resolved === undefined || 'model' in resolved || view.fallback !== undefined || !MODEL_ROLES.includes(view.role)) return;
    const choice = view.choice;
    const wanted = choice === undefined ? undefined : choice.role === 'dictate' ? (choice.engine.engine === 'model' ? choice.engine.model : undefined) : choice.model;
    const id = wanted !== undefined && 'model' in wanted ? wanted.model : undefined;
    const found = id === undefined ? undefined : blockedModel(id, offered);
    const where = `the ${ROLE_NAMES[view.role]} role${view.from === 'env' ? ' (its default from the environment)' : ''}`;
    if (found !== undefined) add(where, found, { tab: 'roles', role: view.role });
  }

  /**
   * Work the problems out again and tell the admins when they changed: one inbox item listing them (replaced in place),
   * resolved when none remain.
   */
  async check(): Promise<readonly ZdrUse[]> {
    const { value } = await this.setting();
    const problems = value.required ? await this.problems() : [];
    const told = JSON.stringify(problems);
    if (told !== this.#told) {
      this.#told = told;
      this.#deps.bus.publish('zdr.problems', { problems });
      if (problems.length > 0) this.#deps.log.warn('zdr.problems', { count: problems.length, models: problems.map((p) => `${p.provider ?? ''}/${p.model}`).join(', ') });
    }
    return problems;
  }

  /** Check at start, and again whenever a role, the providers or their models change. Returns the stop. */
  start(): () => void {
    const later = (): void => { void this.check().catch((error: unknown) => { this.#deps.log.error('zdr.check-failed', { error: String(error) }); }); };
    const stops = [this.#deps.bus.subscribe('capabilities.changed', later), this.#deps.bus.subscribe('model.role.changed', later)];
    later();
    return () => { for (const stop of stops) stop(); };
  }
}
