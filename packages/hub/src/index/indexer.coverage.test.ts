/** A section's index key: its resource and section key joined by `#`, read back from the last `#`. */
import { ResourceUri, SectionKey } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { parseSectionIndexKey, sectionIndexKey } from './indexer.ts';

describe('section index keys', () => {
  it('reads a section key back to its resource and section, the section after the last #', () => {
    const key = sectionIndexKey(ResourceUri.parse('fs://docs/a.md'), SectionKey.parse('h2-intro'));
    expect(key).toBe('fs://docs/a.md#h2-intro');
    expect(parseSectionIndexKey(key)).toEqual({ uri: 'fs://docs/a.md', section: 'h2-intro' });
    expect(parseSectionIndexKey('web://x.example/page#top#2')).toEqual({ uri: 'web://x.example/page#top', section: '2' });
    expect(parseSectionIndexKey('fs://docs/whole.md')).toEqual({ uri: 'fs://docs/whole.md' });
  });
});
