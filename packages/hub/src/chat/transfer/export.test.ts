/**
 * Exporting's pieces on their own: file names safe on every system, sizes and times in words, where an imported chat
 * came from, and a zip naming the files it couldn't hold.
 */
import JSZip from 'jszip';
import { ActorId, mintId, QualifiedName, type ChatMessage, type ContentRef, type Session } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { testStore } from '../../testing.ts';
import { ChatExporter, chatMarkdown, importedFrom, safeFileName, sizeText, utc, zipFilePath } from './export.ts';

const ME = ActorId.parse('act_me');

function chat(fields: Partial<Session> = {}): Session {
  return {
    id: mintId('session'), title: 'Plans', owner: ME, agent: QualifiedName.parse('hub/chat'), participants: [{ actor: ME, role: 'owner', notify: 'all', joinedAt: 0 }],
    systems: 'all', tools: [], context: [], status: 'idle', transcript: [], createdAt: 0, updatedAt: 0, archived: false, ...fields,
  };
}

describe('words and names', () => {
  it('makes file names safe', () => {
    expect(safeFileName('a/b:c*?"<>|d\n e')).toBe('a b c d e');
    expect(safeFileName('...hidden')).toBe('hidden');
    expect(safeFileName('  ')).toBe('chat');
    expect(safeFileName('x'.repeat(100))).toHaveLength(80);
    expect(zipFilePath({ hash: 'a'.repeat(64), size: 1, mime: 'text/plain' }, '../../etc/passwd')).toBe(`files/${'a'.repeat(12)}/.. etc passwd`);
  });

  it('says sizes, times and sources in words', () => {
    expect([sizeText(512), sizeText(12_000), sizeText(3_500_000)]).toEqual(['512 B', '12 KB', '3.3 MB']);
    expect(utc(Date.UTC(2026, 11, 29, 14, 5))).toBe('2026-12-29 14:05 UTC');
    expect([importedFrom('chatgpt:x'), importedFrom('claude:y'), importedFrom('fnloom:z'), importedFrom('other:q')]).toEqual(['ChatGPT', 'Claude', 'another fnloom hub', 'another app']);
  });
});

describe('Markdown', () => {
  it('says where an imported chat came from, writes notes in italics and links', () => {
    const session = chat({ title: 'Garden\nplan', imported: 'chatgpt:c1' });
    const messages: ChatMessage[] = [
      { id: mintId('message'), session: session.id, turn: mintId('turn'), author: ME, role: 'note', parts: [{ type: 'text', text: 'Imported *here*' }], runs: [], status: 'done', replyAll: false, answerers: [], createdAt: 1 },
      {
        id: mintId('message'), session: session.id, turn: mintId('turn'), author: ME, role: 'user', runs: [], status: 'done', replyAll: false, answerers: [], createdAt: 2,
        parts: [{ type: 'mention', provider: QualifiedName.parse('fs/files'), label: 'notes', target: null, text: '' }, { type: 'link', link: { url: 'https://example.com/a', title: 'A [site]' } }, { type: 'settings-change', by: ME, changes: [{ setting: 'model', label: 'Model', to: 'Fast' }] }],
      },
    ];
    const text = chatMarkdown({ session, messages, runs: new Map(), names: new Map([[ME, 'Ada']]), exportedAt: 0 });
    expect(text).toContain('# Garden plan\n\nExported from fnloom on 1970-01-01 00:00 UTC. Started 1970-01-01 00:00 UTC. Imported from ChatGPT.');
    expect(text).toContain('*Imported \\*here\\**');
    expect(text).toContain('### Ada · 1970-01-01 00:00 UTC\n\n@notes\n\n- Link: [A \\[site\\]](<https://example.com/a>)\n- Changed Model: none → Fast');
  });
});

describe('zips', () => {
  it('names the files it couldn\'t put in, and doesn\'t put one file in twice', async () => {
    const store = await testStore();
    const session = await store.table('sessions').insert(chat());
    const kept: ContentRef = { hash: 'b'.repeat(64), size: 3, mime: 'text/plain' };
    const gone: ContentRef = { hash: 'c'.repeat(64), size: 3, mime: 'text/plain' };
    const file = (ref: ContentRef, name: string, at: number): ChatMessage => ({
      id: mintId('message'), session: session.id, turn: mintId('turn'), author: ME, role: 'user', parts: [{ type: 'file', ref, name }], runs: [], status: 'done', replyAll: false, answerers: [], createdAt: at,
    });
    await store.table('messages').putAll([file(kept, 'a.txt', 1), file(kept, 'a.txt', 2), file(gone, 'b.txt', 3)]);
    const exporter = new ChatExporter({ store, clock: () => 0 });
    const content = { has: (ref: ContentRef) => Promise.resolve(ref.hash === kept.hash), read: () => Promise.resolve(new TextEncoder().encode('abc')) };
    const { bytes, missingFiles } = await exporter.zip([session], { files: true, content });
    expect(missingFiles).toBe(1);
    const zip = await JSZip.loadAsync(bytes);
    expect(await zip.file(`files/${'b'.repeat(12)}/a.txt`)?.async('string')).toBe('abc');
    expect(await zip.file('missing-files.txt')?.async('string')).toBe(`files/${'c'.repeat(12)}/b.txt: no longer on the hub\n`);
  });
});
