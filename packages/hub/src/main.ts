#!/usr/bin/env node
/**
 * The hub process (`npm run dev` starts it with `tsx watch`). Values in `.env` (in the working folder) fill in what
 * the environment doesn't set; the extensions `FNLOOM_EXTENSIONS` names are loaded from the hub's node_modules (none
 * when it is empty); then the hub starts with every module from `boot/modules.ts` and stops on Ctrl+C (SIGINT),
 * SIGTERM or Ctrl+Break (SIGBREAK). A failed start is logged and exits with status 1. Started with an IPC channel, it
 * holds and resumes taking work when its parent asks (`updates/intake.ts`).
 *
 * Started with `worker` (`main.ts worker`), the same entry runs a local worker instead (`workers/worker-main.ts`):
 * the hub's task code without its web server or store, which the launcher keeps beside the hub.
 *
 * A deployment's one-shot commands (`boot/cluster.ts`): `migrate --exit` (migrate the store and exit), `drain --wait
 * [--timeout <ms>]` (ask the hub on this data to finish its work before it is stopped) and `updater plan [--json]`
 * (whether this version can take over the data as it is), `updater run --control <host:port> --phase pre|post
 * --state-secret <name>` (one phase of an update in a cluster, `updates/cluster-updater.ts`).
 */
import { resolve } from 'node:path';
import { loadEnv } from '@ayepi/env/load';

/** The settings a worker reads (`workers/worker-main.ts`); nothing else reaches it. */
const WORKER_KEYS = /^FNLOOM_(DATA|PORT|WORKER_[A-Z_]+)$/;

if (process.argv[2] === 'drain') {
  // a deployment stopping this hub: ask the hub on this data to finish its work first (no settings or store needed)
  const { drainHere } = await import('./boot/cluster.ts');
  const { HUB_SETTINGS, parseHubSettings } = await import('./boot/env.ts');
  HUB_SETTINGS.set({ ...loadEnv({ files: ['.env'] }), ...process.env });
  const at = process.argv.indexOf('--timeout');
  const timeout = at > 0 ? Number(process.argv[at + 1]) : 900_000;
  const outcome = await drainHere({ data: parseHubSettings().hubEnv.FNLOOM_DATA, timeout: Number.isFinite(timeout) ? timeout : 900_000 });
  console.info(JSON.stringify(outcome.result));
  process.exitCode = outcome.exit;
} else if (process.argv[2] === 'worker') {
  const { runWorker } = await import('./workers/worker-main.ts');
  // only the worker's own settings: a .env beside it may hold the hub's secrets (a database password), never a worker's
  // under the permission model a worker isn't granted the .env (the launcher gave it its settings): it reads none
  const sandboxed = 'permission' in process && !process.permission.has('fs.read', resolve('.env'));
  const values = { ...(sandboxed ? {} : loadEnv({ files: ['.env'] })), ...process.env };
  runWorker(Object.fromEntries(Object.entries(values).flatMap(([key, value]) => (typeof value === 'string' && WORKER_KEYS.test(key) ? [[key, value]] : []))));
} else if (process.argv[2] === 'migrate' || (process.argv[2] === 'updater' && (process.argv[3] === 'plan' || process.argv[3] === 'run'))) {
  await startHubProcess(process.argv[2] === 'migrate' ? 'migrate' : process.argv[3] === 'run' ? 'run' : 'plan');
} else {
  await startHubProcess('start');
}

/** Start the hub (its modules are loaded only here, so a worker never loads them). */
async function startHubProcess(mode: 'start' | 'migrate' | 'plan' | 'run'): Promise<void> {
  const { logger } = await import('@ayepi/log');
  const { HUB_SETTINGS, parseHubSettings } = await import('./boot/env.ts');
  const { HUB_INFO, HUB_PACKAGE_DIR } = await import('./boot/info.ts');
  const { HubLicense } = await import('./extensions/hub-license.ts');
  const { hubModules } = await import('./boot/modules.ts');
  const { startHub } = await import('./boot/start.ts');
  const { loadExtensions } = await import('./extensions/load.ts');
  const { listenForIntake } = await import('./updates/intake.ts');
  const values = { ...loadEnv({ files: ['.env'] }), ...process.env };
  HUB_SETTINGS.set(values);
  /** The same values as text, for the extensions' settings. */
  const texts = Object.fromEntries(Object.entries(values).flatMap(([key, value]) => (typeof value === 'string' ? [[key, value]] : [])));
  try {
    const settings = parseHubSettings();
    const hubKeys = new Set(HUB_SETTINGS.describe().flatMap((field) => field.vars));
    // Settings › License: the license entered there, the list of licenses taken back, and the packages installed
    const license = new HubLicense({
      data: settings.hubEnv.FNLOOM_DATA, service: settings.extensionsEnv.FNLOOM_LICENSE_SERVICE, extraKeys: settings.extensionsEnv.FNLOOM_LICENSE_KEYS,
      revocations: settings.extensionsEnv.FNLOOM_LICENSE_REVOCATIONS, version: HUB_INFO.version, log: logger,
    });
    await license.load();
    license.sweep();
    const packages = license.installed().map((one) => ({ name: one.name, version: one.version, ...(one.fnloom === undefined ? {} : { fnloom: one.fnloom }), entry: license.entryOf(one) }));
    const extensions = {
      ...await loadExtensions(settings.extensionsEnv.FNLOOM_EXTENSIONS, HUB_PACKAGE_DIR, { env: texts, hubKeys, now: Date.now(), log: logger, licenses: license }, {
        packages, root: license.home, version: HUB_INFO.version, report: license,
      }),
      license,
    };
    // the one-shot commands a deployment runs (`migrate --exit`, `updater plan`): print, exit
    if (mode === 'run') {
      // a cluster's update Job: one phase of the release's own installer over the control port (`updates/cluster-updater.ts`)
      const { runClusterUpdater } = await import('./updates/cluster-updater.ts');
      const { inCluster, readJobState, removeJobState, writeJobState } = await import('./updates/k8s.ts');
      const { trustedKeys } = await import('./updates/keys.ts');
      const { CLUSTER_TOKEN } = await import('./updates/service.ts');
      const fs = await import('node:fs');
      const os = await import('node:os');
      const path = await import('node:path');
      const arg = (name: string): string => process.argv[process.argv.indexOf(name) + 1] ?? '';
      const u = settings.updatesEnv;
      const access = inCluster();
      const secret = arg('--state-secret');
      const outcome = await runClusterUpdater({
        address: arg('--control'), phase: arg('--phase') === 'post' ? 'post' : 'pre', baseUrl: u.FNLOOM_UPDATES_URL, keys: trustedKeys(u.FNLOOM_UPDATES_KEYS),
        work: fs.mkdtempSync(path.join(os.tmpdir(), 'fnloom-update-job-')), version: HUB_INFO.version, clusterToken: CLUSTER_TOKEN,
        tls: { cert: fs.readFileSync(u.FNLOOM_CONTROL_TLS_CERT, 'utf8'), key: fs.readFileSync(u.FNLOOM_CONTROL_TLS_KEY, 'utf8'), ca: fs.readFileSync(u.FNLOOM_CONTROL_TLS_CA, 'utf8') },
        state: { read: () => readJobState(access, secret), write: (state) => writeJobState(access, secret, state), remove: () => removeJobState(access, secret) },
      });
      console.info(JSON.stringify(outcome.result));
      process.exitCode = outcome.exit;
      return;
    }
    if (mode === 'plan' && process.argv.includes('--control')) {
      // the full precheck against the live hub over its control port (a cluster Job)
      const { planOverControl } = await import('./boot/cluster.ts');
      const { trustedKeys } = await import('./updates/keys.ts');
      const fs = await import('node:fs');
      const os = await import('node:os');
      const path = await import('node:path');
      const u = settings.updatesEnv;
      const outcome = await planOverControl({
        address: process.argv[process.argv.indexOf('--control') + 1] ?? '', baseUrl: u.FNLOOM_UPDATES_URL, keys: trustedKeys(u.FNLOOM_UPDATES_KEYS), work: fs.mkdtempSync(path.join(os.tmpdir(), 'fnloom-plan-')),
        tls: { cert: fs.readFileSync(u.FNLOOM_CONTROL_TLS_CERT, 'utf8'), key: fs.readFileSync(u.FNLOOM_CONTROL_TLS_KEY, 'utf8'), ca: fs.readFileSync(u.FNLOOM_CONTROL_TLS_CA, 'utf8') },
      });
      console.info(JSON.stringify(outcome.result));
      process.exitCode = outcome.exit;
      return;
    }
    if (mode !== 'start') {
      const { migrateOnly, planHere } = await import('./boot/cluster.ts');
      const outcome = await (mode === 'migrate' ? migrateOnly : planHere)({ settings, modules: hubModules(), extensions, log: logger });
      console.info(JSON.stringify(outcome.result));
      process.exitCode = outcome.exit;
      return;
    }
    // a parent process (the launcher, an update) may ask this hub to stop taking work, take it again, or take over
    const intake = listenForIntake(process, logger);
    await startHub({ modules: hubModules(), signals: true, settings, extensions, onIntake: (bound) => { intake.bind(bound); } });
  } catch (error) {
    console.error('hub.start.failed', error);
    process.exitCode = 1;
  }
}
