/**
 * Hybrid search over the index: the query is embedded with the query embedder and matched against stored vectors and
 * words at once, merged by reciprocal rank (the store's `HybridSearch`). With no embedder connected, when embedding
 * the query fails or takes longer than `embedWait` (the embedder is busy, say indexing), or when the vectors can't be
 * searched with it (no vectors stored yet, or the query is another size), it is words alone, so a person or agent
 * waiting never waits on the embedder for long (`FNLOOM_SEARCH_EMBED_WAIT`, 1.5 s by default). The query is embedded
 * in the search's lane (`SearchQuery.lane`: `chat` for a chat message, `chat-work` by default, `background` for
 * context background jobs), so a chat message's query goes ahead of other embedding work. Results can be limited to some systems and to what a `keep` check lets
 * through (what the person asking may see); a key `prefix` and `excludeKeys` are applied by the database itself. Each hit says its place
 * in the order (`rank`, a share of the best) and, whenever the vectors were searched and it has one, its similarity of
 * meaning to the query (`similarity`, `store/hybrid.ts`); a search asking for `meaning` (suggestions) gets only hits
 * with a similarity, and none at all rather than ones words alone ranked, since a rank says nothing about fit. Each hit
 * also says which index found it (`matched`: words, meaning or both), each index's own score and place for it
 * (`scores`: the fused rank, the words' BM25 score and place, the similarity and its place), and, for a part of an item
 * (a context section), the item it belongs to (`parent`).
 *
 * Before it reads, a search waits for the indexer's catalog lane (`fresh`), at most `FRESH_WAIT`: a fn, saved query,
 * type or context item a person or agent just saved is in the full-text index by then, so the search that follows a
 * save finds it however much background indexing (a crawl's resources) is queued.
 *
 * Pictures (`image` items) are searched in the image space (`Embedders.images`). When it is the text space (`shared`),
 * there is one search: a text query finds pictures beside text, and a picture query (`image`, embedded by the space's
 * embedder) finds both. When it is a second space, `image` items are searched there apart: by the picture query, or
 * by the text query embedded by the image embedder when it shares its space with text (`crossModal`), else by their
 * captions' words; the two lists are merged by rank. A picture query searches the text space by words alone (its
 * `text`), and with no image space a picture query finds nothing by meaning.
 */
import type { Logger } from '@ayepi/log';
import { type EmbedInput, type IndexedKind, type QualifiedName, type SearchHit, type SearchMatchedBy, type SearchScores } from '@fnloom/core';
import { messageOf } from '../catalog/scope.ts';
import type { FusedHit, HybridQuery, HybridSearch } from '../store/hybrid.ts';
import type { HubStore } from '../store/index.ts';
import type { EmbedBatcher, EmbedLane } from './batch.ts';
import type { Embedder, Embedders, ImageSpace, Search, SearchQuery } from './index.ts';

/** What search needs. */
export interface IndexSearchOptions {
  readonly store: HubStore;
  readonly hybrid: Pick<HybridSearch, 'search'>;
  readonly embedders: Embedders;
  readonly batcher: EmbedBatcher;
  readonly log: Logger;
  /** The document embedder's name: items are stored, and vectors kept, under it. */
  readonly document: QualifiedName;
  /** How many times more candidates to ask for when results are filtered by system. */
  readonly overfetch: number;
  /** The longest the query's embedding is waited for, in ms (`FNLOOM_SEARCH_EMBED_WAIT`). */
  readonly embedWait: number;
  /** Resolves once what the catalog just changed is in the full-text index (`Indexer.fresh`); waited for at most `freshWait`. */
  readonly fresh?: () => Promise<void>;
  /** The longest a search waits for `fresh`, in ms (`FRESH_WAIT` by default). */
  readonly freshWait?: number;
}

/** The longest a search waits for the catalog's latest changes to be indexed by words (ms). */
export const FRESH_WAIT = 3_000;

/** Which index found a hit: the one it ranks in, or both. */
export function matchedBy(hit: Pick<FusedHit, 'ranks'>): SearchMatchedBy {
  if (hit.ranks.vector === undefined) return 'words';
  return hit.ranks.text === undefined ? 'meaning' : 'both';
}

/**
 * Each index's own score and place for a hit (`SearchScores`): the fused rank, the words' place and score when they
 * found it, and its similarity (with its place in the nearest list when the vectors found it).
 */
export function scoresOf(hit: Pick<FusedHit, 'rank' | 'similarity' | 'ranks' | 'textScore'>): SearchScores {
  return {
    combined: hit.rank,
    ...(hit.ranks.text === undefined || hit.textScore === undefined ? {} : { words: { position: hit.ranks.text, score: hit.textScore } }),
    ...(hit.similarity === undefined ? {} : { meaning: { ...(hit.ranks.vector === undefined ? {} : { position: hit.ranks.vector }), similarity: hit.similarity } }),
  };
}

/** One vector space a search asks: its kinds, the table its vectors are in, and the query's vector there (none: words alone). */
interface SpaceAsk {
  readonly kinds: readonly IndexedKind[];
  readonly table: QualifiedName;
  readonly vector: readonly number[] | undefined;
}

/** Search over the store's vector and text indexes. */
export class IndexSearch implements Search {
  readonly #options: IndexSearchOptions;
  /** Query embeddings asked for lately, shared by searches of the same text (`#vector`). */
  readonly #queries = new QueryVectors();

  constructor(options: IndexSearchOptions) {
    this.#options = options;
  }

  /** The served space's name: rows and vectors are read under it (the env name until the embedders say). */
  #document(): QualifiedName {
    return this.#options.embedders.serving?.().document ?? this.#options.document;
  }

  async search(query: SearchQuery): Promise<SearchHit[]> {
    await this.#fresh();
    const { store, overfetch } = this.#options;
    const document = this.#document();
    const bySystem = query.systems !== undefined && query.systems !== 'all';
    const filtered = bySystem || query.keep !== undefined;
    const words: HybridQuery = {
      text: query.text, kinds: query.kinds, limit: filtered ? query.limit * overfetch : query.limit,
      ...(query.within === undefined ? {} : { within: query.within }), ...(query.prefix === undefined ? {} : { prefix: query.prefix }),
      ...(query.excludeKeys === undefined || query.excludeKeys.length === 0 ? {} : { excludeKeys: query.excludeKeys }),
      ...(query.match === undefined ? {} : { match: query.match }),
      ...(query.semanticOver === undefined ? {} : { semanticOver: query.semanticOver }),
    };
    const lists = await Promise.all((await this.#spaces(query)).map((ask) => this.#ask(ask, words, query)));
    // two spaces' lists, each fused on its own, merge by rank (a share of each list's best, so the two compare)
    const hits = lists.length === 1 ? (lists[0] ?? []) : lists.flat().sort((a, b) => b.rank - a.rank);
    const allowed = bySystem ? new Set<string>(query.systems) : undefined;
    const out: SearchHit[] = [];
    for (const hit of hits) {
      const row = await store.table('index').get({ embedder: document, kind: hit.kind, key: hit.key });
      if (row === undefined || (allowed !== undefined && (row.system === undefined || !allowed.has(row.system)))) { continue; }
      // an item with no vector yet has no measured meaning
      if (query.meaning === true && hit.similarity === undefined) { continue; }
      const found: SearchHit = {
        kind: hit.kind, key: hit.key, rank: hit.rank, ...(hit.similarity === undefined ? {} : { similarity: hit.similarity }),
        matched: matchedBy(hit), scores: scoresOf(hit), ...(row.parent === undefined ? {} : { parent: row.parent }), text: row.text,
      };
      if (query.keep !== undefined && !(await query.keep(found))) { continue; }
      out.push(found);
      if (out.length >= query.limit) { break; }
    }
    return out;
  }

  /** Wait for what the catalog just changed to be indexed by words, at most `freshWait` (then search what there is). */
  async #fresh(): Promise<void> {
    const { fresh, freshWait = FRESH_WAIT, log } = this.#options;
    if (fresh === undefined) { return; }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<'late'>((resolve) => { timer = setTimeout(() => { resolve('late'); }, freshWait); });
    try {
      if (await Promise.race([fresh().then(() => 'done' as const), late]) === 'late') { log.warn('index.search.fresh.slow', { wait: freshWait }); }
    } catch (error) {
      log.warn('index.search.fresh.failed', { error: messageOf(error) });
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The vector spaces the query asks, each with its kinds and the query's vector there: the text space (pictures too
   * when the image space is shared), and `image` items apart otherwise: in a second image space when there is one, by
   * their captions' words alone when there is none.
   */
  async #spaces(query: SearchQuery): Promise<SpaceAsk[]> {
    const { embedders } = this.#options;
    const document = this.#document();
    const semantic = query.match !== 'text';
    const lane = query.lane ?? 'chat-work';
    const space = embedders.images();
    // pictures are searched apart in a second space, and by their captions alone with no space (vectors left from one aren't asked)
    const apart = space === undefined || !space.shared;
    const textKinds = apart ? query.kinds.filter((kind) => kind !== 'image') : query.kinds;
    const imageKinds = apart ? query.kinds.filter((kind) => kind === 'image') : [];
    const asks: SpaceAsk[] = [];
    if (textKinds.length > 0) {
      const vector = !semantic ? undefined : query.image === undefined ? await this.#textVector(query.text, lane)
        : space?.shared === true ? await this.#vector(space.embedder, query.image, lane) : undefined;
      asks.push({ kinds: textKinds, table: document, vector });
    }
    if (imageKinds.length > 0) {
      const vector = semantic && space !== undefined ? await this.#imageSpaceVector(space, query, lane) : undefined;
      asks.push({ kinds: imageKinds, table: space?.embedder.name ?? document, vector });
    }
    return asks;
  }

  /** Search one space: by its vector and words, or by words alone (none when meaning is asked and there is no vector, or nothing to match). */
  async #ask(ask: SpaceAsk, words: HybridQuery, query: SearchQuery): Promise<FusedHit[]> {
    const inSpace: HybridQuery = { ...words, kinds: ask.kinds };
    if (ask.vector === undefined) {
      return query.meaning === true || query.text.trim() === '' ? [] : this.#options.hybrid.search(inSpace);
    }
    return this.#hybrid({ ...inSpace, vector: { embedder: ask.table, values: ask.vector } }, query.meaning === true || query.text.trim() === '' ? undefined : inSpace);
  }

  /** Search with the query's vector, or by words alone (when given) when the vectors can't be searched with it. */
  async #hybrid(withVector: HybridQuery, words: HybridQuery | undefined): Promise<FusedHit[]> {
    try {
      return await this.#options.hybrid.search(withVector);
    } catch (error) {
      this.#options.log.warn('index.search.vectors.failed', { embedder: withVector.vector?.embedder, error: messageOf(error) });
      return words === undefined ? [] : this.#options.hybrid.search(words);
    }
  }

  /** The text query's embedding by the query embedder, or undefined to search by words alone. */
  #textVector(text: string, lane: EmbedLane): Promise<number[] | undefined> {
    const active = this.#options.embedders.active();
    return active === undefined || text.trim() === '' ? Promise.resolve(undefined) : this.#vector(active.query, text, lane);
  }

  /** The query's vector in a second image space: the picture's, or the text's when the space shares it with text. */
  #imageSpaceVector(space: ImageSpace, query: SearchQuery, lane: EmbedLane): Promise<number[] | undefined> {
    if (query.image !== undefined) { return this.#vector(space.embedder, query.image, lane); }
    return space.crossModal && query.text.trim() !== '' ? this.#vector(space.embedder, query.text, lane) : Promise.resolve(undefined);
  }

  /**
   * An input's embedding by an embedder, or undefined (words alone) when it fails or takes longer than `embedWait`.
   * A text asked again while its embedding is on its way, or soon after, shares it (`QueryVectors`): one message's
   * searches (its suggestions, its memories) embed it once, and wait for it at most `embedWait` together, never one
   * wait after another. It is embedded in the lane of the search that asked first (`SearchQuery.lane`): a chat
   * message's ahead of other chat-time work, and both ahead of background work, in the hub and in the embedder.
   */
  async #vector(embedder: Embedder, input: EmbedInput, lane: EmbedLane): Promise<number[] | undefined> {
    const asked = typeof input === 'string' ? this.#queries.get(embedder.name, input) : undefined;
    const pending = asked ?? this.#embedding(embedder, input, lane);
    const wait = pending.deadline - performance.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<undefined>((resolve) => { timer = setTimeout(() => { resolve(undefined); }, Math.max(0, wait)); });
    try {
      const vector = await Promise.race([pending.vector, late]);
      // said once per embedding: a search sharing one that was slow already goes by words at once
      if (vector === undefined && !pending.slow) {
        pending.slow = true;
        this.#options.log.warn('index.search.embed.slow', { embedder: embedder.name, wait: this.#options.embedWait });
      }
      return vector;
    } catch (error) {
      if (asked === undefined) { this.#options.log.warn('index.search.embed.failed', { embedder: embedder.name, error: messageOf(error) }); }
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Start embedding an input for a search, kept for the searches that ask for the same text soon after. */
  #embedding(embedder: Embedder, input: EmbedInput, lane: EmbedLane): QueryVector {
    const vector = this.#options.batcher.embed(embedder.name, [input], lane, 'query').then((vectors) => vectors[0]);
    const pending: QueryVector = { vector, deadline: performance.now() + this.#options.embedWait, slow: false };
    if (typeof input === 'string') { this.#queries.keep(embedder.name, input, pending); }
    // a failed embedding is not kept: the next search asks again
    vector.catch(() => { if (typeof input === 'string') { this.#queries.drop(embedder.name, input, pending); } });
    return pending;
  }

}

/** A query's embedding on its way (or done), and the time past which a search stops waiting for it. */
interface QueryVector {
  readonly vector: Promise<number[] | undefined>;
  /** `performance.now()` past which a search goes by words alone: `embedWait` after it was first asked. */
  readonly deadline: number;
  /** A search already gave up waiting for it (and said so). */
  slow: boolean;
}

/** How long a query's embedding is kept for the searches that ask for the same text again, in ms. */
const QUERY_VECTOR_KEPT = 60_000;

/** The most query embeddings kept at once (the oldest go first). */
const QUERY_VECTORS_KEPT = 64;

/** Query embeddings by embedder and text, kept a short while (`QUERY_VECTOR_KEPT`) so one message is embedded once. */
class QueryVectors {
  readonly #kept = new Map<string, { readonly pending: QueryVector; readonly at: number }>();

  get(embedder: QualifiedName, text: string): QueryVector | undefined {
    const key = `${embedder}\n${text}`;
    const kept = this.#kept.get(key);
    if (kept === undefined) return undefined;
    if (performance.now() - kept.at > QUERY_VECTOR_KEPT) {
      this.#kept.delete(key);
      return undefined;
    }
    return kept.pending;
  }

  keep(embedder: QualifiedName, text: string, pending: QueryVector): void {
    const key = `${embedder}\n${text}`;
    this.#kept.delete(key);
    this.#kept.set(key, { pending, at: performance.now() });
    for (const old of this.#kept.keys()) {
      if (this.#kept.size <= QUERY_VECTORS_KEPT) break;
      this.#kept.delete(old);
    }
  }

  drop(embedder: QualifiedName, text: string, pending: QueryVector): void {
    const key = `${embedder}\n${text}`;
    if (this.#kept.get(key)?.pending === pending) this.#kept.delete(key);
  }
}
