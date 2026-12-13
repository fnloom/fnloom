/**
 * Update versions and paths at their edges: prerelease tags of different lengths and kinds, stepping stones over no
 * versions, and settings renamed twice along a path (old → middle → new is old → new).
 */
import { describe, expect, it } from 'vitest';
import { combinePath, compareVersions, ReleaseManifest, steppingStonesOf, type ReleaseManifest as Manifest } from './updates.ts';

function manifest(version: string, update: Partial<Manifest['update']> = {}): Manifest {
  return ReleaseManifest.parse({
    format: 1, product: 'fnloom', version, channel: 'stable', date: '2026-12-20T17:00:00Z', keyId: 'fnloom-release-2026',
    notes: { title: `What's new in ${version}` },
    update: {
      fromAtLeast: '0.7.0', rolling: true, frontendRefresh: 'soft', apiEpoch: 7, apiAccepts: [6, 7],
      schema: { epoch: 15, readsFrom: 12, minReader: 14 }, systems: { protocol: { min: 1, max: 2 } }, runtime: { nodeRange: '>=22.21' },
      ...update,
    },
  });
}

describe('prerelease order', () => {
  it('puts a shorter tag before a longer one it begins', () => {
    expect(compareVersions('1.0.0-beta', '1.0.0-beta.1')).toBe(-1);
    expect(compareVersions('1.0.0-beta.1', '1.0.0-beta')).toBe(1);
  });

  it('puts numbers before words, and words in text order', () => {
    expect(compareVersions('1.0.0-1', '1.0.0-alpha')).toBe(-1);
    expect(compareVersions('1.0.0-alpha', '1.0.0-1')).toBe(1);
    expect(compareVersions('1.0.0-alpha', '1.0.0-beta')).toBe(-1);
    expect(compareVersions('1.0.0-rc.beta', '1.0.0-rc.alpha')).toBe(1);
    expect(compareVersions('1.0.0-rc.2', '1.0.0-rc.2')).toBe(0);
  });
});

describe('stepping stones', () => {
  it('are none over no versions', () => {
    expect(steppingStonesOf('0.9.0', [])).toEqual([]);
  });
});

describe('combinePath settings', () => {
  it('chains settings renamed over the path, and gathers every removed one', () => {
    const combined = combinePath({
      from: '0.8.0', to: '0.10.0',
      manifests: [
        manifest('0.9.0', { settings: { renamed: { 'chat.width': 'chat.size' }, removed: ['old.flag'] } }),
        manifest('0.10.0', { settings: { renamed: { 'chat.size': 'look.chatSize' }, removed: ['old.flag', 'beta.x'] } }),
      ],
    });
    expect(combined.settings).toEqual({ renamed: { 'chat.width': 'look.chatSize', 'chat.size': 'look.chatSize' }, removed: ['old.flag', 'beta.x'] });
  });
});
