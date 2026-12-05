/**
 * A system's source kinds over the real link runtime and the in-memory hub: the manifest carries them (and the
 * system's capability), listing and choices reach the implementation with the call's token, a large read goes by
 * content ref, `ConnectionNeeded` comes back as CONNECTION_NEEDED, and a watch reports changes and asks for tokens.
 */
import { CONNECTION_NEEDED, ConnectionNeeded, mintId, type ProviderToken, type SourceWatchRequest } from '@fnloom/core';
import { afterEach, describe, expect, it } from 'vitest';
import { system } from '../system.ts';
import type { SourceWatchCtx } from '../sources.ts';
import { serve, type RunningSystem } from './index.ts';
import { FakeHub } from './testing.ts';

const TOKEN: ProviderToken = { token: 'at-1', provider: 'google' };
const SOURCE = mintId('contextSource');

const drive = system('drive-files', { description: 'Files from a drive.', capability: 'context.sources' }).with({
  sources: {
    'google-drive': {
      label: 'Drive', about: 'A folder.', schedules: ['manual', 'live'], connect: { provider: 'google', scopes: ['drive.readonly'] },
      location: [{ name: 'folder', label: 'Folder', pick: true }],
    },
  },
});

describe('source kinds a system offers', () => {
  let running: RunningSystem<'drive-files'> | undefined;
  afterEach(async () => { await running?.stop(); running = undefined; });

  it('serves listing, reads, choices and watches, and says when the person must sign in again', async () => {
    const seen: unknown[] = [];
    let watching: { request: SourceWatchRequest; ctx: SourceWatchCtx } | undefined;
    const big = new Uint8Array(300 * 1024).fill(7);
    const impl = drive.implement({
      sources: {
        'google-drive': {
          list: (request) => {
            seen.push(request.connection);
            if (request.connection?.token === 'refused') throw new ConnectionNeeded('Drive refused the token.');
            return Promise.resolve(request.page === undefined ? { files: [{ path: 'a.md', size: 2 }], next: 'p2' } : { files: [{ path: 'gone.md', size: 0, gone: true }], cursor: 'c1', incremental: true });
          },
          read: (request) => Promise.resolve(request.file.path === 'big.bin' ? { bytes: big } : { bytes: new TextEncoder().encode('hi'), mime: 'text/plain' }),
          choices: (request) => Promise.resolve(request.parent === undefined ? [{ value: 'f1', label: 'Docs', more: true }] : [{ value: 'f2', label: 'Policies' }]),
          watch: (request, ctx) => { watching = { request, ctx }; return () => { watching = undefined; }; },
        },
      },
    });
    const hub = new FakeHub();
    running = await serve(drive, impl, { hub: 'ws://hub.test/link', state: 'unused', version: '1.0.0' }, hub.host());
    await running.ready();

    expect(hub.manifests[0]).toMatchObject({ capability: 'context.sources', sources: { 'google-drive': { label: 'Drive', connect: { provider: 'google' } } } });
    const call = { kind: 'google-drive' as const, source: { id: SOURCE, location: { folder: 'f1' } }, connection: TOKEN };
    expect(await hub.sourceList(call)).toEqual({ files: [{ path: 'a.md', size: 2 }], next: 'p2' });
    expect(await hub.sourceList({ ...call, page: 'p2' })).toEqual({ files: [{ path: 'gone.md', size: 0, gone: true }], cursor: 'c1', incremental: true });
    expect(seen[0]).toEqual(TOKEN);
    await expect(hub.sourceList({ ...call, connection: { ...TOKEN, token: 'refused' } })).rejects.toMatchObject({ code: CONNECTION_NEEDED });

    expect(await hub.sourceRead({ ...call, file: { path: 'a.md' }, maxBytes: 1000 })).toEqual({ bytes: new TextEncoder().encode('hi'), mime: 'text/plain' });
    const read = await hub.sourceRead({ ...call, file: { path: 'big.bin' }, maxBytes: 1_000_000 });
    expect(read.bytes).toHaveLength(big.length);
    expect(read.mime).toBe('application/octet-stream');

    expect(await hub.sourceChoices({ kind: 'google-drive', field: 'folder', location: {}, connection: TOKEN })).toEqual({ options: [{ value: 'f1', label: 'Docs', more: true }] });
    expect(await hub.sourceChoices({ kind: 'google-drive', field: 'folder', location: {}, parent: 'f1' })).toEqual({ options: [{ value: 'f2', label: 'Policies' }] });
    await expect(hub.sourceList({ ...call, kind: 'dropbox' })).rejects.toMatchObject({ status: 404 });

    await hub.sourceWatch({ ...call, on: true });
    expect(watching?.request.source.id).toBe(SOURCE);
    watching?.ctx.changed();
    await expect.poll(() => hub.sourcesChanged).toEqual([{ source: SOURCE }]);
    await expect(watching?.ctx.token()).rejects.toBeInstanceOf(ConnectionNeeded);
    hub.sourceToken = TOKEN;
    expect(await watching?.ctx.token()).toEqual(TOKEN);
    await hub.sourceWatch({ ...call, on: false });
    expect(watching).toBeUndefined();
  });
});
