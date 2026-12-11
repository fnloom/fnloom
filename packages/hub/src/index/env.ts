/**
 * The index's tunables, as an `@ayepi/env` slice (the embedder names, batch size and suggestion count are
 * in boot's `modelEnv`; vector dimensions come from the embedder's declaration). Durations are milliseconds.
 */
import { env } from '@ayepi/env';
import { z } from 'zod';
import { MAX_PICTURE_BYTES } from './indexer.ts';
import { DEFAULT_SECTION_SHAPE } from './section-shape.ts';

export const indexEnv = env({
  FNLOOM_EMBED_WAIT: z.number().int().min(0).default(15).describe('How long an embed batch waits for more texts after its first before it is sent.'),
  FNLOOM_EMBED_POLL: z.number().int().min(1).default(10).describe('How often the embed queues look for new texts.'),
  FNLOOM_EMBED_INTERACTIVE: z.number().int().min(1).default(2).describe('How many embed batches for people and agents waiting now run at once, in each of the two chat lanes: a chat message\'s query (its suggestions and memories), and other embedding while a turn runs (searches, fns).'),
  FNLOOM_EMBED_BACKGROUND: z.number().int().min(1).default(4).describe('How many embed batches for indexing and systems are handed to the embedders at once; each embedder pool runs them within its instances limits, work for people first.'),
  FNLOOM_EMBED_BACKGROUND_CHUNK: z.number().int().min(1).default(8).describe('The most texts one background embed call (indexing, re-embedding, systems) sends to an embedding instance. Ollama and cloud providers answer calls in the order they came, so a chat message\'s query waits at most behind this many background texts per call there: small keeps chat quick, bigger indexes a little faster.'),
  FNLOOM_EMBED_BACKGROUND_IN_FLIGHT: z.number().int().min(1).default(1).describe('How many background embed calls one embedding instance runs at once (within its concurrency). 1: a chat message\'s query waits behind one background chunk at most; raise it for a provider that serves calls in parallel, to index faster.'),
  FNLOOM_EMBED_POOL_CONCURRENCY: z.number().int().min(1).default(2).describe('How many embed calls one embedding instance takes at once when its model declaration does not say (a query may run one more beside them).'),
  FNLOOM_EMBED_POOL_BACKOFF: z.number().int().min(1).default(2_000).describe('How long an embedding instance whose call failed is left out before it is tried again with a small batch; the wait doubles after each failure.'),
  FNLOOM_EMBED_POOL_BACKOFF_MOST: z.number().int().min(1).default(60_000).describe('The longest an embedding instance that keeps failing is left out.'),
  FNLOOM_EMBED_POOL_ATTEMPTS: z.number().int().min(1).default(3).describe('How many times one input may fail (on any instances) before its embedding is given up; the index tries again later on its own.'),
  FNLOOM_INDEX_MAX_TEXT: z.number().int().min(100).default(4_000).describe('The most characters of a section, fn or context that are embedded.'),
  FNLOOM_SEARCH_OVERFETCH: z.number().int().min(1).default(3).describe('How many extra candidates search asks for when it filters by system.'),
  FNLOOM_SEARCH_EMBED_WAIT: z.number().int().min(0).default(1_500).describe('The longest search waits for its query\'s embedding before it searches by words alone (a chat message\'s suggestions and memories then come with nothing found by meaning). A chat message\'s query goes ahead of all other embedding work in the hub, and background work reaches each embedder in small chunks (FNLOOM_EMBED_BACKGROUND_CHUNK), so it seldom waits long.'),
  FNLOOM_INDEX_EMBED_BATCH: z.number().int().min(1).default(16).describe('How many index rows are embedded and saved together in a catch-up (at most FNLOOM_EMBED_BATCH, so a chunk is one embed call); each chunk is saved as it lands, so a failure loses at most one, and a failure halves the next chunks until a catch-up gets through. Small enough that a busy embedder answers one within its timeout.'),
  FNLOOM_INDEX_RETRY: z.number().int().min(1).default(5_000).describe('How long after a failed embedding the index first tries again; the wait doubles after each failure.'),
  FNLOOM_INDEX_RETRY_MOST: z.number().int().min(1).default(300_000).describe('The longest the index waits before trying a failed embedding again.'),
  FNLOOM_INDEX_IMAGE_MAX: z.number().int().min(1).default(MAX_PICTURE_BYTES).describe('The most bytes of a picture the image space embeds; a larger one is indexed by its caption alone.'),
  FNLOOM_SECTION_MIN_CHARS: z.number().int().min(0).max(20_000).default(DEFAULT_SECTION_SHAPE.minChars).describe('Sections of a resource with less real content than this many characters (headings and spaces not counted) are merged into a neighbour, so no section is just a title or a scrap; a heading with nothing under it always joins what follows it. 0 merges only sections with nothing in them.'),
  FNLOOM_SECTION_MAX_CHARS: z.number().int().min(200).max(200_000).default(DEFAULT_SECTION_SHAPE.maxChars).describe('Merging never makes a section longer than this many characters, and a longer markdown section is split on paragraphs, each piece keeping its headings.'),
  FNLOOM_INDEX_CRAWL_MAX: z.number().int().min(1).default(20_000).describe('The most resources one crawl of a root (on connect, for roots that index everything) looks at.'),
});

/** The parsed index tunables. */
export type IndexTuning = ReturnType<typeof indexEnv.parse>;
