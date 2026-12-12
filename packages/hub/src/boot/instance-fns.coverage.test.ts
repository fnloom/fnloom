/**
 * `hub/chat_instances`' card and run refusing what can't be chosen, over a test store: args that don't name a system,
 * no chat, a system with no instances or only one, and instances the system doesn't have; a card for a fleet lists
 * each instance with its roots, the proposed ones marked.
 */
import { ActorId, IDS, InstanceName, mintId, QualifiedName, type Json, type OutcomeWire } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { instanceRow } from '../catalog/fixtures.ts';
import { makeRun } from '../chat/testing.ts';
import { HubFns } from '../execution/executors.ts';
import type { ExecutionJob } from '../execution/ports.ts';
import { testStore } from '../testing.ts';
import { chatInstancesPreview, registerInstanceFns } from './instance-fns.ts';

const ADA = ActorId.parse('act_ada');
const FN = QualifiedName.parse('hub/chat_instances');
const SESSION = IDS.session.parse('ses_fleet');

async function world() {
  const store = await testStore();
  await store.table('instances').put(instanceRow('solo', 'connected'));
  await store.table('instances').put(instanceRow('fs', 'connected', { description: 'The desk.', roots: [{ name: 'code', path: '/home/ada/code', writable: true }] }));
  await store.table('instances').put(instanceRow('fs', 'connected', { instance: InstanceName.parse('lab'), description: '' }));
  await store.table('instances').put(instanceRow('fs', 'removed', { instance: InstanceName.parse('old') }));
  const chosen: unknown[] = [];
  const deps = { store: () => store, sessions: () => ({ chooseInstances: (...args: unknown[]) => { chosen.push(args); return Promise.resolve(); } }) };
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the fake records only what is chosen
  const typed = deps as unknown as Parameters<typeof chatInstancesPreview>[0];
  const preview = (args: Json, session: typeof SESSION | null = SESSION) => chatInstancesPreview(typed, makeRun({ id: mintId('run'), fn: FN, turn: IDS.turn.parse('trn_1'), actor: ADA, args, ...(session === null ? {} : { session }) }));
  const fns = new HubFns();
  registerInstanceFns(fns, typed);
  const call = (args: Json, session?: typeof SESSION): Promise<OutcomeWire> => {
    const id = mintId('run');
    return fns.execute(
      // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the fn reads only the run and its request
      { run: { id, fn: FN }, request: { args, run: { id, user: { id: ADA }, ...(session === undefined ? {} : { session }) } } } as unknown as ExecutionJob,
      new AbortController().signal,
    );
  };
  return { preview, call, chosen };
}

const refusal = (preview: Awaited<ReturnType<typeof chatInstancesPreview>>): string | undefined => ('refused' in preview && preview.refused.status === 'failed' ? preview.refused.error.message : undefined);

describe('hub/chat_instances refusing', () => {
  it('args that name no system, and a run outside a chat', async () => {
    const w = await world();
    expect(refusal(await w.preview({ nope: true }))).toBe('Name a system and the instances to propose.');
    expect(refusal(await w.preview({ system: 'fs', instances: ['lab'] }, null))).toContain('there is no chat here');
  });

  it('a system with no instances, one with only one, and instances it doesn\'t have', async () => {
    const w = await world();
    expect(refusal(await w.preview({ system: 'mail', instances: ['main'] }))).toBe('There is no system mail with instances.');
    expect(refusal(await w.preview({ system: 'solo', instances: ['main'] }))).toBe('solo has one instance (main): there is nothing to choose.');
    expect(refusal(await w.preview({ system: 'fs', instances: ['old', 'lab'] }))).toBe('fs has no instance old: its instances are lab, main.');
  });

  it('the run outside a chat, choosing nothing', async () => {
    const w = await world();
    const outcome = await w.call({ system: 'fs', instances: ['lab'] });
    expect(outcome).toMatchObject({ status: 'failed', error: { code: 'chat-instances-refused' } });
    expect(w.chosen).toEqual([]);
    expect(await w.call({ system: 'fs', instances: ['lab', 'lab'] }, SESSION)).toEqual({ status: 'done', result: { system: 'fs', instances: ['lab'] } });
    expect(w.chosen).toEqual([[SESSION, 'fs', ['lab', 'lab']]]);
  });
});

describe('hub/chat_instances\' card', () => {
  it('lists each instance with its roots when described, the proposed ones marked, and why it was asked', async () => {
    const w = await world();
    const card = await w.preview({ system: 'fs', instances: ['main'], why: 'The code is on the desk.' });
    if (!('preview' in card)) throw new Error('no card');
    expect(card.preview.title).toBe('Use fs on main in this chat?');
    const text = card.preview.parts.map((part) => ('text' in part ? part.text : '')).join('\n');
    expect(text).toContain('The code is on the desk.');
    expect(text).toContain('**main** (proposed)');
    expect(text).toContain('/home/ada/code');
    expect(text).toContain('**lab**:');
    expect(card.ask).toMatchObject({ into: 'instances' });
  });
});
