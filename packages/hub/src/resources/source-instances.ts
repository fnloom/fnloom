/**
 * The instances a per-instance context source kind (fs) offers to sync from: every instance of the system that isn't
 * removed or turned off by an admin for the whole hub (`InstanceRecord.off`), connected or not, in the rows' order,
 * each with what it is and whether it is connected now.
 */
import { instanceDescription, type InstanceName, type InstanceRecord } from '@fnloom/core';

/** One instance a source can sync from. */
export interface SourceInstanceChoice {
  readonly name: InstanceName;
  readonly description: string;
  readonly connected: boolean;
}

export function sourceInstanceChoices(rows: readonly InstanceRecord[], connected: (instance: InstanceName) => boolean): SourceInstanceChoice[] {
  return rows
    .filter((row) => row.status !== 'removed' && row.off === undefined)
    .map((row) => ({ name: row.instance, description: instanceDescription(row), connected: connected(row.instance) }));
}
