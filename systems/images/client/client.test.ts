/**
 * The images client: its words (steps, origins, costs, how a model takes marks, links to the page), the card (a
 * picture or grid with the app's picture component, a before and after for an edit, the version, model and cost, how
 * marks were sent, a run waiting on its cost), the image actions (offered by the picture they're on; Edit… marks it up
 * and stages it in the composer with the marks, Save and the model actions run as the person's own runs, Open goes to
 * the page), the page's reads and writes over a hub that answers as the real web client does, and the Images page (the
 * gallery by words and origin, one image with its edit panel running `images/edit`, history with Restore and Compare).
 */
import { client } from '@ayepi/core/client';
import { ActorId, hubWebSpec, Json, jsonOf, Markup, QualifiedName, RecordId, ResourceUri, type DataRecord, type HubWebSpec } from '@fnloom/core';
import { APP_COMPONENTS, CHAT_HOST, type ChatHost, type ImageActionHost, type ImageActionView, type PageHost, type PageRunsOptions, type RunOutcome, type SharedComponents, type SystemClient } from '@fnloom/sdk';
import { flushPromises, mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import { defineComponent, h, reactive, type Component } from 'vue';
import { z } from 'zod';
import type { ImagesContract, ImageViewValue } from '../shared/index.ts';
import { IMAGE_ACTIONS } from './actions.ts';
import ImageCard from './ImageCard.vue';
import module, { cardOf } from './index.ts';
import LibraryPage from './LibraryPage.vue';
import { costLine, folderOf, hrefForPicture, Library, libraryHref, libraryHub, maskLabel, openedOf, stepLabel } from './library.ts';

const NOW = Date.UTC(2026, 11, 3, 12);
const FILE = 'hub://resources/images/img_a/2-abc.png';
const OLD = 'hub://resources/images/img_a/1-def.png';

/** Stand-ins for the app's components: enough to draw and click. */
const slot = (tag: string): Component => defineComponent({ setup(_, { slots }) { return () => h(tag, slots['default']?.()); } });
const Input: Component = defineComponent({
  props: ['modelValue'], emits: ['update:modelValue'],
  setup(props, { emit }) { return () => h('input', { value: props['modelValue'], onInput: (e: Event) => { if (e.target instanceof HTMLInputElement) { emit('update:modelValue', e.target.value); } } }); },
});
const Textarea: Component = defineComponent({
  props: ['modelValue'], emits: ['update:modelValue'],
  setup(props, { emit }) { return () => h('textarea', { value: props['modelValue'], onInput: (e: Event) => { if (e.target instanceof HTMLTextAreaElement) { emit('update:modelValue', e.target.value); } } }); },
});
const Picture: Component = defineComponent({
  props: ['src', 'uri', 'alt', 'name', 'mime', 'where', 'run', 'session', 'size', 'actions', 'markup', 'contentRef'],
  setup(props: Readonly<Record<string, unknown>>) { return () => h('img', { 'data-src': props['src'], 'data-uri': props['uri'], 'data-marks': Markup.safeParse(props['markup']).data?.shapes.length ?? 0 }); },
});
/** The markup component: shows its src, takes marks from a test, and draws its edit slot. */
const Marks: Component = defineComponent({
  props: ['src', 'markup', 'mode', 'width', 'height', 'marks'], emits: ['update:markup'],
  setup(props: Readonly<Record<string, unknown>>, { slots, emit }) {
    return () => h('div', { 'data-testid': 'markup-stub', 'data-src': props['src'], 'data-mode': props['mode'] }, [
      h('button', { 'data-testid': 'markup-draw', onClick: () => { emit('update:markup', { width: 64, height: 48, shapes: [{ id: 'p', kind: 'area', points: [[0.5, 0.5]] }] }); } }),
      slots['edit']?.(),
    ]);
  },
});
const components: SharedComponents = {
  Frame: slot('main'), LoadState: slot('section'), Icon: slot('i'), Badge: slot('em'), Input, Textarea,
  Markdown: slot('div'), Empty: slot('div'), Reasoning: slot('div'), Typing: slot('div'), ResourceViewer: slot('div'), ValueEditor: slot('div'), DataView: slot('div'),
  Select: slot('div'), Dialog: slot('div'), Popover: slot('div'), Form: slot('div'), Banner: slot('div'), Skeleton: slot('div'), Approval: slot('div'), Conversation: slot('div'), Composer: slot('div'),
  Button: defineComponent({ props: ['disabled', 'loading', 'icon', 'size', 'variant'], emits: ['click'], setup(props, { slots, emit }) { return () => h('button', { disabled: props['disabled'] === true, onClick: () => { emit('click'); } }, slots['default']?.()); } }),
  FnPill: slot('span'), Image: Picture, ImageMarkup: Marks, RecordPicker: slot('div'), Events: slot('div'), Sharing: slot('div'),
};

/** An image as fns return it. */
function viewOf(id: string, uri: string, version = 2): ImageViewValue {
  return { id, title: 'Kitchen', about: '', tags: [], version, file: { uri, mime: 'image/png', width: 64, height: 48 }, origin: 'uploaded', step: { kind: 'edit', model: 'openai/gpt-image-2', cost: 0.042 }, markups: [], updatedAt: new Date(NOW) };
}

/** A stored image record. */
function record(id: string, title: string, uri = FILE, version = 2): DataRecord {
  return {
    id: RecordId.parse(id), type: QualifiedName.parse('images/Image'), title, version, createdAt: NOW, updatedAt: NOW,
    value: { title, about: '', tags: [], prompt: 'make it green', file: { uri, mime: 'image/png', width: 64, height: 48, bytes: 10 }, folder: 'img_a', origin: 'generated', step: { kind: 'edit', prompt: 'make it green', model: 'openai/gpt-image-2', cost: 0.04 }, markups: [{ id: 'mk', name: 'Notes', width: 64, height: 48, shapes: [{ id: 's', kind: 'pin', points: [[0.5, 0.5]] }], by: 'model' }] },
  };
}

describe('the images client: its words', () => {
  it('says steps, costs, how marks reach a model, and links to the page', () => {
    expect(stepLabel('background')).toBe('Background removed');
    expect([costLine(undefined), costLine(0), costLine(0.001), costLine(0.042)]).toEqual(['', 'free', '$0.001', '$0.042']);
    expect(maskLabel('real')).toBe('keeps to the painted area');
    expect(libraryHref('rec_a')).toBe('/s/images/library/rec_a');
    expect(folderOf(FILE)).toBe('img_a');
    expect(hrefForPicture(FILE)).toBe('/s/images/library?folder=img_a');
    expect(hrefForPicture('hub://resources/uploads/2026-12-03/a.png')).toBe(`/s/images/library?picture=${encodeURIComponent('hub://resources/uploads/2026-12-03/a.png')}`);
    expect(openedOf({ ...record('rec_x', 'X'), value: { nope: true } })).toBeUndefined();
  });

  it('is a client module whose image actions are the contract\'s', () => {
    expect(Object.keys(module.renderers.imageActions ?? {})).toEqual(['edit', 'variations', 'remove_background', 'save', 'open']);
    expect(module.contract.contributes.filter((c) => c.registry === 'hub/image-actions')).toHaveLength(5);
  });
});

describe('the card', () => {
  const chat = (navigated: string[]): ChatHost => ({ ask: () => Promise.resolve(true), settled: () => Promise.resolve({ ok: true, output: null }), navigate: (path) => { navigated.push(path); }, attach: () => Promise.resolve(true) });

  it('shows an edit as a before and after with its version, model and cost, and opens it on the page', async () => {
    const navigated: string[] = [];
    const props = cardOf({ image: viewOf('rec_a', FILE), others: [], before: { uri: OLD, version: 1 }, model: 'openai/gpt-image-2', cost: 0.042, how: { mask: 'real', marked: true, says: 'The painted area went to the model as a real mask.' } });
    const wrapper = mount(ImageCard, { props, global: { provide: { [APP_COMPONENTS]: components, [CHAT_HOST]: chat(navigated) } } });
    expect(wrapper.find('[data-testid=image-card-compare]').exists()).toBe(true);
    expect(wrapper.findAll('img').map((img) => img.attributes('data-uri'))).toEqual([OLD, FILE]);
    expect(wrapper.get('[data-testid=image-card-meta]').text()).toBe('Edited, version 2 · openai/gpt-image-2 · $0.042');
    expect(wrapper.get('[data-testid=image-card-how]').text()).toContain('real mask');
    await wrapper.get('[data-testid=image-card-open]').trigger('click');
    expect(navigated).toEqual(['/s/images/library/rec_a']);
  });

  it('shows several pictures as a grid, marks a model drew over one, and a run waiting on its cost', () => {
    const grid = mount(ImageCard, { props: cardOf({ images: [viewOf('rec_a', FILE), viewOf('rec_b', OLD)], cost: 0.08 }), global: { provide: { [APP_COMPONENTS]: components } } });
    expect(grid.findAll('[data-testid=image-card-picture]').map((cell) => cell.attributes('data-id'))).toEqual(['rec_a', 'rec_b']);
    const marked = mount(ImageCard, { props: cardOf({ image: viewOf('rec_a', FILE), markup: { id: 'mk', name: 'Notes', width: 64, height: 48, shapes: [{ id: 's', kind: 'pin', points: [[0.2, 0.2]] }] } }), global: { provide: { [APP_COMPONENTS]: components } } });
    expect(marked.get('img').attributes('data-marks')).toBe('1');
    const waiting = mount(ImageCard, { props: cardOf({ images: [], cost: 0, waiting: { run: 'run_1', cost: 0.32, says: 'x' } }), global: { provide: { [APP_COMPONENTS]: components } } });
    expect(waiting.get('[data-testid=image-card-waiting]').text()).toContain('$0.32');
  });
});

describe('a model fn\'s run as it goes', () => {
  const DRAFT = 'hub://resources/images/img_a/draft-run_1-2.png';
  const Run = module.renderers.fns?.generate;
  const mountRun = (props: Record<string, unknown>) => mount(Run ?? slot('div'), { props: { run: 'run_1', status: 'running', args: { prompt: 'A kite' }, state: {}, system: {}, ...props }, global: { provide: { [APP_COMPONENTS]: components } } });

  it('shows the latest draft the run reported while the model works', () => {
    const waiting = mountRun({});
    expect(waiting.get('[data-testid=image-draft]').text()).toBe('Making the picture…');
    const drafting = mountRun({ progress: { fraction: 0.6, message: `Draft 2 of 2 [${DRAFT}]` } });
    expect(drafting.get('img').attributes('data-src')).toBe(DRAFT);
    expect(drafting.get('figcaption').text()).toBe('Draft 2 of 2');
  });

  it('shows the card once it is done, and nothing of its own when it failed', () => {
    const finished = mountRun({ status: 'done', result: { images: [viewOf('rec_a', FILE)], cost: 0.04, model: 'openai/gpt-image-2' } });
    expect(finished.find('[data-testid=image-card]').exists()).toBe(true);
    expect(finished.find('[data-testid=image-draft]').exists()).toBe(false);
    const failed = mountRun({ status: 'failed', error: { class: 'caller', message: 'No image model is set up.' } });
    expect(failed.html()).not.toContain('image-draft');
  });
});

describe('the image actions', () => {
  const UPLOAD = ResourceUri.parse('hub://resources/uploads/2026-12-03/kitchen.png');
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a test's picture with some fields left out
  const picture = (overrides: { readonly [K in keyof ImageActionView]?: ImageActionView[K] | undefined } = {}): ImageActionView => Object.fromEntries(Object.entries({ src: 'blob:x', uri: UPLOAD, name: 'kitchen.png', mime: 'image/png', where: 'message', ...overrides }).filter(([, value]) => value !== undefined)) as unknown as ImageActionView;
  function host(marks?: Markup) {
    const calls: Array<{ what: string; value: unknown }> = [];
    const actionHost: ImageActionHost = {
      attach: (pictureRef, options) => { calls.push({ what: 'attach', value: { picture: pictureRef, ...options } }); return Promise.resolve(true); },
      ask: (text) => { calls.push({ what: 'ask', value: text }); return Promise.resolve(true); },
      run: (fn, args) => { calls.push({ what: 'run', value: { fn, args } }); return Promise.resolve({ ok: true, output: null }); },
      markup: () => Promise.resolve(marks),
      openChat: (start) => { calls.push({ what: 'openChat', value: start }); return Promise.resolve(); },
      navigate: (path) => { calls.push({ what: 'navigate', value: path }); },
      notify: (text) => { calls.push({ what: 'notify', value: text }); },
    };
    return { actionHost, calls };
  }

  it('offers each action where it fits', () => {
    expect(IMAGE_ACTIONS.edit.offered(picture())).toBe(true);
    expect(IMAGE_ACTIONS.edit.offered(picture({ mime: 'image/svg+xml' }))).toBe(false);
    expect(IMAGE_ACTIONS.variations.offered(picture({ uri: undefined }))).toBe(false);
    expect(IMAGE_ACTIONS.save.offered(picture())).toBe(true);
    expect(IMAGE_ACTIONS.save.offered(picture({ uri: ResourceUri.parse(FILE) }))).toBe(false);
    expect(IMAGE_ACTIONS.open.offered(picture({ mime: 'application/pdf' }))).toBe(false);
  });

  it('Edit… marks the picture up and stages it in the composer with the marks', async () => {
    const marks: Markup = { width: 64, height: 48, shapes: [{ id: 'e', kind: 'ellipse', points: [[0.1, 0.1], [0.4, 0.4]], note: 'a window' }] };
    const { actionHost, calls } = host(marks);
    await IMAGE_ACTIONS.edit.run(picture(), actionHost);
    expect(calls).toEqual([{ what: 'attach', value: { picture: UPLOAD, name: 'kitchen.png', markup: marks, note: 'Change this picture: ' } }]);
    const cancelled = host(undefined);
    await IMAGE_ACTIONS.edit.run(picture(), cancelled.actionHost);
    expect(cancelled.calls).toEqual([]);
  });

  it('runs variations, background removal and saving as the person\'s own runs, and opens', async () => {
    const varied = host();
    await IMAGE_ACTIONS.variations.run(picture({ session: 'ses_1' }), varied.actionHost);
    expect(varied.calls).toEqual([{ what: 'run', value: { fn: 'images/variations', args: { image: UPLOAD } } }, { what: 'notify', value: 'Variations made' }]);
    const cut = host();
    await IMAGE_ACTIONS.remove_background.run(picture({ where: 'resource' }), cut.actionHost);
    expect(cut.calls[0]).toEqual({ what: 'run', value: { fn: 'images/remove_background', args: { image: UPLOAD } } });
    const saved = host();
    await IMAGE_ACTIONS.save.run(picture(), saved.actionHost);
    expect(saved.calls[0]).toEqual({ what: 'run', value: { fn: 'images/save', args: { uri: UPLOAD, title: 'kitchen' } } });
    expect(saved.calls.some((call) => call.what === 'openChat')).toBe(false);
    const opened = host();
    await IMAGE_ACTIONS.open.run(picture({ uri: ResourceUri.parse(FILE) }), opened.actionHost);
    expect(opened.calls).toEqual([{ what: 'navigate', value: '/s/images/library?folder=img_a' }]);
  });
});

/** A request's body, as the fake hub reads it. */
const Body = z.record(z.string(), Json);

/** A hub the page talks to, answering by endpoint like the real web client, recording each call. */
function fakeHub(records: DataRecord[], outcomes: RunOutcome[] = []) {
  const asked: Array<{ endpoint: string; body: Record<string, Json> }> = [];
  const ran: Array<{ fn: string; args: Json }> = [];
  const answer = (endpoint: string, body: Record<string, Json>): Json => {
    if (endpoint === 'records') { return jsonOf({ items: records.filter((one) => one.type === body['type'] && (one.type !== 'images/SharedImage' || JSON.stringify(body).includes(String(Reflect.get(Object(one.value), 'sharedFrom'))))) }); }
    if (endpoint === 'record') { return jsonOf({ record: records.find((one) => one.id === body['id']) ?? null }); }
    if (endpoint === 'downloadResource') { return { url: `https://files.test/${(typeof body['uri'] === 'string' ? body['uri'] : '').split('/').pop() ?? ''}`, mime: 'image/png', size: 10 }; }
    const fn = body['fn'];
    if (fn === 'images/search') { return { hits: [{ image: { id: 'rec_b' }, by: 'picture' }] }; }
    if (fn === 'images/versions') { return { items: [{ version: 2, kind: 'edit', prompt: 'make it green', model: 'openai/gpt-image-2', cost: 0.04, at: NOW, uri: FILE }, { version: 1, kind: 'generate', at: new Date(NOW).toISOString(), uri: OLD }] }; }
    if (fn === 'images/models') { return { items: [{ id: 'role/image', name: 'Image (the image role)', cost: 0.04, mask: 'real', role: true }, { id: 'google/gemini-image', name: 'Gemini image', cost: 0.03, mask: 'described', role: false }] }; }
    return null;
  };
  const hub = client<HubWebSpec>({
    baseUrl: 'http://hub.test/api', manifest: hubWebSpec,
    fetchImpl: async (request) => {
      const endpoint = new URL(request.url).pathname.split('/').at(-1) ?? '';
      const body = Body.parse(JSON.parse(await request.text()));
      asked.push({ endpoint, body });
      const answered = answer(endpoint, body);
      return endpoint === 'record' && answered !== null && typeof answered === 'object' && !Array.isArray(answered) && answered['record'] === null ? Response.json({}) : Response.json(answered);
    },
  });
  const runs = (_options: PageRunsOptions) => ({
    approvals: [], problem: '', argsOf: () => undefined, attach: () => undefined, refresh: () => undefined, close: () => undefined,
    approve: () => Promise.resolve(true),
    run: (fn: QualifiedName, args: Json): Promise<RunOutcome> => { ran.push({ fn, args }); return Promise.resolve(outcomes.shift() ?? { ok: true, output: null }); },
  });
  return { hub, runs, asked, ran };
}

describe('the page\'s reads and writes', () => {
  it('lists by origin, searches by words and pictures, opens, edits with marks against the version shown, and prices models', async () => {
    const fake = fakeHub([record('rec_a', 'Kitchen'), record('rec_b', 'Boat', OLD)], [{ ok: true, output: { image: { id: 'rec_a', version: 3 }, others: [], cost: 0.04 } }]);
    const library = new Library(libraryHub({ hub: fake.hub, runs: fake.runs }));
    expect((await library.list('', { origin: 'generated' })).map((item) => item.id)).toEqual(['rec_a', 'rec_b']);
    expect(fake.asked.at(-1)?.body).toMatchObject({ type: 'images/Image', query: { filters: [{ field: 'origin', op: 'is', value: 'generated' }] } });
    expect((await library.list('a boat at sea', {}, 'mine')).map((item) => item.id)).toEqual(['rec_b']);
    expect(fake.asked.find((call) => call.body['fn'] === 'images/search')?.body).toMatchObject({ args: { query: 'a boat at sea', library: 'mine' } });
    const edited = await library.edit('rec_a', { prompt: 'make it blue', markup: { width: 64, height: 48, shapes: [{ id: 'p', kind: 'area', points: [[0.5, 0.5]] }] }, quality: 'medium', asNew: false, expect: 2, model: '' });
    expect(edited).toEqual({ ok: true, id: 'rec_a', version: 3 });
    expect(fake.ran[0]).toEqual({ fn: 'images/edit', args: { image: 'rec_a', prompt: 'make it blue', quality: 'medium', expect: 2, asNew: false, markup: { width: 64, height: 48, shapes: [{ id: 'p', kind: 'area', points: [[0.5, 0.5]] }] } } });
    expect((await library.models(true, 'medium')).map((row) => row.id)).toEqual(['role/image', 'google/gemini-image']);
    expect(await library.src(FILE)).toBe('https://files.test/2-abc.png');
    await library.src(FILE);
    expect(fake.asked.filter((call) => call.endpoint === 'downloadResource')).toHaveLength(1);
  });
});

/** The Images page mounted over a fake hub with these records and run outcomes. */
function page(path: string[], records: DataRecord[], outcomes: RunOutcome[] = []) {
  const query = reactive<Record<string, string>>({});
  const fake = fakeHub(records, outcomes);
  const went: unknown[] = [];
  const notes: string[] = [];
  const host: PageHost = {
    user: { id: ActorId.parse('act_ada'), kind: 'user', name: 'Ada', email: 'ada@example.test', role: 'member' },
    hub: fake.hub,
    query: {
      get values() { return query; }, get: (key: string) => query[key], set: () => undefined,
      bind: (key: string) => ({ get value() { return query[key] ?? ''; }, set value(next: string) { query[key] = next; } }),
    },
    href: () => '', go: (to) => { went.push(to); }, components, chatHref: (session) => `/c/${session}`, goChat: () => undefined,
    runHref: (run) => `/run/${run}`, eventHref: (event) => `/event/${event}`, goEvent: () => undefined, goRun: () => undefined, openChat: () => Promise.resolve(),
    runs: fake.runs,
    inbox: { byRun: () => undefined, load: () => Promise.resolve(), decide: () => Promise.resolve(false), problem: '' },
    notify: { ok: (title) => { notes.push(title); }, error: (title) => { notes.push(`error: ${title}`); } },
    format: { cost: (usd) => `$${usd}`, relativeTime: () => 'now', fullTime: () => '' },
    live: () => undefined,
  };
  // the page never runs a fn here: every run answers an error (a typed stub would repeat every fn's signature)
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a stub of every fn, never called
  const run = new Proxy({}, { get: () => () => Promise.reject(new Error('not used')) }) as SystemClient<ImagesContract['defs']>['run'];
  const system: SystemClient<ImagesContract['defs']> = { online: true, send: { price_models: () => ({ id: undefined, status: 'failed', result: Promise.reject(new Error('not used')) }) }, run };
  const wrapper = mount(LibraryPage, { props: { page: 'library', path, host, system }, global: { provide: { [APP_COMPONENTS]: components } } });
  return { wrapper, query, went, notes, ...fake };
}

describe('the Images page', () => {
  it('shows the gallery with each picture drawn from its download link, and opens one', async () => {
    const { wrapper, went } = page([], [record('rec_a', 'Kitchen'), record('rec_b', 'Boat', OLD)]);
    await flushPromises();
    expect(wrapper.findAll('[data-testid=image-tile]').map((tile) => tile.attributes('data-id'))).toEqual(['rec_a', 'rec_b']);
    expect(wrapper.findAll('[data-testid=image-tile] img').map((img) => img.attributes('data-src'))).toEqual(['https://files.test/2-abc.png', 'https://files.test/1-def.png']);
    await wrapper.get('[data-testid=image-tile]').trigger('click');
    expect(went).toEqual([{ page: 'library', path: ['rec_a'] }]);
  });

  it('opens one image: marks, the edit panel with the model\'s price, Edit as the person\'s run, history with Restore and Compare', async () => {
    const { wrapper, ran, notes } = page(['rec_a'], [record('rec_a', 'Kitchen')], [{ ok: true, output: { image: { id: 'rec_a', version: 3 }, others: [], cost: 0.04 } }, { ok: true, output: { image: { id: 'rec_a', version: 4 } } }]);
    await flushPromises();
    expect(wrapper.get('[data-testid=image-markup]').attributes('data-src')).toBe('https://files.test/2-abc.png');
    expect(wrapper.get('[data-testid=image-version]').text()).toContain('version 2');
    await wrapper.get('[data-testid=markup-draw]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-testid=image-edit-estimate]').text()).toBe('About $0.04; keeps to the painted area');
    await wrapper.get('[data-testid=image-edit-prompt] textarea, textarea').setValue('make the wall green');
    await wrapper.get('[data-testid=image-edit-run]').trigger('click');
    await flushPromises();
    expect(ran[0]).toMatchObject({ fn: 'images/edit', args: { image: 'rec_a', prompt: 'make the wall green', expect: 2, markup: { shapes: [{ kind: 'area' }] } } });
    expect(notes).toContain('Edited');
    expect(wrapper.findAll('[data-testid=image-version-row]')).toHaveLength(2);
    const restore = wrapper.findAll('[data-testid=image-version-row] button').find((button) => button.text() === 'Restore');
    await restore?.trigger('click');
    await flushPromises();
    expect(ran[1]).toEqual({ fn: 'images/revert', args: { image: 'rec_a', version: 1 } });
    const compare = wrapper.findAll('[data-testid=image-version-row] button').find((button) => button.text() === 'Compare');
    await compare?.trigger('click');
    expect(wrapper.find('[data-testid=image-compare]').exists()).toBe(true);
    expect(wrapper.get('[data-testid=image-layers]').text()).toContain('Notes');
  });

  it('offers Unshare to the sharer, on their own image and on its shared copy, and not to others', async () => {
    const copy = (by: string): DataRecord => ({ ...record('rec_s', 'Kitchen'), type: QualifiedName.parse('images/SharedImage'), value: { ...Body.parse(record('rec_s', 'Kitchen').value), sharedFrom: 'rec_a', sharedBy: by } });
    const own = page(['rec_a'], [record('rec_a', 'Kitchen'), copy('act_ada')], [{ ok: true, output: { removed: true, title: 'Kitchen' } }]);
    await flushPromises();
    await own.wrapper.get('[data-testid=image-unshare]').trigger('click');
    await flushPromises();
    expect(own.ran[0]).toEqual({ fn: 'images/unshare', args: { image: 'rec_a' } });
    expect(own.notes).toContain('Unshared');
    expect(own.wrapper.find('[data-testid=image-unshare]').exists()).toBe(false);
    const sharedCopy = page(['rec_s'], [copy('act_ada')]);
    await flushPromises();
    expect(sharedCopy.wrapper.find('[data-testid=image-copy-mine]').exists()).toBe(true);
    expect(sharedCopy.wrapper.find('[data-testid=image-unshare]').exists()).toBe(true);
    const someoneElses = page(['rec_s'], [copy('act_bob')]);
    await flushPromises();
    expect(someoneElses.wrapper.find('[data-testid=image-unshare]').exists()).toBe(false);
    const notShared = page(['rec_a'], [record('rec_a', 'Kitchen')]);
    await flushPromises();
    expect(notShared.wrapper.find('[data-testid=image-unshare]').exists()).toBe(false);
  });
});
