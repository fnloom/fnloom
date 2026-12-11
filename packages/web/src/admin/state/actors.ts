/**
 * The people, groups, agents and systems the hub knows, fetched once for the admin pages that name or pick actors
 * (budgets, priorities, policies, actor settings). `nameOf` turns an id into a name, falling back to the id.
 */
import type { Actor, ActorId, ActorKind, PickOption } from '@fnloom/core';
import { computed } from 'vue';
import { Loaded } from '../../state/loaded.ts';
import type { AdminApi } from '../api.ts';
import type { NameOf } from '../logic/limits.ts';

/** An actor offered in a picker. */
export interface ActorOption {
  readonly id: ActorId;
  readonly name: string;
  readonly kind: ActorKind;
  readonly detail: string;
}

/** The hub's actors. */
export class ActorsDirectory {
  readonly #api: Pick<AdminApi, 'actors'>;
  readonly list = new Loaded<readonly Actor[]>();
  readonly #byId = computed(() => new Map((this.list.value.value ?? []).map((actor) => [actor.id, actor])));

  constructor(api: Pick<AdminApi, 'actors'>) {
    this.#api = api;
  }

  /** Fetch the actors, unless they are here already (or `again`). */
  async load(again = false): Promise<void> {
    if (!again && (this.list.value.value !== undefined || this.list.loading.value)) { return; }
    await this.list.load(() => this.#api.actors.call({}), "Couldn't load people and groups.");
  }

  /** An actor's name, or its id when unknown. */
  readonly nameOf: NameOf = (id) => this.#byId.value.get(id)?.name ?? id;

  /** The actors of some kinds, as picker options, by name. */
  options(kinds: readonly ActorKind[]): ActorOption[] {
    return (this.list.value.value ?? [])
      .filter((actor) => kinds.includes(actor.kind) && !actor.disabled)
      .map((actor) => ({ id: actor.id, name: actor.name, kind: actor.kind, detail: actor.kind === 'user' ? actor.email : actor.about }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * A picker's source over the people and groups (`AppPartComponents.People`): those whose name, email or about has the
   * words typed, by name; and the chips of ids already picked labelled with names (`missing` when gone or turned off).
   * The list is fetched once, the first time it is asked.
   */
  pickSource(kinds: readonly ('person' | 'group')[]): { search(text: string): Promise<readonly PickOption[]>; label(values: readonly string[]): Promise<readonly PickOption[]> } {
    const wanted = kinds.map((kind): ActorKind => (kind === 'person' ? 'user' : 'group'));
    const option = (actor: ActorOption): PickOption => ({
      value: actor.id, label: actor.name, icon: actor.kind === 'user' ? 'person' : 'group', ...(actor.detail === '' ? {} : { hint: actor.detail }),
    });
    return {
      search: async (text) => {
        await this.load();
        const words = text.trim().toLowerCase();
        return this.options(wanted).filter((actor) => words === '' || [actor.name, actor.detail].some((field) => field.toLowerCase().includes(words))).map(option);
      },
      label: async (values) => {
        await this.load();
        const offered = new Map<string, ActorOption>(this.options(wanted).map((actor) => [actor.id, actor]));
        return values.map((value) => {
          const actor = offered.get(value);
          return actor === undefined ? { value, label: this.nameOf(value), missing: true } : option(actor);
        });
      },
    };
  }
}
