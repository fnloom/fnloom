/**
 * A stand-in for the chat's system client, for the renderer tests and the preview page: `run.<fn>` records what it was
 * asked to start and waits until the caller starts or refuses it (or, with `starts`, starts it at once), so every state
 * of "Run again" can be shown and checked. fs declares no actions, so `send` is empty.
 */
import { mintId, type RunId } from '@fnloom/core';
import type { Delivery, SystemClient } from '@fnloom/sdk';
import type { FsContract } from '../shared/index.ts';

/** A run the fake was asked to start. */
export interface StartedRun {
  readonly fn: keyof FsContract['defs']['fns'];
  readonly args: unknown;
}

/** A fake fs system client and the handles to drive it. */
export interface FakeFsSystem {
  readonly system: SystemClient<FsContract['defs']>;
  /** The runs asked for, in order. */
  readonly started: StartedRun[];
  /** Start the latest run asked for; resolves with its id. */
  start(): RunId;
  /** Refuse the latest run asked for, as the hub does when it can't start it. */
  refuse(message: string): void;
}

/** Make a fake fs system client. With `starts`, every run asked for starts at once. */
export function fakeFsSystem(online = true, starts = false): FakeFsSystem {
  const started: StartedRun[] = [];
  let pending: { resolve: (run: RunId) => void; reject: (error: Error) => void } | undefined;
  const ask = (fn: StartedRun['fn']) => (args: unknown): Promise<RunId> => {
    started.push({ fn, args });
    if (starts) { return Promise.resolve(mintId('run')); }
    return new Promise<RunId>((resolve, reject) => { pending = { resolve, reject }; });
  };
  // the config page's checks answer nothing here: a test of that page gives its own (`config.test.ts`)
  const unanswered = <R>(): Delivery<R> => {
    const result = Promise.reject(new Error('The fake fs answers no config actions.'));
    result.catch(() => undefined);
    return { id: undefined, status: 'failed', result };
  };
  const system: SystemClient<FsContract['defs']> = {
    online,
    send: { folders: () => unanswered(), check_folder: () => unanswered() },
    run: {
      read: ask('read'), write: ask('write'), save_resource: ask('save_resource'), send_file: ask('send_file'), edit: ask('edit'), list: ask('list'), glob: ask('glob'), grep: ask('grep'),
      cd: ask('cd'), bash: ask('bash'), remove: ask('remove'), restart: ask('restart'), explore: ask('explore'),
      install_system: ask('install_system'), system_status: ask('system_status'), restart_system: ask('restart_system'), stop_system: ask('stop_system'),
      files_folder: ask('files_folder'), files_file: ask('files_file'), files_paths: ask('files_paths'), files_locate: ask('files_locate'), files_search: ask('files_search'), files_zip: ask('files_zip'), files_versions: ask('files_versions'), git_status: ask('git_status'), git_diff: ask('git_diff'), git_log: ask('git_log'), git_history: ask('git_history'), git_commit: ask('git_commit'), git_blob: ask('git_blob'), comments: ask('comments'), comment: ask('comment'), commented_files: ask('commented_files'), comment_add: ask('comment_add'), comment_photo_add: ask('comment_photo_add'), comment_photo: ask('comment_photo'), comment_reply: ask('comment_reply'), comment_resolve: ask('comment_resolve'), comment_delete: ask('comment_delete'),
      metrics_list: ask('metrics_list'), metrics_read: ask('metrics_read'), machine_now: ask('machine_now'), processes: ask('processes'),
    },
  };
  return {
    system, started,
    start: () => {
      const run = mintId('run');
      pending?.resolve(run);
      pending = undefined;
      return run;
    },
    refuse: (message) => {
      pending?.reject(new Error(message));
      pending = undefined;
    },
  };
}
