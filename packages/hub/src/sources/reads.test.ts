/**
 * Reading context sources and what is refused (`service.ts`): the sources a person sees, of a group and the groups
 * under it; a source's files filtered by decider, type, folder, words and whether they are gone; its syncs and its
 * audit (kept after it is removed, for admins); and the refusals and skips of deciding, releasing, pausing, rolling
 * back and syncing.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import type { ContextSourceId } from '@fnloom/core';
import type { Asking } from '../resources/index.ts';
import { ADMIN, ALICE, BOB, sourceArgs, sourcesRig, zipOf, type SourcesRig } from './testing.ts';

const admin: Asking = { actor: ADMIN };
const alice: Asking = { actor: ALICE };
const bob: Asking = { actor: BOB };

const doc = (title: string): string => `# ${title}\n\nThe holiday overtime rate is one and a half times the base rate for every hour worked.\n`;

/** Matchers that sit inside an expected object. */
const ANY_LIST: unknown = expect.any(Array);
const ANY_NUMBER: unknown = expect.any(Number);
const containing = (text: string): unknown => expect.stringContaining(text);

let r: SourcesRig;
beforeEach(async () => { r = await sourcesRig(); });

async function synced(group = 'shared', name = 'Handbook'): Promise<ContextSourceId> {
  const { source } = await r.sources.add(sourceArgs({ group, name }), admin);
  await r.sources.sync({ source: source.id, upload: await zipOf(r, { 'handbook/overtime.md': doc('Overtime'), 'handbook/leave.md': doc('Leave'), 'handbook/logo.png': 'png', 'notes.txt': doc('Notes') }) }, admin);
  await r.sources.settled(source.id);
  return source.id;
}

describe('reading sources', () => {
  it('lists the sources a person sees, of a group and those under it, by name', async () => {
    const team = await r.owners.addGroup({ name: 'Team', parent: 'shared' }, admin);
    const secret = await r.owners.addGroup({ name: 'Secret', parent: 'shared', view: { visibility: 'private', with: [] }, add: { visibility: 'private', with: [] }, manage: { visibility: 'private', with: [] } }, admin);
    await r.sources.add(sourceArgs({ name: 'Zeta' }), admin);
    await r.sources.add(sourceArgs({ name: 'Alpha', group: team.id }), admin);
    await r.sources.add(sourceArgs({ name: 'Hidden', group: secret.id }), admin);
    const names = async (query: Parameters<typeof r.sources.list>[0], who: Asking = admin) => (await r.sources.list(query, who)).map((view) => view.source.name);
    expect(await names({})).toEqual(['Alpha', 'Hidden', 'Zeta']);
    expect(await names({ group: 'shared' })).toEqual(['Zeta']);
    expect(await names({ group: 'shared', sub: true })).toEqual(['Alpha', 'Hidden', 'Zeta']);
    expect(await names({}, alice)).toEqual(['Alpha', 'Zeta']);
    expect(r.sources.kinds.get('zip')?.kind).toBe('zip');
  });

  it('pages a source’s files by decision, decider, type, folder, words and whether they are gone, with the total', async () => {
    const source = await synced();
    const paths = async (query: Omit<Parameters<typeof r.sources.files>[0], 'source'>) => {
      const page = await r.sources.files({ source, ...query }, admin);
      return { paths: page.items.map((row) => row.path), total: page.total };
    };
    expect((await paths({})).total).toBe(5);
    expect(await paths({ decision: 'ruled-out', type: '.png' })).toEqual({ paths: ['handbook/logo.png'], total: 1 });
    expect(await paths({ by: 'rules', type: 'folder' })).toEqual({ paths: ['handbook'], total: 1 });
    expect((await paths({ type: 'folder' })).paths).toEqual(['handbook']);
    expect((await paths({ under: 'handbook', text: 'LEAVE' })).paths).toEqual(['handbook/leave.md']);
    expect((await paths({ by: 'llm' })).total).toBe(0);
    expect((await paths({ gone: true })).total).toBe(0);
    expect((await paths({ gone: false, import: 'imported' })).paths).toEqual(['handbook/leave.md', 'handbook/overtime.md', 'notes.txt']);
    const familyType = await paths({ type: 'text', under: '' });
    expect(familyType.paths).toContain('notes.txt');
    await expect(r.sources.files({ source, limit: 2 }, bob)).resolves.toMatchObject({ items: ANY_LIST });
  });

  it('pages its syncs, newest first, and its audit, kept for admins after the source is removed', async () => {
    const source = await synced();
    await r.sources.sync({ source, upload: await zipOf(r, { 'a.md': doc('A') }) }, admin);
    await r.sources.settled(source);
    expect((await r.sources.syncs({ source }, admin)).items.map((sync) => sync.number)).toEqual([2, 1]);
    const first = await r.sources.syncs({ source, limit: 1 }, admin);
    expect((await r.sources.syncs({ source, limit: 1, cursor: first.cursor }, admin)).items.map((sync) => sync.number)).toEqual([1]);
    expect((await r.sources.audit({ source }, admin)).items.map((line) => line.action)).toContain('created');
    expect((await r.sources.audit({ source, limit: 1 }, alice)).items).toHaveLength(1);
    await r.sources.remove(source, admin);
    expect((await r.sources.audit({ source }, admin)).items.length).toBeGreaterThan(0);
    await expect(r.sources.audit({ source }, alice)).rejects.toMatchObject({ status: 404 });
  });

  it('hides a source in a group the person can’t see', async () => {
    const secret = await r.owners.addGroup({ name: 'Secret', parent: 'shared', view: { visibility: 'private', with: [] }, add: { visibility: 'private', with: [] }, manage: { visibility: 'private', with: [] } }, admin);
    const { source } = await r.sources.add(sourceArgs({ group: secret.id }), admin);
    await expect(r.sources.get(source.id, alice)).rejects.toMatchObject({ status: 404 });
    await expect(r.sources.syncs({ source: source.id }, alice)).rejects.toMatchObject({ status: 404 });
    await expect(r.sources.audit({ source: source.id }, alice)).rejects.toMatchObject({ status: 404 });
    expect((await r.sources.get(source.id, admin)).source.id).toBe(source.id);
  });
});

describe('what is refused', () => {
  it('decides only by a person’s hand, only files the source has, and releases only a held file', async () => {
    const source = await synced();
    await expect(r.sources.decide({ source, paths: ['notes.txt'], decision: 'excluded' }, { actor: ADMIN, run: 'run_1' })).rejects.toMatchObject({ status: 403, code: 'BY_HAND' });
    await expect(r.sources.decide({ source, paths: ['nope.md'], decision: 'excluded' }, admin)).rejects.toMatchObject({ status: 404 });
    await expect(r.sources.release({ source, path: 'notes.txt', import: true }, admin)).rejects.toMatchObject({ status: 404, code: 'NOT_HELD' });
  });

  it('pauses a group’s sources for someone who may add there, and every source only for an admin; resumes them', async () => {
    const team = await r.owners.addGroup({ name: 'Team', parent: 'shared' }, admin);
    const one = await synced();
    const two = await synced(team.id, 'Team docs');
    await expect(r.sources.pause({ paused: true }, alice)).rejects.toMatchObject({ status: 403, code: 'ADMIN_ONLY' });
    const secret = await r.owners.addGroup({ name: 'Secret', parent: 'shared', view: { visibility: 'private', with: [] }, add: { visibility: 'private', with: [] }, manage: { visibility: 'private', with: [] } }, admin);
    await expect(r.sources.pause({ group: secret.id, paused: true }, alice)).rejects.toMatchObject({ status: 403, code: 'NOT_ALLOWED' });
    expect((await r.sources.pause({ group: team.id, paused: true, note: 'Moving.' }, admin)).changed).toEqual([two]);
    expect((await r.store.table('contextSources').get(two))?.paused).toMatchObject({ why: 'person', note: 'Moving.' });
    // every source: the paused one is skipped
    expect((await r.sources.pause({ paused: true }, admin)).changed).toEqual([one]);
    expect((await r.sources.pause({ paused: false }, admin)).changed.sort()).toEqual([one, two].sort());
    // a source that imports everything its rules let through has nothing to evaluate again
    expect(await r.sources.reevaluate({ source: one, apply: true }, admin)).toMatchObject({ calls: 0, problem: containing('every file its rules let through') });
  });

  it('rolls back only to an earlier version the source has', async () => {
    const source = await synced();
    await expect(r.sources.rollback({ source, to: 1, apply: false }, admin)).rejects.toMatchObject({ status: 422, code: 'NOTHING_LATER' });
    await r.sources.sync({ source, upload: await zipOf(r, { 'a.md': doc('A') }) }, admin);
    await r.sources.settled(source);
    await r.sources.sync({ source, upload: await zipOf(r, { 'b.md': doc('B') }) }, admin);
    await r.sources.settled(source);
    await r.store.table('sourceSyncs').removeWhere({ source, number: 2 });
    await expect(r.sources.rollback({ source, to: 2, apply: false }, admin)).rejects.toMatchObject({ status: 404, code: 'NO_VERSION' });
    expect(await r.sources.rollback({ source, to: 0, apply: false }, admin)).toMatchObject({ dropped: ANY_NUMBER });
  });

  it('syncs a zip only from an upload, and lists a browser’s source only from its names', async () => {
    const { source } = await r.sources.add(sourceArgs(), admin);
    await expect(r.sources.sync({ source: source.id }, admin)).rejects.toMatchObject({ status: 422, code: 'NO_UPLOAD' });
    const folder = await r.sources.add(sourceArgs({ kind: 'local-folder', name: 'Folder' }), admin);
    const preview = await r.sources.sync({ source: folder.source.id, dryRun: true }, admin);
    expect(preview.preview?.problem).toContain('previewSourceList');
  });
});
