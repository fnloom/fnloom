/**
 * Installing a system an extension package carries: by its name, only while its capability is on; its folder is never
 * taken as a plain path; every other source passes as given.
 */
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SystemName } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { extensionSystems } from '../extensions/systems.ts';
import { installSource } from './admin-ops.ts';

const root = mkdtempSync(join(tmpdir(), 'carried-'));
const dir = join(root, 'systems', 'drive-files');
mkdirSync(join(dir, 'server'), { recursive: true });
extensionSystems.add([{ name: SystemName.parse('drive-files'), dir, capability: 'context.sources' }]);

describe('installing a carried system', () => {
  it('installs it by name while its capability is on, and refuses it otherwise', async () => {
    const on = { capabilities: { has: () => true } };
    expect(await installSource(on, { carried: SystemName.parse('drive-files') })).toEqual({ path: dir });
    await expect(installSource({ capabilities: { has: () => false } }, { carried: SystemName.parse('drive-files') })).rejects.toMatchObject({ status: 403, code: 'EDITION_NEEDED' });
    // a hub that can't say what it has: refused, never let through
    await expect(installSource({}, { carried: SystemName.parse('drive-files') })).rejects.toMatchObject({ status: 403, code: 'EDITION_NEEDED' });
    await expect(installSource(on, { carried: SystemName.parse('nothing-here') })).rejects.toMatchObject({ status: 404, code: 'NOT_CARRIED' });
  });

  it('never takes a carried system\'s folder (or anything in it) as a plain path; other sources pass', async () => {
    const on = { capabilities: { has: () => true } };
    for (const path of [dir, join(dir, 'server'), join(dir, '..', 'drive-files')]) {
      await expect(installSource(on, { path })).rejects.toMatchObject({ status: 403, code: 'CARRIED_BY_PATH' });
    }
    expect(await installSource(on, { path: join(root, 'elsewhere') })).toEqual({ path: join(root, 'elsewhere') });
    expect(await installSource(on, { package: '@acme/notes', version: '1.0.0' })).toEqual({ package: '@acme/notes', version: '1.0.0' });
  });
});
