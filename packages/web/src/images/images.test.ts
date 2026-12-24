/**
 * Pictures and their actions (images plan § 6, § 13): the app's picture offers the right actions by where it is shown;
 * a system's action shows only where its `offered` says; an outside picture is imported before an action runs; "Add to
 * chat" stages a ready chip with no upload (in the open chat, or the chat the person picks outside one); Mark up puts
 * the picture and its marks in the composer; and the composer's message carries the marks and the marked copy.
 */
import { z } from 'zod';
import { ContentRef, Markup, QualifiedName, ResourceRecord, ResourceUri, RunId, SessionId, type Json } from '@fnloom/core';
import type { ImageActionView } from '@fnloom/sdk';
import type { LoadedImageAction } from '@fnloom/sdk/client';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, provide, ref, shallowRef } from 'vue';
import { emptyRun } from '../chat/logic/runs.ts';
import { ComposerStore } from '../chat/state/composer.ts';
import { UploadQueue } from '../chat/state/uploads.ts';
import { capabilities, fakeChatApi, fakePreviews, fakeSender, summary } from '../chat/test/fakes.ts';
import { memoryStore } from '../test/fakes.ts';
import { IMAGE_ACTIONS, IMAGE_CHAT, type ImageActionContext, type ImageActionItem, type ImageActionsSource, type ImageChat, IMAGE_RESOLVER } from '../ui/image/actions.ts';
import UiImage from '../ui/image/UiImage.vue';
import { stagePicture } from './attach.ts';
import { ASK_ABOUT, chatChoices, ImageActionsController, type ImageActionsDeps } from './controller.ts';

afterEach(() => { document.body.innerHTML = ''; vi.restoreAllMocks(); });

const CAT = ResourceUri.parse('hub://resources/uploads/2026-12-03/cat.png');
const CAT_REF = ContentRef.parse({ hash: 'c'.repeat(64), size: 1200, mime: 'image/png' });
const MARKS = Markup.parse({ width: 400, height: 300, shapes: [{ id: 'p', kind: 'pin', points: [[0.5, 0.5]], note: 'make this a window' }] });
const S1 = SessionId.parse('ses_1');

/** A hub resource record for a picture. */
function record(uri: ResourceUri, raw: ContentRef = CAT_REF, name = 'cat.png'): ResourceRecord {
  return ResourceRecord.parse({ uri, system: 'hub', stat: { uri, name, type: 'file', version: 'v1', mime: raw.mime }, links: [], raw, seenAt: 1 });
}

/** A composer over the fake chat API, its uploads with a marked-copy maker that answers at once. */
function composer() {
  const api = fakeChatApi();
  const sender = fakeSender();
  const copies: Array<{ src: string; marks: number }> = [];
  const uploads = new UploadQueue(api, sender, fakePreviews, (src, markup) => { copies.push({ src, marks: markup.shapes.length }); return Promise.resolve(new Blob(['marked'], { type: 'image/png' })); });
  const store = new ComposerStore({ session: S1, store: memoryStore(), api, capabilities: () => capabilities(), uploads }, { delay: 50, perProvider: 6, max: 24 });
  return { api, sender, store, uploads, copies };
}

/** What the fake chat's runs end with. */
const controllerThreadResult: { value: Json } = { value: { ok: 1 } };

/** The app's image actions over fakes: a chat list, composers by session, resources and a system's action. */
function controller(options: { theirs?: LoadedImageAction[]; canSave?: boolean } = {}) {
  const composers = new Map<SessionId, ReturnType<typeof composer>>();
  const composerOf = (id: SessionId) => { const known = composers.get(id) ?? composer(); composers.set(id, known); return known; };
  const pushed: unknown[] = [];
  const notes: Array<[string, string | undefined]> = [];
  const imported: string[] = [];
  const items = ref([summary({ id: 'ses_1', title: 'Kitchen', updatedAt: 100 }), summary({ id: 'ses_2', title: 'Logo ideas', updatedAt: 300 }), summary({ id: 'ses_3', title: 'Old', updatedAt: 50, archived: true })]);
  const invoked: unknown[] = [];
  const threadFake = {
    send: () => Promise.resolve(true), problem: ref(''), ensureRun: () => Promise.resolve(),
    runs: shallowRef(new Map([[RunId.parse('run_1'), { ...emptyRun(RunId.parse('run_1'), QualifiedName.parse('images/edit'), 'done'), outcome: { status: 'done' as const, result: controllerThreadResult.value } }]])),
    invoke: (fn: QualifiedName, args: unknown) => { invoked.push([fn, args]); return Promise.resolve(RunId.parse('run_1')); },
  };
  const deps: ImageActionsDeps = {
    resources: {
      pictureUrl: (uri) => Promise.resolve(`https://hub.test/dl/${uri.split('/').pop() ?? ''}`),
      record: (uri) => Promise.resolve(record(uri)),
      importContent: (content, name) => Promise.resolve(record(ResourceUri.parse(`hub://resources/uploads/2026-12-03/${name}`), content, name)),
      importUrl: (url) => { imported.push(url); return Promise.resolve(record(ResourceUri.parse('hub://resources/web/example.com/dog.jpg'), { ...CAT_REF, mime: 'image/jpeg' }, 'dog.jpg')); },
    },
    chat: {
      sessions: { items, loaded: ref(true), load: () => Promise.resolve(), create: () => Promise.resolve(SessionId.parse('ses_new')), problem: ref('') },
      composer: (id) => composerOf(id).store,
      thread: () => threadFake,
      renderers: { imageActions: (view) => (options.theirs ?? []).filter((entry) => entry.offered(view)) },
    },
    upload: () => Promise.resolve(CAT_REF),
    push: (to) => { pushed.push(to); return Promise.resolve(); },
    notify: (text, tone) => { notes.push([text, tone]); },
    copy: () => Promise.resolve(true),
    canCopy: () => true,
    download: vi.fn(),
    canSaveToFiles: () => options.canSave === true,
  };
  return { images: new ImageActionsController(deps), composerOf, pushed, notes, imported, deps, invoked };
}

const view = (over: Partial<ImageActionView> = {}): ImageActionView => ({ src: 'https://hub.test/dl/cat.png', name: 'cat.png', mime: 'image/png', where: 'message', uri: CAT, ref: CAT_REF, ...over });
const context = (chat?: ImageChat): ImageActionContext => ({ open: vi.fn(), chat });
const ids = (items: readonly ImageActionItem[]): string[] => items.map((i) => i.id);

/** What "Save to files" runs `fs/save_resource` with, as far as the test reads it. */
const SaveArgs = z.object({ path: z.string(), replace: z.boolean() });

describe("the app's image actions", () => {
  it('offers Open, Add to chat, Ask, Mark up, Download and Copy on a picture, and only Open, Mark up and Download in the composer', () => {
    const { images } = controller();
    expect(ids(images.actions(view(), context()))).toEqual(['app:open', 'app:attach', 'app:ask', 'app:markup', 'app:download', 'app:copy']);
    expect(ids(images.actions(view({ where: 'composer' }), context()))).toEqual(['app:open', 'app:markup', 'app:download']);
  });

  it("adds a system's action only where its offered says, in its group after the app's", () => {
    const edit: LoadedImageAction = { system: 'images', name: 'edit', label: 'Edit…', icon: 'edit', group: 'edit', offered: (v) => v.where !== 'composer' && v.uri !== undefined, run: vi.fn(() => Promise.resolve()) };
    const save: LoadedImageAction = { system: 'images', name: 'save', label: 'Save to my images', icon: 'no-such-icon', group: 'share', offered: (v) => v.where === 'markdown', run: vi.fn(() => Promise.resolve()) };
    const { images } = controller({ theirs: [edit, save] });
    expect(ids(images.actions(view(), context()))).toEqual(['app:open', 'app:attach', 'app:ask', 'app:markup', 'images:edit', 'app:download', 'app:copy']);
    const markdown = images.actions(view({ where: 'markdown' }), context());
    expect(ids(markdown).slice(-3)).toEqual(['app:download', 'app:copy', 'images:save']);
    expect(markdown.at(-1)?.icon).toBe('sparkles');
    expect(ids(images.actions(view({ where: 'composer' }), context()))).not.toContain('images:edit');
  });

  it("runs a system's action on the hub resource, importing an outside picture first", async () => {
    const run = vi.fn((_view: ImageActionView) => Promise.resolve());
    const edit: LoadedImageAction = { system: 'images', name: 'edit', label: 'Edit…', group: 'edit', offered: () => true, run };
    const { images, imported } = controller({ theirs: [edit] });
    const outside = { src: 'https://example.com/dog.jpg', name: 'cat.png', mime: 'image/png', where: 'markdown', outside: true } satisfies ImageActionView;
    await images.actions(outside, context()).find((a) => a.id === 'images:edit')?.run();
    expect(imported).toEqual(['https://example.com/dog.jpg']);
    expect(run.mock.calls[0]?.[0]).toMatchObject({ uri: 'hub://resources/web/example.com/dog.jpg', name: 'dog.jpg', src: 'https://hub.test/dl/dog.jpg' });
    expect(run.mock.calls[0]?.[0]).not.toHaveProperty('outside');
  });

  it('adds the picture to the open chat, and Ask about this puts the words with it', async () => {
    const attached: unknown[] = [];
    const chat: ImageChat = { session: 'ses_1', attach: (picture, options) => { attached.push([picture, options]); return Promise.resolve(true); }, ask: () => Promise.resolve(true), run: () => Promise.resolve({ ok: true, output: null }) };
    const { images } = controller();
    await images.actions(view(), context(chat)).find((a) => a.id === 'app:attach')?.run();
    await images.actions(view(), context(chat)).find((a) => a.id === 'app:ask')?.run();
    expect(attached).toEqual([
      [CAT, { name: 'cat.png', preview: 'https://hub.test/dl/cat.png' }],
      [CAT, { name: 'cat.png', preview: 'https://hub.test/dl/cat.png', note: ASK_ABOUT }],
    ]);
  });

  it('outside a chat, asks which chat (the last one first, recent ones, a new one), stages the picture there with no upload and goes there', async () => {
    const { images, composerOf, pushed } = controller();
    images.seen(S1);
    const adding = images.actions(view({ where: 'resource' }), context()).find((a) => a.id === 'app:attach')?.run();
    await flushPromises();
    expect(images.chatRequest.value?.choices).toEqual([{ id: 'ses_1', title: 'Kitchen', last: true }, { id: 'ses_2', title: 'Logo ideas', last: false }]);
    images.chatRequest.value?.resolve(SessionId.parse('ses_2'));
    await adding;
    const target = composerOf(SessionId.parse('ses_2'));
    expect(target.uploads.items.value).toMatchObject([{ name: 'cat.png', status: 'ready', ref: CAT_REF, uri: CAT, preview: 'https://hub.test/dl/cat.png' }]);
    expect(target.api.upload.calls).toEqual([]);
    expect(pushed).toEqual([{ name: 'session', params: { session: 'ses_2' } }]);
    // a new chat is made when picked
    const again = images.actions(view({ where: 'resource' }), context()).find((a) => a.id === 'app:attach')?.run();
    await flushPromises();
    images.chatRequest.value?.resolve('new');
    await again;
    expect(composerOf(SessionId.parse('ses_new')).uploads.items.value).toHaveLength(1);
    // backing out does nothing
    const none = images.actions(view({ where: 'resource' }), context()).find((a) => a.id === 'app:attach')?.run();
    await flushPromises();
    images.chatRequest.value?.resolve(undefined);
    await none;
    expect(pushed).toHaveLength(2);
  });

  it("runs a system's fn as the person's run: in the open chat, or outside one in the chat the person picks", async () => {
    const { images, invoked, pushed } = controller();
    const outcome = images.host({ chat: undefined }).run(QualifiedName.parse('images/edit'), { image: CAT });
    await flushPromises();
    images.chatRequest.value?.resolve(SessionId.parse('ses_2'));
    expect(await outcome).toEqual({ ok: true, output: { ok: 1 } });
    expect(invoked).toEqual([['images/edit', { image: CAT }]]);
    expect(pushed).toEqual([{ name: 'session', params: { session: 'ses_2' } }]);
    const ran: unknown[] = [];
    const chat: ImageChat = { session: 'ses_1', attach: () => Promise.resolve(true), ask: () => Promise.resolve(true), run: (fn, args) => { ran.push([fn, args]); return Promise.resolve({ ok: true, output: null }); } };
    await images.host({ chat }).run(QualifiedName.parse('images/edit'), { image: CAT });
    expect(ran).toHaveLength(1);
  });

  it('Save to files: offered where the person may save into the files folders, asks where, and saves as their own run', async () => {
    expect(ids(controller().images.actions(view(), context()))).not.toContain('app:save-to-files');
    const { images, notes } = controller({ canSave: true });
    expect(ids(images.actions(view(), context()))).toEqual(['app:open', 'app:attach', 'app:ask', 'app:markup', 'app:download', 'app:save-to-files', 'app:copy']);
    expect(ids(images.actions(view({ where: 'composer' }), context()))).not.toContain('app:save-to-files');
    const ran: unknown[] = [];
    const chat: ImageChat = { session: 'ses_1', attach: () => Promise.resolve(true), ask: () => Promise.resolve(true), run: (fn, args) => { ran.push([fn, args]); return Promise.resolve({ ok: true, output: { created: true, size: 1200 } }); } };
    const save = images.actions(view(), context(chat)).find((item) => item.id === 'app:save-to-files');
    const running = save?.run();
    await flushPromises();
    expect(images.saveRequest.value?.name).toBe('cat.png');
    images.saveRequest.value?.resolve({ folder: '/pictures/', name: 'cat.png', replace: false });
    await running;
    // create only by default
    expect(ran).toEqual([['fs/save_resource', { uri: CAT, path: 'pictures/cat.png', replace: false }]]);
    expect(notes.at(-1)).toEqual(['Saved to pictures/cat.png', 'ok']);
    // backing out saves nothing
    const again = images.saveToFiles(chat, CAT, 'cat.png');
    images.saveRequest.value?.resolve(undefined);
    expect(await again).toBe(false);
    expect(ran).toHaveLength(1);
  });

  it('Save to files: a file already there is kept; the person is asked again and may replace it', async () => {
    const { images } = controller({ canSave: true });
    const ran: Array<{ path: unknown; replace: unknown }> = [];
    const chat: ImageChat = {
      session: 'ses_1', attach: () => Promise.resolve(true), ask: () => Promise.resolve(true),
      run: (_fn, args) => {
        const given = SaveArgs.parse(args);
        ran.push({ path: given.path, replace: given.replace });
        return Promise.resolve(given.replace ? { ok: true, output: { created: false, size: 1 } } : { ok: false, problem: `${given.path} already exists.` });
      },
    };
    const saving = images.saveToFiles(chat, CAT, 'cat.png');
    images.saveRequest.value?.resolve({ folder: '', name: 'cat.png', replace: false });
    await flushPromises();
    expect(images.saveRequest.value?.exists).toBe('cat.png');
    images.saveRequest.value?.resolve({ folder: '', name: 'cat.png', replace: true });
    expect(await saving).toBe(true);
    expect(ran).toEqual([{ path: 'cat.png', replace: false }, { path: 'cat.png', replace: true }]);
  });

  it("Screenshot a page: asks the address, takes the picture as the person's run, opens the markup on it, and stages it with its marks", async () => {
    const shotUri = ResourceUri.parse('hub://resources/web/example.com/pictures/pricing-20261203-1405.png');
    // the run comes back with the picture
    controllerThreadResult.value = { uri: shotUri, width: 2560, height: 1600, title: 'Pricing', finalUrl: 'https://example.com/pricing' };
    const { images, invoked, composerOf } = controller();
    controllerThreadResult.value = { ok: 1 };
    const taking = images.screenshot(S1);
    await flushPromises();
    expect(images.urlRequest.value).toBeDefined();
    images.urlRequest.value?.resolve(' example.com/pricing ');
    await flushPromises();
    expect(invoked.at(-1)).toEqual(['web/screenshot', { url: 'example.com/pricing' }]);
    expect(images.markupRequest.value?.view).toMatchObject({ uri: shotUri, src: 'https://hub.test/dl/pricing-20261203-1405.png', name: 'Pricing.png', width: 2560, height: 1600, where: 'composer' });
    images.markupRequest.value?.resolve(MARKS);
    expect(await taking).toBe(true);
    expect(composerOf(S1).uploads.items.value[0]).toMatchObject({ name: 'Pricing.png', uri: shotUri, markup: MARKS });
    // backing out of the address takes nothing
    const none = images.screenshot(S1);
    await flushPromises();
    images.urlRequest.value?.resolve(undefined);
    expect(await none).toBe(false);
    expect(invoked).toHaveLength(1);
  });

  it('picks the most recent chat first when none was opened, never an archived one', () => {
    const items = [summary({ id: 'ses_a', updatedAt: 1 }), summary({ id: 'ses_b', updatedAt: 9 }), summary({ id: 'ses_c', updatedAt: 99, archived: true })];
    expect(chatChoices(items, undefined).map((c) => [c.id, c.last])).toEqual([['ses_b', true], ['ses_a', false]]);
  });

  it('Mark up opens the markup component on the full picture, and Done puts the picture and its marks in the chat', async () => {
    const attached: unknown[] = [];
    const chat: ImageChat = { session: 'ses_1', attach: (picture, options) => { attached.push([picture, options]); return Promise.resolve(true); }, ask: () => Promise.resolve(true), run: () => Promise.resolve({ ok: true, output: null }) };
    const { images } = controller();
    const marking = images.actions(view({ src: 'https://hub.test/thumb/cat.png' }), context(chat)).find((a) => a.id === 'app:markup')?.run();
    await flushPromises();
    expect(images.markupRequest.value?.view.src).toBe('https://hub.test/dl/cat.png');
    images.markupRequest.value?.resolve(MARKS);
    await marking;
    expect(attached).toEqual([[CAT, { name: 'cat.png', preview: 'https://hub.test/dl/cat.png', markup: MARKS }]]);
    // cancelled, nothing is added
    const cancelled = images.actions(view(), context(chat)).find((a) => a.id === 'app:markup')?.run();
    await flushPromises();
    images.markupRequest.value?.resolve(undefined);
    await cancelled;
    expect(attached).toHaveLength(1);
  });

  it("Mark up on a staged picture changes the chip's marks", async () => {
    const { images } = controller();
    const mark = vi.fn();
    const marking = images.actions(view({ where: 'composer', src: 'blob:shot' }), { ...context(), staged: { markup: undefined, mark } }).find((a) => a.id === 'app:markup')?.run();
    await flushPromises();
    expect(images.markupRequest.value?.view.src).toBe('blob:shot');
    images.markupRequest.value?.resolve(MARKS);
    await marking;
    expect(mark).toHaveBeenCalledWith(MARKS);
  });
});

describe('staging a picture the hub holds', () => {
  it('stages a hub resource as a ready chip by its stored bytes, with no upload, and puts the note in the composer', async () => {
    const { store, api } = composer();
    const lookup = { pictureUrl: () => Promise.resolve('https://hub.test/dl/cat.png'), record: (uri: ResourceUri) => Promise.resolve(record(uri)), importContent: vi.fn() };
    store.replace('Hi.');
    expect(await stagePicture(lookup, store, CAT, { note: ASK_ABOUT })).toBe(true);
    expect(store.uploads.items.value).toMatchObject([{ status: 'ready', ref: CAT_REF, name: 'cat.png', uri: CAT, preview: 'https://hub.test/dl/cat.png' }]);
    expect(store.uploads.parts.value).toEqual([{ type: 'file', ref: CAT_REF, name: 'cat.png' }]);
    expect(store.text.value).toBe(`Hi.\n${ASK_ABOUT}`);
    expect(api.upload.calls).toEqual([]);
    expect(store.canSend.value).toBe(true);
    // a resource with no stored bytes can't be staged
    const bare = (uri: ResourceUri): ResourceRecord => { const { raw: _raw, ...rest } = record(uri); return rest; };
    expect(await stagePicture({ ...lookup, record: (uri) => Promise.resolve(bare(uri)) }, store, CAT)).toBe(false);
  });

  it('keeps stored bytes with no resource as a hub upload first, so the chip has a thumbnail', async () => {
    const { store } = composer();
    const importContent = vi.fn((content: ContentRef, name: string) => Promise.resolve(record(ResourceUri.parse(`hub://resources/uploads/2026-12-03/${name}`), content, name)));
    await stagePicture({ pictureUrl: (uri) => Promise.resolve(`https://hub.test/${uri.split('/').pop() ?? ''}`), record: vi.fn(), importContent }, store, CAT_REF);
    expect(importContent).toHaveBeenCalledWith(CAT_REF, 'picture.png');
    expect(store.uploads.items.value[0]).toMatchObject({ name: 'picture.png', preview: 'https://hub.test/picture.png' });
  });
});

describe('a marked picture in the composer', () => {
  it('makes the marked copy, uploads it, and the message carries the marks and the marked copy', async () => {
    const { store, uploads, copies, sender } = composer();
    const id = uploads.stage({ ref: CAT_REF, name: 'cat.png', preview: 'https://hub.test/dl/cat.png', uri: CAT, markup: MARKS });
    expect(uploads.items.value[0]).toMatchObject({ marking: true, status: 'uploading' });
    expect(store.canSend.value).toBe(false);
    await flushPromises();
    expect(copies).toEqual([{ src: 'https://hub.test/dl/cat.png', marks: 1 }]);
    expect(sender.sent).toEqual(['/_files?put=cat.marked.png']);
    expect(uploads.items.value[0]).toMatchObject({ status: 'ready', marking: false, markup: MARKS });
    expect(uploads.parts.value).toEqual([{ type: 'file', ref: CAT_REF, name: 'cat.png', markup: MARKS, marked: { hash: 'a'.repeat(64), size: 3, mime: 'text/plain' } }]);
    // marks taken off: the picture goes alone
    await uploads.mark(id, undefined);
    expect(uploads.parts.value).toEqual([{ type: 'file', ref: CAT_REF, name: 'cat.png' }]);
    // a send clears it like any file
    store.clear();
    expect(uploads.items.value).toEqual([]);
  });

  it('keeps a picture still uploading busy until its own bytes are in, even when its marked copy is made first', async () => {
    const api = fakeChatApi();
    const sender = fakeSender(false);
    const uploads = new UploadQueue(api, sender, fakePreviews, () => Promise.resolve(undefined));
    const [id] = uploads.add([new File(['png'], 'shot.png', { type: 'image/png' })]);
    await uploads.mark(id ?? 0, MARKS);
    expect(uploads.items.value[0]?.status).toBe('uploading');
    expect(uploads.busy.value).toBe(true);
    sender.finish();
    await flushPromises();
    expect(uploads.items.value[0]).toMatchObject({ status: 'ready', markup: MARKS });
    // no copy could be made: the marks go alone, the model still reads their notes
    expect(uploads.parts.value[0]).toMatchObject({ markup: MARKS });
    expect(uploads.parts.value[0]).not.toHaveProperty('marked');
  });
});

describe('the app\'s picture', () => {
  /** A source that offers two actions and records the view and context it was asked with. */
  function source() {
    const asked: Array<{ view: ImageActionView; context: ImageActionContext }> = [];
    const ran: string[] = [];
    const actions: ImageActionsSource = {
      actions: (v, c) => {
        asked.push({ view: v, context: c });
        return [
          { id: 'app:open', label: 'Open large', icon: 'maximize', group: 'open', run: c.open },
          { id: 'app:attach', label: 'Add to chat', icon: 'message-plus', group: 'chat', run: () => { ran.push('attach'); } },
          { id: 'images:edit', label: 'Edit…', icon: 'edit', group: 'edit', run: () => { ran.push('edit'); } },
        ];
      },
    };
    return { actions, asked, ran };
  }

  it('opens large with the action bar under it, and its corner opens the same actions as a menu, knowing where it is and its chat', async () => {
    const { actions, asked, ran } = source();
    const chat: ImageChat = { session: 'ses_1', attach: () => Promise.resolve(true), ask: () => Promise.resolve(true), run: () => Promise.resolve({ ok: true, output: null }) };
    const Host = defineComponent({
      setup() {
        provide(IMAGE_ACTIONS, actions);
        provide(IMAGE_CHAT, chat);
        return () => h(UiImage, { src: 'https://hub.test/dl/cat.png', name: 'cat.png', where: 'message', uri: CAT, contentRef: CAT_REF });
      },
    });
    const wrapper = mount(Host, { attachTo: document.body });
    await wrapper.get('.opener').trigger('click');
    await flushPromises();
    const bar = document.querySelector('[data-testid=image-viewer] [data-testid=image-actions]');
    expect([...(bar?.querySelectorAll('[data-action]') ?? [])].map((b) => b.getAttribute('data-action'))).toEqual(['app:attach', 'images:edit']);
    expect(asked[0]?.view).toMatchObject({ where: 'message', uri: CAT, ref: CAT_REF, name: 'cat.png' });
    expect(asked[0]?.context.chat).toBe(chat);
    const edit = bar?.querySelector('[data-action="images:edit"]');
    if (edit instanceof HTMLButtonElement) { edit.click(); }
    await flushPromises();
    expect(ran).toEqual(['edit']);
    expect(document.querySelector('[data-testid=image-viewer]')).toBeNull();
    await wrapper.get('[data-testid=image-menu]').trigger('click');
    await flushPromises();
    const menu = document.querySelector('[role=menu] [data-testid=image-actions]');
    expect([...(menu?.querySelectorAll('[data-action]') ?? [])].map((b) => b.getAttribute('data-action'))).toEqual(['app:open', 'app:attach', 'images:edit']);
    wrapper.unmount();
  });

  it('draws a hub resource from its address, and saved marks over it', async () => {
    const resolve = vi.fn(() => Promise.resolve('https://hub.test/dl/cat.png'));
    const Host = defineComponent({
      setup() {
        provide(IMAGE_RESOLVER, resolve);
        return () => h(UiImage, { src: CAT, where: 'message', size: 'thumb', markup: MARKS });
      },
    });
    const wrapper = mount(Host);
    await flushPromises();
    expect(resolve).toHaveBeenCalledWith(CAT);
    expect(wrapper.get('img').attributes('src')).toBe('https://hub.test/dl/cat.png');
    expect(wrapper.find('.marks svg').exists()).toBe(true);
    expect(wrapper.get('.opener').attributes('aria-label')).toBe('Open picture: cat.png, 1 mark');
  });

  it('asks again for a hub picture that did not arrive, and says so when it never does', async () => {
    vi.useFakeTimers();
    try {
      const resolve = vi.fn(() => Promise.resolve('https://hub.test/dl/cat.png'));
      const wrapper = mount(defineComponent({ setup() { provide(IMAGE_RESOLVER, resolve); return () => h(UiImage, { src: CAT, where: 'page' }); } }));
      await vi.advanceTimersByTimeAsync(0);
      for (const wait of [1000, 3000, 8000]) {
        await wrapper.get('img').trigger('error');
        expect(wrapper.find('.placeholder').exists()).toBe(true);
        await vi.advanceTimersByTimeAsync(wait);
        expect(wrapper.find('img').exists()).toBe(true);
      }
      expect(resolve).toHaveBeenCalledTimes(4);
      await wrapper.get('img').trigger('error');
      expect(wrapper.text()).toContain('The picture couldn\'t be loaded');
      wrapper.unmount();
    } finally { vi.useRealTimers(); }
  });

  it('draws plain with actions off: no corner menu', () => {
    // what a template shows for a picture it hasn't got yet is drawn here, asking the hub for nothing
    expect(mount(UiImage, { props: { src: 'hub://resources/sample/picture.png', where: 'page' } }).get('img').attributes('src')).toMatch(/^data:image\/svg/);
    const wrapper = mount(defineComponent({ render: () => h(UiImage, { src: 'x.png', where: 'page', actions: false }) }));
    expect(wrapper.find('[data-testid=image-menu]').exists()).toBe(false);
  });
});
