/**
 * The web reads made for the signed-in person run as them (`store/acting.ts`), so a database that keeps rows apart by
 * person (Postgres row-level security) returns only theirs: a chat, its messages, the chats list and the inbox.
 */
import { QualifiedName, SessionId, type ActorId, type Session } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { acting } from '../../store/acting.ts';
import { rig, webRig } from '../testing/rig.ts';

const sessionId = SessionId.parse('ses_1');

function session(owner: ActorId): Session {
  return {
    id: sessionId, title: 'Plans', owner, agent: QualifiedName.parse('hub/chat'), participants: [], systems: 'all', tools: [], context: [], status: 'idle',
    transcript: [], createdAt: 1, updatedAt: 1, archived: false,
  };
}

describe('reads made for the signed-in person', () => {
  it('reads a chat, its messages, the chats list and the inbox as them', async () => {
    const readers: Array<{ read: string; actor: string | undefined; admin: boolean | undefined }> = [];
    const seen = (read: string): void => { readers.push({ read, actor: acting()?.actor, admin: acting()?.admin }); };
    const signed: { me?: ActorId } = {};
    const me = (): ActorId => signed.me ?? (() => { throw new Error('not signed in'); })();
    const r = await rig({
      chat: {
        sessions: {
          get: (id) => { seen('session'); return Promise.resolve(id === sessionId ? session(me()) : undefined); },
          messages: () => { seen('messages'); return Promise.resolve({ items: [] }); },
          list: () => { seen('sessions'); return Promise.resolve({ items: [] }); },
        },
        notifications: { list: () => { seen('notifications'); return Promise.resolve({ items: [] }); } },
      },
    });
    const web = await webRig(r);
    const tokens = await web.admin();
    signed.me = tokens.user.id;
    const as = web.as(tokens);
    await web.client.call('session', { session: sessionId }, as);
    await web.client.call('messages', { session: sessionId }, as);
    await web.client.call('sessions', {}, as);
    await web.client.call('notifications', {}, as);
    const asMe = { actor: tokens.user.id, admin: true };
    expect(readers).toEqual([
      { read: 'session', ...asMe }, { read: 'session', ...asMe }, { read: 'messages', ...asMe }, { read: 'sessions', ...asMe }, { read: 'notifications', ...asMe },
    ]);
    expect(acting()).toBeUndefined();
  });
});
