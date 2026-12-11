/**
 * The embedder setting (admins): which document and query embedders the index uses (`hubOptions['embedder']`; the env
 * pair until an admin chooses), and the space search is served from (`hubOptions['indexSpace']`). Setting a pair checks
 * it (`embedderPairProblem`: connected, embeds text, one vector space) and works the embedders out again, so it applies
 * without a restart: a new query embedder for the same documents at once; a new document embedder starts a build of
 * its space while search keeps the served one (`StoreIndexer`), unless the index is empty, when it is served at once.
 */
import { ActorId, EmbedderChoice, embedderPairProblem, IndexSpace, type EmbedderView, type ImageEmbedding } from '@fnloom/core';
import type { EventBus } from '../bus.ts';
import type { HubStore } from '../store/index.ts';
import { goneEmbedders } from './embedder-gone.ts';
import type { EmbedderChoices, SystemEmbedders } from './embedders.ts';
import type { Indexer } from './index.ts';

/** Who the served space is recorded as set by when the hub moves it itself (a build finishing). */
const HUB_ACTOR = ActorId.parse('act_hub');

/** What the setting needs. */
export interface EmbedderSettingsOptions {
  readonly store: HubStore;
  readonly clock: () => number;
  /** The env pair: the choice until an admin makes one. */
  readonly env: EmbedderChoice;
  /** The embedders and the indexer, looked up when used (they are built with this setting). */
  readonly embedders: () => Pick<SystemEmbedders, 'refresh' | 'options' | 'leftOut' | 'pools' | 'active' | 'serving'>;
  readonly indexer: () => Pick<Indexer, 'status'>;
  /** Where the embedders of the removed `embedder` system that search still names are told (`index/embedder-gone.ts`). */
  readonly bus?: Pick<EventBus, 'publish'>;
  /** The pictures setting, read when that check runs. */
  readonly imageSetting?: () => Promise<ImageEmbedding>;
}

/** Reads and sets the index's embedders, and keeps the served space. */
export class EmbedderSettings implements EmbedderChoices {
  readonly #o: EmbedderSettingsOptions;

  constructor(options: EmbedderSettingsOptions) {
    this.#o = options;
  }

  async #row() {
    const row = await this.#o.store.table('hubOptions').get('embedder');
    return row?.key === 'embedder' ? row : undefined;
  }

  async choice(): Promise<EmbedderChoice> {
    return (await this.#row())?.value ?? this.#o.env;
  }

  async serving(): Promise<IndexSpace | undefined> {
    const row = await this.#o.store.table('hubOptions').get('indexSpace');
    return row?.key === 'indexSpace' ? row.value : undefined;
  }

  async serve(space: IndexSpace): Promise<void> {
    const by = (await this.#row())?.setBy ?? HUB_ACTOR;
    await this.#o.store.table('hubOptions').put({ key: 'indexSpace', value: IndexSpace.parse(space), setBy: by, updatedAt: this.#o.clock() });
  }

  /**
   * Tell whether search names embedders of the removed `embedder` system (`index.embedders.gone`; none once an admin
   * picked others), so the admins hear of it: at start and after each choice.
   */
  async announceGone(): Promise<void> {
    if (this.#o.bus === undefined) { return; }
    const embedders = goneEmbedders(await this.choice(), await this.#o.imageSetting?.());
    this.#o.bus.publish('index.embedders.gone', { embedders });
  }

  /** The setting for the admin page: the pair and where it came from, every embedder, the spaces and the pools. */
  async view(): Promise<EmbedderView> {
    const row = await this.#row();
    const embedders = this.#o.embedders();
    const value = row?.value ?? this.#o.env;
    const status = await this.#o.indexer().status();
    const options = embedders.options();
    const problem = embedderPairProblem(value, options);
    const serving = await this.serving();
    return {
      value, from: row === undefined ? 'env' : 'setting', ...(row === undefined ? {} : { setBy: row.setBy, updatedAt: row.updatedAt }),
      options, leftOut: embedders.leftOut(), ...(serving === undefined ? {} : { serving }), meaning: embedders.active() !== undefined,
      ...(status.building === undefined ? {} : { building: status.building }), ...(problem === undefined ? {} : { problem }), pools: embedders.pools(),
    };
  }

  /**
   * Choose the pair, once it passes the checks (else the problem, and nothing changes). The served space is recorded
   * first when it wasn't (the pair before); with an empty index, or the same document embedder, the new pair is
   * served at once; otherwise it is built. The embedders are worked out again before it answers.
   */
  async set(value: EmbedderChoice, by: ActorId): Promise<EmbedderView | { problem: string }> {
    const choice = EmbedderChoice.parse(value);
    const problem = embedderPairProblem(choice, this.#o.embedders().options());
    if (problem !== undefined) { return { problem }; }
    const served = (await this.serving()) ?? this.#o.embedders().serving();
    const status = await this.#o.indexer().status();
    // an empty index has nothing to move; otherwise its rows (stored under the served name) are copied by a build
    const empty = status.items === 0;
    const now = this.#o.clock();
    const space = choice.document === served.document || empty ? choice : served;
    await this.#o.store.tx(async (tx) => {
      await tx.table('hubOptions').put({ key: 'indexSpace', value: space, setBy: by, updatedAt: now });
      await tx.table('hubOptions').put({ key: 'embedder', value: choice, setBy: by, updatedAt: now });
    });
    await this.#o.embedders().refresh();
    await this.announceGone();
    return this.view();
  }
}
