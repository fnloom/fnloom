/**
 * `IndexSearch`'s query embedding: one message's searches (its suggestions, its memories) embed its text once, and a
 * slow embedder is waited for once, never once per search.
 */
import { QualifiedName } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { memoryLog } from '../testing.ts';
import type { HubStore } from '../store/index.ts';
import type { EmbedBatcher } from './batch.ts';
import type { Embedder, Embedders } from './index.ts';
import { IndexSearch } from './search.ts';

const QUERY = QualifiedName.parse('embedder/query');
const DOCUMENT = QualifiedName.parse('embedder/document');
const embedder = (name: QualifiedName): Embedder => ({ name, dimensions: 3, maxInput: 100, embed: () => Promise.resolve([]) });

/** A search whose embedder answers each text after `ms` (counting its calls), and whose index finds nothing. */
function rig(ms: number, wait: number, fails: () => boolean = () => false) {
  const asked: string[] = [];
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- search asks the batcher for embed alone
  const batcher = {
    embed: async (_name: QualifiedName, inputs: readonly unknown[]) => {
      asked.push(String(inputs[0]));
      if (fails()) throw new Error('down');
      await new Promise((resolve) => setTimeout(resolve, ms));
      return [[1, 0, 0]];
    },
  } as unknown as EmbedBatcher;
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- search reads the active pair and the image space alone
  const embedders = { active: () => ({ document: embedder(DOCUMENT), query: embedder(QUERY) }), images: () => undefined } as unknown as Embedders;
  const vectors: Array<readonly number[] | undefined> = [];
  const hybrid = { search: (query: { vector?: { values: readonly number[] } }) => { vectors.push(query.vector?.values); return Promise.resolve([]); } };
  const { log, records } = memoryLog();
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the index finds nothing, so no row is read
  const search = new IndexSearch({ store: {} as HubStore, hybrid, embedders, batcher, log, document: DOCUMENT, overfetch: 3, embedWait: wait });
  const ask = (text: string) => search.search({ text, kinds: ['fn'], limit: 5 });
  return { asked, vectors, records, ask };
}

describe('IndexSearch query embeddings', () => {
  it('embeds a text once for the searches that ask for it together or soon after', async () => {
    const { asked, vectors, ask } = rig(5, 1_000);
    await Promise.all([ask('plan my day'), ask('plan my day')]);
    await ask('plan my day');
    await ask('something else');
    expect(asked).toEqual(['plan my day', 'something else']);
    expect(vectors).toEqual([[1, 0, 0], [1, 0, 0], [1, 0, 0], [1, 0, 0]]);
  });

  it('waits for a slow embedding once: a later search of the same text goes by words at once, and says it was slow once', async () => {
    const { asked, vectors, records, ask } = rig(400, 50);
    const started = performance.now();
    await ask('plan my day');
    await ask('plan my day');
    const took = performance.now() - started;
    expect(took).toBeLessThan(200);
    expect(asked).toEqual(['plan my day']);
    expect(vectors).toEqual([undefined, undefined]);
    expect(records.filter((record) => record.msg === 'index.search.embed.slow')).toHaveLength(1);
  });

  it('asks again after an embedding failed', async () => {
    let fail = true;
    const { asked, vectors, ask } = rig(0, 1_000, () => fail);
    await ask('plan my day');
    fail = false;
    await ask('plan my day');
    expect(asked).toEqual(['plan my day', 'plan my day']);
    expect(vectors).toEqual([undefined, [1, 0, 0]]);
  });
});
