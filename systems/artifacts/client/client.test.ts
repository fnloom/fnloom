/**
 * The artifacts client: its words (checks, kinds, downloads, links), the preview's pieces (a diagram fenced, a
 * document split at its widgets, front matter as its title), the page's reads and writes over a hub that answers as
 * the real web client does, the card (its check, preview, Open and downloads as the person's runs), the preview with
 * widgets drawn live, and the Artifacts page (the list by kind and words, one artifact's editor beside its preview,
 * Save as a rewrite against the version read, versions with their changes and Restore, downloads and the exact look).
 */
import { client } from '@ayepi/core/client';
import { ActorId, ResourceUri, hubWebSpec, Json, jsonOf, mintId, QualifiedName, RecordId, type DataRecord, type HubWebSpec, type RunId } from '@fnloom/core';
import { z } from 'zod';
import { APP_COMPONENTS, CHAT_HOST, RESULT_VIEW, type ChatHost, type Delivery, type ImageActionHost, type ImageActionView, type PageHost, type PageRunsOptions, type ImageProps, type ResourceViewerProps, type ResultViewProps, type RunOutcome, type SharedComponents, type SystemClient } from '@fnloom/sdk';
import { ClientRuntime, type ClientBridge } from '@fnloom/sdk/client';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, reactive, type Component } from 'vue';
import type { ArtifactsContract, ArtifactViewValue } from '../shared/index.ts';
import ArtifactCard from './ArtifactCard.vue';
import EvalCard from './EvalCard.vue';
import ArtifactPreview from './ArtifactPreview.vue';
import module from './index.ts';
import LibraryPage from './LibraryPage.vue';
import { captionOf, IMAGE_ACTIONS, PUT_IN_DOCUMENT } from './image-actions.ts';
import { checkLine, deckSlides, downloadsOf, kindLabel, Library, libraryHref, libraryHub, openedOf, previewPieces, type LibraryHub } from './library.ts';

afterEach(() => { vi.useRealTimers(); });

/** The app's result view as a stub that shows what it was handed. */
const shown: ResultViewProps[] = [];
const ResultStub = defineComponent((props: ResultViewProps) => {
  shown.push(props);
  return () => h('div', { 'data-testid': 'result-view' }, props.title);
}, { props: ['value', 'title', 'fn', 'args', 'viewKey', 'keepLook'] });

/** Stand-ins for the app's components: enough to draw and click. */
const slot = (tag: string): Component => defineComponent({ setup(_, { slots }) { return () => h(tag, slots['default']?.()); } });
const Markdown = defineComponent((props: { source: string }) => () => h('div', { class: 'md' }, props.source), { props: ['source'] });
const Input: Component = defineComponent({
  props: ['modelValue'], emits: ['update:modelValue'],
  setup(props, { emit }) { return () => h('input', { value: props['modelValue'], onInput: (e: Event) => { if (e.target instanceof HTMLInputElement) { emit('update:modelValue', e.target.value); } } }); },
});
const components: SharedComponents = {
  Frame: slot('main'), LoadState: slot('section'), Icon: slot('i'), Badge: slot('em'), Input,
  Markdown, Empty: slot('div'), Reasoning: slot('div'), Typing: slot('div'), ResourceViewer: defineComponent((props: ResourceViewerProps) => () => h('img', { 'data-uri': props.uri }), { props: ['uri', 'section', 'compact'] }), ValueEditor: slot('div'), DataView: slot('div'),
  Select: slot('div'), Textarea: slot('div'), Dialog: slot('div'), Popover: slot('div'), Form: slot('div'), Banner: slot('div'), Skeleton: slot('div'), Approval: slot('div'), Conversation: slot('div'), Composer: slot('div'), Image: defineComponent((props: ImageProps) => () => h('img', { 'data-uri': props.uri, 'data-where': props.where }), { props: ['src', 'uri', 'where', 'size', 'mime', 'name', 'alt'] }), ImageMarkup: slot('div'), RecordPicker: slot('div'), Events: slot('div'), Sharing: slot('div'),
  Button: defineComponent({ props: ['disabled', 'loading', 'icon', 'size', 'variant'], emits: ['click'], setup(props, { slots, emit }) { return () => h('button', { disabled: props['disabled'] === true, onClick: () => { emit('click'); } }, slots['default']?.()); } }),
  FnPill: slot('span'),
};

const NOW = Date.UTC(2026, 10, 30, 12);
const DOC = '---\ntitle: Plan\n---\n# Goals\n\nShip it.\n\n```widget\n{"widget": "widgets/sales"}\n```\n\nAfter.\n';
const VIEW: ArtifactViewValue = { id: 'rec_01JDOC0000000000000000000', kind: 'document', title: 'Plan', about: 'The plan.', tags: [], version: 2, updatedAt: new Date(NOW), errors: 1, warnings: 1, size: DOC.length };
const CHECK = { ok: false, errors: 1, warnings: 1, problems: [{ severity: 'error' as const, message: 'Bad fence.', line: 8 }, { severity: 'warning' as const, message: 'Raw HTML.' }] };

/** A stored artifact record. */
function record(id: string, title: string, kind: 'document' | 'diagram', source: string, version = 1): DataRecord {
  return {
    id: RecordId.parse(id), type: QualifiedName.parse('artifacts/Artifact'), title, version, createdAt: NOW, updatedAt: NOW,
    value: { kind, title, about: '', source, text: source, tags: [], errors: 0, warnings: 0 },
  };
}

describe('the artifacts client: its words', () => {
  it('says checks, kinds, downloads and links', () => {
    expect(checkLine({ errors: 0, warnings: 0 })).toBe('No problems');
    expect(checkLine({ errors: 1, warnings: 2 })).toBe('1 error, 2 warnings');
    expect(checkLine({ errors: 3, warnings: 1 })).toBe('3 errors, 1 warning');
    expect(kindLabel('diagram')).toBe('Diagram');
    expect(downloadsOf('diagram').map((choice) => choice.format)).toEqual(['svg', 'png', 'pdf', 'mmd']);
    expect(downloadsOf('document').map((choice) => [choice.id, choice.label, choice.markdown])).toEqual([['pdf', 'PDF', undefined], ['docx', 'Word', undefined], ['html', 'HTML', undefined], ['md', 'Markdown', undefined], ['md-source', 'Markdown (source)', 'source']]);
    expect(libraryHref()).toBe('/s/artifacts/library');
    expect(libraryHref('rec_1')).toBe('/s/artifacts/library/rec_1');
  });

  it('splits a preview: a diagram fenced, a document at its widgets, front matter as its title, a bad widget named', () => {
    expect(previewPieces('diagram', 'flowchart LR\n A --> B')).toEqual([{ kind: 'markdown', text: '```mermaid\nflowchart LR\n A --> B\n```' }]);
    const pieces = previewPieces('document', DOC);
    expect(pieces.map((piece) => piece.kind)).toEqual(['markdown', 'widget', 'markdown']);
    expect(pieces[0]?.kind === 'markdown' ? pieces[0].text : '').toContain('# Plan\n\n# Goals');
    expect(previewPieces('document', '```widget\nnope\n```').map((piece) => piece.kind)).toEqual(['problem']);
    expect(previewPieces('document', '---\nauthor: A\n---\nBody')).toEqual([{ kind: 'markdown', text: 'Body' }]);
    expect(openedOf({ ...record('rec_x', 'X', 'document', 'x'), value: { nope: true } })).toBeUndefined();
  });
});

/** A request's body, as the fake hub reads it. */
const Body = z.record(z.string(), Json);

/** A hub the page talks to, answering by endpoint like the real web client, recording each call. */
function fakeHub(records: DataRecord[], outcomes: RunOutcome[] = []) {
  const asked: Array<{ endpoint: string; body: Record<string, Json> }> = [];
  const ran: Array<{ fn: string; args: Json }> = [];
  const answer = (endpoint: string, body: Record<string, Json>): Json => {
    if (endpoint === 'records') {
      const words = typeof body['search'] === 'string' ? body['search'] : '';
      return jsonOf({ items: records.filter((one) => one.title.toLowerCase().includes(words.toLowerCase())) });
    }
    if (endpoint === 'record') { return jsonOf({ record: records.find((one) => one.id === body['id']) ?? null }); }
    if (endpoint === 'downloadResource') { return { url: 'https://files.test/plan.pdf', mime: 'application/pdf', size: 10 }; }
    const fn = body['fn'];
    if (fn === 'artifacts/versions') { return { items: [{ version: 2, change: 'updated', at: NOW, title: 'Plan', size: 10 }, { version: 1, change: 'created', at: new Date(NOW).toISOString(), title: 'Plan', size: 8 }] }; }
    if (fn === 'artifacts/diff') { return { diff: '-old\n+new', added: 1, removed: 1 }; }
    if (fn === 'artifacts/render') { return { images: [{ uri: 'hub://resources/private/a/p1.png', page: 1, width: 800, height: 1100 }], pages: 2, check: CHECK }; }
    if (fn === 'artifacts/export') { return { uri: 'hub://resources/private/a/plan.pdf', name: 'plan-abc.pdf', mime: 'application/pdf', size: 10, format: 'pdf' }; }
    if (fn === 'widgets/draw') { return { title: 'Sales', result: { title: 'Sales', table: { columns: [], rows: [] } }, readAt: NOW }; }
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
  it('lists, opens, saves, reverts, reads versions and changes, renders, downloads and draws widgets', async () => {
    const written = { artifact: { version: 3 }, check: { ok: true, errors: 0, warnings: 0, problems: [{ severity: 'warning', message: 'w', line: 2 }] } };
    const fake = fakeHub([record('rec_a', 'Plan', 'document', DOC), record('rec_b', 'Flow', 'diagram', 'flowchart LR\n A --> B')], [{ ok: true, output: written }, { ok: false, problem: 'Refused.' }, { ok: true, output: null }]);
    const library = new Library(libraryHub({ hub: fake.hub, runs: fake.runs }));
    expect((await library.list('', '')).map((one) => one.value.title)).toEqual(['Plan', 'Flow']);
    expect((await library.list(' flo ', 'diagram')).map((one) => one.value.title)).toEqual(['Flow']);
    expect(fake.asked.at(-1)?.body).toMatchObject({ search: 'flo', query: { filters: [{ field: 'kind', op: 'is', value: 'diagram' }] } });
    expect((await library.open('rec_a'))?.value.kind).toBe('document');
    expect(await library.open('rec_none')).toBeUndefined();
    expect(await library.open('not an id')).toBeUndefined();
    expect(await library.save('rec_a', 'new', 2)).toEqual({ ok: true, version: 3, check: { ok: true, errors: 0, warnings: 0, problems: [{ severity: 'warning', message: 'w', line: 2 }] } });
    expect(fake.ran[0]).toEqual({ fn: 'artifacts/rewrite', args: { id: 'rec_a', source: 'new', expect: 2 } });
    expect(await library.save('rec_a', 'new', 3)).toEqual({ ok: false, problem: 'Refused.' });
    expect(await library.save('rec_a', 'new', 3)).toEqual({ ok: false, problem: 'The save gave no check.' });
    await library.revert('rec_a', 1);
    expect(fake.ran.at(-1)).toEqual({ fn: 'artifacts/revert', args: { id: 'rec_a', version: 1 } });
    expect((await library.versions('rec_a')).map((row) => [row.version, row.at])).toEqual([[2, NOW], [1, NOW]]);
    expect(await library.diff('rec_a', 1)).toBe('-old\n+new');
    expect(await library.render('rec_a', 1)).toEqual({ uri: 'hub://resources/private/a/p1.png', pages: 2, width: 800, height: 1100 });
    expect(await library.download('rec_a', { format: 'pdf' })).toEqual({ url: 'https://files.test/plan.pdf', name: 'plan-abc.pdf' });
    await library.download('rec_a', { format: 'md', markdown: 'source' });
    expect(fake.asked.findLast((call) => call.body['fn'] === 'artifacts/export')?.body).toMatchObject({ args: { id: 'rec_a', format: 'md', markdown: 'source' } });
    expect(await library.widget({ widget: QualifiedName.parse('widgets/sales') })).toMatchObject({ title: 'Sales' });
  });

  it('says why a widget can\'t be drawn', async () => {
    const hub: LibraryHub = {
      records: () => Promise.reject(new Error('no')), record: () => Promise.reject(new Error('no')), download: () => Promise.reject(new Error('no')), run: () => Promise.reject(new Error('no')),
      readFn: () => Promise.resolve({ title: 'Sales', problem: 'Its source is gone.', readAt: NOW }),
    };
    expect(await new Library(hub).widget({ widget: QualifiedName.parse('widgets/sales'), args: { region: 'West' } })).toEqual({ problem: 'Its source is gone.' });
  });
});

/** The artifacts system's client, recording each run it starts. */
function fakeSystem(): { system: SystemClient<ArtifactsContract['defs']>; runs: Array<{ fn: string; args: unknown }> } {
  const runs: Array<{ fn: string; args: unknown }> = [];
  const start = (fn: string) => (args: unknown): Promise<RunId> => { runs.push({ fn, args }); return Promise.resolve(mintId('run')); };
  const run: SystemClient<ArtifactsContract['defs']>['run'] = {
    create: start('create'), read: start('read'), list: start('list'), search: start('search'), edit: start('edit'), rewrite: start('rewrite'), check: start('check'),
    render: start('render'), preview: start('preview'), export: start('export'), import: start('import'), versions: start('versions'), diff: start('diff'), revert: start('revert'),
    remove: start('remove'), doc_outline: start('doc_outline'), doc_read_section: start('doc_read_section'), doc_replace_section: start('doc_replace_section'),
    doc_insert: start('doc_insert'), doc_move_section: start('doc_move_section'), doc_style: start('doc_style'), doc_read_scans: start('doc_read_scans'), doc_tidy: start('doc_tidy'), diagram_outline: start('diagram_outline'),
    share: start('share'), unshare: start('unshare'), copy: start('copy'),
    sheet_outline: start('sheet_outline'), sheet_read: start('sheet_read'), sheet_set: start('sheet_set'), sheet_clear: start('sheet_clear'), sheet_fill: start('sheet_fill'),
    sheet_rows: start('sheet_rows'), sheet_cols: start('sheet_cols'), sheet_format: start('sheet_format'), sheet_sheets: start('sheet_sheets'), sheet_name: start('sheet_name'),
    sheet_sort: start('sheet_sort'), sheet_chart: start('sheet_chart'), sheet_check: start('sheet_check'), sheet_table: start('sheet_table'),
    sheet_layout: start('sheet_layout'), sheet_rule: start('sheet_rule'), sheet_table_style: start('sheet_table_style'), sheet_validate: start('sheet_validate'),
    sheet_eval: start('sheet_eval'), sheet_annotate: start('sheet_annotate'), sheet_looks: start('sheet_looks'),
    deck_outline: start('deck_outline'), deck_eval: start('deck_eval'), deck_rewrite: start('deck_rewrite'), doc_rewrite: start('doc_rewrite'), doc_eval: start('doc_eval'), deck_read_slide: start('deck_read_slide'), deck_replace_slide: start('deck_replace_slide'), deck_insert_slide: start('deck_insert_slide'),
    deck_move_slide: start('deck_move_slide'), deck_remove_slide: start('deck_remove_slide'), deck_notes: start('deck_notes'), deck_style: start('deck_style'), deck_brand: start('deck_brand'),
    page_outline: start('page_outline'), page_read: start('page_read'), page_edit: start('page_edit'),
    templates: start('templates'), template_slots: start('template_slots'), from_template: start('from_template'), template_set: start('template_set'), apply_look: start('apply_look'),
  };
  // the config page's checks answer nothing here (config.test.ts gives its own)
  const unanswered = <R>(): Delivery<R> => { const result = Promise.reject(new Error('no config actions here')); result.catch(() => undefined); return { id: undefined, status: 'failed', result }; };
  return { system: { online: true, send: { artifact_defaults: unanswered, check_renderers: unanswered, eval_models: unanswered }, run }, runs };
}

describe('the card of a bulk run', () => {
  function card(result: object) {
    const paths: string[] = [];
    const chat: ChatHost = { ask: () => Promise.resolve(true), settled: () => Promise.resolve({ ok: true, output: null }), navigate: (path) => { paths.push(path); }, attach: () => Promise.resolve(true) };
    return { wrapper: mount(EvalCard, { props: { artifact: VIEW, result }, global: { provide: { [APP_COMPONENTS]: components, [CHAT_HOST]: chat } } }), paths };
  }

  it('shows the counts and answers, what each item called, and what has no answer, never as done', async () => {
    const results = Array.from({ length: 10 }, (_, index) => ({ at: `row ${String(index + 2)}`, value: index === 0 ? 'No' : 'Yes', ...(index === 0 ? { sure: 0.41, calls: [{ fn: 'notes/add', count: 2, failed: 1 }] } : {}) }));
    const { wrapper, paths } = card({
      says: '10 of 12 have an answer.', complete: false, results, counts: { No: 1, Yes: 9 }, summary: 'Mostly **yes**.', answered: 10, cost: 0.004, models: ['Quick'], more: 'hub://resources/private/a/all.json',
      failed: [{ at: 'row 12', why: 'The model gave no answer.', calls: [{ fn: 'notes/add', count: 1, failed: 0 }] }], saved: { range: 'C2:C13', cells: 9, moved: ['row 13'] },
    });
    expect(wrapper.get('[data-testid=eval-incomplete]').text()).toBe('Not complete');
    expect(wrapper.findAll('[data-testid=eval-counts] li').map((one) => one.text())).toEqual(['Yes 9', 'No 1']);
    expect(wrapper.get('[data-testid=eval-summary]').text()).toBe('Mostly **yes**.');
    expect(wrapper.text()).toContain('Done by Quick, $0.004');
    expect(wrapper.findAll('tbody tr')).toHaveLength(8);
    expect(wrapper.get('tbody tr').text()).toMatch(/row 2.*No.*not sure \(41%\).*notes\/add 2 times \(1 failed\)/s);
    await wrapper.get('[data-testid=eval-all]').trigger('click');
    expect(wrapper.findAll('tbody tr')).toHaveLength(10);
    expect(wrapper.get('[data-testid=eval-failed]').text()).toMatch(/row 12: The model gave no answer\..*Called before that: notes\/add\./s);
    expect(wrapper.get('[data-testid=eval-moved]').text()).toContain('row 13');
    await wrapper.get('[data-testid=eval-more]').trigger('click');
    expect(paths).toEqual(['/resources?uri=hub%3A%2F%2Fresources%2Fprivate%2Fa%2Fall.json']);
  });

  it('offers to look at a run that waits, has a column for each named answer, and lists what a rewrite changed', async () => {
    const waiting = card({ says: 'It should cost about $2.00.', complete: false, results: [], failed: [], waiting: { run: 'run_01JDOC0000000000000000000', cost: 2, says: 'x' } });
    expect(waiting.wrapper.get('[data-testid=eval-incomplete]').text()).toBe('Waiting for your OK');
    await waiting.wrapper.get('[data-testid=eval-look]').trigger('click');
    expect(waiting.paths).toEqual(['/run/run_01JDOC0000000000000000000']);
    const sample = card({ says: '4 rows answered. This was a sample.', complete: false, results: [{ at: 'B2', value: 'Yes' }], failed: [], rest: { items: 396, cost: 0.02 } });
    expect(sample.wrapper.get('[data-testid=eval-incomplete]').text()).toBe('A sample');
    const named = card({ says: 'Done.', complete: true, results: [{ at: 'Goals', values: { topic: 'Price', score: 40 } }], failed: [] });
    expect(named.wrapper.find('[data-testid=eval-incomplete]').exists()).toBe(false);
    expect(named.wrapper.findAll('thead th').map((one) => one.text())).toEqual(['Item', 'topic', 'score']);
    const rewrite = card({ says: 'Rewrote 2.', complete: false, changed: ['Goals', 'Plan'], failed: [], moved: ['Costs'], notes: [] });
    expect(rewrite.wrapper.get('[data-testid=eval-changed]').text()).toBe('Rewritten: Goals, Plan');
    expect(rewrite.wrapper.get('[data-testid=eval-moved]').text()).toContain('Costs');
  });
});

describe('the chat card', () => {
  function card(chat: ChatHost | undefined, source: string | undefined) {
    const fake = fakeSystem();
    const provide: Record<symbol, unknown> = { [APP_COMPONENTS]: components };
    if (chat !== undefined) { provide[CHAT_HOST] = chat; }
    const wrapper = mount(ArtifactCard, { props: { artifact: VIEW, check: CHECK, source, system: fake.system }, global: { provide } });
    return { wrapper, runs: fake.runs };
  }

  it('shows the check and a preview, opens the page, and makes a download as the person\'s run', async () => {
    const paths: string[] = [];
    const chat: ChatHost = { ask: () => Promise.resolve(true), settled: () => Promise.resolve({ ok: true, output: { uri: 'hub://resources/private/a/plan.pdf' } }), navigate: (path) => { paths.push(path); }, attach: () => Promise.resolve(true) };
    const { wrapper, runs } = card(chat, DOC);
    expect(wrapper.get('[data-testid=artifact-check]').text()).toBe('1 error, 1 warning');
    expect(wrapper.text()).toContain('Line 8: Bad fence.');
    expect(wrapper.find('[data-testid=artifact-preview]').exists()).toBe(true);
    await wrapper.get('[data-testid=artifact-card-toggle]').trigger('click');
    expect(wrapper.find('[data-testid=artifact-preview]').exists()).toBe(false);
    await wrapper.get('[data-testid=artifact-card-open]').trigger('click');
    expect(paths).toEqual(['/s/artifacts/library/rec_01JDOC0000000000000000000']);
    await wrapper.get('[data-testid=artifact-card-pdf]').trigger('click');
    await flushPromises();
    expect(runs).toEqual([{ fn: 'export', args: { id: VIEW.id, format: 'pdf' } }]);
    expect(paths.at(-1)).toBe('/resources?uri=hub%3A%2F%2Fresources%2Fprivate%2Fa%2Fplan.pdf');
  });

  it('says why a download failed, and shows no buttons outside a chat', async () => {
    const chat: ChatHost = { ask: () => Promise.resolve(true), settled: () => Promise.resolve({ ok: false, problem: 'No browser.' }), navigate: () => undefined, attach: () => Promise.resolve(true) };
    const { wrapper } = card(chat, undefined);
    await wrapper.get('[data-testid=artifact-card-docx]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[role=alert]').text()).toBe('No browser.');
    expect(card(undefined, undefined).wrapper.find('[data-testid=artifact-card-open]').exists()).toBe(false);
  });

  it('is the result of every write, drawn from its result and args', () => {
    const bridge: ClientBridge = { online: () => true, act: () => Promise.resolve(mintId('delivery')), submit: () => Promise.resolve(mintId('delivery')), invoke: () => Promise.resolve(mintId('run')), follow: () => Promise.resolve(true) };
    const runtime = new ClientRuntime(bridge);
    runtime.register(module);
    const view = runtime.resultView({ fn: QualifiedName.parse('artifacts/create'), kind: undefined, run: mintId('run'), args: { kind: 'document', title: 'Plan', source: DOC }, result: jsonOf({ artifact: { ...VIEW, updatedAt: new Date(NOW).toISOString() }, check: CHECK }), title: 'Create' });
    if (view === undefined) { throw new Error('create has no result view'); }
    const mounted = mount(view.component, { props: view.props, global: { provide: { [APP_COMPONENTS]: components } } });
    expect(mounted.find('[data-testid=artifact-card]').exists()).toBe(true);
    // an import's card says what the file lost; a run from before it did shows none
    const importOf = (more: object) => runtime.resultView({ fn: QualifiedName.parse('artifacts/import'), kind: undefined, run: mintId('run'), args: { uri: 'hub://resources/a.docx' }, result: jsonOf({ artifact: { ...VIEW, updatedAt: new Date(NOW).toISOString() }, check: CHECK, lost: [], ...more }), title: 'Import' });
    const cardOf = (shownAs: ReturnType<typeof importOf>) => shownAs === undefined ? undefined : mount(shownAs.component, { props: shownAs.props, global: { provide: { [APP_COMPONENTS]: components } } });
    expect(cardOf(importOf({ report: { kept: ['1 table'], approximated: [], dropped: ['1 comment'], pictures: 0 } }))?.get('[data-testid=import-dropped]').text()).toContain('1 comment');
    expect(cardOf(importOf({}))?.find('[data-testid=import-report]').exists()).not.toBe(true);
    expect(runtime.pages('artifacts').map((page) => [page.segment, page.title, page.nav])).toEqual([['library', 'Artifacts', 'main']]);
    expect(runtime.resultView({ fn: QualifiedName.parse('artifacts/list'), kind: undefined, run: mintId('run'), args: {}, result: { items: [] }, title: 'List' })).toBeUndefined();
  });
});

describe('the preview', () => {
  it('draws Markdown with the app\'s component and widgets live, or names them without a way to run them', async () => {
    shown.length = 0;
    const draw = vi.fn().mockResolvedValueOnce({ result: { title: 'Sales' }, title: 'Sales' }).mockResolvedValueOnce({ problem: 'gone' });
    const live = mount(ArtifactPreview, { props: { kind: 'document', source: DOC, widget: draw }, global: { provide: { [APP_COMPONENTS]: components, [RESULT_VIEW]: ResultStub } } });
    await flushPromises();
    expect(live.findAll('.md')).toHaveLength(2);
    expect(shown.at(-1)).toMatchObject({ title: 'Sales', value: { title: 'Sales' } });
    const failing = mount(ArtifactPreview, { props: { kind: 'document', source: DOC, widget: draw }, global: { provide: { [APP_COMPONENTS]: components, [RESULT_VIEW]: ResultStub } } });
    await flushPromises();
    expect(failing.text()).toContain('widgets/sales: gone');
    const named = mount(ArtifactPreview, { props: { kind: 'document', source: '```widget\n{"widget": "widgets/sales"}\n```\n\n```widget\nbad\n```' }, global: { provide: { [APP_COMPONENTS]: components } } });
    expect(named.text()).toContain('drawn live on the Artifacts page');
    expect(named.find('[data-testid=artifact-preview-problem]').exists()).toBe(true);
    const plain = mount(ArtifactPreview, { props: { kind: 'diagram', source: 'flowchart LR' } });
    expect(plain.text()).toContain('```mermaid');
  });
});

/** The Artifacts page mounted over a fake hub with these records and run outcomes. */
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
  const wrapper = mount(LibraryPage, { props: { page: 'library', path, host, system: fakeSystem().system }, global: { provide: { [APP_COMPONENTS]: components, [RESULT_VIEW]: ResultStub } } });
  return { wrapper, query, went, notes, ...fake };
}

describe('the Artifacts page', () => {

  it('lists by kind and words, and opens one', async () => {
    const { wrapper, query, went, asked } = page([], [record('rec_a', 'Plan', 'document', DOC), record('rec_b', 'Flow', 'diagram', 'flowchart LR')]);
    await flushPromises();
    expect(wrapper.findAll('[data-testid=artifact-row]').map((row) => row.attributes('data-id'))).toEqual(['rec_a', 'rec_b']);
    await wrapper.get('[data-testid=artifacts-kind-diagram]').trigger('click');
    await flushPromises();
    expect(query['kind']).toBe('diagram');
    expect(asked.at(-1)?.body).toMatchObject({ query: { filters: [{ field: 'kind', value: 'diagram' }] } });
    query['q'] = 'flo';
    await flushPromises();
    expect(asked.at(-1)?.body).toMatchObject({ search: 'flo' });
    await wrapper.get('[data-testid=artifact-row]').trigger('click');
    expect(went.at(-1)).toEqual({ page: 'library', path: ['rec_b'] });
  });

  it('edits beside a live preview, saves against the version read, and shows the check', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const written = { artifact: { version: 3 }, check: { ok: false, errors: 1, warnings: 0, problems: [{ severity: 'error', message: 'Bad.', line: 4 }] } };
    const { wrapper, ran, notes } = page(['rec_a'], [record('rec_a', 'Plan', 'document', DOC, 2)], [{ ok: true, output: written }, { ok: false, problem: 'Moved on.' }]);
    await flushPromises();
    const editor = wrapper.get<HTMLTextAreaElement>('[data-testid=artifact-source]');
    expect(editor.element.value).toBe(DOC);
    expect(wrapper.get('[data-testid=artifact-save]').attributes('disabled')).toBeDefined();
    await editor.setValue(`${DOC}\nMore.\n`);
    vi.advanceTimersByTime(400);
    await flushPromises();
    expect(wrapper.findAll('.md').at(-1)?.text()).toContain('More.');
    await wrapper.get('[data-testid=artifact-save]').trigger('click');
    await flushPromises();
    expect(ran[0]).toEqual({ fn: 'artifacts/rewrite', args: { id: 'rec_a', source: `${DOC}\nMore.\n`, expect: 2 } });
    expect(wrapper.get('[data-testid=artifact-version]').text()).toBe('version 3');
    expect(wrapper.get('[data-testid=artifact-page-check]').text()).toContain('Line 4: Bad.');
    expect(notes).toContain('Saved');
    await editor.setValue('changed again');
    await wrapper.get('[data-testid=artifact-save]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[role=alert]').text()).toBe('Moved on.');
  });

  it('shows versions with their changes, restores one and downloads', async () => {
    const { wrapper, ran, notes, asked } = page(['rec_a'], [record('rec_a', 'Plan', 'document', DOC, 2)], [{ ok: true, output: null }]);
    await flushPromises();
    await wrapper.get('[data-testid=artifact-versions]').trigger('click');
    await flushPromises();
    const list = wrapper.get('[data-testid=artifact-version-list]');
    expect(list.findAll('li')).toHaveLength(2);
    await list.findAll('button').filter((button) => button.text() === 'Changes since')[0]?.trigger('click');
    await flushPromises();
    expect(wrapper.get('.diff').text()).toContain('+new');
    await list.findAll('button').filter((button) => button.text() === 'Restore')[0]?.trigger('click');
    await flushPromises();
    expect(ran.at(-1)).toEqual({ fn: 'artifacts/revert', args: { id: 'rec_a', version: 1 } });
    expect(notes).toContain('Restored');
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    await wrapper.get('[data-testid=artifact-download-pdf]').trigger('click');
    await flushPromises();
    expect(click).toHaveBeenCalled();
    click.mockRestore();
    await wrapper.get('[data-testid=artifact-back]').trigger('click');
    expect(asked.some((call) => call.body['fn'] === 'artifacts/export')).toBe(true);
  });

  it('draws a diagram\'s exact look, a page at a time', async () => {
    const { wrapper, asked } = page(['rec_a'], [record('rec_a', 'Flow', 'diagram', 'flowchart LR')]);
    await flushPromises();
    expect(wrapper.find('[data-testid=artifact-tab-pages]').exists()).toBe(false);
    await wrapper.get('[data-testid=artifact-render]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-testid=artifact-exact] img').attributes()).toMatchObject({ 'data-uri': 'hub://resources/private/a/p1.png', 'data-where': 'artifact' });
    await wrapper.get('[data-testid=artifact-exact]').findAll('button').at(-1)?.trigger('click');
    await flushPromises();
    expect(asked.filter((call) => call.body['fn'] === 'artifacts/render').at(-1)?.body).toMatchObject({ args: { page: 2 } });
  });

  it('shows a document\'s pages as they come out, as last saved', async () => {
    // the test DOM's observer never tells: without one, every page is drawn
    vi.stubGlobal('IntersectionObserver', undefined);
    const { wrapper, asked } = page(['rec_a'], [record('rec_a', 'Plan', 'document', DOC, 2)]);
    await flushPromises();
    expect(wrapper.find('[data-testid=artifact-render]').exists()).toBe(false);
    await wrapper.get('[data-testid=artifact-tab-pages]').trigger('click');
    await flushPromises();
    const pages = wrapper.get('[data-testid=artifact-pages]');
    expect(pages.findAll('figure img').map((img) => img.attributes('data-uri'))).toEqual(['hub://resources/private/a/p1.png', 'hub://resources/private/a/p1.png']);
    expect(asked.filter((call) => call.body['fn'] === 'artifacts/render').map((call) => call.body['args'])).toEqual([{ id: 'rec_a', page: 1 }, { id: 'rec_a', page: 2 }]);
    expect(pages.text()).not.toContain('as last saved');
    await wrapper.get('[data-testid=artifact-source]').setValue('# Other');
    expect(pages.text()).toContain('These are the pages as last saved');
    vi.unstubAllGlobals();
  });

  it('imports files dropped on the list or picked, and leaves a drag of text alone', async () => {
    const { wrapper, query } = page([], [record('rec_a', 'Plan', 'document', DOC)]);
    await flushPromises();
    query['library'] = 'shared';
    const zone = wrapper.get('[data-testid=artifacts-drop]');
    await zone.trigger('dragenter', { dataTransfer: { types: ['text/plain'], files: [] } });
    expect(zone.classes()).not.toContain('dragging');
    await zone.trigger('dragover', { dataTransfer: { types: ['Files'], files: [] } });
    expect(zone.classes()).toContain('dragging');
    // the fake hub answers no upload, so the card says why
    await zone.trigger('drop', { dataTransfer: { types: ['Files'], files: [new File(['x'], 'plan.docx')] } });
    expect(zone.classes()).not.toContain('dragging');
    expect(query['library']).toBe('');
    await flushPromises();
    expect(wrapper.get('[data-testid=import-card]').text()).toContain('plan.docx');
    await wrapper.get('[data-testid=import-remove]').trigger('click');
    expect(wrapper.find('[data-testid=import-cards]').exists()).toBe(false);
    const input = wrapper.get<HTMLInputElement>('[data-testid=artifacts-files]');
    const opened = vi.spyOn(input.element, 'click').mockImplementation(() => undefined);
    await wrapper.get('[data-testid=artifacts-upload]').trigger('click');
    expect(opened).toHaveBeenCalled();
    Object.defineProperty(input.element, 'files', { value: [new File([], 'empty.docx')] });
    await input.trigger('change');
    expect(wrapper.get('[role=alert]').text()).toBe('This file is empty.');
    // on the Templates tab a file becomes a template, once it is said what to keep of it
    query['library'] = 'templates';
    await flushPromises();
    for (const gone of ['artifacts-upload', 'artifacts-files', 'import-cards', 'template-upload']) { expect(wrapper.find(`[data-testid=${gone}]`).exists()).toBe(false); }
    await zone.trigger('drop', { dataTransfer: { types: ['Files'], files: [new File(['x'], 'letterhead.dotx')] } });
    expect(wrapper.get('[data-testid=template-upload]').text()).toContain('letterhead.dotx');
    expect(wrapper.find('[data-testid=import-card]').exists()).toBe(false);
    await wrapper.get('[data-testid=template-keeps-look]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-testid=import-card]').text()).toContain('letterhead.dotx');
    expect(wrapper.find('[data-testid=template-upload]').exists()).toBe(false);
    // without a file yet, the answer opens the picker
    await wrapper.get('[data-testid=templates-upload]').trigger('click');
    const files = wrapper.get<HTMLInputElement>('[data-testid=template-files-both]');
    const asked = vi.spyOn(files.element, 'click').mockImplementation(() => undefined);
    await wrapper.get('[data-testid=template-keeps-both]').trigger('click');
    expect(asked).toHaveBeenCalled();
    await wrapper.get('[data-testid=template-upload-cancel]').trigger('click');
    expect(wrapper.find('[data-testid=template-upload]').exists()).toBe(false);
    query['library'] = '';
    await flushPromises();
    expect(wrapper.findAll('[data-testid=import-card]').map((card) => card.text()).join()).not.toContain('letterhead');
  });

  it('says when an artifact is gone', async () => {
    const { wrapper } = page(['rec_none'], []);
    await flushPromises();
    expect(wrapper.text()).toContain('This artifact is gone');
  });
});

const SHEET = '{"sheets": [{"name": "Budget", "cells": {"A1": "Item", "B1": "Cost", "A2": "Rent", "B2": 1200, "A3": "Total", "B3": "=SUM(B2:B2)", "C3": "=1/0"}, "shown": {"B3": "$1,200.00", "C3": "#DIV/0!"}, "styles": {"A1:B1": {"bold": true, "italic": true, "underline": true}, "B3": {"fill": "#eef", "color": "#c00", "align": "center", "wrap": true}}, "widths": {"A": 140}, "charts": [{"title": "Costs", "range": "A1:B2", "type": "bar"}]}, {"name": "Notes", "cells": {"A1": "Hi"}}]}';
const DECK_SOURCE = '---\ntheme: dark\nsize: "4:3"\n---\n\n<!-- slide: intro -->\n<!-- layout: title -->\n# Hello\n\n---\n\n```js\n---\n```\n<!-- notes: Say hi. -->\n<!-- column -->\nRight\n';

describe('phase B in the client: sheets, decks, pages and sharing', () => {
  it('offers each kind\'s downloads and splits a deck the way the server does', () => {
    expect(downloadsOf('sheet').map((choice) => choice.format)).toEqual(['xlsx', 'csv', 'png', 'json']);
    expect(downloadsOf('deck').map((choice) => choice.label)).toEqual(['PowerPoint', 'PDF', 'HTML', 'Markdown']);
    expect(downloadsOf('page').map((choice) => choice.format)).toEqual(['html', 'pdf', 'png']);
    expect((['document', 'deck', 'sheet', 'page'] as const).map((kind) => downloadsOf(kind, true)[0]?.format)).toEqual(['dotx', 'potx', 'xltx', 'html']);
    const deck = deckSlides(DECK_SOURCE);
    expect(deck).toMatchObject({ theme: 'dark', size: '4:3' });
    expect(deck.slides.map((slide) => [slide.id, slide.layout])).toEqual([['intro', 'title'], ['s2', 'content']]);
    expect(deck.slides[1]?.markdown).toContain('```js\n---\n```');
    expect(deck.slides[1]?.notes).toBe('Say hi.');
    expect(deckSlides('# Only').slides).toHaveLength(1);
  });

  it('draws a sheet as a grid with its formats, errors, tabs and charts, and sets a cell', async () => {
    shown.length = 0;
    const set = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce('Bad formula.');
    const draw = vi.fn().mockResolvedValue({ result: { title: 'Costs' }, title: 'Costs' });
    const withSource: unknown = expect.objectContaining({ source: 'artifacts/sheet_table' });
    const grid = mount(ArtifactPreview, { props: { kind: 'sheet', source: SHEET, id: 'rec_01JSHE0000000000000000000', setCell: set, widget: draw }, global: { provide: { [APP_COMPONENTS]: components, [RESULT_VIEW]: ResultStub } } });
    await flushPromises();
    expect(grid.get('[data-cell=B3]').text()).toBe('$1,200.00');
    expect(grid.get('[data-cell=C3]').classes()).toContain('bad');
    expect(grid.get('[data-cell=A1]').attributes('style')).toContain('font-weight: 600');
    expect(grid.get('[data-cell=B3]').attributes('style')).toContain('text-align: center');
    expect(draw).toHaveBeenCalledWith(expect.objectContaining({ title: 'Costs', spec: withSource }));
    await grid.get('[data-cell=B2]').trigger('click');
    expect(grid.get<HTMLInputElement>('[data-testid=sheet-cell-input]').element.value).toBe('1200');
    await grid.get('[data-testid=sheet-cell-input]').setValue('1300');
    await grid.get('[data-testid=sheet-cell-input]').trigger('keydown.enter');
    await flushPromises();
    expect(set).toHaveBeenCalledWith('Budget', 'B2', 1300);
    await grid.get('[data-testid=sheet-cell-input]').setValue('=B2*2');
    await grid.get('[data-testid=sheet-cell-save]').trigger('click');
    await flushPromises();
    expect(grid.text()).toContain('Bad formula.');
    await grid.get('[data-testid=sheet-cell-input]').trigger('keydown.escape');
    await grid.get('[data-testid=sheet-tab-Notes]').trigger('click');
    expect(grid.get('[data-cell=A1]').text()).toBe('Hi');
    await grid.get('[data-cell=A2]').trigger('click');
    await grid.get('[data-testid=sheet-cell-input]').setValue('TRUE');
    await grid.get('[data-testid=sheet-cell-input]').trigger('keydown.enter');
    await flushPromises();
    const readOnly = mount(ArtifactPreview, { props: { kind: 'sheet', source: SHEET, compact: true } });
    expect(readOnly.find('[data-testid=sheet-cell-input]').exists()).toBe(false);
    expect(readOnly.text()).toContain('Chart: Costs');
    const broken = mount(ArtifactPreview, { props: { kind: 'sheet', source: '{nope' } });
    expect(broken.find('[data-testid=sheet-grid-problem]').exists()).toBe(true);
  });

  it('draws a deck as slides and a page in its sandboxed frame', async () => {
    const deck = mount(ArtifactPreview, { props: { kind: 'deck', source: DECK_SOURCE }, global: { provide: { [APP_COMPONENTS]: components } } });
    expect(deck.findAll('[data-slide]').map((slide) => slide.attributes('data-slide'))).toEqual(['intro', 's2']);
    expect(deck.text()).toContain('Say hi.');
    const card = mount(ArtifactPreview, { props: { kind: 'deck', source: `${DECK_SOURCE}\n---\n\n# Three\n`, compact: true }, global: { provide: { [APP_COMPONENTS]: components } } });
    expect(card.text()).toContain('1 more slides');
    vi.stubGlobal('fetch', () => Promise.resolve(new Response(null, { headers: { 'content-security-policy': 'sandbox allow-scripts' } })));
    const page = mount(ArtifactPreview, { props: { kind: 'page', source: '<p>Hi</p>' } });
    await flushPromises();
    vi.unstubAllGlobals();
    expect(page.get('iframe').attributes('sandbox')).toBe('allow-scripts');
  });

  it('reads the shared library, opens a sheet as a grid whose cells set through sheet_set, shares, and copies a shared one', async () => {
    const sheet = record('rec_s', 'Budget', 'document', SHEET, 4);
    const sheetRecord: DataRecord = { ...sheet, value: { ...Body.parse(sheet.value), kind: 'sheet' } };
    const written = { artifact: { version: 5 }, check: { ok: true, errors: 0, warnings: 0, problems: [] } };
    const opened = page(['rec_s'], [sheetRecord], [{ ok: true, output: written }, { ok: true, output: { shared: { id: 'rec_x' }, updated: false } }, { ok: false, problem: 'No.' }]);
    await flushPromises();
    expect(opened.wrapper.find('[data-testid=artifact-source]').exists()).toBe(false);
    await opened.wrapper.get('[data-cell=B2]').trigger('click');
    await opened.wrapper.get('[data-testid=sheet-cell-input]').setValue('900');
    await opened.wrapper.get('[data-testid=sheet-cell-input]').trigger('keydown.enter');
    await flushPromises();
    expect(opened.ran[0]).toEqual({ fn: 'artifacts/sheet_set', args: { id: 'rec_s', sheet: 'Budget', range: 'B2', values: [[900]], expect: 4 } });
    await opened.wrapper.get('[data-testid=artifact-share]').trigger('click');
    await flushPromises();
    expect(opened.ran[1]).toEqual({ fn: 'artifacts/share', args: { id: 'rec_s' } });
    expect(opened.notes).toContain('Shared');
    await opened.wrapper.get('[data-testid=artifact-share]').trigger('click');
    await flushPromises();
    expect(opened.notes).toContain('error: Couldn\'t share');

    const sharedValue = { ...Body.parse(sheet.value), kind: 'document', source: DOC, sharedFrom: 'rec_s', sharedBy: 'act_bob' };
    const shared: DataRecord = { ...sheet, id: RecordId.parse('rec_x'), type: QualifiedName.parse('artifacts/SharedArtifact'), value: sharedValue };
    const copied = page(['rec_x'], [shared], [{ ok: true, output: { artifact: { id: 'rec_mine' } } }]);
    await flushPromises();
    expect(copied.wrapper.find('[data-testid=artifact-shared]').exists()).toBe(true);
    expect(copied.wrapper.find('[data-testid=artifact-save]').exists()).toBe(false);
    expect(copied.wrapper.get('[data-testid=artifact-source]').attributes('readonly')).toBeDefined();
    await copied.wrapper.get('[data-testid=artifact-copy]').trigger('click');
    await flushPromises();
    expect(copied.ran[0]).toEqual({ fn: 'artifacts/copy', args: { id: 'rec_x' } });
    expect(copied.went.at(-1)).toEqual({ page: 'library', path: ['rec_mine'] });

    const listed = page([], [shared]);
    await flushPromises();
    await listed.wrapper.get('[data-testid=artifacts-library-shared]').trigger('click');
    await flushPromises();
    expect(listed.query['library']).toBe('shared');
    expect(listed.asked.filter((call) => call.endpoint === 'records').at(-1)?.body).toMatchObject({ type: 'artifacts/SharedArtifact' });
    await listed.wrapper.get('[data-testid=artifacts-kind-page]').trigger('click');
    await flushPromises();
    expect(listed.asked.at(-1)?.body).toMatchObject({ query: { filters: [{ field: 'kind', value: 'page' }] } });
  });

  it('library calls: a failed copy and share say why; an unreadable answer is a problem', async () => {
    const fake = fakeHub([], [{ ok: false, problem: 'Nope.' }, { ok: true, output: {} }, { ok: false, problem: 'Gone.' }, { ok: true, output: {} }, { ok: true, output: {} }]);
    const library = new Library(libraryHub({ hub: fake.hub, runs: fake.runs }));
    expect(await library.copy('rec_a')).toEqual({ ok: false, problem: 'Nope.' });
    expect(await library.copy('rec_a')).toEqual({ ok: false, problem: 'The copy gave no artifact.' });
    expect(await library.share('rec_a')).toEqual({ ok: false, problem: 'Gone.' });
    expect(await library.share('rec_a')).toEqual({ ok: false, problem: 'The share gave no copy.' });
    expect(await library.setCell('rec_a', 'S', 'A1', null, 1)).toEqual({ ok: false, problem: 'The save gave no check.' });
  });
});

describe('"Put in a document" on pictures', () => {
  const CAT = 'hub://resources/uploads/2026-12-03/team photo.png';
  const view = (over: Pick<Partial<ImageActionView>, 'where' | 'mime'> = {}): ImageActionView => ({ src: 'https://hub.test/dl/x', name: 'team photo.png', mime: over.mime ?? 'image/png', where: over.where ?? 'message', uri: ResourceUri.parse(CAT) });

  it('is listed under hub/image-actions, offered on pictures the hub holds outside the composer, with the loaded build', () => {
    const anyText: unknown = expect.any(String);
    expect(module.contract.contributes).toContainEqual({ registry: 'hub/image-actions', name: 'put_in_document', label: 'Put in a document', icon: 'file', description: anyText });
    const bridge: ClientBridge = { online: () => true, act: () => Promise.resolve(mintId('delivery')), submit: () => Promise.resolve(mintId('delivery')), invoke: () => Promise.resolve(mintId('run')), follow: () => Promise.resolve(true) };
    const runtime = new ClientRuntime(bridge);
    runtime.register(module);
    expect(runtime.imageActions(view()).map((a) => [a.system, a.name, a.group])).toEqual([['artifacts', 'put_in_document', 'share']]);
    expect(runtime.imageActions(view({ where: 'composer' }))).toEqual([]);
    const { uri: _uri, ...outside } = view();
    expect(runtime.imageActions(outside)).toEqual([]);
    expect(runtime.imageActions(view({ mime: 'application/pdf' }))).toEqual([]);
  });

  it('puts a request in the composer with the picture written as a document takes it', async () => {
    const asked: Array<[string, boolean]> = [];
    const notes: string[] = [];
    const host: ImageActionHost = {
      attach: () => Promise.resolve(true), ask: (text, send) => { asked.push([text, send]); return Promise.resolve(true); }, run: () => Promise.resolve({ ok: true, output: null }),
      markup: () => Promise.resolve(undefined), openChat: () => Promise.resolve(), navigate: () => undefined, notify: (text) => { notes.push(text); },
    };
    await IMAGE_ACTIONS.put_in_document.run(view(), host);
    expect(asked).toEqual([[`${PUT_IN_DOCUMENT}: ![team photo](${CAT})\nWhich document, and where: `, false]]);
    expect(captionOf('[odd].jpg')).toBe('odd');
    await IMAGE_ACTIONS.put_in_document.run(view(), { ...host, ask: () => Promise.resolve(false) });
    expect(notes).toEqual(["Couldn't put the request in a chat."]);
  });
});
