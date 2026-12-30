import { ModelCallId, ModelCategoryId, RunId, SystemName, type ImageForwardEvent } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import type { LlmGateway, Recorded } from '../execution/index.ts';
import { MemoryFiles } from '../api/testing/rig.ts';
import { FileContentStore } from '../api/files.ts';
import { memoryLog, testStore } from '../testing.ts';
import type { ImageCall } from '../execution/media.ts';
import { HubModelGateway, ImageTooLarge, NoModel } from './gateway.ts';
import type { ModelSite } from './index.ts';

const FS = SystemName.parse('fs');
const RUN = RunId.parse('run_1');
const SITE: ModelSite = { system: FS, run: RUN };

/** What the fake execution gateway was asked, and its answers (each recorded as `mdl_1` for $0.01). */
async function rig(roles: Record<string, { model: string; provider: string }> = {}, served: { provider?: string; drafts?: number; maxImageInput?: number } = {}) {
  const store = await testStore();
  const content = new FileContentStore({
    files: new MemoryFiles(), presign: { presignUpload: (key) => Promise.resolve(key), presignDownload: (key) => Promise.resolve(key) }, maxUpload: 1_000_000, presignTtl: 60_000, clock: () => 0,
  });
  const asked: Array<{ modality: string; input: unknown; site: ModelSite }> = [];
  /** The image calls and estimates, as the engine was given them. */
  const images: ImageCall[] = [];
  const recorded = <T>(value: T): Promise<Recorded<T>> => Promise.resolve({ value, call: ModelCallId.parse('mdl_1'), cost: 0.01, model: 'served', ...(served.provider === undefined ? {} : { provider: served.provider }) });
  const llm: Pick<LlmGateway, 'embed' | 'image' | 'estimateImage' | 'transcribe' | 'listen' | 'speech' | 'decide' | 'models'> = {
    models: () => Promise.resolve([
      { id: 'maker/judge', provider: 'openrouter', name: 'Judge', contextWindow: 1_000, capabilities: ['decision'], tier: 'efficient' },
      // how each image model takes a mask, as aeye's model data says (`ModelInfo.imageMask`)
      { id: 'served', provider: 'openai', name: 'Served', capabilities: ['image'], imageMask: 'real' },
      { id: 'served', provider: 'google', name: 'Served', capabilities: ['image'], imageMask: 'described' },
      { id: 'served', provider: 'openrouter', name: 'Served', capabilities: ['image'], imageMask: 'dropped' },
      { id: 'served', provider: 'replicate', name: 'Served', capabilities: ['image'] },
      { id: 'gpt-image-2', provider: 'google', name: 'Picture', capabilities: ['image'], imageMask: 'described' },
    ]),
    listen: async function* (input, site) {
      asked.push({ modality: 'listen', input, site });
      for await (const chunk of input.audio) yield { delta: `${chunk.length}` };
      yield { done: await recorded({ text: 'heard' }) };
    },
    embed: (input, site) => { asked.push({ modality: 'embed', input, site }); return recorded(input.inputs.map((t) => [typeof t === 'string' ? t.length : 0])); },
    image: async (input, site) => {
      asked.push({ modality: 'image', input, site });
      images.push(input);
      for (let index = 0; index < (served.drafts ?? 0); index++) await input.onDraft?.({ bytes: new Uint8Array([9, index]), mime: 'image/png' }, index);
      return recorded([{ bytes: new Uint8Array([1, 2]), mime: 'image/png' }]);
    },
    estimateImage: (input) => { asked.push({ modality: 'estimate', input, site: SITE }); images.push(input); return Promise.resolve({ cost: 0.04, model: input.metadata.model ?? 'picked', provider: served.provider ?? 'openai' }); },
    transcribe: (input, site) => { asked.push({ modality: 'transcribe', input, site }); return recorded({ text: `heard ${input.audio.length}`, segments: [{ start: 0, end: 1, text: 'hi' }] }); },
    speech: (input, site) => { asked.push({ modality: 'speech', input, site }); return recorded({ audio: new Uint8Array([7, 7, 7]), mime: 'audio/mpeg' }); },
    decide: (input, site) => {
      asked.push({ modality: 'decide', input, site });
      return recorded({ answers: Object.fromEntries(Object.keys(input.questions).map((name) => [name, { type: 'predicate' as const, probability: 0.6 }])), model: 'served' });
    },
  };
  const gateway = new HubModelGateway({
    store, log: memoryLog().log, llm, content, ...(served.maxImageInput === undefined ? {} : { maxImageInput: served.maxImageInput }),
    roles: { resolve: (role) => Promise.resolve(roles[role]) },
  });
  return { gateway, asked, images, content, store };
}

const live = () => new AbortController().signal;

describe('the model gateway', () => {
  it('embeds with the model asked for, answering with the call’s record', async () => {
    const { gateway, asked } = await rig();
    expect(await gateway.forward({ modality: 'embed', texts: ['ab', 'c'], model: { model: 'text-embedding-3-small' } }, SITE, live()))
      .toEqual({ modality: 'embed', vectors: [[2], [1]], call: 'mdl_1', cost: 0.01, model: 'served' });
    expect(asked).toEqual([{ modality: 'embed', input: { inputs: ['ab', 'c'], metadata: { model: 'text-embedding-3-small' } }, site: SITE }]);
  });

  it('keeps made images and speech in the content store and answers with refs', async () => {
    const { gateway, content } = await rig({ speak: { model: 'tts-1', provider: 'openai' }, image: { model: 'gpt-image-2', provider: 'openai' } });
    const image = await gateway.forward({ modality: 'image', prompt: 'a cat', size: '512x512' }, SITE, live());
    if (image.modality !== 'image') throw new Error('not an image answer');
    expect(image.images).toHaveLength(1);
    expect(await content.read(image.images[0] ?? { hash: '', size: 0, mime: '' }, 0, 2)).toEqual(new Uint8Array([1, 2]));
    const spoken = await gateway.forward({ modality: 'speech', text: 'hello', voice: 'alloy' }, SITE, live());
    expect(spoken).toMatchObject({ modality: 'speech', audio: { size: 3, mime: 'audio/mpeg' } });
  });

  it('hears audio from the content store with the transcription role’s model, pinned to the role’s provider', async () => {
    const { gateway, asked, content } = await rig({ transcribe: { model: 'whisper-1', provider: 'openai' } });
    const audio = await content.put(new Uint8Array(9), 'audio/webm');
    expect(await gateway.forward({ modality: 'transcribe', audio, language: 'en' }, { purpose: 'form:transcript' }, live()))
      .toMatchObject({ modality: 'transcribe', text: 'heard 9', segments: [{ start: 0, end: 1, text: 'hi' }] });
    expect(asked[0]).toMatchObject({ input: { mime: 'audio/webm', language: 'en', metadata: { model: 'whisper-1', provider: 'openai' } }, site: { purpose: 'form:transcript' } });
  });

  it('uses the role it is asked to (dictation) when the request names no model', async () => {
    const { gateway, asked, content } = await rig({ transcribe: { model: 'whisper-1', provider: 'openai' }, dictate: { model: 'gpt-4o-transcribe', provider: 'openrouter' } });
    const audio = await content.put(new Uint8Array(4), 'audio/webm');
    await gateway.forward({ modality: 'transcribe', audio }, { purpose: 'dictation' }, live(), 'dictate');
    expect(asked[0]).toMatchObject({ input: { metadata: { model: 'gpt-4o-transcribe', provider: 'openrouter' } } });
  });

  it('listens to live dictation with the dictation role’s model, pinned to its provider', async () => {
    const { gateway, asked } = await rig({ dictate: { model: 'gpt-live-transcribe', provider: 'openai' } });
    async function* pcm() { yield new Uint8Array(3); }
    const parts: unknown[] = [];
    for await (const part of gateway.listen({ audio: pcm(), sampleRate: 24000, language: 'en' }, { purpose: 'dictation' }, live())) parts.push(part);
    expect(parts).toEqual([{ delta: '3' }, { done: { value: { text: 'heard' }, call: 'mdl_1', cost: 0.01, model: 'served' } }]);
    expect(asked[0]).toMatchObject({ modality: 'listen', input: { sampleRate: 24000, language: 'en', metadata: { model: 'gpt-live-transcribe', provider: 'openai' } }, site: { purpose: 'dictation' } });
  });

  it('decides with the decide role’s model, pinned to its provider, and answers in core’s decision shapes', async () => {
    const { gateway, asked } = await rig({ decide: { model: 'judge', provider: 'ollama' } });
    const questions = { files: { type: 'predicate' as const, instructions: 'Is it about files?' } };
    expect(await gateway.forward({ modality: 'decide', input: 'read the readme', questions }, SITE, live()))
      .toEqual({ modality: 'decide', answers: { files: { type: 'predicate', probability: 0.6 } }, call: 'mdl_1', cost: 0.01, model: 'served' });
    expect(asked[0]).toEqual({ modality: 'decide', input: { input: 'read the readme', questions, metadata: { model: 'judge', provider: 'ollama' } }, site: SITE });
    // a conversation crosses as aeye messages; a named model wins over the role
    await gateway.forward({ modality: 'decide', input: [{ role: 'user', content: 'hi' }], questions, model: { model: 'other' } }, SITE, live());
    expect(asked[1]).toMatchObject({ input: { input: [{ role: 'user', content: 'hi' }], metadata: { model: 'other' } } });
    // named as systems see it listed, with its provider, it goes to that provider by the id it knows
    await gateway.forward({ modality: 'decide', input: 'x', questions, model: { model: 'openrouter/maker/judge' } }, SITE, live());
    expect(asked[2]).toMatchObject({ input: { metadata: { model: 'maker/judge', provider: 'openrouter' } } });
  });

  it('reads a decision\'s pictures from the content store, in order', async () => {
    const { gateway, asked, content } = await rig({ decide: { model: 'judge', provider: 'ollama' } });
    const images = [await content.put(new Uint8Array([1, 2]), 'image/png'), await content.put(new Uint8Array([3]), 'image/jpeg')];
    await gateway.forward({ modality: 'decide', input: 'x', images, questions: { a: { type: 'predicate', instructions: 'Is it red?' } } }, SITE, live());
    expect(asked[0]?.input).toMatchObject({ images: [{ bytes: new Uint8Array([1, 2]), mime: 'image/png' }, { bytes: new Uint8Array([3]), mime: 'image/jpeg' }] });
  });

  it('refuses a decision with no decide role set', async () => {
    const { gateway } = await rig();
    await expect(gateway.forward({ modality: 'decide', input: 'x', questions: { a: { type: 'predicate', instructions: 'A?' } } }, SITE, live())).rejects.toThrow(/No model is set for decide/);
  });

  it('refuses a job whose role has no model, and reads categories and weights', async () => {
    const { gateway, asked, store } = await rig();
    await expect(gateway.forward({ modality: 'speech', text: 'hello' }, SITE, live())).rejects.toBeInstanceOf(NoModel);
    await store.table('modelCategories').insert({ id: ModelCategoryId.parse('mct_1'), name: 'voices', description: '', models: ['tts-hd'] });
    await gateway.forward({ modality: 'speech', text: 'hello', model: { category: 'voices' } }, SITE, live());
    await gateway.forward({ modality: 'embed', texts: ['x'], model: { auto: { cost: 1 } } }, SITE, live());
    await gateway.forward({ modality: 'image', prompt: 'x', model: { auto: { cost: 1 } } }, SITE, live());
    expect(asked.map((a) => a.input)).toMatchObject([{ metadata: { model: 'tts-hd' } }, { metadata: { weights: { cost: 1 } } }, { metadata: { weights: { cost: 1 } } }]);
    await expect(gateway.forward({ modality: 'speech', text: 'hello', model: { category: 'none' } }, SITE, live())).rejects.toThrow(/has no models/);
  });
});

/** A JPEG whose Exif says where it was taken (upright, so its Exif goes whole). */
function photo(): Uint8Array {
  const exif = [...new TextEncoder().encode('Exif\0\0MM'), 0, 0x2a, 0, 0, 0, 8, 0, 0, 0, 0, 0, 0, ...new TextEncoder().encode('GPSPLACE')];
  return new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0, exif.length + 2, ...exif, 0xff, 0xda, 0, 4, 1, 2, 0xff, 0xd9]);
}

describe('image calls through the model gateway', () => {
  const IMAGE_ROLE = { image: { model: 'gpt-image-2', provider: 'openai' } };

  it('edits with the image role’s model: the picture, mask and references read from the content store, location taken out', async () => {
    const { gateway, images, content } = await rig(IMAGE_ROLE, { provider: 'openai' });
    const image = await content.put(photo(), 'image/jpeg');
    const mask = await content.put(new Uint8Array([7]), 'image/png');
    const reference = await content.put(new Uint8Array([8]), 'image/png');
    const out = await gateway.forward({ modality: 'image', prompt: 'make the sky orange', image, mask, references: [reference], quality: 'high', fidelity: 'low', background: 'transparent', format: 'png', seed: 4 }, SITE, live());
    expect(out).toMatchObject({ modality: 'image', mask: 'real', call: 'mdl_1', cost: 0.01 });
    const [input] = images;
    if (input === undefined) throw new Error('no image call');
    expect(input).toMatchObject({ prompt: 'make the sky orange', quality: 'high', fidelity: 'low', background: 'transparent', format: 'png', seed: 4, metadata: { model: 'gpt-image-2', provider: 'openai' } });
    expect(Buffer.from(input.image?.bytes ?? []).includes('GPSPLACE')).toBe(false);
    expect(input.image?.mime).toBe('image/jpeg');
    expect([...(input.mask?.bytes ?? [])]).toEqual([7]);
    expect(input.references?.map((r) => [...r.bytes])).toEqual([[8]]);
    // the stored original stays as it came
    expect(Buffer.from(await content.read(image, 0, image.size)).includes('GPSPLACE')).toBe(true);
  });

  it('says how the mask reached the model, from the served model\'s data', async () => {
    const edit = async (provider: string, withMask = true) => {
      const { gateway, content } = await rig(IMAGE_ROLE, { provider });
      const image = await content.put(new Uint8Array([1]), 'image/png');
      const mask = await content.put(new Uint8Array([2]), 'image/png');
      const out = await gateway.forward({ modality: 'image', prompt: 'x', image, ...(withMask ? { mask } : {}) }, SITE, live());
      return out.modality === 'image' ? out.mask : undefined;
    };
    expect(await edit('openai')).toBe('real');
    expect(await edit('google')).toBe('described');
    expect(await edit('openrouter')).toBe('dropped');
    // a model aeye says nothing of, or one the hub doesn't list, gets no mask
    expect(await edit('replicate')).toBe('dropped');
    expect(await edit('ollama')).toBe('dropped');
    expect(await edit('openai', false)).toBe('none');
    // a picture made from words alone sends no mask
    const { gateway } = await rig(IMAGE_ROLE, { provider: 'openai' });
    expect(await gateway.forward({ modality: 'image', prompt: 'x' }, SITE, live())).toMatchObject({ mask: 'none' });
  });

  it('refuses an image call with no model and no image role, saying why', async () => {
    const { gateway, asked } = await rig();
    await expect(gateway.forward({ modality: 'image', prompt: 'x' }, SITE, live())).rejects.toThrow(/No model is set for image/);
    await expect(gateway.estimateImage({ prompt: 'x' }, live())).rejects.toBeInstanceOf(NoModel);
    // a call that names its model needs no role
    await gateway.forward({ modality: 'image', prompt: 'x', model: { model: 'openai/gpt-image-2' } }, SITE, live());
    expect(asked[0]?.input).toMatchObject({ metadata: { model: 'openai/gpt-image-2' } });
  });

  it('refuses a picture over the largest the hub sends, before any model is called', async () => {
    const { gateway, asked, content } = await rig(IMAGE_ROLE, { maxImageInput: 4 });
    const image = await content.put(new Uint8Array(10), 'image/png');
    await expect(gateway.forward({ modality: 'image', prompt: 'x', image }, SITE, live())).rejects.toBeInstanceOf(ImageTooLarge);
    await expect(gateway.forward({ modality: 'image', prompt: 'x', image }, SITE, live())).rejects.toThrow(/The picture to edit is 0\.0 MB, over the 0\.0 MB/);
    expect(asked).toHaveLength(0);
  });

  it('streams drafts as content refs while it works, then the result', async () => {
    const { gateway, asked, content } = await rig(IMAGE_ROLE, { provider: 'openai', drafts: 2 });
    const events: ImageForwardEvent[] = [];
    for await (const event of gateway.image({ prompt: 'a fox', drafts: 2 }, SITE, live())) events.push(event);
    expect(events.map((e) => e.type)).toEqual(['draft', 'draft', 'done']);
    const [first, second] = events;
    if (first?.type !== 'draft' || second?.type !== 'draft') throw new Error('no drafts');
    expect([first.index, second.index]).toEqual([0, 1]);
    expect([...await content.read(second.image, 0, 2)]).toEqual([9, 1]);
    expect(events[2]).toMatchObject({ type: 'done', result: { modality: 'image', call: 'mdl_1' } });
    expect(asked[0]?.input).toMatchObject({ drafts: 2 });
    // a plain forward asks for no drafts, even when the request does
    await gateway.forward({ modality: 'image', prompt: 'a fox', drafts: 2 }, SITE, live());
    expect(asked[1]?.input).not.toHaveProperty('drafts');
  });

  it('estimates with the image role’s model, counting the pictures without reading them, and says how a mask would be used', async () => {
    const { gateway, images, content } = await rig(IMAGE_ROLE, { provider: 'google' });
    const image = await content.put(new Uint8Array([1]), 'image/png');
    expect(await gateway.estimateImage({ prompt: 'x', image, mask: image, references: [image, image], quality: 'low' }, live()))
      .toEqual({ cost: 0.04, model: 'gpt-image-2', provider: 'google', mask: 'described' });
    const [input] = images;
    expect([input?.image?.bytes.length, input?.references?.length, input?.quality]).toEqual([0, 2, 'low']);
  });
});
