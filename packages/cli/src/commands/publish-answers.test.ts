/**
 * `system publish` beyond the happy path: a folder that doesn't pack, a marketplace that can't be reached or answers
 * with no JSON, its notes on a published package, the real `fetch` when no seam is given, and an icon that is too big.
 */
import { join, resolve, sep } from 'node:path';
import { LINK_PROTOCOL, PACKAGE_FORMAT, SystemName, type SystemPackageManifest } from '@fnloom/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../cli.ts';
import { putFolder, testIo } from '../testing.ts';
import { checkListing } from './publish.ts';

const WORK = resolve(sep, 'work');
const NOTES = join(WORK, 'notes');
const MANIFEST: SystemPackageManifest = {
  format: PACKAGE_FORMAT, name: SystemName.parse('notes'), version: '1.2.0', description: 'Keep notes and find them again.', protocol: LINK_PROTOCOL,
  server: { entry: 'server/main.ts', external: {} }, instances: 'one', runsOn: 'anywhere', title: 'Notes', categories: ['knowledge'], homepage: 'https://example.com/notes',
};
const ENV = { FNLOOM_MARKETPLACE_TOKEN: 'fmp_x', FNLOOM_MARKETPLACE_SITE: 'https://market.example' };

/** Io with the notes folder; `fetch` is the marketplace (none: the global `fetch`). */
function ioWith(fetch?: typeof globalThis.fetch) {
  const io = testIo({ env: ENV });
  putFolder(io.memory, NOTES, { 'system.json': JSON.stringify(MANIFEST), 'shared/index.ts': '// contract', 'server/main.ts': '// server', 'marketplace/README.md': '# Notes' });
  io.built.names = ['notes'];
  return fetch === undefined ? io : { ...io, fetch };
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('system publish: the marketplace’s answers', () => {
  it('stops when the folder doesn’t pack', async () => {
    const io = testIo({ env: ENV });
    expect(await runCli(['system', 'publish', 'missing'], io)).toBe(1);
  });

  it('says when the marketplace can’t be reached', async () => {
    const io = ioWith(() => Promise.reject(new Error('connection refused')));
    expect(await runCli(['system', 'publish', 'notes'], io)).toBe(1);
    expect(io.warnings).toEqual(["couldn't reach the marketplace at https://market.example: connection refused"]);
  });

  it('says it was refused when the answer is not JSON', async () => {
    const io = ioWith(() => Promise.resolve(new Response('<html>bad gateway</html>', { status: 502 })));
    expect(await runCli(['system', 'publish', 'notes'], io)).toBe(1);
    expect(io.warnings).toEqual(['the marketplace refused it (502): ']);
  });

  it('passes on the marketplace’s notes on a published package, over the real fetch', async () => {
    const sent: string[] = [];
    vi.stubGlobal('fetch', (input: string) => {
      sent.push(input);
      return Promise.resolve(Response.json({ name: 'notes', version: '1.2.0', status: 'in review', problems: ['add a screenshot'] }));
    });
    const io = ioWith();
    expect(await runCli(['system', 'publish', 'notes', '--skip-typecheck'], io)).toBe(0);
    expect(sent).toEqual(['https://market.example/api/publisher/packages']);
    expect(io.lines.at(-1)).toBe('published notes 1.2.0: in review');
    expect(io.warnings).toEqual(['note from the marketplace: add a screenshot']);
  });
});

describe('the listing check: icons', () => {
  it('refuses an icon over 256 KB and takes one at the limit', () => {
    const manifest = { ...MANIFEST, icon: 'marketplace/icon.png' };
    expect(checkListing(manifest, [{ path: 'marketplace/icon.png', bytes: new Uint8Array(256 * 1024 + 1) }], 10).problems).toEqual(['the icon must be 256 KB or smaller']);
    expect(checkListing(manifest, [{ path: 'marketplace/icon.png', bytes: new Uint8Array(256 * 1024) }], 10).problems).toEqual([]);
  });
});
