/**
 * Source kinds systems offer: offered while the system's edition is on, listed page by page over the link with the
 * source's fresh token, reads inline or by content ref within the hub's limits, the wizard's tree of choices, a token
 * that can't be had or a system that says so turning into `ConnectionNeeded`, and watches.
 */
import { ApiError } from '@ayepi/core';
import { ActorId, ConnectionNeeded, ContextGroupId, DEFAULT_SOURCE_RULES, mintId, SourceDecide, SystemName, type ContextSourceRecord, type Manifest, type ProviderToken, type SourceKindDecl } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { SystemConnection } from '../link/index.ts';
import { memoryLog } from '../testing.ts';
import { SourceKinds, TooLarge } from './kinds.ts';
import { SystemSourceKinds } from './system-kinds.ts';

/** A text matching a pattern, for a matcher inside an object. */
const matching = (pattern: RegExp): unknown => expect.stringMatching(pattern);

const DRIVE = SystemName.parse('drive-files');
const ADA = ActorId.parse('act_ada');
const SOURCE = mintId('contextSource');
const DECL: SourceKindDecl = {
  label: 'Drive', about: 'A folder.', schedules: ['manual', 'live'], connect: { provider: 'google', scopes: ['drive.readonly'] },
  location: [{ name: 'folder', label: 'Folder', pick: true, required: true }],
};
const TOKEN: ProviderToken = { token: 'at-1', provider: 'google', account: 'ada@example.com' };

type Handler = (body: Record<string, unknown>) => unknown;

/** A system link that answers from handlers, recording each call. */
function fakeLink(handlers: Record<string, Handler>) {
  const calls: Array<{ name: string; body: Record<string, unknown> }> = [];
  const link = {
    peer: {
      call: (name: string, body: Record<string, unknown>) => {
        calls.push({ name, body });
        const handler = handlers[name];
        if (handler === undefined) return Promise.reject(new Error(`no ${name}`));
        try { return Promise.resolve(handler(body)); } catch (error) { return Promise.reject(error instanceof Error ? error : new Error(String(error))); }
      },
    },
  };
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- only `peer.call` is used by the code under test
  return { link: link as unknown as SystemConnection, calls };
}

function source(over: Partial<ContextSourceRecord> = {}): ContextSourceRecord {
  return {
    id: SOURCE, name: 'Docs', group: ContextGroupId.parse('docs'), owner: ADA, kind: 'google-drive', location: { folder: 'f1' }, connection: 'con_1',
    schedule: { mode: 'manual' }, rules: DEFAULT_SOURCE_RULES, decide: SourceDecide.parse({}), personalData: 'hold', state: 'idle', version: 0,
    createdBy: ADA, createdAt: 0, updatedAt: 0, ...over,
  };
}

const input = { read: () => Promise.resolve(new Uint8Array()), maxBytes: 1000, maxTotalBytes: 1500 };

async function kindsWith(handlers: Record<string, Handler>, options: { has?: boolean; token?: () => Promise<ProviderToken> } = {}) {
  const { link, calls } = fakeLink(handlers);
  const manifest: Pick<Manifest, 'sources' | 'capability'> = { sources: { 'google-drive': DECL }, capability: 'context.sources' };
  const systems = new SystemSourceKinds({
    systems: () => Promise.resolve([{ name: DRIVE, manifest }]), link: () => link, token: options.token ?? (() => Promise.resolve(TOKEN)),
    has: () => options.has ?? true, log: memoryLog().log, maxChunk: 4,
  });
  await systems.refresh();
  const kinds = new SourceKinds();
  kinds.useSystems(systems);
  return { kinds, systems, calls };
}

describe('source kinds systems offer', () => {
  it('is offered like a built-in kind, with its sign-in and location, only while the system\'s edition is on', async () => {
    const { kinds } = await kindsWith({});
    expect(kinds.list(['zip', 'google-drive', 'dropbox'])).toEqual([
      expect.objectContaining({ kind: 'zip', available: true }),
      expect.objectContaining({ kind: 'google-drive', available: true, system: DRIVE, listing: 'hub', connect: DECL.connect, location: DECL.location, schedules: ['manual', 'live'] }),
      expect.objectContaining({ kind: 'dropbox', available: false }),
    ]);
    const locked = await kindsWith({}, { has: false });
    expect(locked.kinds.get('google-drive')).toBeUndefined();
    expect(locked.kinds.list(['google-drive'])[0]).toMatchObject({ available: false, unavailable: matching(/later build/) });
  });

  it('lists page by page with the source\'s token, and keeps the incremental flag and the cursor', async () => {
    const { kinds, calls } = await kindsWith({
      sourceList: (body) => (body['page'] === undefined
        ? { files: [{ path: 'a.md', size: 1 }], next: 'p2', incremental: true }
        : { files: [{ path: 'gone.md', size: 0, gone: true }], cursor: 'c2' }),
    });
    const session = await kinds.get('google-drive')?.open?.(source({ cursor: 'c1' }), input, AbortSignal.timeout(5000));
    if (session === undefined) throw new Error('no session');
    const pages = [];
    for await (const page of session.list(AbortSignal.timeout(5000))) pages.push(page);
    expect(pages).toEqual([{ files: [{ path: 'a.md', size: 1 }] }, { files: [{ path: 'gone.md', size: 0, gone: true }], cursor: 'c2' }]);
    expect(session.incremental).toBe(true);
    expect(calls.map((call) => call.body)).toEqual([
      { kind: 'google-drive', source: { id: SOURCE, location: { folder: 'f1' }, cursor: 'c1' }, connection: TOKEN },
      { kind: 'google-drive', source: { id: SOURCE, location: { folder: 'f1' }, cursor: 'c1' }, connection: TOKEN, page: 'p2' },
    ]);
  });

  it('reads at the cursor the listing ended on, not the last sync’s', async () => {
    const { kinds, calls } = await kindsWith({
      sourceList: () => ({ files: [{ path: 'a.md', size: 2 }], cursor: 'commit-new' }),
      sourceRead: () => ({ mime: 'text/plain', bytes: { inline: Buffer.from('hi').toString('base64') } }),
    });
    const session = await kinds.get('google-drive')?.open?.(source({ cursor: 'commit-old' }), input, AbortSignal.timeout(5000));
    if (session === undefined) throw new Error('no session');
    await session.read({ path: 'a.md' }, AbortSignal.timeout(5000));
    expect(calls.at(-1)?.body).not.toHaveProperty('listedAt');
    for await (const page of session.list(AbortSignal.timeout(5000))) expect(page.cursor).toBe('commit-new');
    await session.read({ path: 'a.md' }, AbortSignal.timeout(5000));
    expect(calls.at(-1)?.body).toMatchObject({ listedAt: 'commit-new', source: { cursor: 'commit-old' } });
  });

  it('reads inline and by content ref, within the file and sync limits', async () => {
    const bytes = Buffer.from('0123456789');
    const { kinds, calls } = await kindsWith({
      sourceRead: (body) => {
        const path = z.object({ path: z.string() }).parse(body['file']).path;
        if (path === 'small.txt') return { mime: 'text/plain', bytes: { inline: Buffer.from('hi').toString('base64') } };
        if (path === 'huge.bin') return { mime: 'application/octet-stream', bytes: { ref: { hash: 'f'.repeat(64), size: 5000, mime: 'application/octet-stream' } } };
        return { mime: 'text/plain', bytes: { ref: { hash: 'a'.repeat(64), size: 900, mime: 'text/plain' } } };
      },
      content: (body) => {
        const offset = Number(body['offset']);
        return { chunk: Buffer.alloc(Math.min(Number(body['length']), 900 - offset), bytes[0]).toString('base64') };
      },
    });
    const session = await kinds.get('google-drive')?.open?.(source(), input, AbortSignal.timeout(5000));
    if (session === undefined) throw new Error('no session');
    expect(await session.read({ path: 'small.txt' }, AbortSignal.timeout(5000))).toEqual({ bytes: new Uint8Array(Buffer.from('hi')), mime: 'text/plain' });
    expect(calls[0]?.body).toMatchObject({ maxBytes: 1000, maxTotalBytes: 1500 });
    expect((await session.read({ path: 'big.txt' }, AbortSignal.timeout(5000))).bytes).toHaveLength(900);
    expect(calls.filter((call) => call.name === 'content').length).toBeGreaterThan(1);
    await expect(session.read({ path: 'huge.bin' }, AbortSignal.timeout(5000))).rejects.toBeInstanceOf(TooLarge);
    // 902 bytes read of 1500: another 900 would pass the sync's total
    await expect(session.read({ path: 'big.txt' }, AbortSignal.timeout(5000))).rejects.toThrow(/one sync/);
  });

  it('refuses a chunk larger than it asked for', async () => {
    const { kinds } = await kindsWith({
      sourceRead: () => ({ mime: 'text/plain', bytes: { ref: { hash: 'a'.repeat(64), size: 900, mime: 'text/plain' } } }),
      // the whole file at once, though the hub asks for 4 bytes at a time
      content: (body) => ({ chunk: Buffer.alloc(900 - Number(body['offset']), 1).toString('base64') }),
    });
    const session = await kinds.get('google-drive')?.open?.(source(), input, AbortSignal.timeout(5000));
    if (session === undefined) throw new Error('no session');
    await expect(session.read({ path: 'big.txt' }, AbortSignal.timeout(5000))).rejects.toThrow(/more of the file than was asked for/);
  });

  it('turns a missing sign-in, a refused token or the system\'s CONNECTION_NEEDED into ConnectionNeeded', async () => {
    const refused = await kindsWith({}, { token: () => Promise.reject(new ConnectionNeeded('Sign in again.')) });
    await expect(refused.kinds.get('google-drive')?.open?.(source(), input, AbortSignal.timeout(5000))).rejects.toBeInstanceOf(ConnectionNeeded);
    const fine = await kindsWith({ sourceList: () => { throw new ApiError(401, 'CONNECTION_NEEDED', 'Drive refused the token.'); } });
    const { connection: _connection, ...signedOut } = source();
    await expect(fine.kinds.get('google-drive')?.open?.(signedOut, input, AbortSignal.timeout(5000))).rejects.toBeInstanceOf(ConnectionNeeded);
    const session = await fine.kinds.get('google-drive')?.open?.(source(), input, AbortSignal.timeout(5000));
    if (session === undefined) throw new Error('no session');
    const listing = (async () => { for await (const page of session.list(AbortSignal.timeout(5000))) expect(page).toBeDefined(); })();
    await expect(listing).rejects.toBeInstanceOf(ConnectionNeeded);
  });

  it('offers a folder tree for a pick field only', async () => {
    const { systems, calls } = await kindsWith({ sourceChoices: (body) => ({ options: body['parent'] === undefined ? [{ value: 'f1', label: 'Docs', more: true }] : [{ value: 'f2', label: 'Policies' }] }) });
    expect(await systems.choices('google-drive', 'folder', {}, TOKEN)).toEqual([{ value: 'f1', label: 'Docs', more: true }]);
    expect(await systems.choices('google-drive', 'folder', {}, TOKEN, 'f1')).toEqual([{ value: 'f2', label: 'Policies' }]);
    expect(calls[1]?.body).toMatchObject({ parent: 'f1', connection: TOKEN });
    await expect(systems.choices('google-drive', 'branch', {}, TOKEN)).rejects.toThrow(/no choices for branch/);
    await expect(systems.choices('dropbox', 'folder', {}, TOKEN)).rejects.toThrow(/no system offers dropbox/);
  });

  it('watches through the system: its changes and token asks only for sources it watches', async () => {
    const { kinds, systems, calls } = await kindsWith({ sourceWatch: () => undefined });
    let changed = 0;
    const stop = kinds.get('google-drive')?.watch?.(source(), () => { changed += 1; });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(calls.at(-1)).toMatchObject({ name: 'sourceWatch', body: { on: true, connection: TOKEN } });
    expect(systems.changed(DRIVE, SOURCE)).toBe(true);
    expect(systems.changed(SystemName.parse('other'), SOURCE)).toBe(false);
    expect(changed).toBe(1);
    expect(await systems.watchToken(DRIVE, source())).toEqual(TOKEN);
    stop?.();
    expect(calls.at(-1)).toMatchObject({ name: 'sourceWatch', body: { on: false } });
    expect(systems.changed(DRIVE, SOURCE)).toBe(false);
    await expect(systems.watchToken(DRIVE, source())).rejects.toThrow(/isn't watching/);
  });
});
