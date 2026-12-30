/**
 * The hub's one-shot commands for deployments that start hubs themselves (a container platform's upgrade hooks, a
 * pod's stop): each runs, prints one JSON line and exits.
 *
 * - `migrate --exit`: open the store, refuse data a newer version wrote, copy a SQLite database first, make and
 *   upgrade the tables and record the version, then exit. The data steps run when the hub itself starts (they are
 *   recorded once done, so a later start skips them). Exit 0 migrated, 1 failed, 2 the data is from a newer version.
 * - `drain --wait [--timeout <ms>]`: ask the hub running on this data (`<data>/run/hub.json`, over its control channel,
 *   with a token signed by the control key in the data folder) to take no new work and to answer once what it runs has
 *   finished, or the time is up. Exit 0 settled, 3 not settled in time, 1 no hub to ask.
 * - `updater plan [--json]`: whether this version can take over the data as it is: the data's generation against what
 *   this version reads, and the versions that ran on it. Read-only. Exit 0 it can, 1 it can't. With `--control
 *   <host:port>` (and `FNLOOM_CONTROL_TLS_*`, the Job's client certificate) it is the full check against the live hub
 *   instead (`planOverControl`).
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Logger } from '@ayepi/log';
import { z } from 'zod';
import { ChannelIndex, CheckFacts, combinePath, compareVersions, Json, ProbeAnswer } from '@fnloom/core';
import type { HubSettings } from './env.ts';
import { HUB_INFO } from './info.ts';
import type { HubModules } from './index.ts';
import type { HubExtensions } from '../extensions/index.ts';
import { replacedModules, storeFactory } from '../extensions/host.ts';
import { readOnlyCapabilities, type CapabilityName } from '@fnloom/core';
import { DataTooNewError, HubMeta, HUB_SCHEMA } from '../store/hub-meta.ts';
import { backupBeforeMigrate } from '../updates/backup.ts';
import { loadControlKey, mintToken } from '../updates/tokens.ts';
import { callControl, callControlTls, type ControlTls } from '../updates/wire.ts';
import { fetchBytes, fetchManifest } from '../updates/feed.ts';
import type { TrustedKey } from '../updates/keys.ts';
import { runChecker } from '../updates/sandbox.ts';
import { CLUSTER_TOKEN } from '../updates/service.ts';
import { downloadVerified } from '../updates/stage.ts';

/** Where a running hub says its control channel is (written at start). */
export const RunningHub = z.object({ address: z.string(), pid: z.number().int(), boot: z.string(), version: z.string() });
export type RunningHub = z.infer<typeof RunningHub>;

/** The file a running hub writes. */
export function runningHubFile(data: string): string {
  return join(data, 'run', 'hub.json');
}

/** What a one-shot command prints and exits with. */
export interface Outcome {
  readonly exit: number;
  readonly result: Readonly<Record<string, unknown>>;
}

/** Open the store the hub would, with the extensions' drivers (no migration: the caller decides). */
export async function openStore(settings: HubSettings, modules: HubModules, extensions: HubExtensions, log: Logger) {
  const capabilities = readOnlyCapabilities(extensions.capabilities);
  const has = (name: CapabilityName): boolean => capabilities.has(name);
  const loaded = replacedModules(modules, extensions.loaded, log);
  return storeFactory(settings, loaded, extensions.loaded.flatMap(({ extension }) => [...(extension.storeDrivers ?? [])]), has)({
    file: settings.hubEnv.FNLOOM_DB_FILE, now: Date.now, log, tuning: settings.storeEnv, tables: extensions.loaded.flatMap(({ extension }) => [...(extension.tables ?? [])]),
  });
}

/** `migrate --exit`. */
export async function migrateOnly(options: { readonly settings: HubSettings; readonly modules: HubModules; readonly extensions: HubExtensions; readonly log: Logger }): Promise<Outcome> {
  const { settings, log } = options;
  const dbFile = settings.hubEnv.FNLOOM_DB_FILE;
  const existed = settings.extensionsEnv.FNLOOM_STORE !== 'sqlite' || (dbFile !== ':memory:' && dbFile !== '' && existsSync(dbFile));
  const store = await openStore(settings, options.modules, options.extensions, log);
  try {
    const meta = store.meta === undefined ? undefined : new HubMeta(store.meta, { version: HUB_INFO.version, clock: Date.now, log });
    await meta?.assertReadable();
    const from = await meta?.lastVersion();
    let backup: string | undefined;
    if (existed && settings.updatesEnv.FNLOOM_BACKUPS && meta !== undefined) {
      backup = await backupBeforeMigrate({
        backup: store.backup === undefined ? undefined : (file) => store.backup?.(file) ?? Promise.resolve(false),
        dir: join(settings.hubEnv.FNLOOM_DATA, 'backups'), from, to: HUB_INFO.version, keep: settings.updatesEnv.FNLOOM_BACKUP_KEEP, days: settings.updatesEnv.FNLOOM_BACKUP_DAYS, clock: Date.now, log,
      });
    }
    await store.migrate();
    await meta?.recordStart();
    return { exit: 0, result: { migrated: true, from: from ?? null, to: HUB_INFO.version, backup: backup ?? null } };
  } catch (error) {
    if (error instanceof DataTooNewError) return { exit: 2, result: { migrated: false, why: error.message } };
    return { exit: 1, result: { migrated: false, why: error instanceof Error ? error.message : String(error) } };
  } finally {
    await store.close().catch(() => undefined);
  }
}

/** `drain --wait`. */
export async function drainHere(options: { readonly data: string; readonly timeout: number }): Promise<Outcome> {
  let running: RunningHub;
  try {
    running = RunningHub.parse(JSON.parse(readFileSync(runningHubFile(options.data), 'utf8')));
  } catch {
    return { exit: 1, result: { settled: false, why: 'no hub runs on this data' } };
  }
  const key = loadControlKey(options.data);
  const now = Date.now();
  const token = mintToken(key.privateKey, { update: `drain_${running.boot}`, caps: ['read', 'drain'], iat: now, exp: now + options.timeout + 60_000, hub: true });
  try {
    const answer = z.object({ settled: z.boolean(), left: z.number() }).parse(await callControl(running.address, { id: 'drain', token, command: 'hub.drain', args: { wait: options.timeout } }, options.timeout + 30_000));
    return { exit: answer.settled ? 0 : 3, result: answer };
  } catch (error) {
    return { exit: 1, result: { settled: false, why: error instanceof Error ? error.message : String(error) } };
  }
}

/** `updater plan`: whether this version can take over the data as it is (read-only). */
export async function planHere(options: { readonly settings: HubSettings; readonly modules: HubModules; readonly extensions: HubExtensions; readonly log: Logger }): Promise<Outcome> {
  const store = await openStore(options.settings, options.modules, options.extensions, options.log);
  try {
    const meta = store.meta === undefined ? undefined : new HubMeta(store.meta, { version: HUB_INFO.version, clock: Date.now, log: options.log });
    const facts = await meta?.facts();
    const items: Array<{ id: string; level: 'pass' | 'warn' | 'block'; title: string }> = [];
    const schema = facts?.schema;
    if (schema !== undefined && HUB_SCHEMA.epoch < schema.minReader) {
      items.push({ id: 'data.too-new', level: 'block', title: `The data was updated by ${schema.by} (generation ${String(schema.epoch)}); ${HUB_INFO.version} can't read it` });
    }
    const newest = facts?.versions.at(-1)?.version;
    if (newest !== undefined && compareVersions(newest, HUB_INFO.version) > 0) items.push({ id: 'data.newer-ran', level: 'warn', title: `fnloom ${newest} ran on this data; this is ${HUB_INFO.version}` });
    const verdict = items.some((i) => i.level === 'block') ? 'block' : items.some((i) => i.level === 'warn') ? 'warn' : 'pass';
    return { exit: verdict === 'block' ? 1 : 0, result: { version: HUB_INFO.version, from: facts?.lastVersion ?? null, epoch: schema?.epoch ?? null, verdict, items } };
  } finally {
    await store.close().catch(() => undefined);
  }
}

/**
 * `updater plan --control <host:port>`: the full precheck from a cluster Job, before an upgrade to this image's
 * version. The live hub's facts and probe answers come over its control port (mutual TLS, read-only), the path from its
 * version to this one from the signed manifests (`FNLOOM_UPDATES_URL`), and the report from this version's own
 * checker (downloaded and checked against its manifest, run sandboxed). Exit 0 ready (or warnings), 1 blocked.
 */
export async function planOverControl(options: {
  readonly address: string; readonly tls: ControlTls; readonly baseUrl: string; readonly keys: readonly TrustedKey[]; readonly work: string; readonly to?: string;
}): Promise<Outcome> {
  const to = options.to ?? HUB_INFO.version;
  const call = (command: string, args: Record<string, Json> = {}): Promise<Json> => callControlTls(options.address, options.tls, { id: command, token: CLUSTER_TOKEN, command, args });
  const facts = CheckFacts.parse(await call('facts.read'));
  const from = facts.hub.version;
  if (compareVersions(from, to) >= 0) return { exit: 0, result: { from, to, verdict: 'pass', items: [], note: 'the running hub is already at this version or newer' } };
  const channel = to.includes('-') ? 'beta' : 'stable';
  const feed = { baseUrl: options.baseUrl, keys: options.keys, version: HUB_INFO.version, channel, now: Date.now() } as const;
  const indexUrl = `${options.baseUrl.replace(/\/+$/, '')}/channels/${channel}.json`;
  const index = ChannelIndex.parse(JSON.parse((await fetchBytes(indexUrl, feed)).toString('utf8')));
  const versions = index.versions.map((v) => v.version).filter((v) => compareVersions(v, from) > 0 && compareVersions(v, to) <= 0);
  const manifests = [];
  for (const version of versions) manifests.push(await fetchManifest(version, feed, index.revokedKeys));
  const target = manifests.find((m) => m.manifest.version === to);
  if (target === undefined) return { exit: 1, result: { from, to, verdict: 'block', items: [{ id: 'path.unknown', level: 'block', title: `${to} isn't in the ${channel} channel` }] } };
  const combined = combinePath({ from, to, manifests: manifests.map((m) => m.manifest) });
  const checker = target.manifest.artifacts.find((a) => a.id === 'checker');
  if (checker === undefined) return { exit: 1, result: { from, to, verdict: 'block', items: [{ id: 'checker.missing', level: 'block', title: `${to} ships no checker` }] } };
  const file = join(options.work, 'check.mjs');
  await downloadVerified(checker, file, { version: HUB_INFO.version });
  const report = await runChecker(file, {
    facts, target: { combined, artifacts: target.manifest.artifacts, checker: to },
    answer: (probes) => Promise.all(probes.map(async (probe) => ProbeAnswer.parse(await call('db.probe', toJsonValue(probe))))),
  });
  return { exit: report.verdict === 'block' ? 1 : 0, result: toJsonValue(report) };
}

/** A value as plain JSON. */
function toJsonValue(value: unknown): Record<string, Json> {
  return z.record(z.string(), Json).parse(JSON.parse(JSON.stringify(value)));
}
