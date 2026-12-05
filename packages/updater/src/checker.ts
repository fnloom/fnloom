/**
 * The compatibility checker: the updater's plan step, also run alone (the "Check compatibility" button, `fnloom system
 * check --against <version>`). It is pure: the running hub supplies the facts (`facts.read`) and answers the probes it
 * asks for (`db.probe`); the checker never opens a file, a socket or the database.
 *
 * It knows the target's expectations from the combined path (`combinePath` in core) and turns them into report items:
 * `pass`, `info`, `warn` or `block`, each in customer words with what to do. The verdict is the worst item.
 */
import {
  compareVersions, satisfiesRange, worstLevel, type CheckFacts, type CheckItem, type CheckReport, type CombinedUpdate, type Probe, type ProbeAnswer,
  type ReleaseArtifact, type SystemFacts,
} from '@fnloom/core';

/** What the checker is given besides the facts. */
export interface CheckTarget {
  readonly combined: CombinedUpdate;
  /** The target's artifacts (to find this computer's runtime bundle and the download size). */
  readonly artifacts: readonly ReleaseArtifact[];
  /** The checker's own version (the target's). */
  readonly checker: string;
}

/** The probe a destructive change names (`<table>.count` counts its rows). */
function probeOf(id: string): Probe | undefined {
  const match = /^([A-Za-z][A-Za-z0-9]*)\.count$/.exec(id);
  return match === null ? undefined : { id, op: 'count', table: match[1], timeoutMs: 2_000 };
}

/** The read-only questions the checker needs answered, given the facts. */
export function probes(_facts: CheckFacts, target: CheckTarget): Probe[] {
  const asked = target.combined.destructive.flatMap((change) => (change.probe === undefined ? [] : [probeOf(change.probe)]))
    .filter((probe): probe is Probe => probe !== undefined);
  return [{ id: 'tables.meta', op: 'meta', timeoutMs: 2_000 }, ...asked];
}

/** This computer's runtime bundle in a release, if it has one. */
export function runtimeArtifact(artifacts: readonly ReleaseArtifact[], platform: string, arch: string): ReleaseArtifact | undefined {
  return artifacts.find((artifact) => artifact.id === `runtime-${platform}-${arch}`);
}

/** Whether a range reads, and holds for a version (a range it can't read counts as not holding). */
function holds(version: string, range: string): boolean {
  try {
    return satisfiesRange(version, range);
  } catch {
    return false;
  }
}

/** The report items about one system. */
export function systemItems(system: SystemFacts, combined: CombinedUpdate): CheckItem[] {
  const items: CheckItem[] = [];
  const label = system.name;
  const custom = system.source === 'custom-path' || system.source === 'custom-package';
  const elsewhere = system.source === 'paired-remote';
  const speaks = system.protocols ?? (system.protocol === undefined ? undefined : { min: system.protocol, max: system.protocol });
  if (speaks !== undefined) {
    const unreachable = combined.protocols.filter((range) => speaks.max < range.min || speaks.min > range.max);
    if (unreachable.length > 0) {
      const range = unreachable[0] ?? { min: 0, max: 0 };
      items.push({
        id: `system.${label}.protocol`, level: custom ? 'block' : 'warn', area: 'systems',
        title: `${label} won't connect to ${combined.to}`,
        detail: `It speaks link protocol ${String(speaks.min)}${speaks.max === speaks.min ? '' : `–${String(speaks.max)}`}; ${combined.to} speaks ${String(range.min)}–${String(range.max)}.${elsewhere ? ' It runs elsewhere: update it there.' : ''}`,
        fix: { text: custom ? `Rebuild ${label} with @fnloom/sdk ${combined.to}, or turn it off for now` : `Update ${label} first` },
        skippable: true,
      });
    }
  }
  if (system.hub !== undefined && !holds(combined.to, system.hub)) {
    items.push({ id: `system.${label}.hub`, level: 'warn', area: 'systems', title: `${label} says it is built for fnloom ${system.hub}`, detail: `It may not work with ${combined.to}.`, fix: { text: `Update ${label}, or check with its author` } });
  }
  const removed = system.calls.filter((name) => combined.removedHubFns.includes(name));
  if (removed.length > 0) {
    items.push({ id: `system.${label}.removed-fns`, level: 'block', area: 'systems', title: `${label} uses something ${combined.to} removes`, detail: `It calls ${removed.join(', ')}.`, fix: { text: `Update ${label} first, or turn it off for now` }, skippable: true });
  }
  const renamed = system.calls.filter((name) => Object.hasOwn(combined.renamedHubFns, name));
  if (renamed.length > 0) {
    items.push({
      id: `system.${label}.renamed-fns`, level: 'warn', area: 'systems', title: `${label} uses names ${combined.to} changes`,
      detail: renamed.map((name) => `${name} is now ${combined.renamedHubFns[name] ?? name}`).join('; '), fix: { text: `Update ${label} when you can (the old names still work for one release)` },
    });
  }
  const gone = system.capabilities.filter((name) => combined.removedCapabilities.includes(name));
  if (gone.length > 0) {
    items.push({ id: `system.${label}.capabilities`, level: 'block', area: 'systems', title: `${label} needs something ${combined.to} no longer has`, detail: gone.join(', '), skippable: true });
  }
  if (items.length === 0) items.push({ id: `system.${label}`, level: 'pass', area: 'systems', title: `${label} works with ${combined.to}` });
  return items;
}

/** A size in words. */
function bytes(n: number): string {
  return n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(n / 1e6)).toString()} MB`;
}

/** The report, from the facts and the probe answers. */
export function evaluate(facts: CheckFacts, answers: readonly ProbeAnswer[], target: CheckTarget, now: () => number = Date.now): CheckReport {
  const started = now();
  const { combined } = target;
  const items: CheckItem[] = [];
  const answer = (id: string): ProbeAnswer | undefined => answers.find((a) => a.id === id);

  // path
  if (combined.steppingStones.length > 0) {
    items.push({ id: 'path.stones', level: 'block', area: 'path', title: `Update to ${combined.steppingStones.join(', then ')} first`, detail: `${combined.to} can't be installed straight from ${combined.from}.` });
  } else {
    items.push({ id: 'path.direct', level: 'pass', area: 'path', title: `${combined.to} installs straight from ${combined.from}` });
  }
  for (const warning of combined.warnings) items.push({ id: `path.${String(items.length)}`, level: 'info', area: 'path', title: warning });

  // schema
  const epoch = facts.hub.epoch;
  if (epoch !== undefined && epoch < combined.schema.readsFrom) {
    items.push({ id: 'schema.reads-from', level: 'block', area: 'data', title: 'Your data is older than this update can read', detail: `It is at generation ${String(epoch)}; ${combined.to} reads from ${String(combined.schema.readsFrom)}.`, fix: { text: 'Update through an earlier version first' } });
  } else {
    items.push({ id: 'schema.reads-from', level: 'pass', area: 'data', title: 'Your data can be updated' });
  }
  const meta = answer('tables.meta');
  if (meta !== undefined && !meta.ok) items.push({ id: 'schema.meta', level: 'warn', area: 'data', title: "Couldn't read how your data is stored", detail: meta.error ?? '' });

  // data changes
  for (const change of combined.destructive) {
    const counted = change.probe === undefined ? undefined : answer(change.probe);
    const count = typeof counted?.value === 'number' ? counted.value : undefined;
    items.push({
      id: `destructive.${change.id}`, level: count === 0 ? 'pass' : 'info', area: 'data',
      title: count === 0 ? `Nothing of yours is changed by: ${change.what}` : change.what,
      ...(change.keepsCopy === undefined ? {} : { detail: change.keepsCopy }),
      ...(count === undefined || change.probe === undefined ? {} : { counts: { [change.probe]: count } }),
    });
  }

  // systems
  for (const system of facts.systems) items.push(...systemItems(system, combined));

  // extensions
  for (const extension of facts.extensions) {
    if (extension.hub !== undefined && !holds(combined.to, extension.hub)) {
      items.push({ id: `extension.${extension.name}`, level: 'block', area: 'extensions', title: `${extension.name} ${extension.version} doesn't work with ${combined.to}`, fix: { text: `Update ${extension.name} together with fnloom` } });
    }
  }

  // settings
  for (const name of facts.settings) {
    const renamed = combined.settings.renamed[name];
    if (renamed !== undefined) items.push({ id: `settings.${name}`, level: 'warn', area: 'settings', title: `${name} is now ${renamed}`, fix: { text: `Change it in your .env (the old name still works for one release)` } });
    if (combined.settings.removed.includes(name)) items.push({ id: `settings.${name}`, level: 'block', area: 'settings', title: `${name} is no longer used by ${combined.to}`, fix: { text: 'Remove it from your .env' } });
  }

  // runtime: this computer needs its bundle (it carries its own Node.js)
  const runtime = facts.hub.deployment === 'kubernetes' ? undefined : runtimeArtifact(target.artifacts, facts.hub.platform, facts.hub.arch);
  if (facts.hub.deployment === 'kubernetes') {
    items.push({ id: 'runtime.platform', level: 'pass', area: 'runtime', title: `The platform rolls out ${combined.to}'s image` });
  } else if (runtime === undefined) {
    items.push({ id: 'runtime.bundle', level: 'block', area: 'runtime', title: `${combined.to} has no ready-made version for this computer (${facts.hub.platform} ${facts.hub.arch})`, fix: { text: 'Update with npm (npm i -g fnloom) instead' } });
  } else {
    items.push({ id: 'runtime.bundle', level: 'pass', area: 'runtime', title: 'A ready-made version for this computer is available' });
  }
  if (!facts.hub.launcher && facts.hub.deployment !== 'kubernetes') {
    items.push({ id: 'runtime.launcher', level: 'block', area: 'runtime', title: 'This hub was started without fnloom start, so it can only be checked here', fix: { text: 'Start the hub with fnloom start (or the desktop app) to install updates' } });
  }

  // desktop
  if (facts.hub.desktopShell !== undefined && combined.desktopShellMin !== undefined && compareVersions(facts.hub.desktopShell, combined.desktopShellMin) < 0) {
    items.push({ id: 'desktop.shell', level: 'block', area: 'desktop', title: 'Update the fnloom app first', detail: `${combined.to} needs the app ${combined.desktopShellMin} or later.` });
  }

  // disk: the runtime, a backup of the database, and room for the migration
  const need = (runtime?.size ?? 0) * 3 + (facts.data.dbBytes ?? 0) * 2;
  if (facts.data.freeBytes !== undefined && facts.data.freeBytes < need) {
    items.push({ id: 'disk.free', level: 'block', area: 'disk', title: 'Not enough free space', detail: `It needs about ${bytes(need)}; ${bytes(facts.data.freeBytes)} is free.`, fix: { text: `Free up about ${bytes(need - facts.data.freeBytes)}` } });
  }

  // a short stop: updates install with one until side-by-side installs arrive
  items.push({
    id: 'frontdoor.stop', level: 'info', area: 'frontdoor', title: 'This update needs a short stop',
    detail: combined.rolling ? 'fnloom stops, updates and starts again; open windows reconnect by themselves.' : (combined.rollingWhy[0]?.why ?? 'fnloom stops, updates and starts again.'),
  });
  if (facts.activity.runs > 0) items.push({ id: 'activity.runs', level: 'info', area: 'activity', title: `${String(facts.activity.runs)} things are running now; they finish first` });

  const migrationSeconds = Math.ceil(combined.migrations.reduce((sum, m) => sum + m.costPerRow, 0));
  return {
    format: 1, checker: target.checker, from: combined.from, to: combined.to, path: [...combined.versions], at: new Date(started).toISOString(), took: Math.max(0, now() - started),
    verdict: worstLevel(items), rolling: false, frontendRefresh: combined.frontendRefresh,
    estimate: { downloadBytes: runtime?.size ?? 0, migrationSeconds, downtimeSeconds: 30 + migrationSeconds },
    items,
  };
}

/** A system author's check of one system against a release (no hub needed). */
export function checkSystem(system: SystemFacts, target: CheckTarget, now: () => number = Date.now): CheckReport {
  const items = systemItems(system, target.combined);
  const at = now();
  return {
    format: 1, checker: target.checker, from: target.combined.from, to: target.combined.to, path: [...target.combined.versions], at: new Date(at).toISOString(), took: 0,
    verdict: worstLevel(items), rolling: false, frontendRefresh: target.combined.frontendRefresh, estimate: { downloadBytes: 0, migrationSeconds: 0, downtimeSeconds: 0 }, items,
  };
}
