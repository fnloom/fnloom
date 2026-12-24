/**
 * Files on their way to being artifacts: uploaded with progress through the hub's own upload, kept as a resource and
 * imported as the person's run, one at a time; the Artifacts page's Upload button and drop zone, the cards with what
 * an import kept and left out, and the same report on the chat card.
 */
import { client } from '@ayepi/core/client';
import { hubWebSpec, mintId, ResourceUri, type HubWebSpec, type Json, type QualifiedName } from '@fnloom/core';
import type { PageRunsOptions, RunOutcome, SharedComponents } from '@fnloom/sdk';
import { flushPromises, mount } from '@vue/test-utils';
import { describe, expect, it, vi } from 'vitest';
import { defineComponent, h, nextTick, type Component } from 'vue';
import { z } from 'zod';
import ImportCards from './ImportCards.vue';
import ImportReport from './ImportReport.vue';
import { canTidy, cantImport, HubBusy, Importer, importHub, IMPORT_EXTENSIONS, MAX_FILE, Report, waitingWords, type ImportHub, type ImportJob, type ReportView } from './importing.ts';

const REPORT: ReportView = { kept: ['3 headings', '2 pictures'], approximated: ['1 chart: kept as its numbers'], dropped: ['1 comment: Bea: Is it audited?'], pictures: 2 };
const URI = ResourceUri.parse('hub://resources/uploads/2026-12-22/a.docx');
const imported = (title: string): RunOutcome => ({ ok: true, output: { artifact: { id: `rec_${title}`, title, kind: 'document' }, check: { ok: true }, lost: [], report: { kept: [...REPORT.kept], approximated: [...REPORT.approximated], dropped: [...REPORT.dropped], pictures: 2 } } });
const file = (name: string, text = 'words') => new File([text], name);
const states = (importer: Importer) => importer.jobs.value.map((job) => [job.name, job.state]);

const slot = (tag: string): Component => defineComponent({ setup(_, { slots }) { return () => h(tag, slots['default']?.()); } });
const Button: Component = defineComponent({ emits: ['click'], setup(_props, { slots, emit }) { return () => h('button', { onClick: () => { emit('click'); } }, slots['default']?.()); } });
const components: Pick<SharedComponents, 'Badge' | 'Button' | 'Icon'> = { Badge: slot('em'), Icon: slot('i'), Button };

describe('the importer', () => {
  it('uploads, reads and tells of each file in turn, and goes on after one that fails', async () => {
    const steps: string[] = [];
    let seen: ReturnType<typeof states> = [];
    const hub: ImportHub = {
      upload(one, progress) { steps.push(`upload ${one.name}`); progress(0.5); seen = states(importer); return Promise.resolve(URI); },
      read: () => { steps.push('read'); return Promise.resolve(steps.length === 2 ? { ok: false, problem: 'a.docx can\'t be imported. This file is damaged.' } : imported('B')); },
    };
    const made = vi.fn();
    const importer: Importer = new Importer(hub, made);
    const first = importer.add([file('a.docx'), file('b.docx'), file('empty.docx', '')]);
    expect(importer.busy.value).toBe(true);
    await Promise.all([first, importer.add([file('c.docx')])]);
    expect(steps).toEqual(['upload a.docx', 'read', 'upload b.docx', 'read', 'upload c.docx', 'read']);
    expect(seen).toEqual([['c.docx', 'uploading'], ['empty.docx', 'failed'], ['b.docx', 'done'], ['a.docx', 'failed']]);
    expect(importer.jobs.value.map((job) => job.problem ?? job.artifact?.title)).toEqual(['B', 'This file is empty.', 'B', 'a.docx can\'t be imported. This file is damaged.']);
    expect(made).toHaveBeenCalledTimes(2);
    expect(importer.busy.value).toBe(false);
  });

  it('stops an upload that is taken away, and one still waiting never starts', async () => {
    const uploads: string[] = [];
    const hub: ImportHub = { upload: (one, _progress, signal) => { uploads.push(one.name); return new Promise((_resolve, reject) => { signal.addEventListener('abort', () => { reject(new Error('stopped')); }); }); }, read: () => Promise.resolve(imported('A')) };
    const importer = new Importer(hub, () => undefined);
    const all = importer.add([file('a.docx'), file('b.docx')]);
    const [b, a] = importer.jobs.value;
    importer.remove(b?.id ?? 0);
    importer.remove(a?.id ?? 0);
    await all;
    expect(uploads).toEqual(['a.docx']);
    expect(importer.jobs.value).toEqual([]);
  });

  it('says why a file is too large before sending it, and what an upload that fails said', async () => {
    expect(cantImport({ name: 'a.docx', size: MAX_FILE + 1 })).toMatch(/files up to 100 MB/);
    expect(cantImport({ name: 'a.docx', size: 10 })).toBeUndefined();
    const importer = new Importer({ upload: () => Promise.reject(new Error('The upload failed (507).')), read: () => Promise.resolve(imported('A')) }, () => undefined);
    await importer.add([file('a.docx')]);
    expect(importer.jobs.value[0]).toMatchObject({ state: 'failed', problem: 'The upload failed (507).' });
  });

  it('goes through the hub\'s upload, keeps the file as a resource and imports it as the person\'s run', async () => {
    const ran: Array<{ fn: string; args: Json }> = [];
    const content = { hash: 'a'.repeat(64), size: 5, mime: 'text/plain' };
    const hub = client<HubWebSpec>({ baseUrl: 'http://hub.test/api', manifest: hubWebSpec, fetchImpl: async (request) => {
      const endpoint = new URL(request.url).pathname.split('/').at(-1);
      const body = z.record(z.string(), z.unknown()).parse(JSON.parse(await request.text()));
      return Response.json(endpoint === 'upload' ? { url: `http://files.test/${String(body['name'])}`, upload: 'up_1' } : content);
    } });
    const runs = (_options: PageRunsOptions) => ({
      approvals: [], problem: '', argsOf: () => undefined, attach: () => undefined, refresh: () => undefined, close: () => undefined, approve: () => Promise.resolve(true),
      run: (fn: QualifiedName, args: Json): Promise<RunOutcome> => { ran.push({ fn, args }); return Promise.resolve(fn === 'hub/resource_import' ? { ok: true, output: { uri: URI } } : imported('A')); },
    });
    const put = vi.fn(() => Promise.resolve());
    const over = importHub({ hub, runs }, put);
    expect(await over.upload(file('a.docx'), () => undefined, new AbortController().signal)).toBe(URI);
    expect(put).toHaveBeenCalledWith('http://files.test/a.docx', expect.any(File), expect.any(Function), expect.any(AbortSignal));
    expect(await over.read(URI)).toMatchObject({ ok: true });
    expect(ran).toEqual([{ fn: 'hub/resource_import', args: { content, name: 'a.docx' } }, { fn: 'artifacts/import', args: { uri: URI } }]);
    await over.read(URI, 'both');
    expect(ran.at(-1)?.args).toEqual({ uri: URI, as: 'template', uses: 'both' });

    // a hub too busy for it is asked again, a few times; any other failure is said at once
    const busy = vi.fn(() => Promise.resolve()).mockRejectedValueOnce(new HubBusy()).mockRejectedValueOnce(new HubBusy());
    expect(await importHub({ hub, runs }, busy, [1, 1]).upload(file('a.docx'), () => undefined, new AbortController().signal)).toBe(URI);
    expect(busy).toHaveBeenCalledTimes(3);
    const never = vi.fn(() => Promise.reject(new HubBusy()));
    await expect(importHub({ hub, runs }, never, [1, 1]).upload(file('a.docx'), () => undefined, new AbortController().signal)).rejects.toThrow(/busy right now/);
    expect(never).toHaveBeenCalledTimes(3);
    const full = vi.fn(() => Promise.reject(new Error('The upload failed (507).')));
    await expect(importHub({ hub, runs }, full, [1, 1]).upload(file('a.docx'), () => undefined, new AbortController().signal)).rejects.toThrow('507');
    expect(full).toHaveBeenCalledTimes(1);
  });
});

describe('files that become templates', () => {
  it('are told apart, with the slots found in them, and only a whole one can be tidied', async () => {
    const keeps: Array<string | undefined> = [];
    const answer = { ok: true, output: { artifact: { id: 'rec_a', title: 'Letter', kind: 'document' }, report: { kept: [...REPORT.kept], approximated: [], dropped: [], pictures: 0 }, slots: [{ path: 'client' }, { path: 'items' }, { path: 'items[].name' }] } } satisfies RunOutcome;
    const importer = new Importer({ upload: () => Promise.resolve(URI), read: (_uri, keep) => { keeps.push(keep); return Promise.resolve(answer); } }, () => undefined);
    await importer.add([file('a.dotx')], 'both');
    await importer.add([file('b.dotx')], 'look');
    await importer.add([file('c.docx')]);
    expect(keeps).toEqual(['both', 'look', undefined]);
    const cards = mount(ImportCards, { props: { jobs: importer.jobs.value, components } }).findAll('[data-testid=import-card]');
    expect(cards.map((card) => [card.find('[data-testid=import-slots]').exists(), card.find('[data-testid=import-tidy]').exists()])).toEqual([[false, true], [false, false], [true, true]]);
    expect(cards[2]?.get('[data-testid=import-slots]').text()).toMatch(/^2 slots to fill: client, items\./);
    expect(cards[1]?.text()).toContain('Look only');
    const none = mount(ImportCards, { props: { jobs: [{ id: 1, name: 'a.dotx', state: 'done', progress: 1, keeps: 'both', slots: [] }], components } });
    expect(none.get('[data-testid=import-slots]').text()).toContain('No slots found');
  });
});

describe('the import cards', () => {
  const jobs: ImportJob[] = [
    { id: 4, name: 'd.pdf', state: 'waiting', progress: 0 }, { id: 3, name: 'c.docx', state: 'reading', progress: 1 }, { id: 2, name: 'b.docx', state: 'failed', progress: 1, problem: 'It has a password.' },
    { id: 1, name: 'a.docx', state: 'done', progress: 1, artifact: { id: 'rec_a', title: 'Plan', kind: 'document' }, report: REPORT },
  ];

  it('show how far each file is, why one failed, and what one became', async () => {
    const cards = mount(ImportCards, { props: { jobs, components } });
    const [waiting, reading, failed, done] = cards.findAll('[data-testid=import-card]');
    expect(waiting?.text()).toContain('Waiting');
    expect(reading?.text()).toContain('Reading the file');
    // a file being read can't be stopped any more
    expect(reading?.find('[data-testid=import-remove]').exists()).toBe(false);
    expect(failed?.get('[role=alert]').text()).toBe('It has a password.');
    expect(done?.text()).toContain('from a.docx');
    await done?.get('[data-testid=import-open]').trigger('click');
    await failed?.get('[data-testid=import-remove]').trigger('click');
    expect([cards.emitted('open'), cards.emitted('remove')]).toEqual([[['rec_a']], [[2]]]);
    await cards.setProps({ jobs: [{ id: 5, name: 'e.docx', state: 'uploading', progress: 0.42 }] });
    expect(cards.get('[role=progressbar]').attributes('aria-valuenow')).toBe('42');
  });

  it('ask for an OK where a model costs more than may be spent by itself, else offer to tidy', async () => {
    const run = mintId('run');
    const over: ImportJob[] = [{ id: 1, name: 'a.pdf', state: 'done', progress: 1, artifact: { id: 'rec_a', title: 'Plan', kind: 'document' }, report: REPORT, waiting: { run, cost: 0.4 } }];
    const cards = mount(ImportCards, { props: { jobs: over, components } });
    expect(cards.get('[data-testid=import-waiting]').text()).toContain('about $0.40');
    expect(cards.find('[data-testid=import-tidy]').exists()).toBe(false);
    await cards.get('[data-testid=import-look]').trigger('click');
    await cards.setProps({ jobs });
    await cards.get('[data-testid=import-tidy]').trigger('click');
    expect([cards.emitted('look'), cards.emitted('tidy')]).toEqual([[[run]], [[{ id: 'rec_a', title: 'Plan', kind: 'document' }]]]);
    expect(waitingWords({ run })).toContain('no known price');
    // a Markdown file has its structure already, and a sheet has none to tidy
    expect([canTidy('document', 'a.md'), canTidy('sheet', 'a.xlsx'), canTidy('document', 'a.docx')]).toEqual([false, false, true]);
    // nor has a file of scanned pages, before they are read
    expect(canTidy('document', 'a.pdf', { ...REPORT, onlyScans: true })).toBe(false);

    const answer: RunOutcome = { ok: true, output: { artifact: { id: 'rec_a', title: 'Plan', kind: 'document' }, report: { kept: [], approximated: [], dropped: [], pictures: 0 }, waiting: { run, cost: 0.4, says: 'Wait.' } } };
    const importer = new Importer({ upload: () => Promise.resolve(URI), read: () => Promise.resolve(answer) }, () => undefined);
    await importer.add([file('a.pdf')]);
    expect(importer.jobs.value[0]?.waiting).toEqual({ run, cost: 0.4 });
  });

  it('report what was left out first, fold the rest away, and say when all was kept', async () => {
    const report = mount(ImportReport, { props: { report: { ...REPORT, dropped: Array.from({ length: 8 }, (_unused, index) => `line ${String(index)}`) } } });
    expect(report.findAll('h4').map((title) => title.text())).toEqual(['Left out', 'Kept in another form']);
    expect(report.get('[data-testid=import-dropped] summary').text()).toBe('3 more');
    expect(report.get('[data-testid=import-kept]').text()).toContain('2 pictures');
    await report.setProps({ report: { kept: ['1 table'], approximated: [], dropped: [], unsure: ['Not brought over from any PDF: highlights.'], pictures: 0 } });
    expect(report.get('[data-testid=import-unsure]').text()).toBe('Check against the fileNot brought over from any PDF: highlights.');
    expect(report.find('[data-testid=import-report-all]').exists()).toBe(false);
    await report.setProps({ report: { kept: ['1 table'], approximated: [], dropped: [], pictures: 0 } });
    await nextTick();
    expect(report.get('[data-testid=import-report-all]').text()).toBe('Everything in the file was kept.');
    expect(Report.safeParse({ kept: [] }).success).toBe(false);
    await flushPromises();
  });

  it('offer the kinds of files an import reads', () => {
    expect(IMPORT_EXTENSIONS).toContain('.docx');
    expect(IMPORT_EXTENSIONS).toEqual(expect.arrayContaining(['.pptx', '.odp', '.xltx', '.ods']));
    expect(IMPORT_EXTENSIONS).not.toContain('.xls');
  });
});
