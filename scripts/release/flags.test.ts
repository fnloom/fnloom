/**
 * The release tooling for updates: a snapshot of this code, the flags computed against the release before (a column
 * changing kind, a new data step, a link protocol dropped or a removed endpoint each say so), overrides only stricter,
 * the notes read from markdown, the channel index, and signatures that verify only for their bytes and key.
 */
import { describe, expect, it } from 'vitest';
import { ReleaseManifest } from '@fnloom/core';
import { computeFlags, needsSecondReview, Overrides, previousSnapshot, snapshot, type Snapshot } from './flags.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildManifest, nextIndex, readNotes } from './manifest.ts';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { newKeyPair, repositoryOf, signBytes, signFile, untrusted, verifyBytes } from './sign.ts';

const current = snapshot('0.9.0');

/** The release before: this snapshot with changes. */
function before(change: (s: Snapshot) => Snapshot = (s) => s): Snapshot {
  return change(structuredClone({ ...current, version: '0.8.2' }));
}

describe('a snapshot', () => {
  it('holds the tables, data steps, epochs, web endpoints, link protocols and settings', () => {
    expect(current.schema.tables['runs']?.columns['host']).toBe('text');
    expect(current.steps.map((step) => step.id)).toContain('link.legacy-instances');
    expect(current.api.endpoints).toContain('invoke');
    expect(current.link.max).toBeGreaterThanOrEqual(current.link.min);
    expect(current.settings).toContain('FNLOOM_PUBSUB_POLL');
  });
});

describe('computed flags', () => {
  it('are rolling with a soft refresh when nothing breaks', () => {
    const { update, problems } = computeFlags(current, before(), Overrides.parse({}), { nodeRange: '>=22.21', fromAtLeast: '0.8.2' });
    expect(problems).toEqual([]);
    expect(update).toMatchObject({ rolling: true, rollingWhy: null, frontendRefresh: 'soft', fromAtLeast: '0.8.2', migrations: [] });
  });

  it('declare the installer: a custom one or data access needs why and a second review; a drain time within the limit', () => {
    const flags = (updater: unknown) => computeFlags(current, before(), Overrides.parse({ updater }), { nodeRange: '>=22.21', fromAtLeast: '0.8.2' });
    const plain = computeFlags(current, before(), Overrides.parse({}), { nodeRange: '>=22.21', fromAtLeast: '0.8.2' });
    expect(plain.update.updater).toMatchObject({ kind: 'default', capabilities: [], why: null });
    expect(needsSecondReview(Overrides.parse({}))).toBe(false);
    const data = flags({ capabilities: ['db.read'] });
    expect(data.problems.join(' ')).toContain('without why');
    const reasoned = flags({ capabilities: ['db.write'], why: 'Old notes move into documents.', drainSoft: 600_000 });
    expect(reasoned.problems).toEqual([]);
    expect(reasoned.update.updater).toMatchObject({ capabilities: ['db.write'], why: 'Old notes move into documents.', drainSoft: 600_000 });
    expect(reasoned.notes.join(' ')).toContain('second review');
    expect(needsSecondReview(Overrides.parse({ updater: { capabilities: ['db.write'], why: 'x' } }))).toBe(true);
    expect(needsSecondReview(Overrides.parse({ updater: { kind: 'custom', why: 'x' } }))).toBe(true);
    // a hook that reads or changes data, and control commands the previous release didn't have, need it too
    expect(needsSecondReview(Overrides.parse({ updater: { hooks: { beforeMigrate: { capabilities: ['db.write'] } } } }))).toBe(true);
    expect(needsSecondReview(Overrides.parse({ updater: { hooks: { beforeMigrate: { capabilities: ['progress'] } } } }))).toBe(false);
    const withControl = (commands: string[]) => ({ ...current, control: { protocol: 1, commands } });
    expect(needsSecondReview(Overrides.parse({}), withControl(['a', 'b']), withControl(['a']))).toBe(true);
    expect(needsSecondReview(Overrides.parse({}), withControl(['a']), withControl(['a', 'b']))).toBe(false);
    expect(needsSecondReview(Overrides.parse({}), withControl(['a', 'b']), { ...current, control: undefined })).toBe(false);
    expect(flags({ kind: 'custom' }).problems.join(' ')).toContain('custom installer without why');
    expect(flags({ capabilities: ['root'] }).problems.join(' ')).toContain("doesn't exist");
    expect(flags({ drainSoft: 9_000_000 }).problems.join(' ')).toContain('hard limit');
  });

  it('are not rolling when a column changes kind, a new data step rewrites rows, or old systems can\'t connect', () => {
    const changed = before((s) => {
      const runs = s.schema.tables['runs'];
      if (runs !== undefined) runs.columns['status'] = 'json';
      s.steps = s.steps.filter((step) => step.id !== 'link.legacy-instances');
      s.link = { min: 1, max: 0 };
      return s;
    });
    const { update } = computeFlags(current, changed, Overrides.parse({}), { nodeRange: '>=22.21' });
    expect(update.rolling).toBe(false);
    expect(update.rollingWhy).toMatch(/runs table's status changes from json to text/);
    expect(update.rollingWhy).toMatch(/Data step link.legacy-instances rewrites stored rows/);
    expect(update.rollingWhy).toMatch(/link protocol 0/);
    expect(update.migrations).toEqual([expect.objectContaining({ id: 'link.legacy-instances', kind: 'data' })]);
    // a data step the older hub reads both ways stays rolling
    const both = computeFlags(current, before((s) => ({ ...s, steps: s.steps.filter((step) => step.id !== 'link.legacy-instances') })), Overrides.parse({ readsBoth: { 'link.legacy-instances': 'The old hub reads both.' }, because: 'Reviewed; tested side by side.' }), { nodeRange: '>=22.21' });
    expect(both.update.rolling).toBe(true);
  });

  it('need a new API generation to remove a web endpoint, and a reload when the old one is no longer accepted', () => {
    const removed = computeFlags(current, before((s) => ({ ...s, api: { ...s.api, endpoints: [...s.api.endpoints, 'oldEndpoint'] } })), Overrides.parse({}), { nodeRange: '>=22.21' });
    expect(removed.problems).toEqual([expect.stringContaining('web endpoints removed without a new API_EPOCH (or an adapter): oldEndpoint')]);
    const old = computeFlags(current, before((s) => ({ ...s, api: { ...s.api, epoch: -1 } })), Overrides.parse({}), { nodeRange: '>=22.21' });
    expect(old.update.frontendRefresh).toBe('required');
  });

  it('take overrides only when stricter, and list removed settings and contract steps', () => {
    const looser = computeFlags(current, before((s) => ({ ...s, api: { ...s.api, epoch: -1 } })), Overrides.parse({ frontendRefresh: 'soft' }), { nodeRange: '>=22.21' });
    expect(looser.problems).toEqual([expect.stringContaining('looser than the computed required')]);
    const stricter = computeFlags(current, before(), Overrides.parse({ rolling: false, rollingWhy: 'The front door changes.', frontendRefresh: 'required' }), { nodeRange: '>=22.21' });
    expect(stricter.update).toMatchObject({ rolling: false, rollingWhy: 'The front door changes.', frontendRefresh: 'required' });
    expect(computeFlags(current, before(), Overrides.parse({ rolling: false }), { nodeRange: '>=22.21' }).problems).toEqual([expect.stringContaining('without rollingWhy')]);
    expect(computeFlags(current, before(), Overrides.parse({ fromAtLeast: '0.1.0' }), { nodeRange: '>=22.21', fromAtLeast: '0.8.2' }).problems).toEqual([expect.stringContaining('older than the oldest tested')]);
    const settings = computeFlags(current, before((s) => ({ ...s, settings: [...s.settings, 'FNLOOM_GONE', 'FNLOOM_OLD'] })), Overrides.parse({ settings: { renamed: { FNLOOM_OLD: 'FNLOOM_NEW' } } }), { nodeRange: '>=22.21' });
    expect(settings.update.settings).toEqual({ renamed: { FNLOOM_OLD: 'FNLOOM_NEW' }, removed: ['FNLOOM_GONE'] });
    const contract = computeFlags({ ...current, steps: [...current.steps, { id: 'notes.drop', rev: 1, kind: 'contract', since: '0.9.0' }] }, before(), Overrides.parse({}), { nodeRange: '>=22.21' });
    expect(contract.problems).toEqual([expect.stringContaining('notes.drop is a contract step but declares nothing it removes')]);
    expect(contract.update.destructive).toEqual([expect.objectContaining({ id: 'notes.drop', backupRequired: true })]);
    // removing or rewriting data is never rolling
    expect(contract.update.rolling).toBe(false);
    expect(contract.update.rollingWhy).toMatch(/notes.drop removes or rewrites data/);
    const destructive = computeFlags({ ...current, steps: [...current.steps, { id: 'notes.move', rev: 1, kind: 'data', since: '0.9.0', destructive: { what: 'Notes move.' } }] }, before(), Overrides.parse({ readsBoth: { 'notes.move': 'x' }, because: 'y' }), { nodeRange: '>=22.21' });
    expect(destructive.update.rolling).toBe(false);
    expect(computeFlags({ ...current, schema: { ...current.schema, epoch: 0 } }, before(), Overrides.parse({}), { nodeRange: '>=22.21' }).problems).toEqual([expect.stringContaining('HUB_SCHEMA.epoch went down')]);
    expect(computeFlags(current, before((s) => {
      const runs = s.schema.tables['runs'];
      if (runs !== undefined) runs.columns['retired'] = 'text';
      return s;
    }), Overrides.parse({}), { nodeRange: '>=22.21' }).notes).toEqual([expect.stringContaining('runs.retired left the schema')]);
  });

  it('fail without a release before them, unless this is the first (reviewed) one, which needs no refresh', () => {
    expect(computeFlags(current, undefined).problems).toEqual([expect.stringContaining('no snapshot of the release before')]);
    // with no release before, every step counts as new: leave out the code's destructive ones (a step that removes or
    // rewrites data is never rolling, tested above)
    const kept = { ...current, steps: current.steps.map(({ destructive: _destructive, ...step }) => step) };
    const first = computeFlags(kept, undefined, Overrides.parse({ first: true, because: 'The first release with manifests.' }));
    expect(first.problems).toEqual([]);
    expect(first.update).toMatchObject({ frontendRefresh: 'none', fromAtLeast: '0.9.0', rolling: true });
    expect(computeFlags(current, undefined, Overrides.parse({ first: true })).problems).toEqual([expect.stringContaining('first without because')]);
  });

  it('are not rolling when the version before can\'t read the data this one leaves, and a reads-both loosening needs a reason', () => {
    const newer = computeFlags({ ...current, schema: { ...current.schema, epoch: 3, minReader: 3 } }, before((s) => ({ ...s, schema: { ...s.schema, epoch: 2 } })), Overrides.parse({}), { nodeRange: '>=22.21' });
    expect(newer.update.rolling).toBe(false);
    expect(newer.update.rollingWhy).toMatch(/needs a reader of generation 3; the version before reads 2/);
    const unreviewed = computeFlags(current, before((s) => ({ ...s, steps: s.steps.filter((step) => step.id !== 'link.legacy-instances') })), Overrides.parse({ readsBoth: { 'link.legacy-instances': 'It reads both.' } }), { nodeRange: '>=22.21' });
    expect(unreviewed.problems).toEqual([expect.stringContaining('without because')]);
    expect(unreviewed.update.rolling).toBe(false);
    // a step at a new revision runs again everywhere: a rewrite like a new step
    const rerun = computeFlags(current, before((s) => ({ ...s, steps: s.steps.map((step) => (step.id === 'link.legacy-instances' ? { ...step, rev: 0 } : step)) })), Overrides.parse({}), { nodeRange: '>=22.21' });
    expect(rerun.update.migrations.map((m) => m.id)).toEqual(['link.legacy-instances']);
    // a required reload notes the windows from before the handshake
    const required = computeFlags(current, before((s) => ({ ...s, api: { ...s.api, epoch: -1 } })), Overrides.parse({}), { nodeRange: '>=22.21' });
    expect(required.notes).toEqual([expect.stringContaining('windows from before the version handshake')]);
  });
});

describe('notes, the manifest and the channel index', () => {
  it('read notes from markdown, in customer words', () => {
    const notes = readNotes('0.9.0', '# Faster search\n\nSearch finds things faster.\nAnd more.\n\n## New\n- Share a folder.\n\n## Fixed\n* Voice input keeps going.\n');
    expect(notes).toEqual({ title: 'Faster search', summary: 'Search finds things faster. And more.', items: [{ kind: 'new', text: 'Share a folder.' }, { kind: 'fixed', text: 'Voice input keeps going.' }], url: 'https://fnloom.com/releases/0.9.0/' });
    expect(readNotes('0.9.0', undefined).title).toBe('fnloom 0.9.0');
  });

  it('add a release to the channel index, newest last, replacing one of the same version', () => {
    const { update } = computeFlags(current, before(), Overrides.parse({}), { nodeRange: '>=22.21', fromAtLeast: '0.8.2' });
    const manifest = ReleaseManifest.parse({ format: 1, product: 'fnloom', version: '0.9.0', channel: 'stable', date: '2026-12-20T00:00:00Z', keyId: 'k', notes: { title: 'Nine' }, update });
    const first = nextIndex(undefined, manifest, 'now');
    expect(first).toMatchObject({ latest: '0.9.0', versions: [{ version: '0.9.0', rolling: true, destructive: false, actions: 0, title: 'Nine' }] });
    const older = ReleaseManifest.parse({ ...manifest, version: '0.8.9', notes: { title: 'Eight' } });
    const second = nextIndex(first, older, 'later');
    expect(second.versions.map((v) => v.version)).toEqual(['0.8.9', '0.9.0']);
    expect(second.latest).toBe('0.9.0');
    expect(nextIndex(second, manifest, 'again').versions).toHaveLength(2);
  });
});

describe('signatures', () => {
  it('verify only for their bytes and key', () => {
    const pair = newKeyPair();
    const other = newKeyPair();
    const bytes = new TextEncoder().encode('{"version":"0.9.0"}');
    const signature = signBytes(bytes, pair.privateKey);
    expect(verifyBytes(bytes, signature, pair.publicKey)).toBe(true);
    expect(verifyBytes(new TextEncoder().encode('{"version":"0.9.1"}'), signature, pair.publicKey)).toBe(false);
    expect(verifyBytes(bytes, signature, other.publicKey)).toBe(false);
    expect(verifyBytes(bytes, 'not a signature', pair.publicKey)).toBe(false);
  });

  it('a release is checked against the keys hubs trust: the right key, the named key, a signature at all', () => {
    const dir = mkdtempSync(join(tmpdir(), 'trusted-'));
    try {
      const pair = newKeyPair();
      const other = newKeyPair();
      const keys = [{ keyId: 'throwaway', publicKey: pair.publicKey }, { keyId: 'second', publicKey: other.publicKey }];
      const manifest = join(dir, 'manifest.json');
      writeFileSync(manifest, JSON.stringify({ version: '1.0.0', keyId: 'throwaway' }));
      expect(untrusted(manifest, keys)).toMatch(/no signature/);
      signFile(manifest, pair.privateKey);
      expect(untrusted(manifest, keys)).toBeUndefined();
      // signed by a trusted key, but not the one it names
      signFile(manifest, other.privateKey);
      expect(untrusted(manifest, keys)).toMatch(/wrong/);
      const index = join(dir, 'stable.json');
      writeFileSync(index, JSON.stringify({ latest: '1.0.0' }));
      signFile(index, other.privateKey);
      expect(untrusted(index, keys)).toBeUndefined();
      signFile(index, newKeyPair().privateKey);
      expect(untrusted(index, keys)).toMatch(/no key hubs trust/);
      // the real list: a throwaway key is never one of them
      expect(untrusted(index)).toMatch(/no key hubs trust/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('release safety', () => {
  it('never writes a private key inside a repository', () => {
    expect(repositoryOf(fileURLToPath(new URL('.', import.meta.url)))).toBeDefined();
    expect(repositoryOf(tmpdir())).toBeUndefined();
  });

  it('builds no manifest without the packed release', () => {
    expect(() => buildManifest(join(tmpdir(), `no-release-${String(Date.now())}`))).toThrow(/pack the release first/);
  });

  it('compares against the real 0.8.2 snapshot', () => {
    const real = previousSnapshot('0.9.0');
    expect(real?.version).toBe('0.8.2');
    expect(real?.schema.tables['runs']?.columns['host']).toBeUndefined();
    expect(real?.steps).toEqual([]);
  });
});
