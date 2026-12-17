/**
 * The Files tab in happy-dom over a fake machine: its pure parts (viewers by kind, tabs, change bars, CSV, quick open,
 * hex rows, comments by line, markup math), the api over the hub (quiet reads on the picked machine, writes as the
 * person's runs, Send to chat), and the components: the tree, a folder with its README, code with its change bars and
 * comment threads, each kind's viewer, the comment box on a line, replies and resolving, and marking up a picture.
 */
import { InstanceName, jsonOf } from '@fnloom/core';
import type { PageRuns } from '@fnloom/sdk';
import { flushPromises, mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import type { FileKind } from '../../../shared/files-page.ts';
import MachineFiles from '../MachineFiles.vue';
import { hubFilesApi } from './api.ts';
import { FakeFilesApi, fakeHost, fakeHub, startingComments } from './fakes.ts';
import { areaOf, pointIn, rounded, svgPoints } from './ink.ts';
import { commentsByLine, crumbsOf, formatSize, hexRows, lineMarks, parseCsv, placeOf, quickMatches, tabsFor, viewerFor } from './logic.ts';
import { QUERY } from './state.ts';

describe('the Files tab, pure parts', () => {
  it('picks a viewer for every kind, and the tabs a file has', () => {
    const kinds: FileKind[] = ['code', 'text', 'markdown', 'image', 'svg', 'audio', 'video', 'pdf', 'csv', 'json', 'html', 'binary'];
    expect(kinds.map(viewerFor)).toEqual(['code', 'code', 'markdown', 'image', 'image', 'media', 'media', 'pdf', 'csv', 'json', 'html', 'hex']);
    expect(tabsFor({ kind: 'code', repo: true, git: 'modified' })).toEqual(['preview', 'changes', 'history']);
    expect(tabsFor({ kind: 'markdown', repo: true, git: undefined })).toEqual(['preview', 'source', 'history']);
    expect(tabsFor({ kind: 'image', repo: true, git: 'modified' })).toEqual(['preview', 'compare', 'history']);
    expect(tabsFor({ kind: 'code', repo: false, git: undefined })).toEqual(['preview']);
  });

  it('marks added and changed lines, and where lines were removed, from a diff', () => {
    const diff = ['@@ -1,4 +1,4 @@', ' a', '-b', '+B', ' c', '-d', ' e', '+f'].join('\n');
    const { marks, removedAbove } = lineMarks(diff);
    expect([...marks]).toEqual([[2, 'modified'], [5, 'added']]);
    expect([...removedAbove]).toEqual([4]);
  });

  it('reads CSV with quotes, finds files for quick open, dumps bytes and sizes', () => {
    expect(parseCsv('a,b\n"x, y","say ""hi"""\n').rows).toEqual([['a', 'b'], ['x, y', 'say "hi"']]);
    expect(parseCsv('a\tb\n1\t2').rows).toEqual([['a', 'b'], ['1', '2']]);
    expect(quickMatches(['app/src/main.ts', 'app/docs/maintenance.md', 'app/src/cart.ts'], 'main')).toEqual(['app/src/main.ts', 'app/docs/maintenance.md']);
    expect(quickMatches(['app/src/main.ts', 'app/src/cart.ts'], 'scrt')).toEqual(['app/src/cart.ts']);
    expect(hexRows(new Uint8Array([0, 65, 66, 255]))).toEqual([{ offset: '00000000', hex: '00 41 42 ff', text: '.AB.' }]);
    expect([formatSize(812), formatSize(4300), formatSize(12 * 1024 * 1024)]).toEqual(['812 B', '4.2 KB', '12 MB']);
    expect(crumbsOf('app/src')).toEqual([{ name: 'app', path: 'app' }, { name: 'src', path: 'app/src' }]);
  });

  it('groups comments by the line they end on, and says where each is', () => {
    const [lines, area] = startingComments();
    if (lines === undefined || area === undefined) { throw new Error('fixtures'); }
    const grouped = commentsByLine([lines, area]);
    expect([...grouped.byLine.keys()]).toEqual([7]);
    expect(grouped.whole.map((c) => c.id)).toEqual(['c_area']);
    expect([placeOf(lines), placeOf(area), placeOf({ line: 3, selected: true }), placeOf({})]).toEqual(['Lines 6–7', 'Marked area', 'Selected text on line 3', 'The file']);
  });

  it('works out a markup\'s points, area and SVG', () => {
    expect(pointIn({ left: 10, top: 10, width: 100, height: 50 }, 60, 35)).toEqual([0.5, 0.5]);
    expect(pointIn({ left: 0, top: 0, width: 100, height: 100 }, 500, -5)).toEqual([1, 0]);
    expect(areaOf([[0.2, 0.2, 0.4, 0.6]], 1000, 500, 0)).toEqual({ x: 200, y: 100, w: 200, h: 200 });
    expect(rounded([[0.123456, 0.987654]])).toEqual([[0.1235, 0.9877]]);
    expect(svgPoints([0.1, 0.2])).toBe('0.1,0.2 0.1,0.2');
  });
});

describe('the Files tab api', () => {
  it('reads quietly on the picked machine, writes as the person\'s runs there, and sends a comment to a chat', async () => {
    const { hub, asked } = fakeHub((name) => {
      if (name === 'readFn') { return { comments: startingComments(), more: false }; }
      throw new Error(`no ${name}`);
    });
    const runs: Array<{ fn: string; on: string | undefined; title: string }> = [];
    const chats: unknown[] = [];
    const host = { ...fakeHost(undefined, {}, { hub }), openChat: (start: unknown) => { chats.push(start); return Promise.resolve(); } };
    const pageRuns = (title: string): PageRuns => ({
      approvals: [], problem: '', argsOf: () => undefined, attach: () => undefined, approve: () => Promise.resolve(true), refresh: () => undefined, close: () => undefined,
      run: (fn, _args, more) => { runs.push({ fn, on: more?.on, title }); return Promise.resolve({ ok: true, output: jsonOf({ ...startingComments()[0], body: 'Thanks' }) }); },
    });
    const api = hubFilesApi({ ...host, runs: (options) => pageRuns(options.title()) }, 'desk');
    const listed = await api.comments('app/src/main.ts', 'all');
    expect(listed.comments).toHaveLength(2);
    expect(asked[0]).toEqual({ name: 'readFn', body: { fn: 'fs/comments', args: { path: 'app/src/main.ts', status: 'all', limit: 200 }, on: 'desk' } });
    const replied = await api.reply('c_lines', 'Thanks');
    expect(replied.body).toBe('Thanks');
    expect(runs).toEqual([{ fn: 'fs/comment_reply', on: InstanceName.parse('desk'), title: 'Comments on desk' }]);
    const comment = startingComments()[0];
    if (comment === undefined) { throw new Error('fixtures'); }
    await api.sendToChat(comment, 'file:///work/app/src/main.ts');
    expect(chats).toEqual([{ title: 'Comment on app/src/main.ts', run: { fn: 'fs/comment', args: { id: 'c_lines', uri: 'file:///work/app/src/main.ts' } } }]);
    const failing = hubFilesApi(fakeHost(undefined, {}, { hub: fakeHub(() => { throw new Error('app/.env is sensitive'); }).hub }), 'desk');
    await expect(failing.file('app/.env')).rejects.toThrow();
  });
});

/** Mount the tab over a fake machine, at a place given as the URL query. */
async function tab(query: Record<string, string> = {}) {
  const api = new FakeFilesApi();
  const host = fakeHost(undefined, query);
  const wrapper = mount(MachineFiles, { props: { instance: 'desk', host, api, online: true }, attachTo: document.body });
  // the tree loads a folder each time one opens
  for (let i = 0; i < 4; i++) { await flushPromises(); }
  return { api, host, wrapper };
}

describe('the Files tab', () => {
  it('opens a file a chat card points at (find), with its lines marked, and says when it can\'t', async () => {
    const { wrapper, host, api } = await tab({ [QUERY.find]: '/work/app/src/main.ts', [QUERY.line]: '6-7' });
    expect([host.query.get(QUERY.find), host.query.get(QUERY.dir), host.query.get(QUERY.open)]).toEqual([undefined, 'app/src', 'app/src/main.ts']);
    expect(wrapper.findAll('.code .line.goto').map((l) => l.attributes('data-line'))).toEqual(['6', '7']);
    expect(wrapper.findAll('.crumbs .crumb').map((c) => c.text())).toEqual(['Roots', 'app', 'src']);
    // nothing was read before the machine said where the file is
    expect(api.calls.map((c) => c.fn).indexOf('locate')).toBe(0);
    const missing = await tab({ [QUERY.find]: 'src/gone.ts' });
    expect(missing.wrapper.get('[data-ui="Banner"]').text()).toBe("Couldn't open src/gone.ts: src/gone.ts doesn't exist.");
    expect(missing.wrapper.find('.folder').exists()).toBe(true);
  });

  it('shows the roots in the tree and a folder with its entries, marks, comment counts and README', async () => {
    const { wrapper, host } = await tab({ [QUERY.dir]: 'app' });
    expect(wrapper.findAll('.tree .row .name').map((n) => n.text())).toEqual(expect.arrayContaining(['app', 'src', 'README.md']));
    const rows = wrapper.findAll('.folder .entry');
    expect(rows.map((r) => r.find('.name').text())).toEqual(['assets', 'data', 'docs', 'src', 'README.md', 'package.json']);
    expect(rows[3]?.find('.mark').text()).toBe('M');
    expect(rows[0]?.find('.count').text()).toBe('1');
    expect(wrapper.find('.readme').text()).toContain('README.md');
    expect(wrapper.find('.folder .hidden').text()).toContain('2 sensitive entries are not shown');
    await rows[3]?.trigger('click');
    expect(host.query.get(QUERY.dir)).toBe('app/src');
  });

  it('draws code with line numbers, change bars and its comment threads, and comments on a chosen line', async () => {
    const { wrapper, api } = await tab({ [QUERY.dir]: 'app/src', [QUERY.open]: 'app/src/main.ts' });
    const lines = wrapper.findAll('.code .line');
    expect(lines).toHaveLength(11);
    expect(lines[5]?.find('.text').element.textContent).toBe('  const settings = await loadSettings();');
    expect(lines[5]?.find('.bar').classes()).toContain('modified');
    expect(lines[7]?.find('.bar').classes()).toContain('added');
    expect(wrapper.find('.thread-row [data-comment="c_lines"]').text()).toContain('Should the cart wait for the settings?');
    expect(wrapper.find('[data-comment="c_lines"] .agent').text()).toBe('agent');
    await lines[1]?.find('.num').trigger('click');
    await wrapper.find('.ask-button').trigger('click');
    const box = wrapper.find('.composer');
    expect(box.find('.title').text()).toBe('Comment on line 2');
    await box.find('textarea').setValue('Import this lazily.');
    await box.trigger('submit');
    await flushPromises();
    expect(api.calls.find((c) => c.fn === 'addComment')?.args).toMatchObject({ path: 'app/src/main.ts', line: 2, endLine: 2, quote: "import { createCart } from './cart.ts';", body: 'Import this lazily.' });
  });

  it('answers, resolves and sends a comment to a chat from its thread', async () => {
    const { wrapper, api } = await tab({ [QUERY.dir]: 'app/src', [QUERY.open]: 'app/src/main.ts' });
    const thread = () => wrapper.find('[data-comment="c_lines"]');
    await thread().findAll('button').find((b) => b.text() === 'Reply')?.trigger('click');
    await thread().find('textarea').setValue('Do it.');
    await thread().find('form').trigger('submit');
    await flushPromises();
    expect(api.calls.find((c) => c.fn === 'reply')?.args).toEqual({ id: 'c_lines', body: 'Do it.' });
    expect(thread().findAll('.reply').map((r) => r.find('.body').text())).toContain('Do it.');
    await thread().findAll('button').find((b) => b.text() === 'Resolve')?.trigger('click');
    await flushPromises();
    expect(thread().classes()).toContain('resolved');
    await thread().findAll('button').find((b) => b.text() === 'Send to chat')?.trigger('click');
    await flushPromises();
    expect(api.chats).toEqual([{ id: 'c_lines', uri: 'file:///work/app/src/main.ts' }]);
  });

  it('chooses each file\'s viewer by its kind', async () => {
    const csv = await tab({ [QUERY.open]: 'app/data/people.csv' });
    expect(csv.wrapper.findAll('.table tbody tr')).toHaveLength(3);
    expect(csv.wrapper.find('.table tbody tr:nth-child(3)').text()).toContain('Lin, Jr.');
    const json = await tab({ [QUERY.open]: 'app/package.json' });
    expect(json.wrapper.find('.json').text()).toContain('name:');
    const md = await tab({ [QUERY.open]: 'app/docs/plan.md' });
    expect(md.wrapper.find('.doc [data-ui="Markdown"]').exists()).toBe(true);
    expect(md.wrapper.findAll('.tab').map((t) => t.text())).toEqual(['Preview', 'Source', 'History']);
    const picture = await tab({ [QUERY.open]: 'app/assets/logo.png' });
    expect(picture.wrapper.find('.image .stage img').attributes('src')).toContain('data:image/svg+xml');
    expect(picture.wrapper.findAll('.image .pin')).toHaveLength(1);
    expect(picture.wrapper.findAll('.tab').map((t) => t.text())).toEqual(['Preview', 'Compare', 'History']);
  });

  it('marks up a picture with the markup component, then sends its marks as strokes with the area and the words', async () => {
    const { wrapper, api } = await tab({ [QUERY.open]: 'app/assets/logo.png' });
    await wrapper.findAll('.image .tools button').find((b) => b.text() === 'Mark an area')?.trigger('click');
    await flushPromises();
    const markup = wrapper.find('.image [data-ui=ImageMarkup]');
    expect(markup.exists()).toBe(true);
    await markup.find('[data-fake=draw]').trigger('click');
    const box = wrapper.find('.image .composer');
    expect(box.find('.title').text()).toBe('Comment on the marked area');
    await box.find('textarea').setValue('Too bright.');
    await box.trigger('submit');
    await flushPromises();
    const sent = api.calls.find((c) => c.fn === 'addComment')?.args;
    expect(sent).toMatchObject({ path: 'app/assets/logo.png', body: 'Too bright.', strokes: [[0.1, 0.1, 0.5, 0.5], [0.6, 0.2, 0.8, 0.2, 0.8, 0.4, 0.6, 0.4, 0.6, 0.2]] });
    expect(wrapper.find('.image [data-ui=ImageMarkup]').exists()).toBe(false);
  });

  it('lists the work tree\'s changes and opens a file\'s diff', async () => {
    const { wrapper } = await tab({ [QUERY.view]: 'changes' });
    const files = wrapper.findAll('.changes .file');
    expect(files.map((f) => f.find('.path').text())).toEqual(['src/main.ts', 'src/cart.ts', 'assets/logo.png']);
    expect(wrapper.find('.changes .track').text()).toContain('1 to push');
    await files[0]?.trigger('click');
    await flushPromises();
    expect(wrapper.find('.changes .patch').text()).toContain('+2');
  });

  it('shows the repository history with pushed, local and incoming commits, and one commit\'s files', async () => {
    const { wrapper, host } = await tab({ [QUERY.view]: 'history', [QUERY.dir]: 'app' });
    await flushPromises();
    const commits = wrapper.findAll('.history .commit');
    expect(commits.map((c) => c.find('.subject').text())).toEqual(['Prices in two currencies', 'Checkout: pay later', 'Cart keeps its currency', 'First version of the shop']);
    expect(commits.map((c) => c.classes().find((k) => ['incoming', 'local', 'pushed'].includes(k)))).toEqual(['incoming', 'local', 'pushed', 'pushed']);
    await commits[1]?.trigger('click');
    expect(host.query.get(QUERY.commit)).toBe('c3f2a9c1e0d4b5a6978812ab34cd56ef78901234');
    await flushPromises();
    expect(wrapper.find('.history .shown .files').text()).toContain('app/src/main.ts');
  });
});
