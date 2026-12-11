/**
 * The config page's checks: folders listed by name with hidden ones and files left out, the top of the picker (home
 * and `/`, or the drives on Windows), a relative path refused rather than resolved, a missing or unreadable folder
 * said in words, a folder's access checked; and the command limits a config sets over the machine's.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { checkFolder, commandLimitsOf, listFolders, type FolderProbe } from './config-checks.ts';

const base = mkdtempSync(join(tmpdir(), 'fs-config-checks-'));
mkdirSync(join(base, 'notes'));
mkdirSync(join(base, 'Projects'));
mkdirSync(join(base, '.git'));
writeFileSync(join(base, 'readme.md'), 'hi');
afterAll(() => { rmSync(base, { recursive: true, force: true }); });

const posix: FolderProbe = { platform: 'linux', home: '/home/ada', hasDrive: () => Promise.resolve(false) };
const windows: FolderProbe = { platform: 'win32', home: 'C:\\Users\\ada', hasDrive: (root) => Promise.resolve(root === 'C:\\' || root === 'E:\\') };
const here: FolderProbe = { platform: process.platform, home: base, hasDrive: () => Promise.resolve(true) };

describe('the folder picker’s listing', () => {
  it('starts from the home folder and / (or the drives on Windows)', async () => {
    expect(await listFolders(null, posix)).toEqual({ path: null, parent: null, folders: [{ name: 'Home', path: '/home/ada' }, { name: '/', path: '/' }] });
    expect((await listFolders(null, windows)).folders).toEqual([{ name: 'Home', path: 'C:\\Users\\ada' }, { name: 'C:', path: 'C:\\' }, { name: 'E:', path: 'E:\\' }]);
  });

  it('lists a folder’s folders by name, without files or hidden ones, with the folder above it', async () => {
    const listed = await listFolders(base, here);
    expect(listed.path).toBe(base);
    expect(listed.folders.map((folder) => folder.name)).toEqual(['notes', 'Projects']);
    expect(listed.folders[0]?.path).toBe(join(base, 'notes'));
    expect(listed.parent).not.toBeNull();
  });

  it('never resolves a relative path, and says why a folder couldn’t be listed', async () => {
    const relative = await listFolders('test', here);
    expect(relative.path).toBeNull();
    expect(relative.problem).toContain('isn’t a full path');
    expect(await listFolders(join(base, 'gone'), here)).toMatchObject({ path: join(base, 'gone'), folders: [], problem: 'There is no folder here any more.' });
  });
});

describe('checking a folder', () => {
  it('says whether a path is a folder fs can read and write in', async () => {
    expect(await checkFolder(base, here)).toEqual({ exists: true, folder: true, writable: true });
    expect(await checkFolder(join(base, 'readme.md'), here)).toEqual({ exists: true, folder: false, writable: false });
    expect(await checkFolder(join(base, 'gone'), here)).toEqual({ exists: false, folder: false, writable: false });
  });

  it('refuses a relative path instead of resolving it in fs’s own folder', async () => {
    expect(await checkFolder('test', here)).toEqual({ exists: false, folder: false, writable: false, note: 'That isn’t a full path.' });
    expect(await checkFolder('/home/ada', windows)).toMatchObject({ exists: false, note: 'That isn’t a full path.' });
  });
});

describe('command limits', () => {
  it('takes the config’s over the machine’s, never a default past the longest', () => {
    const machine = { timeout: 120_000, maxTimeout: 600_000 };
    expect(commandLimitsOf({}, machine)).toEqual(machine);
    expect(commandLimitsOf({ commands: { timeout: 30_000 } }, machine)).toEqual({ timeout: 30_000, maxTimeout: 600_000 });
    expect(commandLimitsOf({ commands: { maxTimeout: 60_000 } }, machine)).toEqual({ timeout: 60_000, maxTimeout: 60_000 });
    expect(commandLimitsOf({ commands: { timeout: 300_000, maxTimeout: 1_800_000 } }, machine)).toEqual({ timeout: 300_000, maxTimeout: 1_800_000 });
  });
});
