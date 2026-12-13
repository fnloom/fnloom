/**
 * The hooks system's implementation: the `hooks/hook` kind (check, describe, and its run, which is the
 * engine's `runFiring`), the engine (`engine.ts`: started with the system, told when fns change and when runs settle,
 * handed every batch of the hub's `hooks` consumer, stopped with the system), and the chat's fns (`fns.ts`).
 */
import { HOOKS_CONSUMER } from '@fnloom/core';
import type { SystemImpl } from '@fnloom/sdk';
import { HookPayload, type HooksContract } from '../shared/index.ts';
import type { HooksSettings } from './env.ts';
import { Engine, systemClock, type Clock } from './engine.ts';
import { hooksFns } from './fns.ts';
import { describeHook, hookProblems } from './kind.ts';
import type { HooksDb } from './store.ts';

/** Everything the implementation is built from. */
export interface HooksDeps {
  readonly settings: HooksSettings;
  /** The clock the engine and the fns read (a test's fake one); the wall clock by default. */
  readonly clock?: Clock;
  /** The engine, when the caller keeps one (a test that reads its store); made from the settings otherwise. */
  readonly engine?: Engine;
}

/** Build the hooks system's implementation. */
export function createHooksImpl(deps: HooksDeps): SystemImpl<HooksContract['defs'], HooksDb> {
  const clock = deps.clock ?? systemClock;
  const engine = deps.engine ?? new Engine({ settings: deps.settings, clock });
  return {
    kinds: {
      hook: {
        check: (payload, ctx) => {
          const parsed = HookPayload.safeParse(payload);
          return parsed.success ? hookProblems(parsed.data, ctx) : Promise.resolve(parsed.error.issues.map((issue) => `${issue.path.join('.') || 'payload'}: ${issue.message}`));
        },
        describe: (payload, ctx) => describeHook(HookPayload.parse(payload), ctx),
        run: (payload, args, ctx) => engine.runFiring(HookPayload.parse(payload), args, ctx),
      },
    },
    fns: hooksFns({ engine, clock }),
    events: {
      fns: (event, ctx) => engine.fnsChanged(event, ctx),
      run: (event, ctx) => engine.settled(event, ctx),
    },
    // the hub's one consumer for every hook: each event with the hooks it is for
    consumers: { [HOOKS_CONSUMER]: (batch, ctx) => engine.heard(batch, ctx) },
    lifecycle: {
      started: (ctx) => engine.start(ctx),
      configured: (ctx) => { engine.configure(ctx); return Promise.resolve(); },
      stopping: () => engine.stop(),
    },
  };
}
