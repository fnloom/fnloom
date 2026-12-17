/**
 * Edited approvals: a person approving a run may change the call's args first. The changed call is checked again as a
 * new call (its args type, the args the fn locks, the fn's own check, its sensitive files, the policies and a fresh
 * preview); a refusal leaves the card as it was, a change that needs a fresh look comes back pending on a fresh card,
 * and an edited approval is never remembered. The run keeps the args as first sent, and the model learns what ran.
 */
import { agent, fn, g, system } from '@fnloom/sdk';
import { ActorId, argsChanges, InstanceName, isJsonObject, mintId, SystemName, type Approval, type ApprovalPreview, type FnApproval, type FnEditable, type Json, type QualifiedName, type SensitivityFlag, type Turn } from '@fnloom/core';
import { afterEach, describe, expect, it } from 'vitest';
import { askAgain, editOffer, editedReply, holdsSealed, lockedChanged } from './edits.ts';
import type { RunInput } from './index.ts';
import { AGENT, ALICE, calls, executionRig, says, SESSION, settle, until, type ExecutionRig, type TestSystem } from './testing.ts';

const write = fn({ description: 'Write a file.', args: g.obj({ path: g.text(), text: g.text() }), returns: g.obj({ created: g.bool() }), flags: true });
const files = system('fs', { description: 'Files.' }).with({ fns: { write } });
const writer = agent({ description: 'Writes files.', args: g.obj({}), returns: g.text(), instructions: 'Write what you are asked to.', tools: [files.fns.write] });
const BOB = ActorId.parse('act_bob');

const flag = (path: string, action: SensitivityFlag['action'] = 'ask'): SensitivityFlag => ({
  path, kind: 'env', rule: 'env-files', access: 'write', action, why: 'Env files hold keys and passwords.', certain: true,
});

/** Matchers, typed as the values they stand for are not. */
const containing = (text: string): unknown => expect.stringContaining(text);
const anyText: unknown = expect.any(String);
/** A text arg of a request's args ('' when absent). */
const textArg = (args: Json, key: string): string => {
  const value = isJsonObject(args) ? args[key] : undefined;
  return typeof value === 'string' ? value : '';
};

let rig: ExecutionRig;
afterEach(async () => { await rig.module.stop(); });

/** A rig with `fs/write` (flags; optionally always asking, editable as given), Alice and Bob, and fs connected. */
async function started(over: { approval?: FnApproval; editable?: FnEditable } = {}): Promise<{ r: ExecutionRig; fs: TestSystem }> {
  rig = await executionRig();
  const record = rig.catalog.add('fs', 'write', write);
  rig.catalog.set(record.name, { decl: { ...record.decl, ...(over.approval === undefined ? {} : { approval: over.approval }), ...(over.editable === undefined ? {} : { editable: over.editable }) } });
  rig.catalog.add('tools', 'writer', writer);
  await rig.store.table('actors').insert({ id: ALICE, kind: 'user', name: 'Alice', about: '', email: 'alice@example.com', role: 'admin', createdAt: 0, disabled: false });
  await rig.store.table('actors').insert({ id: BOB, kind: 'user', name: 'Bob', about: '', email: 'bob@example.com', role: 'admin', createdAt: 0, disabled: false });
  await rig.module.start();
  const fs = rig.connect('fs');
  fs.behaviour.run = () => Promise.resolve({ status: 'done', result: { created: true } });
  // a call touches `.env` when its path says so
  fs.behaviour.flags = (request) => {
    const path = textArg(request.args, 'path');
    return { flags: path.endsWith('.env') ? [flag(path, path.startsWith('keys/') ? 'refuse' : 'ask')] : [] };
  };
  return { r: rig, fs };
}

const input = (turn: Turn, name: QualifiedName, args: Json, key = 'k'): RunInput => ({
  fn: name, args, turn: turn.id, key, actor: ALICE, caller: ALICE, priority: 'interactive', background: false, handlers: [],
});

const lastApproval = (r: ExecutionRig): Approval => {
  const approval = r.bus.of('approval').at(-1)?.approval;
  if (approval === undefined) throw new Error('no approval was published');
  return approval;
};

/** Start an `fs/write` that waits for its card (the fallback asks: a write, called by the agent's actor). */
async function waiting(r: ExecutionRig, args: Json = { path: 'notes.md', text: 'old' }) {
  const turn = await r.turn();
  const started = await r.module.runs.start({ ...input(turn, 'fs/write', args), caller: AGENT });
  await until(() => r.bus.of('approval').length > 0, 'the card');
  return { ...started, approval: lastApproval(r) };
}

describe('approving with edited args', () => {
  it('runs the edited call, keeps the args as sent on the run and the approval, and never remembers the answer', async () => {
    const { r, fs } = await started();
    const { run, settled, approval } = await waiting(r);
    // the card offers the fn's args type to edit
    expect(approval.edit).toEqual({ args: write.args.toJSON() });
    const answered = await r.module.policies.answer(approval.id, { by: ALICE, approve: true, remember: 'always', args: { path: 'notes.md', text: 'new' } });
    expect(answered).toMatchObject({ status: 'approved', edited: { by: ALICE, before: { path: 'notes.md', text: 'old' } } });
    expect(answered.edited?.asked).toBeUndefined();
    expect(answered.decisions.at(-1)?.remember).toBe('once');
    expect(await settled).toMatchObject({ status: 'done' });
    expect(fs.requests[0]?.args).toEqual({ path: 'notes.md', text: 'new' });
    expect(await r.module.runs.get(run)).toMatchObject({ args: { path: 'notes.md', text: 'new' }, edited: { by: ALICE, approval: approval.id, before: { path: 'notes.md', text: 'old' } } });
    expect(await r.store.table('policies').count({})).toBe(0);
    // the edited call's sensitive files were asked about again
    expect(fs.flagged.map((request) => request.args)).toEqual([{ path: 'notes.md', text: 'old' }, { path: 'notes.md', text: 'new' }]);
  });

  it('refuses edited args that do not fit the args type (422), leaving the card and the run as they were', async () => {
    const { r } = await started();
    const { run, approval } = await waiting(r);
    await expect(r.module.policies.answer(approval.id, { by: ALICE, approve: true, remember: 'once', args: { path: 'notes.md', text: 3 } })).rejects.toMatchObject({ status: 422, code: 'ARGS_INVALID' });
    await expect(r.module.policies.answer(approval.id, { by: ALICE, approve: false, remember: 'once', args: { path: 'notes.md', text: 'new' } })).rejects.toMatchObject({ status: 422, code: 'EDIT_NEEDS_APPROVE' });
    expect((await r.store.table('approvals').get(approval.id))?.status).toBe('pending');
    expect(await r.module.runs.get(run)).toMatchObject({ status: 'awaiting-approval', args: { path: 'notes.md', text: 'old' } });
    expect((await r.module.runs.get(run))?.edited).toBeUndefined();
  });

  it('runs the fn\'s own args check on the edited call', async () => {
    const { r, fs } = await started();
    const record = await r.catalog.fn('fs/write');
    if (record === undefined) throw new Error('no fs/write');
    r.catalog.set(record.name, { decl: { ...record.decl, check: { deps: [] } } });
    fs.behaviour.checkArgs = (request) => ({ problems: textArg(request.args, 'text') === 'bad' ? [{ path: 'text', message: 'No bad words.' }] : [] });
    const { approval } = await waiting(r);
    await expect(r.module.policies.answer(approval.id, { by: ALICE, approve: true, remember: 'once', args: { path: 'notes.md', text: 'bad' } })).rejects.toMatchObject({ status: 422, code: 'ARGS_INVALID', message: containing('No bad words.') });
  });

  it('refuses a change to a locked arg, and any change to a fn that is not editable', async () => {
    const locked = await started({ editable: { lock: ['path'] } });
    const first = await waiting(locked.r);
    expect(first.approval.edit?.locked).toEqual(['path']);
    await expect(locked.r.module.policies.answer(first.approval.id, { by: ALICE, approve: true, remember: 'once', args: { path: 'other.md', text: 'old' } })).rejects.toMatchObject({ status: 422, code: 'ARGS_LOCKED' });
    const answered = await locked.r.module.policies.answer(first.approval.id, { by: ALICE, approve: true, remember: 'once', args: { path: 'notes.md', text: 'fine' } });
    expect(answered.status).toBe('approved');
    await locked.r.module.stop();

    const fixed = await started({ editable: false });
    const second = await waiting(fixed.r);
    expect(second.approval.edit).toBeUndefined();
    await expect(fixed.r.module.policies.answer(second.approval.id, { by: ALICE, approve: true, remember: 'once', args: { path: 'notes.md', text: 'new' } })).rejects.toMatchObject({ status: 409, code: 'EDIT_NOT_ALLOWED' });
  });

  it('answers an edit that changed nothing as a plain approval', async () => {
    const { r } = await started();
    const { approval, settled } = await waiting(r);
    const answered = await r.module.policies.answer(approval.id, { by: ALICE, approve: true, remember: 'once', args: { text: 'old', path: 'notes.md' } });
    expect(answered).toMatchObject({ status: 'approved' });
    expect(answered.edited).toBeUndefined();
    expect(await settled).toMatchObject({ status: 'done' });
  });

  it('asks again on a fresh card when the edited call touches sensitive files the card did not list', async () => {
    const { r, fs } = await started();
    const { run, settled, approval } = await waiting(r);
    const again = await r.module.policies.answer(approval.id, { by: ALICE, approve: true, remember: 'once', args: { path: 'app/.env', text: 'KEY=2' } });
    expect(again).toMatchObject({ id: approval.id, status: 'pending', decisions: [], edited: { by: ALICE, before: { path: 'notes.md', text: 'old' }, asked: containing('sensitive files') } });
    expect(again.preview).toMatchObject({ title: 'fs/write touches sensitive files', parts: [{ type: 'flags', flags: [{ path: 'app/.env' }] }] });
    // the fresh card went out, the run waits with the edited args, and nothing ran
    expect(lastApproval(r)).toMatchObject({ id: approval.id, status: 'pending', edited: { asked: anyText } });
    expect(await r.module.runs.get(run)).toMatchObject({ status: 'awaiting-approval', args: { path: 'app/.env', text: 'KEY=2' } });
    expect(fs.requests).toHaveLength(0);
    // approved on the fresh card: it runs as edited, still never remembered
    const answered = await r.module.policies.answer(approval.id, { by: ALICE, approve: true, remember: 'always' });
    expect(answered.decisions.at(-1)?.remember).toBe('once');
    expect(await settled).toMatchObject({ status: 'done' });
    expect(fs.requests[0]?.args).toEqual({ path: 'app/.env', text: 'KEY=2' });
  });

  it('goes ahead when the edited call touches only the sensitive files its card listed', async () => {
    const { r, fs } = await started();
    const { settled, approval } = await waiting(r, { path: 'app/.env', text: 'KEY=1' });
    expect(approval.preview?.parts[0]).toMatchObject({ type: 'flags' });
    const answered = await r.module.policies.answer(approval.id, { by: ALICE, approve: true, remember: 'once', args: { path: 'app/.env', text: 'KEY=2' } });
    expect(answered.status).toBe('approved');
    expect(await settled).toMatchObject({ status: 'done' });
    expect(fs.requests[0]?.args).toEqual({ path: 'app/.env', text: 'KEY=2' });
  });

  it('refuses an edited call a sensitive-file rule refuses, or a policy now denies', async () => {
    const { r } = await started();
    const { approval } = await waiting(r);
    await expect(r.module.policies.answer(approval.id, { by: ALICE, approve: true, remember: 'once', args: { path: 'keys/.env', text: 'x' } })).rejects.toMatchObject({ status: 422, code: 'EDIT_REFUSED' });
    await r.store.table('policies').insert({
      id: mintId('policy'), description: 'No writes', subject: { actor: ALICE }, target: { fn: 'fs/write' }, decision: { effect: 'deny', reason: 'writes are off today' }, priority: 5, createdBy: BOB, createdAt: 0,
    });
    await expect(r.module.policies.answer(approval.id, { by: ALICE, approve: true, remember: 'once', args: { path: 'notes.md', text: 'new' } })).rejects.toMatchObject({ status: 422, code: 'EDIT_REFUSED', message: containing('writes are off today') });
    expect((await r.store.table('approvals').get(approval.id))?.status).toBe('pending');
  });

  it('asks again when the policies now put the edited call to someone else', async () => {
    const { r } = await started();
    const { run, approval } = await waiting(r);
    await r.store.table('policies').insert({
      id: mintId('policy'), description: 'Admins decide writes', subject: { actor: ALICE }, target: { fn: 'fs/write' }, decision: { effect: 'ask', approver: { by: 'admins' } }, priority: 5, createdBy: BOB, createdAt: 0,
    });
    const again = await r.module.policies.answer(approval.id, { by: ALICE, approve: true, remember: 'once', args: { path: 'notes.md', text: 'new' } });
    expect(again).toMatchObject({ status: 'pending', approver: { by: 'admins' }, edited: { asked: containing('Someone else') } });
    expect((await r.module.runs.get(run))?.status).toBe('awaiting-approval');
  });

  it('asks again with a fresh preview when the edited call of a fn that always asks can no longer be undone', async () => {
    const { r, fs } = await started({ approval: { preview: true, remember: true } });
    fs.behaviour.preview = (request) => {
      const text = textArg(request.args, 'text');
      return { preview: { title: `Write ${text.length} characters`, parts: [{ type: 'text', text }], irreversible: text === 'wipe' } satisfies ApprovalPreview };
    };
    const { approval, settled } = await waiting(r);
    expect(approval.preview?.title).toBe('Write 3 characters');
    const fine = await r.module.policies.answer(approval.id, { by: ALICE, approve: true, remember: 'always', args: { path: 'notes.md', text: 'newer' } });
    // a fresh preview of the edited call, kept on the approval the run goes ahead on
    expect(fine).toMatchObject({ status: 'approved', preview: { title: 'Write 5 characters' } });
    expect(fs.previews.map((request) => request.args)).toEqual([{ path: 'notes.md', text: 'old' }, { path: 'notes.md', text: 'newer' }]);
    expect(await settled).toMatchObject({ status: 'done' });
    expect(fs.requests[0]?.approved).toMatchObject({ by: ALICE, preview: { title: 'Write 5 characters' } });
    expect(await r.store.table('policies').count({})).toBe(0);

    const second = await waiting(r, { path: 'notes.md', text: 'old' });
    const again = await r.module.policies.answer(second.approval.id, { by: ALICE, approve: true, remember: 'once', args: { path: 'notes.md', text: 'wipe' } });
    expect(again).toMatchObject({ status: 'pending', preview: { irreversible: true }, edited: { asked: containing("can't be undone") } });
  });

  it('tells the model the args that actually ran', async () => {
    const { r } = await started();
    await r.session();
    const turn = await r.turn({ session: SESSION, text: 'Write notes.md.' });
    r.provider.script(calls([['fs__write', { path: 'notes.md', text: 'old' }]]), says('Done.'));
    const { run } = await r.module.agents.start({
      kind: 'hub/llm', fn: 'tools/writer', args: {}, turn: turn.id, session: SESSION, key: 'answer', actor: ALICE, caller: AGENT, priority: 'interactive', background: false, handlers: [],
    });
    await until(() => r.bus.of('approval').length > 0, 'the card');
    await settle();
    await r.module.policies.answer(lastApproval(r).id, { by: ALICE, approve: true, remember: 'once', args: { path: 'notes.md', text: 'new' } });
    expect(await r.module.runs.wait(run)).toEqual({ status: 'done', result: 'Done.' });
    const sent = JSON.stringify(r.provider.requests.at(-1)?.messages);
    expect(sent).toContain("The person changed this call's args before approving it");
    expect(sent).toContain('text: \\"old\\" → \\"new\\"');
  });
});

describe('the edit rules', () => {
  const pending = (over: Partial<Approval> = {}): Approval => ({
    id: mintId('approval'), run: mintId('run'), fn: 'fs/write', approver: { by: 'turn-user' }, status: 'pending', decisions: [], createdAt: 0, ...over,
  });
  const decl = (editable?: FnEditable) => ({ decl: { args: { name: 'object' }, ...(editable === undefined ? {} : { editable }) } });

  it('offers editing only where it is safe', () => {
    expect(editOffer(decl(), pending(), { a: 1 })).toEqual({ args: { name: 'object' } });
    expect(editOffer(decl({ lock: ['a'] }), pending(), { a: 1 })).toEqual({ args: { name: 'object' }, locked: ['a'] });
    expect(editOffer(decl(false), pending(), { a: 1 })).toBeUndefined();
    expect(editOffer(decl(), pending({ proposed: true }), { a: 1 })).toBeUndefined();
    expect(editOffer(decl(), pending({ status: 'approved' }), { a: 1 })).toBeUndefined();
    expect(editOffer(decl(), pending({ approver: { by: 'hub' } }), { a: 1 })).toBeUndefined();
    expect(editOffer(decl(), pending(), { key: { $secret: 'sec_1' } })).toBeUndefined();
    expect(holdsSealed([{ deep: { $secret: 'x' } }])).toBe(true);
  });

  it('finds the locked args an edit changed', () => {
    expect(lockedChanged({ a: 1, b: 2 }, { a: 1, b: 3 }, ['a'])).toEqual([]);
    expect(lockedChanged({ a: 1, b: 2 }, { b: 2 }, ['a', 'b'])).toEqual(['a']);
    expect(lockedChanged({ a: { x: [1] } }, { a: { x: [2] } }, ['a'])).toEqual(['a']);
  });

  it('asks again for another approver, earlier approvals, new sensitive files, another subject or an irreversible change', () => {
    const card = (over: Partial<ApprovalPreview> = {}): ApprovalPreview => ({ title: 't', parts: [{ type: 'flags', flags: [flag('.env')] }], irreversible: false, ...over });
    const before = pending({ preview: card() });
    expect(askAgain(before, { approver: { by: 'turn-user' }, preview: card() })).toBeUndefined();
    expect(askAgain(before, { approver: { by: 'turn-user' }, preview: undefined })).toBeUndefined();
    expect(askAgain(before, { approver: { by: 'admins' }, preview: card() })).toContain('Someone else');
    expect(askAgain(pending({ preview: card(), decisions: [{ by: BOB, approve: true, remember: 'once', at: 0 }] }), { approver: { by: 'turn-user' }, preview: card() })).toContain('Others approved');
    expect(askAgain(before, { approver: { by: 'turn-user' }, preview: card({ parts: [{ type: 'flags', flags: [flag('.env'), flag('b/.env')] }] }) })).toContain('sensitive files');
    const subject = { kind: 'system-install' as const, system: SystemName.parse('x'), instance: InstanceName.parse('main'), version: '1', manifestHash: 'm', bundleHash: 'b', sourceHash: 's', host: { system: SystemName.parse('fs'), instance: InstanceName.parse('main') } };
    expect(askAgain(pending({ preview: card({ subject }) }), { approver: { by: 'turn-user' }, preview: card({ subject: { ...subject, bundleHash: 'other' } }) })).toContain('binds something else');
    expect(askAgain(before, { approver: { by: 'turn-user' }, preview: card({ irreversible: true }) })).toContain("can't be undone");
  });

  it('says what changed for the model and the card', () => {
    expect(argsChanges({ a: 1, b: { c: 'x' }, d: [1] }, { a: 1, b: { c: 'y' }, e: true })).toEqual([
      { path: 'b.c', before: 'x', after: 'y' }, { path: 'd', before: [1] }, { path: 'e', after: true },
    ]);
    expect(editedReply({ text: 'old' }, { text: 'new' })).toContain('- text: "old" → "new"');
  });
});
