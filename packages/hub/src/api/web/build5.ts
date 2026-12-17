/**
 * Build 5's web slices: the approvals of runs (`approvalsSlice`), with their previews, for the runs the person may see
 * or is asked about; and the entries connected systems contribute to a registry (`registriesSlice`), so the app loads
 * the client bundles that draw them. From the owner's feedback, `fnsSlice`: fns and context search, a fn's examples
 * and facts (each only for fns the person sees), the browser's logs and traffic, and the auto classifier setting.
 */
import { plugin } from '@ayepi/plugin';
import { reject } from '@ayepi/core';
import { approvalsSlice, fnsSlice, registriesSlice, type ActorId, type Approval, type FnFacts, type Json, type MyFn, type ContributionView, type QualifiedName, type RunId, type SystemName } from '@fnloom/core';
import type { HubServices } from '../../boot/index.ts';
import { mayView, type FullHandlers, type Viewer } from './access.ts';
import type { systemsPlugin } from './systems.ts';
import type { Asker } from '../../fns/index.ts';
import { seesTypeNamed } from '../../access/scope.ts';
import { pageInstancesFor, systemPagesFor } from './pages.ts';
import { allRows } from '../../store/rows.ts';
import { unavailableBlock } from '../../contextor/views.ts';
import { withEditOffer } from '../../execution/edits.ts';

/** What the approvals read uses. */
export type ApprovalsHub = Pick<HubServices, 'chat' | 'execution' | 'store' | 'catalog'>;

/**
 * The approvals of the named runs, oldest first per run: those of runs the person may see, and those the person is
 * one of the approvers of (an admin asked about a system's own run sees it either way).
 */
export async function approvalsOf(hub: ApprovalsHub, runs: readonly RunId[], user: Viewer): Promise<Approval[]> {
  const out: Approval[] = [];
  for (const id of new Set(runs)) {
    const run = await hub.execution.runs.get(id);
    if (run === undefined) { continue; }
    const page = await hub.store.table('approvals').find({ where: { run: id }, order: [['createdAt', 'asc']], limit: 50 });
    if (page.items.length === 0) { continue; }
    // each with its run's args, so a card away from the chat (the inbox) shows what the call would do, and a pending
    // one with what its card may offer to edit
    const fn = await hub.catalog.fn(run.fn);
    const withArgs = (approval: Approval): Approval => withEditOffer({ ...approval, args: run.args }, fn, run.args);
    if (await mayView(hub, user, run)) { out.push(...page.items.map(withArgs)); continue; }
    const turnUser = (await hub.store.table('turns').get(run.turn))?.user.id ?? run.actor;
    for (const approval of page.items) {
      if ((await hub.chat.approvers.approvers(approval.approver, turnUser)).includes(user.id)) { out.push(withArgs(approval)); }
    }
  }
  return out;
}

/** What the contributions read uses. */
export type ContributionsHub = Pick<HubServices, 'catalog' | 'link' | 'access'>;

/** The entries every connected system the person may see adds to a registry, by system then name. */
export async function contributionsTo(hub: ContributionsHub, registry: QualifiedName, actor: ActorId): Promise<ContributionView[]> {
  const scope = await hub.access.scope(actor);
  const systems = [...new Set<SystemName>(hub.link.connections.connected().map((connection) => connection.system))].sort();
  const out: ContributionView[] = [];
  // build 7: an installed system offers nothing yet, and a component switched off (or waiting for review) is left out
  const off = await hub.link.lifecycle.off('components');
  for (const system of systems) {
    if (!scope.seesSystem(system) || await hub.link.lifecycle.stage(system) === 'installed') { continue; }
    const manifest = await hub.catalog.manifest(system);
    for (const entry of manifest?.contributes ?? []) {
      if (entry.registry === registry && !off.has(`${entry.registry}: ${entry.label}`)) { out.push({ ...entry, system }); }
    }
  }
  return out.sort((a, b) => a.system.localeCompare(b.system) || a.name.localeCompare(b.name));
}

/** What the fns reads use. */
export type FnsHub = Pick<HubServices, 'fns' | 'access' | 'catalog'>;

/** Who a fns read is for. */
async function askerOf(hub: Pick<HubServices, 'access'>, user: Viewer): Promise<Asker> {
  return { actor: user.id, access: await hub.access.scope(user.id) };
}

/**
 * A fn's facts for a person who may see it (404 otherwise, as for a fn that isn't there), naming only the types they
 * may see among those it reads and writes.
 */
export async function factsFor(hub: FnsHub, fn: QualifiedName, args: Json | undefined, user: Viewer): Promise<FnFacts> {
  const [record, access] = await Promise.all([hub.catalog.fn(fn), hub.access.scope(user.id)]);
  if (record === undefined || !access.seesFn(record)) throw reject(404, 'NO_FN', `there is no fn ${fn}`);
  const facts = await hub.fns.facts.facts(fn, args);
  const seen = async (names: readonly QualifiedName[]): Promise<QualifiedName[]> => {
    const kept = await Promise.all(names.map((name) => seesTypeNamed(access, (n) => hub.catalog.type(n), name)));
    return names.filter((_, at) => kept[at] === true);
  };
  return { ...facts, reads: await seen(facts.reads), writes: await seen(facts.writes) };
}

/**
 * The fns model names mean (the one fn name's registry, which reads cut names and those of fns now gone), for the LLM
 * call view: only fns the person may see, or gone ones (whose names are all that is left).
 */
export async function fnsOfModelNames(hub: Pick<HubServices, 'access' | 'catalog'>, names: readonly string[], user: Viewer): Promise<Record<string, QualifiedName>> {
  const [{ index }, access] = await Promise.all([hub.catalog.modelNames(), hub.access.scope(user.id)]);
  // one batch for every name the view asks about
  const found = await index.fnsOf([...new Set(names)]);
  const out: Record<string, QualifiedName> = {};
  for (const [name, fn] of found) {
    const record = await hub.catalog.fn(fn);
    if (record === undefined || access.seesFn(record)) { out[name] = fn; }
  }
  return out;
}

/**
 * The fns a person saved (`myFns`, their My fns page): every fn whose sharing names them its owner (a save makes the person its owner and
 * writes that row), newest change first, with who may use it and whether it can run now, in the hub's words.
 */
export async function myFnsOf(hub: Pick<HubServices, 'access' | 'catalog' | 'store'>, user: Viewer): Promise<MyFn[]> {
  const [rows, scope] = await Promise.all([allRows(hub.store.table('access')), hub.access.scope(user.id)]);
  const out: MyFn[] = [];
  for (const row of rows) {
    if (row.target.kind !== 'fn' || row.sharing.owner !== user.id) continue;
    const record = await hub.catalog.fn(row.target.fn);
    if (record === undefined) continue;
    const block = record.disabled ? `${record.name} is switched off` : unavailableBlock(record, scope)?.reason;
    out.push({
      name: record.name, system: record.system, kind: record.decl.kind, description: record.decl.description, visibility: row.sharing.visibility,
      available: block === undefined, ...(block === undefined ? {} : { blocked: block }), updatedAt: record.updatedAt,
    });
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt);
}

/** The build 5 plugins. Require the systems plugin, which binds `hubAuth`. */
export function build5Plugins(hub: HubServices, systems: ReturnType<typeof systemsPlugin>) {
  return [
    plugin({ name: 'web.fns', spec: fnsSlice, requires: [systems] })
      .handlers((): FullHandlers<typeof fnsSlice> => ({
        searchFns: async ({ data, user }) => hub.fns.search.search(data, await askerOf(hub, user)),
        fnExamples: async ({ data, user }) => hub.fns.examples.page(data, await askerOf(hub, user)),
        fnFacts: ({ data, user }) => factsFor(hub, data.fn, data.args, user),
        fnsOfModelNames: ({ data, user }) => fnsOfModelNames(hub, data.names, user),
        myFns: ({ user }) => myFnsOf(hub, user),
        clientLogs: ({ data, user }) => hub.fns.clientLogs.write(user.id, data),
        autoClassifier: () => hub.fns.classifier.setting(),
        setAutoClassifier: ({ data, user }) => hub.fns.classifier.set(data, user.id),
      })),
    plugin({ name: 'web.approvals', spec: approvalsSlice, requires: [systems] })
      .handlers((): FullHandlers<typeof approvalsSlice> => ({ approvals: ({ data, user }) => approvalsOf(hub, data.runs, user) })),
    plugin({ name: 'web.registries', spec: registriesSlice, requires: [systems] })
      .handlers((): FullHandlers<typeof registriesSlice> => ({
        contributions: ({ data, user }) => contributionsTo(hub, data.registry, user.id),
        systemPages: ({ user }) => systemPagesFor(hub, user),
        systemInstances: ({ data, user }) => pageInstancesFor(hub, user, data.system),
      })),
  ] as const;
}
