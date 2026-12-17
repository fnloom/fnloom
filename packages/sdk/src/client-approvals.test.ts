/**
 * The approval-component slot (`client({ approvals })`): a fn's own component gets the waiting call's args decoded with
 * the fn's gin types, answers through the app's path with edited args encoded with the same types, declines with a
 * reason, and gives no view without a component or to args that don't fit. `editable: false` and `{ lock }` reach the
 * fn's declaration.
 */
import { mintId, QualifiedName, type Json, type Remember } from '@fnloom/core';
import { describe, expect, it } from 'vitest';
import { h } from 'vue';
import { client, type ApprovalOutcome, type ApprovalViewOf, type WireViews } from './client.ts';
import { ClientRuntime, type ClientBridge } from './client-runtime.ts';
import { fn } from './fn.ts';
import { fnDecl } from './manifest.ts';
import { g } from './gin.ts';
import { system } from './system.ts';

const notes = system('notes', { description: 'Notes.' }).with({
  fns: {
    write: fn({ description: 'Write a note.', args: g.obj({ title: g.text(), due: g.timestamp() }), returns: g.obj({ ok: g.bool() }) }),
    pin: fn({ description: 'Pin.', args: g.obj({ id: g.text(), why: g.text() }), returns: g.bool(), editable: { lock: ['id'] } }),
    burn: fn({ description: 'Burn.', args: g.obj({ id: g.text() }), returns: g.bool(), editable: false }),
  },
});

const bridge: ClientBridge = {
  online: () => true,
  act: () => Promise.resolve(mintId('delivery')),
  submit: () => Promise.resolve(mintId('delivery')),
  invoke: () => Promise.resolve(mintId('run')),
  follow: () => Promise.resolve(true),
};

// typed by the contract: the args are the fn's own (a Date for a timestamp), and approve takes them back the same way
const WriteCard = (view: ApprovalViewOf<typeof notes, 'write'>) => h('button', {
  onClick: () => void view.approve({ args: { ...view.args, title: view.args.title.toUpperCase() } }),
}, `${view.args.title} by ${view.args.due.toISOString()}`);

const due = '2026-12-17T09:00:00.000Z';

function wire(answers: { approve: boolean; args?: Json; remember?: Remember; reason?: string }[], args: Json = { title: 'Buy milk', due }): WireViews['approval'] {
  return {
    approval: mintId('approval'), run: mintId('run'), fn: QualifiedName.parse('notes/write'), args, preview: undefined,
    argsType: { name: 'object' }, editable: true, locked: [], rememberable: false, irreversible: false, asker: undefined,
    answer: (input): Promise<ApprovalOutcome> => { answers.push({ ...input }); return Promise.resolve({ status: input.approve ? 'approved' : 'denied' }); },
  };
}

function runtime(): ClientRuntime {
  const loaded = new ClientRuntime(bridge);
  loaded.register(client(notes, { approvals: { fns: { write: WriteCard } } }));
  return loaded;
}

describe('client({ approvals })', () => {
  it("gives a fn's approval component its args decoded, and encodes edited args on the way back", async () => {
    const answers: { approve: boolean; args?: Json; remember?: Remember; reason?: string }[] = [];
    const loaded = runtime();
    expect(loaded.drawsApproval(QualifiedName.parse('notes/write'))).toBe(true);
    const view = loaded.approvalView(wire(answers));
    expect(view?.component).toBe(WriteCard);
    const props = view?.props;
    expect(props?.args).toEqual({ title: 'Buy milk', due: new Date(due) });
    expect(Object.keys(props?.system.run ?? {})).toEqual(['write', 'pin', 'burn']);
    await expect(props?.approve({ args: { title: 'BUY MILK', due: new Date(due) }, remember: 'once' })).resolves.toEqual({ status: 'approved' });
    await expect(props?.approve()).resolves.toEqual({ status: 'approved' });
    await expect(props?.decline('not today')).resolves.toEqual({ status: 'denied' });
    expect(answers).toEqual([
      { approve: true, args: { title: 'BUY MILK', due }, remember: 'once' },
      { approve: true },
      { approve: false, reason: 'not today' },
    ]);
  });

  it('rejects edited args that do not fit the fn before anything is sent', async () => {
    const answers: { approve: boolean }[] = [];
    const props = runtime().approvalView(wire(answers))?.props;
    await expect(props?.approve({ args: { title: 3 } })).rejects.toThrow();
    expect(answers).toEqual([]);
  });

  it('gives no view without a component, or to args that do not fit', () => {
    const loaded = runtime();
    expect(loaded.drawsApproval(QualifiedName.parse('notes/pin'))).toBe(false);
    expect(loaded.approvalView({ ...wire([]), fn: QualifiedName.parse('notes/pin') })).toBeUndefined();
    expect(loaded.approvalView(wire([], { title: 'x', due: 'not a time' }))).toBeUndefined();
  });

  it("puts a fn's editable choice in its declaration: absent, locked args, or never", () => {
    expect(fnDecl('write', notes.defs.fns.write).editable).toBeUndefined();
    expect(fnDecl('pin', notes.defs.fns.pin).editable).toEqual({ lock: ['id'] });
    expect(fnDecl('burn', notes.defs.fns.burn).editable).toBe(false);
  });
});
