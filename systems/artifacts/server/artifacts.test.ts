/**
 * The artifacts system over the link, with the SDK test kit and a scripted hub: artifacts kept as the person's
 * records with their search text and check, edits that never fail silently, versions, diff and revert through the
 * hub's history, the document and diagram ops, undo putting a record back, search with the matching section, files
 * made once and kept as hub resources (found again by name), the widgets and web systems drawn on
 * when they answer, and imports through the hub's Markdown form. Mermaid's check is faked here (its worker is tested in
 * pipeline.test.ts).
 */
import { readFileSync } from 'node:fs';
import { reject } from '@ayepi/core';
import { Json, QualifiedName, ResourceRecord, SystemPackageManifest, mintId, type RunSettled } from '@fnloom/core';
import { eventDecl, hub, manifestOf } from '@fnloom/sdk';
import { testHub, type TestSystem } from '@fnloom/sdk/testing';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { artifacts } from '../shared/index.ts';
import { artifactsEvents } from '../shared/events.ts';
import { artifactsEnv } from './env.ts';
import { bestSection, createArtifactsImpl, searchText } from './impl.ts';
import { runFileJob } from './import/jobs.ts';
import { useFileJobs } from './import/offload.ts';
import { RunUploads } from './outputs.ts';
import { toXlsx } from './sheet/index.ts';

/** A matcher for text matching a pattern, typed as what it stands in for. */
const matching = (pattern: RegExp): unknown => expect.stringMatching(pattern);

const packageManifest = SystemPackageManifest.parse(JSON.parse(readFileSync(new URL('../system.json', import.meta.url), 'utf8')));
artifactsEnv.set({ ARTIFACTS_USE_BROWSER: 'true' });

type Kit = TestSystem<'artifacts', (typeof artifacts)['defs']>;
let kit: Kit | undefined;
// files are read in this process here; process.test.ts reads them in their own
beforeAll(() => { useFileJobs({ run: runFileJob }); });
afterAll(() => { useFileJobs(undefined); });
afterEach(async () => { await kit?.stop(); kit = undefined; });

const DOC = '# Plan\n\nShip the beta.\n\n## Goals\n\n- Fifty people by March.\n\n## Pricing\n\nThe price is ten dollars a month.\n';
const FLOW = 'flowchart LR\n  A[Order] --> B[Ship]';
const done = (result: Json): RunSettled => ({ status: 'done', result });
/** A hub call's args, a kept content ref, and an artifact record's value, as far as the tests read them. */
const Args = z.record(z.string(), z.unknown());
const Content = z.object({ size: z.number() });
const Stored = z.object({ text: z.string(), source: z.string() });

/** What the scripted hub saw. */
interface Seen {
  calls: Array<{ fn: string; args: Json }>;
  imports: number;
  kept: Map<string, { size: number }>;
}

/** A file Word saved for the import tests. */
const wordFile = (name: string) => new Uint8Array(readFileSync(new URL(`./import/test-fixtures/word-${name}`, import.meta.url)));

/** Serve the system with a scripted hub: versions from the kit's records, imports kept, widgets and the browser as given. */
async function start(options: { browser?: 'svg' | 'absent' | 'fails'; widgets?: boolean; xlsx?: Uint8Array; files?: Readonly<Record<string, { bytes: Uint8Array; mime?: string; size?: number }>>; noImports?: boolean } = {}): Promise<{ kit: Kit; seen: Seen }> {
  const xlsx = options.xlsx;
  const uploads = new RunUploads('.harness-test/artifacts');
  const mermaid = { check: (source: string) => Promise.resolve(source.includes('-->') && !source.trim().endsWith('-->') ? { ok: true as const, type: 'flowchart-v2' } : { ok: false as const, message: 'Parse error on line 2: oops', line: 2 }) };
  kit = await testHub(artifacts, createArtifactsImpl({ settings: artifactsEnv.parse(), mermaid, uploads }), { serve: { files: uploads.factory } });
  const running = kit;
  const seen: Seen = { calls: [], imports: 0, kept: new Map() };
  running.hub.onResource = (read) => {
    const kept = seen.kept.get(read.uri);
    if (kept !== undefined) { return Promise.resolve({ stat: { uri: read.uri, name: 'kept', type: 'file', size: kept.size, version: 'v1' } }); }
    const name = read.uri.replace('hub://resources/uploads/', '');
    const file = options.files?.[name];
    if (file !== undefined) {
      return Promise.resolve({ stat: { uri: read.uri, name, type: 'file', size: file.size ?? file.bytes.length, version: 'v1', ...(file.mime === undefined ? {} : { mime: file.mime }) }, bytes: running.hub.put(file.bytes, 'application/octet-stream'), text: { inline: Buffer.from(file.bytes).toString('utf8') } });
    }
    if (read.uri === 'hub://resources/uploads/notes.md') {
      return Promise.resolve({ stat: { uri: read.uri, name: 'notes.md', type: 'file', mime: 'text/markdown', version: 'v1' }, text: { inline: '# Notes\n\nImported.' } });
    }
    if (read.uri === 'hub://resources/uploads/budget.csv') {
      return Promise.resolve({ stat: { uri: read.uri, name: 'budget.csv', type: 'file', mime: 'text/csv', version: 'v1' }, text: { inline: 'Item,Cost\nRent,1200\nFood,450\n' } });
    }
    if (read.uri === 'hub://resources/uploads/app.html') {
      return Promise.resolve({ stat: { uri: read.uri, name: 'app.html', type: 'file', mime: 'text/html', version: 'v1' }, text: { inline: '<!doctype html><title>App</title><p id="x">Hi</p>' } });
    }
    if (read.uri === 'hub://resources/uploads/book.xlsx' && xlsx !== undefined) {
      return Promise.resolve({ stat: { uri: read.uri, name: 'book.xlsx', type: 'file', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', version: 'v1' }, bytes: running.hub.put(xlsx, 'application/octet-stream') });
    }
    if (read.uri === 'hub://resources/uploads/plan.wpd') {
      return Promise.resolve({ stat: { uri: read.uri, name: 'plan.wpd', type: 'file', mime: 'application/vnd.wordperfect', version: 'v1' } });
    }
    if (read.uri === 'hub://resources/uploads/plan.docx') {
      return Promise.resolve({ stat: { uri: read.uri, name: 'plan.docx', type: 'file', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', version: 'v1' } });
    }
    return Promise.reject(reject(404, 'NOT_FOUND', 'no such resource'));
  };
  running.hub.onCall = async (call) => {
    seen.calls.push({ fn: call.fn, args: call.args });
    await running.hub.peer().call('child', { parent: call.parent, key: call.key, run: mintId('run') });
    const args = Args.parse(call.args);
    if (call.fn === hub.fns.record_versions.name) {
      const items = running.hub.data.versions.filter((version) => version.record === args['id']).reverse();
      return done(Json.parse({ items }));
    }
    if (call.fn === hub.fns.resource_import.name) {
      seen.imports += 1;
      if (options.noImports === true) { return { status: 'failed', error: { class: 'caller', message: 'The hub is full.' } }; }
      const uri = `hub://resources/${z.string().parse(args['path'])}/${encodeURIComponent(z.string().parse(args['name']))}`;
      const content = Content.parse(args['content']);
      seen.kept.set(uri, { size: content.size });
      const record = ResourceRecord.parse({ uri, system: 'hub', stat: { uri, name: z.string().parse(args['name']), type: 'file', size: content.size, version: 'h' }, links: [], seenAt: 1 });
      return done(Json.parse(record));
    }
    if (call.fn === hub.fns.resource_read.name) {
      return done(Json.parse({ uri: args['uri'], form: 'markdown', text: '# Plan\n\nFrom Word.\n\n![x](image1.png)', offset: 0, total: 30, truncated: false, forms: ['markdown'], offers: [] }));
    }
    if (call.fn === 'widgets/draw') {
      if (options.widgets !== true) { return { status: 'failed', error: { class: 'caller', message: 'widgets/draw is not available: its system is not connected', code: 'UNAVAILABLE' } }; }
      return done({ title: 'Sales', svg: '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="200"><rect width="400" height="200"/></svg>', width: 400, height: 200, readAt: 1_700_000_000_000 });
    }
    if (call.fn === 'web/render') {
      if (options.browser === 'svg' && args['format'] !== 'svg') { return done({ format: z.string().parse(args['format']), data: Buffer.from('drawn page').toString('base64'), width: 1024, height: 900, console: ['Uncaught ReferenceError: x is not defined'] }); }
      if (options.browser === 'svg') { return done({ format: 'svg', data: '<svg viewBox="0 0 120 60"><text>B</text></svg>', width: 120, height: 60, console: [] }); }
      if (options.browser === 'fails') { return { status: 'failed', error: { class: 'retry', message: 'The page took too long.' } }; }
      return { status: 'failed', error: { class: 'caller', message: 'web/render is not found', code: 'FN_NOT_FOUND' } };
    }
    return running.hub.fns.settle(call) ?? done(null);
  };
  return { kit: running, seen };
}

describe('artifacts', () => {
  it('is named as system.json says and declares its record type, groups and page', async () => {
    expect(artifacts.name).toBe(packageManifest.name);
    const manifest = await manifestOf(artifacts, { version: '0.1.0' });
    expect(manifest.types.find((type) => type.name === 'Artifact')?.records).toMatchObject({ shape: 'table', owner: 'person', search: { text: ['title', 'about', 'text'], embed: true } });
    expect(manifest.groups?.map((group) => group.name)).toEqual(['artifacts', 'documents', 'diagrams', 'sheets', 'decks', 'pages', 'templates']);
    expect(manifest.fns.map((fn) => fn.name)).toContain('doc_replace_section');
  });

  // else the hub works out that it writes, and refuses it as a read when it asks for the cost first
  it('says that a fn that reads and can import a resource keeps it', async () => {
    const manifest = await manifestOf(artifacts, { version: '0.1.0' });
    const reads = manifest.fns.filter((fn) => fn.effects?.mode === 'read' && fn.deps.includes(QualifiedName.parse('hub/resource_import')));
    expect(reads.map((fn) => fn.name)).toEqual(expect.arrayContaining(['doc_eval', 'deck_eval']));
    expect(reads.filter((fn) => fn.effects?.keeps?.includes('resources') !== true).map((fn) => fn.name)).toEqual([]);
  });

  it('creates a document as the person\'s record with its text and check, and undo removes it', async () => {
    const { kit: running } = await start();
    const { result } = await running.call('create', { kind: 'document', title: ' Launch plan ', source: DOC, tags: ['Work', 'work'] });
    expect(result.artifact).toMatchObject({ kind: 'document', title: 'Launch plan', version: 1, tags: ['work'], errors: 0, size: DOC.length });
    expect(result.check.ok).toBe(true);
    const [record] = running.records('Artifact');
    expect(Stored.parse(record?.value).text).toContain('ten dollars');
    const run = await running.run('create', { kind: 'diagram', title: 'Bad', source: 'flowchart TD\n A -->' });
    expect(run.outcome).toMatchObject({ status: 'done' });
    expect(running.records('Artifact')).toHaveLength(2);
    if (run.outcome.status === 'done') { expect(run.outcome.result).toMatchObject({ check: { ok: false, errors: 1, problems: [{ line: 2 }] } }); }
  });

  it('refuses a source over the size limit', async () => {
    artifactsEnv.set({ ARTIFACTS_MAX_SOURCE: '1000' });
    try {
      const { kit: running } = await start();
      const run = await running.run('create', { kind: 'document', title: 'Big', source: 'x'.repeat(1001) });
      expect(run.outcome).toMatchObject({ status: 'invalid-input' });
    } finally {
      artifactsEnv.set({ ARTIFACTS_MAX_SOURCE: '1000000' });
    }
  });

  it('reads in windows and earlier versions, edits without failing silently, and diffs and reverts through the history', async () => {
    const { kit: running } = await start();
    const id = (await running.call('create', { kind: 'document', title: 'Plan', source: DOC })).result.artifact.id;
    const read = await running.call('read', { id, offset: 3, limit: 1 });
    expect(read.result).toMatchObject({ source: 'Ship the beta.', from: 3, to: 3, more: true, version: 1 });
    const edited = await running.call('edit', { id, edits: [{ find: 'ten dollars', replace: 'twelve dollars' }], expect: 1 });
    expect(edited.result).toMatchObject({ artifact: { version: 2 }, replaced: [1] });
    const missing = await running.run('edit', { id, edits: [{ find: 'no such text', replace: 'x' }] });
    expect(missing.outcome).toMatchObject({ status: 'invalid-input' });
    const stale = await running.run('edit', { id, edits: [{ find: 'Ship', replace: 'Send' }], expect: 1 });
    expect(stale.outcome).toMatchObject({ status: 'invalid-input' });
    const old = await running.call('read', { id, version: 1 });
    expect(old.result.source).toContain('ten dollars');
    expect((await running.run('read', { id, version: 9 })).outcome).toMatchObject({ status: 'invalid-input' });
    const versions = await running.call('versions', { id });
    expect(versions.result.items.map((item) => item.version)).toEqual([2, 1]);
    const diff = await running.call('diff', { id, from: 1 });
    expect(diff.result).toMatchObject({ added: 1, removed: 1 });
    expect(diff.result.diff).toContain('+The price is twelve dollars a month.');
    const reverted = await running.call('revert', { id, version: 1 });
    expect(reverted.result.artifact.version).toBe(3);
    expect(Stored.parse(running.records('Artifact')[0]?.value).source).toBe(DOC);
  });

  it('says a change lost to another saved at the same moment, never failing the run', async () => {
    const { kit: running } = await start();
    const id = (await running.call('create', { kind: 'document', title: 'Plan', source: DOC })).result.artifact.id;
    // both read version 1; the one that saves second loses at the save itself, past the version check before it
    const [one, two] = await Promise.all([
      running.run('doc_replace_section', { id, section: 'Goals', markdown: '- Eighty people by April.' }),
      running.run('doc_replace_section', { id, section: 'Pricing', markdown: 'The price is twelve dollars a month.' }),
    ]);
    const outcomes = [one.outcome, two.outcome];
    expect(outcomes.filter((outcome) => outcome.status === 'done')).toHaveLength(1);
    const lost = outcomes.find((outcome) => outcome.status !== 'done');
    expect(lost).toMatchObject({ status: 'invalid-input' });
    expect(JSON.stringify(lost)).toContain('changed since version 1');
    expect(running.records('Artifact')[0]?.version).toBe(2);
  });

  it('changes documents by section key, and refuses document ops on a diagram', async () => {
    const { kit: running } = await start();
    const id = (await running.call('create', { kind: 'document', title: 'Plan', source: DOC })).result.artifact.id;
    const shape = await running.call('doc_outline', { id });
    expect(shape.result.sections.map((section) => section.key)).toEqual(['Plan', 'Plan > Goals', 'Plan > Pricing']);
    const section = await running.call('doc_read_section', { id, section: 'Plan > Pricing' });
    expect(section.result.markdown).toBe('## Pricing\n\nThe price is ten dollars a month.');
    await running.call('doc_replace_section', { id, section: 'Goals', markdown: '- Eighty people by April.' });
    await running.call('doc_insert', { id, after: 'end', markdown: '## Risks\n\nLate supplier.' });
    const moved = await running.call('doc_move_section', { id, section: 'Plan > Pricing', after: 'Plan > Risks' });
    expect(moved.result.artifact.version).toBe(4);
    const source = Stored.parse(running.records('Artifact')[0]?.value).source;
    expect(source.indexOf('## Risks')).toBeLessThan(source.indexOf('## Pricing'));
    expect(source).toContain('Eighty people');
    expect((await running.run('doc_replace_section', { id, section: 'Nope', markdown: 'x' })).outcome).toMatchObject({ status: 'invalid-input', invalid: { problems: [{ path: 'section' }] } });
    expect((await running.run('doc_read_section', { id, section: 'Nope' })).outcome).toMatchObject({ status: 'invalid-input' });
    const styled = await running.call('doc_style', { id, theme: 'report', margins: { x: '2cm' }, footer: 'Page {page} of {pages}', toc: true });
    expect(styled.result.check.errors).toBe(0);
    expect(Stored.parse(running.records('Artifact')[0]?.value).source).toMatch(/^---\n[^]*theme: report\nmargins:\n {2}x: 2cm\n[^]*---\n\n# Plan/);
    await running.call('doc_style', { id, remove: ['margins'] });
    expect(Stored.parse(running.records('Artifact')[0]?.value).source).not.toContain('margins');
    expect((await running.run('doc_style', { id, accent: '#ffff00' })).outcome).toMatchObject({ status: 'invalid-input', invalid: { problems: [{ path: 'accent' }] } });
    expect((await running.run('doc_style', { id })).outcome).toMatchObject({ status: 'invalid-input' });
    const diagram = (await running.call('create', { kind: 'diagram', title: 'Flow', source: FLOW })).result.artifact.id;
    expect((await running.run('doc_outline', { id: diagram })).outcome).toMatchObject({ status: 'invalid-input' });
    expect((await running.run('doc_insert', { id: diagram, after: 'end', markdown: 'x' })).outcome).toMatchObject({ status: 'invalid-input' });
    const outlined = await running.call('diagram_outline', { id: diagram });
    expect(outlined.result).toMatchObject({ type: 'flowchart', nodes: [{ id: 'A', label: 'Order' }, { id: 'B', label: 'Ship' }] });
    expect((await running.run('diagram_outline', { id })).outcome).toMatchObject({ status: 'invalid-input' });
    expect((await running.run('read', { id: 'nope' })).outcome).toMatchObject({ status: 'invalid-input' });
    expect((await running.run('read', { id: 'rec_00000000000000000000000000' })).outcome).toMatchObject({ status: 'invalid-input' });
  });

  it('lists, searches with the matching section, checks, rewrites and removes, and undo puts it back', async () => {
    const { kit: running } = await start();
    const id = (await running.call('create', { kind: 'document', title: 'Plan', source: DOC, tags: ['work'] })).result.artifact.id;
    await running.call('create', { kind: 'diagram', title: 'Flow', source: FLOW });
    expect((await running.call('list', { kind: 'diagram' })).result.items.map((item) => item.title)).toEqual(['Flow']);
    expect((await running.call('list', { tag: 'work' })).result.items.map((item) => item.title)).toEqual(['Plan']);
    const hits = await running.call('search', { query: 'price dollars' });
    expect(hits.result.hits[0]).toMatchObject({ artifact: { title: 'Plan' }, section: 'Plan > Pricing' });
    expect(hits.result.hits[0]?.snippet).toContain('price');
    expect((await running.call('check', { id })).result.ok).toBe(true);
    const rewritten = await running.run('rewrite', { id, source: '# New\n', title: 'New plan', about: 'Short.', tags: ['Home'] });
    expect(rewritten.outcome).toMatchObject({ status: 'done', result: { artifact: { title: 'New plan', tags: ['home'], version: 2 } } });
    const removed = await running.run('remove', { id });
    expect(removed.outcome).toMatchObject({ status: 'done', result: { removed: true, title: 'New plan' } });
    expect(running.records('Artifact').map((record) => record.title)).toEqual(['Flow']);
    if (removed.outcome.status === 'done' && removed.outcome.undo !== undefined) {
      const undone = await running.hub.peer().call('undo', { run: running.hub.runInfo(QualifiedName.parse('artifacts/remove')), fn: 'remove', kind: 'native', payload: removed.outcome.undo });
      expect(undone).toMatchObject({ status: 'undone' });
      expect(running.records('Artifact')).toHaveLength(2);
    }
  });

  it('exports a document once, keeps it as a hub resource, finds it again by name, and draws without the widgets system', async () => {
    const { kit: running, seen } = await start();
    const id = (await running.call('create', { kind: 'document', title: 'Plan', source: DOC })).result.artifact.id;
    const pdf = await running.call('export', { id, format: 'pdf' });
    expect(pdf.result).toMatchObject({ mime: 'application/pdf', format: 'pdf', name: matching(/^plan-[0-9a-f]{12}\.pdf$/) });
    expect(pdf.result.uri).toContain(`hub://resources/artifacts/${id}/`);
    expect(seen.calls.find((call) => call.fn === hub.fns.resource_import.name)?.args).toMatchObject({ path: `artifacts/${id}` });
    const again = await running.call('export', { id, format: 'pdf' });
    expect(again.result.uri).toBe(pdf.result.uri);
    expect(seen.imports).toBe(1);
    expect((await running.run('export', { id, format: 'svg' })).outcome).toMatchObject({ status: 'invalid-input', invalid: { problems: [{ path: 'format' }] } });
    const docx = await running.call('export', { id, format: 'docx' });
    expect(docx.result.mime).toMatch(/wordprocessingml/);
    const withWidget = (await running.call('create', { kind: 'document', title: 'Sales', source: '# Sales\n\n```widget\n{"widget": "widgets/sales"}\n```\n' })).result.artifact.id;
    const html = await running.call('export', { id: withWidget, format: 'html' });
    expect(html.result.size).toBeGreaterThan(0);
    // a document with a widget is made again every time: its data is read now
    await running.call('export', { id: withWidget, format: 'html' });
    expect(seen.imports).toBe(4);
  });

  it('renders a page for the model to look at with hub/resource_send', async () => {
    const { kit: running } = await start({ widgets: true });
    const id = (await running.call('create', { kind: 'document', title: 'Plan', source: `${DOC}\n\`\`\`widget\n{"widget": "widgets/sales"}\n\`\`\`\n` })).result.artifact.id;
    const drawn = await running.run('render', { id, page: 3, width: 600 });
    expect(drawn.outcome).toMatchObject({ status: 'done', result: { pages: 1, images: [{ page: 1, width: 600 }] } });
    if (drawn.outcome.status === 'done') { expect(JSON.stringify(drawn.outcome.result)).toMatch(/hub\/resource_send/); }
    if (drawn.outcome.status === 'done') { expect(drawn.outcome.expose).toContainEqual(expect.objectContaining({ fn: 'hub/resource_send' })); }
    expect(drawn.hubCalls.calls.map((call) => call.fn)).toContain('widgets/draw');
  });

  it('says how many pages a document has when its picture was already kept, also from before a restart', async () => {
    const { kit: running, seen } = await start();
    const id = (await running.call('create', { kind: 'document', title: 'Two', source: '# One\n\n::pagebreak\n\n# Two\n' })).result.artifact.id;
    const first = (await running.call('render', { id })).result;
    expect(first.pages).toBe(2);
    const again = (await running.call('render', { id })).result;
    expect([again.pages, again.images]).toEqual([2, first.images]);
    expect(seen.imports).toBe(1);
    // kept by an earlier process: only the uri is known, so the pages are counted again and nothing is kept twice
    vi.spyOn(seen.kept, 'get').mockReturnValue({ size: 9 });
    expect((await running.call('render', { id, page: 2 })).result).toMatchObject({ pages: 2, images: [{ page: 2, width: first.images[0]?.width, height: first.images[0]?.height }] });
    expect(seen.imports).toBe(1);
  });

  it('writes a document for the app\'s View, saved or not, and sends a font once', async () => {
    const { kit: running, seen } = await start();
    const source = '---\r\ntheme: report\r\n---\r\n\r\n# One\r\n\r\nText with *slant*.\r\n\r\n![A](hub://resources/a.png){width=50%}\r\n';
    const { html, fonts } = (await running.call('preview', { source })).result;
    expect(html).toContain('<h1 id="one">One</h1>');
    expect(html).toContain('data-live="picture" data-source="hub://resources/a.png"');
    expect(html).not.toMatch(/<script|@font-face/);
    expect(fonts.map((font) => font.name)).toEqual(['Lora 400', 'Lora 700', 'Lora 400i']);
    expect(fonts.every((font) => font.css?.startsWith('@font-face') === true)).toBe(true);
    const second = (await running.call('preview', { source, have: ['Lora 400', 'Lora 400i'] })).result;
    expect(second.html).toBe(html);
    expect(second.fonts.map((font) => font.css === undefined)).toEqual([true, false, true]);
    expect((await running.call('preview', { source: '# Plain' })).result.fonts).toEqual([]);
    // it asks the hub for nothing: the app draws the pictures, diagrams and widgets
    expect(seen.calls).toEqual([]);
  });

  it('draws diagrams with the browser when it answers, without it otherwise, and says which types need it', async () => {
    const browser = await start({ browser: 'svg' });
    const flow = (await browser.kit.call('create', { kind: 'diagram', title: 'Flow', source: FLOW })).result.artifact.id;
    const svg = await browser.kit.call('export', { id: flow, format: 'svg' });
    expect(svg.result.mime).toBe('image/svg+xml');
    expect(browser.seen.calls.find((call) => call.fn === 'web/render')?.args).toMatchObject({ scripts: ['mermaid'], format: 'svg' });
    await browser.kit.stop();
    const absent = await start({ browser: 'fails' });
    const pie = (await absent.kit.call('create', { kind: 'diagram', title: 'Pie', source: 'pie title P\n "a" : 1 --> x' })).result.artifact.id;
    const failed = await absent.kit.run('export', { id: pie, format: 'png' });
    expect(failed.outcome).toMatchObject({ status: 'failed', error: { message: matching(/couldn't draw the diagram/) } });
    const flowAgain = (await absent.kit.call('create', { kind: 'diagram', title: 'Flow', source: FLOW })).result.artifact.id;
    expect((await absent.kit.call('export', { id: flowAgain, format: 'png' })).result.mime).toBe('image/png');
  });

  it('imports Markdown as it is and a file of another kind through the hub\'s Markdown form, saying what was lost', async () => {
    const { kit: running } = await start();
    const md = await running.call('import', { uri: 'hub://resources/uploads/notes.md' });
    expect(md.result).toMatchObject({ artifact: { title: 'notes', kind: 'document' }, lost: [], report: { kept: [], approximated: [], dropped: [], pictures: 0 } });
    const pdf = await running.call('import', { uri: 'hub://resources/uploads/plan.wpd', title: 'Plan' });
    expect(pdf.result.artifact.title).toBe('Plan');
    expect(pdf.result.lost.join(' ')).toMatch(/layout.*Pictures inside the file/s);
    expect(pdf.result.report.dropped).toEqual(pdf.result.lost);
    expect((await running.run('import', { uri: 'hub://resources/uploads/plan.docx', kind: 'diagram' })).outcome).toMatchObject({ status: 'invalid-input' });
    expect((await running.run('import', { uri: 'hub://resources/uploads/none.md' })).outcome).toMatchObject({ status: 'invalid-input' });
    expect((await running.run('import', { uri: 'not a uri' })).outcome).toMatchObject({ status: 'invalid-input' });
  });

  it('imports a Word file as a document with its pictures under the artifact, and undo takes it out', async () => {
    const { kit: running, seen } = await start({ files: { 'report.docx': { bytes: wordFile('report.docx') } } });
    const run = await running.run('import', { uri: 'hub://resources/uploads/report.docx' });
    if (run.outcome.status !== 'done') { throw new Error(JSON.stringify(run.outcome)); }
    const { artifact, check, lost, report } = run.outcome.result;
    expect(artifact).toMatchObject({ title: 'Harbour review', kind: 'document', about: 'Imported from report.docx.' });
    expect(check.errors).toBe(0);
    expect(report).toMatchObject({ pictures: 2, dropped: lost });
    expect(report.kept).toContain('2 pictures');
    expect(lost).toContain('1 comment: Author on "Fees rose": Is this audited? (under "Overview")');
    expect([...seen.kept.keys()]).toEqual([1, 2].map((number) => `hub://resources/artifacts/${artifact.id}/picture-${String(number)}.png`));
    const source = Stored.parse(running.records('Artifact')[0]?.value).source;
    for (const uri of seen.kept.keys()) { expect(source).toContain(`](${uri}`); }
    // told once, as an import
    expect(running.hub.emitted('artifacts/artifact.created').map((emit) => emit.payload)).toEqual([expect.objectContaining({ artifact: artifact.id, how: 'import' })]);
    expect(run.outcome.undo).toBeDefined();
    if (run.outcome.undo === undefined) { return; }
    expect(await running.hub.peer().call('undo', { run: running.hub.runInfo(QualifiedName.parse('artifacts/import')), fn: 'import', kind: 'native', payload: run.outcome.undo })).toMatchObject({ status: 'undone' });
    expect(running.records('Artifact')).toEqual([]);
  }, 60_000);

  it('makes a template of a Word file, only its look or whole with its slots, and one gives its look to a document', async () => {
    const { kit: running, seen } = await start({ files: { 'report.docx': { bytes: wordFile('report.docx') }, 'letter.dotx': { bytes: wordFile('letter.dotx') } } });
    const sourceOf = (id: string) => Stored.parse(running.records('Artifact').find((record) => record.id === id)?.value).source;
    const look = (await running.call('import', { uri: 'hub://resources/uploads/letter.dotx', as: 'template' })).result;
    expect(look).toMatchObject({ artifact: { title: 'letter', about: 'The look of letter.dotx.', template: { uses: 'look' } }, check: { errors: 0 }, slots: [], lost: [] });
    expect(look.report.kept.join(' ')).toMatch(/page setup.*fonts and text size/);
    expect(sourceOf(look.artifact.id)).toMatch(/theme: classic/);
    expect(sourceOf(look.artifact.id)).not.toContain('Quay');
    // one made from it has the look and starts empty
    const made = (await running.call('from_template', { template: look.artifact.id, title: 'Offer: spring' })).result;
    expect(sourceOf(made.artifact.id)).toMatch(/^---\n(?=[\s\S]*theme: classic)(?=[\s\S]*title: "Offer: spring")[\s\S]*\n---\n\s*$/);
    // a whole one: its slots go out as merge fields and come back as they were
    const source = '---\ntitle: Letter to {{client.name}}\naccent: "#7c2d12"\nfooter: "{{company}} · {page}"\n---\n\nDear **{{client.name}}**, by {{date due "D MMM YYYY"}}: {{money total "EUR"}}.\n\n| Item | Price |\n| --- | --- |\n{{#each items}}\n| {{name}} | {{price}} |\n{{/each}}\n\n{{photo}}\n';
    const { id } = (await running.call('create', { kind: 'document', title: 'Letter', source })).result.artifact;
    await running.call('template_set', { id, template: { slots: { name: 'obj', props: {
      client: { type: { name: 'obj', props: { name: { type: { name: 'text' } } } } }, company: { type: { name: 'text' } }, due: { type: { name: 'date' } }, total: { type: { name: 'artifacts/Money' } }, photo: { type: { name: 'artifacts/Picture' } },
      items: { type: { name: 'list', generic: { V: { name: 'obj', props: { name: { type: { name: 'text' } }, price: { type: { name: 'artifacts/Money' } } } } } } },
    } } } });
    const file = (await running.call('export', { id, format: 'dotx' })).result;
    expect(file).toMatchObject({ mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.template' });
    expect(seen.kept.size).toBeGreaterThan(0);
    // the look goes on a document: its words stay, its title too, and undo puts the look back
    const report = (await running.call('import', { uri: 'hub://resources/uploads/report.docx' })).result.artifact;
    const before = sourceOf(report.id);
    const put = await running.run('apply_look', { id: report.id, from: look.artifact.id });
    if (put.outcome.status !== 'done') { throw new Error(JSON.stringify(put.outcome)); }
    expect(put.outcome.result.applied).toEqual(expect.arrayContaining(['type']));
    const after = sourceOf(report.id);
    expect(after).toMatch(/theme: classic/);
    expect(after.split(/^---$/m).slice(2)).toEqual(before.split(/^---$/m).slice(2));
    expect(await running.hub.peer().call('undo', { run: running.hub.runInfo(QualifiedName.parse('artifacts/apply_look')), fn: 'apply_look', kind: 'native', payload: put.outcome.undo ?? null })).toMatchObject({ status: 'undone' });
    expect(sourceOf(report.id)).toBe(before);
    // one made from a template takes the template's look again without being told which
    const again = (await running.call('apply_look', { id: made.artifact.id })).result;
    expect(again.applied).toEqual([]);
    expect(again.skipped.join(' ')).toMatch(/the same already/);
    const refused = async (args: { id: string; from?: string; parts?: Array<'tables'> }) => (await running.run('apply_look', args)).outcome;
    expect(await refused({ id: report.id })).toMatchObject({ status: 'invalid-input', invalid: { problems: [{ path: 'from', message: matching(/wasn't made from a template/) }] } });
    expect(await refused({ id: report.id, from: id, parts: ['tables'] })).toMatchObject({ status: 'invalid-input', invalid: { problems: [{ path: 'parts' }] } });
    const flow = (await running.call('create', { kind: 'diagram', title: 'Flow', source: FLOW })).result.artifact.id;
    expect(await refused({ id: flow, from: look.artifact.id })).toMatchObject({ status: 'invalid-input', invalid: { problems: [{ path: 'id', message: matching(/no look of its own/) }] } });
    expect(await refused({ id: report.id, from: flow })).toMatchObject({ status: 'invalid-input', invalid: { problems: [{ path: 'from', message: matching(/two of a kind/) }] } });
    expect((await running.run('import', { uri: 'hub://resources/uploads/letter.dotx', uses: 'look' })).outcome).toMatchObject({ status: 'invalid-input', invalid: { problems: [{ path: 'uses' }] } });
    expect((await running.run('import', { uri: 'hub://resources/uploads/app.html', as: 'template' })).outcome).toMatchObject({ status: 'invalid-input', invalid: { problems: [{ path: 'uses', message: matching(/page_edit.*both/) }] } });
  }, 60_000);

  it('gives an artifact made from another its own copies of the pictures, not those the person put in', async () => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    const { kit: running, seen } = await start({ files: { 'logo.png': { bytes: png, mime: 'image/png' }, 'pier.png': { bytes: png, mime: 'image/png' }, 'mine.png': { bytes: png, mime: 'image/png' }, 'terms.pdf': { bytes: png, mime: 'application/pdf' } } });
    const at = (name: string) => `hub://resources/uploads/${name}`;
    const sourceOf = (id: string) => Stored.parse(running.records('Artifact').find((record) => record.id === id)?.value).source;
    const source = `---\nlogo: "${at('logo.png')}"\n---\n\n# For {{client}}\n\n![Pier](${at('pier.png')})\n\n![Gone](${at('gone.png')})\n\n{{photo}}\n\n[Terms](${at('terms.pdf')})\n`;
    const { id } = (await running.call('create', { kind: 'document', title: 'Letter', source })).result.artifact;
    await running.call('template_set', { id, template: { slots: { name: 'obj', props: { client: { type: { name: 'text' } }, photo: { type: { name: 'artifacts/Picture' } } } } } });
    const made = (await running.call('from_template', { template: id, title: 'Acme', values: { client: 'Acme', photo: at('mine.png') } })).result;
    const own = [...seen.kept.keys()];
    expect(own).toHaveLength(2);
    for (const uri of own) { expect(uri).toMatch(new RegExp(`^hub://resources/artifacts/${made.artifact.id}/copy-[0-9a-f]{12}\\.png$`)); }
    const text = sourceOf(made.artifact.id);
    for (const uri of own) { expect(text).toContain(uri); }
    expect(text).not.toContain(at('logo.png'));
    expect(text).not.toContain(at('pier.png'));
    // the person's own picture, one that can't be read and what isn't a picture stay as they are named
    for (const name of ['mine.png', 'gone.png', 'terms.pdf']) { expect(text).toContain(at(name)); }
    expect(sourceOf(id)).toContain(at('logo.png'));
    // told once, as made from a template
    expect(running.hub.emitted('artifacts/artifact.created').map((emit) => emit.payload)).toContainEqual(expect.objectContaining({ artifact: made.artifact.id, how: 'template' }));
    // a copy has its own too
    const copy = (await running.call('copy', { id })).result.artifact;
    expect(sourceOf(copy.id)).toContain(`hub://resources/artifacts/${copy.id}/copy-`);
    expect(sourceOf(copy.id)).not.toContain(at('pier.png'));
    // a look's logo is kept once: put on again it is the same already
    const plain = (await running.call('create', { kind: 'document', title: 'Plain', source: '# Plain\n' })).result.artifact;
    const before = seen.kept.size;
    expect((await running.call('apply_look', { id: plain.id, from: id })).result.applied).toContain('logo');
    expect(sourceOf(plain.id)).toContain(`hub://resources/artifacts/${plain.id}/copy-`);
    expect(seen.kept.size).toBe(before + 1);
    expect((await running.call('apply_look', { id: plain.id, from: id })).result.applied).toEqual([]);
    expect(seen.kept.size).toBe(before + 1);
  }, 60_000);

  it('makes a template of a presentation or a spreadsheet: its look on another, or whole with the slots in it', async () => {
    const fixture = (name: string) => ({ bytes: new Uint8Array(readFileSync(new URL(`./import/test-fixtures/${name}`, import.meta.url))) });
    const { kit: running } = await start({ files: { 'review.pptx': fixture('powerpoint-review.pptx'), 'budget.xlsx': fixture('excel-budget.xlsx'), 'quote.xltx': { bytes: toXlsx({ sheets: [{ name: 'Quote', cells: { A1: 'For {{client}}', A2: '{{#each items}}{{name}}', B2: '{{price}}{{/each}}' } }] }) } } });
    const sourceOf = (id: string) => Stored.parse(running.records('Artifact').find((record) => record.id === id)?.value).source;
    const look = (await running.call('import', { uri: 'hub://resources/uploads/review.pptx', as: 'template' })).result;
    expect(look).toMatchObject({ artifact: { kind: 'deck', title: 'review', template: { uses: 'look' } }, slots: [], check: { errors: 0 } });
    expect(sourceOf(look.artifact.id)).toMatch(/headingFont: serif[\s\S]*logo: hub:/);
    expect(sourceOf(look.artifact.id)).not.toMatch(/quarter/i);
    // only a look: no sheet of its charts beside it
    expect(running.records('Artifact')).toHaveLength(1);
    const deck = (await running.call('create', { kind: 'deck', title: 'Mine', source: '---\ntitle: Mine\ntheme: dark\n---\n\n# Mine\n\n---\n\n# Two\n\n- One\n' })).result.artifact;
    const put = (await running.call('apply_look', { id: deck.id, from: look.artifact.id })).result;
    expect(put.applied).toEqual(['type', 'colors', 'logo', 'footer']);
    expect(sourceOf(deck.id)).toMatch(/title: Mine[\s\S]*titleColor:[\s\S]*# Mine[\s\S]*# Two\n\n- One\n$/);
    const sheet = (await running.call('import', { uri: 'hub://resources/uploads/budget.xlsx', as: 'template' })).result;
    expect(sheet).toMatchObject({ artifact: { kind: 'sheet', template: { uses: 'look' } }, slots: [], lost: [] });
    expect(sheet.report.kept.join(' ')).toMatch(/column widths/);
    expect(sourceOf(sheet.artifact.id)).not.toMatch(/=SUM|"cells": \{\s*"/);
    const quote = (await running.call('import', { uri: 'hub://resources/uploads/quote.xltx', as: 'template', uses: 'both' })).result;
    expect(quote.slots?.map((slot) => [slot.path, slot.type])).toEqual([['client', 'text'], ['items', 'list'], ['items[].name', 'text'], ['items[].price', 'money']]);
    const made = (await running.call('from_template', { template: quote.artifact.id, title: 'Q1', values: { client: 'Acme', items: [{ name: 'Design', price: 10 }, { name: 'Build', price: 20 }] } })).result;
    expect(sourceOf(made.artifact.id)).toMatch(/For Acme[\s\S]*Design[\s\S]*Build/);
  }, 60_000);

  it('imports a presentation as a deck with its charts over a sheet made with it, and undo takes out both', async () => {
    const bytes = new Uint8Array(readFileSync(new URL('./import/test-fixtures/powerpoint-review.pptx', import.meta.url)));
    const { kit: running, seen } = await start({ files: { 'review.pptx': { bytes } } });
    const run = await running.run('import', { uri: 'hub://resources/uploads/review.pptx' });
    if (run.outcome.status !== 'done') { throw new Error(JSON.stringify(run.outcome)); }
    const { artifact, check, report } = run.outcome.result;
    expect(artifact).toMatchObject({ title: 'Harbor Coffee: third quarter review', kind: 'deck', about: 'Imported from review.pptx.' });
    expect(check.errors).toBe(0);
    expect(report.pictures).toBe(2);
    expect(report.kept).toContain('2 charts: drawn from a sheet artifact with the numbers');
    expect(seen.kept.size).toBe(2);
    const sheet = running.records('Artifact').find((record) => record.id !== artifact.id);
    expect(sheet?.value).toMatchObject({ kind: 'sheet', title: 'Harbor Coffee: third quarter review: chart data', errors: 0 });
    expect((await running.call('read', { id: artifact.id })).result.source).toContain(`{"sheet":"${String(sheet?.id)}","range":"'Slide 4'!A1:C4","chart":"bar"`);
    if (run.outcome.undo === undefined) { throw new Error('The import has no undo.'); }
    expect(await running.hub.peer().call('undo', { run: running.hub.runInfo(QualifiedName.parse('artifacts/import')), fn: 'import', kind: 'native', payload: run.outcome.undo })).toMatchObject({ status: 'undone' });
    expect(running.records('Artifact')).toEqual([]);
    expect((await running.run('import', { uri: 'hub://resources/uploads/review.pptx', kind: 'document' })).outcome).toMatchObject({ status: 'invalid-input', invalid: { problems: [{ path: 'kind' }] } });
  }, 60_000);

  it('takes a file\'s comments as notes when asked, and reads a web page as a document or a page', async () => {
    const page = { bytes: Buffer.from('<title>Tides</title><nav>Menu</nav><h1>Tides</h1><p>High at <b>six</b>.</p>'), mime: 'text/html' };
    const { kit: running } = await start({ files: { 'report.docx': { bytes: wordFile('report.docx') }, 'tides.html': page, 'other.md': { bytes: Buffer.from('::: tip\nHi\n:::\n'), mime: 'text/markdown' } } });
    const noted = await running.call('import', { uri: 'hub://resources/uploads/report.docx', comments: 'notes', title: 'Mine' });
    expect(noted.result.artifact.title).toBe('Mine');
    expect(noted.result.report.kept).toContain('1 comment: as notes in the text');
    expect((await running.call('read', { id: noted.result.artifact.id })).result.source).toContain('> [!note] Comment from Author');
    const document = await running.call('import', { uri: 'hub://resources/uploads/tides.html', kind: 'document' });
    expect((await running.call('read', { id: document.result.artifact.id })).result.source).toBe('# Tides\n\nHigh at **six**.\n');
    expect((await running.call('import', { uri: 'hub://resources/uploads/tides.html' })).result.artifact.kind).toBe('page');
    const spelled = await running.call('import', { uri: 'hub://resources/uploads/other.md' });
    expect(spelled.result.report.approximated).toEqual(['1 spelling of another tool: written as ours (line 1)']);
  }, 60_000);

  it('refuses a file it can\'t read with the reason, and keeps nothing of it', async () => {
    const docx = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    const { kit: running, seen } = await start({ files: {
      'locked.docx': { bytes: wordFile('locked.docx') }, 'broken.docx': { bytes: wordFile('report.docx').slice(0, 9_000) }, 'huge.docx': { bytes: new Uint8Array(3), size: 300 * 1024 * 1024 },
      'old.doc': { bytes: new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0, 0, 0, 0]) }, 'noted.pages': { bytes: new Uint8Array([0x50, 0x4b]) }, 'typed': { bytes: Buffer.from('x'), mime: docx },
    } });
    const refused = async (name: string) => { const { outcome } = await running.run('import', { uri: `hub://resources/uploads/${name}` }); return JSON.stringify(outcome); };
    expect(await refused('locked.docx')).toMatch(/invalid-input.*locked\.docx can't be imported\. This file is protected with a password/);
    expect(await refused('broken.docx')).toMatch(/damaged/);
    expect(await refused('huge.docx')).toMatch(/300 MB; files up to 100 MB/);
    expect(await refused('old.doc')).toMatch(/older version of Office/);
    expect(await refused('noted.pages')).toMatch(/\.pages file can't be imported/);
    expect(await refused('typed')).toMatch(/damaged/);
    expect(running.records('Artifact')).toEqual([]);
    expect(seen.imports).toBe(0);
  }, 60_000);

  it('keeps the document when its pictures can\'t be kept, and says so', async () => {
    const { kit: running } = await start({ noImports: true, files: { 'report.docx': { bytes: wordFile('report.docx') } } });
    const { result } = await running.call('import', { uri: 'hub://resources/uploads/report.docx' });
    expect(result.report).toMatchObject({ pictures: 0 });
    expect(result.lost).toContain('2 pictures: could not be kept');
    expect(running.records('Artifact')).toHaveLength(1);
  }, 60_000);
});

const DECK = '---\ntitle: Launch\n---\n\n# Launch\n\nThe plan\n\n---\n\n# Goals\n\n- Fifty people\n';
const PAGE = '<!doctype html>\n<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Tip</title></head>\n<body><h1 id="title">Tip</h1><p id="total">0</p>\n<script>document.getElementById("total").textContent = "18";</script></body></html>\n';

describe('artifacts: sheets, decks, pages and sharing', () => {
  it('makes a sheet, changes it by range, checks errors by cell, reads grids, and exports xlsx, csv and png', async () => {
    const { kit: running } = await start({ widgets: true });
    const made = await running.call('create', { kind: 'sheet', title: 'Budget', source: '' });
    const id = made.result.artifact.id;
    expect(made.result.check).toMatchObject({ ok: true, warnings: 1 });
    const set = await running.call('sheet_set', { id, range: 'A1', values: [['Item', 'Cost', 'Share'], ['Rent', 1200, '=B2/B$4'], ['Food', 450, null], ['Total', '=SUM(B2:B3)', null]] });
    expect(set.result).toMatchObject({ changed: 10, check: { ok: true } });
    const filled = await running.call('sheet_fill', { id, from: 'C2', to: 'C2:C3' });
    expect(filled.result.changed).toBe(1);
    const both = await running.call('sheet_read', { id, show: 'both' });
    expect(both.result.grid).toContain('=SUM(B2:B3) → 1650');
    expect(both.result).toMatchObject({ sheet: 'Sheet1', range: 'A1:C4' });
    const broken = await running.call('sheet_set', { id, range: 'D1', values: [['=1/0']] });
    expect(broken.result.check).toMatchObject({ ok: false, errors: 1, problems: [{ where: 'Sheet1!D1', message: matching(/divides by zero/) }] });
    await running.call('sheet_clear', { id, range: 'D1' });
    await running.call('sheet_format', { id, range: 'B2:B4', format: '$#,##0.00', bold: true, width: 120 });
    expect((await running.run('sheet_format', { id, range: 'B2' })).outcome).toMatchObject({ status: 'invalid-input' });
    const rows = await running.call('sheet_rows', { id, action: 'insert', at: 3 });
    expect(rows.result.note).toContain('Inserted 1 row');
    await running.call('sheet_rows', { id, action: 'delete', at: 3 });
    await running.call('sheet_cols', { id, action: 'insert', at: 'C' });
    await running.call('sheet_cols', { id, action: 'delete', at: 'C' });
    expect((await running.run('sheet_cols', { id, action: 'insert', at: '9' })).outcome).toMatchObject({ status: 'invalid-input', invalid: { problems: [{ path: 'at' }] } });
    await running.call('sheet_sheets', { id, action: 'rename', name: 'Sheet1', to: 'Budget' });
    await running.call('sheet_sheets', { id, action: 'add', name: 'Notes' });
    await running.call('sheet_sheets', { id, action: 'freeze', name: 'Budget', rows: 1 });
    expect((await running.run('sheet_sheets', { id, action: 'add' })).outcome).toMatchObject({ status: 'invalid-input' });
    expect((await running.run('sheet_sheets', { id, action: 'rename', name: 'Budget' })).outcome).toMatchObject({ status: 'invalid-input' });
    await running.call('sheet_sheets', { id, action: 'remove', name: 'Notes' });
    expect((await running.run('sheet_sheets', { id, action: 'remove' })).outcome).toMatchObject({ status: 'invalid-input' });
    await running.call('sheet_name', { id, name: 'Total', ref: 'Budget!B4' });
    await running.call('sheet_sort', { id, range: 'A1:C3', by: [{ column: 'B' }] });
    await running.call('sheet_chart', { id, title: 'Costs', range: 'A1:B3', type: 'pie' });
    expect((await running.run('sheet_chart', { id, title: 'X' })).outcome).toMatchObject({ status: 'invalid-input' });
    const outline = await running.call('sheet_outline', { id });
    expect(outline.result.sheets[0]).toMatchObject({ name: 'Budget', used: 'A1:C4', charts: [{ title: 'Costs', type: 'pie' }], frozen: { rows: 1 } });
    expect(outline.result.names).toEqual([{ name: 'Total', ref: 'Budget!$B$4' }]);
    const checked = await running.call('sheet_check', { id, assertions: [{ cell: 'Budget!B4', equals: 1650 }, { cell: 'C2', between: [0, 0.5] }] });
    expect(checked.result.assertions.map((each) => each.ok)).toEqual([true, true]);
    const table = await running.call('sheet_table', { id, range: 'Budget!A1:B3' });
    expect(table.result.rows).toEqual([['Food', 450], ['Rent', 1200]]);
    expect((await running.run('sheet_table', { id, range: 'zz' })).outcome).toMatchObject({ status: 'invalid-input' });
    for (const format of ['xlsx', 'csv', 'json', 'png'] as const) {
      const file = await running.call('export', { id, format });
      expect(file.result.format).toBe(format);
    }
    const drawn = await running.call('render', { id, range: 'A1:B2' });
    expect(drawn.result.images[0]?.width).toBe(1024);
    expect((await running.run('sheet_set', { id, range: 'A1:B2', values: [[1]] })).outcome).toMatchObject({ status: 'invalid-input', invalid: { problems: [{ path: 'range' }] } });
    const doc = (await running.call('create', { kind: 'document', title: 'D', source: '# D' })).result.artifact.id;
    expect((await running.run('sheet_read', { id: doc })).outcome).toMatchObject({ status: 'invalid-input' });
    expect((await running.run('sheet_set', { id: doc, range: 'A1', values: [[1]] })).outcome).toMatchObject({ status: 'invalid-input', invalid: { problems: [{ path: 'id' }] } });
    const bad = (await running.call('create', { kind: 'sheet', title: 'Bad', source: '{oops' })).result;
    expect(bad.check.ok).toBe(false);
    expect((await running.run('sheet_set', { id: bad.artifact.id, range: 'A1', values: [[1]] })).outcome).toMatchObject({ status: 'invalid-input', invalid: { problems: [{ path: 'id', message: matching(/doesn't read/) }] } });
    expect((await running.run('sheet_outline', { id: bad.artifact.id })).outcome).toMatchObject({ status: 'invalid-input' });
  });

  it('imports CSV and XLSX as sheets and HTML as a page', async () => {
    const xlsx = toXlsx({ sheets: [{ name: 'Q1', cells: { A1: 'n', A2: 2, A3: '=A2*2' } }] });
    const { kit: running } = await start({ xlsx });
    const csv = await running.call('import', { uri: 'hub://resources/uploads/budget.csv' });
    expect(csv.result.artifact).toMatchObject({ kind: 'sheet', title: 'budget' });
    const book = await running.call('import', { uri: 'hub://resources/uploads/book.xlsx' });
    expect(book.result.lost).toEqual([]);
    expect((await running.call('sheet_read', { id: book.result.artifact.id, range: 'A3', show: 'both' })).result.grid).toContain('=A2*2 → 4');
    const page = await running.call('import', { uri: 'hub://resources/uploads/app.html' });
    expect(page.result.artifact.kind).toBe('page');
    expect((await running.run('import', { uri: 'hub://resources/uploads/plan.docx', kind: 'sheet' })).outcome).toMatchObject({ status: 'invalid-input' });
    expect((await running.run('import', { uri: 'hub://resources/uploads/plan.docx', kind: 'page' })).outcome).toMatchObject({ status: 'invalid-input' });
  });

  it('styles a sheet: formats, layout, rules, a table look, validation, notes and links, protection; reads rule looks; exports and imports them', async () => {
    const { kit: running } = await start();
    const id = (await running.call('create', { kind: 'sheet', title: 'Tracker', source: '' })).result.artifact.id;
    await running.call('sheet_set', { id, range: 'A1', values: [['Spring budget', null, null], ['Item', 'Cost', 'Status'], ['Rent', 1200, 'Open'], ['Food', 450, 'Done'], ['Total', '=SUM(B3:B4)', null]] });
    await running.call('sheet_format', { id, range: 'B3:B5', format: 'currency', border: { sides: 'outer', style: 'medium' }, height: 28, strike: false, size: 12, font: 'mono', valign: 'middle', indent: 1 });
    const layout = await running.call('sheet_layout', { id, merge: ['A1:C1'], hide: ['E:E'], gridlines: false, tab: '#0f766e', freeze: { rows: 2 }, protect: true, editable: ['B3:C4'] });
    expect(layout.result.note).toContain('only B3:C4 can be changed');
    expect((await running.run('sheet_layout', { id, merge: ['A3:B3'] })).outcome).toMatchObject({ status: 'invalid-input', invalid: { problems: [{ path: 'sheet', message: matching(/would hide B3/) }] } });
    await running.call('sheet_rule', { id, range: 'B3:B4', rule: { kind: 'compare', op: '>', value: 1000, style: { fill: '#fde2e2' } } });
    await running.call('sheet_rule', { id, range: 'B3:B4', rule: { kind: 'bar' } });
    expect((await running.run('sheet_rule', { id, range: 'B3:B4', rule: { kind: 'compare', op: 'between', value: 1, style: { bold: true } } })).outcome).toMatchObject({ status: 'invalid-input', invalid: { problems: [{ path: 'rule', message: matching(/value2/) }] } });
    expect((await running.run('sheet_rule', { id, range: 'B3:B4' })).outcome).toMatchObject({ status: 'invalid-input', invalid: { problems: [{ path: 'rule' }] } });
    await running.call('sheet_table_style', { id, range: 'A2:C5', look: 'banded', totals: true, filter: true });
    await running.call('sheet_validate', { id, range: 'C3:C20', list: ['Open', 'Done'], message: 'Pick a status.' });
    expect((await running.run('sheet_validate', { id, range: 'C3:C20' })).outcome).toMatchObject({ status: 'invalid-input', invalid: { problems: [{ path: 'range', message: matching(/Give one of/) }] } });
    const broken = await running.call('sheet_set', { id, range: 'C3', values: [['Later']] });
    expect(broken.result.check.problems).toContainEqual(expect.objectContaining({ severity: 'warning', where: 'Sheet1!C3' }));
    await running.call('sheet_set', { id, range: 'C3', values: [['Open']] });
    await running.call('sheet_annotate', { id, cell: 'B3', note: 'From the lease.', link: 'https://example.com/lease' });
    expect((await running.run('sheet_annotate', { id, cell: 'B3', link: 'nowhere' })).outcome).toMatchObject({ status: 'invalid-input', invalid: { problems: [{ path: 'cell' }] } });
    const looks = await running.call('sheet_looks', { id });
    expect(looks.result.cells).toContainEqual(expect.objectContaining({ cell: 'B3', fill: '#fde2e2', bar: { color: '#638ec6', value: 1 } }));
    expect((await running.call('sheet_looks', { id, range: 'B4' })).result.cells.map((cell) => cell.cell)).toEqual(['B4']);
    expect((await running.run('sheet_looks', { id, sheet: 'Nope' })).outcome).toMatchObject({ status: 'invalid-input', invalid: { problems: [{ path: 'sheet' }] } });
    const outline = await running.call('sheet_outline', { id });
    expect(outline.result.sheets[0]?.looks).toContain('merged A1:C1');
    const source = Stored.parse(running.records('Artifact')[0]?.value).source;
    for (const part of ['"merges"', '"hidden"', '"gridlines"', '"tab"', '"tables"', '"rules"', '"validations"', '"notes"', '"links"', '"protect"', '"heights"']) { expect(source).toContain(part); }
    const file = await running.call('export', { id, format: 'xlsx' });
    expect(file.result.format).toBe('xlsx');
    const png = await running.call('render', { id });
    expect(png.result.images).toHaveLength(1);
  });

  it('imports an XLSX with its looks: merges, rules, validation, notes, links, filter and protection', async () => {
    const xlsx = toXlsx({ sheets: [{
      name: 'Q1', cells: { A1: 'Title', A2: 'n', A3: 2, B3: 'Open' }, merges: ['A1:B1'], rules: [{ range: 'A3:A9', rule: { kind: 'bar' } }],
      validations: [{ range: 'B3:B9', list: ['Open', 'Done'] }], notes: { A3: 'Counted twice.' }, links: { A2: 'https://example.com' },
      tables: [{ range: 'A2:B9', look: 'plain', filter: true }], protect: { editable: ['B3:B9'] }, tab: '#ff8800',
    }] });
    const { kit: running } = await start({ xlsx });
    const book = await running.call('import', { uri: 'hub://resources/uploads/book.xlsx' });
    expect(book.result.lost).toEqual([]);
    const source = Stored.parse(running.records('Artifact')[0]?.value).source;
    expect(source).toContain('"merges": ["A1:B1"]');
    expect(source).toContain('"notes": {\n        "A3": "Counted twice."');
    expect(source).toContain('{"range":"A3:A9","rule":{"kind":"bar"');
    expect(source).toContain('{"range":"B3:B9","list":["Open","Done"]}');
    expect(source).toContain('"protect": {"editable":["B3:B9"]}');
    expect(source).toContain('"tab": "#ff8800"');
  });

  it('changes a deck by slide id and exports it', async () => {
    const { kit: running } = await start();
    const id = (await running.call('create', { kind: 'deck', title: 'Launch', source: DECK })).result.artifact.id;
    const outline = await running.call('deck_outline', { id });
    expect(outline.result.slides.map((slide) => slide.id)).toEqual(['launch', 'goals']);
    expect(Stored.parse(running.records('Artifact')[0]?.value).source).toContain('<!-- slide: goals -->');
    const read = await running.call('deck_read_slide', { id, slide: 'goals' });
    expect(read.result.markdown).toContain('Fifty people');
    await running.call('deck_replace_slide', { id, slide: 'goals', markdown: '# Goals\n\n- Eighty people', layout: 'content' });
    const inserted = await running.call('deck_insert_slide', { id, after: 'end', markdown: '# Risks\n\n- Late', slide: 'risks' });
    expect(inserted.result.slide).toBe('risks');
    await running.call('deck_move_slide', { id, slide: 'risks', after: 'launch' });
    await running.call('deck_notes', { id, slide: 'risks', notes: 'Say it calmly.' });
    await running.call('deck_style', { id, theme: 'dark' });
    await running.call('deck_remove_slide', { id, slide: 'risks' });
    expect((await running.run('deck_read_slide', { id, slide: 'nope' })).outcome).toMatchObject({ status: 'invalid-input', invalid: { problems: [{ path: 'slide' }] } });
    expect((await running.run('deck_move_slide', { id, slide: 'nope', after: 'end' })).outcome).toMatchObject({ status: 'invalid-input', invalid: { problems: [{ path: 'slide' }] } });
    for (const format of ['pdf', 'pptx', 'html', 'md', 'png'] as const) {
      expect((await running.call('export', { id, format })).result.format).toBe(format);
    }
    expect((await running.call('render', { id, page: 2 })).result.pages).toBe(2);
  });

  it('edits a page by selector, draws it with the web system, and says plainly when the web system is missing', async () => {
    const web = await start({ browser: 'svg' });
    const id = (await web.kit.call('create', { kind: 'page', title: 'Tip', source: PAGE })).result.artifact.id;
    const outline = await web.kit.call('page_outline', { id });
    expect(outline.result.elements.map((element) => element.id)).toContain('total');
    const read = await web.kit.call('page_read', { id, selector: '#total' });
    expect(read.result.matches[0]?.html).toBe('<p id="total">0</p>');
    const edited = await web.kit.call('page_edit', { id, selector: '#title', action: 'inner', html: 'Tips' });
    expect(edited.result.changed).toBe(1);
    expect((await web.kit.run('page_edit', { id, selector: 'p, h1', action: 'remove' })).outcome).toMatchObject({ status: 'invalid-input', invalid: { problems: [{ path: 'selector' }] } });
    expect((await web.kit.run('page_read', { id, selector: '[[' })).outcome).toMatchObject({ status: 'invalid-input' });
    const drawn = await web.kit.call('render', { id });
    expect(drawn.result.note).toContain('console');
    expect(web.seen.calls.find((call) => call.fn === 'web/render' && JSON.stringify(call.args).includes('Content-Security-Policy'))).toBeDefined();
    expect((await web.kit.call('export', { id, format: 'pdf' })).result.mime).toBe('application/pdf');
    expect((await web.kit.call('export', { id, format: 'html' })).result.mime).toBe('text/html');
    await web.kit.stop();
    const none = await start();
    const other = (await none.kit.call('create', { kind: 'page', title: 'Tip', source: PAGE })).result.artifact.id;
    const failed = await none.kit.run('render', { id: other });
    expect(failed.outcome).toMatchObject({ status: 'failed', error: { message: matching(/needs the web system/) } });
    await none.kit.stop();
    const fails = await start({ browser: 'fails' });
    const third = (await fails.kit.call('create', { kind: 'page', title: 'Tip', source: PAGE })).result.artifact.id;
    expect((await fails.kit.run('export', { id: third, format: 'png' })).outcome).toMatchObject({ status: 'failed' });
  });

  it('shares a copy into the shared library, updates it on sharing again, copies it back, and only the sharer unshares', async () => {
    const { kit: running } = await start();
    const id = (await running.call('create', { kind: 'document', title: 'Plan', source: DOC })).result.artifact.id;
    const shared = await running.call('share', { id });
    expect(shared.result).toMatchObject({ updated: false, shared: { title: 'Plan', shared: { from: id } } });
    const sharedId = shared.result.shared.id;
    await running.call('edit', { id, edits: [{ find: 'ten dollars', replace: 'nine dollars' }] });
    expect((await running.call('share', { id })).result).toMatchObject({ updated: true, shared: { id: sharedId } });
    expect(running.records('SharedArtifact')).toHaveLength(1);
    expect((await running.call('list', { library: 'shared' })).result.items.map((item) => item.id)).toEqual([sharedId]);
    expect((await running.call('search', { query: 'dollars', library: 'shared' })).result.hits).toHaveLength(1);
    expect((await running.call('read', { id: sharedId })).result.source).toContain('nine dollars');
    expect((await running.run('read', { id: sharedId, version: 1 })).outcome).toMatchObject({ status: 'invalid-input' });
    expect((await running.run('edit', { id: sharedId, edits: [{ find: 'Plan', replace: 'X' }] })).outcome).toMatchObject({ status: 'invalid-input', invalid: { problems: [{ message: matching(/artifacts\/copy/) }] } });
    expect((await running.call('export', { id: sharedId, format: 'md' })).result.format).toBe('md');
    const copy = await running.call('copy', { id: sharedId, title: 'My plan' });
    expect(copy.result.artifact).toMatchObject({ title: 'My plan', about: matching(/Copied from the shared "Plan"/) });
    expect((await running.call('copy', { id })).result.artifact.about).toMatch(/Copied from "Plan"/);
    const unshared = await running.run('unshare', { id });
    expect(unshared.outcome).toMatchObject({ status: 'done', result: { removed: true, title: 'Plan' } });
    expect(running.records('SharedArtifact')).toHaveLength(0);
    if (unshared.outcome.status === 'done' && unshared.outcome.undo !== undefined) {
      const undone = await running.hub.peer().call('undo', { run: running.hub.runInfo(QualifiedName.parse('artifacts/unshare')), fn: 'unshare', kind: 'native', payload: unshared.outcome.undo });
      expect(undone).toMatchObject({ status: 'undone' });
      expect(running.records('SharedArtifact')).toHaveLength(1);
    }
    expect((await running.run('unshare', { id: 'rec_00000000000000000000000000' })).outcome).toMatchObject({ status: 'invalid-input' });
    expect((await running.run('unshare', { id: 'nope' })).outcome).toMatchObject({ status: 'invalid-input' });
    expect((await running.run('share', { id: sharedId })).outcome).toMatchObject({ status: 'invalid-input' });
  });
});

describe('search text and sections', () => {
  it('reads a document without markup, a diagram by its labels, and finds the best section', () => {
    expect(searchText('document', '# Title\n\n**Bold** words\n\n```widget\n{"widget": "widgets/sales"}\n```')).toContain('widgets/sales');
    expect(searchText('diagram', FLOW)).toContain('Order');
    expect(searchText('sheet', 'raw')).toBe('raw');
    expect(searchText('sheet', '{"sheets": [{"name": "S", "cells": {"A1": "Rent"}}]}')).toContain('Rent');
    expect(searchText('deck', '# One\n\nWords')).toContain('Words');
    expect(searchText('page', '<title>T</title><p>Hello</p>')).toContain('Hello');
    expect(bestSection(DOC, 'goals people')).toMatchObject({ section: 'Plan > Goals' });
    expect(bestSection('no headings here', 'zzz').section).toBeUndefined();
  });
});

describe('artifacts events', () => {
  const payloads = (running: Kit, name: string): unknown[] => running.hub.emitted(`artifacts/${name}`).map((emit) => emit.payload);

  it('declares every event with a valid sample, and no record events for its types', async () => {
    for (const [name, def] of Object.entries(artifactsEvents)) { expect(eventDecl(name, def).name).toBe(name); }
    const manifest = await manifestOf(artifacts, { version: '0.1.0' });
    expect(manifest.types.filter((type) => type.records !== undefined).map((type) => type.records?.events)).toEqual([false, false]);
  });

  it('tells an artifact made, changed once per run in a while, broken, reverted, exported, shared, copied and deleted', async () => {
    const { kit: running } = await start();
    const { result } = await running.call('create', { kind: 'document', title: 'Plan', source: DOC });
    const id = result.artifact.id;
    const by = running.hub.runInfo('artifacts/create').user.id;
    expect(payloads(running, 'artifact.created')).toEqual([expect.objectContaining({ artifact: id, kind: 'document', title: 'Plan', version: 1, how: 'create', by })]);

    // two edits in one run are one event; another run tells again
    const run = running.hub.runInfo('artifacts/edit');
    await running.run('edit', { id, edits: [{ find: 'Ship the beta.', replace: 'Ship it.' }] }, { run });
    await running.run('edit', { id, edits: [{ find: 'Ship it.', replace: 'Ship the beta now.' }] }, { run });
    expect(payloads(running, 'artifact.changed')).toEqual([expect.objectContaining({ artifact: id, version: 2, op: 'edit' })]);
    await running.call('rewrite', { id, source: DOC });
    expect(payloads(running, 'artifact.changed')).toHaveLength(2);

    await running.call('revert', { id, version: 1 });
    expect(payloads(running, 'artifact.reverted')).toEqual([expect.objectContaining({ artifact: id, to: 1 })]);

    await running.call('export', { id, format: 'md' });
    const matcher1: unknown = expect.stringContaining('hub://resources/');
    expect(payloads(running, 'artifact.exported')).toEqual([expect.objectContaining({ artifact: id, format: 'md', uri: matcher1 })]);

    const shared = await running.call('share', { id });
    expect(payloads(running, 'artifact.shared')).toEqual([expect.objectContaining({ artifact: id, shared: shared.result.shared.id, again: false })]);
    const copied = await running.call('copy', { id: shared.result.shared.id });
    expect(payloads(running, 'artifact.copied')).toEqual([expect.objectContaining({ artifact: copied.result.artifact.id, from: shared.result.shared.id })]);
    expect(payloads(running, 'artifact.created').at(-1)).toMatchObject({ how: 'copy' });
    await running.call('unshare', { id });
    expect(payloads(running, 'artifact.unshared')).toEqual([expect.objectContaining({ artifact: id, shared: shared.result.shared.id })]);

    await running.call('remove', { id });
    expect(payloads(running, 'artifact.removed')).toEqual([expect.objectContaining({ artifact: id, title: 'Plan' })]);

    // a change that breaks a diagram tells once, not again while it stays broken
    const flow = (await running.call('create', { kind: 'diagram', title: 'Flow', source: FLOW })).result.artifact.id;
    await running.call('rewrite', { id: flow, source: 'flowchart TD\n A -->' });
    await running.call('rewrite', { id: flow, source: 'flowchart TD\n B -->' });
    expect(payloads(running, 'artifact.check_failed')).toEqual([expect.objectContaining({ artifact: flow, kind: 'diagram', errors: 1, first: matching(/line 2/i) })]);
  });

  it('stores nothing for an event an admin turned off', async () => {
    const { kit: running } = await start();
    await running.hub.setEventsOn({ 'artifact.created': false });
    await running.call('create', { kind: 'document', title: 'Quiet', source: DOC });
    expect(payloads(running, 'artifact.created')).toEqual([]);
  });
});
