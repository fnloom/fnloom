/**
 * The word to the admins about missing Chinese, Japanese and Korean fonts: only on Linux and only when really missing,
 * naming that Linux's package, once, and again after they were there in between.
 */
import type { AdminNotice } from '@fnloom/core';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installWords, MissingFonts, type FontMachine } from './missing-fonts.ts';

let folder = '';
beforeEach(() => { folder = mkdtempSync(join(tmpdir(), 'artifacts-fonts-')); });
afterEach(() => { rmSync(folder, { recursive: true, force: true }); });

function machine(missing: string[], platform: NodeJS.Platform = 'linux', osRelease = 'NAME="Ubuntu"\nID=ubuntu\nID_LIKE=debian\n'): FontMachine {
  return { platform, osRelease: () => osRelease, undrawable: () => Promise.resolve(missing) };
}

describe('missing Chinese, Japanese and Korean fonts', () => {
  it('names the package of the Linux it runs on, or the usual ones', () => {
    expect(installWords('ID=debian\nVERSION_ID="13"')).toContain('apt-get install fonts-noto-cjk');
    expect(installWords('ID="rocky"\nID_LIKE="rhel centos fedora"')).toContain('dnf install google-noto-sans-cjk-fonts');
    expect(installWords('ID=alpine')).toContain('apk add font-noto-cjk');
    expect(installWords('ID=other')).toMatch(/fonts-noto-cjk on Debian.*font-noto-cjk on Alpine/);
  });

  it('tells the admins once, and again only after the fonts were there', async () => {
    const notices: AdminNotice[] = [];
    const tell = (of: FontMachine): Promise<void> => new MissingFonts(join(folder, 'told'), of).tell((notice) => { notices.push(notice); return Promise.resolve(); });
    await tell(machine(['Japanese', 'Korean']));
    expect(notices).toHaveLength(1);
    expect(notices[0]?.body).toContain('no font for: Japanese, Korean.');
    expect(notices[0]?.body).toContain('Then restart the hub.');
    await tell(machine(['Japanese', 'Korean']));
    expect(notices).toHaveLength(1);
    await tell(machine([]));
    await tell(machine(['Japanese', 'Korean']));
    expect(notices).toHaveLength(2);
  });

  it('tells them next time when they could not be told', async () => {
    const fonts = new MissingFonts(join(folder, 'told'), machine(['Korean']));
    await expect(fonts.tell(() => Promise.reject(new Error('no link')))).rejects.toThrow('no link');
    let told = 0;
    await fonts.tell(() => { told += 1; return Promise.resolve(); });
    expect(told).toBe(1);
  });

  it('says nothing where the fonts are, or off Linux', async () => {
    expect(await new MissingFonts(join(folder, 'told'), machine([])).advice()).toBeUndefined();
    expect(await new MissingFonts(join(folder, 'told'), machine(['Korean'], 'win32')).advice()).toBeUndefined();
    expect(await new MissingFonts(join(folder, 'told'), machine(['Korean'])).advice()).toContain('fonts-noto-cjk');
  });
});
