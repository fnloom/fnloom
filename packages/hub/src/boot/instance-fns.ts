/**
 * `hub/chat_instances`: the agent asks the person which instances of a fleet a chat uses (`core/records/chat-instances.ts`).
 * It always asks (`approval: { preview: true, remember: false }`): its card lists every instance of the system with
 * what it is and its roots, the ones the agent proposed ticked, and what the person ticks becomes the chat's choice
 * for the system (`Session.instances`). No chat mode, classifier or remembered answer stands in for the person.
 */
import {
  ChatInstancesArgs, instanceDescription, rootLine, type SystemName, type ChatInstancesResult, type GinTypeDef, type InstanceRecord, type ProposalAsk, type Run,
} from '@fnloom/core';
import { hub } from '@fnloom/sdk';
import { fnError, RunRefused } from '../execution/errors.ts';
import type { HubFns } from '../execution/executors.ts';
import type { HubPreview } from '../execution/ports.ts';
import type { HubStore } from '../store/index.ts';
import { allRows } from '../store/rows.ts';
import type { SessionService } from '../chat/index.ts';

/** What the fn reads, each looked up when it runs. */
export interface InstanceFnDeps {
  readonly store: () => HubStore;
  readonly sessions: () => Pick<SessionService, 'chooseInstances'>;
}

/** The system's instances the card lists (not removed, not turned off by an admin), in name order. */
async function instancesOf(store: HubStore, system: SystemName): Promise<InstanceRecord[]> {
  return (await allRows(store.table('instances'), { where: { system } }))
    .filter((row) => row.status !== 'removed' && row.off === undefined)
    .sort((a, b) => a.instance.localeCompare(b.instance));
}

/** Why the call can't be asked about, or undefined when it can. */
function problemOf(run: Pick<Run, 'session'>, args: ChatInstancesArgs, rows: readonly InstanceRecord[]): string | undefined {
  if (run.session === undefined) return `${hub.fns.chat_instances.name} chooses for a chat: there is no chat here.`;
  if (rows.length === 0) return `There is no system ${args.system} with instances.`;
  if (rows.length === 1) return `${args.system} has one instance (${rows[0]?.instance ?? ''}): there is nothing to choose.`;
  const unknown = args.instances.filter((name) => !rows.some((row) => row.instance === name));
  return unknown.length === 0 ? undefined : `${args.system} has no instance ${unknown.join(', ')}: its instances are ${rows.map((row) => row.instance).join(', ')}.`;
}

/** The card's form: every instance a choice, at least one ticked; its value becomes `instances`. */
function pickOf(rows: readonly InstanceRecord[]): ProposalAsk {
  const text: GinTypeDef = { name: 'text' };
  const values = Object.fromEntries(rows.map((row) => [row.instance, row.instance]));
  return { type: { name: 'list', generic: { V: { name: 'enum', generic: { V: text }, options: { values } } }, options: { minLength: 1 } }, into: 'instances', label: 'Use in this chat' };
}

/** A run's card: the system's instances, each with what it is and its roots, the proposed ones ticked. */
export async function chatInstancesPreview(deps: InstanceFnDeps, run: Run): Promise<HubPreview> {
  const parsed = ChatInstancesArgs.safeParse(run.args);
  if (!parsed.success) return { refused: { status: 'failed', error: fnError('caller', 'Name a system and the instances to propose.', 'chat-instances-args') } };
  const args = parsed.data;
  const rows = await instancesOf(deps.store(), args.system);
  const problem = problemOf(run, args, rows);
  if (problem !== undefined) return { refused: { status: 'failed', error: fnError('caller', problem, 'chat-instances-refused') } };
  const lines = rows.map((row) => {
    const roots = (row.roots ?? []).map((root) => `\n  - ${rootLine(root)}`).join('');
    const proposed = args.instances.includes(row.instance) ? ' (proposed)' : '';
    return `- **${row.instance}**${proposed}: ${instanceDescription(row)}${row.description.trim() === '' ? '' : roots}`;
  });
  const parts = [
    ...(args.why === undefined ? [] : [{ type: 'text' as const, text: args.why }]),
    { type: 'text' as const, text: `**${args.system}'s machines**\n\n${lines.join('\n')}` },
    { type: 'text' as const, text: 'Tick the ones this chat should use. You can change it later in the chat’s settings, under Systems.' },
  ];
  const proposed = args.instances.join(' and ');
  return { preview: { title: `Use ${args.system} on ${proposed} in this chat?`, parts, irreversible: false }, ask: pickOf(rows) };
}

/** Register `hub/chat_instances`. */
export function registerInstanceFns(fns: HubFns, deps: InstanceFnDeps): void {
  fns.registerPreview(hub.fns.chat_instances, (run) => chatInstancesPreview(deps, run));
  fns.register(hub.fns.chat_instances, async (args, ctx): Promise<ChatInstancesResult> => {
    const store = deps.store();
    const session = ctx.request.run.session;
    // the card's answer is in the args (the person's ticks); checked again, since an instance may have gone meanwhile
    const asked = ChatInstancesArgs.parse(args);
    const rows = await instancesOf(store, asked.system);
    const problem = problemOf({ session }, asked, rows);
    if (problem !== undefined || session === undefined) throw new RunRefused(fnError('caller', problem ?? 'There is no chat here.', 'chat-instances-refused'));
    await deps.sessions().chooseInstances(session, asked.system, asked.instances);
    return { system: asked.system, instances: [...new Set(asked.instances)] };
  });
}
