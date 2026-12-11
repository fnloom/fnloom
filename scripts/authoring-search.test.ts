/**
 * Finding how to make a system: a chat agent asked to create a system and connect it searches context in plain words,
 * and must find fs's start item for writing one (`fs/system-authoring`) near the top, even on a hub with no embedder,
 * where context is found by its words alone. Every system of this repository is imported with its context folder, so
 * the other guides compete as they do on a real hub.
 */
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ActorId, QualifiedName } from '@fnloom/core';
import { hub, isSystemContract } from '@fnloom/sdk';
import { readContextFolder } from '@fnloom/sdk/server';
import { describe, expect, it, vi } from 'vitest';
import { openScope } from '../packages/hub/src/access/index.ts';
import { withHubContext } from '../packages/hub/src/boot/hub-context.ts';
import { StoreCatalog } from '../packages/hub/src/catalog/catalog.ts';
import { manifestFor, systemRow } from '../packages/hub/src/catalog/fixtures.ts';
import { CatalogFnViews } from '../packages/hub/src/contextor/views.ts';
import { StoreFnSearch } from '../packages/hub/src/fns/search.ts';
import { EmbedBatcher } from '../packages/hub/src/index/batch.ts';
import { contextSectionItems } from '../packages/hub/src/index/context-sections.ts';
import { contextText, fnText } from '../packages/hub/src/index/indexer.ts';
import { IndexSearch } from '../packages/hub/src/index/search.ts';
import type { Embedder, Embedders, IndexItem } from '../packages/hub/src/index/index.ts';
import { HybridSearch } from '../packages/hub/src/store/hybrid.ts';
import { memoryLog, RecordingBus, testStore } from '../packages/hub/src/testing.ts';

const systems = join(import.meta.dirname, '..', 'systems');
const DOCUMENT = QualifiedName.parse('vectors/document');
const START = 'fs/system-authoring';
const ME = ActorId.parse('act_me');

/** An embedder that knows no meaning: every text is the same point, so only words rank. */
class FlatEmbedder implements Embedder {
  readonly maxInput = 1_000;
  readonly dimensions = 2;
  readonly name = DOCUMENT;
  embed(texts: readonly string[]): Promise<number[][]> { return Promise.resolve(texts.map(() => [1, 0])); }
}
class FlatEmbedders implements Embedders {
  readonly #one = new FlatEmbedder();
  get(): Embedder { return this.#one; }
  active(): { document: Embedder; query: Embedder } { return { document: this.#one, query: this.#one }; }
  images(): undefined { return undefined; }
  onChange(): () => void { return () => undefined; }
}

vi.setConfig({ testTimeout: 60_000 });

/** The hub and every system of this repository, each with its context folder, imported and indexed by words. */
async function rig() {
  const store = await testStore({ dimensions: { [DOCUMENT]: 2 } });
  const { log } = memoryLog();
  const catalog = new StoreCatalog({ store, bus: new RecordingBus(), log, clock: () => 5, describer: { describe: () => Promise.resolve({ problems: ['no kinds'] }) } });
  await catalog.importManifest(await withHubContext(await manifestFor(hub)));
  const folders = readdirSync(systems, { withFileTypes: true }).filter((entry) => entry.isDirectory() && existsSync(join(systems, entry.name, 'shared', 'index.ts')));
  for (const folder of folders) {
    const loaded: unknown = await import(pathToFileURL(join(systems, folder.name, 'shared', 'index.ts')).href);
    const contracts = typeof loaded === 'object' && loaded !== null ? Object.values(loaded).filter(isSystemContract) : [];
    for (const contract of contracts) {
      if (contract.name !== folder.name) continue;
      await store.table('systems').put(systemRow(contract.name, 'connected'));
      const manifest = await manifestFor(contract);
      const files = (await readContextFolder(join(systems, folder.name, 'context'))).files;
      const declared = new Set(manifest.context.map((decl) => decl.name));
      await catalog.importManifest({ ...manifest, context: [...manifest.context, ...files.map((file) => file.decl).filter((decl) => !declared.has(decl.name))] });
    }
  }
  const items: IndexItem[] = [
    ...(await catalog.fns({})).map((f) => ({ kind: 'fn' as const, key: f.name, text: fnText(f.name, f.decl), system: f.system })),
    ...(await catalog.entries('context')).map((c) => ({ kind: 'context' as const, key: c.name, text: contextText(c.name, c.decl), system: c.system })),
  ].flatMap((item) => [item, ...contextSectionItems(item)]);
  for (const item of items) {
    await store.table('index').put({ embedder: DOCUMENT, kind: item.kind, key: item.key, text: item.text, hash: item.text, vectorHash: item.text, updatedAt: 1, ...(item.system === undefined ? {} : { system: item.system }), ...(item.parent === undefined ? {} : { parent: item.parent }) });
  }
  await store.text.upsert(items.map((item) => ({ kind: item.kind, key: item.key, text: item.text })));
  const embedders = new FlatEmbedders();
  const batcher = new EmbedBatcher({ embedders, log, size: 8, wait: 1, poll: 2, concurrency: { chat: 1, 'chat-work': 1, background: 1 } });
  const hybrid = new HybridSearch({ vectors: store.vectors, text: store.text }, { FNLOOM_SEARCH_RRF_K: 60, FNLOOM_SEARCH_DEPTH: 4 });
  const index = new IndexSearch({ store, hybrid, embedders, batcher, log, document: DOCUMENT, overfetch: 3, embedWait: 1_000 });
  const views = new CatalogFnViews(catalog);
  const search = new StoreFnSearch({
    store: () => store, catalog: () => catalog, search: () => index, views: () => views,
    access: () => ({ sharing: () => Promise.resolve({ owner: ActorId.parse('act_hub'), visibility: 'public', with: [] }) }),
    tuning: { FNLOOM_FN_SEARCH_LIMIT: 20, FNLOOM_FN_SEARCH_CANDIDATES: 100, FNLOOM_FN_SEARCH_NICHE_WEIGHT: 0.5 },
  });
  return { search, stop: () => batcher.stop() };
}

describe('searching context for how to make a system', () => {
  // the ways a person asks for one; each must find the start item among the first few hits, by words alone
  const ASKS = [
    'create a system',
    'create a new system and connect it',
    'make a new system with one fn',
    'build and install a system',
    'connect a new system to the hub',
    'how do I write a new system',
    'add a system of my own',
  ];

  it('finds the start item for writing a system near the top for plain requests', async () => {
    const { search, stop } = await rig();
    try {
      for (const text of ASKS) {
        const page = await search.search({ text, items: ['context'], match: 'text', limit: 10 }, { actor: ME, access: openScope(ME) });
        const names = page.items.map((hit) => hit.name);
        expect(names.slice(0, 3), text).toContain(START);
      }
    } finally {
      await stop();
    }
  });
});
