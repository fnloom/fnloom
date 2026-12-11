import { join, resolve, sep } from 'node:path';
import { LINK_PROTOCOL, MAX_MARKETPLACE_SCREENSHOT, PACKAGE_FORMAT, SystemName, type SystemPackageManifest } from '@fnloom/core';
import { readPackage, unzip } from '@fnloom/hub/package';
import { describe, expect, it } from 'vitest';
import { runCli } from './cli.ts';
import { checkListing, MARKETPLACE_MAX_PACKAGE } from './commands/publish.ts';
import { putFolder, testIo } from './testing.ts';

const WORK = resolve(sep, 'work');
const NOTES = join(WORK, 'notes');
const MANIFEST: SystemPackageManifest = {
  format: PACKAGE_FORMAT, name: SystemName.parse('notes'), version: '1.2.0', description: 'Keep notes and find them again.', protocol: LINK_PROTOCOL,
  server: { entry: 'server/main.ts', external: {} }, instances: 'one', runsOn: 'anywhere', title: 'Notes', categories: ['knowledge'], homepage: 'https://example.com/notes',
};

function ioWith(manifest: SystemPackageManifest, env: Record<string, string> = {}, answer?: (request: Request) => Response) {
  const io = testIo({ env });
  putFolder(io.memory, NOTES, { 'system.json': JSON.stringify(manifest), 'shared/index.ts': '// contract', 'server/main.ts': '// server', 'marketplace/README.md': '# Notes' });
  io.built.names = ['notes'];
  const requests: Request[] = [];
  const fetch: typeof globalThis.fetch = (input, init) => {
    const request = new Request(input, init);
    requests.push(request);
    return Promise.resolve(answer === undefined ? Response.json({ error: 'no' }, { status: 500 }) : answer(request));
  };
  return { io: { ...io, fetch }, requests };
}

describe('system publish', () => {
  it('checks the package as the marketplace will on a dry run, and sends nothing', async () => {
    const { io, requests } = ioWith(MANIFEST);
    expect(await runCli(['system', 'publish', 'notes', '--dry-run'], io)).toBe(0);
    expect(io.lines.at(-1)).toMatch(/notes 1\.2\.0 is ready to publish/);
    expect(requests).toEqual([]);
  });

  it('refuses a listing the marketplace would refuse', async () => {
    const { io } = ioWith({ ...MANIFEST, description: 'Notes.', categories: ['games'] });
    expect(await runCli(['system', 'publish', 'notes', '--dry-run'], io)).toBe(1);
    expect(io.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/description of at least 10/), expect.stringMatching(/"games" isn't a marketplace category/)]));
  });

  it('needs a publisher token', async () => {
    const { io, requests } = ioWith(MANIFEST);
    expect(await runCli(['system', 'publish', 'notes'], io)).toBe(1);
    expect(io.warnings.at(-1)).toMatch(/publisher token is needed/);
    expect(requests).toEqual([]);
  });

  it('sends the sealed zip with the token and says what the marketplace answered', async () => {
    const { io, requests } = ioWith(MANIFEST, { FNLOOM_MARKETPLACE_TOKEN: 'fmp_secret', FNLOOM_MARKETPLACE_SITE: 'https://market.example/' },
      () => Response.json({ name: 'notes', version: '1.2.0', status: 'listed', sha256: 'a'.repeat(64), problems: [] }));
    expect(await runCli(['system', 'publish', 'notes'], io)).toBe(0);
    expect(requests).toHaveLength(1);
    const sent = requests.at(0);
    if (sent === undefined) throw new Error('nothing was sent');
    expect(sent.url).toBe('https://market.example/api/publisher/packages');
    expect(sent.headers.get('authorization')).toBe('Bearer fmp_secret');
    expect(sent.headers.get('content-type')).toBe('application/zip');
    const checked = readPackage(unzip(new Uint8Array(await sent.arrayBuffer()), 1e6));
    expect(checked.manifest).toMatchObject({ name: 'notes', version: '1.2.0', title: 'Notes', categories: ['knowledge'] });
    expect(io.lines.at(-1)).toBe('published notes 1.2.0: listed');
  });

  it('takes --token only with a warning that it shows in the process list', async () => {
    const { io, requests } = ioWith(MANIFEST, {}, () => Response.json({ name: 'notes', version: '1.2.0', status: 'listed', sha256: 'a'.repeat(64), problems: [] }));
    expect(await runCli(['system', 'publish', 'notes', '--token', 'fmp_typed'], io)).toBe(0);
    expect(io.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/--token shows in the process list.*FNLOOM_MARKETPLACE_TOKEN/)]));
    expect(requests.at(0)?.headers.get('authorization')).toBe('Bearer fmp_typed');
  });

  it('says why the marketplace refused it', async () => {
    const { io } = ioWith(MANIFEST, { FNLOOM_MARKETPLACE_TOKEN: 'fmp_x' }, () => Response.json({ error: 'notes 1.2.0 is already published', problems: ['publish a newer version'] }, { status: 409 }));
    expect(await runCli(['system', 'publish', 'notes'], io)).toBe(1);
    expect(io.warnings).toEqual([expect.stringMatching(/refused it \(409\): notes 1\.2\.0 is already published/), 'problem: publish a newer version']);
  });
});

describe('the listing check', () => {
  it('refuses an oversized package and a missing or wrong icon, and notes what the listing lacks', () => {
    const { title: _title, categories: _categories, homepage: _homepage, ...rest } = MANIFEST;
    const bare: SystemPackageManifest = { ...rest, icon: 'marketplace/icon.gif' };
    const check = checkListing(bare, [{ path: 'marketplace/icon.gif', bytes: new Uint8Array(4) }], MARKETPLACE_MAX_PACKAGE + 1);
    expect(check.problems).toEqual([expect.stringMatching(/takes at most/), 'the icon must be a .png or .svg file']);
    // a title, categories, a homepage, marketplace/README.md and screenshots
    expect(check.notes).toHaveLength(5);
    expect(checkListing({ ...MANIFEST, icon: 'marketplace/icon.png' }, [], 10).problems).toEqual(['the icon marketplace/icon.png isn\'t in the package']);
  });

  it('refuses a screenshot outside marketplace/, missing, of another kind or too large', () => {
    const shots = (path: string) => ({ path, title: 'Config page' });
    const big = new Uint8Array(MAX_MARKETPLACE_SCREENSHOT + 1);
    const check = checkListing({ ...MANIFEST, screenshots: [shots('shot.png'), shots('marketplace/gone.png'), shots('marketplace/a.gif'), shots('marketplace/big.png'), shots('marketplace/ok.png')] },
      [{ path: 'shot.png', bytes: new Uint8Array(4) }, { path: 'marketplace/a.gif', bytes: new Uint8Array(4) }, { path: 'marketplace/big.png', bytes: big }, { path: 'marketplace/ok.png', bytes: new Uint8Array(4) }], 10);
    expect(check.problems).toEqual([
      'the screenshot shot.png must be in the marketplace/ folder',
      "the screenshot marketplace/gone.png isn't in the package",
      'the screenshot marketplace/a.gif must be a .png, .jpg or .webp file',
      expect.stringMatching(/marketplace\/big\.png must be 600 KB or smaller/),
    ]);
  });
});
