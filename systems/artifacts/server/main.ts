/**
 * The artifacts system's process: its settings, its render worker (render/pool.ts: Mermaid, diagram layout, pictures
 * and Typst run there, so the link keeps answering the hub's heartbeat while they work), Mermaid's checker (warmed at
 * start in the worker, since the first check loads Mermaid), the uploads factory runs keep files through, and its
 * renderers (the chat card and the Artifacts page) built into its state folder, served to the hub. Artifacts live in
 * the hub; nothing is kept here. The render worker runs this same file (so a bundled system needs no second file):
 * started in its role, it serves render jobs instead. Each file imported is read in a process of its own, which runs
 * this file too (import/process.ts).
 */
import { join } from 'node:path';
import { isMainThread, workerData } from 'node:worker_threads';
import { RENDER_WORKER_ROLE } from './render/pool.ts';

/** Serve the system; `entry` is the module the render worker runs (the system's entry, main.ts or its bundle). */
async function serveArtifacts(entry: URL): Promise<void> {
  // loaded here, not at the top, so the render worker (which starts this file too) loads only what it renders with
  const [{ loggedHost, placeFolders, rendererFolder, serve }, { artifacts }, { artifactsEnv }, { createArtifactsImpl }, { MermaidChecker }, { RunUploads }, { reviveRenderError, useRenderPool }, { RenderPool }, { useFileJobs }, { ImportProcess }, { SpendApprovals }, { MissingFonts }] = await Promise.all([
    import('@fnloom/sdk/server'), import('../shared/index.ts'), import('./env.ts'), import('./impl.ts'), import('./mermaid/check.ts'), import('./outputs.ts'), import('./render/offload.ts'), import('./render/pool.ts'), import('./import/offload.ts'), import('./import/process.ts'), import('./import/spend.ts'), import('./render/missing-fonts.ts'),
  ]);
  const settings = artifactsEnv.parse();
  const { cacheDir } = placeFolders(settings.FNLOOM_SYSTEM_STATE, settings);
  const { host, log } = loggedHost(artifacts.name);

  let pool: InstanceType<typeof RenderPool> | undefined;
  if (settings.ARTIFACTS_RENDER_WORKER) {
    pool = new RenderPool({
      entry, timeout: settings.ARTIFACTS_RENDER_TIMEOUT,
      revive: reviveRenderError,
      onStopped: (why, job) => { log.warn('artifacts.render.stopped', { job, why }); },
    });
    useRenderPool(pool, settings.ARTIFACTS_RENDER_TIMEOUT);
  } else {
    useRenderPool(undefined, settings.ARTIFACTS_RENDER_TIMEOUT);
  }

  const files = new ImportProcess({ entry, onStopped: (why, job) => { log.warn('artifacts.import.stopped', { job, why }); } });
  useFileJobs(files);

  const mermaid = new MermaidChecker(settings.ARTIFACTS_MERMAID_TIMEOUT);
  // the first check loads Mermaid (seconds; in the worker, so serving doesn't wait): do it now, not in someone's first write
  void mermaid.warm().then((warm) => {
    if (!warm.ok && pool !== undefined && /worker|ERR_ACCESS_DENIED|permission/i.test(warm.message)) {
      // the hub doesn't let this system start worker threads: render on this thread, as before
      log.warn('artifacts.render.no-worker', { problem: warm.message });
      useRenderPool(undefined);
      void pool.close();
      pool = undefined;
      void mermaid.warm().then((again) => { log.info('artifacts.mermaid.ready', { ok: again.ok, worker: false }); });
      return;
    }
    log.info('artifacts.mermaid.ready', { ok: warm.ok, worker: pool !== undefined });
  });
  const uploads = new RunUploads(settings.FNLOOM_SYSTEM_STATE);

  const clientFolder = await rendererFolder({ main: entry.href, outDir: join(settings.FNLOOM_SYSTEM_STATE, 'client') });

  log.info('artifacts.serving', { hub: settings.FNLOOM_HUB });
  const running = await serve(artifacts, createArtifactsImpl({ settings, mermaid, uploads, cache: cacheDir, spend: new SpendApprovals(join(settings.FNLOOM_SYSTEM_STATE, 'spend-asked.json')), fonts: new MissingFonts(join(settings.FNLOOM_SYSTEM_STATE, 'fonts-told.txt')) }), {
    hub: settings.FNLOOM_HUB,
    state: settings.FNLOOM_SYSTEM_STATE,
    client: clientFolder,
    files: uploads.factory,
    ...(settings.FNLOOM_PAIRING_TOKEN === undefined ? {} : { pairingToken: settings.FNLOOM_PAIRING_TOKEN }),
  }, host);
  running.onStatus((status) => { log.info('artifacts.status', { status }); });
  await running.ready();

  const stop = () => {
    files.close();
    Promise.resolve(pool?.close()).finally(() => running.stop()).finally(() => { process.exit(0); }).catch(() => undefined);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

const role: unknown = isMainThread || typeof workerData !== 'object' || workerData === null ? undefined : Reflect.get(workerData, 'role');
if (role === RENDER_WORKER_ROLE) {
  (await import('./render/worker.ts')).serveRenderJobs();
} else {
  const { fileRole } = await import('@fnloom/sdk/server/file-process');
  const reading = isMainThread ? fileRole() : undefined;
  if (reading === undefined) {
    await serveArtifacts(new URL(import.meta.url));
  } else {
    (await import('./import/child.ts')).serveImportJob(reading);
  }
}
