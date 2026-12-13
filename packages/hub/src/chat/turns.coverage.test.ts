/**
 * The turn service's smaller doors (`turns.ts`): a message's plain words for every part, a suggestion record kept once,
 * tracking and settling refused for what isn't there, and a continue refused for an archived chat or an agent.
 */
import { IDS, MessagePart, QualifiedName } from '@fnloom/core';
import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { agentActorId } from './support.ts';
import { CLIENT, chatWorld, settle } from './testing.ts';
import { plainText } from './turns.ts';

describe('plain text', () => {
  it('reads commands, invocations, files, links and attachments as a person would, and drops the rest', () => {
    const ref = { hash: 'a'.repeat(64), size: 3, mime: 'text/markdown' };
    const parts = z.array(MessagePart).parse([
      { type: 'command', context: 'fs/grep', args: { pattern: 'todo', path: 'src' } },
      { type: 'text', text: ' ' },
      { type: 'invocation', fn: 'fs/read', run: 'run_1' },
      { type: 'text', text: ' ' },
      { type: 'file', ref, name: 'notes.md' },
      { type: 'text', text: ' ' },
      { type: 'link', link: { resource: 'fnloom://fs/main/a.md', title: 'A doc' } },
      { type: 'link', link: { resource: 'fnloom://fs/main/b.md' } },
      { type: 'text', text: ' ' },
      { type: 'attachment', attachment: 'fs/report', data: {}, title: 'Report' },
      { type: 'reasoning', text: 'hidden' },
    ]);
    expect(plainText(parts)).toBe('/grep todo src !fs/read notes.md A doc Report');
  });
});

describe('a turn’s record keeping', () => {
  it('keeps a message’s suggestion record once, and ignores a message that is not there', async () => {
    const w = await chatWorld();
    const sent = await w.chat.turns.send({ session: w.session.id, author: w.admin.id, parts: [{ type: 'text', text: 'hi' }], client: CLIENT });
    const record = { by: 'score' as const, items: [{ used: true as const, kind: 'fn' as const, name: QualifiedName.parse('fs/read') }] };
    await w.chat.turns.suggested(sent.message.id, record);
    await w.chat.turns.suggested(sent.message.id, { by: 'graph', items: [] });
    expect((await w.store.table('messages').get(sent.message.id))?.suggestions).toEqual(record);
    await settle();
    expect(w.bus.of('message').some((e) => e.message.id === sent.message.id && e.message.suggestions !== undefined)).toBe(true);
    await expect(w.chat.turns.suggested(IDS.message.parse('msg_none'), record)).resolves.toBeUndefined();
  });

  it('tracks nothing for no calls, and refuses a message or turn that is not there', async () => {
    const w = await chatWorld();
    await expect(w.chat.turns.track(IDS.message.parse('msg_none'), [])).resolves.toBeUndefined();
    await expect(w.chat.turns.track(IDS.message.parse('msg_none'), [{ run: IDS.run.parse('run_1'), fn: QualifiedName.parse('fs/read') }])).rejects.toMatchObject({ code: 'not-found' });
    await expect(w.chat.turns.settle(IDS.turn.parse('trn_none'), 'done')).rejects.toMatchObject({ code: 'not-found' });
  });

  it('settles a turn once: a settled turn stays as it ended', async () => {
    const w = await chatWorld();
    const sent = await w.chat.turns.send({ session: w.session.id, author: w.admin.id, parts: [{ type: 'text', text: 'hi' }], client: CLIENT });
    await w.chat.turns.settle(sent.turn, 'failed');
    await w.chat.turns.settle(sent.turn, 'done');
    expect((await w.store.table('turns').get(sent.turn))?.status).toBe('failed');
  });
});

describe('continuing a turn', () => {
  it('is refused in an archived chat and for an agent', async () => {
    const w = await chatWorld();
    const sent = await w.chat.turns.send({ session: w.session.id, author: w.admin.id, parts: [{ type: 'text', text: 'hi' }], client: CLIENT });
    const agent = agentActorId('hub/chat');
    await expect(w.chat.turns.continueTurn(sent.turn, agent)).rejects.toMatchObject({ code: 'forbidden' });
    await w.store.table('sessions').update(w.session.id, { archived: true });
    await expect(w.chat.turns.continueTurn(sent.turn, w.admin.id)).rejects.toMatchObject({ code: 'conflict', message: 'This session is archived.' });
  });
});
