/**
 * What a system may learn about the hub and tell its audit log. Nothing here names a system.
 *
 * - `hubCapabilities` (the base): the hub's capabilities by name (`Capabilities.list`), so a system offers only what the
 *   hub has (an audit trail when it has `audit.systems`).
 * - `systemAudit` (the `audit` grant, `ctx.audit`): an entry for the audit log. On a hub with `audit.systems` (the
 *   extension that turns it on keeps what systems record: fnloom Enterprise's audit log) it is published as the
 *   auditable `system.audit` event and answered `recorded: true`; on any other hub, `audit.export` alone included (an
 *   audit log that doesn't keep systems' entries, such as fnloom Pro's), it is answered `recorded: false`, never
 *   refused for that. From a run it carries
 *   the run's person as its caller, outside one the system's own actor.
 */
import { reject as refuse, spec } from '@ayepi/core';
import type { Logger } from '@ayepi/log';
import { plugin } from '@ayepi/plugin';
import {
  hubLinkSpec, instanceLabel, isSettled,
  type ActorId, type Capabilities, type HubCapabilityList, type LinkSession, type SystemAudited, type SystemAuditRequest,
} from '@fnloom/core';
import type { EventBus } from '../bus.ts';
import { runIsOf, type LinkHandler } from '../execution/link-handlers.ts';
import type { HubStore } from '../store/index.ts';

const endpoints = hubLinkSpec.endpoints;

/** The slice of the hub link this module answers. */
export const SYSTEM_AUDIT_SPEC = spec({ endpoints: { hubCapabilities: endpoints.hubCapabilities, systemAudit: endpoints.systemAudit } });

/** An endpoint this module answers. */
export type SystemAuditEndpoint = keyof (typeof SYSTEM_AUDIT_SPEC)['endpoints'];

/** The capability that says the hub's audit log keeps what systems record (not just that it has an audit log). */
export const SYSTEMS_AUDIT_CAPABILITY = 'audit.systems';

/** What the module reads and does, each looked up when a call arrives. */
export interface SystemAuditDeps {
  readonly store: () => HubStore;
  readonly capabilities: () => Pick<Capabilities, 'has' | 'list'>;
  readonly bus: () => Pick<EventBus, 'publish'>;
  readonly clock: () => number;
  readonly log: Pick<Logger, 'info'>;
}

/** The hub's capabilities, and systems' entries for its audit log. */
export class SystemAudit {
  readonly #deps: SystemAuditDeps;

  constructor(deps: SystemAuditDeps) {
    this.#deps = deps;
  }

  /** The hub's capabilities by name. */
  capabilities(): HubCapabilityList {
    return { capabilities: [...this.#deps.capabilities().list()] };
  }

  /** Publish an entry for the audit log when the hub keeps systems' entries; say whether it did. */
  async audit(link: LinkSession, input: SystemAuditRequest): Promise<SystemAudited> {
    const caller = await this.#caller(link, input);
    if (!this.#deps.capabilities().has(SYSTEMS_AUDIT_CAPABILITY)) return { recorded: false };
    const { entry } = input;
    this.#deps.bus().publish('system.audit', {
      system: link.system, instance: link.instance, caller, action: entry.action, target: { type: entry.target.type, id: entry.target.id }, at: this.#deps.clock(),
      ...(entry.actor === undefined ? {} : { actor: entry.actor }),
      ...(input.run === undefined ? {} : { run: input.run }),
      ...(entry.detail === undefined ? {} : { detail: entry.detail }),
    });
    this.#deps.log.info('system.audited', { system: link.system, action: entry.action, type: entry.target.type });
    return { recorded: true };
  }

  /** Whom the entry comes from: the person the run is for (refused unless it is this instance's and still acting), else the system's actor. */
  async #caller(link: LinkSession, input: SystemAuditRequest): Promise<ActorId> {
    const store = this.#deps.store();
    if (input.run !== undefined) {
      const run = await store.table('runs').get(input.run);
      if (run === undefined || !runIsOf(run, link)) throw refuse(403, 'NOT_YOUR_RUN', `run ${input.run} is not ${instanceLabel(link)}'s`);
      if (isSettled(run.status)) throw refuse(403, 'RUN_SETTLED', `run ${input.run} has settled`);
      return (await store.table('turns').get(run.turn))?.user.id ?? run.actor;
    }
    const actor = (await store.table('systems').get(link.system))?.actor;
    if (actor === undefined) throw refuse(403, 'NO_SYSTEM_ACTOR', `${link.system} has no actor to record as`);
    return actor;
  }
}

/** The handlers: each endpoint's body handed to its `SystemAudit` method. */
export function systemAuditHandlers(audit: SystemAudit): { [K in SystemAuditEndpoint]: LinkHandler<K> } {
  return {
    hubCapabilities: () => audit.capabilities(),
    systemAudit: ({ data, link }) => audit.audit(link, data),
  };
}

/** The module as a link plugin. */
export function systemAuditPlugin(deps: SystemAuditDeps) {
  const audit = new SystemAudit(deps);
  return plugin({ name: 'link.system-audit', spec: SYSTEM_AUDIT_SPEC }).handlers(() => systemAuditHandlers(audit));
}
