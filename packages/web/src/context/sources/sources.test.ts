/**
 * Context sources on the web: the pure parts (words, schedules, budgets, the add form read and written back, dry-run
 * pages added up, the ledger by folder), walking a picked folder and picked files under the rules (ruled-out folders
 * never walked, pages of at most a thousand, the last marked), the browser sync (names sent, wanted files uploaded and
 * handed over a few at a time, more wanted from live events, resuming what a closed tab left), the store on fakes
 * (live progress, decisions, pause, re-evaluate, rollback, a scheduled sync of a kept folder), and the Sources tab
 * mounted on fakes.
 */
import { DEFAULT_SOURCE_RULES, IDS, NO_COUNTS, SourceRules, type ContextSourceId } from '@fnloom/core';
import { flushPromises, mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import { STORES } from '../../state/stores.ts';
import { fakeStores } from '../../test/fakes.ts';
import { sampleGroups } from '../test/fakes.ts';
import SourceLedger from './components/SourceLedger.vue';
import SourcesPanel from './components/SourcesPanel.vue';
import SourceWizard from './components/SourceWizard.vue';
import {
  addArgs, addPreviews, blankDraft, budgetText, byFolder, decidedByText, draftOf, emptyPreview, estimateText, readExtension, readFolder, scheduleModes, scheduleText, updateArgs,
} from './logic/sources.ts';
import { ClientSync } from './logic/upload.ts';
import { pages, walkDirectory, walkPicked, type DirectoryLike, type FileLike, type WalkedFile } from './logic/walk.ts';
import { fakeSources, fakeSourcesApi, fakeSourceEvents, keepingSender, SAMPLE_KINDS, SourcesDouble, sourceRecord } from './test/fakes.ts';

const HANDBOOK: ContextSourceId = IDS.contextSource.parse('csr_handbook');

/** A file the browser would give. */
function file(name: string, text = 'hello', relative?: string): File {
  const made = new File([text], name, { type: 'text/plain', lastModified: 1_000 });
  if (relative !== undefined) { Object.defineProperty(made, 'webkitRelativePath', { value: relative }); }
  return made;
}

/** Whether a value is a nested folder. */
function isTree(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** A folder handle over a nested object: strings are files, objects folders. */
function folder(name: string, tree: Record<string, unknown>): DirectoryLike {
  return {
    kind: 'directory', name,
    async *values() {
      for (const [key, value] of Object.entries(tree)) {
        if (typeof value === 'string') {
          const handle: FileLike = { kind: 'file', name: key, getFile: () => Promise.resolve(file(key, value)) };
          yield handle;
        } else if (isTree(value)) {
          yield folder(key, value);
        }
      }
    },
  };
}

async function all<T>(rows: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const row of rows) { out.push(row); }
  return out;
}

async function* fromList<T>(list: readonly T[]): AsyncGenerator<T> { for (const one of list) { yield one; } }

describe('sources, the pure parts', () => {
  it('says who decided and how a source runs', () => {
    expect(decidedByText('user:act_ada', 'act_ada')).toBe('You');
    expect(decidedByText('user:act_bob', 'act_ada', () => 'Bob')).toBe('Bob');
    expect(decidedByText('model:source_pick')).toBe('Source file picker');
    expect(decidedByText('llm:openai/gpt-5-mini')).toBe('LLM (openai/gpt-5-mini)');
    expect(decidedByText('rules')).toBe('File rules');
    expect(scheduleText({ mode: 'manual' })).toBe('By hand');
    expect(scheduleText({ mode: 'periodic', every: 'daily' })).toBe('Every day');
    expect(scheduleText({ mode: 'periodic', every: 'custom', minutes: 180 })).toBe('Every 3 hours');
    expect(budgetText({ budget: { maxCost: 5, period: 'month' } }, 0.42)).toBe('$0.42 of $5.00 this month');
    expect(budgetText({}, 0)).toBe('$0 spent, no budget');
  });

  it('offers only the schedules a kind supports', () => {
    expect([...scheduleModes(SAMPLE_KINDS, 'zip')]).toEqual(['manual']);
    expect([...scheduleModes(SAMPLE_KINDS, 'local-folder')].sort()).toEqual(['manual', 'periodic']);
  });

  it('starts a new source on documents and text, deciding by nobody, 256 names per LLM call', () => {
    const draft = blankDraft('files', 'shared');
    expect(draft.types).toEqual(['documents', 'text']);
    expect(draft.decideBy).toBe('none');
    expect(draft.llmBatch).toBe('256');
    expect(draft.personalData).toBe('hold');
  });

  it('reads the form into a new source, refusing what is missing', () => {
    expect(addArgs({ ...blankDraft('zip', 'shared'), name: '' })).toEqual({ ok: false, problem: 'Give the source a name.' });
    expect(addArgs({ ...blankDraft('zip', ''), name: 'Docs' })).toMatchObject({ ok: false });
    const noLogic = addArgs({ ...blankDraft('zip', 'shared'), name: 'Docs', decideBy: 'model' });
    expect(!noLogic.ok && noLogic.problem).toContain('decision instructions');
    expect(addArgs({ ...blankDraft('zip', 'shared'), name: 'Docs', decideBy: 'llm', logic: 'Policies only', llmBatch: '0' })).toMatchObject({ ok: false });
    const read = addArgs({
      ...blankDraft('local-folder', 'shared'), name: ' Handbook ', dirsExclude: ['drafts'], decideBy: 'llm', logic: 'Policies only', llmBatch: '64', scheduleMode: 'periodic', every: 'custom',
      minutes: '90', budget: '2.5', period: 'week', maxMb: '10',
    });
    expect(read).toEqual({
      ok: true,
      value: {
        name: 'Handbook', group: 'shared', kind: 'local-folder', personalData: 'hold', budget: { maxCost: 2.5, period: 'week' }, schedule: { mode: 'periodic', every: 'custom', minutes: 90 },
        decide: { by: 'llm', logic: 'Policies only', llmBatch: 64 },
        rules: { types: ['documents', 'text'], dirsInclude: [], dirsExclude: ['drafts'], include: [], exclude: [], maxBytes: 10 * 1024 * 1024, hidden: false },
      },
    });
  });

  it('reads a source back into the form, and a removed budget as null', () => {
    const source = sourceRecord({ id: HANDBOOK, name: 'Handbook', budget: { maxCost: 5, period: 'month' }, decide: { by: 'model', logic: 'x', llmBatch: 256, threshold: 0.7 } });
    const draft = draftOf(source);
    expect(draft).toMatchObject({ name: 'Handbook', budget: '5', decideBy: 'model', threshold: '0.7' });
    const read = updateArgs(source, { ...draft, budget: '' });
    expect(read.ok && read.value.budget).toBe(null);
    expect(read.ok && read.value.decide).toEqual({ by: 'model', logic: 'x', llmBatch: 256, threshold: 0.7 });
  });

  it('reads typed extensions and folders', () => {
    expect(readExtension('MD')).toBe('.md');
    expect(readExtension('.not an ext')).toBeUndefined();
    expect(readFolder('/docs/old/')).toBe('docs/old');
    expect(readFolder('../up')).toBeUndefined();
  });

  it('adds dry-run pages up and works out the calls and cost', () => {
    const one = { ...emptyPreview(256), counts: { ...NO_COUNTS, listed: 1000 }, toDecide: 300, costPerCall: 0.002, samples: { ...emptyPreview().samples, toDecide: ['a.md'] } };
    const two = { ...emptyPreview(256), counts: { ...NO_COUNTS, listed: 20, ruledOut: 4 }, toDecide: 10, costPerCall: 0.002 };
    const total = addPreviews(addPreviews(emptyPreview(), one), two);
    expect(total.counts.listed).toBe(1020);
    expect(total.counts.ruledOut).toBe(4);
    expect(total.toDecide).toBe(310);
    expect(total.calls).toBe(2);
    expect(total.estimate).toBeCloseTo(0.004);
    expect(total.samples.toDecide).toEqual(['a.md']);
    expect(estimateText(total)).toBe('310 files to decide: about 2 calls, about $0.004.');
  });

  it('groups the ledger under its folders', () => {
    const rows = new SourcesDouble().files.filter((one) => one.source === HANDBOOK);
    expect(byFolder(rows).map((group) => [group.folder, group.files.map((one) => one.path)])).toEqual([
      ['', ['logo.png']], ['drafts', ['drafts/overtime-v2.md']], ['notes', ['notes/todo.txt']], ['policies', ['policies/holidays.pdf', 'policies/overtime.md']],
    ]);
  });
});

describe('walking what was picked', () => {
  const rules: SourceRules = SourceRules.parse({ dirsExclude: ['drafts'] });

  it('walks a folder under the rules: ruled-out folders listed but never walked, ruled-out files listed and never read', async () => {
    const root = folder('Handbook', {
      policies: { 'overtime.md': 'Overtime is paid at 1.5x.', 'logo.png': 'png' },
      drafts: { 'secret.md': 'never seen' },
      '.git': { config: 'x' },
      'readme.txt': 'hi',
    });
    const rows = await all(walkDirectory(root, { rules, hash: false }));
    expect(rows.map((row) => [row.listed.path, row.listed.dir === true, row.read !== undefined])).toEqual([
      ['.git', true, false], ['drafts', true, false], ['policies', true, false], ['policies/logo.png', false, false], ['policies/overtime.md', false, true], ['readme.txt', false, true],
    ]);
  });

  it('hashes only files the rules let through', async () => {
    const hashed: string[] = [];
    const rows = await all(walkDirectory(folder('x', { 'a.md': 'a', 'b.png': 'b' }), { rules: DEFAULT_SOURCE_RULES, hash: (blob) => { hashed.push(String(blob.size)); return Promise.resolve('h'); } }));
    expect(rows.map((row) => row.listed.hash)).toEqual(['h', undefined]);
    expect(hashed).toHaveLength(1);
  });

  it('walks a picked folder\'s files (paths under the picked folder) and picked files by name', async () => {
    const files = [file('a.md', 'x', 'Handbook/policies/a.md'), file('b.md', 'x', 'Handbook/drafts/b.md'), file('c.md', 'x', 'Handbook/c.md')];
    const rows = await all(walkPicked(files, { rules, hash: false, folder: true }));
    expect(rows.map((row) => row.listed.path)).toEqual(['c.md', 'drafts', 'policies', 'policies/a.md']);
    const loose = await all(walkPicked([file('one.txt'), file('two.md')], { rules: DEFAULT_SOURCE_RULES, hash: false }));
    expect(loose.map((row) => row.listed.path)).toEqual(['one.txt', 'two.md']);
  });

  it('pages rows by a thousand, marking the last', async () => {
    const rows = Array.from({ length: 2_001 }, (_x, i) => i);
    const out = await all(pages(fromList(rows)));
    expect(out.map((page) => [page.rows.length, page.done])).toEqual([[1000, false], [1000, false], [1, true]]);
    expect((await all(pages(fromList([])))).map((page) => [page.rows.length, page.done])).toEqual([[0, true]]);
  });
});

/** Walked rows of files with their bytes. */
function walked(paths: readonly string[]): WalkedFile[] {
  return paths.map((path) => ({ listed: { path, size: 5 }, read: () => Promise.resolve(new Blob(['hello'])) }));
}

describe('the browser sync', () => {
  it('sends the names, uploads what is wanted and hands each over, then ends when the hub has settled', async () => {
    const state = new SourcesDouble();
    const api = fakeSourcesApi(state);
    const events = fakeSourceEvents();
    const sender = keepingSender();
    const sync = new ClientSync({ api, sender, events: events.events, concurrency: 2 });
    state.sources = state.sources.map((one) => ({ ...one, decide: { by: 'none', logic: '', llmBatch: 256 } }));
    const running = sync.run(HANDBOOK, fromList(walked(['a.md', 'b.md', 'c.png', 'd.txt'])));
    await flushPromises();
    events.push({ source: HANDBOOK, group: 'shared', change: { type: 'progress', state: 'importing', counts: NO_COUNTS, cost: 0 } });
    const done = await running;
    expect(done.phase).toBe('done');
    expect(api.listPage.calls).toHaveLength(1);
    expect(api.listPage.calls[0]?.[0].done).toBe(true);
    expect(state.ready.sort()).toEqual(['a.md', 'b.md', 'd.txt']);
    expect(sender.sent).toHaveLength(3);
    expect(done).toMatchObject({ listed: 4, wanted: 3, uploaded: 3, failed: 0 });
  });

  it('uploads files the decider wants later, from live events, and waits while the hub is deciding', async () => {
    const state = new SourcesDouble();
    const api = fakeSourcesApi(state);
    const events = fakeSourceEvents();
    const sync = new ClientSync({ api, sender: keepingSender(), events: events.events });
    const running = sync.run(HANDBOOK, fromList(walked(['policies/a.md', 'drafts/b.md'])));
    await flushPromises();
    events.push({ source: HANDBOOK, group: 'shared', change: { type: 'progress', state: 'deciding', counts: NO_COUNTS, cost: 0 } });
    await flushPromises();
    expect(sync.progress.value?.phase).toBe('waiting');
    const id = sync.progress.value?.sync;
    if (id === undefined) { throw new Error('no sync'); }
    state.files = state.files.map((one) => (one.path === 'policies/a.md' ? { ...one, decision: 'included' } : one));
    events.push({ source: HANDBOOK, group: 'shared', change: { type: 'wanted', sync: id, paths: ['policies/a.md'] } });
    events.push({ source: HANDBOOK, group: 'shared', change: { type: 'progress', state: 'importing', counts: NO_COUNTS, cost: 0 } });
    const done = await running;
    expect(done).toMatchObject({ phase: 'done', uploaded: 1 });
    expect(state.ready).toEqual(['policies/a.md']);
  });

  it('counts a failed upload and goes on', async () => {
    const state = new SourcesDouble();
    state.sources = state.sources.map((one) => ({ ...one, decide: { by: 'none', logic: '', llmBatch: 256 } }));
    const api = fakeSourcesApi(state);
    const events = fakeSourceEvents();
    const sync = new ClientSync({ api, sender: keepingSender(new Set(['https://hub.test/up/a.md'])), events: events.events });
    const running = sync.run(HANDBOOK, fromList(walked(['a.md', 'b.md'])));
    await flushPromises();
    events.push({ source: HANDBOOK, group: 'shared', change: { type: 'progress', state: 'idle', counts: NO_COUNTS, cost: 0 } });
    const done = await running;
    expect(done).toMatchObject({ phase: 'done', uploaded: 1, failed: 1 });
    expect(done.problem).toContain('a.md');
  });

  it('resumes what a closed tab left: only the still-wanted files, without listing again', async () => {
    const state = new SourcesDouble();
    const api = fakeSourcesApi(state);
    const id = IDS.sourceSync.parse('ssy_left');
    let asked = 0;
    api.wanted.call = () => { asked += 1; return Promise.resolve(asked === 1 ? { sync: id, paths: ['policies/overtime.md'], more: false } : { sync: id, paths: [], more: false }); };
    const events = fakeSourceEvents();
    const sync = new ClientSync({ api, sender: keepingSender(), events: events.events });
    const running = sync.resume(HANDBOOK, fromList(walked(['policies/overtime.md', 'notes/todo.txt'])));
    await flushPromises();
    events.push({ source: HANDBOOK, group: 'shared', change: { type: 'progress', state: 'importing', counts: NO_COUNTS, cost: 0 } });
    const done = await running;
    expect(done).toMatchObject({ phase: 'done', uploaded: 1 });
    expect(api.listPage.calls).toHaveLength(0);
    expect(api.ready.calls.map((call) => call[0].sync)).toEqual([id]);
  });

  it('previews a walk page by page, keeping nothing', async () => {
    const { sources, api, state } = fakeSources();
    state.sources = state.sources.map((one) => ({ ...one, decide: { by: 'model', logic: 'x', llmBatch: 256 } }));
    const view = state.view(state.get(HANDBOOK));
    const result = await sources.dryRun(view, { kind: 'files', files: [file('a.md'), file('b.png'), file('c.txt')] });
    expect(result.ok && result.value).toMatchObject({ toDecide: 2, calls: 1, counts: { listed: 3, ruledOut: 1 } });
    expect(api.listPage.calls).toHaveLength(0);
    expect(state.ready).toEqual([]);
  });
});

describe('the sources store', () => {
  it('loads a group\'s sources and opens one with its ledger, versions and audit', async () => {
    const { sources } = fakeSources();
    await sources.load({ group: 'shared', sub: true });
    expect(sources.list.value.value?.map((one) => one.source.name)).toEqual(['Team handbook']);
    await sources.open(HANDBOOK);
    expect(sources.files.value.value?.total).toBe(6);
    expect(sources.syncs.value.value?.items.map((one) => one.number)).toEqual([2, 1]);
    expect(sources.audit.value.value?.items).toHaveLength(2);
    await sources.loadFiles({ decision: 'pending' });
    expect(sources.files.value.value?.items.map((one) => one.path)).toEqual(['notes/todo.txt']);
  });

  it('follows live progress and decisions, reloading the open source once for a burst', async () => {
    const { sources, events, api } = fakeSources();
    const stop = sources.follow();
    await sources.open(HANDBOOK);
    const before = api.get.calls.length;
    events.push({ source: HANDBOOK, group: 'shared', change: { type: 'progress', state: 'deciding', counts: { ...NO_COUNTS, listed: 40, decided: 12 }, cost: 0.001 } });
    events.push({ source: HANDBOOK, group: 'shared', change: { type: 'decided', files: [{ path: 'a.md', decision: 'included', by: 'model:source_pick' }, { path: 'b.md', decision: 'excluded', by: 'model:source_pick' }] } });
    events.push({ source: HANDBOOK, group: 'shared', change: { type: 'decided', files: [{ path: 'c.md', decision: 'included' }] } });
    expect(sources.live.value.get(HANDBOOK)).toMatchObject({ state: 'deciding', counts: { decided: 12 } });
    expect(sources.decided.value.map((one) => one.path)).toEqual(['c.md', 'b.md', 'a.md']);
    await new Promise((resolve) => { setTimeout(resolve, 5); });
    await flushPromises();
    expect(api.get.calls.length).toBe(before + 1);
    stop();
    expect(events.listeners).toBe(0);
  });

  it('decides files for a person, pauses a group\'s sources at once, re-evaluates and rolls back', async () => {
    const { sources, api, state } = fakeSources();
    await sources.open(HANDBOOK);
    const decided = await sources.decide({ source: HANDBOOK, paths: ['notes'], decision: 'excluded', reason: 'Not policy' });
    expect(decided.ok && decided.value.decided).toBe(1);
    expect(state.files.find((one) => one.path === 'notes/todo.txt')).toMatchObject({ decision: 'excluded', decidedBy: 'user:act_ada' });
    const paused = await sources.pause({ group: 'shared', paused: true });
    expect(paused.ok && paused.value.changed).toEqual([HANDBOOK]);
    const preview = await sources.reevaluate(HANDBOOK, false, true);
    expect(preview.ok && preview.value.flips).toHaveLength(1);
    expect(api.reevaluate.calls[0]?.[0]).toEqual({ source: HANDBOOK, apply: false, sample: true });
    const rolled = await sources.rollback(HANDBOOK, 1, true);
    expect(rolled.ok && rolled.value.sync?.mode).toBe('rollback');
  });

  it('syncs a zip by uploading it and handing it to the hub', async () => {
    const { sources, api, state, sender } = fakeSources();
    const view = state.view(state.get(IDS.contextSource.parse('csr_contracts')));
    const result = await sources.sync(view, { kind: 'zip', file: file('contracts.zip') });
    expect(result.ok).toBe(true);
    expect(sender.sent).toEqual(['https://hub.test/up/contracts.zip']);
    expect(api.sync.calls.at(-1)?.[0]).toMatchObject({ source: 'csr_contracts', upload: { hash: 'e'.repeat(64) } });
  });
});

describe('the Sources tab', () => {
  it('lists a group\'s sources, opens one, and shows its ledger with who decided', async () => {
    const { stores } = fakeStores({ signedIn: true });
    const wrapper = mount(SourcesPanel, { props: { group: 'shared', groups: sampleGroups(), source: '', me: 'act_ada' }, global: { provide: { [STORES]: stores } } });
    await flushPromises();
    const cards = wrapper.findAll('[data-testid="source-card"]');
    expect(cards.map((card) => card.text())).toEqual([expect.stringContaining('Team handbook')]);
    expect(cards[0]?.text()).toContain('Every day');
    await cards[0]?.trigger('click');
    expect(wrapper.emitted('update:source')?.[0]).toEqual([HANDBOOK]);
    await wrapper.setProps({ source: HANDBOOK });
    await flushPromises();
    expect(wrapper.find('[data-testid="source-detail"]').exists()).toBe(true);
    const ledger = wrapper.find('[data-testid="source-ledger"]');
    expect(ledger.text()).toContain('overtime.md');
    expect(ledger.text()).toContain('Source file picker');
    expect(ledger.text()).toContain('You');
    expect(ledger.text()).toContain('3 email addresses');
    wrapper.unmount();
  });

  it('asks before excluding, and says it removes for good', async () => {
    const { sources, state } = fakeSources();
    await sources.open(HANDBOOK);
    const view = state.view(state.get(HANDBOOK));
    const wrapper = mount(SourceLedger, { props: { store: sources, view, me: 'act_ada' }, attachTo: document.body });
    await flushPromises();
    await wrapper.find('[data-path="notes/todo.txt"] input[type="checkbox"]').setValue(true);
    await wrapper.find('[data-testid="source-exclude"]').trigger('click');
    await flushPromises();
    expect(document.body.textContent).toContain('can’t be undone');
    expect(state.files.find((one) => one.path === 'notes/todo.txt')?.decision).toBe('pending');
    document.querySelector<HTMLElement>('[data-testid="source-exclude-confirm"]')?.click();
    await flushPromises();
    expect(state.files.find((one) => one.path === 'notes/todo.txt')?.decision).toBe('excluded');
    expect(wrapper.emitted('done')?.[0]?.[0]).toBe('Excluded 1 file');
    wrapper.unmount();
  });

  it('walks the add-source steps, with cloud kinds locked', async () => {
    const { sources } = fakeSources();
    const wrapper = mount(SourceWizard, {
      props: { open: true, store: sources, kinds: SAMPLE_KINDS, groups: [{ value: 'shared', label: 'Shared' }], defaultGroup: 'shared' }, attachTo: document.body,
    });
    await flushPromises();
    const drive = document.querySelector('[data-kind="google-drive"]');
    expect(drive?.getAttribute('aria-disabled')).toBe('true');
    expect(drive?.textContent).toContain('Coming to fnloom Pro');
    expect(document.querySelector('[data-kind="sharepoint"]')?.textContent).toContain('Coming to fnloom Enterprise');
    expect(document.querySelector('[data-kind="github"]')?.textContent).toContain('Coming to fnloom Enterprise');
    expect(document.querySelector('[data-kind="gitlab"]')?.textContent).toContain('Coming to fnloom Enterprise');
    expect([...document.querySelectorAll('[data-testid="source-kinds-locked"] [data-testid="pro-link"]')].map((link) => link.getAttribute('href'))).toEqual(['https://fnloom.com/pro', 'https://fnloom.com/enterprise']);
    document.querySelector<HTMLElement>('[data-kind="local-folder"]')?.click();
    const next = (): void => { document.querySelector<HTMLElement>('[data-testid="source-next"]')?.click(); };
    next();
    await flushPromises();
    next();
    await flushPromises();
    expect(document.querySelector<HTMLElement>('[data-testid="source-problem"]')?.textContent).toContain('name');
    const name = document.querySelector('[data-testid="source-name"] input') ?? document.querySelector('input');
    if (name instanceof HTMLInputElement) { name.value = 'Handbook'; name.dispatchEvent(new Event('input')); }
    await flushPromises();
    next();
    await flushPromises();
    expect(document.body.textContent).toContain('Kinds of file');
    wrapper.unmount();
  });
});
