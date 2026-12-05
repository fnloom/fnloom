import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { folderRanges, rememberHello, sourceOf, systemFacts } from './system-facts.ts';

describe("a system's facts for the check", () => {
  it('names where a system came from', () => {
    expect(sourceOf(undefined, true)).toBe('bundled');
    expect(sourceOf(undefined, false)).toBe('paired-remote');
    expect(sourceOf({ path: '/x' }, false)).toBe('custom-path');
    expect(sourceOf({ package: '@fnloom/system-shop', version: '1.0.0' }, false)).toBe('marketplace');
    expect(sourceOf({ package: 'my-shop', version: '1.0.0' }, false)).toBe('custom-package');
  });

  it("reads its folder's ranges, its last hello and the hub fns it called", () => {
    const dir = mkdtempSync(join(tmpdir(), 'fnloom-facts-'));
    writeFileSync(join(dir, 'system.json'), JSON.stringify({ name: 'shop', hub: '>=0.9 <0.11', server: { node: '>=22' } }));
    expect(folderRanges(dir)).toEqual({ hub: '>=0.9 <0.11', node: '>=22' });
    expect(folderRanges(join(dir, 'none'))).toEqual({});
    rememberHello('shop', { protocol: 2, protocols: { min: 1, max: 2 }, sdk: '0.10.0', version: '1.2.0' });
    expect(systemFacts({ name: 'shop', version: '1.1.0', connected: true, installed: { source: { path: dir }, dir }, calls: ['hub/b', 'hub/a', 'hub/b'] })).toEqual({
      name: 'shop', source: 'custom-path', connected: true, calls: ['hub/a', 'hub/b'], capabilities: [], version: '1.2.0', protocol: 2, protocols: { min: 1, max: 2 }, sdk: '0.10.0',
      hub: '>=0.9 <0.11', node: '>=22',
    });
    expect(systemFacts({ name: 'far', connected: false, calls: [] })).toEqual({ name: 'far', source: 'paired-remote', connected: false, calls: [], capabilities: [] });
  });
});
