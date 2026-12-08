/**
 * What `harness system run` needs of this machine (`MachineIo`), and the real one: systems read and package zips
 * unpacked by the hub's own installer (`NodeInstaller`: the zip checked, written out, and its `server.external` npm
 * packages installed into its folder, as the hub does for a package it installs), folders on disk, the system's
 * process started with this one's output, and Ctrl+C and SIGTERM. Tests use `FakeMachine` (`testing.ts`).
 */
import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { NodeInstaller, type SystemPackage } from '@fnloom/hub/installer';
import { sha256 } from '@fnloom/hub/package';

/** The signals passed on to the running system. */
export type StopSignal = 'SIGINT' | 'SIGTERM';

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
  /** Pass a signal on to it. */
  stop(signal: StopSignal): void;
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
  /** Call `handler` on Ctrl+C and SIGTERM until the returned function is called. */
  onStop(handler: (signal: StopSignal) => void): () => void;
}

/** The largest package zip unpacked, unpacked (the hub's `FNLOOM_PACKAGE_MAX` default). */
const PACKAGE_MAX = 200_000_000;

/** This machine. `environment` gives `FNLOOM_NPM`, the npm that installs a zip's externals (as on the hub). */
export function nodeMachine(environment: Readonly<Record<string, string | undefined>>): MachineIo {
  const npm = environment['FNLOOM_NPM'] ?? (process.platform === 'win32' ? 'npm.cmd' : 'npm');
  const describer = new NodeInstaller({ npm, maxBytes: PACKAGE_MAX });
  return {
    describe: (dir) => describer.describe(dir),
    unpack: (zip, dir) => {
      const hash = sha256(zip);
      const installer = new NodeInstaller({ npm, maxBytes: PACKAGE_MAX, zips: { bytes: () => Promise.resolve(zip) } });
      return installer.fetch({ zip: hash, file: 'system.zip' }, dir);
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
      return { exited, stop: (signal) => { child.kill(signal); } };
    },
    onStop: (handler) => {
      const onInt = () => { handler('SIGINT'); };
      const onTerm = () => { handler('SIGTERM'); };
      process.on('SIGINT', onInt);
      process.on('SIGTERM', onTerm);
      return () => { process.off('SIGINT', onInt); process.off('SIGTERM', onTerm); };
    },
  };
}
