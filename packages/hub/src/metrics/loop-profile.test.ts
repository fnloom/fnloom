/** Reading a CPU profile for one hold: the functions that held the loop, and the fnloom code they ran under. */
import { describe, expect, it } from 'vitest';
import { frameName, profileHold } from './loop-profile.ts';

const frame = (functionName: string, url: string, lineNumber = 0) => ({ functionName, url, lineNumber });

describe('the hold profiler', () => {
  it('names frames short: fnloom files from packages/ on, dependencies by package, Node as it is', () => {
    expect(frameName(frame('search', 'file:///E:/repo/packages/hub/src/index/search.ts', 9))).toBe('search packages/hub/src/index/search.ts:10');
    expect(frameName(frame('all', 'file:///E:/repo/node_modules/better-sqlite3/lib/statement.js'))).toBe('all better-sqlite3:1');
    expect(frameName(frame('parse', 'file:///E:/repo/node_modules/@aeye/gin/dist/index.js', 4))).toBe('parse @aeye/gin:5');
    expect(frameName(frame('', 'node:internal/timers', 1))).toBe('(anonymous) node:internal/timers:2');
    expect(frameName(frame('(garbage collector)', ''))).toBe('(garbage collector)');
  });

  it('counts only the samples inside the hold, by own time and by the fnloom code above them', () => {
    const ours = 'file:///E:/repo/packages/hub/src/store/text.ts';
    const profile = {
      startTime: 1_000_000,
      nodes: [
        { id: 1, callFrame: frame('(root)', ''), children: [2, 5] },
        { id: 2, callFrame: frame('upsert', ours, 40), children: [3] },
        { id: 3, callFrame: frame('run', 'file:///E:/repo/node_modules/better-sqlite3/lib/x.js'), children: [] },
        { id: 5, callFrame: frame('(idle)', ''), children: [] },
      ],
      // 1 ms apart from 1000 ms on the profile's clock
      samples: [3, 3, 3, 5, 3, 2],
      timeDeltas: [1_000, 1_000, 1_000, 1_000, 1_000, 1_000],
    };
    // the profile's clock is ours plus 900 ms: samples at 101..106 ms on ours
    const read = profileHold(profile, 900, 101.5, 105.5);
    expect(read.samples).toBe(3);
    expect(read.ran).toBe(3);
    expect(read.self).toEqual(['run better-sqlite3:1 100%']);
    expect(read.code).toEqual(['upsert packages/hub/src/store/text.ts:41 100%']);
  });
});
