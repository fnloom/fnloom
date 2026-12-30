/**
 * The data module as the hub builds it (`create.ts`): its link slice saves, reads, lists, tables and removes records
 * as the system's own actor without a run, as the person of the system's own run with one, and refuses a run that
 * isn't the asking system's.
 */
import { peers } from '@ayepi/core';
import { ActorId, MAIN_INSTANCE, QualifiedName, RunId, SystemName, systemLinkSpec, type LinkSession, type Manifest } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { fake, rig } from '../api/testing/rig.ts';
import { StoreCatalog } from '../catalog/catalog.ts';
import { manifestFor, shop, systemRow } from '../catalog/fixtures.ts';
import { makeRun } from '../chat/testing.ts';
import { JwtSystemTokens } from '../link/tokens.ts';
import { memoryLog, RecordingBus } from '../testing.ts';
import { dataModule } from './create.ts';
import { RecordEvents } from '../events/records.ts';

/** Record events that write nothing: these tests are about records, not the events their changes make. */
class QuietRecordEvents extends RecordEvents {
  override write(): Promise<() => void> { return Promise.resolve(() => undefined); }
}

const NOTE = QualifiedName.parse('shop/Note');
const ADA = ActorId.parse('act_ada');
const SHOP_LINK: LinkSession = { system: SystemName.parse('shop'), instance: MAIN_INSTANCE, boot: 'b1' };
const OTHER_LINK: LinkSession = { system: SystemName.parse('other'), instance: MAIN_INSTANCE, boot: 'b2' };

/** A link plugin's handlers by endpoint, as the hub's link server mounts them (the plugin's own implementation). */
function handlersOf(linkPlugin: unknown): Record<string, (payload: unknown) => Promise<unknown>> {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the plugin's runtime, as `@ayepi/plugin`'s host reads it
  const runtime = linkPlugin as { __implement(ctx: unknown): { __bag: { handlers: Map<string, (payload: unknown) => Promise<unknown>> } } };
  return Object.fromEntries(runtime.__implement({}).__bag.handlers);
}

async function world() {
  const holder: { catalog?: StoreCatalog } = {};
  const r = await rig({
    catalog: {
      type: (name) => holder.catalog?.type(name) ?? Promise.resolve(undefined),
      entries: (section, filter) => holder.catalog?.entries(section, filter) ?? Promise.resolve([]),
      check: (system, type, value) => holder.catalog?.check(system, type, value) ?? Promise.resolve([]),
    },
    index: { indexer: { upsert: () => Promise.resolve(), remove: () => Promise.resolve() } },
    events: { records: new QuietRecordEvents({ service: () => fake('events.service') }) },
    resources: { uses: { record: () => Promise.resolve(0), dropHolder: () => Promise.resolve() } },
  });
  const catalog = new StoreCatalog({ store: r.store, bus: new RecordingBus(), log: memoryLog().log, clock: () => 1, describer: { describe: () => Promise.resolve({ problems: [] }) } });
  holder.catalog = catalog;
  const base = await manifestFor(shop);
  const manifest: Manifest = {
    ...base,
    types: [...base.types, {
      name: 'Note', description: 'A note.', display: { label: 'Note', title: 'title' }, methods: [],
      def: { name: 'obj', props: { title: { type: { name: 'text' } } } },
      records: { shape: 'table', owner: 'shared', search: { text: ['title'], embed: false } },
    }, {
      name: 'Diary', description: 'A diary entry, its writer\'s own.', display: { label: 'Diary', title: 'title' }, methods: [],
      def: { name: 'obj', props: { title: { type: { name: 'text' } } } },
      records: { shape: 'table', owner: 'person', search: { text: ['title'], embed: false } },
    }],
  };
  expect((await catalog.importManifest(manifest)).refused).toEqual([]);
  await r.store.table('systems').put(systemRow('shop', 'connected'));
  await r.store.table('actors').insert({ id: ADA, kind: 'user', name: 'Ada', about: '', email: 'ada@example.com', role: 'admin', createdAt: 1, disabled: false });
  const built = dataModule({ hub: r.hub, peers: peers(systemLinkSpec), hubActor: ActorId.parse('act_hub'), systemTokens: new JwtSystemTokens({ secret: 'x'.repeat(32), ttl: 60_000 }) });
  return { r, built, handlers: handlersOf(built.linkPlugins?.[0]) };
}

/** A loosely typed answer (a fn's result, a handler's) read as the shape the test expects of it. */
// eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- each test names the shape its call answers with
const shaped = <T>(value: unknown): T => value as T;
const DIARY = QualifiedName.parse('shop/Diary');
const BEN = ActorId.parse('act_ben');

const call = <D>(data: D, link: LinkSession = SHOP_LINK) => ({ data, link });

describe('the data module on the system link', () => {
  it('saves, reads, lists, tables and removes a record as the system itself', async () => {
    const { r, handlers, built } = await world();
    const saved = shaped<{ id: string }>(await handlers['saveRecord']?.(call({ type: NOTE, value: { title: 'Buy tea' } })));
    expect(saved).toMatchObject({ type: NOTE, title: 'Buy tea', version: 1, updatedBy: 'act_shop', updatedBySystem: 'shop' });
    await expect(handlers['record']?.(call({ type: NOTE, id: saved.id }))).resolves.toMatchObject({ record: { id: saved.id } });
    await expect(handlers['records']?.(call({ type: NOTE }))).resolves.toEqual({ items: [expect.objectContaining({ id: saved.id })] });
    const table = shaped<{ rows: unknown[][] }>(await handlers['recordTable']?.(call({ type: NOTE })));
    expect(table.rows).toEqual([['Buy tea', saved.id]]);
    await expect(handlers['removeRecord']?.(call({ type: NOTE, id: saved.id }))).resolves.toEqual({ removed: true });
    await expect(handlers['record']?.(call({ type: NOTE, id: saved.id }))).resolves.toEqual({});
    await expect(handlers['removeRecord']?.(call({ type: NOTE, id: saved.id }))).resolves.toEqual({ removed: false });
    // the service the module serves is the one the link answers from
    await expect(built.services.find({ type: NOTE }, { actor: ADA, access: await r.hub.access.scope(ADA) })).resolves.toEqual({ items: [] });
  });

  it('reads, saves and removes many records of a type in one call each, a refused save leaving the others done', async () => {
    const { handlers } = await world();
    const saved = shaped<{ results: Array<{ record?: { id: string; title: string; version: number }; refused?: { code: string; status?: number } }> }>(await handlers['recordsSave']?.(call({
      type: NOTE, items: [{ value: { title: 'Tea' } }, { value: { title: 7 } }, { value: { title: 'Cake' } }],
    })));
    expect(saved.results.map((result) => result.record?.title ?? result.refused?.code)).toEqual(['Tea', expect.any(String), 'Cake']);
    expect(saved.results[1]?.refused?.status).toBe(400);
    const [tea, , cake] = saved.results.map((result) => result.record);
    if (tea === undefined || cake === undefined) { throw new Error('not saved'); }
    // in the order asked, a gone id left out, an id asked twice once
    const read = shaped<{ records: Array<{ id: string }> }>(await handlers['recordsGet']?.(call({ type: NOTE, ids: [cake.id, 'rec_gone', tea.id, cake.id] })));
    expect(read.records.map((record) => record.id)).toEqual([cake.id, tea.id]);
    // a save over a record that moved on is refused with the single save's code
    const again = shaped<{ results: Array<{ record?: { version: number }; refused?: { code: string; status?: number } }> }>(await handlers['recordsSave']?.(call({
      type: NOTE, items: [{ id: tea.id, value: { title: 'Green tea' }, expect: 1 }, { id: cake.id, value: { title: 'Cheesecake' }, expect: 5 }],
    })));
    expect(again.results.map((result) => result.record?.version ?? result.refused?.code)).toEqual([2, 'RECORD_MOVED_ON']);
    expect(again.results[1]?.refused?.status).toBe(409);
    await expect(handlers['recordsRemove']?.(call({ type: NOTE, ids: [tea.id, 'rec_gone', tea.id] }))).resolves.toEqual({ removed: [tea.id] });
    await expect(handlers['recordsGet']?.(call({ type: NOTE, ids: [tea.id, cake.id] }))).resolves.toEqual({ records: [expect.objectContaining({ id: cake.id })] });
  });

  it('reads a person-owned type in a batch as the single read does for the run\'s person, and refuses another system\'s run', async () => {
    const { r, handlers, built } = await world();
    const member = async (actor: ActorId) => ({ actor, access: { ...(await r.hub.access.scope(actor)), admin: false } });
    const ada = await built.services.save({ type: DIARY, value: { title: 'Ada\'s' } }, await member(ADA));
    const run = RunId.parse('run_ben');
    await r.store.table('actors').insert({ id: BEN, kind: 'user', name: 'Ben', about: '', email: 'ben@example.com', role: 'member', createdAt: 1, disabled: false });
    await r.store.table('runs').insert(makeRun({ id: run, fn: QualifiedName.parse('shop/add'), turn: 'trn_2', actor: BEN, status: 'running' }));
    const ben = shaped<{ results: Array<{ record: { id: string } }> }>(await handlers['recordsSave']?.(call({ type: DIARY, items: [{ value: { title: 'Ben\'s' } }], run })));
    const benId = ben.results[0]?.record.id ?? '';
    const read = shaped<{ records: Array<{ id: string }> }>(await handlers['recordsGet']?.(call({ type: DIARY, ids: [ada.id, benId], run })));
    const single = await Promise.all([ada.id, benId].map(async (id) => shaped<{ record?: { id: string } }>(await handlers['record']?.(call({ type: DIARY, id, run }))).record?.id));
    expect(read.records.map((record) => record.id)).toEqual(single.filter((id) => id !== undefined));
    expect(read.records.map((record) => record.id)).toContain(benId);
    await expect(handlers['recordsGet']?.(call({ type: DIARY, ids: [benId], run }, OTHER_LINK))).rejects.toMatchObject({ status: 403 });
  });

  it('acts as the person of the system\'s own run (its actor, with no turn kept), and refuses another system\'s run', async () => {
    const { r, handlers } = await world();
    const run = RunId.parse('run_ada');
    await r.store.table('runs').insert(makeRun({ id: run, fn: QualifiedName.parse('shop/add'), turn: 'trn_1', actor: ADA, status: 'running' }));
    const saved = await handlers['saveRecord']?.(call({ type: NOTE, value: { title: 'For Ada' }, run }));
    expect(saved).toMatchObject({ updatedBy: ADA, updatedBySystem: 'shop', run });
    await expect(handlers['records']?.(call({ type: NOTE, run }, OTHER_LINK))).rejects.toMatchObject({ status: 403 });
  });
});

describe('the data service the module serves', () => {
  it('lists a search\'s records best first, paging over the ranked set', async () => {
    const { handlers } = await world();
    for (const title of ['Green tea', 'Black tea', 'Coffee']) await handlers['saveRecord']?.(call({ type: NOTE, value: { title } }));
    const found = shaped<{ items: Array<{ title: string }>; cursor?: string }>(await handlers['records']?.(call({ type: NOTE, search: 'tea', query: { limit: 1 } })));
    expect(found.items).toHaveLength(1);
    expect(found.items[0]?.title).toMatch(/tea$/);
    expect(found.cursor).toBe('1');
  });

  it('keeps a removed person-owned record\'s history to whoever wrote it', async () => {
    const { r, built } = await world();
    const member = async (actor: ActorId) => ({ actor, access: { ...(await r.hub.access.scope(actor)), admin: false } });
    const ada = await member(ADA);
    const saved = await built.services.save({ type: DIARY, value: { title: 'Dear diary' } }, ada);
    expect(await built.services.remove({ type: DIARY, id: saved.id }, ada)).toBe(true);
    expect((await built.services.versions({ type: DIARY, id: saved.id }, ada)).items.map((version) => version.change)).toEqual(['removed', 'created']);
    expect((await built.services.versions({ type: DIARY, id: saved.id }, await member(BEN))).items).toEqual([]);
  });
});
