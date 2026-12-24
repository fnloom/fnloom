import { openScope, type AccessScope } from '../access/index.ts';
import { fn, hub, type AnyFnRef } from '@fnloom/sdk';
import { InstanceName, QualifiedName, ResourceUri, SystemName, type ActorId, type Json, type SessionInstances, type Turn } from '@fnloom/core';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { RunInput } from '../execution/index.ts';
import { ALICE, executionRig, SESSION, type ExecutionRig } from '../execution/testing.ts';
import { chatInstanceReads } from './chat-instances.ts';
import { registerResourceFns, type ReachScope } from './fns.ts';
import { HubImageQuestions } from './images.ts';
import type { ResourceServices } from './index.ts';
import { ContextInsight } from '../context-insight/index.ts';
import { LedgerSpend } from '../execution/spend.ts';
import { memoryLog, RecordingBus } from '../testing.ts';
import { bytes, madePdf, resourcesRig, routedRoot, statOf } from './testing.ts';
import { fake } from '../api/testing/rig.ts';
import { seeing } from '../access/testing.ts';

/** A matcher for text containing `text`. */
const containing = (text: string): unknown => expect.stringContaining(text);

/** The resource fns this module implements. */
const NAMES = [
  'resource_list', 'resource_read', 'ctx_get', 'resource_outline', 'resource_send', 'image_read', 'resource_convert', 'resource_import', 'resource_rename',
  'resource_delete', 'ctx_from_resource', 'remember', 'forget',
] as const satisfies ReadonlyArray<keyof typeof hub.fns>;

let rig: ExecutionRig | undefined;
afterEach(async () => { await rig?.module.stop(); rig = undefined; });

/** Put a hub fn in the rig's catalog with the contract's args and result. */
function addHubFn(r: ExecutionRig, ref: AnyFnRef): void {
  r.catalog.add('hub', ref.name.slice('hub/'.length), fn({ description: ref.name, args: ref.args, returns: ref.returns, tags: ['read'] }));
}

/** The rig, its fns registered; while `scope` gives one, every run's caller acts as a hub MCP with that scope. */
async function started(scope: () => ReachScope | undefined = () => undefined, access: (actor: ActorId) => AccessScope = openScope, instances?: SessionInstances) {
  const r = await executionRig();
  rig = r;
  // with a chat's instance choice: reads keep to it, each `file://<instance>/` served by that instance of fs
  const inChat = instances === undefined ? {} : {
    inChat: chatInstanceReads({ store: () => r.store, roots: () => ['main', 'laptop', 'sandbox'].map((name) => routedRoot(SystemName.parse('fs'), name)) }),
  };
  // sections as written (one per heading): tiny documents here test the fns, not shaping
  const resources = await resourcesRig({ sectionShape: { minChars: 0, maxChars: 100_000 }, ...inChat });
  const services: ResourceServices = {
    library: resources.library, uses: resources.uses, forms: resources.forms, reader: resources.reader, context: resources.context, questions: resources.questions,
    owners: resources.owners, sweep: resources.sweep, folders: resources.folders, sources: fake<ResourceServices['sources']>('sources'), groupDeletion: fake<ResourceServices['groupDeletion']>('groupDeletion'),
    content: { parts: () => Promise.resolve([{ type: 'text', content: 'the text', name: 'a.md' }]) },
    images: new HubImageQuestions({ forms: resources.forms, content: resources.content, models: resources.models }),
    // the Context page's views: not what these tests are about
    insight: new ContextInsight({
      store: r.store, clock: () => 0, log: memoryLog().log, bus: new RecordingBus(), days: 14, spend: () => new LedgerSpend(r.store), owners: () => resources.owners,
      catalog: () => ({ context: () => Promise.resolve(undefined) }), decider: () => ({ model: () => Promise.resolve({ problem: 'none' }), ask: () => Promise.reject(new Error('none')) }),
      search: () => ({ search: () => Promise.resolve({ items: [] }) }), access: (actor) => Promise.resolve(access(actor)), llm: () => ({ chat: () => Promise.reject(new Error('none')) }),
      explainModel: () => Promise.resolve(undefined),
    }),
  };
  for (const name of NAMES) { addHubFn(r, hub.fns[name]); }
  registerResourceFns(r.module.hubFns, { resources: () => services, store: () => r.store, llm: () => ({ models: () => Promise.resolve([]) }), mcpScope: () => Promise.resolve(scope()), access: (actor) => Promise.resolve(access(actor)) });
  await r.session(instances === undefined ? {} : { instances });
  await r.module.start();
  return { r, resources, turn: await r.turn({ session: SESSION, text: 'hello' }) };
}

async function call(r: ExecutionRig, turn: Turn, name: (typeof NAMES)[number], args: Json) {
  const input: RunInput = { fn: QualifiedName.parse(`hub/${name}`), args, turn: turn.id, session: SESSION, key: `${name}:${JSON.stringify(args)}`, actor: ALICE, caller: ALICE, priority: 'interactive', background: false, handlers: [] };
  return (await r.module.runs.start(input)).settled;
}

describe('the resource hub fns', () => {
  it('registers every resource and context fn of the hub contract', async () => {
    const { r } = await started();
    for (const name of NAMES) { expect(r.module.hubFns.has(QualifiedName.parse(`hub/${name}`)), name).toBe(true); }
  });

  it('reads, outlines and sends a resource as the run\'s person, with results that fit the contract', async () => {
    const { r, resources, turn } = await started();
    const uri = ResourceUri.parse('file://main/guide.md');
    resources.raw.serve({ stat: statOf(uri, { format: 'markdown' }), bytes: bytes('# One\nfirst\n# Two\nsecond\n') });
    const read = await call(r, turn, 'resource_read', { uri, maxChars: 8 });
    expect(read).toMatchObject({ status: 'done', result: { uri, form: 'raw', text: '# One\nfi', truncated: true } });
    const outline = await call(r, turn, 'resource_outline', { uri });
    expect(outline.status === 'done' ? outline.result : outline).toMatchObject([{ key: 'One' }, { key: 'Two' }]);
    expect(await call(r, turn, 'resource_send', { uri })).toEqual({ status: 'done', result: { parts: [{ type: 'text', name: 'a.md', chars: 8 }] } });
    const listed = await call(r, turn, 'resource_list', { group: 'type' });
    expect(listed).toMatchObject({ status: 'done', result: { items: [{ uri }], facets: [{ value: 'document', count: 1 }] } });
  });

  it('refuses reading, outlining, converting and asking about a resource on an instance the chat turned off', async () => {
    const { r, resources, turn } = await started(undefined, undefined, { [SystemName.parse('fs')]: [InstanceName.parse('sandbox')] });
    const off = ResourceUri.parse('file://laptop/guide.md');
    const on = ResourceUri.parse('file://sandbox/guide.md');
    for (const uri of [off, on]) resources.raw.serve({ stat: statOf(uri, { format: 'markdown' }), bytes: bytes('# One\nfirst\n') });
    const refused = { status: 'failed', error: { message: containing('fs laptop, which is turned off in this chat') } };
    expect(await call(r, turn, 'resource_read', { uri: off })).toMatchObject(refused);
    expect(await call(r, turn, 'resource_outline', { uri: off })).toMatchObject(refused);
    expect(await call(r, turn, 'resource_convert', { uri: off, kind: 'markdown' })).toMatchObject(refused);
    expect(await call(r, turn, 'image_read', { image: off, question: 'what?' })).toMatchObject(refused);
    expect(await call(r, turn, 'ctx_from_resource', { uri: off })).toMatchObject(refused);
    expect(await call(r, turn, 'resource_read', { uri: on })).toMatchObject({ status: 'done', result: { text: '# One\nfirst\n' } });
  });

  it('remembers in the run\'s session, makes context from a resource, and forgets', async () => {
    const { r, resources, turn } = await started();
    const uri = ResourceUri.parse('file://main/guide.md');
    resources.raw.serve({ stat: statOf(uri, { format: 'markdown' }), bytes: bytes('# One\nfirst\n') });
    const remembered = await call(r, turn, 'remember', { text: 'Use tabs here.' });
    expect(remembered.status).toBe('done');
    const { name } = z.object({ name: QualifiedName }).parse(remembered.status === 'done' ? remembered.result : {});
    expect((await resources.store.table('context').get(name))?.origin).toMatchObject({ scope: { to: 'session', session: SESSION } });
    expect(await call(r, turn, 'ctx_get', { name })).toMatchObject({ status: 'done', result: { text: 'Use tabs here.' } });
    expect(await call(r, turn, 'forget', { name })).toEqual({ status: 'done', result: { ok: true } });
    expect(await call(r, turn, 'ctx_from_resource', { uri })).toMatchObject({ status: 'done', result: { links: 2 } });
  });

  it('refuses bad args before running the operation', async () => {
    const { r, turn } = await started();
    const settled = await call(r, turn, 'resource_read', { uri: 'not a uri' });
    expect(settled.status).not.toBe('done');
  });
});

describe('asking about an image (hub/image_read)', () => {
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 40, 0, 0, 0, 30]);

  it('resolves the id to the image and answers with the vision model, as the person who runs it', async () => {
    const { r, resources, turn } = await started();
    const uri = ResourceUri.parse('file://main/sign.png');
    resources.raw.serve({ stat: statOf(uri, { format: 'image', mime: 'image/png' }), bytes: PNG });
    const asked = await call(r, turn, 'image_read', { image: uri, question: 'What does it say?' });
    expect(asked).toEqual({ status: 'done', result: { image: { id: uri, name: 'sign.png' }, answer: 'answer about sign.png: What does it say?', model: 'test/vision' } });
    expect(resources.models.asked).toMatchObject([{ question: 'What does it say?', name: 'sign.png', who: { actor: ALICE } }]);
  });

  it('asks about a page of a pdf whose pages are pictures (a scan), one page or the first few', async () => {
    const { r, resources, turn } = await started();
    const uri = ResourceUri.parse('file://main/scan.pdf');
    const page = { kind: 'bitmap', width: 2, height: 2, channels: 1, samples: new Uint8Array([0, 255, 255, 0]) } as const;
    resources.raw.serve({ stat: statOf(uri, { format: 'pdf', mime: 'application/pdf' }), bytes: madePdf([page, page]) });
    const one = await call(r, turn, 'image_read', { image: uri, page: 2, question: 'What is it?' });
    expect(one).toEqual({ status: 'done', result: { image: { id: uri, name: 'scan.pdf, page 2' }, answer: 'answer about scan.pdf, page 2: What is it?', model: 'test/vision' } });
    const all = await call(r, turn, 'image_read', { image: uri, question: 'What is it?' });
    expect(all).toMatchObject({ status: 'done', result: { answer: 'Page 1: answer about scan.pdf, page 1: What is it?\n\nPage 2: answer about scan.pdf, page 2: What is it?' } });
    const past = await call(r, turn, 'image_read', { image: uri, page: 3, question: 'What is it?' });
    expect(past.status).not.toBe('done');
    expect(JSON.stringify(past)).toContain('it has 2 pages');
  });

  it('refuses an id that is not an image, one it cannot reach, and any call while no image model is set up', async () => {
    const mcp: { scope?: ReachScope } = {};
    const { r, resources, turn } = await started(() => mcp.scope);
    const doc = ResourceUri.parse('file://main/notes.md');
    const image = ResourceUri.parse('file://main/private/sign.png');
    resources.raw.serve({ stat: statOf(doc, { format: 'markdown' }), bytes: bytes('# Notes\n') });
    resources.raw.serve({ stat: statOf(image, { format: 'image', mime: 'image/png' }), bytes: PNG });
    const notImage = await call(r, turn, 'image_read', { image: doc, question: 'What is it?' });
    expect(notImage.status).not.toBe('done');
    expect(JSON.stringify(notImage)).toContain('not an image');
    expect((await call(r, turn, 'image_read', { image: 'file://main/gone.png', question: 'What is it?' })).status).not.toBe('done');
    expect((await call(r, turn, 'image_read', { image, question: '' })).status).not.toBe('done');
    mcp.scope = { context: new Set(), allowsResource: (uri) => !uri.startsWith('file://main/private') };
    expect((await call(r, turn, 'image_read', { image, question: 'What is it?' })).status).not.toBe('done');
    delete mcp.scope;
    resources.models.off.add('description');
    const off = await call(r, turn, 'image_read', { image, question: 'What is it, again?' });
    expect(off.status).not.toBe('done');
    expect(JSON.stringify(off)).toContain('no image model is set up');
    expect(resources.models.asked.filter((a) => a.name === 'sign.png')).toHaveLength(1);
  });
});

describe('context made from a resource', () => {
  it('reads as missing once its resource is under a root the person may not see', async () => {
    const uri = ResourceUri.parse('file://main/private/plan.md');
    const hide = { private: false };
    const sees = (at: string): boolean => !(hide.private && at.startsWith('file://main/private'));
    const { r, resources, turn } = await started(undefined, (actor) => ({
      ...openScope(actor), ...seeing(sees), seesContext: (record) => record.origin?.type !== 'resource' || sees(record.origin.uri),
    }));
    resources.raw.serve({ stat: statOf(uri, { format: 'markdown' }), bytes: bytes('# Plan\nsecret plan\n') });
    const made = await call(r, turn, 'ctx_from_resource', { uri });
    const { created } = z.object({ created: z.array(QualifiedName) }).parse(made.status === 'done' ? made.result : {});
    const name = created[0];
    if (name === undefined) throw new Error('no context made');
    // the run reads records from the hub store; this rig keeps the resource module's apart
    for (const made of created) { const record = await resources.store.table('context').get(made); if (record !== undefined) await r.store.table('context').insert(record); }
    expect(await call(r, turn, 'ctx_get', { name })).toMatchObject({ status: 'done' });
    hide.private = true;
    const hidden = await call(r, turn, 'ctx_get', { name });
    expect(hidden.status).not.toBe('done');
    expect(JSON.stringify(hidden)).not.toContain('secret plan');
  });
});

describe('through a hub MCP', () => {
  it('keeps to its rules: a resource outside them or context it does not expose reads as missing, and listings leave them out', async () => {
    const open = ResourceUri.parse('file://main/guide.md');
    const hidden = ResourceUri.parse('file://main/private/keys.md');
    const mcp: { scope?: ReachScope } = {};
    const { r, resources, turn } = await started(() => mcp.scope);
    resources.raw.serve({ stat: statOf(open, { format: 'markdown' }), bytes: bytes('# Open\n') });
    resources.raw.serve({ stat: statOf(hidden, { format: 'markdown' }), bytes: bytes('# Secret\n') });
    // the person reads both outside the MCP, so the library knows them
    expect(await call(r, turn, 'resource_read', { uri: open })).toMatchObject({ status: 'done' });
    expect(await call(r, turn, 'resource_read', { uri: hidden })).toMatchObject({ status: 'done' });
    mcp.scope = { context: new Set(), allowsResource: (uri) => !uri.startsWith('file://main/private') };
    for (const name of ['resource_read', 'resource_outline', 'resource_send', 'ctx_from_resource'] as const) {
      const settled = await call(r, turn, name, { uri: hidden });
      expect(settled.status, name).not.toBe('done');
      expect(JSON.stringify(settled), name).not.toContain('Secret');
    }
    const listed = await call(r, turn, 'resource_list', {});
    // the counts are over what it can reach: one document, never the hidden one
    expect(listed).toMatchObject({ status: 'done', result: { items: [{ uri: open }], facets: [{ value: 'document', count: 1 }] } });
    expect(JSON.stringify(listed)).not.toContain(hidden);
    const remembered = await call(r, turn, 'remember', { text: 'Use tabs here.' });
    const { name } = z.object({ name: QualifiedName }).parse(remembered.status === 'done' ? remembered.result : {});
    expect((await call(r, turn, 'ctx_get', { name })).status).not.toBe('done');
  });
});

describe('importing through a fn', () => {
  it('takes the import union as its `input` field, as the contract makes it', async () => {
    const { r, resources, turn } = await started();
    const content = await resources.content.put(bytes('# Note\n'), 'text/markdown');
    const settled = await call(r, turn, 'resource_import', { content, name: 'note.md' });
    expect(settled).toMatchObject({ status: 'done', result: { uri: 'hub://resources/uploads/2026-11-07/note.md', source: { from: 'upload' } } });
  });
});

describe('context links and hub resources through the fns', () => {
  it('shows an item’s links and backlinks to fns, types and items the caller may reach, and never an item a model may not see', async () => {
    const { r, resources, turn } = await started();
    const remembered = await call(r, turn, 'remember', { text: 'Invoices go out on the first.' });
    const { name } = z.object({ name: QualifiedName }).parse(remembered.status === 'done' ? remembered.result : {});
    const other = await call(r, turn, 'remember', { text: 'Receipts are kept for seven years.' });
    const { name: otherName } = z.object({ name: QualifiedName }).parse(other.status === 'done' ? other.result : {});
    const weight = 0.5;
    await resources.graph.author({ from: name, to: { kind: 'fn', name: QualifiedName.parse('fs/read') }, relation: 'related', weight, by: ALICE });
    await resources.graph.author({ from: name, to: { kind: 'type', name: QualifiedName.parse('fs/Missing') }, relation: 'related', weight, by: ALICE });
    // a backlink from another item, and one from a fn (a name no item has)
    await resources.graph.author({ from: otherName, to: { kind: 'context', name }, relation: 'related', weight, by: ALICE });
    await resources.graph.author({ from: QualifiedName.parse('fs/write'), to: { kind: 'context', name }, relation: 'related', weight, by: ALICE });
    const got = await call(r, turn, 'ctx_get', { name });
    expect(got.status).toBe('done');
    const result = z.object({ links: z.array(z.object({ toKey: z.string() })), backlinks: z.array(z.object({ from: z.string() })) }).parse(got.status === 'done' ? got.result : {});
    // an open scope reaches every end: the fn, the type and both backlinks
    expect(result.links.map((link) => link.toKey).sort()).toEqual(['fn:fs/read', 'type:fs/Missing']);
    expect(result.backlinks.map((link) => link.from).sort()).toEqual([otherName, 'fs/write'].sort());
    // an item hidden from models reads as missing
    const record = await resources.store.table('context').get(name);
    if (record === undefined) throw new Error('no record');
    await r.store.table('context').put({ ...record, status: 'hidden' });
    expect(await call(r, turn, 'ctx_get', { name })).toMatchObject({ status: 'failed', error: { message: `there is no context ${name}` } });
  });

  it('renames and deletes a hub resource', async () => {
    const { r, resources, turn } = await started();
    const content = await resources.content.put(bytes('# Note\n'), 'text/markdown');
    const imported = await call(r, turn, 'resource_import', { content, name: 'note.md' });
    const { uri } = z.object({ uri: ResourceUri }).parse(imported.status === 'done' ? imported.result : {});
    expect(await call(r, turn, 'resource_rename', { uri, name: 'Shopping note' })).toMatchObject({ status: 'done', result: { uri, stat: { name: 'Shopping note' } } });
    expect(await call(r, turn, 'resource_delete', { uri })).toEqual({ status: 'done', result: { deleted: true, referencedBy: 0 } });
    expect(await resources.store.table('resources').get(uri)).toBeUndefined();
  });
});
