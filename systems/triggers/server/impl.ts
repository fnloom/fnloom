/**
 * The triggers system's implementation: the `triggers/trigger` kind (check, describe, and its run, which is the
 * engine's `runFiring`), the engine (`engine.ts`: started with the system, told when fns change and when runs settle,
 * handed every batch of the hub's `triggers` consumer, stopped with the system), and the chat's fns (`fns.ts`).
 */
import { TRIGGERS_CONSUMER } from '@fnloom/core';
import type { SystemImpl } from '@fnloom/sdk';
import { TriggerPayload, type TriggersContract } from '../shared/index.ts';
import type { TriggersSettings } from './env.ts';
import { Engine, systemClock, type Clock } from './engine.ts';
import { triggersFns } from './fns.ts';
import { describeTrigger, triggerProblems } from './kind.ts';
import type { TriggersDb } from './store.ts';

/** Everything the implementation is built from. */
export interface TriggersDeps {
  readonly settings: TriggersSettings;
  /** The clock the engine and the fns read (a test's fake one); the wall clock by default. */
  readonly clock?: Clock;
  /** The engine, when the caller keeps one (a test that reads its store); made from the settings otherwise. */
  readonly engine?: Engine;
}

/** Build the triggers system's implementation. */
export function createTriggersImpl(deps: TriggersDeps): SystemImpl<TriggersContract['defs'], TriggersDb> {
  const clock = deps.clock ?? systemClock;
  const engine = deps.engine ?? new Engine({ settings: deps.settings, clock });
  return {
    kinds: {
      trigger: {
        check: (payload, ctx) => {
          const parsed = TriggerPayload.safeParse(payload);
          return parsed.success ? triggerProblems(parsed.data, ctx) : Promise.resolve(parsed.error.issues.map((issue) => `${issue.path.join('.') || 'payload'}: ${issue.message}`));
        },
        describe: (payload, ctx) => describeTrigger(TriggerPayload.parse(payload), ctx),
        run: (payload, args, ctx) => engine.runFiring(TriggerPayload.parse(payload), args, ctx),
      },
    },
    fns: triggersFns({ engine, clock }),
    events: {
      fns: (event, ctx) => engine.fnsChanged(event, ctx),
      run: (event, ctx) => engine.settled(event, ctx),
    },
    // the hub's one consumer for every trigger: each event with the triggers it is for
    consumers: { [TRIGGERS_CONSUMER]: (batch, ctx) => engine.heard(batch, ctx) },
    lifecycle: {
      started: (ctx) => engine.start(ctx),
      configured: (ctx) => { engine.configure(ctx); return Promise.resolve(); },
      stopping: () => engine.stop(),
    },
  };
}
