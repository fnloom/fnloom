/**
 * The plan agent's settings (`hub/plan_agent`, the agent a plan's research runs), as an admin stores them in the hub
 * option `planAgent` (core's `PlanAgentDef`): its instructions, model and steps, the research limits a run gets by
 * default and the most it may ask, per-source caps, and how staged items are checked against context.
 *
 * The agent itself is a hub-declared llm fn, so it gets the agent loop, its payload, its fn page and its versions for
 * free. The settings are laid over its contract payload (`withPlanAgentDef`) whenever the hub's contract is imported
 * (boot) and whenever they are saved: a save re-imports the hub's manifest with the overlay, so the catalog keeps a new
 * version of the agent (Admin › Fns › its versions; reverting is saving the old settings again). "Reset to default"
 * removes the option and imports the contract's payload again.
 */
import { reject } from '@ayepi/core';
import type { Logger } from '@ayepi/log';
import {
  Json, PLAN_AGENT_DEFAULTS, PLAN_AGENT_FN, PLAN_AGENT_OPTION, PlanAgentDef, splitName, SystemName,
  type ActorId, type FnDecl, type Manifest, type PlanAgentView, type SetPlanAgentArgs,
} from '@fnloom/core';
import { PLAN_AGENT_BASE } from '@fnloom/sdk';
import type { Catalog } from '../catalog/index.ts';
import type { HubStore } from '../store/index.ts';
import { allRows } from '../store/rows.ts';

/** The plan agent's local name in the hub's manifest. */
export const PLAN_AGENT_LOCAL = splitName(PLAN_AGENT_FN).local;

/** The hub's own system. */
const HUB = SystemName.parse('hub');

/** The plan agent's settings with every default (nothing stored). */
export function defaultPlanAgentDef(): PlanAgentDef {
  return PlanAgentDef.parse({});
}

/** A JSON object's fields, or none for anything else. */
function fieldsOf(value: Json | undefined): Record<string, Json> {
  return value !== null && value !== undefined && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

/**
 * The plan agent's declaration with the settings laid over its payload: the admin's instructions (else the built-in
 * ones), model (else none: its research chat takes the Plan agent role's) and steps. Every other part of the payload
 * (its tools) stays the contract's.
 */
export function withPlanAgentDecl(decl: FnDecl, def: PlanAgentDef): FnDecl {
  const { model: _model, ...payload } = fieldsOf(decl.payload);
  return {
    ...decl,
    payload: Json.parse({
      ...payload,
      instructions: def.instructions ?? PLAN_AGENT_BASE,
      maxIterations: def.maxIterations,
      ...(def.model === undefined ? {} : { model: def.model }),
    }),
  };
}

/** The hub's manifest with the plan agent's settings laid over its payload (it is left as it is without the agent). */
export function withPlanAgentDef<M extends Pick<Manifest, 'fns'>>(manifest: M, def: PlanAgentDef): M {
  return { ...manifest, fns: manifest.fns.map((fn) => (fn.name === PLAN_AGENT_LOCAL ? withPlanAgentDecl(fn, def) : fn)) };
}

/** The stored settings, or undefined when an admin stored none. */
export async function storedPlanAgent(store: HubStore): Promise<{ readonly def: PlanAgentDef; readonly setBy: ActorId; readonly updatedAt: number } | undefined> {
  const row = await store.table('hubOptions').get(PLAN_AGENT_OPTION);
  return row?.key === PLAN_AGENT_OPTION ? { def: PlanAgentDef.parse(row.value), setBy: row.setBy, updatedAt: row.updatedAt } : undefined;
}

/** The settings in force: the stored ones (with their defaults), else every default. */
export async function readPlanAgentDef(store: HubStore): Promise<PlanAgentDef> {
  return (await storedPlanAgent(store))?.def ?? defaultPlanAgentDef();
}

/** What the settings need. */
export interface PlanAgentSettingsDeps {
  readonly store: HubStore;
  readonly clock: () => number;
  readonly log: Logger;
  /** The catalog, to import the hub's manifest again with the settings over the agent; absent in tests of this module alone. */
  readonly catalog?: () => Pick<Catalog, 'manifest' | 'importManifest'>;
}

/** The plan agent's settings: read, saved and reset, each save making a new version of the agent. */
export class PlanAgentSettings {
  readonly #deps: PlanAgentSettingsDeps;

  constructor(deps: PlanAgentSettingsDeps) {
    this.#deps = deps;
  }

  /** The settings in force now. */
  def(): Promise<PlanAgentDef> {
    return readPlanAgentDef(this.#deps.store);
  }

  /** The settings as the admin page shows them, with the defaults, the built-in instructions and the agent's versions. */
  async view(): Promise<PlanAgentView> {
    const stored = await storedPlanAgent(this.#deps.store);
    const rows = await allRows(this.#deps.store.table('itemVersions'), { where: { system: HUB, section: 'fns' } });
    const versions = rows
      .filter((row) => row.name === PLAN_AGENT_LOCAL || row.name === PLAN_AGENT_FN)
      .sort((a, b) => b.number - a.number)
      .map((row) => ({ version: String(row.number), at: row.savedAt, ...(row.savedBy === undefined ? {} : { by: row.savedBy }) }));
    return {
      def: stored?.def ?? defaultPlanAgentDef(), stored: stored !== undefined,
      ...(stored === undefined ? {} : { setBy: stored.setBy, updatedAt: stored.updatedAt }),
      base: PLAN_AGENT_BASE, defaults: defaultPlanAgentDef(), versions,
    };
  }

  /** Save the settings (`def`), or put the defaults back (`reset`); the agent is declared again with them either way. */
  async set(args: SetPlanAgentArgs, by: ActorId): Promise<PlanAgentView> {
    if ((args.def === undefined) === (args.reset !== true)) throw reject(422, 'PLAN_AGENT_ARGS', 'give `def` to save the settings, or `reset: true` to put the defaults back');
    const { store, clock, log } = this.#deps;
    if (args.def === undefined) {
      await store.table('hubOptions').remove(PLAN_AGENT_OPTION);
    } else {
      // ceilings under the defaults would lower every run: refused, so the admin sees it at once
      const def = PlanAgentDef.parse(args.def);
      for (const field of ['minutes', 'cost', 'staged', 'questions'] as const) {
        const ceiling = def.ceilings[field];
        const fallback = def.defaults[field] ?? PLAN_AGENT_DEFAULTS.defaults[field];
        if (ceiling !== undefined && fallback > ceiling) throw reject(422, 'PLAN_AGENT_CEILING', `the default ${field} (${String(fallback)}) is over its ceiling (${String(ceiling)})`);
      }
      await store.table('hubOptions').put({ key: PLAN_AGENT_OPTION, value: def, setBy: by, updatedAt: clock() });
    }
    await this.apply();
    log.info('plan.agent.settings', { by, reset: args.def === undefined });
    return this.view();
  }

  /** Declare the agent again with the settings in force (a new version when they changed what it is). */
  async apply(): Promise<void> {
    const catalog = this.#deps.catalog?.();
    if (catalog === undefined) return;
    const manifest = await catalog.manifest(HUB);
    if (manifest === undefined) return;
    const report = await catalog.importManifest(withPlanAgentDef(manifest, await this.def()));
    if (report.refused.length > 0) throw reject(422, 'PLAN_AGENT_REFUSED', report.refused.map((one) => `${one.name}: ${one.problems.join('; ')}`).join(' | '));
  }
}
