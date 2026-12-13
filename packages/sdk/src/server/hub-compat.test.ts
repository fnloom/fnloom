/**
 * What a system sends an older hub (`hub-compat.ts`): a hub without `refs` (0.12 and before) gets stored types without
 * their declared refs and indexes and types without `query`, in the manifest and in patches; and an install card's
 * contract that has them isn't sent, since such a hub drops them before it hashes the contract (`contractHash`) and
 * would refuse the card. A hub with the feature gets everything as it is.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { EVENTS_FEATURE, HUB_FEATURES, Manifest, REFS_FEATURE, type ApprovalPreview, type PreviewAnswer, type TypeDecl } from '@fnloom/core';
import { type } from '../declare.ts';
import { fn } from '../fn.ts';
import { g } from '../gin.ts';
import { contractHash, manifestOf } from '../manifest.ts';
import { system } from '../system.ts';
import { serve, type RunningSystem } from './index.ts';
import { contractNewerThanHub, manifestForHub, patchForHub, previewForHub } from './hub-compat.ts';
import { FakeHub } from './testing.ts';

const Board = type({
  description: 'A board.', shape: g.obj({ name: g.text() }), display: { label: 'Board', title: 'name' },
  records: { shape: 'table', owner: 'shared', search: { text: ['name'] } },
});
const Card = type({
  description: 'A card on a board.', shape: g.obj({ name: g.text(), board: g.text(), state: g.text() }), display: { label: 'Card', title: 'name' },
  records: { shape: 'table', owner: 'shared', search: { text: ['name'] }, refs: { board: { to: 'cards/Board', inverse: 'cards', onRemove: 'refuse' } }, indexes: ['state'] },
});
const PREVIEW: ApprovalPreview = { title: 'Install cards', parts: [{ type: 'text', text: 'Install it.' }], irreversible: false };

const cards = system('cards', { description: 'Cards on boards.' }).with({
  types: { Board, Card },
  fns: {
    install: fn({ description: 'Install a contract.', args: g.obj({}), returns: g.num(), approval: {}, examples: [{ args: {} }] }),
  },
});

/** What an older hub's schema leaves of a contract: no refs or indexes on its stored types, no `query` on its types. */
function asOlderHubParses(contract: Manifest): Manifest {
  return { ...contract, types: contract.types.map(({ query: _query, ...decl }) => {
    if (decl.records === undefined) return decl;
    const { refs: _refs, indexes: _indexes, ...records } = decl.records;
    return { ...decl, records };
  }) };
}

const NEW_HUB = [...HUB_FEATURES];
const QUERY: NonNullable<TypeDecl['query']> = { def: { name: 'cards' } };

describe('a manifest for a hub without refs', () => {
  it('leaves out refs, indexes and query; a hub with the feature gets them all', async () => {
    const manifest = await manifestOf(cards, { version: '1.0.0' });
    const queried: Manifest = { ...manifest, types: manifest.types.map((decl) => (decl.name === 'Board' ? { ...decl, query: QUERY } : decl)) };
    expect(manifestForHub(queried, NEW_HUB)).toBe(queried);
    const old = manifestForHub(queried, [EVENTS_FEATURE]);
    expect(old.types.find((decl) => decl.name === 'Card')?.records).toEqual({ shape: 'table', owner: 'shared', search: { text: ['name'], embed: false } });
    expect(old.types.find((decl) => decl.name === 'Board')).not.toHaveProperty('query');
    // what it sends parses as it was: nothing else is lost
    expect(Manifest.parse(old)).toEqual(asOlderHubParses(queried));
    // a manifest with none of them goes as it is
    const plain = manifestForHub(old, []);
    expect(plain.types).toBe(old.types);
  });

  it('leaves them out of a patch\'s types too', async () => {
    const [card] = (await manifestOf(cards, { version: '1.0.0' })).types.filter((decl) => decl.name === 'Card');
    if (card === undefined) throw new Error('no Card');
    const patch = { hash: 'h', upsert: { types: [card] }, remove: {} };
    expect(patchForHub(patch, NEW_HUB)).toBe(patch);
    expect(patchForHub(patch, undefined).upsert.types?.[0]?.records).not.toHaveProperty('refs');
    expect(patchForHub(patch, undefined).upsert.types?.[0]?.records).not.toHaveProperty('indexes');
  });
});

describe('an install card on a hub without refs', () => {
  it('would be refused there with its contract (the hub hashes what it keeps of it), so goes without it', async () => {
    const contract = await manifestOf(cards, { version: '1.0.0' });
    // the old-hub simulation: what the hub would hash is not what the card binds
    expect(await contractHash(asOlderHubParses(contract))).not.toBe(await contractHash(contract));
    const answer: PreviewAnswer = { preview: PREVIEW, contract };
    expect(contractNewerThanHub(contract, [EVENTS_FEATURE])).toBe(true);
    expect(previewForHub(answer, [EVENTS_FEATURE])).toEqual({ preview: PREVIEW });
    expect(previewForHub(answer, undefined)).toEqual({ preview: PREVIEW });
    // a hub that knows refs gets it, and hashes it as the card does
    expect(previewForHub(answer, NEW_HUB)).toBe(answer);
    // a contract without refs, indexes or query goes to the older hub too: it hashes the same there
    const plain = asOlderHubParses(contract);
    expect(contractNewerThanHub(plain, [EVENTS_FEATURE])).toBe(false);
    expect(previewForHub({ preview: PREVIEW, contract: plain }, [EVENTS_FEATURE])).toEqual({ preview: PREVIEW, contract: plain });
    // and so do events: a contract that emits goes without it to a hub from before events
    const emitting: Manifest = { ...plain, listens: ['hub/run.settled'] };
    expect(previewForHub({ preview: PREVIEW, contract: emitting }, [REFS_FEATURE])).toEqual({ preview: PREVIEW });
  });
});

describe('served to an older hub', () => {
  let running: RunningSystem<'cards'> | undefined;
  afterEach(async () => { await running?.stop(); running = undefined; });

  /** Serve cards to a fake hub, its install fn answering a card with its own contract. */
  async function start(hub: FakeHub): Promise<Manifest> {
    const contract = await manifestOf(cards, { version: '1.0.0' });
    running = await serve(cards, cards.implement({
      fns: {
        install: {
          run: (_args, ctx) => Promise.resolve(ctx.done(1)),
          preview: () => Promise.resolve({ preview: PREVIEW, contract }),
        },
      },
    }), { hub: 'ws://hub.test/link', state: 'unused', version: '1.0.0' }, hub.host());
    await running.ready();
    return contract;
  }

  it('sends a hub from 0.12 its types without refs or indexes, and the install card without its contract', async () => {
    const hub = new FakeHub({ refs: false });
    await start(hub);
    const card = hub.manifests.at(-1)?.types.find((decl) => decl.name === 'Card');
    expect(card?.records).toEqual({ shape: 'table', owner: 'shared', search: { text: ['name'], embed: false } });
    const run = hub.runInfo('cards/install');
    expect(await hub.preview({ run: run.id, user: run.user, fn: 'install', args: {} })).toEqual({ preview: PREVIEW });
  });

  it('sends a hub that knows refs everything, the card with its contract', async () => {
    const hub = new FakeHub();
    const contract = await start(hub);
    expect(hub.manifests.at(-1)?.types.find((decl) => decl.name === 'Card')?.records?.refs).toEqual({ board: { to: 'cards/Board', inverse: 'cards', onRemove: 'refuse' } });
    const run = hub.runInfo('cards/install');
    expect(await hub.preview({ run: run.id, user: run.user, fn: 'install', args: {} })).toEqual({ preview: PREVIEW, contract });
  });
});
