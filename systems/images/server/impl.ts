/**
 * The images system's implementation. Images are hub records (`images/Image`, the person's own); each version holds
 * its picture as a hub resource under `images/<folder>/<version>-<hash>.<ext>` (the folder is made with the image,
 * since the hub gives a record its id only when it is first saved). Every write saves against the version read
 * (`expect`), and its undo puts each record back as it was, refused when someone changed it since. Model calls go
 * through the hub (`ctx.llm`: recorded, priced, budgeted), each estimated first and proposed to the person when over
 * the admin's `askOver`; local work is sharp's (`pictures.ts`). Shared copies (`images/SharedImage`) are read like the
 * person's own and changed only by sharing again.
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  Markup, RecordId, RecordVersionsPage, ResourceRecord, ResourceUri, hasPaint, markupNotes, jsonOf, type ContentRef, type ImageEstimate, type Json, type RunInfo, type UndoOutcome,
} from '@fnloom/core';
import { CallFailed, hub, parseValue, type Data, type FnCtx, type FnTypes, type ImageCallOptions, type Log, type ModelInput, type ModelOutput, type Proposals, type Resources, type StoredRecord, type SystemImpl } from '@fnloom/sdk';
import { z } from 'zod';
import {
  ASPECT_SIZES, DEFAULT_ASK_OVER, draftMessage, draftName, draftPath, images, type BeforeValue, type FileValue, type HowValue, type ImageOrigin, type ImageValue, type ImageViewValue, type ImagesContract,
  type LayerValue, type MarkupInputValue, type ModelPricesValue, type SharedValue, type StepValue, type WaitingValue,
} from '../shared/index.ts';
import type { ImagesSettings } from './env.ts';
import { EXTENSIONS, drawsMarks, flattened, forModel, markedCopy, maskPng, maskPngWhite, moveMarkup, probe, transformed, type Picture, type TransformOp } from './pictures.ts';
import { dollars, spendPreview, type SpendApprovals } from './spend.ts';
import type { Transfers } from './uploads.ts';

const { Image, SharedImage } = images.types;

/** A stored image: the person's own, or a shared copy. */
type AnyRecord = StoredRecord<ImageValue> | StoredRecord<SharedValue>;

/** The image model calls a run makes: the hub's (`ctx.llm`), or a test's. */
export interface ImageModels {
  image(input: ModelInput<'image'>, options?: ImageCallOptions): Promise<ModelOutput<'image'>>;
  estimateImage(input: ModelInput<'image'>): Promise<ImageEstimate>;
}

/** Everything the implementation is built from. */
export interface ImagesDeps {
  readonly settings: ImagesSettings;
  /** Moves a run's bytes to and from the hub. */
  readonly transfers: Transfers;
  /** The runs proposed for their cost. */
  readonly spend: SpendApprovals;
  /** A run's image models; the hub's (`ctx.llm`) when absent. */
  readonly models?: (ctx: { readonly llm: ImageModels }) => ImageModels;
  /** Makes a new image's folder key (tests pin it). */
  readonly folder?: () => string;
}

/** The parts of a run's ctx the helpers use. */
interface RunCtx extends Pick<FnCtx<FnTypes>, 'emit'> {
  readonly data: Data;
  readonly resources: Resources;
  readonly signal: AbortSignal;
  readonly run: RunInfo;
  readonly log: Log;
}

/** A run's ctx that keeps pictures. */
interface KeepCtx extends RunCtx {
  readonly fns: { importResource(args: { content: ContentRef; name: string; path?: string }): PromiseLike<unknown> };
}

/** A record id from a fn's text arg; `undefined` when it can't be one. */
function recordId(text: string): RecordId | undefined {
  const parsed = RecordId.safeParse(text.trim());
  return parsed.success ? parsed.data : undefined;
}

/** Whether a record is a shared copy. */
function isShared(record: AnyRecord): record is StoredRecord<SharedValue> {
  return 'sharedFrom' in record.value;
}

/** An image as fns return it: never its bytes. */
export function viewOf(record: AnyRecord): ImageViewValue {
  const value = record.value;
  return {
    id: record.id, title: value.title, about: value.about, tags: value.tags, version: record.version,
    file: { uri: value.file.uri, mime: value.file.mime, width: value.file.width, height: value.file.height },
    origin: value.origin,
    step: { kind: value.step.kind, ...(value.step.model === undefined ? {} : { model: value.step.model }), ...(value.step.cost === undefined ? {} : { cost: value.step.cost }) },
    ...(value.parent === undefined ? {} : { parent: value.parent }),
    markups: value.markups.map((layer) => layer.name),
    updatedAt: new Date(record.updatedAt),
    ...(isShared(record) ? { shared: { from: record.value.sharedFrom, by: record.value.sharedBy } } : {}),
  };
}

/** A stored version's value, when it is one. */
function valueOf(value: Json): ImageValue | undefined {
  try {
    return parseValue(Image, value);
  } catch {
    return undefined;
  }
}

/** An error's code, when it has one (the hub's refusals carry it). */
const Coded = z.object({ code: z.string() });

/** Whether a save failed because the record moved on past the version given. */
function movedOn(error: unknown): boolean {
  const code = Coded.safeParse(error).data?.code ?? (error instanceof CallFailed && error.error.class !== 'cancelled' ? error.error.code : undefined);
  return code === 'RECORD_MOVED_ON' || (error instanceof Error && error.message.includes('RECORD_MOVED_ON'));
}

/** A title from a prompt: its first words, up to about 60 characters. */
export function titleOf(prompt: string): string {
  const first = prompt.trim().split(/(?<=[.!?])\s|\n/)[0] ?? prompt;
  const words = first.replace(/[.!?,;:]+$/, '').split(/\s+/).filter((word) => word !== '');
  let title = '';
  for (const word of words) {
    if ((title + ' ' + word).trim().length > 60) { break; }
    title = `${title} ${word}`.trim();
  }
  title = title === '' ? 'Picture' : title;
  return title.charAt(0).toUpperCase() + title.slice(1);
}

/** The prompts kept for search: earlier ones, then this one, the newest kept when long. */
function promptsWith(earlier: string, prompt: string | undefined): string {
  const joined = prompt === undefined || prompt.trim() === '' ? earlier : earlier === '' ? prompt.trim() : `${earlier}\n${prompt.trim()}`;
  return joined.length > 8000 ? joined.slice(joined.length - 8000) : joined;
}

/** Tags as kept: trimmed, lowercase, each once. */
function tagsOf(tags: readonly string[] | undefined): string[] {
  return [...new Set((tags ?? []).map((tag) => tag.trim().toLowerCase()).filter((tag) => tag !== ''))];
}

/** The folder an image's files live in, from one of its files' uris. */
export function folderOfUri(uri: string): string | undefined {
  return /^hub:\/\/resources\/images\/([^/]+)\//.exec(uri)?.[1];
}

/** Where a picture came into the hub from, for a saved one's origin. */
function originOfUri(uri: string): ImageOrigin {
  return uri.startsWith('hub://resources/uploads/') ? 'uploaded' : 'imported';
}

/** A picture to work on: its bytes, and the library image it is (when it is one) or the resource it came from. */
interface Source {
  readonly picture: Picture;
  readonly uri: string;
  readonly name: string;
  readonly record?: AnyRecord;
}

/** Put an image back as it was before a write, item by item (newest first), against the version the write left. */
async function restore(data: Data, before: BeforeValue): Promise<UndoOutcome> {
  const done: string[] = [];
  for (const item of [...before.items].reverse()) {
    const id = recordId(item.id);
    if (id === undefined) { continue; }
    const now = await data.get(Image, id);
    if (now !== undefined && now.version !== item.after) {
      return { status: 'failed', error: { class: 'caller', code: 'RECORD_MOVED_ON', message: `"${now.value.title}" changed since (it is at version ${String(now.version)}): bring an earlier version back with images/revert instead.` } };
    }
    if (item.value === null) {
      if (now !== undefined) { await data.remove(Image, id); done.push(`removed "${now.value.title}"`); }
      continue;
    }
    try {
      await data.save(Image, item.value, now === undefined ? {} : { id, expect: item.after });
    } catch (error) {
      if (movedOn(error)) { return { status: 'failed', error: { class: 'caller', code: 'RECORD_MOVED_ON', message: `"${item.value.title}" changed since: bring an earlier version back with images/revert instead.` } }; }
      throw error;
    }
    done.push(`put "${item.value.title}" back as it was`);
  }
  return done.length === 0 ? { status: 'gone' } : { status: 'undone', summary: `${done.join('; ')}.`.replace(/^./, (c) => c.toUpperCase()) };
}

/** Put a shared copy back as it was before a share or unshare. */
async function restoreShared(data: Data, before: { id: string; value: SharedValue | null }): Promise<UndoOutcome> {
  const id = recordId(before.id);
  if (before.value === null) {
    return id !== undefined && (await data.remove(SharedImage, id)) ? { status: 'undone', summary: `Took shared image ${before.id} out of the shared library again.` } : { status: 'gone' };
  }
  const exists = id === undefined ? undefined : await data.get(SharedImage, id);
  await data.save(SharedImage, before.value, exists === undefined ? {} : { id: exists.id });
  return { status: 'undone', summary: `Put the shared "${before.value.title}" back as it was.` };
}

/** What a model call answered: its pictures, that it waits for the person to agree to its cost, or that no model can make it. */
type Called = { readonly made: ModelOutput<'image'>; readonly estimate?: ImageEstimate } | { readonly waiting: WaitingValue } | { readonly problem: string };

/** The words to give when the hub refused a call for want of an image model (its `NoModel`), else undefined. */
export function noModel(error: unknown): string | undefined {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const code = Coded.safeParse(error).data?.code ?? (error instanceof CallFailed && error.error.class !== 'cancelled' ? error.error.code : undefined) ?? '';
  if (!/NoModel|NO_MODEL|role-unset/i.test(`${code} ${error instanceof Error ? error.name : ''}`) && !/no model is set|has no models|no image model/i.test(message)) { return undefined; }
  return 'No image model is set up: an admin chooses one under Admin › Models › Roles (the image role), or the call can name a model the person has. Tell the person; nothing was made or spent.';
}

/** Build the images implementation. */
export function createImagesImpl(deps: ImagesDeps): SystemImpl<ImagesContract['defs']> {
  const s = deps.settings;
  const models = (ctx: { readonly llm: ImageModels }): ImageModels => deps.models?.(ctx) ?? ctx.llm;
  /**
   * The image models the person may use, each priced for one picture (the role's pick first); an edit is priced with a
   * tiny painted stand-in, as an edit sends a picture and a mask (estimates read sizes, not pixels).
   */
  async function priceModels(
    ctx: { readonly llm: ImageModels; readonly ai: () => Promise<{ readonly models: { list(): ReadonlyArray<{ readonly id: string; readonly name: string; readonly capabilities: ReadonlySet<string> }> } }> },
    args: { readonly quality?: ModelInput<'image'>['quality']; readonly size?: string | undefined },
    stand?: ContentRef,
  ): Promise<ModelPricesValue> {
    const ai = await ctx.ai();
    const listed = ai.models.list().filter((model) => model.capabilities.has('image') && model.id !== 'hub/auto');
    // the role's stand-in (`role/image`) is the admin's pick: listed first, as the default
    const ordered = [...listed.filter((model) => model.id.startsWith('role/')), ...listed.filter((model) => !model.id.startsWith('role/'))].slice(0, 40);
    const quality = args.quality ?? 'medium';
    const size = args.size ?? ASPECT_SIZES.square;
    const model = models(ctx);
    const items: ModelPricesValue['items'] = [];
    for (const info of ordered) {
      const role = info.id.startsWith('role/');
      try {
        const estimate = await model.estimateImage({ prompt: 'A picture', quality, size, count: 1, ...(role ? {} : { model: { model: info.id } }), ...(stand === undefined ? {} : { image: stand, mask: stand }) });
        items.push({ id: info.id, name: info.name, provider: estimate.provider, cost: estimate.cost, mask: estimate.mask, role });
      } catch (error) {
        items.push({ id: info.id, name: info.name, role, problem: error instanceof Error ? error.message : 'It could not be priced.' });
      }
    }
    return { items };
  }

  const newFolder = (): string => deps.folder?.() ?? `img_${randomUUID().replace(/-/g, '').slice(0, 20)}`;

  /** One image of the person's by id, or why not (a shared copy is refused: writes change only the person's own). */
  async function load(data: Data, id: string): Promise<StoredRecord<ImageValue> | string> {
    const record = recordId(id);
    if (record === undefined) { return `"${id}" is not an image id: ids look like rec_… (images/list or images/search give them).`; }
    const own = await data.get(Image, record);
    if (own !== undefined) { return own; }
    if ((await data.get(SharedImage, record)) !== undefined) { return `${id} is a copy in the shared library, which only its sharer changes by sharing again: make the person's own copy with images/copy and change that.`; }
    return `There is no image ${id} (it was deleted, or isn't the person's): find it with images/search.`;
  }

  /** One image to read: the person's own, or a copy in the shared library. */
  async function loadAny(data: Data, id: string): Promise<AnyRecord | string> {
    const record = recordId(id);
    if (record === undefined) { return `"${id}" is not an image id: ids look like rec_… (images/list or images/search give them).`; }
    return (await data.get(Image, record)) ?? (await data.get(SharedImage, record)) ?? `There is no image ${id} (it was deleted, or isn't the person's): find it with images/search.`;
  }

  /** A hub resource's picture, or why it can't be one. */
  async function resourcePicture(resources: Resources, text: string): Promise<{ picture: Picture; uri: string; name: string } | string> {
    const uri = ResourceUri.safeParse(text.trim());
    if (!uri.success) { return `"${text}" is neither an image id (rec_…) nor a resource uri (hub://resources/…).`; }
    const stat = await resources.stat(uri.data).catch(() => undefined);
    if (stat === undefined) { return `There is no resource ${text}.`; }
    if (stat.size !== undefined && stat.size > s.IMAGES_MAX_FILE) { return `${stat.name} is ${String(Math.round(stat.size / 1_000_000))} MB; pictures up to ${String(Math.round(s.IMAGES_MAX_FILE / 1_000_000))} MB are read.`; }
    const bytes = await resources.bytes(uri.data);
    const probed = await probe(bytes);
    if ('problem' in probed) { return `${stat.name} is not a picture that can be read (${probed.problem}).`; }
    return { picture: { bytes, mime: probed.mime, width: probed.width, height: probed.height }, uri: uri.data, name: stat.name };
  }

  /** A picture to work on: an image of the library (the person's own, or shared when `shared` allows), or any hub resource. */
  async function sourceOf(ctx: RunCtx, text: string, options: { shared: boolean }): Promise<Source | string> {
    const id = recordId(text);
    if (id !== undefined) {
      const record = options.shared ? await loadAny(ctx.data, text) : await load(ctx.data, text);
      if (typeof record === 'string') { return record; }
      const file = ResourceUri.safeParse(record.value.file.uri);
      if (!file.success) { return `${text}'s picture has no resource.`; }
      const bytes = await ctx.resources.bytes(file.data);
      const { mime, width, height } = record.value.file;
      return { picture: { bytes, mime, width, height }, uri: file.data, name: record.value.title, record };
    }
    return resourcePicture(ctx.resources, text);
  }

  /** Keep a picture as a version's hub resource (bytes already in the store pass `content`). */
  async function keepFile(ctx: KeepCtx, folder: string, version: number, picture: Picture, content?: ContentRef): Promise<FileValue> {
    const ref = content ?? await deps.transfers.upload(ctx.signal, picture.bytes, picture.mime);
    const hash = createHash('sha256').update(picture.bytes).digest('hex').slice(0, 12);
    const name = `${String(version)}-${hash}.${EXTENSIONS[picture.mime] ?? 'png'}`;
    const kept = ResourceRecord.parse(await ctx.fns.importResource({ content: ref, name, path: `images/${folder}` }));
    return { uri: kept.uri, mime: picture.mime, width: picture.width, height: picture.height, bytes: picture.bytes.byteLength };
  }

  /** A picture a model made: its bytes read back from the store, and what it is. */
  async function madePicture(ctx: RunCtx, ref: ContentRef): Promise<Picture> {
    const bytes = await deps.transfers.download(ctx.signal, ref);
    const probed = await probe(bytes);
    if ('problem' in probed) { throw new Error(`The model gave something that is not a picture (${probed.problem}).`); }
    return { bytes, mime: probed.mime === 'application/octet-stream' ? ref.mime : probed.mime, width: probed.width, height: probed.height };
  }

  /** A picture as an image model gets it: upright, no metadata, under the size limit, in the content store. */
  async function sent(ctx: RunCtx, picture: Picture): Promise<{ ref: ContentRef; picture: Picture }> {
    const ready = await forModel(picture, s.IMAGES_MAX_INPUT);
    return { ref: await deps.transfers.upload(ctx.signal, ready.bytes, ready.mime), picture: ready };
  }

  /** The common fields of a new image made in this run. */
  function fresh(ctx: RunCtx, fields: { title: string; about?: string; tags?: readonly string[]; prompt?: string; origin: ImageOrigin; step: StepValue; parent?: { id: string; version: number } | undefined; markups?: LayerValue[] }): Omit<ImageValue, 'file' | 'folder'> {
    return {
      title: fields.title.trim().slice(0, 200) || 'Picture', about: (fields.about ?? '').trim().slice(0, 500), tags: tagsOf(fields.tags), prompt: promptsWith('', fields.prompt),
      origin: fields.origin, step: fields.step, ...(fields.parent === undefined ? {} : { parent: fields.parent }), markups: fields.markups ?? [],
      ...(ctx.run.session === undefined ? {} : { chat: ctx.run.session }), madeBy: ctx.run.id,
    };
  }

  /** Save a new image whose first version holds `picture`. */
  async function createImage(ctx: KeepCtx, value: Omit<ImageValue, 'file' | 'folder'>, picture: Picture, content?: ContentRef, folderKey?: string): Promise<StoredRecord<ImageValue>> {
    const folder = folderKey ?? newFolder();
    const file = await keepFile(ctx, folder, 1, picture, content);
    const saved = await ctx.data.save(Image, { ...value, folder, file });
    await ctx.emit(images.events['image.created'], {
      image: saved.id, title: saved.value.title, how: value.step.kind, origin: value.origin, width: file.width, height: file.height, uri: file.uri, by: ctx.run.user.id,
      ...(value.step.model === undefined ? {} : { model: value.step.model }), ...(value.step.cost === undefined ? {} : { cost: value.step.cost }),
    });
    return saved;
  }

  /** Save a new version of an image over the version read; a problem when someone changed it meanwhile. */
  async function saveVersion(ctx: RunCtx, record: StoredRecord<ImageValue>, value: ImageValue): Promise<StoredRecord<ImageValue> | string> {
    let saved: StoredRecord<ImageValue>;
    try {
      saved = await ctx.data.save(Image, value, { id: record.id, expect: record.version });
    } catch (error) {
      if (movedOn(error)) { return `"${record.value.title}" changed since version ${String(record.version)} (someone edited it meanwhile): read it again and redo your change.`; }
      throw error;
    }
    const by = ctx.run.user.id;
    const step = value.step;
    const to = step.kind === 'revert' ? revertedTo.get(saved.id) : undefined;
    if (to !== undefined) {
      revertedTo.delete(saved.id);
      await ctx.emit(images.events['image.reverted'], { image: saved.id, title: saved.value.title, version: saved.version, to, by });
    } else {
      await ctx.emit(images.events['image.changed'], {
        image: saved.id, title: saved.value.title, how: step.kind, version: saved.version, uri: value.file.uri, by,
        ...(step.model === undefined ? {} : { model: step.model }), ...(step.cost === undefined ? {} : { cost: step.cost }),
      });
    }
    return saved;
  }

  /** The version a revert brings back, by image id, until its save tells `image.reverted`. */
  const revertedTo = new Map<string, number>();

  /** Tell a picture call that failed (`generation.failed`), never failing the run for it. */
  async function callFailed(ctx: RunCtx, fn: string, error: string, missing: boolean): Promise<void> {
    const how = fn === 'edit' || fn === 'variations' || fn === 'remove_background' ? fn : 'generate';
    await ctx.emit(images.events['generation.failed'], { run: ctx.run.id, how, error: error.length <= 500 ? error : `${error.slice(0, 499)}…`, noModel: missing });
  }

  /** The person's own image for a picture that isn't in the library yet (kept as it came), or the one it is. */
  async function ownImage(ctx: KeepCtx, source: Source): Promise<{ record: StoredRecord<ImageValue>; made: boolean }> {
    if (source.record !== undefined && !isShared(source.record)) { return { record: source.record, made: false }; }
    const record = await createImage(ctx, fresh(ctx, { title: source.name.replace(/\.[a-z0-9]+$/i, ''), origin: originOfUri(source.uri), step: { kind: 'import', note: `kept from ${source.uri}` } }), source.picture);
    return { record, made: true };
  }

  /** Marks from a markup arg: a saved layer's name, a markup resource's uri, or the marks themselves. */
  async function markupOf(ctx: RunCtx, input: MarkupInputValue, record: AnyRecord | undefined, size: { width: number; height: number }): Promise<Markup | string> {
    if (typeof input !== 'string') {
      const parsed = Markup.safeParse(input);
      return parsed.success ? parsed.data : `The marks don't fit: ${parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`;
    }
    const uri = ResourceUri.safeParse(input.trim());
    if (uri.success && input.includes('://')) {
      try {
        const parsed = Markup.safeParse(JSON.parse(await ctx.resources.text(uri.data)));
        return parsed.success ? parsed.data : `${input} holds no marks the edit can read.`;
      } catch {
        return `${input} could not be read as marks.`;
      }
    }
    const layer = record?.value.markups.find((item) => item.name.toLowerCase() === input.trim().toLowerCase() || item.id === input.trim());
    if (layer === undefined) {
      const names = record?.value.markups.map((item) => `"${item.name}"`).join(', ') ?? '';
      return names === '' ? `There is no markup layer "${input}" on this picture (it has none).` : `There is no markup layer "${input}"; this picture has ${names}.`;
    }
    const parsed = Markup.safeParse({ ...layer, width: layer.width || size.width, height: layer.height || size.height });
    return parsed.success ? parsed.data : `The layer "${input}" holds marks that can't be read.`;
  }

  /**
   * Make an image model call: estimate it, and when the estimate is over the admin's limit and the person hasn't
   * agreed to this run, propose it to them instead of spending. Drafts go out as the run's progress.
   */
  async function callModel(ctx: KeepCtx & Proposals & { readonly llm: ImageModels; readonly config: { askOver?: number | undefined } | undefined }, fn: string, args: object, input: ModelInput<'image'>, what: string, report: (fraction: number, message: string) => void, draftFolder: string): Promise<Called> {
    const model = models(ctx);
    const agreed = deps.spend.agreed(ctx.run.id);
    const limit = ctx.config?.askOver ?? DEFAULT_ASK_OVER;
    let estimate: ImageEstimate | undefined;
    if (!agreed) {
      try {
        estimate = await model.estimateImage(input);
      } catch (error) {
        const missing = noModel(error);
        if (missing !== undefined) { await callFailed(ctx, fn, missing, true); return { problem: missing }; }
        throw error;
      }
      // a limit of 0 asks before every call, even one estimated at nothing
      if (limit === 0 || estimate.cost > limit) {
        const proposed = await ctx.propose(fn, jsonOf(args), { preview: spendPreview(what, input.prompt, estimate, limit), approver: 'person', ...(ctx.run.session === undefined ? {} : { chat: ctx.run.session }) });
        deps.spend.proposed(proposed.run, estimate.cost);
        ctx.log.info('images.spend.asked', { run: proposed.run, cost: estimate.cost, limit });
        await ctx.emit(images.events['spend.asked'], { run: ctx.run.id, proposed: proposed.run, what, model: estimate.model, estimate: estimate.cost, limit });
        return {
          waiting: {
            run: proposed.run, cost: estimate.cost,
            says: `${what} would cost about ${dollars(estimate.cost)} on ${estimate.model}, over the ${dollars(limit)} the admin set for asking first, so it waits for the person to agree in the chat. Tell them what it will cost and end your turn; once they agree it runs and its card shows the pictures, and if they decline you are told why.`,
          },
        };
      }
    }
    const drafts = input.drafts ?? 0;
    // each draft is kept as a hub resource beside the image's versions (the app draws hub resources, not content refs)
    // and its uri reported as progress, in order; they stay as small files in the image's folder until the hub removes
    // them in the background, some hours after the run has ended (see `draftName`)
    let kept: Promise<void> = Promise.resolve();
    const onDraft = (draft: ContentRef, index: number): void => {
      kept = kept.then(async () => {
        const stored = ResourceRecord.parse(await ctx.fns.importResource({ content: draft, name: draftName(ctx.run.id, index), path: draftPath(draftFolder) }));
        report(Math.min(0.9, (index + 1) / (drafts + 1)), draftMessage(stored.uri, index, drafts));
      }).catch((error: unknown) => { ctx.log.warn('images.draft.unkept', { problem: error instanceof Error ? error.message : String(error) }); });
    };
    let made: ModelOutput<'image'>;
    try {
      made = await model.image(input, drafts === 0 ? {} : { onDraft });
    } catch (error) {
      const missing = noModel(error);
      if (missing !== undefined) { await callFailed(ctx, fn, missing, true); return { problem: missing }; }
      if (!ctx.signal.aborted) { await callFailed(ctx, fn, error instanceof Error ? error.message : String(error), false); }
      throw error;
    } finally {
      await kept;
    }
    return { made, ...(estimate === undefined ? {} : { estimate }) };
  }

  /** How many drafts a call asks for: two while a person watches a single picture being made. */
  function draftsFor(run: RunInfo, count: number): number {
    return run.watched === true && count === 1 ? 2 : 0;
  }

  /** The references a call sends: each picture made ready for a model, or why one can't be read. */
  async function referencesOf(ctx: RunCtx, list: readonly string[] | undefined): Promise<ContentRef[] | string> {
    const refs: ContentRef[] = [];
    for (const [index, text] of (list ?? []).entries()) {
      const source = await sourceOf(ctx, text, { shared: true });
      if (typeof source === 'string') { return `references.${String(index)}: ${source}`; }
      refs.push((await sent(ctx, source.picture)).ref);
    }
    return refs;
  }

  /** New images from a model's pictures (generate, variations), each a first version. */
  async function newImages(ctx: KeepCtx, made: ModelOutput<'image'>, make: (index: number) => Omit<ImageValue, 'file' | 'folder'>, firstFolder?: string): Promise<StoredRecord<ImageValue>[]> {
    const saved: StoredRecord<ImageValue>[] = [];
    for (const [index, ref] of made.images.entries()) {
      saved.push(await createImage(ctx, make(index), await madePicture(ctx, ref), ref, index === 0 ? firstFolder : undefined));
    }
    return saved;
  }

  /** The words `how` says about an edit's marks. */
  function howOf(mask: HowValue['mask'], marked: boolean): HowValue {
    const says = mask === 'real'
      ? 'The painted area went to the model as a real mask: the change stays inside it.'
      : mask === 'described' ? 'The model takes no real mask: the painted area was described to it with the marked copy, so the change may spill outside it.'
        : mask === 'dropped' ? 'The model takes no mask at all: it saw only the marked copy and the notes, so the change may spill outside the marks.'
          : marked ? 'No area was painted: the model saw the marked copy and the numbered notes.' : 'No marks were sent.';
    return { mask, marked, says };
  }

  /**
   * An edit by a model (edit, remove_background): the picture (and its marks) sent, the first picture back as a new
   * version (or a new image with `asNew`), the others as new images.
   */
  async function modelEdit(
    ctx: KeepCtx & Proposals & { readonly llm: ImageModels; readonly config: { askOver?: number | undefined } | undefined },
    fn: string,
    args: object,
    request: { image: string; prompt: string; markup?: MarkupInputValue | undefined; references?: readonly string[] | undefined; keep?: 'low' | 'high' | undefined; count?: number | undefined; quality?: 'low' | 'medium' | 'high' | undefined; asNew?: boolean | undefined; model?: string | undefined; expect?: number | undefined; background?: 'transparent' | undefined },
    step: { kind: 'edit' | 'background'; what: string },
    report: (fraction: number, message: string) => void,
  ): Promise<{ problem: { path: string; message: string } } | { failed: string } | { waiting: WaitingValue } | { result: { image: ImageViewValue; others: ImageViewValue[]; before: { uri: string; version: number }; model: string; cost: number; how?: HowValue; note?: string }; undo: BeforeValue }> {
    const source = await sourceOf(ctx, request.image, { shared: false });
    if (typeof source === 'string') { return { problem: { path: 'image', message: source } }; }
    if (request.expect !== undefined && source.record !== undefined && source.record.version !== request.expect) {
      return { problem: { path: 'expect', message: `The image is at version ${String(source.record.version)}, not ${String(request.expect)} (it changed since you read it): read it again.` } };
    }
    let marks: Markup | undefined;
    if (request.markup !== undefined) {
      const read = await markupOf(ctx, request.markup, source.record, source.picture);
      if (typeof read === 'string') { return { problem: { path: 'markup', message: read } }; }
      marks = read;
    }
    const refs = await referencesOf(ctx, request.references);
    if (typeof refs === 'string') { return { problem: { path: 'references', message: refs } }; }
    const main = await sent(ctx, source.picture);
    const notes = marks === undefined ? [] : markupNotes(marks);
    // Replicate's fill models read white as "change here"; the others (OpenAI's) a see-through area: ask who would serve it
    let white = false;
    if (marks !== undefined && hasPaint(marks)) {
      try {
        const serving = await models(ctx).estimateImage({ prompt: request.prompt, image: main.ref, mask: main.ref, ...(request.model === undefined ? {} : { model: { model: request.model } }) });
        white = serving.provider === 'replicate';
      } catch (error) {
        const missing = noModel(error);
        if (missing !== undefined) { return { failed: missing }; }
        throw error;
      }
    }
    const maskBytes = marks === undefined ? undefined : white ? await maskPngWhite(marks, main.picture.width, main.picture.height) : await maskPng(marks, main.picture.width, main.picture.height);
    const mask = maskBytes === undefined ? undefined : await deps.transfers.upload(ctx.signal, maskBytes, 'image/png');
    const marked = marks !== undefined && (drawsMarks(marks) || hasPaint(marks)) ? (await sent(ctx, { ...source.picture, bytes: await markedCopy(source.picture, marks), mime: 'image/png' })).ref : undefined;
    const prompt = [
      request.prompt.trim(),
      ...(marked === undefined ? [] : [
        '',
        `The second picture is the same picture with marks drawn on it to show where and what to change; it is a guide only.${maskBytes === undefined ? '' : ' The painted (tinted) area is the only part that may change.'} Change only the marked areas, keep everything else as it is, and leave the marks, numbers and tint themselves out of the result.`,
        ...(notes.length === 0 ? [] : ['The numbered marks mean:', ...notes]),
      ]),
    ].join('\n');
    const count = request.count ?? 1;
    const input: ModelInput<'image'> = {
      prompt, image: main.ref, count, quality: request.quality ?? 'medium',
      ...(mask === undefined ? {} : { mask }),
      ...(marked === undefined && refs.length === 0 ? {} : { references: [...(marked === undefined ? [] : [marked]), ...refs] }),
      fidelity: request.keep ?? 'high',
      ...(request.background === undefined ? {} : { background: request.background, format: 'png' as const }),
      ...(request.model === undefined ? {} : { model: { model: request.model } }),
      drafts: draftsFor(ctx.run, count),
    };
    const editsInPlace = request.asNew !== true && source.record !== undefined && !isShared(source.record);
    const newFolderKey = newFolder();
    const draftFolder = editsInPlace ? source.record.value.folder : newFolderKey;
    const called = await callModel(ctx, fn, args, input, step.what, report, draftFolder);
    if ('problem' in called) { return { failed: called.problem }; }
    if ('waiting' in called) { return { waiting: called.waiting }; }
    const made = called.made;
    const [first, ...rest] = made.images;
    if (first === undefined) { throw new Error('The model gave no picture back.'); }
    const how = marks === undefined ? undefined : howOf(made.mask ?? (mask === undefined ? 'none' : 'real'), marked !== undefined);
    const stepValue: StepValue = {
      kind: step.kind, prompt: request.prompt, ...(marks === undefined ? {} : { markup: marks }), model: made.model, cost: made.cost / Math.max(1, made.images.length), call: made.call,
      ...(how === undefined ? {} : { mask: how.mask }),
    };
    const picture = await madePicture(ctx, first);
    const items: BeforeValue['items'] = [];
    let image: StoredRecord<ImageValue>;
    let before: { uri: string; version: number };
    if (request.asNew === true || source.record === undefined) {
      const parent = source.record === undefined ? undefined : { id: source.record.id, version: source.record.version };
      const base = source.record?.value;
      image = await createImage(ctx, fresh(ctx, {
        title: base === undefined ? `${source.name.replace(/\.[a-z0-9]+$/i, '')} (${step.kind === 'background' ? 'cut out' : 'edited'})` : `${base.title} (${step.kind === 'background' ? 'cut out' : 'edited'})`,
        about: base?.about ?? '', tags: base?.tags ?? [], prompt: promptsWith(base?.prompt ?? '', request.prompt), origin: 'edited', step: stepValue, parent,
      }), picture, first, newFolderKey);
      items.push({ id: image.id, value: null, after: image.version });
      before = { uri: source.uri, version: source.record?.version ?? 1 };
    } else {
      const record = source.record;
      if (isShared(record)) { return { problem: { path: 'image', message: 'A shared copy is changed only by its sharer: make the person\'s own with images/copy.' } }; }
      const file = await keepFile(ctx, record.value.folder, record.version + 1, picture, first);
      // marks drawn on the old picture still fit a picture of the same shape; a new shape drops them from what is drawn
      const saved = await saveVersion(ctx, record, { ...record.value, file, step: stepValue, prompt: promptsWith(record.value.prompt, request.prompt) });
      if (typeof saved === 'string') { return { problem: { path: 'image', message: saved } }; }
      image = saved;
      items.push({ id: saved.id, value: record.value, after: saved.version });
      before = { uri: record.value.file.uri, version: record.version };
    }
    const others: StoredRecord<ImageValue>[] = [];
    for (const ref of rest) {
      const other = await createImage(ctx, fresh(ctx, { title: `${image.value.title} (another take)`, about: image.value.about, tags: image.value.tags, prompt: image.value.prompt, origin: 'edited', step: stepValue, parent: { id: image.id, version: image.version } }), await madePicture(ctx, ref), ref);
      others.push(other);
      items.push({ id: other.id, value: null, after: other.version });
    }
    const crop = marks?.shapes.some((shape) => shape.kind === 'crop') === true ? 'A crop box in the marks is not part of an edit: crop with images/transform.' : undefined;
    ctx.log.info('images.edited', { id: image.id, model: made.model, cost: made.cost, mask: how?.mask ?? 'none' });
    return {
      result: { image: viewOf(image), others: others.map(viewOf), before, model: made.model, cost: made.cost, ...(how === undefined ? {} : { how }), ...(crop === undefined ? {} : { note: crop }) },
      undo: { items },
    };
  }

  /** A local change (transform, flatten): the new picture as a new version, or a new image with `asNew`. */
  async function localChange(ctx: KeepCtx, source: Source, picture: Picture, options: { asNew: boolean; step: StepValue; markups?: (layers: LayerValue[]) => LayerValue[]; label: string }): Promise<{ problem: string } | { image: StoredRecord<ImageValue>; before: { uri: string; version: number }; undo: BeforeValue }> {
    const record = source.record !== undefined && !isShared(source.record) ? source.record : undefined;
    if (options.asNew || record === undefined) {
      const base = source.record?.value;
      const image = await createImage(ctx, fresh(ctx, {
        title: `${base?.title ?? source.name.replace(/\.[a-z0-9]+$/i, '')} (${options.label})`, about: base?.about ?? '', tags: base?.tags ?? [], prompt: base?.prompt ?? '',
        origin: base?.origin ?? originOfUri(source.uri), step: options.step,
        parent: source.record === undefined ? undefined : { id: source.record.id, version: source.record.version },
        markups: options.markups?.(base?.markups ?? []) ?? [],
      }), picture);
      return { image, before: { uri: source.uri, version: source.record?.version ?? 1 }, undo: { items: [{ id: image.id, value: null, after: image.version }] } };
    }
    const file = await keepFile(ctx, record.value.folder, record.version + 1, picture);
    const saved = await saveVersion(ctx, record, { ...record.value, file, step: options.step, markups: options.markups?.(record.value.markups) ?? record.value.markups });
    if (typeof saved === 'string') { return { problem: saved }; }
    return { image: saved, before: { uri: record.value.file.uri, version: record.version }, undo: { items: [{ id: saved.id, value: record.value, after: saved.version }] } };
  }

  /** A version's value, from the hub's history (newest first, a page at a time). */
  async function versionOf(versions: (args: { type: `${string}/${string}`; id: RecordId; limit?: number; cursor?: string }) => PromiseLike<unknown>, id: RecordId, number: number): Promise<ImageValue | undefined> {
    let cursor: string | undefined;
    do {
      const page = RecordVersionsPage.parse(await versions({ type: Image.name, id, limit: 200, ...(cursor === undefined ? {} : { cursor }) }));
      const found = page.items.find((item) => item.number === number);
      if (found !== undefined) { return found.change === 'removed' ? undefined : valueOf(found.value); }
      if (page.items.some((item) => item.number < number)) { return undefined; }
      cursor = page.cursor;
    } while (cursor !== undefined);
    return undefined;
  }

  /** Whether an arg check of `expect` fails for a record. */
  function staleProblem(record: AnyRecord | undefined, expect: number | undefined): string | undefined {
    return expect !== undefined && record !== undefined && record.version !== expect
      ? `The image is at version ${String(record.version)}, not ${String(expect)} (it changed since you read it): read it again and redo your change.` : undefined;
  }

  return {
    // the config page's check: prices the hub's image models; nothing is called or spent
    actions: {
      price_models: (_input, ctx) => priceModels(ctx, {}),
    },
    fns: {
      generate: {
        async run(args, ctx) {
          const refs = await referencesOf(ctx, args.references);
          if (typeof refs === 'string') { return ctx.invalid([{ path: 'references', message: refs }]); }
          const count = args.count ?? 1;
          const input: ModelInput<'image'> = {
            prompt: args.prompt, size: args.size ?? ASPECT_SIZES[args.aspect ?? 'square'], count, quality: args.quality ?? 'medium',
            ...(args.background === undefined ? {} : { background: args.background }), ...(args.background === 'transparent' ? { format: 'png' as const } : {}),
            ...(refs.length === 0 ? {} : { references: refs }), ...(args.model === undefined ? {} : { model: { model: args.model } }),
            drafts: draftsFor(ctx.run, count),
          };
          const folder = newFolder();
          const called = await callModel(ctx, 'generate', args, input, count === 1 ? 'Make a picture' : `Make ${String(count)} pictures`, (fraction, message) => { ctx.progress.set(fraction, message); }, folder);
          if ('problem' in called) { return ctx.fail('caller', called.problem, { code: 'NO_IMAGE_MODEL' }); }
          if ('waiting' in called) { return ctx.done({ images: [], cost: 0, waiting: called.waiting }); }
          const made = called.made;
          const title = args.title ?? titleOf(args.prompt);
          const saved = await newImages(ctx, made, (index) => fresh(ctx, {
            title: made.images.length > 1 ? `${title} (${String(index + 1)})` : title, tags: args.tags ?? [], prompt: args.prompt, origin: 'generated',
            step: { kind: 'generate', prompt: args.prompt, model: made.model, cost: made.cost / Math.max(1, made.images.length), call: made.call },
          }), folder);
          ctx.log.info('images.generated', { count: saved.length, model: made.model, cost: made.cost });
          return ctx.done({ images: saved.map(viewOf), model: made.model, cost: made.cost }, { undo: { items: saved.map((record) => ({ id: record.id, value: null, after: record.version })) } });
        },
        undo: (payload, ctx) => restore(ctx.data, payload),
      },
      edit: {
        async run(args, ctx) {
          const edited = await modelEdit(ctx, 'edit', args, args, { kind: 'edit', what: 'Edit the picture' }, (fraction, message) => { ctx.progress.set(fraction, message); });
          if ('problem' in edited) { return ctx.invalid([edited.problem]); }
          if ('failed' in edited) { return ctx.fail('caller', edited.failed, { code: 'NO_IMAGE_MODEL' }); }
          if ('waiting' in edited) { return ctx.done({ others: [], cost: 0, waiting: edited.waiting }); }
          return ctx.done(edited.result, { undo: edited.undo });
        },
        undo: (payload, ctx) => restore(ctx.data, payload),
      },
      remove_background: {
        async run(args, ctx) {
          const prompt = 'Remove the background completely: keep only the main subject, exactly as it is (same shape, edges, colors and details), on a fully transparent background. Add nothing.';
          const edited = await modelEdit(ctx, 'remove_background', args, { image: args.image, prompt, asNew: args.asNew, model: args.model, expect: args.expect, background: 'transparent', keep: 'high' }, { kind: 'background', what: 'Remove the background' }, (fraction, message) => { ctx.progress.set(fraction, message); });
          if ('problem' in edited) { return ctx.invalid([edited.problem]); }
          if ('failed' in edited) { return ctx.fail('caller', edited.failed, { code: 'NO_IMAGE_MODEL' }); }
          if ('waiting' in edited) { return ctx.done({ others: [], cost: 0, waiting: edited.waiting }); }
          return ctx.done(edited.result, { undo: edited.undo });
        },
        undo: (payload, ctx) => restore(ctx.data, payload),
      },
      variations: {
        async run(args, ctx) {
          const source = await sourceOf(ctx, args.image, { shared: true });
          if (typeof source === 'string') { return ctx.invalid([{ path: 'image', message: source }]); }
          const count = args.count ?? 3;
          const lot = args.change === 'a lot';
          const main = await sent(ctx, source.picture);
          const prompt = [
            lot ? 'Make a fresh take on this picture: the same idea and subject, with a new composition, angle or setting.' : 'Make a variation of this picture: keep its subject, composition, colors and style, and change small details.',
            ...(args.prompt === undefined || args.prompt.trim() === '' ? [] : [`Also: ${args.prompt.trim()}`]),
          ].join(' ');
          const input: ModelInput<'image'> = { prompt, image: main.ref, count, quality: args.quality ?? 'medium', fidelity: lot ? 'low' : 'high', ...(args.model === undefined ? {} : { model: { model: args.model } }) };
          const called = await callModel(ctx, 'variations', args, input, `Make ${String(count)} variation${count === 1 ? '' : 's'}`, (fraction, message) => { ctx.progress.set(fraction, message); }, newFolder());
          if ('problem' in called) { return ctx.fail('caller', called.problem, { code: 'NO_IMAGE_MODEL' }); }
          if ('waiting' in called) { return ctx.done({ images: [], cost: 0, waiting: called.waiting }); }
          const made = called.made;
          const base = source.record?.value;
          const title = base?.title ?? source.name.replace(/\.[a-z0-9]+$/i, '');
          const parent = source.record === undefined ? undefined : { id: source.record.id, version: source.record.version };
          const saved = await newImages(ctx, made, (index) => fresh(ctx, {
            title: `${title} (variation ${String(index + 1)})`, about: base?.about ?? '', tags: base?.tags ?? [], prompt: promptsWith(base?.prompt ?? '', args.prompt), origin: 'generated',
            step: { kind: 'variation', prompt, model: made.model, cost: made.cost / Math.max(1, made.images.length), call: made.call }, parent,
          }));
          return ctx.done({
            images: saved.map(viewOf), model: made.model, cost: made.cost,
            ...(parent === undefined ? { note: 'The picture is not in the library, so the variations name no parent.' } : {}),
          }, { undo: { items: saved.map((record) => ({ id: record.id, value: null, after: record.version })) } });
        },
        undo: (payload, ctx) => restore(ctx.data, payload),
      },
      transform: {
        async run(args, ctx) {
          const source = await sourceOf(ctx, args.image, { shared: false });
          if (typeof source === 'string') { return ctx.invalid([{ path: 'image', message: source }]); }
          const stale = staleProblem(source.record, args.expect);
          if (stale !== undefined) { return ctx.invalid([{ path: 'expect', message: stale }]); }
          const ops: TransformOp[] = args.ops.map((op) => ({ ...op, ...(op.box === undefined ? {} : { box: [op.box[0], op.box[1], op.box[2], op.box[3]] as const }) }));
          const done = await transformed(source.picture, ops, s.IMAGES_MAX_SIDE);
          if ('problem' in done) { return ctx.invalid([{ path: `ops.${String(done.at)}`, message: done.problem }]); }
          let dropped = 0;
          const changed = await localChange(ctx, source, done.picture, {
            asNew: args.asNew === true, label: 'changed', step: { kind: 'transform', note: done.notes.join(', ') },
            markups: (layers) => layers.flatMap((layer) => {
              const moved = moveMarkup(layer, done.moved);
              if (moved === undefined) { dropped += 1; return []; }
              return [moved];
            }),
          });
          if ('problem' in changed) { return ctx.invalid([{ path: 'image', message: changed.problem }]); }
          const note = [done.notes.join(', '), ...(dropped === 0 ? [] : [`${String(dropped)} markup layer${dropped === 1 ? '' : 's'} could not follow the change and were left out of this version.`])].join('. ');
          return ctx.done({ image: viewOf(changed.image), before: changed.before, note }, { undo: changed.undo });
        },
        undo: (payload, ctx) => restore(ctx.data, payload),
      },
      mark: {
        async run(args, ctx) {
          const source = await sourceOf(ctx, args.image, { shared: false });
          if (typeof source === 'string') { return ctx.invalid([{ path: 'image', message: source }]); }
          const stale = staleProblem(source.record, args.expect);
          if (stale !== undefined) { return ctx.invalid([{ path: 'expect', message: stale }]); }
          const name = (args.name ?? 'Notes').trim();
          const parsed = Markup.safeParse({ width: source.picture.width, height: source.picture.height, shapes: args.shapes });
          if (!parsed.success) { return ctx.invalid(parsed.error.issues.map((issue) => ({ path: ['shapes', ...issue.path.slice(1).map(String)].join('.'), message: issue.message }))); }
          const own = await ownImage(ctx, source);
          const record = own.record;
          const existing = record.value.markups.find((layer) => layer.name.toLowerCase() === name.toLowerCase());
          const layer: LayerValue | undefined = parsed.data.shapes.length === 0 ? undefined : { id: existing?.id ?? `mk_${randomUUID().replace(/-/g, '').slice(0, 12)}`, name, width: parsed.data.width, height: parsed.data.height, shapes: parsed.data.shapes, by: ctx.run.caller === ctx.run.user.id ? 'person' : 'model' };
          if (layer === undefined && existing === undefined) { return ctx.invalid([{ path: 'shapes', message: `There is no layer "${name}" to remove: give the marks to draw.` }]); }
          const markups = [...record.value.markups.filter((item) => item !== existing), ...(layer === undefined ? [] : [layer])];
          const saved = await saveVersion(ctx, record, { ...record.value, markups, step: { kind: 'mark', note: layer === undefined ? `removed the marks "${name}"` : `marked "${name}"` } });
          if (typeof saved === 'string') { return ctx.invalid([{ path: 'image', message: saved }]); }
          const items: BeforeValue['items'] = own.made ? [{ id: saved.id, value: null, after: saved.version }] : [{ id: saved.id, value: record.value, after: saved.version }];
          return ctx.done({ image: viewOf(saved), ...(layer === undefined ? {} : { markup: layer }), notes: layer === undefined ? [] : markupNotes(layer) }, { undo: { items } });
        },
        undo: (payload, ctx) => restore(ctx.data, payload),
      },
      flatten: {
        async run(args, ctx) {
          const source = await sourceOf(ctx, args.image, { shared: true });
          if (typeof source === 'string') { return ctx.invalid([{ path: 'image', message: source }]); }
          const stale = staleProblem(source.record, args.expect);
          if (stale !== undefined) { return ctx.invalid([{ path: 'expect', message: stale }]); }
          const marks = await markupOf(ctx, args.markup, source.record, source.picture);
          if (typeof marks === 'string') { return ctx.invalid([{ path: 'markup', message: marks }]); }
          const picture = await flattened(source.picture, marks);
          const asNew = args.asNew !== false || source.record === undefined || isShared(source.record);
          const changed = await localChange(ctx, source, picture, { asNew, label: 'marked', step: { kind: 'flatten', note: `marks drawn in${marks.name === undefined ? '' : ` ("${marks.name}")`}` } });
          if ('problem' in changed) { return ctx.invalid([{ path: 'image', message: changed.problem }]); }
          return ctx.done({ image: viewOf(changed.image), before: changed.before }, { undo: changed.undo });
        },
        undo: (payload, ctx) => restore(ctx.data, payload),
      },
      save: {
        async run(args, ctx) {
          const found = await resourcePicture(ctx.resources, args.uri);
          if (typeof found === 'string') { return ctx.invalid([{ path: 'uri', message: found }]); }
          const record = await createImage(ctx, fresh(ctx, {
            title: args.title ?? found.name.replace(/\.[a-z0-9]+$/i, ''), ...(args.about === undefined ? {} : { about: args.about }), tags: args.tags ?? [],
            origin: originOfUri(found.uri), step: { kind: 'import', note: `kept from ${found.uri}` },
          }), found.picture);
          return ctx.done({ image: viewOf(record) }, { undo: { items: [{ id: record.id, value: null, after: record.version }] } });
        },
        undo: (payload, ctx) => restore(ctx.data, payload),
      },
      read: {
        async run(args, ctx) {
          const record = await loadAny(ctx.data, args.image);
          if (typeof record === 'string') { return ctx.invalid([{ path: 'image', message: record }]); }
          let value: ImageValue = record.value;
          if (args.version !== undefined && args.version !== record.version) {
            if (isShared(record)) { return ctx.invalid([{ path: 'version', message: 'A shared copy keeps only its latest version here.' }]); }
            const older = await versionOf(ctx.fns.versions, record.id, args.version);
            if (older === undefined) { return ctx.invalid([{ path: 'version', message: `${args.image} has no version ${String(args.version)}; images/versions lists them.` }]); }
            value = older;
          }
          ctx.expose(hub.fns.resource_send);
          const notes = value.markups.flatMap((layer) => markupNotes(layer).map((line) => `${layer.name}: ${line}`));
          return ctx.done({
            image: viewOf(record), version: args.version ?? record.version, uri: value.file.uri, versions: record.version,
            ...(value.step.prompt === undefined ? {} : { prompt: value.step.prompt }), markups: value.markups, notes,
          });
        },
      },
      list: {
        async run(args, ctx) {
          const filters = [
            ...(args.origin === undefined ? [] : [{ field: 'origin', op: 'is' as const, value: args.origin }]),
            ...(args.tag === undefined ? [] : [{ field: 'tags', op: 'contains' as const, value: args.tag.toLowerCase() }]),
          ];
          const query = { query: { filters, limit: args.limit ?? 20, ...(args.cursor === undefined ? {} : { cursor: args.cursor }) } };
          const page = args.library === 'shared' ? await ctx.data.find(SharedImage, query) : await ctx.data.find(Image, query);
          return ctx.done({ items: page.items.map(viewOf), ...(page.cursor === undefined ? {} : { cursor: page.cursor }) });
        },
      },
      search: {
        async run(args, ctx) {
          const filters = [
            ...(args.origin === undefined ? [] : [{ field: 'origin', op: 'is' as const, value: args.origin }]),
            ...(args.tag === undefined ? [] : [{ field: 'tags', op: 'contains' as const, value: args.tag.toLowerCase() }]),
          ];
          const limit = args.limit ?? 10;
          const shared = args.library === 'shared';
          const page = shared ? await ctx.data.find(SharedImage, { search: args.query, query: { filters, limit } }) : await ctx.data.find(Image, { search: args.query, query: { filters, limit } });
          const hits: Array<{ image: ImageViewValue; by: 'words' | 'picture' }> = page.items.map((record: AnyRecord) => ({ image: viewOf(record), by: 'words' as const }));
          if (!shared && hits.length < limit) {
            // the pictures themselves, by meaning, where the hub keeps an image index of its resources
            try {
              const found = z.array(z.object({ uri: z.string() })).parse(await ctx.fns.searchResources({ query: args.query, roots: ['hub://resources/images/'], limit: limit * 2 }));
              const folders = [...new Set(found.map((hit) => folderOfUri(hit.uri)).filter((folder): folder is string => folder !== undefined))];
              for (const folder of folders) {
                if (hits.length >= limit) { break; }
                const match = (await ctx.data.find(Image, { query: { filters: [...filters, { field: 'folder', op: 'is', value: folder }], limit: 1 } })).items[0];
                if (match !== undefined && !hits.some((hit) => hit.image.id === match.id)) { hits.push({ image: viewOf(match), by: 'picture' }); }
              }
            } catch (error) {
              if (!(error instanceof CallFailed)) { throw error; }
              ctx.log.debug('images.search.pictures', { problem: error.message });
            }
          }
          return ctx.done({ hits });
        },
      },
      models: {
        async run(args, ctx) {
          // an edit is priced with a picture and a mask as an edit sends them (a tiny stand-in: estimates read sizes, not pixels)
          const stand = args.edit === true ? await deps.transfers.upload(ctx.signal, await maskPng({ shapes: [{ id: 'p', kind: 'area', points: [[0.5, 0.5]] }] }, 8, 8) ?? new Uint8Array(), 'image/png') : undefined;
          return ctx.done(await priceModels(ctx, args, stand));
        },
      },
      versions: {
        async run(args, ctx) {
          const id = recordId(args.image);
          if (id === undefined) { return ctx.invalid([{ path: 'image', message: `"${args.image}" is not an image id.` }]); }
          const page = RecordVersionsPage.parse(await ctx.fns.versions({ type: Image.name, id, limit: args.limit ?? 20 }));
          const items = page.items.map((item) => {
            const value = valueOf(item.value);
            return {
              version: item.number, change: item.change, at: new Date(item.at),
              ...(item.by === undefined ? {} : { by: item.by }), ...(item.run === undefined ? {} : { run: item.run }),
              ...(value === undefined ? {} : {
                kind: value.step.kind, ...(value.step.prompt === undefined ? {} : { prompt: value.step.prompt }), ...(value.step.model === undefined ? {} : { model: value.step.model }),
                ...(value.step.cost === undefined ? {} : { cost: value.step.cost }), uri: value.file.uri, width: value.file.width, height: value.file.height,
              }),
            };
          });
          if (items.length === 0) { return ctx.invalid([{ path: 'image', message: `There is no image ${args.image}.` }]); }
          return ctx.done({ items });
        },
      },
      revert: {
        async run(args, ctx) {
          const record = await load(ctx.data, args.image);
          if (typeof record === 'string') { return ctx.invalid([{ path: 'image', message: record }]); }
          if (args.version === record.version) { return ctx.invalid([{ path: 'version', message: `Version ${String(args.version)} is already the newest.` }]); }
          const older = await versionOf(ctx.fns.versions, record.id, args.version);
          if (older === undefined) { return ctx.invalid([{ path: 'version', message: `${args.image} has no version ${String(args.version)}; images/versions lists them.` }]); }
          const value: ImageValue = { ...record.value, title: older.title, about: older.about, tags: older.tags, file: older.file, markups: older.markups, step: { kind: 'revert', note: `version ${String(args.version)} brought back` } };
          revertedTo.set(record.id, args.version);
          const saved = await saveVersion(ctx, record, value);
          revertedTo.delete(record.id);
          if (typeof saved === 'string') { return ctx.invalid([{ path: 'image', message: saved }]); }
          return ctx.done({ image: viewOf(saved), before: { uri: record.value.file.uri, version: record.version } }, { undo: { items: [{ id: saved.id, value: record.value, after: saved.version }] } });
        },
        undo: (payload, ctx) => restore(ctx.data, payload),
      },
      remove: {
        async run(args, ctx) {
          const record = await load(ctx.data, args.image);
          if (typeof record === 'string') { return ctx.invalid([{ path: 'image', message: record }]); }
          await ctx.data.remove(Image, record.id);
          await ctx.emit('image.removed', { image: record.id, title: record.value.title, by: ctx.run.user.id });
          // its pictures stay as hub resources, so undo brings the image back whole
          return ctx.done({ removed: true, title: record.value.title }, { undo: { items: [{ id: record.id, value: record.value, after: record.version }] } });
        },
        async undo(payload, ctx) {
          const [item] = payload.items;
          if (item?.value === undefined || item.value === null) { return { status: 'gone' }; }
          const id = recordId(item.id);
          const exists = id === undefined ? undefined : await ctx.data.get(Image, id);
          if (exists !== undefined) { return { status: 'gone' }; }
          await ctx.data.save(Image, item.value);
          return { status: 'undone', summary: `Brought "${item.value.title}" back.` };
        },
      },
      copy: {
        async run(args, ctx) {
          const record = await loadAny(ctx.data, args.image);
          if (typeof record === 'string') { return ctx.invalid([{ path: 'image', message: record }]); }
          let value: ImageValue = record.value;
          if (args.version !== undefined && args.version !== record.version) {
            if (isShared(record)) { return ctx.invalid([{ path: 'version', message: 'A shared copy keeps only its latest version here.' }]); }
            const older = await versionOf(ctx.fns.versions, record.id, args.version);
            if (older === undefined) { return ctx.invalid([{ path: 'version', message: `${args.image} has no version ${String(args.version)}.` }]); }
            value = older;
          }
          const file = ResourceUri.parse(value.file.uri);
          const picture: Picture = { bytes: await ctx.resources.bytes(file), mime: value.file.mime, width: value.file.width, height: value.file.height };
          const from = isShared(record) ? `Copied from the shared "${record.value.title}".` : `Copied from "${record.value.title}".`;
          const copied = await createImage(ctx, fresh(ctx, {
            title: args.title ?? value.title, about: `${value.about === '' ? '' : `${value.about} `}${from}`.slice(0, 500), tags: value.tags, prompt: value.prompt, origin: value.origin,
            step: { kind: 'copy', note: from }, parent: { id: record.id, version: args.version ?? record.version }, markups: value.markups,
          }), picture);
          return ctx.done({ image: viewOf(copied) }, { undo: { items: [{ id: copied.id, value: null, after: copied.version }] } });
        },
        undo: (payload, ctx) => restore(ctx.data, payload),
      },
      share: {
        async run(args, ctx) {
          const record = await load(ctx.data, args.image);
          if (typeof record === 'string') { return ctx.invalid([{ path: 'image', message: record }]); }
          const person = ctx.run.user.id;
          const earlier = (await ctx.data.find(SharedImage, { query: { filters: [{ field: 'sharedFrom', op: 'is', value: record.id }, { field: 'sharedBy', op: 'is', value: person }], limit: 1 } })).items[0];
          const saved = await ctx.data.save(SharedImage, { ...record.value, sharedFrom: record.id, sharedBy: person }, earlier === undefined ? {} : { id: earlier.id });
          ctx.log.info('images.shared', { id: record.id, shared: saved.id, again: earlier !== undefined });
          await ctx.emit('image.shared', { image: record.id, shared: saved.id, title: record.value.title, again: earlier !== undefined, by: person });
          return ctx.done({ shared: viewOf(saved), updated: earlier !== undefined }, { undo: { id: saved.id, value: earlier?.value ?? null } });
        },
        undo: (payload, ctx) => restoreShared(ctx.data, payload),
      },
      unshare: {
        async run(args, ctx) {
          const id = recordId(args.image);
          if (id === undefined) { return ctx.invalid([{ path: 'image', message: `"${args.image}" is not an image id.` }]); }
          const person = ctx.run.user.id;
          const shared = (await ctx.data.get(SharedImage, id)) ?? (await ctx.data.find(SharedImage, { query: { filters: [{ field: 'sharedFrom', op: 'is', value: id }, { field: 'sharedBy', op: 'is', value: person }], limit: 1 } })).items[0];
          if (shared === undefined) { return ctx.invalid([{ path: 'image', message: `${args.image} is not in the shared library (images/list with library: shared lists what is).` }]); }
          if (shared.value.sharedBy !== person) { return ctx.invalid([{ path: 'image', message: `"${shared.value.title}" was shared by someone else: only they can take it out of the shared library.` }]); }
          await ctx.data.remove(SharedImage, shared.id);
          await ctx.emit('image.unshared', { image: shared.value.sharedFrom, shared: shared.id, title: shared.value.title, by: person });
          return ctx.done({ removed: true, title: shared.value.title }, { undo: { id: shared.id, value: shared.value } });
        },
        undo: (payload, ctx) => restoreShared(ctx.data, payload),
      },
    },
  };
}
