/**
 * Context source helpers at their edges: an hourly schedule, a pattern with an unclosed brace, and a folder that is
 * the whole source.
 */
import { describe, expect, it } from 'vitest';
import { globMatches, globRegExp, scheduleMinutes, SourceSchedule, underDir } from './context-sources.ts';

describe('scheduleMinutes', () => {
  it('syncs an hourly source every 60 minutes', () => {
    expect(scheduleMinutes(SourceSchedule.parse({ mode: 'periodic', every: 'hourly' }))).toBe(60);
  });
});

describe('globRegExp', () => {
  it('takes an unclosed brace as itself', () => {
    expect(globRegExp('a{b').source).toBe('^a\\{b$');
    expect(globMatches('notes{draft*.md', 'docs/notes{draft-1.md')).toBe(true);
    expect(globMatches('notes{draft*.md', 'docs/notesdraft-1.md')).toBe(false);
  });
});

describe('underDir', () => {
  it('puts every path under a folder that is the whole source', () => {
    expect(underDir('docs/a.md', '')).toBe(true);
    expect(underDir('a.md', './')).toBe(true);
  });
});
