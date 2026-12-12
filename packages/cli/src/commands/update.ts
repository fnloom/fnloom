/**
 * Updates from the command line:
 *
 * - `fnloom update [status]`: this hub's version, what was found, an update under way and the last few.
 * - `fnloom update check`: look for a new version now.
 * - `fnloom update install [--dry-run] [--allow-data]`: install the update found (the hub must run under `fnloom start`);
 *   an installer that reads or changes data directly installs only with `--allow-data` (its reason is printed first).
 * - `fnloom update rollback`: go back to the version before (a short stop).
 * - `fnloom update restore`: when going back is refused because the update changed data, put back the copy of the data
 *   made before it and go back to the version before (what was made since is kept beside it, not deleted).
 * - `fnloom system check --against <version> [folder] [--json] [--strict]`: check one system against a release with
 *   that release's own checker (downloaded and verified against the release keys), no hub needed. Exit codes: 0 it
 *   works, 1 it is blocked, 2 warnings with `--strict`.
 */
import { join, resolve } from 'node:path';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { combinePath, type CheckReport, type UpdatesView } from '@fnloom/core';
import { downloadVerified, fetchManifest, runSystemCheck, trustedKeys } from '@fnloom/hub/updates';
import { z } from 'zod';
import { HUB_OPTIONS, command, type CliOutput } from '../command.ts';

/** Print the Updates page in words. */
export function printUpdates(view: UpdatesView, out: CliOutput): void {
  out.line(`fnloom ${view.version} (${view.settings.channel})`);
  if (view.lastCheck !== undefined) out.line(view.lastCheck.ok ? `checked ${new Date(view.lastCheck.at).toISOString()}` : `couldn't check: ${view.lastCheck.error ?? ''}`);
  for (const skipped of view.lastCheck?.unavailable ?? []) out.line(`skipped ${skipped.version}: ${skipped.why}`);
  if (view.lastCheck?.held !== undefined) out.line(view.lastCheck.held);
  if (view.available !== undefined) {
    out.line(`available: ${view.available.version} (${view.available.notes[0]?.notes.title ?? ''})`);
    for (const change of view.available.destructive) out.line(`  changes your data: ${change.what}`);
    const data = view.available.extraCapabilities.filter((c) => c === 'db.read' || c === 'db.write');
    if (data.length > 0) out.line(`  its installer ${data.includes('db.write') ? 'changes' : 'reads'} your data directly${view.available.updaterWhy === undefined ? '' : `: ${view.available.updaterWhy}`} (install with --allow-data)`);
  } else {
    out.line('no update found');
  }
  if (view.current !== undefined) out.line(`under way: ${view.current.from} → ${view.current.to}: ${view.current.step ?? view.current.state}`);
  for (const ask of view.asks) out.line(`  waiting for an answer in Settings › Updates: ${ask.title}`);
  for (const row of view.history.slice(0, 5)) out.line(`  ${row.from} → ${row.to}: ${row.state}${row.outcome === undefined ? '' : ` (${row.outcome})`}`);
  if (!view.install.ok && view.install.why !== undefined) out.line(view.install.why);
  if (view.rollback !== undefined && !view.rollback.ok && view.rollback.why !== undefined) out.line(view.rollback.why);
  if (view.restore !== undefined) out.line(`fnloom update restore puts back the copy from ${new Date(view.restore.madeAt).toISOString()} and goes back to ${view.restore.version}`);
  if (view.auto?.waiting !== undefined) out.line(`installing automatically: ${view.auto.waiting}`);
}

export const updateCommand = command({
  path: ['update'],
  summary: 'See, check for, install or roll back fnloom updates on a hub.',
  usage: '[status|check|install|rollback|restore] [--dry-run] [--allow-data]',
  args: z.object({
    positionals: z.array(z.string().regex(/^(status|check|install|rollback|restore)$/, 'status, check, install, rollback or restore')).max(1),
    values: z.object({ ...HUB_OPTIONS, 'dry-run': z.boolean().default(false), 'allow-data': z.boolean().default(false) }),
  }),
  async run({ positionals, values }, io) {
    const action = positionals[0] ?? 'status';
    const hub = await io.hub(values);
    try {
      let view = action === 'check' ? await hub.api.call('checkUpdates', {}) : await hub.api.call('updates', {});
      if (action === 'install') {
        if (view.available === undefined) { io.out.warn('there is no update to install; run fnloom update check'); return 1; }
        view = await hub.api.call('installUpdate', { version: view.available.version, allowData: values['allow-data'], dryRun: values['dry-run'] });
        io.out.line(values['dry-run'] ? 'dry run started: nothing is changed' : `installing ${view.current?.to ?? ''}: follow it in Settings › Updates`);
      }
      if (action === 'rollback') view = await hub.api.call('rollbackUpdate', {});
      if (action === 'restore') {
        if (view.restore === undefined) { io.out.warn('there is no copy to put back here'); return 1; }
        const lost = Object.entries(view.restore.lost).map(([kind, n]) => `${String(n)} ${kind}`).join(', ');
        io.out.line(`putting back the copy from ${new Date(view.restore.madeAt).toISOString()}${lost === '' ? '' : ` (made since, kept aside: ${lost})`}`);
        view = await hub.api.call('restoreUpdateBackup', {});
      }
      printUpdates(view, io.out);
      return 0;
    } finally {
      hub.close();
    }
  },
});

/** What `system check` reads of a system's `system.json`. */
const SystemJson = z.object({ name: z.string().optional(), version: z.string().optional(), protocol: z.number().int().optional(), hub: z.string().optional(), server: z.object({ node: z.string().optional() }).optional() });

/** Exit code for a report: 0 works, 1 blocked, 2 warnings when strict. */
export function reportExit(report: CheckReport, strict: boolean): number {
  if (report.verdict === 'block') return 1;
  return strict && report.verdict === 'warn' ? 2 : 0;
}

export const systemCheckCommand = command({
  path: ['system', 'check'],
  summary: 'Check a system folder against a fnloom release with that release’s own checker (no hub needed).',
  usage: '--against <version> [folder] [--json] [--strict]',
  args: z.object({
    positionals: z.array(z.string()).max(1),
    values: z.object({ against: z.string().min(1), json: z.boolean().default(false), strict: z.boolean().default(false) }),
  }),
  async run({ positionals, values }, io) {
    const folder = positionals[0] ?? '.';
    const baseUrl = io.env['FNLOOM_UPDATES_URL'] ?? 'https://fnloom.com/updates/v1';
    const keys = trustedKeys(io.env['FNLOOM_UPDATES_KEYS'] ?? '');
    const verified = await fetchManifest(values.against, { baseUrl, keys, version: 'cli', channel: values.against.includes('-') ? 'beta' : 'stable', now: Date.now() });
    const checker = verified.manifest.artifacts.find((a) => a.id === 'checker');
    if (checker === undefined) { io.out.warn(`fnloom ${values.against} ships no checker`); return 1; }
    const file = join(mkdtempSync(join(tmpdir(), 'fnloom-check-')), 'check.mjs');
    await downloadVerified(checker, file, { version: 'cli' });
    const raw = SystemJson.parse(JSON.parse(readFileSync(join(resolve(io.cwd, folder), 'system.json'), 'utf8')));
    const m = verified.manifest;
    const combined = combinePath({ from: m.update.fromAtLeast === m.version ? '0.0.0' : m.update.fromAtLeast, to: m.version, manifests: [{ ...m, update: { ...m.update, fromAtLeast: '0.0.0' } }] });
    const report = await runSystemCheck(file, {
      name: raw.name ?? 'system', source: 'custom-path', connected: false, calls: [], capabilities: [],
      ...(raw.version === undefined ? {} : { version: raw.version }), ...(raw.protocol === undefined ? {} : { protocol: raw.protocol }),
      ...(raw.hub === undefined ? {} : { hub: raw.hub }), ...(raw.server?.node === undefined ? {} : { node: raw.server.node }),
    }, { combined, artifacts: m.artifacts, checker: m.version });
    if (values.json) io.out.line(JSON.stringify(report, null, 2));
    else for (const item of report.items) io.out.line(`${item.level.padEnd(5)} ${item.title}${item.detail === undefined ? '' : `: ${item.detail}`}${item.fix === undefined ? '' : ` (${item.fix.text})`}`);
    return reportExit(report, values.strict);
  },
});
