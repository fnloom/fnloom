/**
 * The default updater's rolling workflow: the new version starts beside the old one on the same data and takes over
 * without a stop (the hub chose it: every version on the path allows it, and a launcher with a front door runs it).
 *
 *   plan       the compatibility check; a `block` ends it before anything changes
 *   confirm    when the update changes data or the check warns: the person who installs it says go ahead (or not)
 *   stage      the hub downloads the runtime named in the verified manifest, checks its hashes, unpacks it
 *   backup     a copy of the database
 *   standby    the launcher starts the new version beside the old one: it migrates and serves, but takes no work
 *   gate       its readiness gate passes (the launcher checks it again before it switches)
 *   switch     the front door sends new connections to it; open ones stay where they are
 *   activate   it takes work, scheduled jobs and the systems it runs
 *   current    it becomes the version that starts from now on
 *   drain      the old hub hands its work over: windows and systems move, agent runs at their next step, what is
 *              running there finishes (up to drainSoft, 1 hour); past that it is stopped and its runs come back on the
 *              new hub the way a restart brings them back
 *   retire     the launcher stops the old hub
 *   probation  the new hub is watched for a while (5 minutes)
 *   finish     the new hub records the update done
 *
 * Before the switch, anything that fails stops the new hub and leaves the old one as it was. After it, a new hub that
 * stops answering while the old one still runs sends everyone back to the old one (the launcher does this by itself
 * too), and the update ends as rolled back; once the old one has stopped, a problem ends as `done-with-problems`.
 */
import { CheckReport } from '@fnloom/core';
import { z } from 'zod';
import { UpdateStop, type ControlTarget, type UpdaterContext } from './context.ts';
import type { WorkflowOptions, WorkflowOutcome } from './workflow.ts';

/** What the launcher and the hubs answer (a dry run only describes, and isn't read). */
const Staged = z.object({ path: z.string().min(1) });
const Instances = z.array(z.object({ id: z.string(), role: z.string(), version: z.string() }));
const Standby = z.object({ ok: z.boolean(), id: z.string().optional(), boot: z.string().optional(), reason: z.string().optional() });
const Gate = z.object({ ready: z.boolean(), reason: z.string().optional(), items: z.array(z.object({ id: z.string(), ok: z.boolean() })).optional() });
const Drain = z.object({ settled: z.boolean(), left: z.number().int().min(0) });
const Health = z.object({ ok: z.boolean() });

/** Read an answer a step needs; one that isn't stops the update. */
function answer<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new UpdateStop('failed', `The update stopped: ${what} answered something it didn't expect.`);
  return parsed.data;
}

/** Thrown when everyone went back to the old version. */
class WentBack extends Error {}

/** Health checks in a row the new hub may fail during the drain before everyone goes back to the old one. */
const UNHEALTHY_AFTER = 3;

/** Run the rolling workflow. */
export async function rollingWorkflow(u: UpdaterContext, options: WorkflowOptions = {}): Promise<WorkflowOutcome> {
  const every = options.every ?? 2_000;
  const plan = u.plan;
  const dry = plan.dryRun;
  let report: CheckReport | undefined;
  /** The old hub and the new one (the launcher's instance ids). */
  let oldId: string | undefined;
  let newId: string | undefined;
  let switched = false;
  let retired = false;
  const old = (): ControlTarget => (oldId === undefined ? 'hub' : `instance:${oldId}`);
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
      const chosen = await u.step('confirm', async () => u.ask({
        id: 'go-ahead', to: 'installer',
        title: `Install fnloom ${plan.to} now?`,
        why: [
          ...plan.combined.destructive.map((change) => change.what),
          ...checked.items.filter((item) => item.level === 'warn').map((item) => item.title),
          'A copy of your data is made first. fnloom keeps running while it updates: the new version starts beside this one and takes over.',
        ].join(' '),
        type: { name: 'enum', generic: { V: { name: 'text' } }, options: { values: { 'Install now': 'install', 'Not now': 'cancel' } } },
        default: 'install',
      }));
      if (chosen !== 'install') throw new UpdateStop('cancelled', 'Not installed: the person who started it chose not now.');
    }

    const stagedAnswer = await u.step('stage', () => u.command('hub', 'runtime.stage', { version: plan.to }));
    const runtime = dry ? '' : answer(Staged, stagedAnswer, 'getting the new version ready').path;
    await options.hooks?.beforeBackup?.(u);
    const backup = await u.step('backup', () => u.command('hub', 'backup.make', {}));
    // a database the organization backs up itself: an admin confirms a backup exists before anything changes
    const confirm = z.object({ confirm: z.string() }).safeParse(backup);
    if (!dry && confirm.success) {
      const yes = await u.step('backup-confirmed', () => u.waitFor(confirm.data.confirm));
      if (yes !== true) throw new UpdateStop('cancelled', 'Not installed: nobody confirmed a backup of the database.');
    }
    await options.hooks?.beforeMigrate?.(u);

    // the hub running now, by the launcher's name for it
    const listed = await u.step('instances', () => u.command('launcher', 'launcher.instances', {}));
    oldId = dry ? undefined : answer(Instances, listed, 'the launcher, asked which hubs run,').find((one) => one.role === 'active')?.id;
    if (!dry && oldId === undefined) throw new UpdateStop('failed', 'The update stopped: the launcher runs no hub to update.');

    const standbyAnswer = await u.step('standby', async () => {
      await u.command('hub', 'progress.report', { step: 'standby', message: `Starting fnloom ${plan.to} beside ${plan.from}` });
      return u.command('launcher', 'instance.start', { runtime, version: plan.to, mode: 'standby', start: plan.timeouts.start });
    });
    let boot: string | undefined;
    if (!dry) {
      const standby = answer(Standby, standbyAnswer, 'the launcher, asked to start the new version,');
      if (!standby.ok || standby.id === undefined) throw new UpdateStop('failed', `The new version didn't start, so nothing changed: you're still on ${plan.from}. ${standby.reason ?? ''}`.trim());
      newId = standby.id;
      boot = standby.boot;
    }

    const gateAnswer = await u.step('gate', () => u.command('launcher', 'instance.ready', { id: newId ?? '', timeout: plan.timeouts.ready }));
    if (!dry) {
      const gate = answer(Gate, gateAnswer, 'the new version, asked whether it is ready,');
      const failing = (gate.items ?? []).filter((item) => !item.ok).map((item) => item.id);
      const why = [gate.reason, failing.length > 0 ? `Not ready: ${failing.join(', ')}.` : undefined].filter((one) => one !== undefined).join(' ');
      if (!gate.ready) throw new UpdateStop('failed', `The new version wasn't ready, so nothing changed: you're still on ${plan.from}.${why === '' ? '' : ` ${why}`}`);
    }
    // the new version migrated as it started
    await options.hooks?.afterMigrate?.(u);

    await options.hooks?.beforeSwitch?.(u);
    await u.step('switch', async () => {
      await u.command('hub', 'progress.report', { step: 'switch', message: `Moving to fnloom ${plan.to}` });
      return u.command('launcher', 'frontdoor.switch', { to: newId ?? '' });
    });
    switched = true;
    await u.step('activate', () => u.command('launcher', 'instance.activate', { id: newId ?? '' }));
    // the version that starts from now on, before anything else that might fail
    await u.step('current', () => u.command('launcher', 'runtime.current', { version: plan.to }));
    await options.hooks?.afterSwitch?.(u);

    // the old hub hands its work over; the new one is watched meanwhile
    await u.step('drain', () => u.command(old(), 'drain.start', { mode: 'handover', soft: plan.timeouts.drainSoft, hard: plan.timeouts.drainHard, ...(boot === undefined ? {} : { to: boot }) }));
    await u.step('drained', async () => {
      if (dry) return { settled: true };
      const until = u.now() + plan.timeouts.drainSoft;
      let failures = 0;
      for (;;) {
        const status = answer(Drain, await u.command(old(), 'drain.status', {}), 'the old version, asked what it was still running,');
        if (status.settled) return { settled: true, left: 0 };
        if (u.now() >= until) return { settled: false, left: status.left };
        const healthy = await u.command(`instance:${newId ?? ''}`, 'instance.health', {}).then((value) => Health.safeParse(value).data?.ok === true, () => false);
        failures = healthy ? 0 : failures + 1;
        if (failures >= UNHEALTHY_AFTER) throw new WentBack(`fnloom ${plan.to} stopped answering`);
        await u.sleep(every);
      }
    });
    await options.hooks?.afterDrain?.(u);

    await u.step('retire', () => u.command('launcher', 'instance.stop', { id: oldId ?? '' }));
    retired = true;
    // data steps for the new version to run once no older hub can still use the data
    const later = options.hooks?.later ?? [];
    if (later.length > 0) await u.step('later', () => u.command('hub', 'later.schedule', { steps: [...later] }));

    const probation = await u.step('probation', async () => {
      if (dry) return { ok: true };
      const until = u.now() + plan.timeouts.probation;
      let failures = 0;
      while (u.now() < until) {
        const healthy = await u.command('hub', 'instance.health', {}).then((value) => Health.safeParse(value).data?.ok === true, () => false);
        failures = healthy ? 0 : failures + 1;
        if (failures >= UNHEALTHY_AFTER) return { ok: false };
        await u.sleep(every);
      }
      return { ok: true };
    });
    if (!dry && !answer(Health, probation, 'watching the new version').ok) {
      throw new Error(`fnloom ${plan.to} stopped answering after the update. You can go back to ${plan.from} from Settings › Updates.`);
    }
    const outcome = dry ? `A dry run: nothing was changed. It would update to ${plan.to} without stopping.` : `Updated to ${plan.to} without stopping.`;
    await u.step('finish', () => u.command('hub', 'update.finish', { state: 'done', outcome }));
    return { state: 'done', outcome, ...(report === undefined ? {} : { report }) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof WentBack || (switched && !retired && error instanceof UpdateStop)) {
      // everyone goes back to the old version, which still runs and takes its work back
      await u.command('launcher', 'frontdoor.back', {}).catch(() => undefined);
      await u.command('launcher', 'runtime.current', { version: plan.from }).catch(() => undefined);
      if (newId !== undefined) await u.command('launcher', 'instance.stop', { id: newId }).catch(() => undefined);
      const outcome = `fnloom went back to ${plan.from} because ${plan.to} wasn't working: ${message}. Nothing was lost.`;
      await u.command(old(), 'update.finish', { state: 'rolled-back', outcome }).catch(() => undefined);
      return { state: 'failed', outcome, ...(report === undefined ? {} : { report }) };
    }
    if (switched) {
      const outcome = `fnloom ${plan.to} is running, but the update didn't finish cleanly: ${message}`;
      await u.command('hub', 'update.finish', { state: 'done-with-problems', outcome }).catch(() => undefined);
      return { state: 'done-with-problems', outcome, ...(report === undefined ? {} : { report }) };
    }
    // before the switch the old hub carries on as it was; the new one (if it started) is stopped
    if (newId !== undefined) await u.command('launcher', 'instance.stop', { id: newId }).catch(() => undefined);
    const state = error instanceof UpdateStop ? error.state : 'failed';
    await u.command('hub', 'update.finish', { state, outcome: message }).catch(() => undefined);
    return { state, outcome: message, ...(report === undefined ? {} : { report }) };
  }
}
