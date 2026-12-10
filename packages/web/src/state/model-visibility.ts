/**
 * Who sees which model a chat uses (`core/model-visibility.ts`): the admin's setting, and whether the person signed in
 * sees model names (the hub blanks them for anyone it hides them from; the app then leaves the model labels out).
 */
import { MODEL_VISIBILITY_DEFAULT, type ModelVisibility, type ModelVisibilityView } from '@fnloom/core';
import { computed, shallowRef } from 'vue';
import type { ModelVisibilityApi } from '../api/model-visibility.ts';
import { Task, type Outcome } from './loaded.ts';

/** The setting and whether this person sees model names. */
export class ModelVisibilityStore {
  readonly #api: ModelVisibilityApi;
  /** What the hub said; undefined until it answers. */
  readonly view = shallowRef<ModelVisibilityView | undefined>(undefined);
  /** The setting in use. */
  readonly value = computed<ModelVisibility>(() => this.view.value?.value ?? MODEL_VISIBILITY_DEFAULT);
  /** The person sees model names (until the hub answers, as the default: everyone does). */
  readonly shown = computed(() => this.view.value?.shown ?? true);
  readonly saving = new Task();

  constructor(api: ModelVisibilityApi) {
    this.#api = api;
  }

  async load(): Promise<void> {
    try {
      this.view.value = await this.#api.modelVisibility.call({});
    } catch {
      // the default stands
    }
  }

  /** Set it (admins). */
  async set(value: ModelVisibility): Promise<Outcome<ModelVisibilityView>> {
    const outcome = await this.saving.run(() => this.#api.setModelVisibility.call({ value }), "Couldn't save the setting.");
    if (outcome.ok) { this.view.value = outcome.value; }
    return outcome;
  }
}
