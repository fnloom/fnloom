/**
 * The index module: embeddings from the embedding models of systems' providers (by default the ollama system's
 * EmbeddingGemma, 768 dimensions) and configured providers, batched through `@ayepi/work`; hybrid search (vectors + full text, merged by reciprocal rank); the
 * suggestions shown in the composer and added to messages; and sectioning resources by structure. Images (image
 * resources, and pictures context items show) go in an image vector space while one is set up (`Embedders.images`):
 * a second space with its own model, or the text space when its model shares it (`core/image-embeddings.ts`).
 *
 * Owner: the hub-systems lane. `SystemEmbedders` (`embedders.ts`), `StoreIndexer` (`indexer.ts`), `IndexSearch`
 * (`search.ts`) and `IndexSuggester` (`suggester.ts`) implement the interfaces below; `EmbedBatcher` (`batch.ts`)
 * batches embeds, and `Sectioning` (`sectioning.ts`) picks and runs sectioners (the hub's own are in `sectioners.ts`).
 * Systems that need embeddings ask through the hub link's `model` (modality `embed`), recorded like any model call.
 */
import type {
  ConvertedVersion, EmbedderAbilities, IndexEntry, EmbedImage, EmbedInput, EmbedTask, IndexSpace, FormKind, IndexedKind, IndexStatus, QualifiedName, ResourceLink, ResourceRoot, ResourceStat, ResourceUri, SearchHit, SectionDiff, SessionId, SystemName,
} from '@fnloom/core';
import type { AttributionShare, SemanticOver, Suggestion } from '@fnloom/core';
import type { EmbedLane } from './batch.ts';

/** An embed function: one vector per input (a text, or an image for one that embeds images), in order. */
export interface Embedder {
  readonly name: QualifiedName;
  readonly dimensions: number;
  readonly maxInput: number;
  /** What it embeds; text only when absent. */
  readonly abilities?: EmbedderAbilities;
  /**
   * One vector per input, in order; `lane` says who waits (a search is interactive, indexing background), `task` what
   * the text is (a stored `document`, the default, or a search `query`: the model's prefix for it is put first).
   */
  embed(inputs: readonly EmbedInput[], lane?: EmbedLane, task?: EmbedTask, shares?: ReadonlyArray<AttributionShare | undefined>): Promise<number[][]>;
  /** How many calls it runs at once (a pool's slots); one when absent. A caller may keep that many chunks going. */
  parallel?(): number;
}

/**
 * The image vector space in use: its embedder (whose name is its vector table), whether it is the text space
 * (`shared`: the embedder is the document embedder, so text search finds images and an image finds text), and whether
 * text can search it (`crossModal`: the embedder embeds a text query beside the images).
 */
export interface ImageSpace {
  readonly embedder: Embedder;
  readonly shared: boolean;
  readonly crossModal: boolean;
}

/** The embedders systems' providers offer, as they connect and go. */
export interface Embedders {
  get(name: QualifiedName): Embedder | undefined;
  /**
   * The pair the index uses: `document` embeds what is stored, `query` embeds what is searched for (same vector space,
   * different task prefix). Vectors live in the document embedder's table. Undefined until both are connected.
   */
  active(): { document: Embedder; query: Embedder } | undefined;
  /**
   * The space being built after the admin chose another document embedder (its pair and names), while both are
   * connected; search keeps reading `active()` until the indexer promotes it. Absent: nothing is being built.
   */
  building?(): ({ document: Embedder; query: Embedder; space: IndexSpace }) | undefined;
  /** The names of the space being built, connected or not. */
  buildingSpace?(): IndexSpace | undefined;
  /** The served space's names: rows and vectors live under its document embedder's name. */
  serving?(): IndexSpace;
  /** Serve the space being built from now on. */
  promote?(): Promise<void>;
  /** The image space, by the admin's setting (`resolveImageSpace`); undefined while images aren't indexed. */
  images(): ImageSpace | undefined;
  onChange(listener: () => void): () => void;
}

/** One item to index: what it is, its key within that kind, its text, and the system it belongs to. */
export interface IndexItem {
  readonly kind: IndexedKind;
  readonly key: string;
  readonly text: string;
  /** What is embedded when it isn't `text` (`IndexEntry.embedText`: a context item's question). */
  readonly embedText?: string;
  readonly system?: SystemName;
  /** The item this one is a part of (a `contextSection`'s, `contextContent`'s or `image`'s context item). */
  readonly parent?: string;
  /**
   * An `image` item's picture: `source` the resource URI whose bytes are embedded, or the http(s) URL a context item
   * shows; `version` the resource's, so a changed picture is embedded again.
   */
  readonly image?: { readonly source: string; readonly version?: string };
}

/**
 * When an upsert resolves: once the items' vectors are stored too (`wait`), or once their words are, with the vectors
 * made in the background (`background`: a person waiting on a write doesn't wait on a busy embedder; search finds the
 * items by words at once and by meaning soon after). `soon` resolves with the words too, and starts their embedding at
 * once rather than in a later catch-up (what a person or agent just saved: `catalog.changed`).
 */
export type VectorTiming = 'wait' | 'background' | 'soon';

/** Keeps the index current: fns, context, types, sections and messages, re-embedded only when their text changes. */
export interface Indexer {
  upsert(items: readonly IndexItem[], options?: { readonly vectors?: VectorTiming }): Promise<void>;
  remove(kind: IndexedKind, keys: readonly string[]): Promise<void>;
  /** Re-index everything a system contributes (after a manifest import). */
  reindexSystem(system: SystemName): Promise<void>;
  /** Re-section a resource; returns what changed by section key. */
  resource(uri: ResourceUri): Promise<SectionDiff | undefined>;
  /**
   * Read resources through `reader` from now on (the resources module's forms: the hub's own resources, and each
   * resource's primary form instead of its raw text). Returns the stop, after which the router's raw text is read again.
   */
  readWith(reader: IndexReader): () => void;
  /**
   * Screen rows before they are embedded from now on (`EmbedScreen`): the rows it withholds from an embedder are kept
   * by words alone (their index rows in that space and any vectors dropped; their full-text entries stay). Returns the
   * stop. The events module's: a personal event never reaches a cloud embedder unless the admin allows it.
   */
  screenWith?(screen: EmbedScreen): () => void;
  /**
   * Resolves once the fns, context and types the catalog changed before the call are in the full-text index (the
   * catalog lane has caught up; their vectors may still be on their way). Search waits on it, briefly, before reading.
   */
  fresh?(): Promise<void>;
  /** How far embedding has got: text items waiting for a vector (asked of the database), a catch-up running or retrying, the last failure. */
  status(): Promise<IndexStatus>;
}

/**
 * Which of some rows waiting for a vector may not be embedded by an embedder: their `compositeKey`s. Asked just before
 * each embedding, so a row copied into a space being built is screened against that space's embedder too.
 */
export type EmbedScreen = (rows: readonly IndexEntry[], embedder: Embedder) => Promise<ReadonlySet<string>>;

/** A resource's text in the form sectioning and the index read. */
export interface PrimaryText {
  readonly stat: ResourceStat;
  readonly links: ResourceLink[];
  readonly text: string;
  /** The form the text is of; the raw text when absent. */
  readonly form?: FormKind;
  /** The converted version the text is of, for sectioners that cut by structure (`hub/tables`). */
  readonly version?: ConvertedVersion;
}

/** Where the indexer reads resources from, when not straight from the router. */
export interface IndexReader {
  /** The system that serves a URI and its root's index policy, or undefined when nothing serves it. */
  route(uri: ResourceUri): { system: SystemName; index: ResourceRoot['index'] } | undefined;
  /** A resource's text in its primary form. Never spends on a model unless the hub is set to (`FNLOOM_DESCRIBE_ON_INDEX`). */
  primary(uri: ResourceUri, signal?: AbortSignal): Promise<PrimaryText>;
  /** An image resource's bytes and type, for the image space (undefined when it isn't an image or can't be read). */
  picture?(uri: ResourceUri, signal?: AbortSignal): Promise<{ readonly bytes: Uint8Array; readonly mime: string } | undefined>;
  /** A resource indexed before was cut again and some of its sections changed or went away. */
  sectioned(diff: SectionDiff): Promise<void>;
}

/** What a search asks for. */
export interface SearchQuery {
  readonly text: string;
  readonly kinds: readonly IndexedKind[];
  readonly limit: number;
  /** Only hits from these systems (all when undefined or `all`). */
  readonly systems?: readonly SystemName[] | 'all';
  /**
   * Only hits this keeps, checked before the limit is counted (more candidates are asked for, as with `systems`).
   * Used to keep to what the person asking may see (`access/hits.ts`).
   */
  readonly keep?: (hit: SearchHit) => boolean | Promise<boolean>;
  /** Only these items: the ones a filter in the database let through (build 5). */
  readonly within?: ReadonlyArray<{ readonly kind: IndexedKind; readonly key: string }>;
  /** Only items whose key starts with this, applied by the database (no extra candidates needed). */
  readonly prefix?: string;
  /** Never items with these keys, of any kind, applied by the database (no extra candidates needed). */
  readonly excludeKeys?: readonly string[];
  /** Words, meaning, or both (the default). */
  readonly match?: 'text' | 'semantic' | 'hybrid';
  /**
   * What meaning compares the query with for context items: their `embedding` (of the question; the default) or their
   * `contentEmbedding` (the `contextContent` rows, found as their items).
   */
  readonly semanticOver?: SemanticOver;
  /**
   * Search by a picture: it is embedded in the image space and compared with the images there (and with the text too
   * when the space is shared). Nothing is found by meaning without an image space. `text` may still add words.
   */
  readonly image?: EmbedImage;
  /**
   * Only hits with a `similarity` of meaning: none at all when the query can't be embedded in time or its vector
   * searched, and none without a vector, instead of hits ranked by words alone (whose `rank` only says where they
   * came, so the first always reads 1). For what must judge fit, like suggestions.
   */
  readonly meaning?: boolean;
  /**
   * Who waits for the query's embedding (`EmbedLane`): `chat` for a person's chat message (its suggestions and memory
   * search), `background` for context background jobs, `chat-work` (the default) for everything else a person or agent
   * waits on while a turn runs.
   */
  readonly lane?: EmbedLane;
}

/** Hybrid search. Falls back to words alone while no embedder is connected. */
export interface Search {
  search(query: SearchQuery): Promise<SearchHit[]>;
}

/** Suggestions: fns and context that fit a message, from its embedding, limited to what the session allows. */
export interface Suggester {
  suggest(input: { session: SessionId; text: string; limit: number }): Promise<Suggestion[]>;
  /**
   * Every candidate the index finds for a message, best first, up to `pool`: those the session may be offered, and
   * those a rule hides (another system, unavailable, not to be suggested), so what was left out can be told too.
   */
  consider(input: { session: SessionId; text: string; pool: number }): Promise<Considered>;
}

/** What `Suggester.consider` found: the offerable candidates and the hidden ones, each best first. */
export interface Considered {
  readonly offered: Suggestion[];
  readonly hidden: Array<Pick<Suggestion, 'kind' | 'name' | 'score'>>;
}
