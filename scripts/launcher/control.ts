/**
 * The launcher's side of updates (`fnloom start`): it outlives the hubs it runs, so it is what runs an update's
 * installer and what stops one hub and starts another.
 *
 * - **Its control channel** (a socket or named pipe, local only): the hub asks it to run an installer (`updater.run`)
 *   or to go back to the runtime before (`runtime.rollback`), with a token it minted for itself (`hub`: an installer's
 *   token can't ask either); the installer asks it to start the new version (`instance.start`, only this package's
 *   own hub or a verified runtime in `<data>/runtimes/<version>`) and to make it the one that starts from now on
 *   (`runtime.current`). Every request carries a capability token the hub signed, checked here with the hub's control
 *   key.
 * - **Running the installer**: from `<data>/updates/<update>/updater.mjs`, checked against the hash the update's
 *   plan (`plan.json`, from the verified manifest) gives, before it starts and again before a resume. It runs
 *   sandboxed (`forkSandboxed`) and may write only `<data>/updates/<update>/work`, so it can't change its own file or
 *   its plan. Its only way out is its IPC channel: each command it sends goes to the hub with its token (the hub checks
 *   it) or is answered here. If it stops without finishing it is started once more to resume (its steps are journaled),
 *   and after a second stop the update is recorded as interrupted.
 * - **The brief stop** (`instance.start` with `replace`): the old hub stops, the new runtime's hub starts on the same
 *   data, and only once it answers `/readyz` is it kept; otherwise it is stopped and the old runtime started again, by
 *   the launcher itself, whatever the installer does.
 */
import { createHash, type KeyObject } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { commandRule, HUB_ONLY_COMMANDS, Json, ReleaseArtifact, type ControlRequest, type ControlResponse } from '@fnloom/core';
import { z } from 'zod';
import { forkSandboxed } from '../../packages/hub/src/updates/sandbox.ts';
import { readCurrent, runtimeLaunch, runtimesDir, writeCurrent, type RuntimeLaunch } from '../../packages/hub/src/updates/stage.ts';
import { loadControlPublicKey, verifyToken } from '../../packages/hub/src/updates/tokens.ts';
import { callControl, controlAddress, serveControl } from '../../packages/hub/src/updates/wire.ts';
import { join, resolve, sep } from 'node:path';
import { removeRestoredNote, swapInBackup, undoSwap, writeRestoredNote } from '../../packages/hub/src/updates/restore.ts';

/** An update id as the hub makes them (`upd_<uuid>`): it names a folder, so nothing else is taken. */
const UPDATE_ID = /^upd_[A-Za-z0-9-]{1,80}$/;
/** A version as a runtime folder's name. */
const VERSION_NAME = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/;

/** The manifest hash a staged runtime was verified for (its `.verified` note). */
function verifiedHash(path: string): string {
  return z.object({ manifestSha256: z.string() }).parse(JSON.parse(readFileSync(join(path, '.verified'), 'utf8'))).manifestSha256;
}

/** The sha512 (base64) of a file. */
function sha512Of(file: string): string {
  return createHash('sha512').update(readFileSync(file)).digest('base64');
}

/** The hub process the launcher runs, and how to replace it. */
export interface HubSlot {
  /** The version running now and its runtime (undefined: the launcher's own). */
  readonly current: { readonly version: string; readonly launch: RuntimeLaunch | undefined };
  /** Where the hub running now serves its control channel. */
  readonly controlPath: string;
  /** Stop the hub (and wait for it). */
  stop(): Promise<void>;
  /** Start a hub from a runtime (undefined: the launcher's own) with a new control address. */
  start(launch: RuntimeLaunch | undefined, version: string): Promise<void>;
  /** Wait until the hub answers `/readyz`, or the time runs out, or it exits. */
  ready(timeout: number): Promise<boolean>;
}

/** What the launcher's control is made with. */
export interface LauncherOptions {
  readonly data: string;
  readonly slot: HubSlot;
  readonly log: (event: string, fields?: Record<string, unknown>) => void;
  readonly clock?: () => number;
  /** The version of this package's own hub (default: the version the slot runs when the launcher starts). */
  readonly ownVersion?: string;
  /** The Node.js to run installers with (default: the launcher's). */
  readonly node?: string;
}

/** How a brief stop went. */
interface Swapped {
  readonly ok: boolean;
  readonly version?: string;
  readonly reason?: string;
  readonly restored?: boolean;
}

/** A running installer. */
interface Running {
  readonly update: string;
  readonly token: string;
  readonly file: string;
  /** The folder it may write (its journal). */
  readonly dir: string;
  /** The hash its file must have, from the update's plan. */
  readonly sha512: string;
  child: ChildProcess;
  restarts: number;
  done: boolean;
}

/** The launcher's control channel and the installers it runs. */
export class LauncherControl {
  readonly #o: LauncherOptions;
  readonly #clock: () => number;
  #server: { readonly address: string; close(): Promise<void> } | undefined;
  #key: KeyObject | undefined;
  readonly #running = new Map<string, Running>();
  readonly #done = new Map<string, Json>();
  /** Updates the launcher is going back from now (a rollback runs here, not in an installer). */
  readonly #rollingBack = new Set<string>();
  #swapping: Promise<unknown> = Promise.resolve();
  readonly #own: string;

  constructor(options: LauncherOptions) {
    this.#o = options;
    this.#clock = options.clock ?? Date.now;
    this.#own = options.ownVersion ?? options.slot.current.version;
  }

  /** Where it listens (once started). */
  get address(): string {
    if (this.#server === undefined) throw new Error('the launcher control is not started');
    return this.#server.address;
  }

  /** A new address for it, to give the hub before the hub starts. */
  static address(data: string): string {
    return controlAddress(data, 'launcher');
  }

  async start(address: string = LauncherControl.address(this.#o.data)): Promise<void> {
    this.#server = await serveControl(address, (request) => this.handle(request));
  }

  async stop(): Promise<void> {
    for (const running of this.#running.values()) { running.done = true; running.child.kill(); }
    await this.#server?.close();
  }

  /** Whether an installer for this update is still running. */
  running(update: string): boolean {
    const running = this.#running.get(update);
    return running !== undefined && !running.done;
  }

  #publicKey(): KeyObject {
    this.#key ??= loadControlPublicKey(this.#o.data);
    return this.#key;
  }

  /** Answer one request on the launcher's channel. */
  async handle(request: ControlRequest): Promise<ControlResponse> {
    const fail = (code: string, message: string): ControlResponse => ({ id: request.id, ok: false, error: { code, message } });
    const rule = commandRule(request.command);
    if (rule?.endpoint !== 'launcher') return fail('UNKNOWN_COMMAND', `the launcher has no command ${request.command}`);
    let key: KeyObject;
    try { key = this.#publicKey(); } catch { return fail('NOT_READY', 'no hub has made its control key yet'); }
    const verified = verifyToken(key, request.token, this.#clock());
    if (!verified.ok) return fail('FORBIDDEN', verified.why);
    if (!verified.claims.caps.includes(rule.capability)) return fail('FORBIDDEN', `this installer may not ${request.command}`);
    if (HUB_ONLY_COMMANDS.some((name) => name === request.command) && !verified.claims.hub) return fail('FORBIDDEN', `only the hub may ask for ${request.command}`);
    const doneKey = request.key === undefined ? undefined : `${verified.claims.update}|${request.key}`;
    if (doneKey !== undefined && this.#done.has(doneKey)) return { id: request.id, ok: true, result: this.#done.get(doneKey) ?? null };
    if (request.dryRun && rule.mutates) return { id: request.id, ok: true, result: { dryRun: true, would: request.command, args: request.args } };
    try {
      const result = Json.parse(JSON.parse(JSON.stringify(await this.#run(request.command, request.args, verified.claims.update, request.token) ?? null)));
      if (doneKey !== undefined) this.#done.set(doneKey, result);
      this.#o.log('launcher.control', { command: request.command, update: verified.claims.update });
      return { id: request.id, ok: true, result };
    } catch (error) {
      return fail('FAILED', error instanceof Error ? error.message : String(error));
    }
  }

  async #run(command: string, args: Readonly<Record<string, Json>>, update: string, token: string): Promise<unknown> {
    const slot = this.#o.slot;
    switch (command) {
      case 'launcher.instances': return [{ id: 'active', version: slot.current.version, control: slot.controlPath }];
      case 'instance.ready': return { ready: await slot.ready(Number(args['timeout'] ?? 1_000)) };
      case 'updater.run': {
        if (args['update'] !== update || !UPDATE_ID.test(update)) throw new Error('the token is for another update');
        if (this.running(update)) throw new Error('its installer is already running');
        // the installer's own token: for this update, and not one the hub minted for itself
        const installerToken = typeof args['token'] === 'string' ? args['token'] : '';
        const installer = verifyToken(this.#publicKey(), installerToken, this.#clock());
        if (!installer.ok || installer.claims.update !== update || installer.claims.hub) throw new Error('the installer\'s token is not for this update');
        // where it is and what it must hash to come from the update's folder, never from the request
        const folder = join(this.#o.data, 'updates', update);
        const file = join(folder, 'updater.mjs');
        const sha512 = this.#plannedHash(folder);
        if (!existsSync(file) || sha512Of(file) !== sha512) throw new Error('the installer is not the one the release notes name');
        const dir = join(folder, 'work');
        mkdirSync(dir, { recursive: true });
        this.#launch({ update, token: installerToken, file, dir, sha512, restarts: 0, done: false });
        return { started: true };
      }
      case 'updater.status': return { running: this.running(update) || this.#rollingBack.has(update) };
      case 'instance.start': {
        const runtime = typeof args['runtime'] === 'string' ? args['runtime'] : '';
        const version = typeof args['version'] === 'string' ? args['version'] : '';
        const launch = runtime === '' ? undefined : runtimeLaunch(this.#stagedRuntime(runtime, version), this.#o.node);
        // no runtime: this package's own hub, which is only ever its own version
        if (launch === undefined && version !== this.#own) throw new Error(`this launcher's own hub is ${this.#own}, not ${version}: name the runtime of ${version}`);
        if (launch !== undefined && launch.version !== version) throw new Error(`the runtime at ${runtime} is ${launch.version}, not ${version}`);
        return this.#swap(launch, version, Number(args['start'] ?? 600_000) + Number(args['ready'] ?? 120_000));
      }
      case 'instance.stop': await slot.stop(); return { stopped: true };
      case 'runtime.current': {
        const version = typeof args['version'] === 'string' ? args['version'] : '';
        if (slot.current.version !== version || slot.current.launch === undefined) throw new Error(`${version} isn't the version running`);
        const before = readCurrent(this.#o.data);
        const path = join(runtimesDir(this.#o.data), version);
        const manifestSha256 = verifiedHash(path);
        writeCurrent(this.#o.data, {
          version, path, manifestSha256, since: this.#clock(),
          previous: before === undefined ? { version: this.#own, path: '' } : { version: before.version, path: before.path },
        });
        return { version };
      }
      case 'runtime.rollback': {
        const current = readCurrent(this.#o.data);
        if (current?.previous === undefined) throw new Error('there is no earlier version to go back to');
        const { previous } = current;
        if (this.#rollingBack.size > 0) throw new Error('it is already going back');
        const launch = previous.path === '' ? undefined : runtimeLaunch(this.#stagedRuntime(previous.path, previous.version), this.#o.node);
        if (launch === undefined && previous.version !== this.#own) throw new Error(`this launcher's own hub is ${this.#own}, not ${previous.version}`);
        // answered at once (the hub asking is the one stopped on the way); the hub it starts records the end
        this.#rollingBack.add(update);
        void (async () => {
          try {
            const swapped = await this.#swap(launch, previous.version, 600_000);
            // with the runtime's own verified note, so the next start runs it again (not this launcher's own hub)
            if (swapped.ok) writeCurrent(this.#o.data, { version: previous.version, path: previous.path, manifestSha256: previous.path === '' ? '' : verifiedHash(previous.path), since: this.#clock(), previous: { version: current.version, path: current.path } });
            const finish = swapped.ok
              ? { state: 'done', outcome: `Went back to ${previous.version}.` }
              : { state: 'failed', outcome: swapped.restored === false ? `Couldn't go back to ${previous.version}, and ${current.version} didn't start again either: ${swapped.reason ?? ''}` : `Couldn't go back to ${previous.version}: ${swapped.reason ?? ''}` };
            await callControl(slot.controlPath, { id: 'rollback', token, command: 'update.finish', args: finish }).catch(() => undefined);
          } catch (error) {
            this.#o.log('launcher.rollback.failed', { update, error: error instanceof Error ? error.message : String(error) });
          } finally {
            this.#rollingBack.delete(update);
          }
        })();
        return { started: true, version: previous.version };
      }
      case 'backup.restore': {
        // a copy the hub made in its backups folder, and nothing else
        const backup = resolve(typeof args['backup'] === 'string' ? args['backup'] : '');
        const backups = resolve(this.#o.data, 'backups');
        if (!backup.startsWith(backups + sep) || !backup.endsWith('.sqlite') || !existsSync(backup)) throw new Error("only a copy in the data folder's backups can be put back");
        const current = readCurrent(this.#o.data);
        if (current?.previous === undefined) throw new Error('there is no earlier version kept on this computer to go back to');
        const { previous } = current;
        if (this.#rollingBack.size > 0) throw new Error('it is already going back');
        const launch = previous.path === '' ? undefined : runtimeLaunch(this.#stagedRuntime(previous.path, previous.version), this.#o.node);
        if (launch === undefined && previous.version !== this.#own) throw new Error(`this launcher's own hub is ${this.#own}, not ${previous.version}`);
        const db = join(this.#o.data, 'hub.sqlite');
        const by = typeof args['by'] === 'string' ? args['by'] : 'automatically';
        let replaced = '';
        this.#rollingBack.add(update);
        void (async () => {
          try {
            const at = this.#clock();
            const swapped = await this.#swap(launch, previous.version, 600_000, {
              between: () => { replaced = swapInBackup({ db, backup, at }); writeRestoredNote(this.#o.data, { from: current.version, to: previous.version, backup, replaced, by, at }); },
              undo: () => { if (replaced !== '') undoSwap({ db, replaced }); removeRestoredNote(this.#o.data); },
            });
            if (swapped.ok) {
              writeCurrent(this.#o.data, { version: previous.version, path: previous.path, manifestSha256: previous.path === '' ? '' : verifiedHash(previous.path), since: this.#clock(), previous: { version: current.version, path: current.path } });
              this.#o.log('launcher.restored', { update, backup, replaced, version: previous.version });
            } else {
              // the database the update's row is in is back: the hub there records how it ended
              const outcome = swapped.restored === false
                ? `Couldn't put the copy back (${swapped.reason ?? ''}), and ${current.version} didn't start again either.`
                : `Couldn't put the copy back: ${previous.version} didn't start (${swapped.reason ?? ''}). Nothing was changed.`;
              await callControl(this.#o.slot.controlPath, { id: 'restore', token, command: 'update.finish', args: { state: 'failed', outcome } }).catch(() => undefined);
            }
          } catch (error) {
            this.#o.log('launcher.restore.failed', { update, error: error instanceof Error ? error.message : String(error) });
          } finally {
            this.#rollingBack.delete(update);
          }
        })();
        return { started: true, version: previous.version };
      }
      default: throw new Error(`${command} isn't served here yet`);
    }
  }

  /** The sha512 an update's plan gives its installer (the verified manifest's). */
  #plannedHash(folder: string): string {
    const plan = z.object({ artifacts: z.array(ReleaseArtifact) }).parse(JSON.parse(readFileSync(join(folder, 'plan.json'), 'utf8')));
    const sha512 = plan.artifacts.find((a) => a.id === 'updater')?.sha512;
    if (sha512 === undefined) throw new Error('the release notes give no hash for the installer');
    return sha512;
  }

  /** A runtime the launcher may start: `<data>/runtimes/<version>`, staged and verified there, and nothing else. */
  #stagedRuntime(path: string, version: string): string {
    const expected = resolve(runtimesDir(this.#o.data), version);
    if (!VERSION_NAME.test(version) || resolve(path) !== expected) throw new Error(`only a runtime staged in ${expected} can be started for ${version}`);
    if (!existsSync(join(expected, '.verified'))) throw new Error(`the runtime for ${version} wasn't verified`);
    return expected;
  }

  /** The brief stop: stop the hub, start the other runtime, keep it only once it is ready; else start the old one again. */
  #swap(launch: RuntimeLaunch | undefined, version: string, timeout: number, around: { readonly between?: () => void; readonly undo?: () => void } = {}): Promise<Swapped> {
    const swap = async (): Promise<Swapped> => {
      const slot = this.#o.slot;
      const before = slot.current;
      this.#o.log('launcher.swap', { from: before.version, to: version });
      await slot.stop();
      let reason: string;
      let between = false;
      try {
        // what must change while no hub runs (a restore swaps the database here)
        around.between?.();
        between = true;
        await slot.start(launch, version);
        if (await slot.ready(timeout)) return { ok: true, version };
        reason = `it wasn't ready within ${String(Math.round(timeout / 1000))} seconds or it stopped`;
      } catch (error) {
        reason = error instanceof Error ? error.message : String(error);
      }
      this.#o.log('launcher.swap.failed', { to: version, reason });
      // whatever happens here, the answer goes back: a start that throws is "not restored", never an unanswered swap
      let back = false;
      try {
        await slot.stop();
        if (between) around.undo?.();
        await slot.start(before.launch, before.version);
        back = await slot.ready(timeout);
      } catch (error) {
        this.#o.log('launcher.swap.restore.failed', { to: before.version, error: error instanceof Error ? error.message : String(error) });
      }
      return { ok: false, reason, restored: back };
    };
    const next = this.#swapping.then(swap, swap);
    this.#swapping = next.catch(() => undefined);
    return next;
  }

  /** Start (or restart, to resume) an installer. */
  #launch(running: Omit<Running, 'child'>, resume = false): void {
    const child = forkSandboxed(running.file, { dir: running.dir, ...(this.#o.node === undefined ? {} : { node: this.#o.node }) });
    const entry: Running = { ...running, child };
    this.#running.set(running.update, entry);
    child.stderr?.on('data', (chunk: Buffer) => { this.#o.log('launcher.updater.output', { update: running.update, line: chunk.toString().trim().slice(0, 500) }); });
    child.on('message', (message: { type?: string; id?: string; to?: string; command?: string; args?: Record<string, Json>; key?: string; dryRun?: boolean; token?: string; state?: string }) => {
      if (message.type === 'fnloom.updater.done') { entry.done = true; this.#o.log('launcher.updater.done', { update: running.update, state: message.state }); return; }
      if (message.type !== 'fnloom.control' || message.id === undefined || message.command === undefined) return;
      const request = { id: message.id, token: message.token ?? '', command: message.command, args: message.args ?? {}, dryRun: message.dryRun === true, ...(message.key === undefined ? {} : { key: message.key }) };
      const answer = message.to === 'launcher'
        ? this.handle(request)
        // a command that changes something may take long (downloading and unpacking a runtime, a backup): half an hour
        : callControl(this.#o.slot.controlPath, request, commandRule(request.command)?.mutates === true ? 1_800_000 : 120_000).then((result): ControlResponse => ({ id: request.id, ok: true, result }), (error: unknown): ControlResponse => ({
          id: request.id, ok: false, error: { code: typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : 'FAILED', message: error instanceof Error ? error.message : String(error) },
        }));
      void answer.then((response) => { if (child.connected) child.send({ type: 'fnloom.control.result', ...response }); });
    });
    child.on('exit', (code) => {
      if (entry.done) return;
      this.#o.log('launcher.updater.stopped', { update: running.update, code, restarts: entry.restarts });
      // resumed only when its file is still the one the release names (a changed file is never run)
      let intact: boolean;
      try { intact = sha512Of(running.file) === running.sha512; } catch { intact = false; }
      if (entry.restarts < 1 && intact) {
        this.#launch({ ...running, restarts: entry.restarts + 1 }, true);
        return;
      }
      entry.done = true;
      const outcome = intact ? 'The installer stopped twice, so the update was stopped. fnloom carries on as it was.' : 'The installer stopped and its file had changed, so it wasn\'t started again. fnloom carries on as it was.';
      void callControl(this.#o.slot.controlPath, { id: 'gone', token: running.token, command: 'update.finish', args: { state: 'interrupted', outcome } }).catch(() => undefined);
    });
    child.send({ type: 'fnloom.updater.start', token: running.token, dir: running.dir, resume });
  }
}
