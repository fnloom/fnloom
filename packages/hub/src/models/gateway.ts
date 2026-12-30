/**
 * The model gateway (`ModelGateway`): every non-chat model call, for a system's run (the `model` link endpoint behind
 * the SDK's forwarding provider) or the hub's own work (dictation, forms). It picks the model (the call's choice, else
 * the role that does the job: `transcribe` for transcription, `speak` for speech, `decide` for decisions, `image` for
 * making and editing pictures; embeddings are chosen by capability), reads audio and pictures from the content store,
 * makes the call through the execution module's gateway (budgeted, rate-limited and recorded as a `ModelCall`), and keeps
 * images and speech in the content store, answering with refs.
 *
 * Image calls: with `image` an edit (aeye's `ai.image.edit`) with its mask and references, else a generation. Pictures
 * going to a provider are checked against the largest the hub sends (`FNLOOM_IMAGE_MAX_INPUT`) and have their location
 * and camera metadata taken out first (`image-privacy.ts`; the stored originals are kept as they came). Drafts stream as
 * content refs while the call runs (`image`), and `estimateImage` gives aeye's priced estimate with nothing sent. The
 * result says how a mask reached the model (`image-masks.ts`).
 */
import type { Logger } from '@ayepi/log';
import {
  DecisionAnswers, type ContentRef, type ImageEstimate, type ImageForward, type ImageForwardEvent, type ModelChoice, type ModelForward, type ModelForwardResult, type ModelRole,
} from '@fnloom/core';
import { decisionInputFromWire } from '@fnloom/sdk/server';
import type { ContentStore } from '../api/index.ts';
import { Channel } from '../execution/channel.ts';
import type { Listened, LlmGateway, Recorded } from '../execution/index.ts';
import type { ImageCall, MadeImage } from '../execution/media.ts';
import type { HubCallMetadata } from '../execution/scope.ts';
import type { HubStore } from '../store/index.ts';
import { maskUseOf, servedModel } from './image-masks.ts';
import { stripImageMetadata } from './image-privacy.ts';
import type { ModelGateway, ModelRoles, ModelSite } from './index.ts';

/** The role whose model a modality uses when the call names none. */
export const ROLE_OF = { embed: undefined, image: 'image', transcribe: 'transcribe', speech: 'speak', decide: 'decide' } as const satisfies Record<ModelForward['modality'], ModelRole | undefined>;

/** The largest picture the hub sends a provider by default (`FNLOOM_IMAGE_MAX_INPUT`): 20 MB. */
export const IMAGE_MAX_INPUT = 20 * 1024 * 1024;

/** What the gateway uses. */
export interface ModelGatewayDeps {
  readonly store: HubStore;
  readonly log: Logger;
  readonly roles: Pick<ModelRoles, 'resolve'>;
  readonly llm: Pick<LlmGateway, 'embed' | 'image' | 'estimateImage' | 'transcribe' | 'listen' | 'speech' | 'decide' | 'models'>;
  readonly content: Pick<ContentStore, 'put' | 'read'>;
  /** The largest picture sent to a provider, in bytes (`FNLOOM_IMAGE_MAX_INPUT`; `IMAGE_MAX_INPUT` when absent). */
  readonly maxImageInput?: number;
}

/** A refusal the caller can act on (no model for the job). */
export class NoModel extends Error {
  override readonly name = 'NoModel';
}

/** A picture too large to send to a provider (`FNLOOM_IMAGE_MAX_INPUT`). */
export class ImageTooLarge extends Error {
  override readonly name = 'ImageTooLarge';
}

/** An image forward as the gateway reads it (its modality and run aside). */
type ImageRequest = Omit<ImageForward, 'modality'>;

/** The hub's model gateway. */
export class HubModelGateway implements ModelGateway {
  readonly #deps: ModelGatewayDeps;

  constructor(deps: ModelGatewayDeps) {
    this.#deps = deps;
  }

  async forward(request: ModelForward, site: ModelSite, signal: AbortSignal, role?: ModelRole): Promise<ModelForwardResult> {
    const metadata = await this.#metadata(role ?? ROLE_OF[request.modality], request.model);
    const { llm, content } = this.#deps;
    switch (request.modality) {
      case 'embed': {
        const out = await llm.embed({ inputs: request.texts, metadata }, site, signal);
        return { modality: 'embed', vectors: out.value, ...receipt(out) };
      }
      case 'image': return this.#image(request, metadata, site, signal);
      case 'transcribe': {
        const audio = await this.#bytes(request.audio);
        const out = await llm.transcribe({ audio, mime: request.audio.mime, metadata, language: request.language }, site, signal);
        return { modality: 'transcribe', text: out.value.text, ...(out.value.segments === undefined ? {} : { segments: [...out.value.segments] }), ...receipt(out) };
      }
      case 'speech': {
        const out = await llm.speech({ text: request.text, metadata, voice: request.voice, format: request.format }, site, signal);
        return { modality: 'speech', audio: await content.put(out.value.audio, out.value.mime), ...receipt(out) };
      }
      case 'decide': {
        const images = request.images === undefined || request.images.length === 0 ? undefined : await Promise.all(request.images.map((ref, index) => this.#picture(ref, `picture ${index + 1}`)));
        const out = await llm.decide({ input: decisionInputFromWire(request.input), questions: request.questions, metadata, ...(images === undefined ? {} : { images }) }, site, signal);
        return { modality: 'decide', answers: DecisionAnswers.parse(out.value.answers), ...receipt(out) };
      }
    }
  }

  /**
   * An image call that streams its drafts: each one kept in the content store and passed on as it comes, then the
   * result. A failure ends the stream with the error.
   */
  async *image(request: ImageRequest, site: ModelSite, signal: AbortSignal): AsyncIterable<ImageForwardEvent> {
    const metadata = await this.#metadata(ROLE_OF.image, request.model);
    const channel = new Channel<ImageForwardEvent>();
    let failure: { error: unknown } | undefined;
    const task = this.#image(request, metadata, site, signal, async (draft, index) => {
      channel.push({ type: 'draft', image: await this.#deps.content.put(draft.bytes, draft.mime), index });
    }).then((result) => { channel.push({ type: 'done', result }); }, (error: unknown) => { failure = { error }; }).finally(() => { channel.close(); });
    yield* channel;
    await task;
    if (failure !== undefined) throw failure.error;
  }

  /**
   * What an image call would cost, on the model it would go to (its own, else the image role's) and that model's
   * provider, and how that model takes a mask: aeye's priced estimate. Nothing is read from the content store (the
   * estimate counts the pictures, not their bytes), sent, held or recorded.
   */
  async estimateImage(request: ImageRequest, signal: AbortSignal): Promise<ImageEstimate> {
    const metadata = await this.#metadata(ROLE_OF.image, request.model);
    const counted: MadeImage = { bytes: new Uint8Array(0), mime: 'image/png' };
    const estimate = await this.#deps.llm.estimateImage({
      ...imageSettings(request), metadata,
      ...(request.image === undefined ? {} : { image: counted }),
      ...(request.mask === undefined ? {} : { mask: counted }),
      ...(request.references === undefined ? {} : { references: request.references.map(() => counted) }),
    }, signal);
    const served = request.mask === undefined ? undefined : servedModel(await this.#deps.llm.models(), estimate.provider, estimate.model);
    return { cost: estimate.cost, model: estimate.model, provider: estimate.provider, mask: maskUseOf(served, request.mask !== undefined) };
  }

  async *listen(input: { audio: AsyncIterable<Uint8Array>; sampleRate: number; language?: string | undefined }, site: ModelSite, signal: AbortSignal, role: ModelRole = 'dictate'): AsyncIterable<Listened> {
    const metadata = await this.#metadata(role, undefined);
    yield* this.#deps.llm.listen({ audio: input.audio, sampleRate: input.sampleRate, metadata, language: input.language }, site, signal);
  }

  /** The aeye selection for a call: its own choice, else its role's model on its role's provider, else selection by capability. */
  async #metadata(role: ModelRole | undefined, choice: ModelChoice | undefined): Promise<HubCallMetadata> {
    if (choice !== undefined) {
      if ('model' in choice) {
        // a system names a model as it was listed to it, `<provider>/<id>`: the provider itself knows only the id
        const listed = (await this.#deps.llm.models()).find((one) => `${one.provider}/${one.id}` === choice.model);
        return listed === undefined ? { model: choice.model } : { model: listed.id, provider: listed.provider };
      }
      if ('auto' in choice) return { weights: compactWeights(choice.auto) };
      const category = (await this.#deps.store.table('modelCategories').find({ where: { name: choice.category }, limit: 1 })).items[0];
      const first = category?.models[0];
      if (first === undefined) throw new NoModel(`The model category ${choice.category} has no models.`);
      return { model: first };
    }
    if (role === undefined) return {};
    const resolved = await this.#deps.roles.resolve(role);
    if (resolved === undefined) throw new NoModel(`No model is set for ${role} (an admin chooses one under model roles).`);
    return { model: resolved.model, provider: resolved.provider };
  }

  /** The bytes of a content ref. */
  #bytes(ref: ContentRef): Promise<Uint8Array> {
    return this.#deps.content.read(ref, 0, ref.size);
  }

  /** One image call: its pictures read and cleaned, the pictures made kept, and how its mask was used. */
  async #image(request: ImageRequest, metadata: HubCallMetadata, site: ModelSite, signal: AbortSignal, onDraft?: ImageCall['onDraft']): Promise<ModelForwardResult> {
    const [image, mask, references] = await Promise.all([
      request.image === undefined ? undefined : this.#picture(request.image, 'the picture to edit'),
      request.mask === undefined ? undefined : this.#picture(request.mask, 'the mask'),
      request.references === undefined ? undefined : Promise.all(request.references.map((ref, index) => this.#picture(ref, `reference ${index + 1}`))),
    ]);
    const out = await this.#deps.llm.image({
      ...imageSettings(request), metadata,
      ...(image === undefined ? {} : { image }), ...(mask === undefined ? {} : { mask }), ...(references === undefined ? {} : { references }),
      ...(request.drafts === undefined || onDraft === undefined ? {} : { drafts: request.drafts, onDraft }),
    }, site, signal);
    const images = await Promise.all(out.value.map((made) => this.#deps.content.put(made.bytes, made.mime)));
    // how the mask reached the model, by who served it (`none` without one)
    const served = mask === undefined ? undefined : servedModel(await this.#deps.llm.models(), out.provider ?? '', out.model);
    return { modality: 'image', images, mask: maskUseOf(served, mask !== undefined), ...receipt(out) };
  }

  /**
   * A picture to send a provider: refused over the largest the hub sends, and with its location and camera metadata
   * taken out (the stored original stays as it came).
   */
  async #picture(ref: ContentRef, what: string): Promise<MadeImage> {
    const max = this.#deps.maxImageInput ?? IMAGE_MAX_INPUT;
    if (ref.size > max) {
      throw new ImageTooLarge(`${upperFirst(what)} is ${megabytes(ref.size)}, over the ${megabytes(max)} the hub sends to an image model (FNLOOM_IMAGE_MAX_INPUT): make it smaller first.`);
    }
    return { bytes: stripImageMetadata(await this.#bytes(ref)).bytes, mime: ref.mime };
  }
}

/** An image call's settings as the engine takes them (its pictures and model choice aside). */
function imageSettings(request: ImageRequest): Omit<ImageCall, 'metadata'> {
  return {
    prompt: request.prompt,
    ...(request.size === undefined ? {} : { size: request.size }), ...(request.count === undefined ? {} : { count: request.count }),
    ...(request.quality === undefined ? {} : { quality: request.quality }), ...(request.background === undefined ? {} : { background: request.background }),
    ...(request.format === undefined ? {} : { format: request.format }), ...(request.seed === undefined ? {} : { seed: request.seed }),
    ...(request.fidelity === undefined ? {} : { fidelity: request.fidelity }),
  };
}

function upperFirst(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Bytes in megabytes, as messages say it. */
function megabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Selection weights with the absent ones left out. */
function compactWeights(auto: { cost?: number | undefined; speed?: number | undefined; accuracy?: number | undefined }): NonNullable<HubCallMetadata['weights']> {
  return { ...(auto.cost === undefined ? {} : { cost: auto.cost }), ...(auto.speed === undefined ? {} : { speed: auto.speed }), ...(auto.accuracy === undefined ? {} : { accuracy: auto.accuracy }) };
}

/** The record part of a forwarded result. */
function receipt<T>(out: Recorded<T>): Pick<ModelForwardResult, 'call' | 'cost' | 'model'> {
  return { call: out.call, cost: out.cost, model: out.model };
}
