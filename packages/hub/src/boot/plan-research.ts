/**
 * A plan's research as the hub runs it (`questions/research.ts`), built over the hub's services once per hub: the
 * systems a person may read with (those they see, each with the read fns they may use and its instances that are on),
 * the plan agent's settings, context owners for groups, and the plan agent's start. `hub/ctx_plan_research` and the
 * research form's endpoint (`planResearchChoices`) both use it.
 */
import { namesModel, type ActorId, type ModelChoice, type QualifiedName } from '@fnloom/core';
import { roleModel } from '../models/roles.ts';
import { HUB_SYSTEM } from '../catalog/availability.ts';
import { PlanResearch, type ResearchSystem } from '../questions/research.ts';
import { sourceInstanceChoices } from '../resources/source-instances.ts';
import { allRows } from '../store/rows.ts';
import type { HubServices } from './index.ts';

/** Each hub's research service, built the first time it is asked for. */
const built = new WeakMap<HubServices, PlanResearch>();

/** The systems a person may research with: seen, live, each with its read fns they may use and its instances that are on. */
export async function researchSystems(hub: HubServices, actor: ActorId): Promise<ResearchSystem[]> {
  const access = await hub.access.scope(actor);
  const rows = (await allRows(hub.store.table('systems'))).filter((row) => row.status !== 'removed' && row.name !== HUB_SYSTEM && access.seesSystem(row.name));
  const out: ResearchSystem[] = [];
  for (const row of rows.sort((a, b) => a.name.localeCompare(b.name))) {
    const fns = (await hub.catalog.fns({ system: row.name, available: true })).filter((fn) => access.seesFn(fn) && access.mayUse(fn));
    const modes = await hub.fns.facts.modes(fns.map((fn) => fn.name));
    const readFns: QualifiedName[] = fns.filter((fn) => modes.get(fn.name) === 'read').map((fn) => fn.name);
    const instances = sourceInstanceChoices(await allRows(hub.store.table('instances'), { where: { system: row.name } }), (instance) => hub.link.connections.connection(row.name, instance) !== undefined)
      .map((one) => ({ name: one.name, title: one.description === '' ? one.name : one.description, connected: one.connected }));
    out.push({ system: row.name, title: row.name, reads: readFns.length, readFns, instances });
  }
  return out;
}

/** The research service of a hub. */
export function planResearchOf(hub: HubServices): PlanResearch {
  const known = built.get(hub);
  if (known !== undefined) return known;
  const made = new PlanResearch({
    store: hub.store, clock: () => hub.clock(), log: hub.log,
    plans: () => hub.resources.questions.plans,
    def: () => hub.resources.questions.planAgent.def(),
    owners: () => hub.resources.owners,
    systems: (actor) => researchSystems(hub, actor),
    agents: () => hub.chat.subagents,
    runs: () => hub.execution.runs,
    // the Plan agent role's model when an admin set one for it (unset, the chat's model answers: its chat takes none)
    roleModel: async (): Promise<ModelChoice | undefined> => {
      const view = await hub.models.roles.get('plan_agent');
      return view.from === 'setting' && view.choice !== undefined ? roleModel(view.choice)?.model : undefined;
    },
    model: async (name) => {
      if ((await hub.store.table('modelCategories').find({ where: { name }, limit: 1 })).items.length > 0) return { choice: { category: name } };
      const offered = (await hub.execution.llm.models()).filter((one) => namesModel(name, one));
      if (offered.length === 0) return { problem: `the hub has no model or model category ${name}: pick one from the list, or leave it out for the plan agent's` };
      if (offered.every((one) => one.blocked !== undefined)) return { problem: `${name} can't keep zero data retention, which this hub requires: pick another model` };
      return { choice: { model: name } };
    },
  });
  built.set(hub, made);
  return made;
}
