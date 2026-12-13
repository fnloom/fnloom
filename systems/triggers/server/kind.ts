/**
 * The `triggers/trigger` kind's check and describe (its run is the engine's `runFiring`):
 *
 * - **check**: the target is a fn its owner may run; the check fn, when there is one, is a read; `when` gives a bool,
 *   the check's args the check fn's args and `args` the target's args, each over `event` typed by the payload the
 *   trigger was checked against (`on.payload`), calling no fns; the window key gives text.
 * - **describe**: the trigger fn's own args are `{ event?, events? }` (the engine passes the event it fires on; a
 *   person may run it on an event id), its result the target's (absent when its check said no), and its deps the
 *   target, the check fn, `hub/fns_get` (signatures, read again when it runs) and `hub/event_get` (a run by name reads
 *   its event). Its mode is the target's; its page shows the programs in gin, under the words they were written from.
 */
import type { ExprDef, TypeDef } from '@aeye/gin';
import { KindDescription, type KindFnShape } from '@fnloom/core';
import { hub, type KindCheckCtx } from '@fnloom/sdk';
import { kindCheckLookups } from '@fnloom/sdk/program';
import type { TriggerPayload } from '../shared/types.ts';
import { checkTriggerProgram, eventType, WHEN_RETURNS } from './programs.ts';

/** A trigger fn's own args: the event (or a batch's events) it fires on. */
export const RUN_ARGS: TypeDef = {
  name: 'obj',
  props: {
    event: { type: { name: 'optional', generic: { T: { name: 'text' } } }, docs: 'The event it fires on (`evt_…`): the engine passes it; give one to run it on that event now.' },
    events: { type: { name: 'optional', generic: { T: { name: 'list', generic: { V: { name: 'text' } } } } }, docs: 'A batch\'s events, oldest first.' },
  },
};

/** Problems with a trigger beyond its payload's type, in words; the target's and the check fn's shapes when found. */
export async function triggerProblems(payload: TriggerPayload, ctx: KindCheckCtx): Promise<string[]> {
  const lookups = kindCheckLookups(ctx);
  const problems: string[] = [];
  const target: KindFnShape | undefined = await ctx.fn(payload.do.fn);
  if (target === undefined) problems.push(`do.fn: ${payload.do.fn} is not a fn its owner can run: check its name (as the tools spell it) and that they may use it.`);
  const payloadType = payload.on.payload;
  if (payload.on.when !== undefined) {
    problems.push(...(await checkTriggerProgram(payload.on.when as ExprDef, { returns: WHEN_RETURNS, payload: payloadType, label: 'when' }, lookups)).problems); // eslint-disable-line @typescript-eslint/consistent-type-assertions -- a stored gin program
  }
  if (payload.on.check !== undefined) {
    const check = await ctx.fn(payload.on.check.fn);
    if (check === undefined) problems.push(`check.fn: ${payload.on.check.fn} is not a fn its owner can run.`);
    else if (check.mode !== 'read') problems.push(`check.fn: ${payload.on.check.fn} changes things (${check.mode}); a check only reads. Run it as the trigger's target, or in a code program.`);
    else problems.push(...(await checkTriggerProgram(payload.on.check.args as ExprDef, { returns: check.args, payload: payloadType, label: 'check.args' }, lookups)).problems); // eslint-disable-line @typescript-eslint/consistent-type-assertions -- a stored gin program
  }
  if (payload.window?.key !== undefined) {
    problems.push(...(await checkTriggerProgram(payload.window.key as ExprDef, { returns: { name: 'text' }, payload: payloadType, label: 'window.key' }, lookups)).problems); // eslint-disable-line @typescript-eslint/consistent-type-assertions -- a stored gin program
  }
  if (target !== undefined) {
    problems.push(...(await checkTriggerProgram(payload.do.args as ExprDef, { returns: target.args, payload: payloadType, targetReturns: target.returns, label: 'args' }, lookups)).problems); // eslint-disable-line @typescript-eslint/consistent-type-assertions -- a stored gin program
  }
  return problems;
}

/** A trigger fn's signature and facts, worked out from its payload. */
export async function describeTrigger(payload: TriggerPayload, ctx: KindCheckCtx): Promise<KindDescription> {
  const target = await ctx.fn(payload.do.fn);
  const lookups = kindCheckLookups(ctx);
  const code = async (def: unknown, returns: TypeDef, label: string, targetReturns?: TypeDef): Promise<string | undefined> =>
    (await checkTriggerProgram(def as ExprDef, { returns, payload: payload.on.payload, label, ...(targetReturns === undefined ? {} : { targetReturns }) }, lookups)).code; // eslint-disable-line @typescript-eslint/consistent-type-assertions -- a stored gin program
  const when = payload.on.when === undefined ? undefined : await code(payload.on.when, WHEN_RETURNS, 'when');
  const args = target === undefined ? undefined : await code(payload.do.args, target.args, 'args', target.returns);
  const comment = (text: string | undefined): string => text === undefined ? '' : `// ${text.replace(/\n/g, '\n// ')}\n`;
  const readable = [
    `// Reacts to: ${payload.on.events.join(', ')}`,
    ...(when === undefined ? [] : [`${comment(payload.on.whenAsked)}// Only when:\n${when}`]),
    ...(args === undefined ? [] : [`${comment(payload.do.argsAsked)}// The args ${payload.do.fn} is called with:\n${args}`]),
  ].join('\n\n');
  return KindDescription.parse({
    args: RUN_ARGS,
    returns: { name: 'optional', generic: { T: target?.returns ?? { name: 'any' } } },
    deps: [payload.do.fn, ...(payload.on.check === undefined ? [] : [payload.on.check.fn]), hub.fns.fns_get.name, hub.fns.event_get.name],
    operations: { cancel: true, pause: false, undo: false, background: true },
    // its own work is free; it does what its target does
    effects: { mode: target?.mode ?? 'write', free: true },
    examples: [{ args: { event: 'evt_1' }, note: `Runs it on that event now: ${payload.do.fn} with the args worked out from it.` }],
    readable: { language: 'gin', code: readable },
  });
}

/** `event`'s type for a payload type (the authoring agent and the fns preview with it). */
export { eventType };
