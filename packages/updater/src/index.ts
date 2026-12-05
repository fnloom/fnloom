/**
 * `@fnloom/updater`: what each release ships to install itself. A release's updater is `defineUpdater({ … })`, almost
 * always running the default workflow (`defaultWorkflow`) with any hooks it needs; it has no power of its own: every
 * change is a command on the update control channel, allowed by the capabilities the hub granted it.
 *
 * The compatibility checker (`probes`, `evaluate`, `checkSystem`) is the workflow's plan step, and also ships alone.
 */
import { defaultWorkflow, type WorkflowOutcome } from './workflow.ts';
import type { UpdaterContext } from './context.ts';

export * from './checker.ts';
export * from './context.ts';
export * from './workflow.ts';
export { rollingWorkflow } from './rolling.ts';

/** An updater. */
export interface UpdaterDefinition {
  readonly format: 1;
  readonly version: string;
  readonly controlProtocol: { readonly min: number };
  /** Asked for in the manifest too; the hub grants at most these. */
  readonly capabilities: readonly string[];
  run(u: UpdaterContext): Promise<WorkflowOutcome>;
}

/** Define an updater. */
export function defineUpdater(definition: UpdaterDefinition): UpdaterDefinition {
  return definition;
}

/** The default updater for a version: the default workflow with no hooks. */
export function defaultUpdater(version: string): UpdaterDefinition {
  return defineUpdater({
    format: 1, version, controlProtocol: { min: 1 },
    capabilities: ['read', 'intake', 'drain', 'backup', 'migrate', 'instances', 'frontdoor', 'ask', 'systems', 'progress'],
    run: (u) => defaultWorkflow(u),
  });
}
