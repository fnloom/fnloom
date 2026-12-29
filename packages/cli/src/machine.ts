/**
 * What `harness system run` needs of this machine (`MachineIo`), and the real one: systems read and package zips
 * unpacked by the hub's own installer (`NodeInstaller`: the zip checked, written out, and its `server.external` npm
 * packages installed into its folder, as the hub does for a package it installs), folders on disk, the system's
 * process started with this one's output, and the signals that stop it. Tests use `FakeMachine` (`testing.ts`).
 */
import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import type { SystemPackage } from '@fnloom/hub/installer';

/** The signals that stop the running system: Ctrl+C, a stop asked for, and the terminal (or console window) going away. */
export type StopSignal = 'SIGINT' | 'SIGTERM' | 'SIGHUP';

/** How to start the system's process: the program, its arguments, its folder and its whole environment. */
export interface RunCommand {
  readonly run: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

/** The system's process while it runs. */
export interface RunningChild {
  /** Settles once, with its exit code (-1 when it never started). */
  readonly exited: Promise<number>;
  /** Ask it to stop, as gracefully as this platform allows. */
  stop(signal: StopSignal): void;
  /** End it now (it didn't stop when asked). */
  kill(): void;
}

/** What `system run` needs of this machine: reading and unpacking systems, folders, a process and the stop signals. */
export interface MachineIo {
  /** Read a system folder's `system.json` (checked against this harness's link protocol). */
  describe(dir: string): Promise<SystemPackage>;
  /** Unpack a package zip into `dir` and install the npm packages its bundle left out (`server.external`) there. */
  unpack(zip: Uint8Array, dir: string): Promise<SystemPackage>;
  /** Make folders (and their parents). */
  makeFolders(paths: readonly string[]): Promise<void>;
  /** Start a process, its output going to this one's. */
  launch(command: RunCommand): RunningChild;
  /** Call `handler` on each stop signal until the returned function is called. */
  onStop(handler: (signal: StopSignal) => void): () => void;
  /** Call `fn` after `ms`, unless the returned function is called first (which a caller does once it no longer waits). */
  later(ms: number, fn: () => void): () => void;
}

/** The largest package zip unpacked, unpacked (the hub's `FNLOOM_PACKAGE_MAX` default). */
const PACKAGE_MAX = 200_000_000;

/**
 * How a stop reaches the system's process. The SDK stops cleanly on SIGINT and SIGTERM (and SIGBREAK), not on SIGHUP,
 * so a hang-up is passed on as SIGTERM. On Windows there are no signals to send: `child.kill()` with any signal ends
 * the process at once (TerminateProcess). The child shares this process's console (its stdio is inherited), so Ctrl+C,
 * Ctrl+Break and the console closing reach it there by themselves, and it stops cleanly on its own; nothing is sent,
 * and `runSystem` ends it with `kill` only if it is still there after the grace period.
 */
export function stopSignalFor(signal: StopSignal, platform: NodeJS.Platform = process.platform): NodeJS.Signals | undefined {
  if (platform === 'win32') { return undefined; }
  return signal === 'SIGHUP' ? 'SIGTERM' : signal;
}

/** This machine. `environment` gives `FNLOOM_NPM`, the npm that installs a zip's externals (as on the hub). */
export function nodeMachine(environment: Readonly<Record<string, string | undefined>>): MachineIo {
  const npm = environment['FNLOOM_NPM'] ?? (process.platform === 'win32' ? 'npm.cmd' : 'npm');
  // the hub's installer is loaded only by `system run`, not by every command that makes this io
  return {
    describe: async (dir) => {
      const { NodeInstaller } = await import('@fnloom/hub/installer');
      return new NodeInstaller({ npm, maxBytes: PACKAGE_MAX }).describe(dir);
    },
    unpack: async (zip, dir) => {
      const [{ NodeInstaller }, { sha256 }] = await Promise.all([import('@fnloom/hub/installer'), import('@fnloom/hub/package')]);
      const installer = new NodeInstaller({ npm, maxBytes: PACKAGE_MAX, zips: { bytes: () => Promise.resolve(zip) } });
      return installer.fetch({ zip: sha256(zip), file: 'system.zip' }, dir);
    },
    makeFolders: async (paths) => {
      for (const path of paths) { await mkdir(path, { recursive: true }); }
    },
    launch: (command) => {
      // stdin stays here (`--token -` may have read it); its output is this process's, so a terminal shows its QR code
      const child = spawn(command.run, [...command.args], { cwd: command.cwd, env: command.env, stdio: ['ignore', 'inherit', 'inherit'] });
      const exited = new Promise<number>((done) => {
        child.once('error', (error) => { process.stderr.write(`${error.message}\n`); done(-1); });
        child.once('exit', (code, signal) => { done(code ?? (signal === null ? 0 : 1)); });
      });
      return {
        exited,
        stop: (signal) => {
          const sent = stopSignalFor(signal);
          if (sent !== undefined) { child.kill(sent); }
        },
        kill: () => { child.kill('SIGKILL'); },
      };
    },
    onStop: (handler) => {
      const listeners: Array<[NodeJS.Signals, () => void]> = [
        ['SIGINT', () => { handler('SIGINT'); }],
        ['SIGTERM', () => { handler('SIGTERM'); }],
        ['SIGHUP', () => { handler('SIGHUP'); }],
      ];
      // Ctrl+Break on Windows: a stop like Ctrl+C
      if (process.platform === 'win32') { listeners.push(['SIGBREAK', () => { handler('SIGINT'); }]); }
      for (const [signal, listener] of listeners) { process.on(signal, listener); }
      return () => { for (const [signal, listener] of listeners) { process.off(signal, listener); } };
    },
    later: (ms, fn) => {
      const timer = setTimeout(fn, ms);
      return () => { clearTimeout(timer); };
    },
  };
}
