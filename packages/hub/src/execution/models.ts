/**
 * Which model a call uses, from a `ModelChoice`: a model id as it is, a category as its first model, and automatic
 * selection as aeye's selection weights. Without a choice, a call made for a person takes the first default model an
 * extension gives for them (`model-defaults.ts`: a group's default model, say). Without either (or with a category
 * that has no models) the `chat` model role decides (`ModelRoles.resolve('chat')`, served as `provider/model`), and
 * without a role the hub's default model.
 */
import type { ActorId, ChatModelSource, ModelChoice } from '@fnloom/core';
import type { ModelRoles } from '../models/index.ts';
import type { ModelDefaults } from './model-defaults.ts';
import type { ExecutionBase, ExecutionSettings } from './ports.ts';
import type { HubCallMetadata } from './scope.ts';

/** What the resolver reads: model categories, the `chat` role, the default model, and extensions' defaults per person. */
export interface ModelResolverDeps extends Pick<ExecutionBase, 'store'> {
  readonly settings: { readonly model: Pick<ExecutionSettings['model'], 'FNLOOM_DEFAULT_MODEL'> };
  readonly roles: Pick<ModelRoles, 'resolve'>;
  /** Extensions' default models per person, asked when nothing chose a model and the call is for a person. */
  readonly modelDefaults?: Pick<ModelDefaults, 'choose'> | undefined;
}

/** Turns model choices into aeye metadata. */
export class ModelResolver {
  readonly #deps: ModelResolverDeps;

  constructor(deps: ModelResolverDeps) {
    this.#deps = deps;
  }

  /** The metadata of a choice. `actor`, the person the call is for, lets an extension's default answer when there is none. */
  async resolve(choice: ModelChoice | undefined, actor?: ActorId): Promise<HubCallMetadata> {
    if (choice === undefined) {
      const chosen = actor === undefined ? undefined : await this.#deps.modelDefaults?.choose({ actor });
      if (chosen === undefined) return this.#fallback();
      // a model pinned to its provider goes there, as the chat role's does
      return 'provider' in chosen ? { model: chosen.model, provider: chosen.provider } : this.resolve(chosen);
    }
    if ('model' in choice) return { model: choice.model };
    if ('auto' in choice) {
      const { cost, speed, accuracy } = choice.auto;
      return { weights: { ...(cost === undefined ? {} : { cost }), ...(speed === undefined ? {} : { speed }), ...(accuracy === undefined ? {} : { accuracy }) } };
    }
    const categories = await this.#deps.store.table('modelCategories').find({ where: { name: choice.category }, limit: 1 });
    const first = categories.items[0]?.models[0];
    return first === undefined ? this.#fallback() : { model: first };
  }

  /**
   * Which model a chat's next turn will use, and where that comes from (for its status bar, `model-visibility.ts`): the
   * chat's own choice, its agent fn's, else what `resolve` falls back to (an extension's default for the person, the
   * `chat` role, the hub's default). An automatic choice says how it is made; its model is the one a category names.
   */
  async explain(input: { chat?: ModelChoice | undefined; agent?: ModelChoice | undefined; actor?: ActorId | undefined }): Promise<ExplainedModel> {
    const choice = input.chat ?? input.agent;
    const source: ChatModelSource = input.chat !== undefined ? 'chat' : 'agent';
    if (choice !== undefined) {
      if ('model' in choice) return { source, model: choice.model };
      if ('auto' in choice) return { source, auto: 'weights' };
      const metadata = await this.resolve(choice, input.actor);
      return { source, auto: 'category', category: choice.category, ...(metadata.model === undefined ? {} : { model: metadata.model }), ...(metadata.provider === undefined ? {} : { provider: metadata.provider }) };
    }
    const chosen = input.actor === undefined ? undefined : await this.#deps.modelDefaults?.choose({ actor: input.actor });
    if (chosen !== undefined) {
      if ('provider' in chosen) return { source: 'person', model: chosen.model, provider: chosen.provider };
      const inner = await this.explain({ chat: chosen });
      return { ...inner, source: 'person' };
    }
    const chat = await this.#deps.roles.resolve('chat');
    return chat === undefined ? { source: 'default', model: this.#deps.settings.model.FNLOOM_DEFAULT_MODEL } : { source: 'role', model: chat.model, provider: chat.provider };
  }

  /** The `chat` role's model, else the hub's default. */
  async #fallback(): Promise<HubCallMetadata> {
    const chat = await this.#deps.roles.resolve('chat');
    return chat === undefined ? { model: this.#deps.settings.model.FNLOOM_DEFAULT_MODEL } : { model: chat.model, provider: chat.provider };
  }
}

/** A chat's next model and where it comes from (`ModelResolver.explain`). */
export interface ExplainedModel {
  readonly source: ChatModelSource;
  readonly model?: string;
  readonly provider?: string;
  readonly auto?: 'weights' | 'category';
  readonly category?: string;
}
