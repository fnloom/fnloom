/**
 * Systems built with an older `@fnloom/sdk` (link protocol 1, every package published up to 0.11) refuse a call whose
 * body has a top-level key they don't know. The hub sends them only the keys protocol 1 has, so preview, flags and
 * invoke keep working while newer systems get every field.
 */
import { fn, g } from '@fnloom/sdk';
import { ActorId, LINK_PROTOCOL, RunId, SystemName, type Approval, type Json, type QualifiedName, type Turn } from '@fnloom/core';
import { afterEach, describe, expect, it } from 'vitest';
import type { RunInput } from './index.ts';
import { ALICE, ALICE_INFO, executionRig, SESSION, type ExecutionRig } from './testing.ts';

const install = fn({ description: 'Install it.', args: g.obj({ version: g.text() }), returns: g.text(), flags: true });
const FS_ACTOR = ActorId.parse('act_fs');
const RUN = RunId.parse('run_x');

let rig: ExecutionRig;
afterEach(async () => { await rig.module.stop(); });

/** A rig whose `fs/install` always asks first, with a preview and a flags check from its system. */
async function started(): Promise<ExecutionRig> {
  rig = await executionRig();
  const record = rig.catalog.add('fs', 'install', install);
  rig.catalog.set(record.name, { decl: { ...record.decl, approval: { preview: true, remember: false } } });
  await rig.store.table('actors').insert({ id: ALICE, kind: 'user', name: 'Alice', about: '', email: 'alice@example.com', role: 'admin', createdAt: 0, disabled: false });
  await rig.store.table('actors').insert({ id: FS_ACTOR, kind: 'system', system: SystemName.parse('fs'), name: 'fs', about: '', createdAt: 0, disabled: false });
  await rig.store.table('systems').put({
    name: SystemName.parse('fs'), description: '', status: 'connected', enabled: { functions: true, renderers: true }, version: '1.0.0', manifestHash: '', actor: FS_ACTOR,
  });
  await rig.module.start();
  return rig;
}

const input = (turn: Turn, name: QualifiedName, args: Json): RunInput => ({
  fn: name, args, turn: turn.id, key: 'k', actor: ALICE, caller: ALICE, priority: 'interactive', background: false, handlers: [], session: SESSION,
});

const lastApproval = (r: ExecutionRig): Approval => {
  const approval = r.bus.of('approval').at(-1)?.approval;
  if (approval === undefined) throw new Error('no approval was published');
  return approval;
};

describe('a system built with an older SDK (link protocol 1)', () => {
  it('refuses a key it does not know, as published packages do', async () => {
    const r = await started();
    const fs = r.connect('fs', 1);
    const conn = fs.conn;
    if (conn === undefined) throw new Error('not connected');
    // the call the hub made before protocols were told apart: what broke "Install Ollama"
    const raw = r.hub.peers.of(conn).call('preview', { run: RUN, fn: 'install', args: {}, user: ALICE_INFO, inChat: true });
    await expect(raw).rejects.toThrow('key "inChat" does not belong to this endpoint');
    // an endpoint added since protocol 1 (`deadline`) is refused before it goes, as the system would refuse it
    await expect(fs.connection(r.hub).peer.call('deadline', { run: RUN, at: null })).rejects.toThrow('link protocol 1');
    expect(fs.deadlines).toHaveLength(0);
  });

  it('previews and runs an in-chat call of a fn that asks first', async () => {
    const r = await started();
    const fs = r.connect('fs', 1);
    const turn = await r.turn();
    const { run, settled } = await r.module.runs.start(input(turn, 'fs/install', { version: '0.13' }));
    expect((await r.module.runs.get(run))?.status).toBe('awaiting-approval');
    // the preview and the flags check went, without the keys protocol 1 lacks
    expect(fs.previews).toHaveLength(1);
    expect(fs.previews[0]).toMatchObject({ run, fn: 'install', args: { version: '0.13' } });
    expect(fs.previews[0]).not.toHaveProperty('inChat');
    expect(fs.flagged).toHaveLength(1);
    expect(lastApproval(r).preview?.title).toBe('Do it');
    await r.module.policies.answer(lastApproval(r).id, { by: ALICE, approve: true, remember: 'once' });
    expect(await settled).toMatchObject({ status: 'done', result: { echo: { version: '0.13' } } });
    expect(fs.requests).toHaveLength(1);
    expect(fs.requests[0]?.run).toMatchObject({ id: run, fn: 'fs/install' });
  });
});

describe('a system built with this SDK', () => {
  it('speaks the newest link protocol and gets every field', async () => {
    expect(LINK_PROTOCOL).toBeGreaterThan(1);
    const r = await started();
    const fs = r.connect('fs');
    const turn = await r.turn();
    const { settled } = await r.module.runs.start(input(turn, 'fs/install', { version: '0.13' }));
    expect(fs.previews[0]?.inChat).toBe(true);
    expect(fs.flagged).toHaveLength(1);
    await r.module.policies.answer(lastApproval(r).id, { by: ALICE, approve: true, remember: 'once' });
    expect(await settled).toMatchObject({ status: 'done' });
  });
});
