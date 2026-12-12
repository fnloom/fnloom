/**
 * The Setup guide's endpoints (`docs/plans/setup-guide.md`): the facts follow the hub's state and leave the admin-only
 * fields out for everyone else; each person keeps their own progress.
 */
import { GUIDE_SETTING, mintId, QualifiedName, SessionId, SystemName, type InstanceRecord, type Tokens } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { ScryptHasher } from '../hash.ts';
import { rig, severalPeople, testSettings, webRig } from '../testing/rig.ts';
import { canRunOllama } from './guide.ts';

describe('the guide endpoints', () => {
  it('give admins the hub facts and members only theirs, and keep each person their own progress', async () => {
    const r = await rig({}, testSettings(), { capabilities: severalPeople() });
    const web = await webRig(r);
    const admin = web.as(await web.admin());
    const id = mintId('actor');
    await r.store.table('actors').insert({ id, kind: 'user', name: 'Mem', about: '', email: 'mem@example.com', role: 'member', createdAt: 1, disabled: false });
    await r.store.table('credentials').insert({ user: id, kind: 'password', secretHash: await new ScryptHasher(10).hash('member password'), createdAt: 1 });
    const member: Tokens = await web.client.call('signIn', { email: 'mem@example.com', password: 'member password' });

    const forAdmin = await web.client.call('guideFacts', {}, admin);
    expect(forAdmin.admin).toBe(true);
    expect(forAdmin.systems.installed).toBeDefined();
    expect(forAdmin.models.providers).toBeTypeOf('number');
    expect(forAdmin.people).toBe(2);
    // the test hub runs on a computer: Ollama can run on it
    expect(forAdmin.meaning.machine).toBe(true);
    const forMember = await web.client.call('guideFacts', {}, web.as(member));
    expect(forMember.admin).toBe(false);
    expect(forMember.systems.installed).toBeUndefined();
    expect(forMember.models.providers).toBeUndefined();
    expect(forMember.meaning.problem).toBeUndefined();
    expect(forMember.meaning.machine).toBeUndefined();
    expect(forMember.people).toBeUndefined();
    expect(forMember.chats).toBe(0);

    // a chat of their own counts for them alone
    await r.store.table('sessions').insert({
      id: SessionId.parse('ses_guide'), title: 'First', owner: id, agent: QualifiedName.parse('hub/chat'), participants: [], systems: 'all', tools: [], context: [], status: 'idle',
      transcript: [], createdAt: 1, updatedAt: 1, archived: false,
    });
    expect((await web.client.call('guideFacts', {}, web.as(member))).chats).toBe(1);
    expect((await web.client.call('guideFacts', {}, admin)).chats).toBe(0);

    expect(await web.client.call('myGuide', {}, web.as(member))).toEqual({});
    const progress = { steps: { welcome: { mark: 'done' as const, at: 5 }, meaning: { mark: 'skipped' as const, at: 6 } }, tours: { budgets: { step: 2, done: false, at: 7 } }, promptDismissedAt: 8 };
    expect(await web.client.call('setMyGuide', progress, web.as(member))).toEqual(progress);
    expect((await r.store.table('actorSettings').get({ setting: GUIDE_SETTING, actor: id }))?.value).toEqual(progress);
    expect(await web.client.call('myGuide', {}, admin)).toEqual({});
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a value the schema refuses, on purpose
    await expect(web.client.call('setMyGuide', { steps: { welcome: { mark: 'maybe', at: 1 } } } as never, admin)).rejects.toMatchObject({ status: 400 });
  });

  it('keeps the newest tours when a person has more than it keeps', async () => {
    const r = await rig({}, testSettings());
    const web = await webRig(r);
    const admin = web.as(await web.admin());
    const tours = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`tour-${String(i)}`, { step: 0, done: false, at: i }]));
    const kept = await web.client.call('setMyGuide', { tours }, admin);
    expect(Object.keys(kept.tours ?? {})).toHaveLength(50);
    expect(kept.tours?.['tour-59']).toBeDefined();
    expect(kept.tours?.['tour-0']).toBeUndefined();
  });

  it('knows whether a machine can run Ollama: the hub’s own computer, an Ollama it has, or a person’s paired computer', () => {
    type Row = Pick<InstanceRecord, 'system' | 'status' | 'machine'> & { installed?: object };
    const row = (system: string, fields: Partial<Row> = {}): Row => ({ system: SystemName.parse(system), status: 'connected', ...fields });
    // the hub runs it (its process): only that it does matters here
    const installed = {};
    expect(canRunOllama('computer', [])).toBe(true);
    // a cloud hub used from phones: only systems it runs itself
    expect(canRunOllama('server', [])).toBe(false);
    expect(canRunOllama('server', [row('web', { installed, machine: 'cloud-1' }), row('artifacts', { installed })])).toBe(false);
    // a person's computer paired with it (fs run there), or an Ollama it already has
    expect(canRunOllama('server', [row('fs', { machine: 'desk-pc' })])).toBe(true);
    expect(canRunOllama('server', [row('ollama', { installed })])).toBe(true);
    // a removed one, or one that never said its machine, doesn't count
    expect(canRunOllama('server', [row('fs', { machine: 'desk-pc', status: 'removed' }), row('mcp')])).toBe(false);
  });
});
