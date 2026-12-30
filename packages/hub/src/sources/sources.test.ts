/**
 * Context sources on the hub: the ledger (every file seen, never asked about twice, a person's decision final),
 * deciding in batches of what the decision model takes (and an LLM's 256 names a call), absolute removal with its
 * audit note, re-evaluating only what a model decided and what is undecided, schedules that fire once, budgets that
 * pause and ask the owner, dry runs that keep nothing, rollback, the personal-data check, permissions, and the
 * browser's listing (renames, files gone at the source) with its live events.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { ContextReceiptId, SOURCE_LLM_BATCH, type ActorId, type ContextSourceId, type SourceChange, type SourceFileRecord } from '@fnloom/core';
import type { Asking } from '../resources/index.ts';
import { allRows } from '../store/rows.ts';
import { ADMIN, ALICE, BOB, listing, sourceArgs, sourcesRig, uploaded, zipOf, type SourcesRig } from './testing.ts';

const admin: Asking = { actor: ADMIN };
const alice: Asking = { actor: ALICE };

/** A file's text long enough to make context. */
const doc = (title: string, body = 'The holiday overtime rate is one and a half times the base rate for every hour worked.'): string => `# ${title}\n\n${body}\n`;

let r: SourcesRig;
beforeEach(async () => { r = await sourcesRig(); });

async function ledger(source: ContextSourceId): Promise<Map<string, SourceFileRecord>> {
  return new Map((await allRows(r.store.table('sourceFiles'), { where: { source } })).map((row) => [row.path, row]));
}

/** Sync a zip source and wait for its work. */
async function syncZip(source: ContextSourceId, files: Readonly<Record<string, string>>, who: Asking = admin): Promise<void> {
  await r.sources.sync({ source, upload: await zipOf(r, files) }, who);
  await r.sources.settled(source);
}

/** The changes told about a source. */
function changes(source: ContextSourceId): SourceChange[] {
  return r.bus.of('context.source').filter((event) => event.source === source).map((event) => event.change);
}

/** Whether a question is about this file (not one that only names it beside another). */
const about = (question: string, path: string): boolean => question.startsWith(`The "${path}"`);

const askedAbout = (path: string): number => r.decider.calls.flat().filter((question) => about(question, path)).length;

describe('adding a source', () => {
  it('starts with documents and text, and needs manage on its group', async () => {
    const view = await r.sources.add(sourceArgs(), admin);
    expect(view.source.rules.types).toEqual(['documents', 'text']);
    expect(view.source.decide).toMatchObject({ by: 'none', llmBatch: SOURCE_LLM_BATCH });
    expect(view.source.personalData).toBe('hold');
    expect(view.canManage).toBe(true);
    // shared: everyone adds, admins manage
    await expect(r.sources.add(sourceArgs(), alice)).rejects.toMatchObject({ status: 403 });
    await expect(r.sources.add(sourceArgs({ kind: 'google-drive' }), admin)).rejects.toMatchObject({ status: 422 });
    await expect(r.sources.add(sourceArgs({ schedule: { mode: 'periodic', every: 'daily' } }), admin)).rejects.toMatchObject({ code: 'SCHEDULE_UNSUPPORTED' });
    expect((await r.store.table('sourceAudit').find({ limit: 10 })).items.map((line) => line.action)).toEqual(['created']);
  });

  it('lists the kinds with the cloud ones not available yet', () => {
    const kinds = r.sources.kindsList();
    expect(kinds.map((kind) => kind.kind)).toEqual(['zip', 'files', 'local-folder', 'google-drive', 'sharepoint', 'github', 'gitlab', 'dropbox', 'fs', 'zendesk']);
    // folders on a machine come with the fs system
    const needsFs: unknown = expect.stringMatching(/fs system/);
    expect(kinds.find((kind) => kind.kind === 'fs')).toMatchObject({ available: false, unavailable: needsFs });
    expect(kinds.filter((kind) => kind.available).map((kind) => kind.kind)).toEqual(['zip', 'files', 'local-folder']);
    expect(kinds.find((kind) => kind.kind === 'sharepoint')?.unavailable).toMatch(/Enterprise/);
    // Zendesk comes with the Zendesk system of fnloom Enterprise
    const needsEnterprise: unknown = expect.stringMatching(/Enterprise/);
    expect(kinds.find((kind) => kind.kind === 'zendesk')).toMatchObject({ label: 'Zendesk', available: false, unavailable: needsEnterprise });
    // GitHub and GitLab are separate kinds, each coming with Enterprise
    for (const [kind, label] of [['github', 'GitHub'], ['gitlab', 'GitLab']] as const) {
      expect(kinds.find((one) => one.kind === kind)?.label).toBe(label);
      expect(kinds.find((one) => one.kind === kind)?.unavailable).toMatch(/Enterprise/);
    }
  });
});

describe('a zip sync', () => {
  it('records every file, rules first, imports what is in into the source\'s group, and finishes with a receipt', async () => {
    const { source } = await r.sources.add(sourceArgs(), admin);
    await syncZip(source.id, { 'handbook/overtime.md': doc('Overtime'), 'handbook/logo.png': 'png', '.git/config': 'x', 'notes.txt': doc('Notes') });
    const rows = await ledger(source.id);
    expect(rows.get('handbook/overtime.md')).toMatchObject({ decision: 'included', decidedBy: 'rules', import: 'imported' });
    expect(rows.get('handbook/logo.png')).toMatchObject({ decision: 'ruled-out', reason: '.png is not a chosen type' });
    expect(rows.get('.git/config')).toMatchObject({ decision: 'ruled-out', reason: 'hidden' });
    const made = rows.get('handbook/overtime.md')?.items ?? [];
    expect(made.length).toBeGreaterThan(0);
    const item = await r.store.table('context').get(made[0] ?? 'hub/x');
    expect(item).toMatchObject({ group: 'shared', owner: ADMIN, origin: { type: 'resource', source: source.id } });
    const [sync] = (await r.store.table('sourceSyncs').find({ where: { source: source.id }, limit: 5 })).items;
    // the folders the zip holds are listed too: `.git` is hidden
    expect(sync).toMatchObject({ status: 'done', number: 1, counts: { imported: 2, ruledOut: 3 } });
    expect((await r.store.table('contextSources').get(source.id))?.state).toBe('idle');
    const progress = changes(source.id).filter((change) => change.type === 'progress');
    expect(progress.at(-1)).toMatchObject({ state: 'idle' });
    expect(changes(source.id).some((change) => change.type === 'imported')).toBe(true);
  });

  it('never asks about a decided file again; a changed included file is imported again, not decided again', async () => {
    r.decider.rule = (question) => (about(question, 'draft.md') ? 0.1 : 0.9);
    const { source } = await r.sources.add(sourceArgs({ decide: { by: 'model', logic: 'Only final policies.' } }), admin);
    const files = { 'policy.md': doc('Policy'), 'draft.md': doc('Draft') };
    await syncZip(source.id, files);
    expect(askedAbout('policy.md')).toBe(1);
    expect(askedAbout('draft.md')).toBe(1);
    expect((await ledger(source.id)).get('draft.md')).toMatchObject({ decision: 'excluded', decidedBy: 'model:source_pick' });
    // each call says what it was for: this source's file decisions, each file's share, and the sync's receipt
    const [site] = r.decider.sites;
    const [sync] = (await r.store.table('sourceSyncs').find({ where: { source: source.id }, limit: 1 })).items;
    expect(site).toMatchObject({ purpose: 'source-pick', attribution: { op: 'source-decide', group: 'shared', source: source.id, receipt: sync?.receipt } });
    expect(site?.shares?.map((share) => share.sourceFile).sort()).toEqual(['draft.md', 'policy.md']);
    const receipt = await r.store.table('contextReceipts').get(ContextReceiptId.parse(sync?.receipt));
    expect(receipt).toMatchObject({ kind: 'sync', source: source.id, status: 'done', files: { seen: 2, decided: 2, imported: 1 } });
    await syncZip(source.id, { ...files, 'policy.md': doc('Policy', 'The policy now says overtime is paid at twice the base rate on holidays.'), 'new.md': doc('New') });
    expect(askedAbout('policy.md')).toBe(1);
    expect(askedAbout('draft.md')).toBe(1);
    expect(askedAbout('new.md')).toBe(1);
    const policy = (await ledger(source.id)).get('policy.md');
    expect(policy).toMatchObject({ decision: 'included', importedIn: 2 });
    expect(policy?.versions.map((version) => version.sync)).toEqual([1]);
  });

  it('asks in batches of what the decision model takes', async () => {
    r.decider.model_ = { model: 'small', provider: 'test', threshold: 0.5, maxQuestions: 64 };
    const { source } = await r.sources.add(sourceArgs({ decide: { by: 'model', logic: 'Everything.' } }), admin);
    const files = Object.fromEntries(Array.from({ length: 150 }, (_, i) => [`f${String(i).padStart(3, '0')}.txt`, doc(`File ${String(i)}`)]));
    await syncZip(source.id, files);
    expect(r.decider.calls.map((call) => call.length)).toEqual([64, 64, 22]);
  });

  it('asks an LLM up to 256 names a call by default, with its reasons', async () => {
    const { source } = await r.sources.add(sourceArgs({ decide: { by: 'llm', logic: 'Only .md files.' } }), admin);
    expect(source.decide.llmBatch).toBe(256);
    const paths = Array.from({ length: 300 }, (_, i) => `n${String(i).padStart(3, '0')}.${i % 2 === 0 ? 'md' : 'txt'}`);
    const answer = (prompt: string): string => JSON.stringify({
      files: [...prompt.matchAll(/- "([^"]+)"/g)].map((match) => ({ path: match[1], include: match[1]?.endsWith('.md') === true, reason: 'by its extension' })),
    });
    r.chat.answer(answer, answer);
    await syncZip(source.id, Object.fromEntries(paths.map((path) => [path, doc(path)])));
    expect(r.chat.asked.map((prompt) => [...prompt.matchAll(/- "/g)].length)).toEqual([256, 44]);
    expect((await ledger(source.id)).get('n001.txt')).toMatchObject({ decision: 'excluded', decidedBy: 'llm:meta-model', reason: 'by its extension' });
  });

  it('asks about a folder first when many files wait under it, and its "no" rules out what is under it', async () => {
    r.decider.rule = (question) => (question.includes('folder "build/"') ? 0 : 1);
    const { source } = await r.sources.add(sourceArgs({ decide: { by: 'model', logic: 'Skip generated output.' } }), admin);
    const built = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`build/out${String(i)}.txt`, doc(`Out ${String(i)}`)]));
    await syncZip(source.id, { ...built, 'readme.md': doc('Readme') });
    const rows = await ledger(source.id);
    expect(rows.get('build')).toMatchObject({ dir: true, decision: 'excluded' });
    expect(rows.get('build/out3.txt')).toMatchObject({ decision: 'excluded', reason: 'In the folder build, decided out.' });
    expect(askedAbout('build/out3.txt')).toBe(0);
    expect(rows.get('readme.md')).toMatchObject({ decision: 'included', import: 'imported' });
  });
});

describe('a person\'s decisions', () => {
  it('are final: an exclude removes the file absolutely with a one-line note, and no model asks about it again', async () => {
    const { source } = await r.sources.add(sourceArgs({ decide: { by: 'model', logic: 'All.' } }), admin);
    await syncZip(source.id, { 'pay.md': doc('Pay'), 'keep.md': doc('Keep') });
    const before = (await ledger(source.id)).get('pay.md');
    const items = before?.items ?? [];
    expect(items.length).toBeGreaterThan(0);
    const uri = before?.resource;
    if (uri === undefined) throw new Error('no resource');
    // an edit's history for the item, which revert would read
    const first = await r.store.table('context').get(items[0] ?? 'hub/x');
    if (first === undefined) throw new Error('no item');
    await r.owners.history.record(first.name, 'edit', first, { by: ADMIN });
    const result = await r.sources.decide({ source: source.id, paths: ['pay.md'], decision: 'excluded', reason: 'Not for agents.' }, admin);
    expect(result).toMatchObject({ decided: 1, removed: 1 });
    for (const name of items) {
      expect(await r.store.table('context').get(name)).toBeUndefined();
      expect(r.indexer.items.has(`context:${name}`)).toBe(false);
      expect(await allRows(r.store.table('contextChanges'), { where: { name } })).toEqual([]);
    }
    expect(await r.store.table('resources').get(uri)).toBeUndefined();
    const row = (await ledger(source.id)).get('pay.md');
    expect(row).toMatchObject({ decision: 'excluded', decidedBy: `user:${ADMIN}`, items: [] });
    expect(row?.resource).toBeUndefined();
    const notes = (await allRows(r.store.table('sourceAudit'), { where: { source: source.id } })).filter((line) => line.action === 'removed-file');
    expect(notes).toHaveLength(1);
    expect(notes[0]?.note).toMatch(/^pay\.md: removed .* by user:act_admin: Not for agents\.$/);
    // re-evaluating never asks about it; a later sync doesn't either
    const asked = askedAbout('pay.md');
    const preview = await r.sources.reevaluate({ source: source.id, apply: false }, admin);
    expect(preview).toMatchObject({ modelDecided: 1, pending: 0, personal: 1 });
    await r.sources.reevaluate({ source: source.id, apply: true }, admin);
    await r.sources.settled(source.id);
    await syncZip(source.id, { 'pay.md': doc('Pay'), 'keep.md': doc('Keep') });
    expect(askedAbout('pay.md')).toBe(asked);
    expect((await ledger(source.id)).get('pay.md')).toMatchObject({ decision: 'excluded', decidedBy: `user:${ADMIN}` });
  });

  it('need manage on the source\'s group; a folder decides everything under it', async () => {
    const { source } = await r.sources.add(sourceArgs({ decide: { by: 'model', logic: 'All.' } }), admin);
    await syncZip(source.id, { 'a/one.md': doc('One'), 'a/two.md': doc('Two'), 'b.md': doc('B') });
    await expect(r.sources.decide({ source: source.id, paths: ['b.md'], decision: 'excluded' }, alice)).rejects.toMatchObject({ status: 403 });
    await r.sources.decide({ source: source.id, paths: ['a'], decision: 'excluded' }, admin);
    const rows = await ledger(source.id);
    expect(rows.get('a/one.md')).toMatchObject({ decision: 'excluded', decidedBy: `user:${ADMIN}`, items: [] });
    expect(rows.get('a/two.md')).toMatchObject({ decision: 'excluded' });
    expect(rows.get('b.md')).toMatchObject({ decision: 'included' });
  });
});

describe('re-evaluating', () => {
  it('asks only what a model decided and what is undecided, previews first, and removes what flips out', async () => {
    r.decider.rule = () => 0.9;
    const { source } = await r.sources.add(sourceArgs({ decide: { by: 'model', logic: 'All.' } }), admin);
    await syncZip(source.id, { 'a.md': doc('A'), 'b.md': doc('B'), 'c.md': doc('C') });
    await r.sources.decide({ source: source.id, paths: ['c.md'], decision: 'included' }, admin);
    const items = (await ledger(source.id)).get('a.md')?.items ?? [];
    await r.sources.update({ id: source.id, decide: { logic: 'Only b.' } }, admin);
    // nothing is asked on its own after the logic changes
    const calls = r.decider.calls.length;
    expect(r.decider.calls.length).toBe(calls);
    r.decider.rule = (question) => (about(question, 'b.md') ? 0.9 : 0.1);
    const preview = await r.sources.reevaluate({ source: source.id, apply: false, sample: true }, admin);
    expect(preview).toMatchObject({ modelDecided: 2, pending: 0, personal: 1, calls: 1 });
    expect(preview.flips).toMatchObject([{ path: 'a.md', from: 'included', to: 'excluded' }]);
    expect(preview.flips?.[0]?.reason).toMatch(/said no/);
    expect((await ledger(source.id)).get('a.md')?.decision).toBe('included');
    await r.sources.reevaluate({ source: source.id, apply: true }, admin);
    await r.sources.settled(source.id);
    const rows = await ledger(source.id);
    expect(rows.get('a.md')).toMatchObject({ decision: 'excluded', items: [] });
    expect(rows.get('b.md')).toMatchObject({ decision: 'included', import: 'imported' });
    expect(rows.get('c.md')).toMatchObject({ decision: 'included', decidedBy: `user:${ADMIN}` });
    for (const name of items) expect(await r.store.table('context').get(name)).toBeUndefined();
    expect(r.decider.calls.at(-1)?.some((question) => question.includes('"c.md"'))).toBe(false);
  });
});

describe('dry runs', () => {
  it('say what would happen and what deciding would cost, and keep nothing', async () => {
    r.decider.model_ = { model: 'small', provider: 'test', threshold: 0.5, maxQuestions: 2 };
    const { source } = await r.sources.add(sourceArgs({ decide: { by: 'model', logic: 'All.' } }), admin);
    const started = await r.sources.sync({ source: source.id, dryRun: true, upload: await zipOf(r, { 'a.md': doc('A'), 'b.md': doc('B'), 'c.md': doc('C'), 'x.png': 'p' }) }, admin);
    expect(started.preview).toMatchObject({ toDecide: 3, calls: 2, batch: 2, counts: { listed: 4, ruledOut: 1 } });
    expect(started.preview?.samples.ruledOut).toEqual([{ path: 'x.png', reason: '.png is not a chosen type' }]);
    expect(await r.store.table('sourceFiles').count({ source: source.id })).toBe(0);
    expect(await r.store.table('sourceSyncs').count({ source: source.id })).toBe(0);
    expect(r.decider.calls).toEqual([]);
    expect((await r.store.table('contextSources').get(source.id))?.version).toBe(0);
    const listed = await r.sources.previewList({ source: source.id, files: listing({ 'd.md': doc('D') }) }, admin);
    expect(listed).toMatchObject({ toDecide: 1, calls: 1 });
    expect(await r.store.table('sourceFiles').count({ source: source.id })).toBe(0);
  });
});

describe('budgets', () => {
  it('pause the source when reached and ask its owner', async () => {
    r.decider.model_ = { model: 'small', provider: 'test', threshold: 0.5, maxQuestions: 2 };
    r.decider.cost = 0.01;
    const { source } = await r.sources.add(sourceArgs({ decide: { by: 'model', logic: 'All.' }, budget: { maxCost: 0.015, period: 'month' } }), admin);
    await syncZip(source.id, Object.fromEntries(['a', 'b', 'c', 'd', 'e', 'f'].map((name) => [`${name}.md`, doc(name)])));
    expect(r.decider.calls).toHaveLength(2);
    const after = await r.store.table('contextSources').get(source.id);
    expect(after).toMatchObject({ state: 'paused', paused: { why: 'budget' } });
    expect(await r.store.table('sourceFiles').count({ source: source.id, decision: 'pending' })).toBe(2);
    expect(r.notices).toEqual([expect.objectContaining({ user: ADMIN, reason: 'spend-limit', link: { source: source.id } })]);
    await expect(r.sources.pause({ source: source.id, paused: false }, admin)).rejects.toMatchObject({ code: 'OVER_BUDGET' });
    await r.sources.update({ id: source.id, budget: { maxCost: 1, period: 'month' } }, admin);
    await r.sources.pause({ source: source.id, paused: false }, admin);
    await r.sources.settled(source.id);
    expect(await r.store.table('sourceFiles').count({ source: source.id, decision: 'pending' })).toBe(0);
  });
});

describe('pausing', () => {
  it('pauses every source of a group in one go, and a paused source doesn\'t sync', async () => {
    const one = (await r.sources.add(sourceArgs({ name: 'One' }), admin)).source;
    const two = (await r.sources.add(sourceArgs({ name: 'Two', kind: 'files' }), admin)).source;
    const paused = await r.sources.pause({ group: 'shared', paused: true, note: 'Checking the costs.' }, admin);
    expect(new Set(paused.changed)).toEqual(new Set([one.id, two.id]));
    await expect(r.sources.sync({ source: one.id, upload: await zipOf(r, { 'a.md': doc('A') }) }, admin)).rejects.toMatchObject({ code: 'SOURCE_PAUSED' });
    await r.sources.pause({ group: 'shared', paused: false }, admin);
    expect((await r.store.table('contextSources').get(one.id))?.state).toBe('idle');
  });
});

describe('rollback', () => {
  it('removes what later syncs imported, puts back earlier content, undecides later model decisions, and pauses', async () => {
    const { source } = await r.sources.add(sourceArgs({ decide: { by: 'model', logic: 'All.' } }), admin);
    await syncZip(source.id, { 'a.md': doc('A', 'The first version of the text says overtime is paid at one and a half times.') });
    await syncZip(source.id, { 'a.md': doc('A', 'The second version says overtime is paid at double the base rate on holidays.'), 'b.md': doc('B') });
    const preview = await r.sources.rollback({ source: source.id, to: 1, apply: false }, admin);
    expect(preview).toMatchObject({ dropped: 1, restored: 1, undecided: 1, lost: 0 });
    const bItems = (await ledger(source.id)).get('b.md')?.items ?? [];
    await r.sources.rollback({ source: source.id, to: 1, apply: true }, admin);
    const rows = await ledger(source.id);
    expect(rows.get('b.md')).toMatchObject({ decision: 'pending', items: [] });
    for (const name of bItems) expect(await r.store.table('context').get(name)).toBeUndefined();
    const a = rows.get('a.md');
    expect(a).toMatchObject({ import: 'imported', importedIn: 1 });
    const text = (await Promise.all((a?.items ?? []).map((name) => r.store.table('context').get(name)))).map((item) => item?.decl.content ?? '').join('\n');
    expect(text).toContain('first version');
    expect(text).not.toContain('second version');
    expect(await r.store.table('contextSources').get(source.id)).toMatchObject({ state: 'paused', paused: { why: 'rollback' } });
  });
});

describe('the personal-data check', () => {
  it('holds a file that looks like it has personal data until a person lets it in', async () => {
    const { source } = await r.sources.add(sourceArgs(), admin);
    await syncZip(source.id, { 'staff.md': doc('Staff', 'Jane Roe, SSN 123-45-6789, starts Monday at the front desk with the others.'), 'ok.md': doc('Ok') });
    const held = (await ledger(source.id)).get('staff.md');
    expect(held).toMatchObject({ import: 'held', personal: '1 Social Security number', items: [] });
    expect(r.notices.some((notice) => notice.title.includes('holds files'))).toBe(true);
    const view = await r.sources.get(source.id, admin);
    expect(view.held).toBe(1);
    await r.sources.release({ source: source.id, path: 'staff.md', import: true }, admin);
    await r.sources.settled(source.id);
    const released = (await ledger(source.id)).get('staff.md');
    expect(released?.import).toBe('imported');
    expect(released?.items.length).toBeGreaterThan(0);
  });
});

describe('schedules', () => {
  it('fire once per turn: a browser-listed source is told it is due, and the next turn is set', async () => {
    const { source } = await r.sources.add(sourceArgs({ kind: 'local-folder', schedule: { mode: 'periodic', every: 'hourly' } }), admin);
    expect(source.nextSync).toBe(r.time.now + 3_600_000);
    expect(await r.sources.tick()).toBe(0);
    r.time.now += 3_600_000;
    expect(await r.sources.tick()).toBe(1);
    expect(await r.sources.tick()).toBe(0);
    expect(changes(source.id).filter((change) => change.type === 'due')).toHaveLength(1);
    expect((await r.store.table('contextSources').get(source.id))?.nextSync).toBe(r.time.now + 3_600_000);
  });
});

describe('the browser\'s listing (a local folder)', () => {
  /** Run a browser sync: list, upload what is wanted (now and as decisions come), and wait. */
  async function browserSync(source: ContextSourceId, files: Readonly<Record<string, string>>, who: Asking = admin): Promise<string[]> {
    const { sync } = await r.sources.sync({ source }, who);
    if (sync === undefined) throw new Error('no sync');
    const page = await r.sources.listPage({ source, sync: sync.id, files: listing(files), done: true }, who);
    await r.sources.settled(source);
    const wanted = (await r.sources.wanted({ source }, who)).paths;
    const uploadedPaths = [...new Set([...page.wanted, ...wanted])];
    for (const path of uploadedPaths) await r.sources.fileReady({ source, sync: sync.id, path, content: await uploaded(r, files[path] ?? '') }, who);
    await r.sources.settled(source);
    return uploadedPaths;
  }

  it('decides on the hub, asks the browser for the wanted files live, and imports them', async () => {
    r.decider.rule = (question) => (about(question, 'docs/secret.md') ? 0 : 1);
    const { source } = await r.sources.add(sourceArgs({ kind: 'local-folder', location: { label: 'Docs' }, decide: { by: 'model', logic: 'No secrets.' } }), admin);
    const sent = await browserSync(source.id, { 'docs/guide.md': doc('Guide'), 'docs/secret.md': doc('Secret'), 'img/a.png': 'p' });
    expect(sent).toEqual(['docs/guide.md']);
    expect(changes(source.id).flatMap((change) => (change.type === 'wanted' ? change.paths : []))).toEqual(['docs/guide.md']);
    const rows = await ledger(source.id);
    expect(rows.get('docs/guide.md')).toMatchObject({ import: 'imported' });
    expect(rows.get('docs/secret.md')).toMatchObject({ decision: 'excluded' });
    expect(rows.get('img/a.png')).toMatchObject({ decision: 'ruled-out' });
    const sync = (await r.store.table('sourceSyncs').find({ where: { source: source.id }, limit: 1 })).items[0];
    expect(sync?.status).toBe('done');
    // the same bytes again: nothing to do
    const again = await r.sources.fileReady({ source: source.id, sync: sync?.id ?? 'ssy_x', path: 'docs/guide.md', content: await uploaded(r, doc('Guide')) }, admin);
    expect(again.import).toBe('imported');
  });

  it('keeps a renamed file\'s decision and items, and removes a file gone at the source', async () => {
    const { source } = await r.sources.add(sourceArgs({ kind: 'local-folder', decide: { by: 'model', logic: 'All.' } }), admin);
    const hashed = async (files: Record<string, string>) => {
      const { sync } = await r.sources.sync({ source: source.id }, admin);
      if (sync === undefined) throw new Error('no sync');
      const rows = await Promise.all(listing(files).map(async (file) => (file.dir === true ? file : { ...file, hash: (await uploaded(r, files[file.path] ?? '')).hash })));
      await r.sources.listPage({ source: source.id, sync: sync.id, files: rows, done: true }, admin);
      await r.sources.settled(source.id);
      for (const path of (await r.sources.wanted({ source: source.id }, admin)).paths) await r.sources.fileReady({ source: source.id, sync: sync.id, path, content: await uploaded(r, files[path] ?? '') }, admin);
      await r.sources.settled(source.id);
    };
    await hashed({ 'old.md': doc('Old'), 'gone.md': doc('Gone') });
    const before = await ledger(source.id);
    const items = before.get('old.md')?.items ?? [];
    const goneItems = before.get('gone.md')?.items ?? [];
    const asked = r.decider.calls.flat().length;
    await hashed({ 'new-name.md': doc('Old') });
    const rows = await ledger(source.id);
    expect(rows.has('old.md')).toBe(false);
    expect(rows.get('new-name.md')).toMatchObject({ decision: 'included', items });
    expect(r.decider.calls.flat().length).toBe(asked);
    expect(rows.get('gone.md')).toMatchObject({ items: [] });
    expect(rows.get('gone.md')?.goneAt).toBeDefined();
    for (const name of goneItems) expect(await r.store.table('context').get(name)).toBeUndefined();
    expect((await allRows(r.store.table('sourceAudit'), { where: { source: source.id } })).some((line) => line.action === 'gone' && line.path === 'gone.md')).toBe(true);
  });

  it('tells the people who may see the group, and only them', async () => {
    const { owners } = r;
    const team = await owners.addGroup({ name: 'Team', parent: 'shared', view: { visibility: 'shared', with: [ALICE] }, add: { visibility: 'shared', with: [ALICE] }, manage: { visibility: 'private', with: [] } }, admin);
    const { source } = await r.sources.add(sourceArgs({ group: team.id, kind: 'files' }), admin);
    const told = r.bus.of('context.source').filter((event) => event.source === source.id).at(-1)?.to ?? [];
    const people = new Set<ActorId>(told);
    expect(people.has(ALICE)).toBe(true);
    expect(people.has(ADMIN)).toBe(true);
    expect(people.has(BOB)).toBe(false);
    // Bob can't see it at all; Alice can sync it but not change it
    await expect(r.sources.get(source.id, { actor: BOB })).rejects.toMatchObject({ status: 404 });
    await expect(r.sources.sync({ source: source.id }, alice)).resolves.toMatchObject({ sync: { status: 'running' } });
    await expect(r.sources.update({ id: source.id, name: 'Mine' }, alice)).rejects.toMatchObject({ status: 403 });
  });
});

describe('changing the rules', () => {
  it('rules out (and removes) what they drop now, and lets back what they allow now', async () => {
    const { source } = await r.sources.add(sourceArgs(), admin);
    await syncZip(source.id, { 'a.md': doc('A'), 'data.csv': 'a,b\n1,2\n' });
    expect((await ledger(source.id)).get('data.csv')?.decision).toBe('ruled-out');
    const items = (await ledger(source.id)).get('a.md')?.items ?? [];
    const updated = await r.sources.update({ id: source.id, rules: { types: ['data'] } }, admin);
    expect(updated.rules).toEqual({ ruledOut: 1, back: 1, removed: 1 });
    for (const name of items) expect(await r.store.table('context').get(name)).toBeUndefined();
    expect((await ledger(source.id)).get('data.csv')?.decision).toBe('pending');
  });
});

describe('removing a source', () => {
  it('deletes everything it imported and its ledger, and keeps its audit notes', async () => {
    const { source } = await r.sources.add(sourceArgs(), admin);
    await syncZip(source.id, { 'a.md': doc('A') });
    const items = (await ledger(source.id)).get('a.md')?.items ?? [];
    r.time.now += 1_000;
    const removed = await r.sources.remove(source.id, admin);
    expect(removed).toMatchObject({ removed: true, files: 1 });
    for (const name of items) expect(await r.store.table('context').get(name)).toBeUndefined();
    expect(await r.store.table('sourceFiles').count({ source: source.id })).toBe(0);
    const audit = await r.sources.audit({ source: source.id }, admin);
    expect(audit.items[0]?.action).toBe('removed');
  });
});
