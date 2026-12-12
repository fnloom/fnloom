/** The tasks system's settings, an `@ayepi/env` slice: only where its state folder is; its limits are the config an admin sets in the hub. */
import { env } from '@ayepi/env';
import { systemFields, systemState } from '@fnloom/sdk/server';

export const tasksEnv = env({ ...systemFields() }).add(systemState('tasks'));

/** The tasks system's settings, resolved. */
export type TasksSettings = ReturnType<typeof tasksEnv.parse>;
