import { describe, expect, it } from 'vitest';
import { folderedList, knownFolders } from './folders.ts';

describe('folders of chats (plan 2026-12-08 Phase 4 item 3)', () => {
  it('splits the list into folders by name, each in the list\'s order, then the chats in none', () => {
    const items = [{ id: 1 }, { id: 2, folder: 'trip 10' }, { id: 3, folder: 'Work' }, { id: 4, folder: 'trip 2' }, { id: 5, folder: 'trip 10' }, { id: 6 }];
    const split = folderedList(items);
    expect(split.folders.map((f) => [f.name, f.items.map((i) => i.id)])).toEqual([['trip 2', [4]], ['trip 10', [2, 5]], ['Work', [3]]]);
    expect(split.loose.map((i) => i.id)).toEqual([1, 6]);
    expect(folderedList([]).folders).toEqual([]);
    // not grouped: every chat loose, in the list's order
    expect(folderedList(items, false)).toEqual({ folders: [], loose: items });
  });

  it('names every folder once, the loaded chats\' and the hub\'s, ignoring case', () => {
    expect(knownFolders([{ folder: 'Work' }, {}, { folder: 'trips' }], ['work', 'Home', ' '])).toEqual(['Home', 'trips', 'Work']);
  });
});
