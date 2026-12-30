/**
 * `harness reset-password`: which data folder and person it asks the hub's reset for, a made password printed or a
 * typed one read from stdin (never printed), the hub's answer in words, and a refusal as exit 1. The last test runs the
 * real reset (`@fnloom/hub/reset-password`, as the binary's io does) on a data folder; the hub's own tests
 * (`boot/reset-password.test.ts`) set passwords in real ones.
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resetPasswordFrom } from '@fnloom/hub/reset-password';
import { tmpdir } from 'node:os';
import { runCli } from '../cli.ts';
import type { ResetPasswordOptions } from '../command.ts';
import { testIo } from '../testing.ts';

const DONE = { email: 'admin@fnloom.local', name: 'admin', owner: true, signedOut: 2, disabled: false, made: false, savedAdmin: true };

describe('harness reset-password', () => {
  it('makes a password for the owner of the data folder and prints it', async () => {
    const io = testIo({ env: { FNLOOM_DATA: 'hub-data' }, reset: () => ({ exit: 0, result: DONE }) });
    expect(await runCli(['reset-password'], io)).toBe(0);
    expect(io.resets).toHaveLength(1);
    const [asked] = io.resets;
    expect(asked?.data).toBe(resolve(sep, 'work', 'hub-data'));
    expect(asked?.email).toBeUndefined();
    expect(asked?.password).toMatch(/^[\w-]{20}$/);
    expect(io.lines).toEqual([
      'Set a new password for admin (admin@fnloom.local), the hub’s owner.',
      `  Password:  ${asked?.password ?? ''}`,
      '  Signed out: 2 devices',
      `  Saved in ${join(resolve(sep, 'work', 'hub-data'), 'admin.json')}, so the hub commands keep signing in.`,
    ]);
  });

  it('reads a typed password from stdin, for the person --email names, and never prints it', async () => {
    const io = testIo({ stdin: ['', '  my own password  '], reset: () => ({ exit: 0, result: { ...DONE, email: 'bo@example.com', name: 'Bo', owner: false, signedOut: 0, disabled: true, made: true, savedAdmin: false } }) });
    expect(await runCli(['reset-password', '--email', 'bo@example.com', '--data', '/srv/fnloom', '--password', '-'], io)).toBe(0);
    expect(io.resets).toEqual([{ data: resolve('/work', '/srv/fnloom'), email: 'bo@example.com', password: 'my own password' }]);
    expect(io.lines).toEqual(['Made a password for Bo (bo@example.com).', '  Signed out: no devices were signed in']);
    expect(io.warnings).toEqual(['This account is turned off: the password works once an admin turns it back on.']);
  });

  it('says why when the hub refuses, and refuses a password on the command line or an empty stdin', async () => {
    const refused = testIo({ reset: () => ({ exit: 1, result: { refused: 'No one on this hub signs in as x@example.com.' } }) });
    expect(await runCli(['reset-password', '--email', 'x@example.com'], refused)).toBe(1);
    expect(refused.warnings).toEqual(['No one on this hub signs in as x@example.com.']);

    const typed = testIo();
    expect(await runCli(['reset-password', '--password', 'hunter22'], typed)).toBe(2);
    expect(typed.resets).toEqual([]);
    expect(typed.warnings[0]).toContain('--password -');

    const empty = testIo({ stdin: [] });
    expect(await runCli(['reset-password', '--password', '-'], empty)).toBe(1);
    expect(empty.resets).toEqual([]);
  });

  it('asks the real reset on the data folder given, which finds no hub in an empty one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fnloom-reset-'));
    try {
      // as the binary's io does it (`io.ts`), on this data folder
      const io = { ...testIo(), resetPassword: ({ data, ...input }: ResetPasswordOptions) => resetPasswordFrom({ FNLOOM_DATA: data, FNLOOM_PASSWORD_COST: '10', FNLOOM_EXTENSIONS: '' }, input) };
      expect(await runCli(['reset-password', '--data', dir], io)).toBe(1);
      expect(io.warnings).toEqual([`There is no hub in ${dir} (no ${dir}/hub.sqlite). Point --data at the hub's data folder.`]);
      expect(existsSync(join(dir, 'hub.sqlite'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
