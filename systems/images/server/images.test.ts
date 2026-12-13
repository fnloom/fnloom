/**
 * The images system over the link, with the SDK test kit and a scripted hub: images kept as the person's records with
 * each version's picture a hub resource, views that never carry bytes, generate and its undo, drafts as the run's
 * progress, the spend ask (a run proposed with its cost, then run without asking again), edits that send the mask, the
 * marked copy and the numbered notes, marks saved as layers and named in an edit, transforms moving those marks, undo
 * refused once someone changed the image, versions and revert through the hub's history, search by words and by the
 * pictures, and sharing. The image models are faked here (`ImageModels`); sharp's work is tested in pictures.test.ts.
 */
import { readFileSync } from 'node:fs';
import { reject } from '@ayepi/core';
import { HubModelInfo, Json, QualifiedName, ResourceRecord, SystemPackageManifest, mintId, type ContentRef, type ImageEstimate, type ModelForward, type RunSettled } from '@fnloom/core';
import { eventDecl, hub, manifestOf, type ImageCallOptions, type ModelInput, type ModelOutput } from '@fnloom/sdk';
import { TEST_USER, testHub, type TestSystem } from '@fnloom/sdk/testing';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { images, readDraft, type ImageViewValue } from '../shared/index.ts';
import { imagesEvents } from '../shared/events.ts';
import { imagesEnv } from './env.ts';
import { createImagesImpl, folderOfUri, titleOf, type ImageModels } from './impl.ts';
import { SpendApprovals } from './spend.ts';
import { RunUploads } from './uploads.ts';

const packageManifest = SystemPackageManifest.parse(JSON.parse(readFileSync(new URL('../system.json', import.meta.url), 'utf8')));

type Kit = TestSystem<'images', (typeof images)['defs']>;
let kit: Kit | undefined;
afterEach(async () => { await kit?.stop(); kit = undefined; });

const done = (result: Json): RunSettled => ({ status: 'done', result });
/** A value a test has just checked is there: it throws, not asserts, when it isn't. */
function must<T>(value: T | undefined | null): T {
  if (value === undefined || value === null) { throw new Error('expected a value'); }
  return value;
}
/** Two-point marks' points, typed. */
const pts = (...points: Array<[number, number]>): Array<[number, number]> => points;
const Args = z.record(z.string(), z.unknown());
const Content = z.object({ hash: z.string(), size: z.number(), mime: z.string() });
const UPLOAD = 'hub://resources/uploads/2026-12-03/kitchen.png';

/** A plain PNG of one color. */
async function png(width: number, height: number, color = '#3a7'): Promise<Uint8Array> {
  return new Uint8Array(await sharp({ create: { width, height, channels: 4, background: color } }).png().toBuffer());
}

/** What the fake models saw and how they answer. */
interface Models extends ImageModels {
  readonly calls: Array<{ input: ModelInput<'image'>; drafts: boolean }>;
  readonly estimates: Array<ModelInput<'image'>>;
  cost: number;
  mask: ModelOutput<'image'>['mask'];
  provider: string;
  /** The hub's refusal when no image model is set. */
  refuse: boolean;
}

/** Serve the system with a scripted hub: resources kept on import and read back, versions from the kit's records. */
async function start(options: { config?: { askOver?: number }; pictureHits?: readonly string[] } = {}): Promise<{ kit: Kit; models: Models; kept: Map<string, ContentRef> }> {
  const uploads = new RunUploads('.harness-test/images');
  const kept = new Map<string, ContentRef>();
  const holder: { kit: Kit | undefined } = { kit: undefined };
  const models: Models = {
    calls: [], estimates: [], cost: 0.04, mask: undefined, provider: 'openai', refuse: false,
    estimateImage(input): Promise<ImageEstimate> {
      models.estimates.push(input);
      if (models.refuse) { return Promise.reject(new Error('No model is set for image (an admin chooses one under model roles).')); }
      return Promise.resolve({ cost: models.cost * (input.count ?? 1), model: 'openai/gpt-image-2', provider: models.provider, mask: input.mask === undefined ? 'none' : 'real' });
    },
    async image(input, callOptions?: ImageCallOptions): Promise<ModelOutput<'image'>> {
      models.calls.push({ input, drafts: callOptions?.onDraft !== undefined });
      const hubRef = must(holder.kit).hub;
      for (let index = 0; index < (input.drafts ?? 0); index += 1) { callOptions?.onDraft?.(hubRef.put(await png(16, 16, '#999'), 'image/png'), index); }
      const pictures = await Promise.all(Array.from({ length: input.count ?? 1 }, async (_, index) => hubRef.put(await png(64, 48, index === 0 ? '#c33' : '#33c'), 'image/png')));
      return { images: pictures, call: mintId('modelCall'), cost: models.cost * pictures.length, model: 'openai/gpt-image-2', ...(models.mask === undefined ? {} : { mask: models.mask }) };
    },
  };
  imagesEnv.set({});
  const running = await testHub(images, createImagesImpl({ settings: imagesEnv.parse(), transfers: uploads, spend: new SpendApprovals(), models: () => models }), {
    serve: { files: uploads.factory }, ...(options.config === undefined ? {} : { config: options.config }),
  });
  holder.kit = running;
  const hubRef = running.hub;
  const upload = hubRef.put(await png(80, 60), 'image/png');
  kept.set(UPLOAD, upload);
  hubRef.onResource = (read) => {
    const ref = kept.get(read.uri);
    if (ref !== undefined) { return Promise.resolve({ stat: { uri: read.uri, name: read.uri.split('/').pop() ?? 'x', type: 'file', mime: ref.mime, size: ref.size, version: 'v1' }, bytes: ref }); }
    if (read.uri === 'hub://resources/markup/m1.json') {
      return Promise.resolve({ stat: { uri: read.uri, name: 'm1.json', type: 'file', mime: 'application/json', version: 'v1' }, text: { inline: JSON.stringify({ width: 80, height: 60, shapes: [{ id: 'p', kind: 'pin', points: [[0.5, 0.5]], note: 'Put a window here' }] }) } });
    }
    return Promise.reject(reject(404, 'NOT_FOUND', 'no such resource'));
  };
  hubRef.onCall = async (call) => {
    await hubRef.peer().call('child', { parent: call.parent, key: call.key, run: mintId('run') });
    const args = Args.parse(call.args);
    if (call.fn === hub.fns.record_versions.name) {
      return done(Json.parse({ items: hubRef.data.versions.filter((version) => version.record === args['id']).reverse() }));
    }
    if (call.fn === hub.fns.resource_import.name) {
      const uri = `hub://resources/${z.string().parse(args['path'])}/${encodeURIComponent(z.string().parse(args['name']))}`;
      const content = Content.parse(args['content']);
      kept.set(uri, content);
      return done(Json.parse(ResourceRecord.parse({ uri, system: 'hub', stat: { uri, name: z.string().parse(args['name']), type: 'file', size: content.size, mime: content.mime, version: 'h' }, links: [], seenAt: 1 })));
    }
    if (call.fn === hub.fns.search_resources.name) {
      return done(Json.parse((options.pictureHits ?? []).map((uri, index) => ({ uri, title: 'picture', preview: '', rank: 1 - index / 10 }))));
    }
    return hubRef.fns.settle(call) ?? done(null);
  };
  kit = running;
  return { kit: running, models, kept };
}

/** Undo a finished run as the hub would. */
async function undo(running: Kit, fn: string, outcome: { readonly status: string; readonly undo?: Json | undefined }): Promise<unknown> {
  if (outcome.status !== 'done' || outcome.undo === undefined) { throw new Error(`${fn} gave no undo`); }
  return running.hub.peer().call('undo', { run: running.hub.runInfo(QualifiedName.parse(`images/${fn}`)), fn, kind: 'native', payload: outcome.undo });
}

describe('images', () => {
  it('is named as system.json says, declares its records, the image role on model fns and its image actions', async () => {
    expect(images.name).toBe(packageManifest.name);
    expect(packageManifest.server.external).toHaveProperty('sharp');
    const manifest = await manifestOf(images, { version: '0.1.0' });
    expect(manifest.types.find((type) => type.name === 'Image')?.records).toMatchObject({ shape: 'table', owner: 'person', search: { text: ['title', 'about', 'prompt'], embed: true } });
    for (const name of ['generate', 'edit', 'variations', 'remove_background']) { expect(manifest.fns.find((fn) => fn.name === name)?.roles).toEqual(['image']); }
    for (const name of ['transform', 'mark', 'flatten', 'save']) { expect(manifest.fns.find((fn) => fn.name === name)?.roles).toBeUndefined(); }
    expect(manifest.fns.map((fn) => fn.name)).not.toContain('upscale');
    expect(images.contributes.filter((c) => c.registry === 'hub/image-actions').map((c) => c.name)).toEqual(['edit', 'variations', 'remove_background', 'save', 'open']);
    // fns are never called "tools" in anything a model reads
    for (const fn of manifest.fns) { expect(`${fn.description} ${fn.instructions ?? ''}`).not.toMatch(/\btools?\b/i); }
  });

  it('generates pictures kept as resources under the image\'s folder, with views that carry no bytes, and undo removes them', async () => {
    const { kit: running, models } = await start();
    const run = await running.run('generate', { prompt: 'A lighthouse at night. Soft watercolor.', count: 2, aspect: 'portrait' });
    expect(run.outcome, JSON.stringify(run.outcome)).toMatchObject({ status: 'done' });
    if (run.outcome.status !== 'done') { return; }
    expect(models.calls[0]?.input).toMatchObject({ size: '1024x1536', count: 2, quality: 'medium' });
    const made = run.outcome.result.images;
    expect(made).toHaveLength(2);
    expect(made[0]).toMatchObject({ title: 'A lighthouse at night (1)', version: 1, origin: 'generated', file: { width: 64, height: 48, mime: 'image/png' }, step: { kind: 'generate', model: 'openai/gpt-image-2' } });
    expect(made[0]?.file.uri).toMatch(/^hub:\/\/resources\/images\/img_[a-z0-9]+\/1-[0-9a-f]{12}\.png$/);
    expect(folderOfUri(must(made[0]).file.uri)).toBeDefined();
    // a view never carries the picture's bytes, only where it is
    expect(JSON.stringify(run.outcome.result).length).toBeLessThan(3000);
    expect(Object.keys(must(made[0]).file).sort()).toEqual(['height', 'mime', 'uri', 'width']);
    expect(running.records('Image')).toHaveLength(2);
    expect(await undo(running, 'generate', run.outcome)).toMatchObject({ status: 'undone' });
    expect(running.records('Image')).toHaveLength(0);
  });

  it('keeps drafts as resources beside the new image and shows them as the run\'s progress while a person watches', async () => {
    const { kit: running, models, kept } = await start();
    const info = running.hub.runInfo(QualifiedName.parse('images/generate'), { watched: true });
    const run = await running.run('generate', { prompt: 'A red kite' }, { run: info });
    expect(run.outcome, JSON.stringify(run.outcome)).toMatchObject({ status: 'done' });
    if (run.outcome.status !== 'done') { return; }
    expect(models.calls[0]?.input.drafts).toBe(2);
    const drafts = run.progress.map((report) => ('message' in report.progress ? readDraft(report.progress.message) : undefined)).filter((draft) => draft !== undefined);
    const folder = folderOfUri(must(run.outcome.result.images[0]).file.uri);
    expect(drafts).toEqual([1, 2].map((n) => `hub://resources/images/${folder ?? ''}/draft-${info.id}-${String(n)}.png`));
    for (const draft of drafts) { expect(kept.has(draft)).toBe(true); }
  });

  it('keeps an edit\'s drafts in the folder of the image it changes', async () => {
    const { kit: running } = await start();
    const saved = await running.call('save', { uri: UPLOAD });
    const info = running.hub.runInfo(QualifiedName.parse('images/edit'), { watched: true });
    const run = await running.run('edit', { image: saved.result.image.id, prompt: 'Brighter' }, { run: info });
    const drafts = run.progress.map((report) => ('message' in report.progress ? readDraft(report.progress.message) : undefined)).filter((draft) => draft !== undefined);
    expect(drafts).toHaveLength(2);
    expect(folderOfUri(must(drafts[0]))).toBe(folderOfUri(saved.result.image.file.uri));
  });

  it('asks before spending over the admin\'s limit, and the agreed run spends without asking again', async () => {
    const { kit: running, models } = await start({ config: { askOver: 0.05 } });
    models.cost = 0.08;
    const run = await running.run('generate', { prompt: 'A poster of a mountain' });
    expect(run.outcome, JSON.stringify(run.outcome)).toMatchObject({ status: 'done' });
    if (run.outcome.status !== 'done') { return; }
    expect(run.outcome.result.images).toEqual([]);
    expect(run.outcome.result.waiting?.cost).toBeCloseTo(0.08);
    expect(run.outcome.result.waiting?.says).toMatch(/\$0\.08.*\$0\.05/);
    expect(models.calls).toHaveLength(0);
    const [proposal] = running.hub.proposals;
    expect(proposal).toMatchObject({ fn: 'generate', approver: 'person' });
    expect(JSON.stringify(proposal?.preview)).toContain('$0.08');
    const approved = await running.hub.approveProposal(must(proposal).run);
    expect(approved.status).toBe('done');
    expect(models.calls).toHaveLength(1);
    expect(running.hub.proposals).toHaveLength(1);
    expect(running.records('Image')).toHaveLength(1);
  });

  it('asks before every call when the limit is 0, even one estimated at nothing', async () => {
    const { kit: running, models } = await start({ config: { askOver: 0 } });
    models.cost = 0;
    const run = await running.run('generate', { prompt: 'A free picture' });
    expect(run.outcome).toMatchObject({ status: 'done', result: { images: [], waiting: { cost: 0 } } });
    expect(models.calls).toHaveLength(0);
    expect(running.hub.proposals).toHaveLength(1);
  });

  it('spends without asking under the limit', async () => {
    const { kit: running, models } = await start({ config: { askOver: 0.5 } });
    const run = await running.run('generate', { prompt: 'A small icon' });
    expect(run.outcome, JSON.stringify(run.outcome)).toMatchObject({ status: 'done' });
    expect(models.calls).toHaveLength(1);
    expect(running.hub.proposals).toHaveLength(0);
  });

  it('edits an attached picture with marks: the mask, the marked copy and the numbered notes go to the model', async () => {
    const { kit: running, models } = await start();
    const markup = { width: 80, height: 60, shapes: [
      { id: 'p1', kind: 'area' as const, points: pts([0.2, 0.5], [0.6, 0.5]), width: 0.1 },
      { id: 'b1', kind: 'box' as const, points: pts([0.1, 0.1], [0.3, 0.3]), note: 'Make this a window' },
    ] };
    const run = await running.run('edit', { image: UPLOAD, prompt: 'Make the wall green', markup });
    expect(run.outcome, JSON.stringify(run.outcome)).toMatchObject({ status: 'done' });
    if (run.outcome.status !== 'done') { return; }
    const sent = models.calls[0]?.input;
    expect(sent?.image).toBeDefined();
    expect(sent?.mask).toBeDefined();
    expect(sent?.references).toHaveLength(1);
    expect(sent?.fidelity).toBe('high');
    expect(sent?.prompt).toContain('Make the wall green');
    expect(sent?.prompt).toContain('1 (the box, top left): Make this a window');
    expect(sent?.prompt).toMatch(/leave the marks/);
    // the mask is the picture's size, transparent where painted
    const mask = running.hub.content.get(must(must(sent).mask).hash);
    const meta = await sharp(mask).metadata();
    expect([meta.width, meta.height]).toEqual([80, 60]);
    const { data } = await sharp(mask).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    expect(data[(30 * 80 + 32) * 4 + 3]).toBe(0);
    expect(data[(2 * 80 + 2) * 4 + 3]).toBe(255);
    expect(run.outcome.result.how).toMatchObject({ mask: 'real', marked: true });
    // a picture not in the library becomes a new image holding the edit (the attachment itself stays out of the library)
    expect(run.outcome.result.image).toMatchObject({ origin: 'edited', step: { kind: 'edit' } });
    expect(run.outcome.result.before).toEqual({ uri: UPLOAD, version: 1 });
    expect(running.records('Image')).toHaveLength(1);
  });

  it('sends the fill models of Replicate a white-for-change mask', async () => {
    const { kit: running, models } = await start();
    models.provider = 'replicate';
    const run = await running.run('edit', { image: UPLOAD, prompt: 'A window here', markup: { width: 80, height: 60, shapes: [{ id: 'p', kind: 'area', points: [[0.5, 0.5]], width: 0.1 }] } });
    expect(run.outcome.status).toBe('done');
    const mask = running.hub.content.get(must(must(models.calls[0]).input.mask).hash);
    const { data } = await sharp(mask).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    // white where painted, black elsewhere, both opaque
    expect([...data.subarray((30 * 80 + 40) * 4, (30 * 80 + 40) * 4 + 4)]).toEqual([255, 255, 255, 255]);
    expect([...data.subarray((2 * 80 + 2) * 4, (2 * 80 + 2) * 4 + 4)]).toEqual([0, 0, 0, 255]);
  });

  it('says plainly when no image model is set, spending nothing', async () => {
    const { kit: running, models } = await start();
    models.refuse = true;
    const made = await running.run('generate', { prompt: 'A kite' });
    expect(made.outcome).toMatchObject({ status: 'failed', error: { class: 'caller', code: 'NO_IMAGE_MODEL' } });
    expect(JSON.stringify(made.outcome)).toContain('image role');
    const edited = await running.run('edit', { image: UPLOAD, prompt: 'x', markup: { width: 80, height: 60, shapes: [{ id: 'p', kind: 'area', points: [[0.5, 0.5]] }] } });
    expect(edited.outcome).toMatchObject({ status: 'failed', error: { code: 'NO_IMAGE_MODEL' } });
    expect(models.calls).toHaveLength(0);
    expect(running.records('Image')).toHaveLength(0);
  });

  it('lists the image models with their price, the admin pick first, for the picker on the page', async () => {
    const { kit: running } = await start();
    const info = (id: string, roles: string[]) => ({ id, provider: 'openai', name: id, capabilities: ['image'], tier: 'flagship', roles });
    running.hub.onModels = () => Promise.resolve([info('gpt-image-2', ['image']), { ...info('gpt-5', []), capabilities: ['chat'] }].map((model) => HubModelInfo.parse(model)));
    const listed = await running.call('models', { edit: true });
    expect(listed.result.items.map((item) => [item.role, item.cost])).toEqual([[true, 0.04], [false, 0.04]]);
  });

  it('prices the image models for the config page, before any run', async () => {
    const { kit: running } = await start();
    const info = (id: string, roles: string[]) => ({ id, provider: 'openai', name: id, capabilities: ['image'], tier: 'flagship', roles });
    running.hub.onModels = () => Promise.resolve([info('gpt-image-2', ['image'])].map((model) => HubModelInfo.parse(model)));
    const priced = await running.hub.peer().call('configAction', { action: 'price_models', input: {}, actor: TEST_USER.id });
    expect(priced).toMatchObject({ result: { items: [{ role: true, cost: 0.04, provider: 'openai' }, { role: false, cost: 0.04 }] } });
  });

  it('says when the model dropped the mask, so the change may spill', async () => {
    const { kit: running, models } = await start();
    models.mask = 'dropped';
    const run = await running.run('edit', { image: UPLOAD, prompt: 'Brighter', markup: { width: 80, height: 60, shapes: [{ id: 'p', kind: 'area', points: [[0.5, 0.5]] }] } });
    if (run.outcome.status !== 'done') { throw new Error('not done'); }
    expect(run.outcome.result.how).toMatchObject({ mask: 'dropped' });
    expect(run.outcome.result.how?.says).toMatch(/spill/);
  });

  it('marks a picture as a layer, edits by the layer\'s name or a markup uri as a new version, and undo puts it back', async () => {
    const { kit: running, models } = await start();
    const saved = await running.call('save', { uri: UPLOAD, title: 'Kitchen' });
    const id = saved.result.image.id;
    expect(saved.result.image).toMatchObject({ origin: 'uploaded', version: 1 });
    const marked = await running.call('mark', { image: id, name: 'Ideas', shapes: [{ id: 's1', kind: 'ellipse', points: [[0.1, 0.1], [0.4, 0.4]], note: 'A plant here' }] });
    expect(marked.result.image).toMatchObject({ version: 2, markups: ['Ideas'] });
    expect(marked.result.notes).toEqual(['1 (the circled area, top left): A plant here']);
    const edit = await running.run('edit', { image: id, prompt: 'Do what the note says', markup: 'ideas', expect: 2 });
    if (edit.outcome.status !== 'done') { throw new Error(JSON.stringify(edit.outcome)); }
    expect(edit.outcome.result.image).toMatchObject({ id, version: 3, step: { kind: 'edit' } });
    expect(models.calls[0]?.input.mask).toBeUndefined();
    expect(models.calls[0]?.input.prompt).toContain('A plant here');
    expect(edit.outcome.result.how).toMatchObject({ mask: 'none', marked: true });
    const byUri = await running.run('edit', { image: id, prompt: 'And the window', markup: 'hub://resources/markup/m1.json' });
    expect(byUri.outcome.status).toBe('done');
    expect(models.calls[1]?.input.prompt).toContain('Put a window here');
    expect(await undo(running, 'edit', byUri.outcome)).toMatchObject({ status: 'undone' });
    expect(running.records('Image')[0]?.version).toBe(5);
    const missing = await running.run('edit', { image: id, prompt: 'x', markup: 'Nope' });
    expect(missing.outcome).toMatchObject({ status: 'invalid-input' });
  });

  it('refuses an undo once someone changed the image since', async () => {
    const { kit: running } = await start();
    const saved = await running.call('save', { uri: UPLOAD });
    const id = saved.result.image.id;
    const crop = await running.run('transform', { image: id, ops: [{ op: 'crop', box: [0, 0, 0.5, 1] }] });
    if (crop.outcome.status !== 'done') { throw new Error('crop failed'); }
    expect(crop.outcome.result.image.file).toMatchObject({ width: 40, height: 60 });
    await running.call('mark', { image: id, shapes: [{ id: 'p', kind: 'pin', points: [[0.5, 0.5]], note: 'here' }] });
    expect(await undo(running, 'transform', crop.outcome)).toMatchObject({ status: 'failed', error: { code: 'RECORD_MOVED_ON' } });
  });

  it('moves saved marks with a crop', async () => {
    const { kit: running } = await start();
    const saved = await running.call('save', { uri: UPLOAD });
    const id = saved.result.image.id;
    await running.call('mark', { image: id, shapes: [{ id: 'p', kind: 'pin', points: [[0.75, 0.5]], note: 'here' }] });
    await running.call('transform', { image: id, ops: [{ op: 'crop', box: [0.5, 0, 1, 1] }] });
    const read = await running.call('read', { image: id });
    expect(read.result.markups[0]?.shapes[0]?.points).toEqual([[0.5, 0.5]]);
    expect(read.result.notes).toEqual(['Notes: 1 (the pin, middle): here']);
  });

  it('lists versions with their steps and reverts to one', async () => {
    const { kit: running } = await start();
    const saved = await running.call('save', { uri: UPLOAD, title: 'Wall' });
    const id = saved.result.image.id;
    const first = saved.result.image.file.uri;
    await running.call('transform', { image: id, ops: [{ op: 'flip', direction: 'horizontal' }] });
    const versions = await running.call('versions', { image: id });
    expect(versions.result.items.map((item) => [item.version, item.kind])).toEqual([[2, 'transform'], [1, 'import']]);
    const reverted = await running.call('revert', { image: id, version: 1 });
    expect(reverted.result.image).toMatchObject({ version: 3, step: { kind: 'revert' }, file: { uri: first } });
    const copy = await running.call('copy', { image: id, version: 2, title: 'Mirrored' });
    expect(copy.result.image).toMatchObject({ title: 'Mirrored', parent: { id, version: 2 }, step: { kind: 'copy' } });
  });

  it('finds images by words and by what the pictures show', async () => {
    const pictureHits: string[] = [];
    const { kit: running } = await start({ pictureHits });
    const red = await running.call('generate', { prompt: 'A red car by the sea' });
    const boat = await running.call('generate', { prompt: 'A blue boat' });
    const words = await running.call('search', { query: 'red car' });
    expect(words.result.hits[0]).toMatchObject({ image: { id: red.result.images[0]?.id }, by: 'words' });
    // the hub's picture index finds the boat by what it shows, with no words in common
    pictureHits.push(boat.result.images[0]?.file.uri ?? '');
    const pictures = await running.call('search', { query: 'something that floats' });
    const boatImage: unknown = expect.objectContaining({ id: boat.result.images[0]?.id });
    const boatHit: unknown = expect.objectContaining({ image: boatImage, by: 'picture' });
    expect(pictures.result.hits).toEqual([boatHit]);
  });

  it('shares a copy, refuses writes to it and copies it to mine; unshare and its undo', async () => {
    const { kit: running } = await start();
    const saved = await running.call('save', { uri: UPLOAD, title: 'Logo' });
    const shared = await running.call('share', { image: saved.result.image.id });
    expect(shared.result).toMatchObject({ updated: false, shared: { title: 'Logo', shared: { from: saved.result.image.id } } });
    const sharedId = shared.result.shared.id;
    const write = await running.run('transform', { image: sharedId, ops: [{ op: 'flip' }] });
    expect(write.outcome).toMatchObject({ status: 'invalid-input' });
    expect(JSON.stringify(write.outcome)).toContain('images/copy');
    const read = await running.call('read', { image: sharedId });
    expect(read.result.image.shared).toBeDefined();
    const mine = await running.call('copy', { image: sharedId });
    expect(mine.result.image).toMatchObject({ title: 'Logo', parent: { id: sharedId } });
    const listed = await running.call('list', { library: 'shared' });
    expect(listed.result.items.map((item: ImageViewValue) => item.id)).toEqual([sharedId]);
    const unshared = await running.run('unshare', { image: saved.result.image.id });
    expect(unshared.outcome).toMatchObject({ status: 'done', result: { removed: true } });
    expect(running.records('SharedImage')).toHaveLength(0);
    expect(await undo(running, 'unshare', unshared.outcome)).toMatchObject({ status: 'undone' });
    expect(running.records('SharedImage')).toHaveLength(1);
  });

  it('removes an image and undo brings it back', async () => {
    const { kit: running } = await start();
    const saved = await running.call('save', { uri: UPLOAD });
    const removed = await running.run('remove', { image: saved.result.image.id });
    expect(running.records('Image')).toHaveLength(0);
    expect(await undo(running, 'remove', removed.outcome)).toMatchObject({ status: 'undone' });
    expect(running.records('Image')).toHaveLength(1);
  });

  it('makes titles from prompts', () => {
    expect(titleOf('a lighthouse on a rocky point at night, its beam sweeping over a calm sea. Watercolor.')).toBe('A lighthouse on a rocky point at night, its beam sweeping');
    expect(titleOf('   ')).toBe('Picture');
  });
});

// the forward shape a model call takes is core's: keep the fake honest
true satisfies (ModelInput<'image'> extends Omit<Extract<ModelForward, { modality: 'image' }>, 'modality' | 'run'> ? true : false);

describe('images events', () => {
  const payloads = (running: Kit, name: string): unknown[] => running.hub.emitted(`images/${name}`).map((emit) => emit.payload);

  it('declares every event with a valid sample, and no record events for its types', async () => {
    for (const [name, def] of Object.entries(imagesEvents)) { expect(eventDecl(name, def).name).toBe(name); }
    const manifest = await manifestOf(images, { version: '0.1.0' });
    expect(manifest.types.map((type) => type.records?.events)).toEqual([false, false]);
  });

  it('tells pictures made, changed, reverted, shared, unshared and deleted', async () => {
    const { kit: running } = await start();
    const made = await running.call('generate', { prompt: 'A lighthouse at dusk', count: 2 });
    expect(payloads(running, 'image.created')).toEqual([
      expect.objectContaining({ image: made.result.images[0]?.id, how: 'generate', origin: 'generated', model: 'openai/gpt-image-2', width: 64, height: 48, by: TEST_USER.id }),
      expect.objectContaining({ image: made.result.images[1]?.id, how: 'generate' }),
    ]);
    const id = must(made.result.images[0]).id;
    await running.call('transform', { image: id, ops: [{ op: 'crop', box: [0.5, 0, 1, 1] }] });
    expect(payloads(running, 'image.changed')).toEqual([expect.objectContaining({ image: id, how: 'transform', version: 2 })]);
    await running.call('revert', { image: id, version: 1 });
    expect(payloads(running, 'image.reverted')).toEqual([expect.objectContaining({ image: id, version: 3, to: 1 })]);
    expect(payloads(running, 'image.changed')).toHaveLength(1);
    const shared = await running.call('share', { image: id });
    expect(payloads(running, 'image.shared')).toEqual([expect.objectContaining({ image: id, shared: shared.result.shared.id, again: false })]);
    await running.call('unshare', { image: id });
    expect(payloads(running, 'image.unshared')).toEqual([expect.objectContaining({ image: id, shared: shared.result.shared.id })]);
    await running.call('remove', { image: id });
    expect(payloads(running, 'image.removed')).toEqual([expect.objectContaining({ image: id, title: 'A lighthouse at dusk (1)' })]);
  });

  it('tells a paid call waiting for agreement and a call that failed, and nothing for an event turned off', async () => {
    const asking = await start({ config: { askOver: 0.05 } });
    asking.models.cost = 0.08;
    const run = asking.kit.hub.runInfo('images/generate');
    await asking.kit.run('generate', { prompt: 'A poster' }, { run });
    expect(payloads(asking.kit, 'spend.asked')).toEqual([expect.objectContaining({ run: run.id, proposed: asking.kit.hub.proposals[0]?.run, model: 'openai/gpt-image-2', limit: 0.05 })]);
    await asking.kit.stop();

    const { kit: running, models } = await start();
    models.refuse = true;
    await running.run('generate', { prompt: 'A kite' });
    expect(payloads(running, 'generation.failed')).toEqual([expect.objectContaining({ how: 'generate', noModel: true })]);
    models.refuse = false;
    await running.hub.setEventsOn({ 'image.created': false });
    await running.call('save', { uri: UPLOAD });
    expect(payloads(running, 'image.created')).toEqual([]);
  });
});
