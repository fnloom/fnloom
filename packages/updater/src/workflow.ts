/**
 * The default updater's workflow with a brief stop (the old hub stops, the new one starts on the same data). The
 * side-by-side handover comes later; this one never needs two hubs at once.
 *
 *   plan     the compatibility check; a `block` ends it before anything changes
 *   confirm  when the update changes data or the check warns: the person who installs it says go ahead (or not)
 *   stage    the hub downloads the runtime named in the verified manifest, checks its hashes, unpacks it
 *   backup   a copy of the database
 *   hold     the old hub takes no new work; what runs finishes (up to drainSoft, 1 hour)
 *   switch   the launcher stops the old hub and starts the new one; if it doesn't start and get ready, the launcher
 *            starts the old one again by itself
 *   current  the new version becomes the one the launcher starts from now on (first, so a restart never runs the old
 *            code on data the new one migrated)
 *   finish   the new hub records the update done
 *
 * Anything that fails before the switch releases the holds, so the old hub carries on. Anything that fails after it
 * leaves the new version running and ends as `done-with-problems`, never `failed`. What the hub and the launcher
 * answer is read strictly: an answer that isn't what a step needs stops the update (it never goes on with a guess).
 */
import { CheckReport } from '@fnloom/core';
import { z } from 'zod';
import { UpdateStop, type UpdaterContext } from './context.ts';
import { rollingWorkflow } from './rolling.ts';

/**
 * Hooks a release adds to the default workflow, at the manifest's hook points. With the brief stop the new version
 * migrates as it starts, so `afterMigrate` runs once it is up (with `afterSwitch`), and `afterDrain`/`beforeSwitch` run
 * once the old version has finished its work, before it stops. `later` names data steps the new version ships, run
 * by the new hub once no older hub can still use the data (after the probation, `later.schedule`): contract steps and
 * clean-ups. The rolling workflow (`rolling.ts`) runs `afterDrain` and `beforeSwitch` at its own points.
 */
export interface WorkflowHooks {
  readonly beforeBackup?: (u: UpdaterContext) => Promise<void>;
  readonly beforeMigrate?: (u: UpdaterContext) => Promise<void>;
  readonly afterDrain?: (u: UpdaterContext) => Promise<void>;
  readonly beforeSwitch?: (u: UpdaterContext) => Promise<void>;
  readonly afterMigrate?: (u: UpdaterContext) => Promise<void>;
  readonly afterSwitch?: (u: UpdaterContext) => Promise<void>;
  /** Data step ids for the new version to run later. */
  readonly later?: readonly string[];
}

/** How the default workflow polls. */
export interface WorkflowOptions {
  readonly hooks?: WorkflowHooks;
  /** How often to look at the drain (ms). */
  readonly every?: number;
}

/** What the workflow ended with. */
export interface WorkflowOutcome {
  readonly state: 'done' | 'failed' | 'cancelled' | 'done-with-problems';
  readonly outcome: string;
  readonly report?: CheckReport;
}

/** What staging, the drain and the switch answer (a dry run only describes, and isn't read). */
const Staged = z.object({ path: z.string().min(1) });
const Drain = z.object({ settled: z.boolean(), left: z.number().int().min(0) });
const Started = z.object({ ok: z.boolean(), reason: z.string().optional(), restored: z.boolean().optional() });
/** A container platform's answer: it starts the new version itself (`platform.ts` in the hub). */
const Platform = z.object({ status: z.literal('platform'), request: z.unknown() });

/** Read an answer a step needs; one that isn't stops the update. */
function answer<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new UpdateStop('failed', `The update stopped: ${what} answered something it didn't expect.`);
  return parsed.data;
}

/** Run the default workflow. */
export async function defaultWorkflow(u: UpdaterContext, options: WorkflowOptions = {}): Promise<WorkflowOutcome> {
  // beside the running version, without a stop, when the hub found it can be (`rolling.ts`)
  if (u.plan.rolling) return rollingWorkflow(u, options);
  const every = options.every ?? 2_000;
  const plan = u.plan;
  let switched = false;
  let current = false;
  let held = false;
  let report: CheckReport | undefined;
  try {
    const checked = CheckReport.parse(await u.step('plan', async () => {
      const made = await u.check();
      await u.command('hub', 'progress.report', { step: 'plan', report: made });
      return made;
    }));
    report = checked;
    if (checked.verdict === 'block' || (plan.blockOnWarn && checked.verdict === 'warn')) {
      const blocking = checked.items.filter((item) => item.level === 'block' || (plan.blockOnWarn && item.level === 'warn')).map((item) => item.title);
      throw new UpdateStop('failed', `It can't be installed yet: ${blocking.join('; ')}`);
    }

    if (!plan.confirmed && (plan.combined.destructive.length > 0 || checked.verdict === 'warn')) {
      const answer = await u.step('confirm', async () => u.ask({
        id: 'go-ahead', to: 'installer',
        title: `Install fnloom ${plan.to} now?`,
        why: [
          ...plan.combined.destructive.map((change) => change.what),
          ...checked.items.filter((item) => item.level === 'warn').map((item) => item.title),
          'A copy of your data is made first. fnloom stops for a short while and starts again.',
        ].join(' '),
        type: { name: 'enum', generic: { V: { name: 'text' } }, options: { values: { 'Install now': 'install', 'Not now': 'cancel' } } },
        default: 'install',
      }));
      if (answer !== 'install') throw new UpdateStop('cancelled', 'Not installed: the person who started it chose not now.');
    }

    const stagedAnswer = await u.step('stage', () => u.command('hub', 'runtime.stage', { version: plan.to }));
    const runtime = plan.dryRun ? '' : answer(Staged, stagedAnswer, 'getting the new version ready').path;
    await options.hooks?.beforeBackup?.(u);
    const backup = await u.step('backup', () => u.command('hub', 'backup.make', {}));
    // a database the organization backs up itself: an admin confirms a backup exists before anything changes
    const confirm = z.object({ confirm: z.string() }).safeParse(backup);
    if (!plan.dryRun && confirm.success) {
      const yes = await u.step('backup-confirmed', () => u.waitFor(confirm.data.confirm));
      if (yes !== true) throw new UpdateStop('cancelled', 'Not installed: nobody confirmed a backup of the database.');
    }
    await options.hooks?.beforeMigrate?.(u);

    // the old hub takes no new work and finishes what it runs, up to drainSoft; past it, what is left goes the way a
    // restart takes it (runs come back on the new hub)
    held = true;
    await u.step('hold', async () => {
      await u.command('hub', 'intake.hold', { what: 'work', reason: `updating to ${plan.to}` });
      return u.command('hub', 'drain.start', { soft: plan.timeouts.drainSoft, hard: plan.timeouts.drainHard });
    });
    await u.step('drain', async () => {
      if (plan.dryRun) return { settled: true };
      const until = u.now() + plan.timeouts.drainSoft;
      for (;;) {
        const status = answer(Drain, await u.command('hub', 'drain.status', {}), 'the old version, asked what it was still running,');
        if (status.settled || u.now() >= until) return { settled: status.settled, left: status.left };
        await u.sleep(every);
      }
    });

    await options.hooks?.afterDrain?.(u);
    await options.hooks?.beforeSwitch?.(u);
    const startedAnswer = await u.step('switch', () => u.command('launcher', 'instance.start', {
      runtime, version: plan.to, mode: 'active', replace: 'active', start: plan.timeouts.start, ready: plan.timeouts.ready,
    }));
    const platform = Platform.safeParse(startedAnswer);
    if (!plan.dryRun && platform.success) {
      // a container platform starts the new version (Helm, GitOps): wait for a hub of it to say it runs
      await u.step('platform', async () => {
        await u.progress('platform', `Waiting for the platform to start fnloom ${plan.to}`);
        const until = u.now() + plan.timeouts.start;
        for (;;) {
          const hubs = z.array(z.object({ version: z.string() }).loose()).safeParse(await u.command('hub', 'instances.list', {}).catch(() => []));
          if (hubs.success && hubs.data.some((hub) => hub.version === plan.to)) return { running: plan.to };
          if (u.now() >= until) throw new UpdateStop('failed', `fnloom ${plan.to} didn't appear within ${String(Math.round(plan.timeouts.start / 60_000))} minutes: apply the upgrade (${JSON.stringify(platform.data.request)}) and try again.`);
          await u.sleep(every);
        }
      });
    } else if (!plan.dryRun) {
      const started = answer(Started, startedAnswer, 'the launcher, asked to start the new version,');
      if (!started.ok) {
        const reason = started.reason ?? 'no reason given';
        throw new UpdateStop('failed', started.restored === false
          ? `The new version didn't start, and fnloom ${plan.from} didn't start again by itself either: ${reason}. Start fnloom again (fnloom start, or the desktop app).`
          : `The new version didn't start, so fnloom is back on ${plan.from}: ${reason}`);
      }
    }
    switched = true;
    // the version that starts from now on, before anything else that might fail
    await u.step('current', () => u.command('launcher', 'runtime.current', { version: plan.to }));
    current = true;
    await options.hooks?.afterMigrate?.(u);
    await options.hooks?.afterSwitch?.(u);
    const later = options.hooks?.later ?? [];
    if (later.length > 0) await u.step('later', () => u.command('hub', 'later.schedule', { steps: [...later] }));
    const outcome = plan.dryRun ? `A dry run: nothing was changed. It would update to ${plan.to} with a short stop.` : `Updated to ${plan.to}.`;
    await u.step('finish', () => u.command('hub', 'update.finish', { state: 'done', outcome }));
    return { state: 'done', outcome, report };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (switched) {
      // the new version serves: make sure it is also the one that starts next, then say what didn't finish
      if (!current) current = await u.command('launcher', 'runtime.current', { version: plan.to }).then(() => true, () => false);
      const outcome = current
        ? `fnloom ${plan.to} is running, but the update didn't finish cleanly: ${message}`
        : `fnloom ${plan.to} is running, but it couldn't be made the version that starts next time (${message}): the next start may run ${plan.from} again.`;
      await u.command('hub', 'update.finish', { state: 'done-with-problems', outcome }).catch(() => undefined);
      return { state: 'done-with-problems', outcome, ...(report === undefined ? {} : { report }) };
    }
    const state = error instanceof UpdateStop ? error.state : 'failed';
    // before the switch the old hub carries on: its holds go (they would lapse by themselves too)
    if (held) await u.command('hub', 'intake.resume', { what: 'work' }).catch(() => undefined);
    await u.command('hub', 'update.finish', { state, outcome: message }).catch(() => undefined);
    return { state, outcome: message, ...(report === undefined ? {} : { report }) };
  }
}
