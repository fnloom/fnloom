/**
 * Providers and models: the configured providers (keys go in, never come back), the models they offer, and the
 * model categories (named, ordered lists of models the agents pick from), and the model pools.
 */
import type { ModelCategory, ModelCategoryId, ModelPoolView, ProviderEdit, ProviderId, ProviderTestResult } from '@fnloom/core';
import { computed } from 'vue';
import { Loaded, Task, type Outcome } from '../../state/loaded.ts';
import type { ResponseOf } from '../../api/client.ts';
import type { AdminApi } from '../api.ts';
import { isDeprecatedModel, isLiveModel, withoutDeprecated, type ModelInfo } from '@fnloom/core';
import type { CategoryBody } from '../logic/forms.ts';

type ModelsApi = Pick<AdminApi, 'providers' | 'configureProvider' | 'testProvider' | 'models' | 'modelCategories' | 'setModelCategory' | 'removeRule' | 'modelPools'>;

/** A configured provider, as the hub lists it. */
export type ProviderRow = ResponseOf<'providers'>[number];

/** The providers and models page's state. */
export class ModelsStore {
  readonly #api: ModelsApi;
  readonly providers = new Loaded<readonly ProviderRow[]>();
  readonly models = new Loaded<readonly ModelInfo[]>();
  readonly categories = new Loaded<readonly ModelCategory[]>();
  /** The model pools (models served by two or more instances), read again while their tab is open. */
  readonly pools = new Loaded<readonly ModelPoolView[]>();
  readonly save = new Task();
  /** Trying a provider's details before saving. */
  readonly test = new Task();
  readonly remove = new Task();
  /** Every model id offered, for the category editor to add: not a deprecated one (it may stop working). */
  readonly modelIds = computed(() => [...new Set(withoutDeprecated((this.models.value.value ?? []).filter(isLiveModel)).map((m) => m.id))].sort());
  /** The ids every provider that lists them has deprecated: a category that still has one marks it. */
  readonly deprecatedIds = computed(() => {
    const ids = new Set(this.modelIds.value);
    return [...new Set((this.models.value.value ?? []).filter((m) => isLiveModel(m) && isDeprecatedModel(m) && !ids.has(m.id)).map((m) => m.id))].sort();
  });

  constructor(api: ModelsApi) {
    this.#api = api;
  }

  async load(quiet = false): Promise<void> {
    await Promise.all([
      this.providers.load(() => this.#api.providers.call({}), "Couldn't load providers.", quiet),
      this.models.load(() => this.#api.models.call({}), "Couldn't load models.", quiet),
      this.categories.load(() => this.#api.modelCategories.call({}), "Couldn't load model categories.", quiet),
    ]);
  }

  /** The model pools now. */
  loadPools(quiet = false): Promise<void> {
    return this.pools.load(() => this.#api.modelPools.call({}), "Couldn't load the model pools.", quiet);
  }

  /** Add a provider or change a saved one (a key left out keeps the saved one); answers how many models it offers. */
  async saveProvider(input: ProviderEdit): Promise<Outcome<{ models: number }>> {
    const result = await this.save.run(() => this.#api.configureProvider.call(input), "Couldn't save the provider.");
    if (result.ok) { void this.load(true); }
    return result;
  }

  /** Try a provider's details as typed (a key left out is the saved one), storing nothing: how many models it can see, or why not. */
  testProvider(input: ProviderEdit): Promise<Outcome<ProviderTestResult>> {
    return this.test.run(() => this.#api.testProvider.call(input), "Couldn't test the provider.");
  }

  async saveCategory(body: CategoryBody): Promise<Outcome<{ id: string }>> {
    const result = await this.save.run(() => this.#api.setModelCategory.call(body), "Couldn't save the category.");
    if (result.ok) { void this.categories.load(() => this.#api.modelCategories.call({}), "Couldn't load model categories.", true); }
    return result;
  }

  async removeCategory(id: ModelCategoryId): Promise<boolean> {
    const result = await this.remove.run(() => this.#api.removeRule.call({ kind: 'category', id }), "Couldn't remove the category.");
    if (result.ok) { this.categories.set((this.categories.value.value ?? []).filter((c) => c.id !== id)); }
    return result.ok;
  }

  async removeProvider(id: ProviderId): Promise<boolean> {
    const result = await this.remove.run(() => this.#api.removeRule.call({ kind: 'provider', id }), "Couldn't remove the provider.");
    if (result.ok) { void this.load(true); }
    return result.ok;
  }
}
