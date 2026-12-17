/**
 * A machine's files in memory, for the Files tab's tests and its preview page: a small repository (code, a README, a
 * plan, a picture, a CSV, JSON), its changes and history, and comments that are written, answered and resolved in
 * place. Also a page host whose components are plain stand-ins, so components mount without the app.
 */
import { client } from '@ayepi/core/client';
import { hubWebSpec, type HubWebSpec, type Markup } from '@fnloom/core';
import type { ButtonProps, HubClient, ImageMarkupProps, ImageProps, LoadStateProps, PageHost, PageRuns, SharedComponents, TextareaProps } from '@fnloom/sdk';
import { h, reactive, type FunctionalComponent } from 'vue';
import type { Comment, CommitLine, FileView, FolderEntry, FolderView, GitMark } from '../../../shared/files-page.ts';
import type { FilesApi, NewComment } from './api.ts';
import { kindFromName } from './fake-kinds.ts';

/** The picture in the fake repository: a drawn logo, as an SVG data URL a canvas can read back. */
export const LOGO_URL = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400" viewBox="0 0 640 400"><defs><linearGradient id="g" x1="0" x2="1" y1="0" y2="1"><stop offset="0" stop-color="#6d5dfc"/><stop offset="1" stop-color="#22c3a6"/></linearGradient></defs><rect width="640" height="400" fill="#f4f2ff"/><circle cx="220" cy="200" r="120" fill="url(#g)"/><rect x="330" y="120" width="220" height="40" rx="12" fill="#2b2a3a"/><rect x="330" y="185" width="170" height="28" rx="10" fill="#8b88a6"/><rect x="330" y="235" width="200" height="28" rx="10" fill="#c9c6dd"/></svg>',
)}`;

const T0 = Date.UTC(2026, 10, 27, 9, 30);

const TEXTS: Readonly<Record<string, string>> = {
  'app/README.md': '# Shop app\n\nThe storefront and its checkout.\n\n- `src/` the app\n- `docs/` plans and notes\n\n```mermaid\nflowchart LR\n  Cart --> Checkout --> Paid\n```\n',
  'app/src/main.ts': [
    "import { loadSettings } from './settings.ts';",
    "import { createCart } from './cart.ts';",
    '',
    '/** Starts the shop: reads the settings, then opens the cart. */',
    'export async function start(): Promise<void> {',
    '  const settings = await loadSettings();',
    '  const cart = createCart(settings.currency);',
    "  console.info('shop.started', { items: cart.size });",
    '}',
    '',
    'export const VERSION = 3;',
  ].join('\n'),
  'app/src/cart.ts': 'export function createCart(currency: string) {\n  return { currency, size: 0 };\n}\n',
  'app/docs/plan.md': '# Checkout plan\n\n1. Pay by card.\n2. Pay later.\n\nMath: $e^{i\\pi} + 1 = 0$\n',
  'app/data/people.csv': 'name,role,city\nAda,admin,London\nGrace,member,Arlington\n"Lin, Jr.",member,Taipei\n',
  'app/package.json': '{\n  "name": "shop",\n  "version": "3.0.0",\n  "scripts": { "dev": "vite" },\n  "dependencies": { "vue": "^3.5.0" }\n}\n',
};

/** The tree: each folder's entries. */
const TREE: Readonly<Record<string, ReadonlyArray<{ name: string; type: 'file' | 'folder'; size: number; git?: GitMark }>>> = {
  app: [
    { name: 'assets', type: 'folder', size: 0 }, { name: 'data', type: 'folder', size: 0 }, { name: 'docs', type: 'folder', size: 0 },
    { name: 'src', type: 'folder', size: 0, git: 'modified' }, { name: 'README.md', type: 'file', size: 180 }, { name: 'package.json', type: 'file', size: 120 },
  ],
  'app/src': [{ name: 'main.ts', type: 'file', size: 420, git: 'modified' }, { name: 'cart.ts', type: 'file', size: 70, git: 'new' }],
  'app/docs': [{ name: 'plan.md', type: 'file', size: 90 }],
  'app/assets': [{ name: 'logo.png', type: 'file', size: 48_211, git: 'modified' }],
  'app/data': [{ name: 'people.csv', type: 'file', size: 85 }],
};

const DIFF_MAIN = [
  'diff --git a/src/main.ts b/src/main.ts', '--- a/src/main.ts', '+++ b/src/main.ts', '@@ -3,7 +3,7 @@',
  ' ', ' /** Starts the shop: reads the settings, then opens the cart. */', ' export async function start(): Promise<void> {',
  '-  const settings = loadSettingsSync();', '+  const settings = await loadSettings();', '   const cart = createCart(settings.currency);',
  "+  console.info('shop.started', { items: cart.size });", ' }', '',
].join('\n');

const COMMITS: CommitLine[] = [
  { hash: 'c3f2a9c1e0d4b5a6978812ab34cd56ef78901234', short: 'c3f2a9c', author: 'Ada', time: T0 - 3_600_000, subject: 'Checkout: pay later', parents: [], state: 'local' },
  { hash: 'b2e1d8f0aa11bb22cc33dd44ee55ff6677889900', short: 'b2e1d8f', author: 'Grace', time: T0 - 86_400_000, subject: 'Cart keeps its currency', parents: [], state: 'pushed' },
  { hash: 'a1d0c7e9ff00ee11dd22cc33bb44aa5566778899', short: 'a1d0c7e', author: 'Ada', time: T0 - 3 * 86_400_000, subject: 'First version of the shop', parents: [], state: 'pushed' },
];

/** The comments the fake machine starts with: a thread on lines of code, and a marked area of the picture. */
export function startingComments(): Comment[] {
  return [
    {
      id: 'c_lines', path: 'app/src/main.ts', line: 6, endLine: 7, quote: '  const settings = await loadSettings();\n  const cart = createCart(settings.currency);',
      body: 'Should the cart wait for the settings? Starting it with the default currency would show the page sooner.',
      author: { id: 'act_ada', name: 'Ada' }, from: 'person', status: 'open', createdAt: T0 - 7_200_000, photos: [],
      replies: [{ id: 'r_1', author: { id: 'act_ada', name: 'Ada' }, from: 'agent', body: 'It needs the currency for prices; I can start it with the saved currency and update it once the settings load.', at: T0 - 3_000_000 }],
    },
    {
      id: 'c_area', path: 'app/assets/logo.png', body: 'Make the circle a little smaller so the title has room.', author: { id: 'act_bob', name: 'Bob' }, from: 'person',
      status: 'open', createdAt: T0 - 1_800_000, area: { x: 90, y: 70, w: 260, h: 260 },
      strokes: [[0.2, 0.25, 0.3, 0.18, 0.45, 0.2, 0.52, 0.35, 0.5, 0.65, 0.4, 0.8, 0.25, 0.78, 0.16, 0.6, 0.17, 0.38, 0.2, 0.25]],
      photos: [], replies: [],
    },
  ];
}

/** A fake machine: its files, git and comments, in memory. */
export class FakeFilesApi implements FilesApi {
  readonly comments_ = reactive<Comment[]>(startingComments());
  readonly calls: Array<{ fn: string; args: unknown }> = [];
  readonly chats: Array<{ id: string; uri: string | undefined }> = [];
  nextId = 1;

  entriesOf(path: string): FolderEntry[] {
    const list = TREE[path] ?? [];
    return list.map((e) => {
      const full = `${path}/${e.name}`;
      const comments = this.comments_.filter((c) => c.status === 'open' && (c.path === full || c.path.startsWith(`${full}/`))).length;
      return { name: e.name, path: full, uri: `file:///work/${full}`, type: e.type, size: e.size, modifiedAt: T0 - 600_000, comments, ...(e.git === undefined ? {} : { git: e.git }) };
    });
  }

  folder(path: string): Promise<FolderView> {
    this.calls.push({ fn: 'folder', args: path });
    if (path === '') {
      const open = this.comments_.filter((c) => c.status === 'open').length;
      return Promise.resolve({ path: '', root: '', entries: [{ name: 'app', path: 'app', uri: 'file:///work/app', type: 'folder', size: 0, modifiedAt: T0, comments: open }], hidden: 0, truncated: false, repo: false });
    }
    if (TREE[path] === undefined) { return Promise.reject(new Error(`${path} isn't a folder.`)); }
    const readme = TEXTS[`${path}/README.md`];
    return Promise.resolve({
      path, root: 'app', entries: this.entriesOf(path), hidden: path === 'app' ? 2 : 0, truncated: false, repo: true,
      ...(readme === undefined ? {} : { readme: { path: `${path}/README.md`, text: readme } }),
    });
  }

  file(path: string): Promise<FileView> {
    this.calls.push({ fn: 'file', args: path });
    const name = path.split('/').at(-1) ?? path;
    const parent = path.slice(0, path.lastIndexOf('/'));
    const entry = TREE[parent]?.find((e) => e.name === name);
    if (entry === undefined) { return Promise.reject(new Error(`${path} doesn't exist.`)); }
    const { kind, mime, language } = kindFromName(name);
    const text = TEXTS[path];
    return Promise.resolve({
      path, uri: `file:///work/${path}`, name, kind, mime, size: entry.size, modifiedAt: T0 - 600_000, version: '1', truncated: false, repo: true,
      ...(language === undefined ? {} : { language }), ...(text === undefined ? {} : { text }), ...(entry.git === undefined ? {} : { git: entry.git }),
    });
  }

  /** Paths under the first root (`src/main.ts`), root-named (`app/src`) or absolute under `/work` (`/work/app/src/main.ts`). */
  locate(path: string): Promise<{ path: string; type: 'file' | 'folder' }> {
    this.calls.push({ fn: 'locate', args: path });
    const clean = path.replace(/^\/work\//, '').replace(/\/+$/, '');
    const page = clean === 'app' || clean.startsWith('app/') ? clean : `app/${clean}`;
    if (TREE[page] !== undefined) { return Promise.resolve({ path: page, type: 'folder' }); }
    const parent = page.slice(0, page.lastIndexOf('/'));
    if (TREE[parent]?.some((e) => `${parent}/${e.name}` === page) === true) { return Promise.resolve({ path: page, type: 'file' }); }
    return Promise.reject(new Error(`${path} doesn't exist.`));
  }

  paths(): Promise<{ paths: string[]; truncated: boolean }> {
    return Promise.resolve({ paths: Object.entries(TREE).flatMap(([folder, list]) => list.filter((e) => e.type === 'file').map((e) => `${folder}/${e.name}`)), truncated: false });
  }

  search(query: { query: string; caseSensitive: boolean }) {
    this.calls.push({ fn: 'search', args: query });
    const matches = Object.entries(TEXTS).flatMap(([path, text]) => text.split('\n').flatMap((line, i) => {
      const hit = query.caseSensitive ? line.includes(query.query) : line.toLowerCase().includes(query.query.toLowerCase());
      return hit ? [{ path, line: i + 1, text: line }] : [];
    }));
    return Promise.resolve({ matches, hidden: 0, truncated: false });
  }

  zip(path: string) { return Promise.resolve({ name: `${path.split('/').at(-1) ?? 'files'}.zip`, data: 'UEsFBgAAAAAAAAAAAAAAAAAAAAAAAA==', size: 22 }); }
  versions(paths: readonly string[]) { return Promise.resolve({ versions: paths.map((path) => ({ path, version: '1' })) }); }

  status() {
    return Promise.resolve({
      repos: [{
        root: 'app', branch: 'main', upstream: 'origin/main', ahead: 1, behind: 0, head: 'c3f2a9c', hidden: 1,
        changes: [
          { path: 'app/src/main.ts', state: 'modified' as const, staged: false, unstaged: true, added: 2, removed: 1 },
          { path: 'app/src/cart.ts', state: 'new' as const, staged: false, unstaged: true, added: 3, removed: 0 },
          { path: 'app/assets/logo.png', state: 'modified' as const, staged: false, unstaged: true },
        ],
      }],
    });
  }

  diff(path: string) {
    const diff = path === 'app/src/main.ts' ? DIFF_MAIN : path === 'app/src/cart.ts'
      ? 'diff --git a/src/cart.ts b/src/cart.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/cart.ts\n@@ -0,0 +1,3 @@\n+export function createCart(currency: string) {\n+  return { currency, size: 0 };\n+}\n'
      : '';
    return Promise.resolve({ path, diff, binary: false, truncated: false });
  }

  log(_path: string, skip: number, limit: number) { return Promise.resolve({ commits: COMMITS.slice(skip, skip + limit), more: skip + limit < COMMITS.length }); }

  history() {
    return Promise.resolve({
      commits: COMMITS, incoming: [{ hash: 'd4a3b2c1', short: 'd4a3b2c', author: 'Grace', time: T0 - 1_200_000, subject: 'Prices in two currencies', parents: [], state: 'incoming' as const }],
      incomingTotal: 1, localTotal: '1', more: false, remotes: true, upstream: 'origin/main',
    });
  }

  commit(_root: string, rev: string) {
    const commit = COMMITS.find((c) => c.hash === rev || c.short === rev) ?? COMMITS[0];
    if (commit === undefined) { return Promise.reject(new Error('no commit')); }
    return Promise.resolve({ commit: { ...commit, email: 'ada@example.com', body: '' }, files: [{ path: 'app/src/main.ts', state: 'modified' as const, added: 2, removed: 1 }], hidden: 0 });
  }

  blob() {
    const svg = LOGO_URL.slice(LOGO_URL.indexOf(',') + 1);
    return Promise.resolve({ mime: 'image/svg+xml', data: btoa(decodeURIComponent(svg).replace('#22c3a6', '#f59e0b')), size: 1000 });
  }

  download(uri: string) { return Promise.resolve({ url: uri.endsWith('.png') ? LOGO_URL : 'about:blank', mime: 'image/svg+xml', size: 1000 }); }

  commentsOf(path: string | undefined): Comment[] {
    return this.comments_.filter((c) => path === undefined || c.path === path || c.path.startsWith(`${path}/`));
  }
  comments(path: string | undefined) { return Promise.resolve({ comments: this.commentsOf(path).map((c) => ({ ...c })), more: false }); }
  commentedFiles() { return Promise.resolve({ files: [] }); }
  photo() { return Promise.resolve({ mime: 'image/svg+xml', data: btoa(decodeURIComponent(LOGO_URL.slice(LOGO_URL.indexOf(',') + 1))), size: 1000 }); }

  addComment(comment: NewComment): Promise<Comment> {
    this.calls.push({ fn: 'addComment', args: comment });
    const made: Comment = {
      id: `c_${this.nextId++}`, path: comment.path, body: comment.body, author: { id: 'act_ada', name: 'Ada' }, from: 'person', status: 'open', createdAt: T0, photos: [], replies: [],
      ...(comment.line === undefined ? {} : { line: comment.line }), ...(comment.endLine === undefined ? {} : { endLine: comment.endLine }),
      ...(comment.quote === undefined ? {} : { quote: comment.quote }), ...(comment.selected === true ? { selected: true } : {}),
      ...(comment.area === undefined ? {} : { area: comment.area }), ...(comment.strokes === undefined ? {} : { strokes: comment.strokes }),
      ...(comment.markup === undefined ? {} : { markup: { id: `p_${this.nextId++}`, mime: 'image/png', size: comment.markup.length } }),
    };
    this.comments_.unshift(made);
    return Promise.resolve(made);
  }
  addPhoto(id: string) {
    this.calls.push({ fn: 'addPhoto', args: id });
    const c = this.comments_.find((x) => x.id === id);
    c?.photos.push({ id: `p_${this.nextId++}`, mime: 'image/jpeg', size: 1 });
    return Promise.resolve();
  }
  change(id: string, change: (c: Comment) => void): Promise<Comment> {
    const c = this.comments_.find((x) => x.id === id);
    if (c === undefined) { return Promise.reject(new Error(`There is no comment ${id}`)); }
    change(c);
    return Promise.resolve({ ...c });
  }
  reply(id: string, body: string) { this.calls.push({ fn: 'reply', args: { id, body } }); return this.change(id, (c) => { c.replies.push({ id: `r_${this.nextId++}`, author: { id: 'act_ada', name: 'Ada' }, from: 'person', body, at: T0 }); }); }
  resolve(id: string, resolved: boolean) { this.calls.push({ fn: 'resolve', args: { id, resolved } }); return this.change(id, (c) => { c.status = resolved ? 'resolved' : 'open'; }); }
  remove(id: string) {
    const at = this.comments_.findIndex((c) => c.id === id);
    if (at >= 0) { this.comments_.splice(at, 1); }
    return Promise.resolve(at >= 0);
  }
  sendToChat(comment: Comment, uri: string | undefined) { this.chats.push({ id: comment.id, uri }); return Promise.resolve(); }
}

/** A stand-in for one of the app's components: a plain element with its slots (a closed dialog draws none). */
function standIn<P extends object>(name: string, tag = 'div'): FunctionalComponent<P> {
  const part: FunctionalComponent<P> = (props, { slots, attrs }) => {
    const open: unknown = Reflect.get(props, 'open');
    return h(tag, { 'data-ui': name, class: attrs['class'] }, open === false ? [] : [slots['default']?.(), slots['footer']?.()]);
  };
  part.displayName = `Fake${name}`;
  return part;
}

/** A button stand-in that clicks (and submits its form when it is a submit button). */
const Button: FunctionalComponent<ButtonProps, { click: [] }> = (props, { slots, emit }) =>
  h('button', { 'data-ui': 'Button', type: props.type ?? 'button', onClick: () => { emit('click'); } }, slots['default']?.());
// the click is emitted once, not also passed through as an attribute
Button.inheritAttrs = false;

/** A text area stand-in that works with `v-model`. */
const Textarea: FunctionalComponent<TextareaProps, { 'update:modelValue': [value: string] }> = (props, { emit }) =>
  h('textarea', { value: props.modelValue, onInput: (event: Event) => { const t = event.target; if (t instanceof HTMLTextAreaElement) { emit('update:modelValue', t.value); } } });

/** A load state stand-in: its slot once ready, its problem otherwise. */
const LoadState: FunctionalComponent<LoadStateProps> = (props, { slots }) =>
  (props.problem !== '' ? h('p', { class: 'problem' }, props.problem) : props.ready ? h('div', slots['default']?.()) : h('p', 'Loading'));

/** The marks the markup stand-in draws when its "draw" button is pressed: a pen line and a box on a 1000×500 picture. */
export const FAKE_MARKS: Markup = {
  width: 1000, height: 500, shapes: [
    { id: 'a', kind: 'pen', points: [[0.1, 0.1], [0.5, 0.5]] },
    { id: 'b', kind: 'box', points: [[0.6, 0.2], [0.8, 0.4]] },
  ],
};

/**
 * The markup component as a stand-in: its mode and offered marks as attributes, its `edit` slot, a "draw" button that
 * gives `FAKE_MARKS`, a "clear" button that gives none, and Cancel.
 */
const ImageMarkup: FunctionalComponent<ImageMarkupProps, { 'update:markup': [markup: Markup]; done: [markup: Markup]; cancel: [] }> = (props, { emit, slots, attrs }) =>
  h('div', { 'data-ui': 'ImageMarkup', class: attrs['class'], 'data-mode': props.mode, 'data-marks': (props.marks ?? []).join(','), 'data-src': props.src }, [
    h('button', { type: 'button', 'data-fake': 'draw', onClick: () => { emit('update:markup', FAKE_MARKS); } }, 'draw'),
    h('button', { type: 'button', 'data-fake': 'clear', onClick: () => { emit('update:markup', { width: 1000, height: 500, shapes: [] }); } }, 'clear'),
    h('button', { type: 'button', 'data-fake': 'cancel', onClick: () => { emit('cancel'); } }, 'cancel'),
    slots['edit']?.(),
  ]);
ImageMarkup.props = ['src', 'markup', 'mode', 'marks', 'width', 'height', 'alt', 'doneLabel', 'buttons'];
ImageMarkup.emits = ['update:markup', 'done', 'cancel'];

/** The app's picture as a stand-in: an `<img>` carrying where it is shown and its uri. */
const Image: FunctionalComponent<ImageProps> = (props, { attrs }) =>
  h('img', { 'data-ui': 'Image', class: attrs['class'], src: props.src, alt: props.alt ?? '', 'data-where': props.where, 'data-uri': props.uri, 'data-size': props.size });
Image.props = ['src', 'alt', 'name', 'mime', 'uri', 'contentRef', 'where', 'session', 'run', 'markup', 'size', 'actions', 'outside'];

/** The app's components as stand-ins, for mounting the tab's parts in a test. */
export const STAND_INS: SharedComponents = {
  Frame: standIn('Frame'), Input: standIn('Input', 'input'), Markdown: standIn('Markdown'), Icon: standIn('Icon', 'span'), Empty: standIn('Empty'), LoadState,
  Reasoning: standIn('Reasoning'), Typing: standIn('Typing'), ResourceViewer: standIn('ResourceViewer'), ValueEditor: standIn('ValueEditor'), DataView: standIn('DataView'),
  Button, Select: standIn('Select'), Textarea, Dialog: standIn('Dialog'), Popover: standIn('Popover'), Form: standIn('Form'), Banner: standIn('Banner'), Badge: standIn('Badge', 'span'), Skeleton: standIn('Skeleton'),
  FnPill: standIn('FnPill'), Approval: standIn('Approval'), Conversation: standIn('Conversation'), Composer: standIn('Composer'), Image, ImageMarkup, RecordPicker: standIn('RecordPicker'), Events: standIn('Events'), Sharing: standIn('Sharing'),
};

/**
 * The hub's web API as a real client whose answers come from the test (`answer(endpoint, body)`), so what the tab asks
 * is checked against the hub's own spec; each request is kept.
 */
export function fakeHub(answer: (name: string, body: unknown) => unknown = (name) => { throw new Error(`the fake hub has no ${name}`); }) {
  const asked: Array<{ name: string; body: unknown }> = [];
  const hub: HubClient = client<HubWebSpec>({
    baseUrl: 'http://hub.test/api', manifest: hubWebSpec,
    fetchImpl: async (request) => {
      const name = new URL(request.url).pathname.split('/').filter((part) => part !== '').at(-1) ?? '';
      const text = await request.text();
      const body: unknown = text === '' ? undefined : JSON.parse(text);
      asked.push({ name, body });
      try {
        return Response.json(answer(name, body));
      } catch (error) {
        return Response.json({ error: { code: 'FAILED', message: error instanceof Error ? error.message : String(error) } }, { status: 422 });
      }
    },
  });
  return { hub, asked };
}

/** A page host over a query kept in memory, with the components given (stand-ins by default). */
export function fakeHost(components: SharedComponents = STAND_INS, query: Record<string, string> = {}, more: { hub?: HubClient; runs?: (title: string) => PageRuns } = {}): PageHost & { readonly toasts: string[] } {
  const values = reactive<Record<string, string>>({ ...query });
  const toasts: string[] = [];
  const unused = (what: string) => () => { throw new Error(`the Files tab doesn't use ${what} here`); };
  return {
    toasts,
    user: { kind: 'user', id: 'act_ada', name: 'Ada', email: 'ada@example.com', role: 'admin' },
    hub: more.hub ?? fakeHub().hub,
    query: {
      get values() { return values; },
      get: (key) => values[key],
      set: (patch) => { for (const [key, value] of Object.entries(patch)) { if (value === undefined || value === '') { Reflect.deleteProperty(values, key); } else { values[key] = value; } } },
      bind: (key, fallback = '') => ({ get value() { return values[key] ?? fallback; }, set value(next: string) { values[key] = next; } }),
    },
    href: () => '#', chatHref: () => '#', goChat: () => undefined, runHref: () => '#', goRun: () => undefined, eventHref: () => '#', goEvent: () => undefined, go: () => undefined,
    openChat: () => Promise.resolve(), components, runs: more.runs === undefined ? unused('runs') : (options) => (more.runs ?? unused('runs'))(options.title()),
    inbox: { byRun: () => undefined, load: () => Promise.resolve(), decide: () => Promise.resolve(false), problem: '' },
    notify: { ok: (title) => { toasts.push(title); }, error: (title, detail) => { toasts.push(`${title}${detail === undefined ? '' : `: ${detail}`}`); } },
    format: { cost: (usd) => `$${usd.toFixed(2)}`, relativeTime: (at, now) => `${Math.max(1, Math.round((now - at) / 60_000))}m ago`, fullTime: (at) => new Date(at).toISOString() },
    live: () => undefined,
  };
}
