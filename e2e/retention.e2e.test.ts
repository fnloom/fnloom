/**
 * Deleting a chat on the real stack takes what holds its words besides its messages: the fn runs made in it (their
 * args and results) and its turns go with it, and a chat left alone keeps its own.
 */
import { QualifiedName, type SessionId } from '@fnloom/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SignedIn } from '../scripts/hub-client.ts';
import { admin, invoke, settle } from './kit.ts';

const READ = QualifiedName.parse('fs/read');

let me: SignedIn;
let doomed: SessionId;
let kept: SessionId;

beforeAll(async () => {
  me = await admin();
  await settle(me);
  doomed = (await me.hub.call('createSession', { title: 'e2e retention, deleted' })).id;
  kept = (await me.hub.call('createSession', { title: 'e2e retention, kept' })).id;
});

afterAll(() => { me.close(); });

describe('deleting a chat', () => {
  it('takes its fn runs and their results along, and leaves another chat’s', async () => {
    const gone = await invoke(me, doomed, READ, { path: 'README.md', limit: 3 });
    const stays = await invoke(me, kept, READ, { path: 'README.md', limit: 3 });
    expect(gone.status).toBe('done');
    expect((await me.hub.call('run', { run: gone.id })).outcome).toMatchObject({ status: 'done' });
    expect(await me.hub.call('deleteSession', { session: doomed })).toEqual({ deleted: true });
    await expect(me.hub.call('run', { run: gone.id })).rejects.toThrow();
    await expect(me.hub.call('tree', { turn: gone.turn })).rejects.toThrow();
    expect((await me.hub.call('run', { run: stays.id })).status).toBe('done');
    const listed = await me.hub.call('runs', { limit: 100 });
    expect(listed.items.some((run) => run.id === gone.id)).toBe(false);
    expect(listed.items.some((run) => run.id === stays.id)).toBe(true);
  });
});
