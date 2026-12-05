/**
 * A cluster's update Job (`updater run --control <host:port> --phase pre|post`): the release's own installer, run by
 * the new image as a Helm hook, talking to the hubs only over their control port (mutual TLS).
 *
 * - **pre-upgrade**: the hub starts the install (`update.begin`, within the organization's policy) and hands back its
 *   token; the installer (downloaded and checked against the signed manifest, run sandboxed) checks, backs up, holds
 *   and drains, up to starting the new version. There the hub's platform adapter answers what the platform must do;
 *   the Job keeps that, with the update, in a Secret (`k8s.ts`), stops the installer and ends, so Helm can roll the new
 *   image out.
 * - **post-upgrade**: the Job reads the Secret and runs the installer again with the same token. Its commands carry the
 *   same keys, so what was done isn't done again; it sees the new version running, makes it current, finishes, and the
 *   Secret goes.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ChannelIndex, compareVersions, Json, type ControlResponse } from '@fnloom/core';
import { z } from 'zod';
import { fetchBytes, fetchManifest } from './feed.ts';
import type { TrustedKey } from './keys.ts';
import type { UpdateJobState } from './k8s.ts';
import { forkSandboxed } from './sandbox.ts';
import { downloadVerified } from './stage.ts';
import { callControlTls, type ControlTls } from './wire.ts';

/** Where the Job keeps the update between its two hooks. */
export interface JobStateStore {
  read(): Promise<UpdateJobState | undefined>;
  write(state: UpdateJobState): Promise<void>;
  remove(): Promise<void>;
}

/** What the Job ends with. */
export interface JobOutcome {
  readonly exit: number;
  readonly result: Readonly<Record<string, unknown>>;
}

const Begun = z.object({ update: z.string(), token: z.string().min(1), to: z.string() });
const PlatformAnswer = z.object({ status: z.literal('platform'), request: z.unknown() });

/** Run one phase of a cluster update. */
export async function runClusterUpdater(options: {
  readonly address: string; readonly tls: ControlTls; readonly baseUrl: string; readonly keys: readonly TrustedKey[];
  readonly phase: 'pre' | 'post'; readonly work: string; readonly state: JobStateStore; readonly version: string;
  /** The cluster token the control port takes for its own commands (`CLUSTER_TOKEN`). */
  readonly clusterToken: string;
}): Promise<JobOutcome> {
  let begun: z.infer<typeof Begun>;
  let journal = '';
  if (options.phase === 'pre') {
    begun = Begun.parse(await callControlTls(options.address, options.tls, { id: 'begin', token: options.clusterToken, command: 'update.begin', args: {} }, 600_000));
  } else {
    const kept = await options.state.read();
    if (kept === undefined) return { exit: 0, result: { phase: 'post', note: 'no update was started before this upgrade' } };
    begun = { update: kept.update, token: kept.token, to: kept.to };
    journal = kept.journal;
  }
  // the installer of the version being installed, checked against its signed manifest
  const channel = begun.to.includes('-') ? 'beta' : 'stable';
  const feed = { baseUrl: options.baseUrl, keys: options.keys, version: options.version, channel, now: Date.now() } as const;
  const index = ChannelIndex.parse(JSON.parse((await fetchBytes(`${options.baseUrl.replace(/\/+$/, '')}/channels/${channel}.json`, feed)).toString('utf8')));
  if (!index.versions.some((v) => compareVersions(v.version, begun.to) === 0)) throw new Error(`${begun.to} isn't in the ${channel} channel`);
  const manifest = await fetchManifest(begun.to, feed, index.revokedKeys);
  const artifact = manifest.manifest.artifacts.find((a) => a.id === 'updater');
  if (artifact === undefined) throw new Error(`${begun.to} ships no installer`);
  const file = join(options.work, 'updater.mjs');
  await downloadVerified(artifact, file, { version: options.version });
  const dir = join(options.work, 'journal');
  mkdirSync(dir, { recursive: true });
  // the post-upgrade Job resumes the installer where the pre-upgrade one stopped (its steps journaled)
  if (journal !== '') writeFileSync(join(dir, 'journal.jsonl'), journal);
  return new Promise<JobOutcome>((resolve) => {
    const child = forkSandboxed(file, { dir });
    let ended = false;
    const end = (outcome: JobOutcome): void => { if (ended) return; ended = true; if (child.connected) child.kill(); resolve(outcome); };
    child.on('message', (message: { type?: string; id?: string; to?: string; command?: string; args?: Record<string, Json>; key?: string; dryRun?: boolean; token?: string; state?: string }) => {
      if (message.type === 'fnloom.updater.done') {
        const done = message.state === 'done' || message.state === 'done-with-problems';
        void (done ? options.state.remove() : Promise.resolve()).finally(() => { end({ exit: done ? 0 : 1, result: { phase: options.phase, update: begun.update, state: message.state ?? 'unknown' } }); });
        return;
      }
      if (message.type !== 'fnloom.control' || message.id === undefined || message.command === undefined) return;
      const request = { id: message.id, token: message.token ?? begun.token, command: message.command, args: message.args ?? {}, dryRun: message.dryRun === true, ...(message.key === undefined ? {} : { key: message.key }) };
      // every command goes to the hubs' control port; one a launcher would serve, the hub's platform adapter answers
      void callControlTls(options.address, options.tls, request, 1_800_000).then(async (result): Promise<void> => {
        const platform = PlatformAnswer.safeParse(result);
        if (options.phase === 'pre' && message.command === 'instance.start' && platform.success) {
          // the platform starts the new version: keep the update for the post-upgrade Job and let Helm roll out
          const kept = existsSync(join(dir, 'journal.jsonl')) ? readFileSync(join(dir, 'journal.jsonl'), 'utf8') : '';
          await options.state.write({ update: begun.update, token: begun.token, to: begun.to, request: platform.data.request, journal: kept, at: Date.now() });
          end({ exit: 0, result: { phase: 'pre', update: begun.update, waiting: 'the platform starts the new version', request: platform.data.request as Json } });
          return;
        }
        const response: ControlResponse = { id: request.id, ok: true, result };
        if (child.connected) child.send({ type: 'fnloom.control.result', ...response });
      }, (error: unknown) => {
        const response: ControlResponse = {
          id: request.id, ok: false, error: { code: typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : 'FAILED', message: error instanceof Error ? error.message : String(error) },
        };
        if (child.connected) child.send({ type: 'fnloom.control.result', ...response });
      });
    });
    child.on('exit', (code) => { end({ exit: 1, result: { phase: options.phase, update: begun.update, note: `the installer stopped (${String(code)}) before it finished` } }); });
    child.send({ type: 'fnloom.updater.start', token: begun.token, dir, resume: journal !== '' });
  });
}
