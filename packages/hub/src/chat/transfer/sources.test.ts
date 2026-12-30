/**
 * Reading exports: ChatGPT's shown branch only, without tool calls, tool output or hidden messages, its thoughts as
 * reasoning and its citation marks gone; Claude's messages with their thinking and attached files; a fnloom chat's
 * JSON; the file read from a zip or as JSON; and what isn't an export refused with why.
 */
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { CHAT_EXPORT_KIND, citeMarker } from '@fnloom/core';
import { ATTACHMENT_TEXT_MAX, ImportRefused, cleanText, joinRuns, parseConversations, parseExport, readConversations, titleOf } from './sources.ts';
import { chatgptExport, claudeExport } from './testing.ts';

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

describe('ChatGPT exports', () => {
  it('reads the branch shown last, joining an answer written as several messages', () => {
    const parsed = parseConversations(chatgptExport());
    expect(parsed).toMatchObject({ source: 'chatgpt', found: 2, problems: [] });
    const [tomato, photo] = parsed.chats;
    expect(tomato).toMatchObject({ id: 'c-tomato', title: 'Tomato garden plan', createdAt: 1_709_460_000_000, updatedAt: 1_709_460_400_000 });
    expect(tomato?.messages.map((m) => [m.role, m.text])).toEqual([
      ['user', 'How far apart should I plant tomatoes?'],
      ['assistant', 'About 60 cm apart, in rows 1 m apart.'],
      ['user', 'What is the weather in Lisbon this week?'],
      // the tool call, its output and the citation mark are gone; the thoughts became reasoning
      ['assistant', 'Sunny all week , around 20 °C.'],
      ['user', 'Thanks!'],
      ['assistant', 'You\'re welcome.'],
    ]);
    expect(tomato?.messages[3]?.reasoning).toBe('Reading the forecast\nIt says sunny all week.');
    expect(tomato?.messages[0]?.at).toBe(1_709_460_010_000);
    expect(JSON.stringify(tomato)).not.toContain('regenerated away');
    // no title: the start of the person's first message; the picture is named by its attachment
    expect(photo).toMatchObject({ id: 'c-photo', title: 'What plant is this leaf from?' });
    expect(photo?.messages[0]).toMatchObject({ role: 'user', text: 'What plant is this leaf from?', files: ['leaf.jpg'] });
  });

  it('follows the newest leaf when there is no current node, and survives a loop in the tree', () => {
    const conversation = {
      title: 'Loop', id: 'c-loop', create_time: 1,
      mapping: {
        a: { id: 'a', parent: 'b', children: ['b'], message: { author: { role: 'user' }, create_time: 2, content: { content_type: 'text', parts: ['first'] }, recipient: 'all' } },
        b: { id: 'b', parent: 'a', children: [], message: { author: { role: 'assistant' }, create_time: 3, content: { content_type: 'text', parts: ['second'] }, recipient: 'all' } },
      },
    };
    expect(parseConversations([conversation]).chats[0]?.messages.map((m) => m.text)).toEqual(['first', 'second']);
  });

  it('names a conversation it can\'t read and imports the rest', () => {
    const parsed = parseConversations([...chatgptExport(), { title: 'Broken', mapping: 'nope' }]);
    expect(parsed.chats).toHaveLength(2);
    expect(parsed.problems).toEqual(['“Broken” couldn\'t be read: it has no messages (`mapping`).']);
  });
});

describe('Claude exports', () => {
  it('reads each message with its thinking, attached text and files', () => {
    const parsed = parseConversations(claudeExport());
    expect(parsed).toMatchObject({ source: 'claude', found: 2 });
    const [budget, empty] = parsed.chats;
    expect(budget).toMatchObject({ id: 'k-budget', title: 'Monthly budget', createdAt: Date.parse('2024-05-01T09:00:00.000Z') });
    expect(budget?.messages[0]?.text).toBe('Here is my budget, what should I cut?\n\nAttached file: budget.csv\n\n```\nrent,1200\ncoffee,90\n```');
    expect(budget?.messages[1]).toMatchObject({ role: 'assistant', text: 'Start with the coffee: 90 a month.', reasoning: 'Coffee is the easy cut.' });
    expect(budget?.messages[2]).toMatchObject({ role: 'user', text: 'And this receipt?', files: ['receipt.png'] });
    expect(budget?.messages[3]).toMatchObject({ role: 'assistant', text: 'That one is fine.' });
    expect(empty?.messages).toEqual([]);
  });

  it('cuts a long attached text, and says so', () => {
    const long = 'x'.repeat(ATTACHMENT_TEXT_MAX + 10);
    const chat = parseConversations([{ uuid: 'k', name: 'Long', chat_messages: [{ sender: 'human', text: 'see', attachments: [{ file_name: 'big.txt', extracted_content: long }] }] }]).chats[0];
    expect(chat?.messages[0]?.text).toContain(`(Only the first ${String(ATTACHMENT_TEXT_MAX)} characters of big.txt were imported.)`);
    expect(chat?.messages[0]?.text.length).toBeLessThan(ATTACHMENT_TEXT_MAX + 200);
  });
});

describe('fnloom chat exports', () => {
  it('reads the people\'s and agent\'s messages with cites as numbers, leaving notes out', () => {
    const exported = {
      kind: CHAT_EXPORT_KIND, version: 1, exportedAt: 5,
      chat: { id: 'ses_from', title: 'From another hub', agent: 'hub/chat', owner: 'act_1', archived: false, createdAt: 10, updatedAt: 40 },
      people: [], runs: [],
      messages: [
        { role: 'note', parts: [{ type: 'text', text: 'A note' }], createdAt: 11 },
        { role: 'user', parts: [{ type: 'text', text: 'Hi ' }, { type: 'mention', label: 'notes.md' }, { type: 'file', name: 'a.pdf' }], createdAt: 20 },
        { role: 'assistant', citations: [{ index: 1, number: 3 }], parts: [{ type: 'reasoning', text: 'hmm' }, { type: 'text', text: `It says so${citeMarker(1)}.` }], createdAt: 30 },
      ],
    };
    const parsed = parseConversations([exported]);
    expect(parsed.source).toBe('fnloom');
    expect(parsed.chats[0]).toMatchObject({ id: 'ses_from', title: 'From another hub', createdAt: 10, updatedAt: 40 });
    expect(parsed.chats[0]?.messages).toEqual([
      { role: 'user', text: 'Hi @notes.md', files: ['a.pdf'], at: 20 },
      { role: 'assistant', text: 'It says so[3].', reasoning: 'hmm', at: 30 },
    ]);
  });
});

describe('reading the file', () => {
  it('reads JSON (with a byte order mark) and a zip\'s conversations files', async () => {
    expect(await readConversations(bytes(`\uFEFF${JSON.stringify(claudeExport())}`))).toHaveLength(2);
    const zip = new JSZip();
    zip.file('conversations-000.json', JSON.stringify(chatgptExport().slice(0, 1)));
    zip.file('conversations-001.json', JSON.stringify(chatgptExport().slice(1)));
    zip.file('user.json', '{}');
    zip.file('chat.html', '<html></html>');
    const parsed = await parseExport(await zip.generateAsync({ type: 'uint8array' }));
    expect(parsed.chats.map((c) => c.id)).toEqual(['c-tomato', 'c-photo']);
  });

  it('reads a zip holding one JSON file of another name (a fnloom export zipped)', async () => {
    const zip = new JSZip();
    zip.file('folder/claude.json', JSON.stringify(claudeExport()));
    expect((await parseExport(await zip.generateAsync({ type: 'uint8array' }))).source).toBe('claude');
  });

  it('refuses what isn\'t an export, saying why', async () => {
    await expect(parseExport(bytes('not json'))).rejects.toThrow(ImportRefused);
    await expect(parseExport(bytes('not json'))).rejects.toThrow('isn\'t valid JSON');
    await expect(parseExport(bytes('[{"hello":1}]'))).rejects.toThrow('isn\'t a chat export fnloom knows');
    await expect(parseExport(bytes('[]'))).rejects.toThrow('holds no conversations');
    const zip = new JSZip();
    zip.file('a.json', '[]');
    zip.file('b.json', '[]');
    await expect(parseExport(await zip.generateAsync({ type: 'uint8array' }))).rejects.toThrow('no conversations.json in this zip');
    await expect(parseExport(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]))).rejects.toThrow('can\'t be opened');
  });
});

describe('text and titles', () => {
  it('takes private-use characters out (the hub\'s own cite markers among them)', () => {
    expect(cleanText(`a\ue200cite\ue202x\ue201b${citeMarker(2)}c\r\nd`)).toBe('abc\nd');
  });

  it('titles a conversation by its own title, else its first words', () => {
    expect(titleOf('  A\nplan ', [])).toBe('A plan');
    expect(titleOf(undefined, [{ role: 'user', text: 'x'.repeat(80) }])).toBe(`${'x'.repeat(59)}…`);
    expect(titleOf('', [{ role: 'assistant', text: 'hello' }])).toBe('Imported chat');
  });

  it('joins runs of one side and drops messages with nothing in them', () => {
    expect(joinRuns([
      { role: 'assistant', text: '', reasoning: 'r1' },
      { role: 'assistant', text: 'answer', at: 5 },
      { role: 'user', text: '   ' },
      { role: 'user', text: 'q', files: ['f'] },
    ])).toEqual([{ role: 'assistant', text: 'answer', reasoning: 'r1', at: 5 }, { role: 'user', text: 'q', files: ['f'] }]);
  });
});
